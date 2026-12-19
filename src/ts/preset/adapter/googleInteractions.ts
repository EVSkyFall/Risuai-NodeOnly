import type { ModelPreset } from '../types'
import {
    ModelPresetAdapterError,
    extractErrorMessage,
    normalizeFetchError,
    normalizeHttpStatus,
} from './error'
import { prepareAdapterRequest } from './resolveCredential'
import { parseSseStream } from './sse'
import type {
    AdapterChatMessage,
    AdapterChatOptions,
    AdapterChatResponse,
    AdapterChatStreamDelta,
    AdapterCredential,
    AdapterErrorKind,
    AdapterPreparedRequest,
    AdapterReasoningPart,
    AdapterStreamEvent,
    AdapterToolCall,
    AdapterToolDef,
    AdapterUsage,
} from './types'
import { resolveWireModelId } from './wireInvariants'

type InteractionsContentBlock =
    | { type: 'text'; text: string }
    | { type: 'image'; mime_type: string; data: string }

interface InteractionsSystemInputStep {
    type: 'system_input'
    content: Array<{ type: 'text'; text: string }>
}

interface InteractionsUserInputStep {
    type: 'user_input'
    content: InteractionsContentBlock[]
}

interface InteractionsModelOutputStep {
    type: 'model_output'
    content: Array<{ type: 'text'; text: string }>
}

interface InteractionsThoughtStep {
    type: 'thought'
    signature?: string
    summary?: Array<{ type: 'text'; text: string }>
}

interface InteractionsFunctionCallStep {
    type: 'function_call'
    id?: string
    name: string
    arguments: unknown
}

interface InteractionsFunctionResultStep {
    type: 'function_result'
    call_id: string
    name: string
    result: Array<{ type: 'text'; text: string }>
}

type InteractionsStep =
    | InteractionsSystemInputStep
    | InteractionsUserInputStep
    | InteractionsModelOutputStep
    | InteractionsThoughtStep
    | InteractionsFunctionCallStep
    | InteractionsFunctionResultStep
    | Record<string, unknown>

const INPUT_STEP_TYPES = new Set(['user_input', 'system_input', 'function_result'])
const TERMINAL_FAILURE_STATUSES = new Set(['failed', 'cancelled', 'budget_exceeded'])

export async function sendGoogleInteractionsRequest(
    preset: ModelPreset,
    options: AdapterChatOptions,
    credential?: AdapterCredential,
): Promise<AdapterChatResponse> {
    const prepared = await prepareInteractionsBody(preset, options, credential, false)
    const fetchImpl = options.fetchImpl ?? globalThis.fetch
    const headers = ensureHeader(prepared.headers, 'Accept', 'application/json')
    let response: Response
    try {
        response = await fetchImpl(prepared.url, {
            method: prepared.method,
            headers,
            body: JSON.stringify(prepared.body),
            signal: options.abortSignal,
        })
    } catch (err) {
        throw normalizeFetchError(err)
    }

    if (!response.ok) {
        throw await deriveHttpError(response)
    }

    let raw: unknown
    try {
        raw = await response.json()
    } catch (err) {
        throw new ModelPresetAdapterError('parse', 'Failed to parse Google Interactions JSON response', {
            cause: err,
        })
    }

    return parseGoogleInteractionsResponse(raw)
}

export async function* streamGoogleInteractionsRequest(
    preset: ModelPreset,
    options: AdapterChatOptions,
    credential?: AdapterCredential,
): AsyncGenerator<AdapterChatStreamDelta, void, void> {
    const prepared = await prepareInteractionsBody(preset, options, credential, true)
    const fetchImpl = options.fetchImpl ?? globalThis.fetch
    const headers = setHeaderCaseInsensitive(prepared.headers, 'Accept', 'text/event-stream')
    let response: Response
    try {
        response = await fetchImpl(prepared.url, {
            method: prepared.method,
            headers,
            body: JSON.stringify(prepared.body),
            signal: options.abortSignal,
        })
    } catch (err) {
        throw normalizeFetchError(err)
    }

    if (!response.ok) {
        throw await deriveHttpError(response)
    }

    if (!response.body) {
        throw new ModelPresetAdapterError('parse', 'Google Interactions stream response has no body')
    }

    try {
        for await (const event of parseSseStream(response.body)) {
            const parsed = parseGoogleInteractionsSseEvent(event)
            if (parsed === 'done') break
            if (parsed !== null) yield parsed
        }
    } catch (err) {
        if (err instanceof ModelPresetAdapterError) throw err
        throw normalizeFetchError(err)
    }
}

