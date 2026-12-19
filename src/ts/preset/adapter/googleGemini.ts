import { beginGeminiCacheTurn, type GeminiCacheTurn } from '../cache/geminiCacheWiring'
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
    AdapterPreparedRequest,
    AdapterReasoningPart,
    AdapterToolCall,
    AdapterToolDef,
    AdapterUsage,
} from './types'
import { resolveWireModelId } from './wireInvariants'

interface GeminiPart {
    text?: string
    thought?: boolean
    thoughtSignature?: string
    inlineData?: { mimeType: string; data: string }
    functionCall?: { id?: string; name: string; args: unknown }
    functionResponse?: { id?: string; name: string; response: unknown }
}

interface GeminiContent {
    role: 'user' | 'model'
    parts: GeminiPart[]
}

// Prepared request plus the context-cache inputs only this adapter can compute:
// the wire model id and the cache boundary (last native message.cachePoint
// mapped to a `contents` index). Extra fields are invisible to previewBody,
// which serializes url/body/headers only.
interface GeminiPreparedRequest extends AdapterPreparedRequest {
    modelId: string
    cacheBoundary: number | null
}

// Context caching pre-request step. Returns null (uncached request) unless
// request.ts supplied a cache context AND the prompt carries a cachePoint AND
// the cache layer decides to participate — see beginGeminiCacheTurn.
function beginCacheTurn(
    prepared: GeminiPreparedRequest,
    options: AdapterChatOptions,
    credential: AdapterCredential | undefined,
): GeminiCacheTurn | null {
    if (!options.cache) return null
    return beginGeminiCacheTurn({
        cache: options.cache,
        url: prepared.url,
        headers: prepared.headers,
        body: prepared.body,
        modelId: prepared.modelId,
        credentialKey: credential?.apiKey,
        boundaryIndex: prepared.cacheBoundary,
        // Cache lifecycle calls use their own fetch when the caller supplies one
        // (see AdapterCacheContext.fetchImpl) — the chat fetchImpl may be a
        // server-side job fetch, which must carry the main request only.
        fetchImpl: options.cache.fetchImpl ?? options.fetchImpl,
    })
}

// A chat call that carried a cachedContent can fail because the cache resource
// is gone (server evicted it ahead of the local expiry) rather than because the
// prompt is bad. Gemini surfaces a missing/forbidden cachedContent as 404 (not
// found) or 403 (permission denied); these are the only statuses we retry
// uncached, so a genuine prompt error (e.g. 400) still propagates unchanged.
function isCacheRejection(status: number): boolean {
    return status === 404 || status === 403
}

export async function sendGoogleChatRequest(
    preset: ModelPreset,
    options: AdapterChatOptions,
    credential?: AdapterCredential,
): Promise<AdapterChatResponse> {
    const prepared = await prepareGeminiBody(preset, options, credential, false)
    const cacheTurn = beginCacheTurn(prepared, options, credential)
    const fetchImpl = options.fetchImpl ?? globalThis.fetch
    const send = (body: Record<string, unknown>): Promise<Response> => fetchImpl(prepared.url, {
        method: prepared.method,
        headers: prepared.headers,
        body: JSON.stringify(body),
        signal: options.abortSignal,
    })
    let response: Response
    try {
        response = await send(cacheTurn ? cacheTurn.body : prepared.body)
        // If an applied cachedContent was rejected (server evicted it before the
        // local expiry), the cache — not the prompt — broke this turn. Drop the
        // stale cache and retry once with the uncached body so caching never
        // takes the chat down (spec §4-4).
        if (!response.ok && cacheTurn?.appliedCache && isCacheRejection(response.status)) {
            cacheTurn.invalidateAppliedCache()
            response = await send(prepared.body)
        }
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
        throw new ModelPresetAdapterError('parse', 'Failed to parse Gemini JSON response', {
            cause: err,
        })
    }

    const parsed = parseGeminiResponse(raw)
    // Fire-and-forget cache lifecycle (create/extend/cleanup) off the observed
    // usage; never blocks or fails the response.
    cacheTurn?.finish(parsed.usage?.promptTokens)
    return parsed
}

