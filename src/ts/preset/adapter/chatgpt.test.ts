import { expect, test, vi } from 'vitest'
import { buildFragmentFromSnapshot, importFragment, validateFragment } from '../customProfiles'
import { resolveSnapshot } from '../registry/snapshot'
import { loadBundledRegistry } from '../registry/loader'
import type { ModelPreset, RegistryCache } from '../types'
import { collectChatGPT, previewChatGPT, primeChatGPTStream, readChatGPTStream, streamChatGPT } from './chatgpt'

const snapshot = resolveSnapshot(loadBundledRegistry(), 'chatgpt:plan')
const preset = {
    profileSnapshot: snapshot, userValues: { chatGPTConnection: 'account-a', modelId: 'chosen', temperature: 1 },
} as unknown as ModelPreset

test('preset and profile round trips preserve the adapter, with no account in the shared profile', () => {
    expect(JSON.parse(JSON.stringify(preset)).userValues).toEqual(preset.userValues)
    const exported = JSON.stringify(buildFragmentFromSnapshot(snapshot, 'ChatGPT', 10))
    expect(exported).not.toContain('account-a')
    const parsed = validateFragment(JSON.parse(exported))
    expect(parsed.ok).toBe(true)
    const registry: RegistryCache = { registries: {}, schemaVersion: 4 }
    const { profileId } = importFragment(registry, parsed.fragment!, 11)
    expect(resolveSnapshot(registry, profileId)).toMatchObject({ adapterKind: 'chatgpt', schema: snapshot.schema })
})

test('ordered instructions, turns, vision and structured outputs use only plan-compatible parameters', () => {
    const req = previewChatGPT(preset, {
        messages: [
            { role: 'system', content: 'intro' }, { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'reply' }, { role: 'system', content: 'lore' },
            { role: 'user', content: 'look', images: [{ kind: 'image', base64: 'AAAA', mime: 'image/jpeg' }] },
        ],
        structuredOutput: { openaiJsonSchema: { name: 'data', schema: { type: 'object' } } },
    })
    expect(req.body).toEqual({
        model: 'chosen', store: false, stream: true, text: { format: { type: 'json_schema', name: 'data', schema: { type: 'object' } } },
        input: [
            { role: 'developer', content: 'intro' }, { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'reply' }, { role: 'developer', content: 'lore' },
            { role: 'user', content: [{ type: 'input_text', text: 'look' }, { type: 'input_image', image_url: 'data:image/jpeg;base64,AAAA' }] },
        ],
    })
    expect(JSON.stringify(req)).not.toContain('account-a')
})

const event = (obj: unknown) => 'data: ' + JSON.stringify(obj) + '\r\n\r\n'
const first = event({ type: 'response.output_text.delta', delta: '한글' })
const last = event({ type: 'response.completed', response: {
    output: [{ type: 'message', content: [{ type: 'output_text', text: '한글 답변' }] }],
    usage: { input_tokens: 84, output_tokens: 5, input_tokens_details: { cached_tokens: 10 } },
} })

test('streaming, buffered replies and final-only responses agree across split multibyte chunks', async () => {
    const bytes = new TextEncoder().encode(first + last)
    const wire = new ReadableStream({ start(c) { for (const b of bytes) c.enqueue(Uint8Array.of(b)); c.close() } })
    const abort = new AbortController()
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
        expect(init?.signal).toBe(abort.signal)
        expect(new Headers(init?.headers).get('x-risu-chatgpt-connection')).toBe('account-a')
        return new Response(wire)
    })
    const chunks = []
    const stream = await primeChatGPTStream(streamChatGPT(preset, { messages: [], fetchImpl, abortSignal: abort.signal }))
    for await (const part of stream) chunks.push(part)
    expect(chunks.map(c => c.textDelta)).toEqual(['한글', ' 답변'])
    expect(chunks.at(-1)?.usage).toMatchObject({ promptTokens: 84, completionTokens: 5, cachedTokens: 10 })
    for (const body of [first + last, last]) {
        expect((await collectChatGPT(readChatGPTStream(new Response(body).body!))).text).toBe('한글 답변')
    }
})

test('interruptions, plan errors and missing authorization do not become successful partial replies', async () => {
    const read = (body: string) => collectChatGPT(readChatGPTStream(new Response(body).body!))
    await expect(read(first)).rejects.toThrow(/before response.completed/)
    await expect(read(first + event({ type: 'response.failed', response: { error: { message: 'unavailable' } } }))).rejects.toThrow(/unavailable/)
    await expect(read(event({ type: 'response.incomplete', response: { incomplete_details: { reason: 'truncated' } } }))).rejects.toThrow(/truncated/)
    const fetchImpl = vi.fn(async () => Response.json({ detail: 'limit' }, { status: 429 }))
    await expect(collectChatGPT(streamChatGPT({ ...preset, userValues: {} }, { messages: [], fetchImpl }))).rejects.toThrow(/Sign in/)
    expect(fetchImpl).not.toHaveBeenCalled()
    await expect(collectChatGPT(streamChatGPT(preset, { messages: [], fetchImpl }))).rejects.toThrow(/429.*limit.*settings\/usage/)
    await expect(primeChatGPTStream(streamChatGPT(preset, { messages: [], fetchImpl }))).rejects.toThrow(/429.*limit/)
})