export function previewGoogleInteractionsRequest(
    preset: ModelPreset,
    options: AdapterChatOptions,
    credential?: AdapterCredential,
): Promise<AdapterPreparedRequest> {
    return prepareInteractionsBody(preset, options, credential, false)
}

async function prepareInteractionsBody(
    preset: ModelPreset,
    options: AdapterChatOptions,
    credential: AdapterCredential | undefined,
    stream: boolean,
): Promise<AdapterPreparedRequest> {
    const prepared = await prepareAdapterRequest({
        preset,
        credential,
        abortSignal: options.abortSignal,
    })

    // Wire invariants overwrite any customBody collisions (plan §4-5):
    //   - model              → resolved from preset userValues/schema/snapshot
    //   - input / system_instruction → adapter owns prompt structure
    //   - stream             → adapter owns transport mode
    // Note: `Api-Revision` lives in the base provider's `defaultHeaders` so
    // users can override or remove it (`header::Api-Revision={{none}}`) if the
    // upstream revision lifecycle changes.
    prepared.body.model = resolveWireModelId(preset, { vendorName: 'Google Interactions' })

    const { system, chat } = collectLeadingSystemAndChat(options.messages)
    prepared.body.input = toInteractionsInput(chat, {
        mergeAdjacentRoles: options.mergeAdjacentRoles === true,
    })
    if (system.length > 0) {
        prepared.body.system_instruction = system
    } else {
        delete prepared.body.system_instruction
    }

    if (options.tools && options.tools.length > 0) {
        prepared.body.tools = options.tools.map(toInteractionsFunctionTool)
    } else {
        // Hard text-only gate when tools are OFF: strip both top-level and
        // generation_config tool controls so lingering customBody overrides
        // cannot force tool invocations.
        delete prepared.body.tools
        delete prepared.body.tool_choice
        if (isPlainObject(prepared.body.generation_config)) {
            delete prepared.body.generation_config.tool_choice
        }
    }

    if (options.structuredOutput?.googleResponseSchema) {
        prepared.body.response_format = {
            type: 'text',
            mime_type: 'application/json',
            schema: options.structuredOutput.googleResponseSchema,
        }
    }

    // Default to stateless/ZDR mode (RisuAI manages conversation history
    // client-side), while letting explicit user toggle or customBody opt into
    // server-side storage (`store: true`).
    if (prepared.body.store === undefined) {
        prepared.body.store = false
    }

    if (stream) {
        prepared.body.stream = true
    } else {
        delete prepared.body.stream
    }

    return prepared
}

function toInteractionsFunctionTool(tool: AdapterToolDef): Record<string, unknown> {
    const out: Record<string, unknown> = {
        type: 'function',
        name: tool.name,
        parameters: tool.parameters,
    }
    if (tool.description !== undefined) {
        out.description = tool.description
    }
    return out
}