export async function* streamGoogleChatRequest(
    preset: ModelPreset,
    options: AdapterChatOptions,
    credential?: AdapterCredential,
): AsyncGenerator<AdapterChatStreamDelta, void, void> {
    const prepared = await prepareGeminiBody(preset, options, credential, true)
    const cacheTurn = beginCacheTurn(prepared, options, credential)
    const fetchImpl = options.fetchImpl ?? globalThis.fetch
    const send = (body: Record<string, unknown>): Promise<Response> => fetchImpl(prepared.url, {
        method: prepared.method,
        headers: { ...prepared.headers, Accept: 'text/event-stream' },
        body: JSON.stringify(body),
        signal: options.abortSignal,
    })
    let response: Response
    try {
        response = await send(cacheTurn ? cacheTurn.body : prepared.body)
        // Same fallback as the non-stream path: a rejected applied cache drops
        // the stale entry and retries uncached (spec §4-4).
        if (!response.ok && cacheTurn?.appliedCache && isCacheRejection(response.status)) {
            cacheTurn.invalidateAppliedCache()
            response = await send(prepared.body)
        }
    } catch (err) {
        throw normalizeFetchError(err)
    }

    if (!response.ok) {
        throw await deriveHttpError(response)
    }

    if (!response.body) {
        throw new ModelPresetAdapterError('parse', 'Gemini stream response has no body')
    }

    try {
        // usageMetadata arrives on the last SSE chunk; capture it so the cache
        // lifecycle can run once the stream completes normally.
        let lastUsage: AdapterUsage | undefined
        for await (const event of parseSseStream(response.body)) {
            if (event.data.length === 0) continue
            let raw: unknown
            try {
                raw = JSON.parse(event.data)
            } catch (err) {
                throw new ModelPresetAdapterError(
                    'parse',
                    'Failed to parse Gemini stream chunk JSON',
                    { cause: err },
                )
            }
            const delta = parseGeminiStreamDelta(raw)
            if (delta) {
                if (delta.usage) lastUsage = delta.usage
                yield delta
            }
        }
        cacheTurn?.finish(lastUsage?.promptTokens)
    } catch (err) {
        if (err instanceof ModelPresetAdapterError) throw err
        throw normalizeFetchError(err)
    }
}

// Build the request without sending it (previewBody). The model id lives in the
// URL path for Gemini, so the preview carries it there.
export function previewGoogleChatRequest(
    preset: ModelPreset,
    options: AdapterChatOptions,
    credential?: AdapterCredential,
): Promise<AdapterPreparedRequest> {
    return prepareGeminiBody(preset, options, credential, false)
}

