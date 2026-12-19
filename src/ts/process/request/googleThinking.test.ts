import { beforeEach, describe, expect, test, vi } from 'vitest'

const harness = vi.hoisted(() => ({
    flags: {
        hasImageInput: 0,
        hasImageOutput: 1,
        hasAudioInput: 2,
        hasAudioOutput: 3,
        hasVideoInput: 4,
        noCivilIntegrity: 5,
        geminiBlockOff: 6,
        geminiThinking: 7,
    },
    formats: {
        GoogleCloud: 0,
        VertexAIGemini: 1,
    },
    db: {} as Record<string, any>,
}))

vi.mock('src/ts/globalApi.svelte', () => ({
    fetchNative: vi.fn(),
    textifyReadableStream: vi.fn(),
}))

vi.mock('src/ts/model/modellist', () => ({
    LLMFlags: harness.flags,
    LLMFormat: harness.formats,
}))

vi.mock('src/ts/storage/database.svelte', () => ({
    getDatabase: () => harness.db,
    setDatabase: vi.fn(),
}))

vi.mock('src/ts/util', () => ({
    base64url: vi.fn(),
    simplifySchema: (schema: unknown) => schema,
}))

vi.mock('../files/inlays', () => ({
    saveInlayedSignature: vi.fn(),
    setInlayAsset: vi.fn(),
    writeInlayImage: vi.fn(),
}))

vi.mock('../templates/jsonSchema', () => ({
    extractJSON: vi.fn(),
    getGeneralJSONSchema: vi.fn(),
}))

vi.mock('../mcp/mcp', () => ({
    callTool: vi.fn(),
    decodeToolCall: vi.fn(),
    encodeToolCall: vi.fn(),
}))

vi.mock('src/ts/alert', () => ({
    notifyError: vi.fn(),
}))

vi.mock('src/ts/stores.svelte', () => ({
    bodyIntercepterStore: [],
}))

vi.mock('./shared', () => ({
    applyAdditionalParameters: (body: unknown) => body,
    applyParameters: (body: Record<string, unknown>) => ({ ...body, thinkingBudget: 1234 }),
    getAdditionalParameters: () => ({}),
}))

import { requestGoogleCloudVertex } from './google'

function vertexPreview(model: string) {
    return requestGoogleCloudVertex({
        aiModel: 'google-dynamic-vertex',
        modelInfo: {
            id: 'google-dynamic-vertex',
            internalID: 'google-dynamic',
            format: harness.formats.VertexAIGemini,
            flags: [harness.flags.geminiThinking],
            parameters: ['thinking_tokens'],
        },
        formated: [{ role: 'user', content: 'Hello' }],
        maxTokens: 256,
        mode: 'model',
        previewBody: true,
        useStreaming: false,
    } as never).then((result) => {
        expect(result.type).toBe('success')
        return JSON.parse(result.result as string) as {
            url: string
            body: { generation_config: { thinkingBudget?: number, thinkingConfig?: Record<string, unknown> } }
        }
    })
}