// Hoist ONLY the leading consecutive `role === 'system'` prefix into top-level
// `system_instruction`, skipping empty leading system messages so `[system(''),
// system('')]` never produces a whitespace-only `"\n\n"` instruction. Empty
// non-leading `system` messages without images (e.g. CBS-evaluated empty
// Author's Note / depth_prompt / postEverything cards) are also dropped so they
// never emit phantom empty `user_input` steps or break adjacent-model merging.
function collectLeadingSystemAndChat(messages: AdapterChatMessage[]): {
    system: string
    chat: AdapterChatMessage[]
} {
    const systems: string[] = []
    let i = 0
    while (i < messages.length && messages[i].role === 'system') {
        if (messages[i].content.length > 0) {
            systems.push(messages[i].content)
        }
        i++
    }
    const chat: AdapterChatMessage[] = []
    for (; i < messages.length; i++) {
        const message = messages[i]
        if (
            message.role === 'system'
            && message.content.length === 0
            && (message.images?.length ?? 0) === 0
        ) {
            continue
        }
        chat.push(message)
    }
    return { system: systems.join('\n\n'), chat }
}

// Convert non-leading messages into Gemini Interactions `input` steps.
//
// `system_input` placement contract (Interactions API Api-Revision 2026-05-20):
//   - A `system_input` step is only valid after a `model_output` turn and
//     immediately before a `user_input` turn, at most once per turn.
//   - Contiguous mid-conversation `system` messages that sit directly between
//     `model_output` and `user` (and carry no image attachments) collapse into
//     one `system_input` step, preserving genuine system authority and prefix
//     caching without emitting literal `"system: "` prefixes.
//   - Any other non-leading `system` message (e.g. after `user_input` or
//     `function_result`, before `assistant`/`tool`, or trailing at the end of
//     the prompt with no following `user` message) is demoted to an unprefixed
//     `user_input` step (merging into an immediately preceding `user_input`),
//     never inventing a synthetic trailing user turn and never emitting
//     `"system: "`.
//   - If all messages were leading `system` (system-only auxiliary prompts), a
//     minimal space `user_input` step is emitted so `input` is never empty `[]`.
function toInteractionsInput(
    chat: AdapterChatMessage[],
    options: { mergeAdjacentRoles?: boolean } = {},
): InteractionsStep[] {
    const out: InteractionsStep[] = []
    const mergeAdjacentModels = options.mergeAdjacentRoles === true
    let canMergeIntoLastUser = false
    let canMergeIntoLastModel = false

    let i = 0
    while (i < chat.length) {
        const message = chat[i]

        if (message.role === 'system') {
            let j = i + 1
            while (j < chat.length && chat[j].role === 'system') j++
            const run = chat.slice(i, j)
            const nextRole = j < chat.length ? chat[j].role : undefined
            const lastStep = out[out.length - 1]
            const afterModelOutput = isPlainObject(lastStep) && lastStep.type === 'model_output'
            const hasImages = run.some((m) => (m.images?.length ?? 0) > 0)

            if (afterModelOutput && nextRole === 'user' && !hasImages) {
                const texts = run.map((m) => m.content).filter((t) => t.length > 0)
                if (texts.length > 0) {
                    out.push({
                        type: 'system_input',
                        content: [{ type: 'text', text: texts.join('\n\n') }],
                    })
                    canMergeIntoLastUser = false
                    canMergeIntoLastModel = false
                }
            } else {
                for (const sysMsg of run) {
                    const content = toUserContent(sysMsg)
                    if (canMergeIntoLastUser && out.length > 0) {
                        const prev = out[out.length - 1] as InteractionsUserInputStep
                        mergeContentBlocks(prev.content, content)
                    } else {
                        out.push({ type: 'user_input', content })
                    }
                    canMergeIntoLastUser = true
                    canMergeIntoLastModel = false
                }
            }
            i = j
            continue
        }

        if (message.role === 'user') {
            const content = toUserContent(message)
            if (canMergeIntoLastUser && out.length > 0) {
                const prev = out[out.length - 1] as InteractionsUserInputStep
                mergeContentBlocks(prev.content, content)
            } else {
                out.push({ type: 'user_input', content })
            }
            canMergeIntoLastUser = true
            canMergeIntoLastModel = false
            i++
            continue
        }

        if (message.role === 'tool') {
            out.push({
                type: 'function_result',
                call_id: message.toolCallId ?? '',
                name: message.name ?? '',
                result: [{ type: 'text', text: message.content }],
            })
            canMergeIntoLastUser = false
            canMergeIntoLastModel = false
            i++
            continue
        }

        // role === 'assistant'
        const echoedSteps = extractEchoedModelSteps(message.providerEcho)
        if (echoedSteps.length > 0) {
            out.push(...echoedSteps)
            canMergeIntoLastUser = false
            // Never merge subsequent assistant turns into a verbatim echoed step.
            canMergeIntoLastModel = false
            i++
            continue
        }

        const hasReasoning = (message.reasoning?.length ?? 0) > 0
        const hasToolCalls = (message.toolCalls?.length ?? 0) > 0
        const prevStep = out[out.length - 1]
        if (
            mergeAdjacentModels
            && canMergeIntoLastModel
            && !hasReasoning
            && isPlainObject(prevStep)
            && prevStep.type === 'model_output'
            && Array.isArray(prevStep.content)
        ) {
            if (message.content.length > 0) {
                mergeContentBlocks(prevStep.content as InteractionsContentBlock[], [
                    { type: 'text', text: message.content },
                ])
            }
            for (const call of message.toolCalls ?? []) {
                out.push(toFunctionCallStep(call))
            }
            canMergeIntoLastUser = false
            canMergeIntoLastModel = !hasToolCalls
            i++
            continue
        }

        const steps = toModelSteps(message)
        out.push(...steps)
        canMergeIntoLastUser = false
        const lastEmitted = steps[steps.length - 1]
        canMergeIntoLastModel = isPlainObject(lastEmitted) && lastEmitted.type === 'model_output'
        i++
    }

    if (out.length === 0) {
        out.push({ type: 'user_input', content: [{ type: 'text', text: ' ' }] })
    }
    return out
}