async function prepareGeminiBody(
    preset: ModelPreset,
    options: AdapterChatOptions,
    credential: AdapterCredential | undefined,
    stream: boolean,
): Promise<GeminiPreparedRequest> {
    const prepared = await prepareAdapterRequest({
        preset,
        credential,
        abortSignal: options.abortSignal,
    })
    // Wire invariants overwrite any customBody collisions (plan §4-5):
    //   - contents / systemInstruction → adapter owns the prompt structure
    //   - model (URL path)             → adapter selects the endpoint, not
    //                                    body.model (which Gemini ignores)
    // Resolve modelId from the preset's user values / schema, not the
    // customBody-merged body, so `customBody.model` cannot redirect the URL.
    const modelId = resolveWireModelId(preset, { vendorName: 'Google Gemini' })
    delete prepared.body.model

    const { system, chat, systemCachePoint } = collectSystemAndChat(options.messages)
    const { contents, cacheBoundary } = toGeminiContents(chat, {
        preserveLastCacheBoundary: options.cache?.promptCaching?.enabled === true,
        mergeAdjacentRoles: options.mergeAdjacentRoles === true,
    })
    // A cachePoint carried only by leading system messages (cache prompt card /
    // automaticCachePoint landing on the leading system role) used to be dropped
    // when collectSystemAndChat hoisted those messages into systemInstruction,
    // silently disabling caching. When the chat side has no cachePoint of its
    // own, fall back to boundary 0 = "cache the systemInstruction only": an
    // empty cached-prefix of contents plus the full systemInstruction (only when
    // a non-empty systemInstruction is actually emitted). A chat cachePoint
    // (including one on a non-leading system message kept in chat) always wins
    // (it is the deeper, larger cacheable prefix).
    const resolvedBoundary = cacheBoundary ?? (system.length > 0 && systemCachePoint ? 0 : null)
    prepared.body.contents = contents
    if (system.length > 0) {
        prepared.body.systemInstruction = { parts: [{ text: system }] }
    } else {
        delete prepared.body.systemInstruction
    }
    if (options.tools && options.tools.length > 0) {
        prepared.body.tools = [{ functionDeclarations: options.tools.map(toGeminiFunctionDeclaration) }]
    } else {
        // Tools are gated by the request, not customBody / additionalParams:
        // strip the whole tool-control surface when off so the OFF toggle is a
        // hard text-only gate (a lingering toolConfig would force/restrict calls).
        delete prepared.body.tools
        delete prepared.body.toolConfig
    }

    // Structured output (JSON schema). request.ts precomputed the response schema
    // object (excludes already stripped); fold it into generationConfig alongside
    // responseMimeType, merging into any customBody/user-mapped generationConfig
    // rather than clobbering it. Absent => unchanged body.
    if (options.structuredOutput?.googleResponseSchema) {
        const generationConfig: Record<string, unknown> = isPlainObject(prepared.body.generationConfig)
            ? prepared.body.generationConfig
            : {}
        generationConfig.responseMimeType = 'application/json'
        generationConfig.responseSchema = options.structuredOutput.googleResponseSchema
        prepared.body.generationConfig = generationConfig
    }

    const suffix = stream ? ':streamGenerateContent?alt=sse' : ':generateContent'
    prepared.url = `${prepared.url}/${encodeURIComponent(modelId)}${suffix}`
    return { ...prepared, modelId, cacheBoundary: resolvedBoundary }
}

function toGeminiFunctionDeclaration(tool: AdapterToolDef): Record<string, unknown> {
    return { name: tool.name, description: tool.description, parameters: tool.parameters }
}

function collectSystemAndChat(messages: AdapterChatMessage[]): {
    system: string
    chat: AdapterChatMessage[]
    // True when any leading system message carried a cachePoint. Only the
    // leading consecutive system prefix is hoisted into systemInstruction
    // (which the cache always covers), so its cachePoint would otherwise
    // vanish; the caller folds it into a boundary-0 (systemInstruction-only)
    // cache when the chat side has none. System messages appearing after the
    // first non-system turn remain in `chat` in place so dynamic tail cards
    // (e.g. Past Summary, Author's Note, postEverything) preserve recency and
    // do not invalidate the top-level systemInstruction cache.
    systemCachePoint: boolean
} {
    const systems: string[] = []
    let systemCachePoint = false
    let i = 0
    while (i < messages.length && messages[i].role === 'system') {
        systems.push(messages[i].content)
        if (messages[i].cachePoint) systemCachePoint = true
        i++
    }
    return { system: systems.join('\n\n'), chat: messages.slice(i), systemCachePoint }
}

