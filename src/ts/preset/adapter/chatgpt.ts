import type { ModelPreset } from '../types'
import type { AdapterChatOptions, AdapterChatResponse, AdapterChatStreamDelta, AdapterPreparedRequest } from './types'
import { parseSseStream } from './sse'
import { extractErrorMessage, ModelPresetAdapterError, normalizeHttpStatus } from './error'
import { resolveWireModelId } from './wireInvariants'

export async function chatGPTFetch(action: string, init: RequestInit) {
    const { forageStorage } = await import('src/ts/globalApi.svelte')
    const headers = new Headers(init.headers)
    headers.set('risu-auth', await forageStorage.createAuth())
    headers.set('Content-Type', 'application/json')
    return fetch('/api/model-preset/chatgpt/' + action, { ...init, headers, redirect: 'error' })
}

export async function checkChatGPTResponse(response: Response) {
    if (response.ok) return
    const text = await response.text()
    throw normalizeHttpStatus(response.status, chatGPTErrorMessage(response.status, text, response.headers.get('x-request-id')))
}

export function chatGPTErrorMessage(status: number | null, text: string, requestId?: string | null) {
    let message = extractErrorMessage(text)
    try {
        const detail = JSON.parse(text)?.detail
        if (typeof detail === 'string') message = detail
    } catch { /* non-JSON provider error */ }
    const detail = [message, requestId, status === 429 && 'https://chatgpt.com/settings/usage'].filter(Boolean).join(' · ')
    return 'ChatGPT HTTP ' + (status ?? 'error') + ' ' + detail
}

export function previewChatGPT(preset: ModelPreset, options: AdapterChatOptions): AdapterPreparedRequest {
    const schema = options.structuredOutput?.openaiJsonSchema
    const input = options.messages.map(message => ({
        role: message.role === 'system' ? 'developer' : message.role,
        content: message.images?.length ? [
            { type: 'input_text', text: message.content },
            ...message.images.map(image => ({
                type: 'input_image', image_url: 'data:' + (image.mime || 'image/png') + ';base64,' + image.base64,
            })),
        ] : message.content,
    }))
    return {
        method: 'POST', url: 'https://api.openai.com/v1/responses',
        headers: { 'Content-Type': 'application/json' },
        body: {
            model: resolveWireModelId(preset, { vendorName: 'ChatGPT' }), input, stream: true, store: false,
            ...(schema && { text: { format: { type: 'json_schema', ...schema } } }),
            ...(preset.userValues.reasoningEffort && { reasoning: { effort: preset.userValues.reasoningEffort } }),
        },
    }
}

// The Responses stream is also the journal format for background generations.
export async function* readChatGPTStream(body: ReadableStream<Uint8Array>): AsyncGenerator<AdapterChatStreamDelta, void, void> {
    let emitted = ''
    let completed = false
    let failed: Error | undefined
    for await (const event of parseSseStream(body)) {
        // Read through EOF even after the final event so jobFetch can confirm
        // journal durability and finish the claim before a subsequent boot.
        if (completed || failed || !event.data || event.data === '[DONE]') continue
        const raw = JSON.parse(event.data)
        const type = raw.type ?? event.event
        const response = raw.response
        if (type === 'response.failed' || type === 'response.incomplete' || type === 'error') {
            const reason = response?.error?.message ?? raw.error?.message ?? raw.message ?? response?.incomplete_details?.reason ?? type
            failed = new ModelPresetAdapterError('server', 'ChatGPT · ' + reason)
            continue
        }
        if (type === 'response.output_text.delta' || type === 'response.refusal.delta') {
            emitted += raw.delta
            yield { textDelta: raw.delta, raw }
        } else if (type === 'response.completed') {
            const full = response?.output?.flatMap((m: any) => m.type === 'message' ? m.content : [])
                .map((part: any) => part.text ?? part.refusal ?? '').join('') ?? ''
            const u = response?.usage
            yield {
                textDelta: full.startsWith(emitted) ? full.slice(emitted.length) : '',
                finishReason: 'stop', raw,
                usage: u && {
                    promptTokens: u.input_tokens, completionTokens: u.output_tokens, totalTokens: u.total_tokens,
                    cachedTokens: u.input_tokens_details?.cached_tokens, reasoningTokens: u.output_tokens_details?.reasoning_tokens,
                },
            }
            completed = true
        }
    }
    if (failed) throw failed
    if (!completed) throw new ModelPresetAdapterError('network', 'ChatGPT stream ended before response.completed.')
}

export async function* streamChatGPT(preset: ModelPreset, options: AdapterChatOptions): AsyncGenerator<AdapterChatStreamDelta, void, void> {
    const connection = preset.userValues.chatGPTConnection
    if (!connection || typeof connection !== 'string') {
        throw new ModelPresetAdapterError('auth', 'Sign in with ChatGPT in the model preset.')
    }
    const req = previewChatGPT(preset, options)
    const response = await (options.fetchImpl ?? fetchChatGPTGeneration)(req.url, {
        method: req.method,
        headers: { ...req.headers, 'x-risu-chatgpt-connection': connection },
        body: JSON.stringify(req.body), signal: options.abortSignal,
    })
    await checkChatGPTResponse(response)
    if (!response.body) throw new ModelPresetAdapterError('network', 'Empty ChatGPT response.')
    yield* readChatGPTStream(response.body)
}

export const fetchChatGPTGeneration: typeof fetch = (_input, init) => chatGPTFetch('responses', init ?? {})

// The caller commits a reroll snapshot and inserts an assistant message when
// it receives a stream. Surface login, limit and admission errors before that.
export async function primeChatGPTStream(stream: AsyncGenerator<AdapterChatStreamDelta, void, void>) {
    const first = await stream.next()
    return (async function* () {
        if (first.done === false) yield first.value
        yield* stream
    })()
}

export async function collectChatGPT(stream: AsyncIterable<AdapterChatStreamDelta>): Promise<AdapterChatResponse> {
    const response: AdapterChatResponse = { text: '', raw: null }
    for await (const delta of stream) {
        response.text += delta.textDelta
        if (delta.usage) response.usage = delta.usage
        response.raw = delta.raw
        response.finishReason = delta.finishReason
    }
    return response
}