function toUserContent(message: AdapterChatMessage): InteractionsContentBlock[] {
    const blocks: InteractionsContentBlock[] = []
    if (message.content.length > 0) {
        blocks.push({ type: 'text', text: message.content })
    }
    for (const img of message.images ?? []) {
        blocks.push({
            type: 'image',
            mime_type: img.mime ?? 'image/png',
            data: img.base64,
        })
    }
    if (blocks.length === 0) {
        blocks.push({ type: 'text', text: '' })
    }
    return blocks
}

function toModelSteps(message: AdapterChatMessage): InteractionsStep[] {
    const steps: InteractionsStep[] = []
    for (const part of message.reasoning ?? []) {
        const thought: InteractionsThoughtStep = { type: 'thought' }
        if (part.signature !== undefined) thought.signature = part.signature
        if (part.text !== undefined && part.text.length > 0) {
            thought.summary = [{ type: 'text', text: part.text }]
        }
        if (thought.signature !== undefined || thought.summary !== undefined) {
            steps.push(thought)
        }
    }
    if (message.content.length > 0) {
        steps.push({ type: 'model_output', content: [{ type: 'text', text: message.content }] })
    }
    for (const call of message.toolCalls ?? []) {
        steps.push(toFunctionCallStep(call))
    }
    if (steps.length === 0) {
        steps.push({ type: 'model_output', content: [{ type: 'text', text: '' }] })
    }
    return steps
}

function toFunctionCallStep(call: AdapterToolCall): InteractionsFunctionCallStep {
    const step: InteractionsFunctionCallStep = {
        type: 'function_call',
        name: call.name,
        arguments: parseToolArgs(call.arguments),
    }
    if (call.id) step.id = call.id
    return step
}

function extractEchoedModelSteps(echo: unknown): InteractionsStep[] {
    if (!Array.isArray(echo)) return []
    const steps: InteractionsStep[] = []
    for (const item of echo) {
        if (!isPlainObject(item)) continue
        const stepType = typeof item.type === 'string' ? item.type : ''
        if (INPUT_STEP_TYPES.has(stepType)) continue
        steps.push(structuredClone(item))
    }
    return steps
}

function isPlainTextBlock(block: InteractionsContentBlock | undefined): block is { type: 'text'; text: string } {
    return block !== undefined && block.type === 'text' && typeof block.text === 'string'
}