// Build Gemini `contents`. Consecutive tool messages collapse into one `user`
// turn of `functionResponse` parts (Gemini answers tool calls on the user role).
// Non-leading `system` messages stay in original order and serialize as plain
// `user` text (without a literal `"system: "` prefix, which triggers Vertex
// role-spoofing false positives). Adjacent plain `user` turns merge into one
// `user` content to satisfy Gemini's user/model alternation rule — EXCEPT right
// after the final active `cachePoint` boundary when explicit caching is enabled
// (merging across that boundary would fold turn-varying tail text into the
// cached prefix and break prefix hashing / empty-suffix guards) or right after
// a `functionResponse` tool turn. Earlier (non-final) cachePoints do NOT split
// turns, so sliding multi-depth cachePoints (e.g. automaticCachePoint) never
// reshape earlier contents and trigger false prefix-mismatch invalidations.
// When `mergeAdjacentRoles` is enabled (`preset.alternateRole`), adjacent
// assistant ("model") turns also merge without mutating `providerEcho`.
// Assistant ("model") turns emit thought parts first (carrying thoughtSignature),
// then text, then functionCall parts — each functionCall echoing the signature
// Gemini issued, which thinking models require on the follow-up request.
//
// cacheBoundary is the context-cache boundary mapped to a contents index: the
// count of emitted contents up to AND INCLUDING the one holding the last
// message flagged cachePoint (Anthropic allows multiple incremental points;
// Gemini's single continuous prefix folds them to the deepest = the largest
// cacheable prefix). Tracking happens here, in the same pass that collapses
// tool and adjacent user turns, so the index can never drift from the wire
// shape. Leading system messages never reach this function (collectSystemAndChat
// hoists only the leading prefix into systemInstruction), so any chat-side
// cachePoint (including one on a non-leading system message) wins here; a
// cachePoint carried ONLY by leading system messages yields null here and is
// folded into a boundary-0 (systemInstruction-only) cache by prepareGeminiBody.
function toGeminiContents(
    chat: AdapterChatMessage[],
    options: { preserveLastCacheBoundary?: boolean; mergeAdjacentRoles?: boolean } = {},
): {
    contents: GeminiContent[]
    cacheBoundary: number | null
} {
    const out: GeminiContent[] = []
    let pendingFnResponses: GeminiPart[] = []
    let cacheBoundary: number | null = null
    let pendingCachePoint = false
    // Only split adjacent same-role turns at the FINAL cachePoint, and only
    // when explicit Gemini context caching is actually active on this request.
    let splitAtIndex = -1
    if (options.preserveLastCacheBoundary) {
        for (let i = chat.length - 1; i >= 0; i--) {
            if (chat[i].cachePoint) {
                splitAtIndex = i
                break
            }
        }
    }
    const mergeAdjacentModels = options.mergeAdjacentRoles === true
    // True when `out[out.length - 1]` is a plain user turn (not a tool
    // functionResponse turn) that has not been closed by `splitAtIndex`.
    let canMergeIntoLastUser = false
    // True when `out[out.length - 1]` is a model turn that has not been closed
    // by `splitAtIndex` (used only when `mergeAdjacentModels` is on).
    let canMergeIntoLastModel = false

    const flush = () => {
        if (pendingFnResponses.length > 0) {
            out.push({ role: 'user', parts: pendingFnResponses })
            pendingFnResponses = []
            canMergeIntoLastUser = false
            canMergeIntoLastModel = false
            // A collapsed tool turn carried a cachePoint: the boundary lands
            // after the content it was folded into.
            if (pendingCachePoint) {
                cacheBoundary = out.length
                pendingCachePoint = false
            }
        }
    }

    for (const [index, message] of chat.entries()) {
        if (message.role === 'tool') {
            const functionResponse: NonNullable<GeminiPart['functionResponse']> = {
                name: message.name ?? '',
                response: { result: message.content },
            }
            // Echo Gemini's call id (when present) so parallel same-name results
            // match unambiguously. Empty toolCallId → name-based matching.
            if (message.toolCallId) functionResponse.id = message.toolCallId
            pendingFnResponses.push({ functionResponse })
            if (message.cachePoint) pendingCachePoint = true
            continue
        }
        flush()
        const closesActiveCache = index === splitAtIndex
        if (message.role === 'assistant') {
            // Verbatim re-send of the model's own parts (thoughtSignatures intact)
            // when captured this request; reconstruct for history-restored turns.
            // Shallow-copy providerEcho arrays so merging a later model turn
            // never mutates the caller's retained echo array.
            const parts = Array.isArray(message.providerEcho)
                ? (message.providerEcho as GeminiPart[]).slice()
                : toModelParts(message)
            if (mergeAdjacentModels && canMergeIntoLastModel && out.length > 0) {
                mergeParts(out[out.length - 1].parts, parts)
            } else {
                out.push({ role: 'model', parts })
            }
            canMergeIntoLastUser = false
            canMergeIntoLastModel = !closesActiveCache
        } else {
            // Both `user` and non-leading `system` messages serialize as plain
            // `user` turns without any literal `"system: "` prefix.
            const parts = toUserParts(message)
            if (canMergeIntoLastUser && out.length > 0) {
                mergeParts(out[out.length - 1].parts, parts)
            } else {
                out.push({ role: 'user', parts })
            }
            canMergeIntoLastUser = !closesActiveCache
            canMergeIntoLastModel = false
        }
        if (message.cachePoint) cacheBoundary = out.length
    }
    flush()
    return { contents: out, cacheBoundary }
}