describe('Google Dynamic Vertex thinking request', () => {
    beforeEach(() => {
        harness.db = {
            google: { accessToken: '', projectId: 'project' },
            googleRequestModel: '',
            geminiThinkingLevel: 1,
            googleFlex: false,
            vertexRegion: 'us-central1',
            vertexAccessToken: 'token',
            vertexAccessTokenExpires: Date.now() + 60_000,
            vertexClientEmail: '',
            vertexPrivateKey: '',
            gptVisionQuality: '',
            jsonSchemaEnabled: false,
        }
    })

    test.each([
        ['gemini-2.5-pro', { thinkingBudget: 8192, includeThoughts: true }],
        ['gemini-pro-latest', { thinkingLevel: 'medium', includeThoughts: true }],
        ['gemini-3.1-pro-preview', { thinkingLevel: 'medium', includeThoughts: true }],
    ])('uses the selected real model for %s thinkingConfig', async (model, thinkingConfig) => {
        harness.db.googleRequestModel = model

        const preview = await vertexPreview(model)

        expect(preview.url).toContain(`/models/${model}:generateContent`)
        expect(preview.body.generation_config.thinkingConfig).toEqual(thinkingConfig)
        expect(preview.body.generation_config).not.toHaveProperty('thinkingBudget')
    })

    test('extracts leading consecutive system messages and keeps mid-chat system messages in place without system: prefix', async () => {
        harness.db.googleRequestModel = 'gemini-3.1-pro-preview'
        const result = await requestGoogleCloudVertex({
            aiModel: 'google-dynamic-vertex',
            modelInfo: {
                id: 'google-dynamic-vertex',
                internalID: 'google-dynamic',
                format: harness.formats.VertexAIGemini,
                flags: [harness.flags.geminiThinking],
                parameters: ['thinking_tokens'],
            },
            formated: [
                { role: 'system', content: 'Lead 1' },
                { role: 'system', content: 'Lead 2' },
                { role: 'user', content: 'Turn 1' },
                { role: 'assistant', content: 'Reply 1' },
                { role: 'system', content: 'Past Summary' },
                { role: 'user', content: 'Tail' },
            ],
            maxTokens: 256,
            mode: 'model',
            previewBody: true,
            useStreaming: false,
        } as never)
        expect(result.type).toBe('success')
        const parsed = JSON.parse(result.result as string)
        expect(parsed.body.systemInstruction).toEqual({ parts: [{ text: 'Lead 1\n\nLead 2' }] })
        expect(parsed.body.contents).toEqual([
            { role: 'user', parts: [{ text: 'Turn 1' }] },
            { role: 'model', parts: [{ text: 'Reply 1' }] },
            { role: 'user', parts: [{ text: 'Past Summary\n\nTail' }] },
        ])
    })

    test('handles user->system merge, multimodal user->system ordering, multimodal non-leading system as user, and empty formated', async () => {
        harness.db.googleRequestModel = 'gemini-3.1-pro-preview'
        const baseModel = {
            id: 'google-dynamic-vertex',
            internalID: 'google-dynamic',
            format: harness.formats.VertexAIGemini,
            flags: [harness.flags.geminiThinking, harness.flags.hasImageInput],
            parameters: ['thinking_tokens'],
        }

        // 1. user (with image) -> system merges cleanly after the image without prefix
        // 2. non-leading system carrying multimodals serializes as role 'user' (not 'model')
        const result = await requestGoogleCloudVertex({
            aiModel: 'google-dynamic-vertex',
            modelInfo: baseModel,
            formated: [
                { role: 'user', content: 'Look', multimodals: [{ type: 'image', base64: 'data:image/png;base64,AAA' }] },
                { role: 'system', content: 'Image note' },
                { role: 'assistant', content: 'Seen' },
                { role: 'system', content: 'System with image', multimodals: [{ type: 'image', base64: 'data:image/png;base64,BBB' }] },
            ],
            maxTokens: 256,
            mode: 'model',
            previewBody: true,
            useStreaming: false,
        } as never)
        expect(result.type).toBe('success')
        const parsed = JSON.parse(result.result as string)
        expect(parsed.body.contents).toEqual([
            {
                role: 'user',
                parts: [
                    { text: 'Look' },
                    { inlineData: { mimeType: 'image/png', data: 'AAA' } },
                    { text: 'Image note' },
                ],
            },
            { role: 'model', parts: [{ text: 'Seen' }] },
            {
                role: 'user',
                parts: [
                    { text: 'System with image' },
                    { inlineData: { mimeType: 'image/png', data: 'BBB' } },
                ],
            },
        ])

        // 3. Empty formated array does not throw on leading system loop
        const emptyRes = await requestGoogleCloudVertex({
            aiModel: 'google-dynamic-vertex',
            modelInfo: baseModel,
            formated: [],
            maxTokens: 256,
            mode: 'model',
            previewBody: true,
            useStreaming: false,
        } as never)
        expect(emptyRes.type).toBe('success')
        expect(JSON.parse(emptyRes.result as string).body.contents).toEqual([])
    })
})