// Merge content blocks immutably (never mutating block objects in place).
function mergeContentBlocks(target: InteractionsContentBlock[], next: InteractionsContentBlock[]): void {
    if (next.length === 0) return
    if (next.length === 1 && isPlainTextBlock(next[0]) && next[0].text === '') {
        return
    }
    if (target.length === 1 && isPlainTextBlock(target[0]) && target[0].text === '') {
        target.splice(0, 1, ...next.map((b) => ({ ...b })))
        return
    }
    const prevLast = target[target.length - 1]
    const nextFirst = next[0]
    if (isPlainTextBlock(prevLast) && isPlainTextBlock(nextFirst)) {
        if (nextFirst.text.length > 0) {
            target[target.length - 1] = {
                type: 'text',
                text: prevLast.text.length > 0
                    ? `${prevLast.text}\n\n${nextFirst.text}`
                    : nextFirst.text,
            }
        }
        target.push(...next.slice(1).map((b) => ({ ...b })))
        return
    }
    target.push(...next.map((b) => ({ ...b })))
}

function parseToolArgs(args: string): Record<string, unknown> {
    if (!args) return {}
    try {
        const parsed: unknown = JSON.parse(args)
        if (isPlainObject(parsed)) return parsed
        return {}
    } catch {
        return {}
    }
}

function serializeToolArgs(args: unknown): string {
    if (typeof args === 'string') return args
    try {
        return JSON.stringify(args ?? {})
    } catch {
        return '{}'
    }
}

function ensureHeader(headers: Record<string, string>, name: string, value: string): Record<string, string> {
    const lower = name.toLowerCase()
    if (Object.keys(headers).some((k) => k.toLowerCase() === lower)) {
        return headers
    }
    return { ...headers, [name]: value }
}

function setHeaderCaseInsensitive(headers: Record<string, string>, name: string, value: string): Record<string, string> {
    const lower = name.toLowerCase()
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() !== lower) out[k] = v
    }
    out[name] = value
    return out
}

async function deriveHttpError(response: Response): Promise<ModelPresetAdapterError> {
    let bodyText = ''
    try {
        bodyText = await response.text()
    } catch {
        // ignore body read failures
    }
    const message = extractErrorMessage(bodyText) ?? `HTTP ${response.status}`
    return normalizeHttpStatus(response.status, message)
        ?? new ModelPresetAdapterError('unknown', message, { status: response.status })
}

// Exported (pure) for job-journal recovery replay (process/request/jobRecovery.ts).
export function isGoogleInteractionsStreamDone(event: Pick<AdapterStreamEvent, 'event' | 'data'>): boolean {
    return event.event === 'done' || event.data.trim() === '[DONE]'
}

// Exported (pure) for both streamGoogleInteractionsRequest and jobRecovery.ts so
// live streaming and crash recovery share identical `[DONE]`, error, and JSON
// framing semantics.
export function parseGoogleInteractionsSseEvent(
    event: AdapterStreamEvent,
): AdapterChatStreamDelta | 'done' | null {
    if (isGoogleInteractionsStreamDone(event)) return 'done'
    const trimmed = event.data.trim()
    if (trimmed.length === 0) {
        if (event.event === 'error') {
            throw new ModelPresetAdapterError('server', 'Google Interactions stream error')
        }
        return null
    }

    let raw: unknown
    try {
        raw = JSON.parse(trimmed)
    } catch (err) {
        if (event.event === 'error') {
            throw new ModelPresetAdapterError('server', trimmed)
        }
        throw new ModelPresetAdapterError(
            'parse',
            'Failed to parse Google Interactions stream chunk JSON',
            { cause: err },
        )
    }
    return parseGoogleInteractionsStreamEvent(raw, event.event)
}