function isPlainTextPart(part: GeminiPart | undefined): part is { text: string } {
    return part !== undefined
        && typeof part.text === 'string'
        && part.thought === undefined
        && part.thoughtSignature === undefined
        && part.inlineData === undefined
        && part.functionCall === undefined
        && part.functionResponse === undefined
}

// Merge `nextParts` onto an existing content's `targetParts` without mutating
// any part objects in place (callers may retain `providerEcho` part objects for
// verbatim re-send on later turns). Adjacent plain text parts join with `\n\n`
// (avoiding stray separators around empty placeholder text parts); multimodal
// and signed parts append in order.
function mergeParts(targetParts: GeminiPart[], nextParts: GeminiPart[]): void {
    if (nextParts.length === 0) return
    if (nextParts.length === 1 && isPlainTextPart(nextParts[0]) && nextParts[0].text === '') {
        return
    }
    if (targetParts.length === 1 && isPlainTextPart(targetParts[0]) && targetParts[0].text === '') {
        targetParts.splice(0, 1, ...nextParts)
        return
    }
    const prevLast = targetParts[targetParts.length - 1]
    const nextFirst = nextParts[0]
    if (isPlainTextPart(prevLast) && isPlainTextPart(nextFirst)) {
        if (nextFirst.text.length > 0) {
            targetParts[targetParts.length - 1] = {
                ...prevLast,
                text: prevLast.text.length > 0
                    ? `${prevLast.text}\n\n${nextFirst.text}`
                    : nextFirst.text,
            }
        }
        targetParts.push(...nextParts.slice(1))
        return
    }
    targetParts.push(...nextParts)
}

// A user turn: the text part (when non-empty) followed by one inlineData part per
// image. Gemini wants the raw base64 + mimeType split out of the data URL.
function toUserParts(message: AdapterChatMessage): GeminiPart[] {
    const parts: GeminiPart[] = []
    if (message.content.length > 0) parts.push({ text: message.content })
    for (const img of message.images ?? []) {
        parts.push({ inlineData: { mimeType: img.mime ?? 'image/png', data: img.base64 } })
    }
    // Gemini rejects an empty parts array; keep at least one part.
    if (parts.length === 0) parts.push({ text: '' })
    return parts
}

