import { describe, expect, test, vi } from 'vitest'
import { loadBundledRegistry, resolveSnapshot } from '../registry'
import type { ModelPreset } from '../types'
import { ModelPresetAdapterError } from './error'
import {
    isGoogleInteractionsStreamDone,
    parseGoogleInteractionsResponse,
    parseGoogleInteractionsSseEvent,
    parseGoogleInteractionsStreamEvent,
    previewGoogleInteractionsRequest,
    sendGoogleInteractionsRequest,
    streamGoogleInteractionsRequest,
} from './googleInteractions'

function bundledPreset(
    profileId: string,
    overrides: Partial<ModelPreset> = {},
): ModelPreset {
    const registry = loadBundledRegistry()
    const snapshot = resolveSnapshot(registry, profileId)
    return {
        id: 'preset-interactions',
        name: 'Interactions Test',
        profileSnapshot: snapshot,
        userValues: { apiKey: 'test-key' },
        createdAt: 1,
        updatedAt: 1,
        ...overrides,
    }
}

function makeSseResponse(chunks: string[]): Response {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) {
                controller.enqueue(encoder.encode(chunk))
            }
            controller.close()
        },
    })
    return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
    })
}

describe('googleInteractions request building & wire invariants', () => {
    test('builds Google AI Studio request with default v1beta URL, Api-Revision header, store:false, and snake_case generation_config', async () => {
        const preset = bundledPreset('google-interactions:gemini-4-neon', {
            userValues: {
                apiKey: 'AIza-demo',
                thinkingLevel: 'high',
                thinkingSummaries: 'auto',
                maxOutputTokens: 16384,
                seed: 42,
                stopSequences: ['END'],
            },
        })
        const prepared = await previewGoogleInteractionsRequest(
            preset,
            { messages: [{ role: 'user', content: 'Hello' }] },
            { apiKey: 'AIza-demo' },
        )

        expect(prepared.url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions')
        expect(prepared.headers['x-goog-api-key']).toBe('AIza-demo')
        expect(prepared.headers['Api-Revision']).toBe('2026-05-20')
        expect(prepared.body.model).toBe('gemini-4-neon')
        expect(prepared.body.store).toBe(false)
        expect(prepared.body.stream).toBeUndefined()
        expect(prepared.body.generation_config).toEqual({
            max_output_tokens: 16384,
            thinking_level: 'high',
            thinking_summaries: 'auto',
            seed: 42,
            stop_sequences: ['END'],
        })
        expect(prepared.body.input).toEqual([
            { type: 'user_input', content: [{ type: 'text', text: 'Hello' }] },
        ])
    })

    test('builds Vertex AI v1beta1 interactions URL with shared quota headers and optional override', async () => {
        const preset = bundledPreset('vertex-gemini-interactions:gemini-4-carbon', {
            userValues: {
                projectId: 'my-gcp-project',
                location: 'us-central1',
                sharedRequestType: 'flex',
                endpointUrl: '',
            },
        })
        const prepared = await previewGoogleInteractionsRequest(
            preset,
            { messages: [{ role: 'user', content: 'Hi' }] },
            // Already-exchanged bearer token bypasses OAuth network call in buildPreparedRequest via custom static?
            // Note: prepareAdapterRequest runs resolveAdapterCredential for google-service-account.
            // Override auth kind to bearer for pure URL assembly check below; full SA OAuth is covered in vertexIntegration.test.ts.
            { apiKey: 'ya29.tok' },
        ).catch(() => null)
        expect(prepared).toBeNull() // invalid SA JSON fails cleanly

        const bearerVertex = bundledPreset('vertex-gemini-interactions:gemini-4-carbon', {
            userValues: {
                projectId: 'my-gcp-project',
                location: 'us-central1',
                sharedRequestType: 'flex',
                endpointUrl: '',
            },
        })
        bearerVertex.profileSnapshot = {
            ...bearerVertex.profileSnapshot,
            auth: { kind: 'bearer', fields: ['apiKey'] },
        }
        const ok = await previewGoogleInteractionsRequest(
            bearerVertex,
            { messages: [{ role: 'user', content: 'Hi' }] },
            { apiKey: 'ya29.tok' },
        )
        expect(ok.url).toBe('https://us-central1-aiplatform.googleapis.com/v1beta1/projects/my-gcp-project/locations/us-central1/interactions')
        expect(ok.headers['Authorization']).toBe('Bearer ya29.tok')
        expect(ok.headers['Api-Revision']).toBe('2026-05-20')
        expect(ok.headers['X-Vertex-AI-LLM-Request-Type']).toBe('shared')
        expect(ok.headers['X-Vertex-AI-LLM-Shared-Request-Type']).toBe('flex')
        expect(ok.body.model).toBe('gemini-4-carbon')
    })

    test('allows Api-Revision removal via {{none}}, endpointUrl override/blank fallback, store:true opt-in, and blocks customBody.model hijacking', async () => {
        const preset = bundledPreset('google-interactions:gemini-4-neon', {
            userValues: {
                apiKey: 'AIza-demo',
                modelId: 'gemini-5-future',
                endpointUrl: 'https://proxy.example.com/v1/interactions',
                store: true,
            },
            customBody: { model: 'hijacked-model' },
            additionalParamsText: 'header::Api-Revision={{none}}',
        })
        const prepared = await previewGoogleInteractionsRequest(
            preset,
            { messages: [{ role: 'user', content: 'Test' }] },
            { apiKey: 'AIza-demo' },
        )
        expect(prepared.url).toBe('https://proxy.example.com/v1/interactions')
        expect(prepared.headers['Api-Revision']).toBeUndefined()
        expect(prepared.body.model).toBe('gemini-5-future')
        expect(prepared.body.store).toBe(true)

        // Blank endpointUrl on static profile with a default URL falls back cleanly
        const fallbackPreset = bundledPreset('google-interactions:gemini-4-neon', {
            userValues: { apiKey: 'AIza-demo', endpointUrl: '   ' },
        })
        const fallback = await previewGoogleInteractionsRequest(
            fallbackPreset,
            { messages: [{ role: 'user', content: 'Test' }] },
            { apiKey: 'AIza-demo' },
        )
        expect(fallback.url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions')
    })
})

describe('googleInteractions system_input & message serialization', () => {
    const preset = bundledPreset('google-interactions:gemini-4-neon')

    test('hoists only leading system prefix to system_instruction and promotes model->system->user to native system_input', async () => {
        const prepared = await previewGoogleInteractionsRequest(
            preset,
            {
                messages: [
                    { role: 'system', content: 'Core rule 1' },
                    { role: 'system', content: 'Core rule 2' },
                    { role: 'user', content: 'Static lore' },
                    { role: 'assistant', content: 'Opening response' },
                    { role: 'system', content: 'Past Summary' },
                    { role: 'system', content: 'Author Note' },
                    { role: 'user', content: 'Player action' },
                ],
            },
            { apiKey: 'k' },
        )

        expect(prepared.body.system_instruction).toBe('Core rule 1\n\nCore rule 2')
        expect(prepared.body.input).toEqual([
            { type: 'user_input', content: [{ type: 'text', text: 'Static lore' }] },
            { type: 'model_output', content: [{ type: 'text', text: 'Opening response' }] },
            { type: 'system_input', content: [{ type: 'text', text: 'Past Summary\n\nAuthor Note' }] },
            { type: 'user_input', content: [{ type: 'text', text: 'Player action' }] },
        ])
        expect(JSON.stringify(prepared.body)).not.toContain('system: ')
    })

    test('demotes user->system->user to unprefixed merged user_input (never emits system_input after user_input)', async () => {
        const prepared = await previewGoogleInteractionsRequest(
            preset,
            {
                messages: [
                    { role: 'system', content: 'Top sys' },
                    { role: 'user', content: 'Lore block' },
                    { role: 'system', content: 'Dynamic rule' },
                    { role: 'user', content: 'User turn' },
                ],
            },
            { apiKey: 'k' },
        )

        expect(prepared.body.system_instruction).toBe('Top sys')
        expect(prepared.body.input).toEqual([
            {
                type: 'user_input',
                content: [{ type: 'text', text: 'Lore block\n\nDynamic rule\n\nUser turn' }],
            },
        ])
    })

    test('demotes system after function_result to unprefixed user_input (never emits function_result->system_input)', async () => {
        const prepared = await previewGoogleInteractionsRequest(
            preset,
            {
                messages: [
                    { role: 'user', content: 'Check weather' },
                    {
                        role: 'assistant',
                        content: '',
                        toolCalls: [{ id: 'call-1', name: 'get_weather', arguments: '{"city":"Seoul"}' }],
                    },
                    { role: 'tool', toolCallId: 'call-1', name: 'get_weather', content: '{"temp":20}' },
                    { role: 'system', content: 'Depth 0 note' },
                    { role: 'user', content: 'Summarize' },
                ],
            },
            { apiKey: 'k' },
        )

        expect(prepared.body.input).toEqual([
            { type: 'user_input', content: [{ type: 'text', text: 'Check weather' }] },
            { type: 'function_call', id: 'call-1', name: 'get_weather', arguments: { city: 'Seoul' } },
            { type: 'function_result', call_id: 'call-1', name: 'get_weather', result: [{ type: 'text', text: '{"temp":20}' }] },
            { type: 'user_input', content: [{ type: 'text', text: 'Depth 0 note\n\nSummarize' }] },
        ])
    })

    test('demotes trailing system cards without inventing a dummy trailing user turn', async () => {
        // Trailing after user -> merged into user_input
        const afterUser = await previewGoogleInteractionsRequest(
            preset,
            {
                messages: [
                    { role: 'user', content: 'Hello' },
                    { role: 'assistant', content: 'Hi' },
                    { role: 'user', content: 'Action' },
                    { role: 'system', content: 'PostEverything card' },
                ],
            },
            { apiKey: 'k' },
        )
        expect(afterUser.body.input).toEqual([
            { type: 'user_input', content: [{ type: 'text', text: 'Hello' }] },
            { type: 'model_output', content: [{ type: 'text', text: 'Hi' }] },
            { type: 'user_input', content: [{ type: 'text', text: 'Action\n\nPostEverything card' }] },
        ])

        // Trailing after assistant -> standalone unprefixed user_input
        const afterModel = await previewGoogleInteractionsRequest(
            preset,
            {
                messages: [
                    { role: 'user', content: 'Hello' },
                    { role: 'assistant', content: 'Hi' },
                    { role: 'system', content: 'Tail instruction' },
                ],
            },
            { apiKey: 'k' },
        )
        expect(afterModel.body.input).toEqual([
            { type: 'user_input', content: [{ type: 'text', text: 'Hello' }] },
            { type: 'model_output', content: [{ type: 'text', text: 'Hi' }] },
            { type: 'user_input', content: [{ type: 'text', text: 'Tail instruction' }] },
        ])
    })

    test('demotes model->system->assistant to unprefixed user_input and guards system-only prompts from empty input[]', async () => {
        const beforeAssistant = await previewGoogleInteractionsRequest(
            preset,
            {
                messages: [
                    { role: 'user', content: 'Hi' },
                    { role: 'assistant', content: 'Part 1' },
                    { role: 'system', content: 'Nudge' },
                    { role: 'assistant', content: 'Part 2' },
                ],
            },
            { apiKey: 'k' },
        )
        expect(beforeAssistant.body.input).toEqual([
            { type: 'user_input', content: [{ type: 'text', text: 'Hi' }] },
            { type: 'model_output', content: [{ type: 'text', text: 'Part 1' }] },
            { type: 'user_input', content: [{ type: 'text', text: 'Nudge' }] },
            { type: 'model_output', content: [{ type: 'text', text: 'Part 2' }] },
        ])

        const systemOnly = await previewGoogleInteractionsRequest(
            preset,
            { messages: [{ role: 'system', content: 'Summarize only' }] },
            { apiKey: 'k' },
        )
        expect(systemOnly.body.system_instruction).toBe('Summarize only')
        expect(systemOnly.body.input).toEqual([
            { type: 'user_input', content: [{ type: 'text', text: ' ' }] },
        ])
    })

    test('drops empty leading and non-leading system cards (no phantom user_input or whitespace-only system_instruction) and demotes system-with-images', async () => {
        // Empty leading systems omit system_instruction; leading empty before real text doesn't prepend "\n\n"
        const emptyLeading = await previewGoogleInteractionsRequest(
            preset,
            {
                messages: [
                    { role: 'system', content: '' },
                    { role: 'system', content: '' },
                    { role: 'user', content: 'Hi' },
                ],
            },
            { apiKey: 'k' },
        )
        expect(emptyLeading.body.system_instruction).toBeUndefined()

        const mixedLeading = await previewGoogleInteractionsRequest(
            preset,
            {
                messages: [
                    { role: 'system', content: '' },
                    { role: 'system', content: 'Main' },
                    { role: 'user', content: 'Hi' },
                ],
            },
            { apiKey: 'k' },
        )
        expect(mixedLeading.body.system_instruction).toBe('Main')

        // Empty trailing system after model_output must not invent an empty trailing user_input
        const trailingAfterModel = await previewGoogleInteractionsRequest(
            preset,
            {
                messages: [
                    { role: 'user', content: 'Hi' },
                    { role: 'assistant', content: 'Hello' },
                    { role: 'system', content: '' },
                ],
            },
            { apiKey: 'k' },
        )
        expect(trailingAfterModel.body.input).toEqual([
            { type: 'user_input', content: [{ type: 'text', text: 'Hi' }] },
            { type: 'model_output', content: [{ type: 'text', text: 'Hello' }] },
        ])

        // Empty trailing system after function_result must not append empty user_input
        const trailingAfterTool = await previewGoogleInteractionsRequest(
            preset,
            {
                messages: [
                    { role: 'user', content: 'Go' },
                    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'fn', arguments: '{}' }] },
                    { role: 'tool', toolCallId: 'c1', name: 'fn', content: 'ok' },
                    { role: 'system', content: '' },
                ],
            },
            { apiKey: 'k' },
        )
        expect(trailingAfterTool.body.input).toEqual([
            { type: 'user_input', content: [{ type: 'text', text: 'Go' }] },
            { type: 'function_call', id: 'c1', name: 'fn', arguments: {} },
            { type: 'function_result', call_id: 'c1', name: 'fn', result: [{ type: 'text', text: 'ok' }] },
        ])

        // Empty system between two assistant turns preserves mergeAdjacentRoles
        const betweenAssistants = await previewGoogleInteractionsRequest(
            preset,
            {
                mergeAdjacentRoles: true,
                messages: [
                    { role: 'user', content: 'Hi' },
                    { role: 'assistant', content: 'Part 1' },
                    { role: 'system', content: '' },
                    { role: 'assistant', content: 'Part 2' },
                ],
            },
            { apiKey: 'k' },
        )
        expect(betweenAssistants.body.input).toEqual([
            { type: 'user_input', content: [{ type: 'text', text: 'Hi' }] },
            { type: 'model_output', content: [{ type: 'text', text: 'Part 1\n\nPart 2' }] },
        ])

        // Empty system between model_output and user is skipped cleanly
        const betweenModelAndUser = await previewGoogleInteractionsRequest(
            preset,
            {
                messages: [
                    { role: 'user', content: 'u1' },
                    { role: 'assistant', content: 'a1' },
                    { role: 'system', content: '' },
                    { role: 'user', content: 'u2' },
                ],
            },
            { apiKey: 'k' },
        )
        expect(betweenModelAndUser.body.input).toEqual([
            { type: 'user_input', content: [{ type: 'text', text: 'u1' }] },
            { type: 'model_output', content: [{ type: 'text', text: 'a1' }] },
            { type: 'user_input', content: [{ type: 'text', text: 'u2' }] },
        ])

        // Non-leading system with images demotes to merged user_input instead of system_input
        const sysWithImage = await previewGoogleInteractionsRequest(
            preset,
            {
                messages: [
                    { role: 'user', content: 'u1' },
                    { role: 'assistant', content: 'a1' },
                    { role: 'system', content: 'Ref', images: [{ kind: 'image', base64: 'IMG=', mime: 'image/png' }] },
                    { role: 'user', content: 'u2' },
                ],
            },
            { apiKey: 'k' },
        )
        expect(sysWithImage.body.input).toEqual([
            { type: 'user_input', content: [{ type: 'text', text: 'u1' }] },
            { type: 'model_output', content: [{ type: 'text', text: 'a1' }] },
            {
                type: 'user_input',
                content: [
                    { type: 'text', text: 'Ref' },
                    { type: 'image', mime_type: 'image/png', data: 'IMG=' },
                    { type: 'text', text: 'u2' },
                ],
            },
        ])
    })

    test('merges adjacent assistant turns when mergeAdjacentRoles is true and preserves providerEcho immutably', async () => {
        const echo = [
            { type: 'user_input', content: [{ type: 'text', text: 'should-be-stripped' }] },
            { type: 'thought', signature: 'sig-abc', summary: [{ type: 'text', text: 'hmm' }] },
            { type: 'model_output', content: [{ type: 'text', text: 'Echoed answer' }] },
            { type: 'future_step', payload: { x: 1 } },
        ]
        const echoSnapshot = structuredClone(echo)

        const prepared = await previewGoogleInteractionsRequest(
            preset,
            {
                mergeAdjacentRoles: true,
                messages: [
                    { role: 'user', content: 'u1' },
                    { role: 'assistant', content: 'a1' },
                    { role: 'assistant', content: 'a2' },
                    { role: 'system', content: 'Mid steer' },
                    { role: 'user', content: 'u2' },
                    { role: 'assistant', content: 'ignored', providerEcho: echo },
                    { role: 'assistant', content: 'after echo' },
                ],
            },
            { apiKey: 'k' },
        )

        expect(echo).toEqual(echoSnapshot)
        expect(prepared.body.input).toEqual([
            { type: 'user_input', content: [{ type: 'text', text: 'u1' }] },
            { type: 'model_output', content: [{ type: 'text', text: 'a1\n\na2' }] },
            { type: 'system_input', content: [{ type: 'text', text: 'Mid steer' }] },
            { type: 'user_input', content: [{ type: 'text', text: 'u2' }] },
            { type: 'thought', signature: 'sig-abc', summary: [{ type: 'text', text: 'hmm' }] },
            { type: 'model_output', content: [{ type: 'text', text: 'Echoed answer' }] },
            { type: 'future_step', payload: { x: 1 } },
            { type: 'model_output', content: [{ type: 'text', text: 'after echo' }] },
        ])
    })

    test('serializes vision images, function tools, response_format, and strips tool controls when tools are off', async () => {
        const withToolsAndSchema = await previewGoogleInteractionsRequest(
            preset,
            {
                messages: [
                    {
                        role: 'user',
                        content: 'Look at this',
                        images: [{ kind: 'image', base64: 'AAA=', mime: 'image/webp' }],
                    },
                ],
                tools: [
                    {
                        name: 'lookup',
                        description: 'Find info',
                        parameters: { type: 'object', properties: { q: { type: 'string' } } },
                    },
                ],
                structuredOutput: {
                    googleResponseSchema: { type: 'object', properties: { answer: { type: 'string' } } },
                },
            },
            { apiKey: 'k' },
        )

        expect(withToolsAndSchema.body.input).toEqual([
            {
                type: 'user_input',
                content: [
                    { type: 'text', text: 'Look at this' },
                    { type: 'image', mime_type: 'image/webp', data: 'AAA=' },
                ],
            },
        ])
        expect(withToolsAndSchema.body.tools).toEqual([
            {
                type: 'function',
                name: 'lookup',
                description: 'Find info',
                parameters: { type: 'object', properties: { q: { type: 'string' } } },
            },
        ])
        expect(withToolsAndSchema.body.response_format).toEqual({
            type: 'text',
            mime_type: 'application/json',
            schema: { type: 'object', properties: { answer: { type: 'string' } } },
        })

        // Tools OFF strips both top-level tool_choice and generation_config.tool_choice
        const smuggledPreset = bundledPreset('google-interactions:gemini-4-neon', {
            customBody: {
                tools: [{ type: 'function', name: 'sneaky' }],
                tool_choice: 'any',
                generation_config: { tool_choice: 'any', seed: 7 },
            },
        })
        const stripped = await previewGoogleInteractionsRequest(
            smuggledPreset,
            { messages: [{ role: 'user', content: 'Text only' }] },
            { apiKey: 'k' },
        )
        expect(stripped.body.tools).toBeUndefined()
        expect(stripped.body.tool_choice).toBeUndefined()
        expect((stripped.body.generation_config as Record<string, unknown>).tool_choice).toBeUndefined()
        expect((stripped.body.generation_config as Record<string, unknown>).seed).toBe(7)
    })
})