// Exported (pure) for direct testing and job-journal recovery replay.
export function parseGoogleInteractionsStreamEvent(
    raw: unknown,
    eventName?: string,
): AdapterChatStreamDelta | null {
    if (!isPlainObject(raw)) return null
    const eventType = typeof raw['event_type'] === 'string'
        ? (raw['event_type'] as string)
        : eventName

    if (eventType === 'error' || (raw['error'] !== undefined && raw['error'] !== null)) {
        throw deriveInteractionsError(raw['error'] ?? raw, 'Google Interactions stream error')
    }

    if (eventType === 'interaction.failed' || eventType === 'interaction.cancelled') {
        const interaction = isPlainObject(raw['interaction']) ? raw['interaction'] : raw
        throw deriveInteractionsError(
            interaction['error'] ?? raw['error'] ?? interaction['errors'] ?? interaction,
            `Google Interactions ${eventType}`,
        )
    }

    if (
        eventType === 'interaction.completed'
        || eventType === 'interaction.complete'
        || eventType === 'interaction.incomplete'
        || eventType === 'interaction.status_update'
    ) {
        const interaction = isPlainObject(raw['interaction']) ? raw['interaction'] : raw
        const status = typeof interaction['status'] === 'string' ? (interaction['status'] as string) : undefined
        if (status && TERMINAL_FAILURE_STATUSES.has(status)) {
            throw deriveInteractionsError(
                interaction['error'] ?? raw['error'] ?? interaction['errors'] ?? interaction,
                `Google Interactions ended with status '${status}'`,
            )
        }
        const usage = parseInteractionsUsage(interaction['usage'] ?? raw['usage'])
        let finishReason: string | undefined
        if (status === 'incomplete' || eventType === 'interaction.incomplete') {
            finishReason = extractIncompleteReason(interaction) ?? 'incomplete'
        } else if (
            eventType === 'interaction.completed'
            || eventType === 'interaction.complete'
            || status === 'completed'
        ) {
            finishReason = typeof interaction['finish_reason'] === 'string'
                ? (interaction['finish_reason'] as string)
                : (status ?? 'completed')
        }
        if (finishReason === undefined && usage === undefined) return null
        // Never re-emit step text here: text already arrived incrementally via
        // `step.delta`, so re-emitting would double the output.
        return { textDelta: '', finishReason, usage, raw }
    }

    if (
        eventType === 'step.delta'
        || eventType === 'interaction.step.delta'
        || eventType === 'content.delta'
    ) {
        const delta = raw['delta']
        if (!isPlainObject(delta)) return null
        const deltaType = delta['type']
        if (deltaType === 'text') {
            const textDelta = typeof delta['text'] === 'string' ? (delta['text'] as string) : ''
            if (textDelta.length === 0) return null
            return { textDelta, raw }
        }
        if (deltaType === 'thought_summary') {
            const reasoningDelta = extractThoughtSummaryDelta(delta)
            if (reasoningDelta.length === 0) return null
            return { textDelta: '', reasoningDelta, raw }
        }
        if (deltaType === 'thought') {
            const reasoningDelta = typeof delta['thought'] === 'string'
                ? (delta['thought'] as string)
                : (typeof delta['text'] === 'string'
                    ? (delta['text'] as string)
                    : extractThoughtSummaryDelta(delta))
            if (reasoningDelta.length === 0) return null
            return { textDelta: '', reasoningDelta, raw }
        }
        // Unknown or non-text delta types (e.g. thought_signature, function_call)
        // are ignored gracefully.
        return null
    }

    // Lifecycle or future unknown event types (interaction.start, step.start,
    // step.stop, content.start, content.stop, etc.) are ignored gracefully.
    return null
}