function toModelParts(message: AdapterChatMessage): GeminiPart[] {
    const parts: GeminiPart[] = []
    for (const part of message.reasoning ?? []) {
        if (part.text !== undefined) {
            parts.push({ text: part.text, thought: true, thoughtSignature: part.signature })
        }
    }
    if (message.content.length > 0) {
        parts.push({ text: message.content })
    }
    for (const call of message.toolCalls ?? []) {
        const functionCall: NonNullable<GeminiPart['functionCall']> = { name: call.name, args: parseToolArgs(call.arguments) }
        if (call.id) functionCall.id = call.id
        const fc: GeminiPart = { functionCall }
        if (call.signature) fc.thoughtSignature = call.signature
        parts.push(fc)
    }
    if (parts.length === 0) parts.push({ text: '' })
    return parts
}

function parseToolArgs(args: string): unknown {
    if (!args) return {}
    try {
        return JSON.parse(args)
    } catch {
        return {}
    }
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
export function parseGeminiResponse(raw: unknown): AdapterChatResponse {
    if (!isPlainObject(raw)) {
        throw new ModelPresetAdapterError('parse', 'Gemini response is not an object')
    }
    const candidates = raw['candidates']
    if (!Array.isArray(candidates) || candidates.length === 0) {
        // Per Google docs, no-candidates responses signal that the prompt
        // itself was rejected. Surface promptFeedback.blockReason as a
        // non-retryable invalid-request rather than misclassifying as parser
        // failure (which would otherwise be retry/fallback eligible).
        throwIfPromptBlocked(raw['promptFeedback'])
        throw new ModelPresetAdapterError('parse', 'Gemini response has no candidates')
    }
    const first = candidates[0]
    if (!isPlainObject(first)) {
        throw new ModelPresetAdapterError('parse', 'First Gemini candidate is not an object')
    }
    const parsed = parseGeminiParts(first['content'])
    const finishReason = typeof first['finishReason'] === 'string'
        ? (first['finishReason'] as string)
        : undefined
    const echoParts = isPlainObject(first['content']) && Array.isArray((first['content'] as Record<string, unknown>)['parts'])
        ? (first['content'] as Record<string, unknown>)['parts']
        : undefined
    return {
        text: parsed.text,
        toolCalls: parsed.toolCalls.length > 0 ? parsed.toolCalls : undefined,
        reasoning: parsed.reasoning.length > 0 ? parsed.reasoning : undefined,
        // Keep the raw parts so a tool follow-up resends the model turn verbatim —
        // Gemini requires every thoughtSignature back on the exact part it issued,
        // including signatures on plain text parts.
        providerEcho: echoParts,
        finishReason,
        usage: parseGeminiUsage(raw['usageMetadata']),
        raw,
    }
}

// Split a Gemini candidate's content into visible text, tool calls, and reasoning
// (thought) parts. functionCall parts carry a thoughtSignature that thinking
// models require echoed back on the follow-up request.
function parseGeminiParts(content: unknown): {
    text: string
    toolCalls: AdapterToolCall[]
    reasoning: AdapterReasoningPart[]
} {
    const text: string[] = []
    const toolCalls: AdapterToolCall[] = []
    const reasoning: AdapterReasoningPart[] = []
    if (isPlainObject(content) && Array.isArray(content['parts'])) {
        for (const part of content['parts']) {
            if (!isPlainObject(part)) continue
            const signature = typeof part['thoughtSignature'] === 'string'
                ? (part['thoughtSignature'] as string)
                : undefined
            const fn = part['functionCall']
            if (isPlainObject(fn) && typeof fn['name'] === 'string') {
                toolCalls.push({
                    // Keep Gemini's real call id when present so it round-trips on
                    // the wire (functionCall/functionResponse id matching for
                    // same-name parallel calls). When omitted, leave it empty:
                    // encodeToolCall mints a unique KV key (`|| v4()`), and the
                    // wire falls back to name-based matching.
                    id: typeof fn['id'] === 'string' ? (fn['id'] as string) : '',
                    name: fn['name'] as string,
                    arguments: JSON.stringify(fn['args'] ?? {}),
                    signature,
                })
            } else if (part['thought'] === true && typeof part['text'] === 'string') {
                reasoning.push({ text: part['text'] as string, signature })
            } else if (typeof part['text'] === 'string') {
                text.push(part['text'] as string)
            }
        }
    }
    return { text: text.join(''), toolCalls, reasoning }
}

// Exported (pure) for job-journal recovery replay (process/request/jobRecovery.ts).
export function parseGeminiStreamDelta(raw: unknown): AdapterChatStreamDelta | null {
    if (!isPlainObject(raw)) return null
    // Surface stream-level prompt blocks the same way as non-stream so the
    // user sees a real error instead of an empty stream that ends silently.
    throwIfPromptBlocked(raw['promptFeedback'])
    const candidates = raw['candidates']
    let textDelta = ''
    let reasoningDelta = ''
    let finishReason: string | undefined
    if (Array.isArray(candidates) && candidates.length > 0 && isPlainObject(candidates[0])) {
        const first = candidates[0] as Record<string, unknown>
        const split = splitStreamParts(first['content'])
        textDelta = split.text
        reasoningDelta = split.reasoning
        if (typeof first['finishReason'] === 'string') {
            finishReason = first['finishReason'] as string
        }
    }
    const usage = parseGeminiUsage(raw['usageMetadata'])
    if (textDelta.length === 0 && reasoningDelta.length === 0 && finishReason === undefined && usage === undefined) {
        return null
    }
    return { textDelta, reasoningDelta: reasoningDelta.length > 0 ? reasoningDelta : undefined, finishReason, usage, raw }
}

function throwIfPromptBlocked(feedback: unknown): void {
    if (!isPlainObject(feedback)) return
    const reason = feedback['blockReason']
    if (typeof reason !== 'string' || reason.length === 0) return
    const message = typeof feedback['blockReasonMessage'] === 'string' && (feedback['blockReasonMessage'] as string).length > 0
        ? (feedback['blockReasonMessage'] as string)
        : reason
    throw new ModelPresetAdapterError(
        'invalid-request',
        `Gemini blocked the prompt: ${message}`,
        { retryable: false, fallbackEligible: false },
    )
}

// Split a streamed candidate's parts into visible text vs reasoning (thought)
// text. Thought parts carry `thought: true`; merging them into the visible text
// would leak the model's internal reasoning into the saved answer.
function splitStreamParts(content: unknown): { text: string; reasoning: string } {
    if (!isPlainObject(content)) return { text: '', reasoning: '' }
    const parts = content['parts']
    if (!Array.isArray(parts)) return { text: '', reasoning: '' }
    let text = ''
    let reasoning = ''
    for (const part of parts) {
        if (!isPlainObject(part) || typeof part['text'] !== 'string') continue
        if (part['thought'] === true) reasoning += part['text'] as string
        else text += part['text'] as string
    }
    return { text, reasoning }
}

function parseGeminiUsage(raw: unknown): AdapterUsage | undefined {
    if (!isPlainObject(raw)) return undefined
    const usage: AdapterUsage = {}
    if (typeof raw['promptTokenCount'] === 'number') {
        usage.promptTokens = raw['promptTokenCount'] as number
    }
    if (typeof raw['candidatesTokenCount'] === 'number') {
        usage.completionTokens = raw['candidatesTokenCount'] as number
    }
    if (typeof raw['totalTokenCount'] === 'number') {
        usage.totalTokens = raw['totalTokenCount'] as number
    }
    if (typeof raw['cachedContentTokenCount'] === 'number') {
        usage.cachedTokens = raw['cachedContentTokenCount'] as number
    }
    if (
        usage.promptTokens === undefined
        && usage.completionTokens === undefined
        && usage.totalTokens === undefined
        && usage.cachedTokens === undefined
    ) {
        return undefined
    }
    return usage
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}