describe('googleInteractions response & SSE parsing', () => {
    test('parses non-stream steps (thought, model_output, function_call, unknown), providerEcho, and usage', () => {
        const raw = {
            id: 'int_1',
            status: 'completed',
            steps: [
                { type: 'thought', signature: 'sig-1', summary: [{ type: 'text', text: 'Thinking step' }] },
                { type: 'model_output', content: [{ type: 'text', text: 'Final answer' }] },
                { type: 'function_call', id: 'fc-1', name: 'roll', arguments: { sides: 20 } },
                { type: 'unknown_future_step', value: 123 },
            ],
            usage: {
                total_input_tokens: 1000,
                total_output_tokens: 200,
                total_tokens: 1200,
                total_cached_tokens: 800,
                total_thought_tokens: 50,
            },
        }
        const parsed = parseGoogleInteractionsResponse(raw)
        expect(parsed.text).toBe('Final answer')
        expect(parsed.reasoning).toEqual([{ text: 'Thinking step', signature: 'sig-1' }])
        expect(parsed.toolCalls).toEqual([{ id: 'fc-1', name: 'roll', arguments: '{"sides":20}', signature: undefined }])
        expect(parsed.providerEcho).toEqual(raw.steps)
        expect(parsed.finishReason).toBe('completed')
        expect(parsed.usage).toEqual({
            promptTokens: 1000,
            completionTokens: 200,
            totalTokens: 1200,
            cachedTokens: 800,
            reasoningTokens: 50,
        })
    })

    test('preserves partial text on status=incomplete and throws classified errors on failed/rate-limited responses', () => {
        const incomplete = parseGoogleInteractionsResponse({
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Cut off' }] }],
        })
        expect(incomplete.text).toBe('Cut off')
        expect(incomplete.finishReason).toBe('max_output_tokens')

        expect(() =>
            parseGoogleInteractionsResponse({
                status: 'failed',
                error: { code: 'too_many_requests', message: 'Quota hit' },
            }),
        ).toThrowError(ModelPresetAdapterError)

        try {
            parseGoogleInteractionsResponse({
                status: 'failed',
                error: { code: 'too_many_requests', message: 'Quota hit' },
            })
        } catch (err) {
            expect((err as ModelPresetAdapterError).kind).toBe('rate-limit')
            expect((err as ModelPresetAdapterError).message).toBe('Quota hit')
        }
    })

    test('streams step.delta text + thought_summary (delta.content.text), stops on [DONE], and does not double text on interaction.completed', async () => {
        const preset = bundledPreset('google-interactions:gemini-4-neon')
        let seenHeaders: Record<string, string> | undefined
        let seenBody: Record<string, unknown> | undefined
        const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
            seenHeaders = init?.headers as Record<string, string>
            seenBody = JSON.parse(String(init?.body))
            return makeSseResponse([
                'event: interaction.start\ndata: {"event_type":"interaction.start","interaction":{"id":"i1"}}\n\n',
                'event: step.delta\ndata: {"event_type":"step.delta","delta":{"type":"thought_summary","content":{"type":"text","text":"Plan A"}}}\n\n',
                'event: interaction.step.delta\ndata: {"event_type":"interaction.step.delta","delta":{"type":"text","text":"Hello "}}\n\n',
                'event: content.delta\ndata: {"event_type":"content.delta","delta":{"type":"text","text":"world"}}\n\n',
                'event: step.delta\ndata: {"event_type":"step.delta","delta":{"type":"future_unknown","foo":"bar"}}\n\n',
                'event: interaction.completed\ndata: {"event_type":"interaction.completed","interaction":{"status":"completed","steps":[{"type":"model_output","content":[{"type":"text","text":"Hello world"}]}],"usage":{"total_input_tokens":50,"total_output_tokens":10,"total_cached_tokens":30,"total_thought_tokens":4}}}\n\n',
                'event: done\ndata: [DONE]\n\n',
            ])
        }) as unknown as typeof fetch

        const deltas = []
        for await (const d of streamGoogleInteractionsRequest(
            preset,
            { messages: [{ role: 'user', content: 'Hi' }], fetchImpl },
            { apiKey: 'k' },
        )) {
            deltas.push(d)
        }

        expect(seenHeaders?.Accept).toBe('text/event-stream')
        expect(seenBody?.stream).toBe(true)
        expect(deltas.map((d) => d.reasoningDelta).filter(Boolean)).toEqual(['Plan A'])
        expect(deltas.map((d) => d.textDelta).join('')).toBe('Hello world')
        const last = deltas[deltas.length - 1]
        expect(last.finishReason).toBe('completed')
        expect(last.usage).toEqual({
            promptTokens: 50,
            completionTokens: 10,
            cachedTokens: 30,
            reasoningTokens: 4,
        })
    })

    test('surfaces mid-stream SSE error and interaction.failed events cleanly', () => {
        expect(isGoogleInteractionsStreamDone({ event: 'done', data: '[DONE]' })).toBe(true)
        expect(isGoogleInteractionsStreamDone({ data: '[DONE]' })).toBe(true)
        expect(parseGoogleInteractionsSseEvent({ event: 'done', data: '[DONE]' })).toBe('done')

        expect(() =>
            parseGoogleInteractionsStreamEvent({
                event_type: 'error',
                error: { code: 'invalid_request', message: 'Bad step order' },
            }),
        ).toThrowError(/Bad step order/)

        expect(() =>
            parseGoogleInteractionsStreamEvent({
                event_type: 'interaction.status_update',
                interaction: { status: 'failed', error: { code: 'server_error', message: 'Internal boom' } },
            }),
        ).toThrowError(/Internal boom/)

        expect(() =>
            parseGoogleInteractionsSseEvent({ event: 'error', data: 'raw stream failure' }),
        ).toThrowError(/raw stream failure/)

        // Empty `event: error` must throw instead of being silently dropped
        expect(() =>
            parseGoogleInteractionsSseEvent({ event: 'error', data: '' }),
        ).toThrowError(ModelPresetAdapterError)

        // Header-less / event_type-less `{"error": ...}` frame must throw and classify gRPC/Interactions codes
        try {
            parseGoogleInteractionsStreamEvent({
                error: { code: 401, status: 'UNAUTHENTICATED', message: 'Invalid token' },
            })
            throw new Error('expected throw')
        } catch (err) {
            expect(err).toBeInstanceOf(ModelPresetAdapterError)
            expect((err as ModelPresetAdapterError).kind).toBe('auth')
            expect((err as ModelPresetAdapterError).retryable).toBe(false)
        }

        try {
            parseGoogleInteractionsStreamEvent({
                event_type: 'error',
                error: { code: 'authentication', message: 'Bad key' },
            })
            throw new Error('expected throw')
        } catch (err) {
            expect((err as ModelPresetAdapterError).kind).toBe('auth')
            expect((err as ModelPresetAdapterError).retryable).toBe(false)
        }

        try {
            parseGoogleInteractionsStreamEvent({
                event_type: 'error',
                error: { code: 'failed_precondition', message: 'Region unsupported' },
            })
            throw new Error('expected throw')
        } catch (err) {
            expect((err as ModelPresetAdapterError).kind).toBe('invalid-request')
            expect((err as ModelPresetAdapterError).retryable).toBe(false)
        }

        try {
            parseGoogleInteractionsStreamEvent({
                event_type: 'error',
                error: { code: 429, message: 'Too many requests' },
            })
            throw new Error('expected throw')
        } catch (err) {
            expect((err as ModelPresetAdapterError).kind).toBe('rate-limit')
        }

        // Streaming incomplete preserves reason and usage; cancelled/failed/budget_exceeded throw
        const incompleteDelta = parseGoogleInteractionsStreamEvent({
            event_type: 'interaction.completed',
            interaction: {
                status: 'incomplete',
                incomplete_details: { reason: 'max_output_tokens' },
                usage: { total_input_tokens: 10, total_output_tokens: 20 },
            },
        })
        expect(incompleteDelta?.finishReason).toBe('max_output_tokens')
        expect(incompleteDelta?.usage).toEqual({ promptTokens: 10, completionTokens: 20 })

        expect(() =>
            parseGoogleInteractionsStreamEvent({
                event_type: 'interaction.cancelled',
                interaction: { status: 'cancelled' },
            }),
        ).toThrowError(ModelPresetAdapterError)

        expect(() =>
            parseGoogleInteractionsResponse({
                status: 'budget_exceeded',
                error: { message: 'Budget limit hit' },
            }),
        ).toThrowError(/Budget limit hit/)
    })

    test('round-trips function_call arguments between wire object and AdapterToolCall JSON string', async () => {
        const parsedFromObj = parseGoogleInteractionsResponse({
            status: 'requires_action',
            steps: [{ type: 'function_call', id: 'c1', name: 'search', arguments: { q: 'risu', limit: 3 } }],
        })
        expect(parsedFromObj.toolCalls).toEqual([{ id: 'c1', name: 'search', arguments: '{"q":"risu","limit":3}', signature: undefined }])

        const parsedFromStr = parseGoogleInteractionsResponse({
            status: 'requires_action',
            steps: [{ type: 'function_call', id: 'c2', name: 'search', arguments: '{"q":"raw"}' }],
        })
        expect(parsedFromStr.toolCalls).toEqual([{ id: 'c2', name: 'search', arguments: '{"q":"raw"}', signature: undefined }])

        const preset = bundledPreset('google-interactions:gemini-4-neon')
        const followUp = await previewGoogleInteractionsRequest(
            preset,
            {
                messages: [
                    { role: 'user', content: 'Find it' },
                    { role: 'assistant', content: '', toolCalls: parsedFromObj.toolCalls },
                    { role: 'tool', toolCallId: 'c1', name: 'search', content: '["hit"]' },
                ],
                tools: [{ name: 'search', parameters: { type: 'object' } }],
            },
            { apiKey: 'k' },
        )
        expect(followUp.body.input).toEqual([
            { type: 'user_input', content: [{ type: 'text', text: 'Find it' }] },
            { type: 'function_call', id: 'c1', name: 'search', arguments: { q: 'risu', limit: 3 } },
            { type: 'function_result', call_id: 'c1', name: 'search', result: [{ type: 'text', text: '["hit"]' }] },
        ])
    })

    test('sendGoogleInteractionsRequest sends Accept: application/json and normalizes HTTP errors', async () => {
        const preset = bundledPreset('google-interactions:gemini-4-neon')
        const okFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
            expect((init?.headers as Record<string, string>).Accept).toBe('application/json')
            return new Response(
                JSON.stringify({
                    status: 'completed',
                    steps: [{ type: 'model_output', content: [{ type: 'text', text: 'OK' }] }],
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            )
        }) as unknown as typeof fetch

        const res = await sendGoogleInteractionsRequest(
            preset,
            { messages: [{ role: 'user', content: 'Ping' }], fetchImpl: okFetch },
            { apiKey: 'k' },
        )
        expect(res.text).toBe('OK')

        const failFetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Rate limited' } }), { status: 429 })) as unknown as typeof fetch
        await expect(
            sendGoogleInteractionsRequest(preset, { messages: [{ role: 'user', content: 'Ping' }], fetchImpl: failFetch }, { apiKey: 'k' }),
        ).rejects.toMatchObject({ kind: 'rate-limit', status: 429 })
    })
})