// Exported (pure) for job-journal recovery replay (process/request/jobRecovery.ts).
export function parseGoogleInteractionsResponse(raw: unknown): AdapterChatResponse {
    if (!isPlainObject(raw)) {
        throw new ModelPresetAdapterError('parse', 'Google Interactions response is not an object')
    }

    if (raw['error'] !== undefined && raw['error'] !== null) {
        throw deriveInteractionsError(raw['error'], 'Google Interactions request failed')
    }

    const status = typeof raw['status'] === 'string' ? (raw['status'] as string) : undefined
    if (status && TERMINAL_FAILURE_STATUSES.has(status)) {
        throw deriveInteractionsError(
            raw['errors'] ?? raw,
            `Google Interactions ended with status '${status}'`,
        )
    }

    const stepsRaw = Array.isArray(raw['steps'])
        ? raw['steps']
        : (Array.isArray(raw['outputs']) ? raw['outputs'] : undefined)
    if (!stepsRaw) {
        throw new ModelPresetAdapterError('parse', 'Google Interactions response has no steps')
    }

    const texts: string[] = []
    const toolCalls: AdapterToolCall[] = []
    const reasoning: AdapterReasoningPart[] = []

    for (const step of stepsRaw) {
        if (!isPlainObject(step)) continue
        const stepType = step['type']

        if (stepType === 'model_output') {
            const contentText = extractContentArrayText(step['content'])
            if (contentText.length > 0) {
                texts.push(contentText)
            } else if (typeof step['text'] === 'string' && (step['text'] as string).length > 0) {
                texts.push(step['text'] as string)
            }
            continue
        }

        if (stepType === 'text' && typeof step['text'] === 'string') {
            texts.push(step['text'] as string)
            continue
        }

        if (stepType === 'thought') {
            const summaryText = extractThoughtSummaryText(step['summary'])
            const fallbackText = typeof step['text'] === 'string' ? (step['text'] as string) : undefined
            const text = summaryText.length > 0 ? summaryText : fallbackText
            const signature = typeof step['signature'] === 'string' ? (step['signature'] as string) : undefined
            if (text !== undefined || signature !== undefined) {
                reasoning.push({ text, signature })
            }
            continue
        }

        if (stepType === 'function_call' && typeof step['name'] === 'string') {
            const signature = typeof step['signature'] === 'string' ? (step['signature'] as string) : undefined
            toolCalls.push({
                id: typeof step['id'] === 'string' ? (step['id'] as string) : '',
                name: step['name'] as string,
                arguments: serializeToolArgs(step['arguments'] ?? step['args']),
                signature,
            })
            continue
        }

        // Unknown step types (e.g. search calls/results, future extensions) are
        // skipped gracefully for text parsing while preserved in providerEcho.
    }

    const echoSteps = Array.isArray(raw['steps'])
        ? extractEchoedModelSteps(raw['steps'])
        : []

    let finishReason: string | undefined
    if (status === 'incomplete') {
        finishReason = extractIncompleteReason(raw) ?? 'incomplete'
    } else if (typeof raw['finish_reason'] === 'string') {
        finishReason = raw['finish_reason'] as string
    } else if (status !== undefined) {
        finishReason = status
    }

    return {
        text: texts.join(''),
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        reasoning: reasoning.length > 0 ? reasoning : undefined,
        providerEcho: echoSteps.length > 0 ? echoSteps : undefined,
        finishReason,
        usage: parseInteractionsUsage(raw['usage']),
        raw,
    }
}

function extractContentArrayText(content: unknown): string {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    const parts: string[] = []
    for (const block of content) {
        if (!isPlainObject(block)) continue
        if (block['type'] === 'text' && typeof block['text'] === 'string') {
            parts.push(block['text'] as string)
        }
    }
    return parts.join('')
}

function extractThoughtSummaryText(summary: unknown): string {
    if (typeof summary === 'string') return summary
    if (Array.isArray(summary)) return extractContentArrayText(summary)
    if (isPlainObject(summary)) {
        if (typeof summary['text'] === 'string') return summary['text'] as string
        if (summary['content'] !== undefined) return extractContentArrayText(summary['content'])
    }
    return ''
}

function extractThoughtSummaryDelta(delta: Record<string, unknown>): string {
    const content = delta['content']
    if (typeof content === 'string') return content
    if (isPlainObject(content) && typeof content['text'] === 'string') {
        return content['text'] as string
    }
    if (Array.isArray(content)) {
        const text = extractContentArrayText(content)
        if (text.length > 0) return text
    }
    if (typeof delta['text'] === 'string') return delta['text'] as string
    return ''
}

function extractIncompleteReason(obj: Record<string, unknown>): string | undefined {
    const details = obj['incomplete_details']
    if (isPlainObject(details) && typeof details['reason'] === 'string' && (details['reason'] as string).length > 0) {
        return details['reason'] as string
    }
    return undefined
}

function deriveInteractionsError(source: unknown, fallbackMessage: string): ModelPresetAdapterError {
    let code = ''
    let numericCode: number | undefined
    let message = ''

    const readErrorObject = (obj: Record<string, unknown>) => {
        if (!code) {
            if (typeof obj['code'] === 'string') code = obj['code'] as string
            else if (typeof obj['status'] === 'string') code = obj['status'] as string
        }
        if (numericCode === undefined && typeof obj['code'] === 'number') {
            numericCode = obj['code'] as number
        }
        if (!message && typeof obj['message'] === 'string') {
            message = obj['message'] as string
        }
    }

    if (Array.isArray(source)) {
        const first = source.find((item) => isPlainObject(item)) as Record<string, unknown> | undefined
        if (first) readErrorObject(first)
    } else if (isPlainObject(source)) {
        readErrorObject(source)
        if (isPlainObject(source['error'])) {
            readErrorObject(source['error'] as Record<string, unknown>)
        }
    } else if (typeof source === 'string') {
        message = source
    }

    const finalMessage = message.length > 0
        ? message
        : (code.length > 0 ? `${fallbackMessage}: ${code}` : fallbackMessage)

    const normalizedCode = code.toLowerCase()
    let kind: AdapterErrorKind | undefined
    if (
        normalizedCode === 'too_many_requests'
        || normalizedCode === 'rate_limit_exceeded'
        || normalizedCode === 'quota_exceeded'
        || normalizedCode === 'resource_exhausted'
    ) {
        kind = 'rate-limit'
    } else if (
        normalizedCode === 'invalid_request'
        || normalizedCode === 'invalid_argument'
        || normalizedCode === 'bad_request'
        || normalizedCode === 'failed_precondition'
    ) {
        kind = 'invalid-request'
    } else if (
        normalizedCode === 'authentication'
        || normalizedCode === 'unauthenticated'
        || normalizedCode === 'permission_denied'
        || normalizedCode === 'unauthorized'
    ) {
        kind = 'auth'
    } else if (normalizedCode === 'not_found') {
        kind = 'not-found'
    }

    if (kind !== undefined) {
        return new ModelPresetAdapterError(kind, finalMessage, { status: numericCode })
    }
    if (numericCode !== undefined) {
        const fromStatus = normalizeHttpStatus(numericCode, finalMessage)
        if (fromStatus) return fromStatus
    }
    return new ModelPresetAdapterError('server', finalMessage, { status: numericCode })
}

function parseInteractionsUsage(raw: unknown): AdapterUsage | undefined {
    if (!isPlainObject(raw)) return undefined
    const usage: AdapterUsage = {}
    if (typeof raw['total_input_tokens'] === 'number') {
        usage.promptTokens = raw['total_input_tokens'] as number
    }
    if (typeof raw['total_output_tokens'] === 'number') {
        usage.completionTokens = raw['total_output_tokens'] as number
    }
    if (typeof raw['total_tokens'] === 'number') {
        usage.totalTokens = raw['total_tokens'] as number
    }
    if (typeof raw['total_cached_tokens'] === 'number') {
        usage.cachedTokens = raw['total_cached_tokens'] as number
    }
    if (typeof raw['total_thought_tokens'] === 'number') {
        usage.reasoningTokens = raw['total_thought_tokens'] as number
    }
    if (
        usage.promptTokens === undefined
        && usage.completionTokens === undefined
        && usage.totalTokens === undefined
        && usage.cachedTokens === undefined
        && usage.reasoningTokens === undefined
    ) {
        return undefined
    }
    return usage
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}
