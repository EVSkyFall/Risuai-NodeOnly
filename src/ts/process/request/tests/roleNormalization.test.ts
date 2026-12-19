import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

// Harness pattern copied from illustrationGenerationCap.test.ts (that file is left untouched).
// It hand-mirrors the real LLMFlags/LLMFormat/LLMProvider enums so the mocked modellist can
// hand out minimal LLMModel-shaped objects, and drives the REAL requestChatDataMain ->
// requestOpenAI transform through the previewBody envelope so we observe the actual wire roles.
const harness = vi.hoisted(() => ({
    db: {} as any,
    chat: undefined as any,
    models: new Map<string, any>(),
    providers: new Map<string, (...args: any[]) => Promise<any>>(),
    provider: vi.fn(),
    legacyProvider: vi.fn(),
    globalFetch: vi.fn(),
    formats: {
        OpenAICompatible: 0,
        OpenAILegacyInstruct: 1,
        Anthropic: 2,
        AnthropicLegacy: 3,
        Mistral: 4,
        GoogleCloud: 5,
        VertexAIGemini: 6,
        NovelList: 7,
        Cohere: 8,
        NovelAI: 9,
        WebLLM: 10,
        OobaLegacy: 11,
        Plugin: 12,
        Ooba: 13,
        Kobold: 14,
        Ollama: 15,
        Horde: 16,
        AWSBedrockClaude: 17,
        OpenAIResponseAPI: 18,
        Echo: 19,
        NanoGPT: 20,
        NanoGPTResponses: 21,
        NanoGPTMessages: 22,
        NanoGPTLegacy: 23,
    },
    flags: {
        hasImageInput: 0,
        hasImageOutput: 1,
        hasAudioInput: 2,
        hasAudioOutput: 3,
        hasPrefill: 4,
        hasCache: 5,
        hasFullSystemPrompt: 6,
        hasFirstSystemPrompt: 7,
        hasStreaming: 8,
        requiresAlternateRole: 9,
        mustStartWithUserInput: 10,
        poolSupported: 11,
        hasVideoInput: 12,
        OAICompletionTokens: 13,
        DeveloperRole: 14,
        geminiThinking: 15,
        geminiBlockOff: 16,
        deepSeekPrefix: 17,
        deepSeekThinkingInput: 18,
        deepSeekThinkingOutput: 19,
        noCivilIntegrity: 20,
        claudeThinking: 21,
        claudeAdaptiveThinking: 22,
        claudeAdaptiveThinkingOnly: 23,
    },
    providersEnum: {
        OpenAI: 0,
        Anthropic: 1,
        GoogleCloud: 2,
        VertexAI: 3,
        AsIs: 4,
        Mistral: 5,
    },
}))

vi.mock('src/ts/storage/database.svelte', () => ({
    getDatabase: () => harness.db,
    getCurrentCharacter: () => undefined,
    getCurrentChat: () => harness.chat,
}))

vi.mock('src/ts/model/modellist', () => ({
    LLMFlags: harness.flags,
    LLMFormat: harness.formats,
    LLMProvider: harness.providersEnum,
    getModelInfo: (id: string) => structuredClone(harness.models.get(id)),
    isClaudeAdaptiveThinkingOnlyModel: () => false,
}))

vi.mock('src/ts/plugins/plugins.svelte', () => ({
    pluginV2: {
        providers: harness.providers,
        providerOptions: new Map(),
        replacerbeforeRequest: new Set(),
        replacerafterRequest: new Set(),
    },
    pluginProcess: harness.legacyProvider,
}))

vi.mock('src/ts/globalApi.svelte', () => ({
    globalFetch: harness.globalFetch,
    fetchNative: vi.fn(),
    textifyReadableStream: vi.fn(),
}))

vi.mock('src/ts/tokenizer', () => ({
    tokenizeNum: vi.fn(async () => []),
    encodeWithTokenizer: vi.fn(async () => []),
    strongBan: vi.fn(async (_text: string, bias: Record<string, number>) => bias),
}))

vi.mock('src/ts/process/templates/chatTemplate', () => ({
    applyChatTemplate: () => 'captured prompt',
}))

import { LLMFlags } from 'src/ts/model/modellist'
import { reformater, requestChatDataMain } from '../request'
import { normalizeDeveloperRole, resolveOpenAIRequestUrl, isOfficialOpenAIEndpoint } from '../openAI/requests'

const DEV = harness.flags.DeveloperRole
const FULL = harness.flags.hasFullSystemPrompt
const OFFICIAL_OPENAI = 'https://api.openai.com/v1/chat/completions'
const DEEPSEEK = 'https://api.deepseek.com/v1/chat/completions'

function model(
    id: string,
    format: number,
    options: { flags?: number[]; provider?: number; endpoint?: string } = {},
) {
    return {
        id,
        name: id,
        internalID: `${id}-wire`,
        provider: options.provider ?? harness.providersEnum.AsIs,
        flags: options.flags ?? [],
        format,
        parameters: [],
        tokenizer: 0,
        ...(options.endpoint ? { endpoint: options.endpoint } : {}),
    }
}

const DEFAULT_MESSAGES = () => [
    { role: 'system', content: 'system instruction' },
    { role: 'user', content: 'hello' },
]

function requestArgument(staticModel: string, extras: Record<string, unknown> = {}) {
    return {
        formated: (extras.formated as any) ?? DEFAULT_MESSAGES(),
        bias: {},
        staticModel,
        useStreaming: false,
        ...extras,
    } as any
}

async function previewRoles(staticModel: string, extras: Record<string, unknown> = {}): Promise<string[]> {
    const response = await requestChatDataMain(requestArgument(staticModel, {
        previewBody: true,
        hostOmitCallerGenerationCap: true,
        ...extras,
    }), 'model')
    expect(response.type).toBe('success')
    if (response.type !== 'success') throw new Error('Expected a preview success response')
    const body = JSON.parse(response.result).body
    return (body.messages as Array<{ role: string }>).map((m) => m.role)
}

async function previewBody(staticModel: string, extras: Record<string, unknown> = {}): Promise<Record<string, any>> {
    const response = await requestChatDataMain(requestArgument(staticModel, {
        previewBody: true,
        hostOmitCallerGenerationCap: true,
        ...extras,
    }), 'model')
    expect(response.type).toBe('success')
    if (response.type !== 'success') throw new Error('Expected a preview success response')
    return JSON.parse(response.result).body
}

beforeEach(() => {
    harness.chat = undefined
    harness.db = {
        aiModel: 'official-dev',
        subModel: 'official-dev',
        seperateModelsForAxModels: false,
        seperateModels: {},
        maxResponse: 64_000,
        subMaxResponse: 0,
        subMaxContext: 0,
        maxContext: 8_192,
        temperature: 70,
        PresensePenalty: 0,
        frequencyPenalty: 0,
        repetition_penalty: 1,
        min_p: 0,
        top_a: 0,
        top_k: 40,
        top_p: 0.9,
        useStreaming: false,
        genTime: 1,
        extractJson: '',
        customModels: [],
        additionalParams: [],
        generationSeed: 0,
        jsonSchemaEnabled: false,
        simplifiedToolUse: false,
        modelTools: false,
        gptVisionQuality: 'low',
        systemContentReplacement: '',
        systemRoleReplacement: '',
        openAIRequestModel: 'gpt-test',
        openAIKey: 'openai-key',
        proxyRequestModel: 'proxy-model',
        customProxyRequestModel: 'custom-proxy-model',
        customAPIFormat: harness.formats.OpenAICompatible,
        forceReplaceUrl: DEEPSEEK,
        proxyKey: 'proxy-key',
        autofillRequestUrl: false,
        nanogptUseSubscriptionEndpoint: false,
        nanogptRequestModel: 'nano-model',
        nanogptKey: 'nano-key',
        localNetworkMode: false,
        localNetworkTimeoutSec: 600,
        openrouterFallback: false,
        openrouterMiddleOut: false,
        openrouterProvider: '',
        openrouterRequestModel: 'openrouter-model',
        openrouterKey: 'openrouter-key',
        vercelRequestModel: 'vercel-model',
        vercelKey: 'vercel-key',
        OAIPrediction: '',
        openAIBatch: false,
        openAIFlex: false,
        reverseProxyOobaArgs: {},
        reverseProxyOobaMode: false,
        newOAIHandle: true,
        localStopStrings: [],
        username: 'User',
        requestRetrys: 0,
        antiServerOverloads: false,
    }
    harness.models.clear()
    // (a) official OpenAI endpoint + DeveloperRole -> convert
    harness.models.set('official-dev', model('official-dev', harness.formats.OpenAICompatible, { flags: [FULL, DEV], provider: harness.providersEnum.OpenAI }))
    // (b) custom endpoint override (DeepSeek-style) + DeveloperRole -> preserve system
    harness.models.set('deepseek-dev', model('deepseek-dev', harness.formats.OpenAICompatible, { flags: [FULL, DEV], endpoint: DEEPSEEK }))
    // developer-unsupported provider (openrouter literal host) + DeveloperRole -> preserve
    harness.models.set('openrouter', model('openrouter', harness.formats.OpenAICompatible, { flags: [FULL, DEV] }))
    // reverse_proxy routed to a non-official host via customURL + DeveloperRole -> preserve
    harness.models.set('reverse_proxy', model('reverse_proxy', harness.formats.OpenAICompatible, { flags: [FULL, DEV] }))
    // Mistral format carrying DeveloperRole (only reachable via blanket) -> preserve (separate destination)
    harness.models.set('mistral-dev', model('mistral-dev', harness.formats.Mistral, { flags: [FULL, DEV], provider: harness.providersEnum.Mistral }))
    // OpenAICompatible official-shaped model WITHOUT the flag -> never converts
    harness.models.set('no-dev', model('no-dev', harness.formats.OpenAICompatible, { flags: [FULL], provider: harness.providersEnum.OpenAI }))
    // xcustom::: with the flag EXPLICITLY declared on the model itself -> convert (per-endpoint declaration)
    harness.models.set('xcustom:::explicit', model('xcustom:::explicit', harness.formats.OpenAICompatible, { flags: [FULL, DEV] }))
    // xcustom::: where modelInfo carries the flag (as if a blanket applied) but the model's OWN flags do NOT -> preserve
    harness.models.set('xcustom:::blanket', model('xcustom:::blanket', harness.formats.OpenAICompatible, { flags: [FULL, DEV] }))

    harness.providers.clear()
    harness.provider.mockReset()
    harness.legacyProvider.mockReset()
    harness.globalFetch.mockReset()
})

describe('provider-aware system->developer role normalization', () => {
    test('official OpenAI endpoint + DeveloperRole flag emits wire developer,user (contract 4.1)', async () => {
        expect(await previewRoles('official-dev')).toEqual(['developer', 'user'])
    })

    test('DeepSeek-style custom endpoint + DeveloperRole flag preserves system,user (contract 4.2 / 4.9)', async () => {
        // RED-FIRST regression: under the flag-only code this emits developer and the endpoint
        // rejects it with "unknown variant `developer`".
        expect(await previewRoles('deepseek-dev')).toEqual(['system', 'user'])
    })

    test('developer-unsupported provider (openrouter) preserves system,user (contract 4.3)', async () => {
        expect(await previewRoles('openrouter')).toEqual(['system', 'user'])
    })

    test('reverse_proxy routed to a non-official host preserves system,user', async () => {
        expect(await previewRoles('reverse_proxy')).toEqual(['system', 'user'])
    })

    test('Mistral format carrying DeveloperRole preserves system and does not developer-prefix content', async () => {
        const body = await previewBody('mistral-dev')
        expect(body.messages[0].role).toBe('system')
        expect(body.messages[0].content).toBe('system instruction')
    })

    test('model without DeveloperRole flag never converts (contract 4.8)', async () => {
        expect(await previewRoles('no-dev')).toEqual(['system', 'user'])
    })

    test('xcustom::: with own DeveloperRole flag converts (explicit per-endpoint declaration)', async () => {
        harness.db.customModels = [
            { id: 'xcustom:::explicit', name: 'x', internalId: 'x-wire', url: DEEPSEEK, key: 'k', format: harness.formats.OpenAICompatible, flags: [FULL, DEV], tokenizer: 0 },
        ]
        expect(await previewRoles('xcustom:::explicit')).toEqual(['developer', 'user'])
    })

    test('xcustom::: with the flag only on modelInfo but not the model own flags preserves system (blanket guard)', async () => {
        harness.db.customModels = [
            { id: 'xcustom:::blanket', name: 'x', internalId: 'x-wire', url: DEEPSEEK, key: 'k', format: harness.formats.OpenAICompatible, flags: [FULL], tokenizer: 0 },
        ]
        expect(await previewRoles('xcustom:::blanket')).toEqual(['system', 'user'])
    })

    test('same family flag but different endpoint branches per-destination (contract 4.6)', async () => {
        expect(await previewRoles('official-dev')).toEqual(['developer', 'user'])
        expect(await previewRoles('deepseek-dev')).toEqual(['system', 'user'])
    })

    test('non-system roles keep order and content untouched (contract 4.4)', async () => {
        const formated = [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
            { role: 'tool', content: 't1', tool_call_id: 'call-1' },
            { role: 'latest_reminder', content: 'r1' },
            { role: 'user', content: 'u2' },
        ]
        const body = await previewBody('official-dev', { formated })
        expect(body.messages.map((m: any) => m.role)).toEqual(['developer', 'user', 'assistant', 'tool', 'latest_reminder', 'user'])
        expect(body.messages[1].content).toBe('u1')
        expect(body.messages[2].content).toBe('a1')
        expect(body.messages[3].content).toBe('t1')
        expect(body.messages[3].tool_call_id).toBe('call-1')
        expect(body.messages[4].content).toBe('r1')
        expect(body.messages[5].content).toBe('u2')
    })

    test('generic runLLMModel path and illustration-shaped call produce identical wire roles (contract 4.7)', async () => {
        const generic = await previewRoles('official-dev')
        const illustrationShaped = await previewRoles('official-dev', { blockPlugins: true, useStreaming: false })
        expect(generic).toEqual(illustrationShaped)
        expect(generic).toEqual(['developer', 'user'])
    })

    test('normalizer leaves the input array and objects deep-equal, returning new objects (contract 4.5)', () => {
        const input = [
            { role: 'system', content: 'sys', memo: 'keep' },
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
            { role: 'tool', content: 't1', tool_call_id: 'call-1' },
        ] as any
        const snapshot = structuredClone(input)
        const out = normalizeDeveloperRole(input, true)
        // input untouched (deep-equality)
        expect(input).toEqual(snapshot)
        expect(input[0].role).toBe('system')
        // converted entry is a NEW object with the developer role, content/metadata preserved
        expect(out[0]).not.toBe(input[0])
        expect(out[0].role).toBe('developer')
        expect(out[0].content).toBe('sys')
        expect(out[0].memo).toBe('keep')
        // non-system entries kept by reference, order preserved
        expect(out[1]).toBe(input[1])
        expect(out[2]).toBe(input[2])
        expect(out[3]).toBe(input[3])
        expect(out.map((m: any) => m.role)).toEqual(['developer', 'user', 'assistant', 'tool'])
    })

    test('normalizer with useDeveloperRole=false is a no-op passthrough', () => {
        const input = [{ role: 'system', content: 'x' }] as any
        const out = normalizeDeveloperRole(input, false)
        expect(out).toBe(input)
        expect(out[0].role).toBe('system')
    })

    test('destination helper is byte-identical to the send-site literals and fails official-check safely', () => {
        // official fallback (no special keyword, no customURL/endpoint)
        expect(resolveOpenAIRequestUrl({ aiModel: 'gpt-5' }).url).toBe(OFFICIAL_OPENAI)
        expect(isOfficialOpenAIEndpoint(resolveOpenAIRequestUrl({ aiModel: 'gpt-5' }).url)).toBe(true)
        // literal-host providers are never official
        expect(resolveOpenAIRequestUrl({ aiModel: 'openrouter' }).url).toBe('https://openrouter.ai/api/v1/chat/completions')
        expect(resolveOpenAIRequestUrl({ aiModel: 'vercel' }).url).toBe('https://ai-gateway.vercel.sh/v1/chat/completions')
        expect(resolveOpenAIRequestUrl({ aiModel: 'nanogpt' }).url).toBe('https://nano-gpt.com/api/v1/chat/completions')
        // endpoint override wins over the customURL/official fallback
        expect(resolveOpenAIRequestUrl({ aiModel: 'deepseek', customURL: 'https://x', endpoint: DEEPSEEK }).url).toBe(DEEPSEEK)
        expect(isOfficialOpenAIEndpoint(DEEPSEEK)).toBe(false)
        // look-alike host and plain http are not official
        expect(isOfficialOpenAIEndpoint('https://api.openai.com.evil.tld/v1/chat/completions')).toBe(false)
        expect(isOfficialOpenAIEndpoint('http://api.openai.com/v1/chat/completions')).toBe(false)
        expect(isOfficialOpenAIEndpoint('not a url')).toBe(false)
        // risu:: identify prefix is stripped, revealing the true (official) destination
        expect(resolveOpenAIRequestUrl({ aiModel: 'reverse_proxy', customURL: 'risu::https://api.openai.com/v1/chat/completions' }).url).toBe(OFFICIAL_OPENAI)
    })

    test('a 400 response does not trigger any role-fallback re-request (contract 4.10)', async () => {
        harness.globalFetch.mockResolvedValue({
            ok: false,
            status: 400,
            data: { error: { message: 'unknown variant `developer`' } },
        })
        await requestChatDataMain(requestArgument('official-dev', { hostOmitCallerGenerationCap: true }), 'model')
        expect(harness.globalFetch).toHaveBeenCalledTimes(1)
        // globalFetch receives the request body as a JS object (not a JSON string).
        const sentBody = harness.globalFetch.mock.calls[0][1].body as { messages: Array<{ role: string }> }
        // no second dispatch that downgrades the role, and the single dispatch reflects the decision
        expect(sentBody.messages.map((m) => m.role)).toEqual(['developer', 'user'])
    })
})


describe('request plugin Stop', () => {
    let plugins: typeof import('src/ts/plugins/plugins.svelte').pluginV2
    let request: typeof import('../request').requestChatData
    beforeEach(async () => {
        plugins = (await import('src/ts/plugins/plugins.svelte')).pluginV2
        request = (await import('../request')).requestChatData
        plugins.replacerbeforeRequest.clear()
        plugins.replacerafterRequest.clear()
        harness.db.aiModel = 'pluginmodel:::stop-test'
        harness.models.set(harness.db.aiModel, model(harness.db.aiModel, harness.formats.Plugin, { flags: [FULL] }))
        harness.providers.set('stop-test', harness.provider)
        harness.provider.mockResolvedValue({ success: true, content: 'response' })
        vi.useFakeTimers()
    })
    afterEach(() => {
        plugins.replacerbeforeRequest.clear()
        plugins.replacerafterRequest.clear()
        vi.useRealTimers()
    })
    const args = () => ({ formated: [{ role: 'user' as const, content: 'original' }], bias: {}, tools: [] })
    const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve() }

    test.each(['before', 'after'] as const)('%s replacer never answers: Stop settles without advancing the timeout', async phase => {
        const started = vi.fn()
        const hook = (..._args: any[]) => { started(); return new Promise<any>(() => {}) }
        if (phase === 'before') plugins.replacerbeforeRequest.add(hook)
        else plugins.replacerafterRequest.add(hook)
        const controller = new AbortController()
        let result: unknown
        const pending = request(args(), 'model', controller.signal).then(value => { result = value })
        await flush()
        expect(started).toHaveBeenCalledOnce()
        controller.abort()
        await flush()
        expect(result).toEqual({ type: 'fail', result: 'Aborted' })
        await pending
    })
    test('late before result and direct mutations cannot change the formatted prompt', async () => {
        let resolve!: (value: any) => void
        let guestInput: any
        plugins.replacerbeforeRequest.add(input => { guestInput = input; return new Promise(r => { resolve = r }) })
        const controller = new AbortController()
        const argument = args()
        const pending = request(argument, 'model', controller.signal)
        await flush()
        controller.abort()
        await expect(pending).resolves.toEqual({ type: 'fail', result: 'Aborted' })
        guestInput[0].content = 'late mutation'
        resolve([{ role: 'user', content: 'late replacement' }])
        await flush()
        expect(argument.formated[0].content).toBe('original')
        expect(harness.provider).not.toHaveBeenCalled()
    })
    test('late after result is discarded and the next hook is skipped', async () => {
        let resolve!: (value: string) => void
        const next = vi.fn((value: string) => value)
        plugins.replacerafterRequest.add(() => new Promise(r => { resolve = r }))
        plugins.replacerafterRequest.add(next)
        const controller = new AbortController()
        const pending = request(args(), 'model', controller.signal)
        await flush()
        controller.abort()
        await expect(pending).resolves.toEqual({ type: 'fail', result: 'Aborted' })
        resolve('late output')
        await flush()
        expect(next).not.toHaveBeenCalled()
    })
    test('normal before and after replacements still apply', async () => {
        plugins.replacerbeforeRequest.add(input => [{ ...input[0], content: 'replaced' }])
        plugins.replacerafterRequest.add(value => value + ' edited')
        const result = await request(args(), 'model')
        expect(harness.provider.mock.calls[0][0].prompt_chat[0].content).toBe('replaced')
        expect(result).toMatchObject({ type: 'success', result: 'response edited' })
    })
    test.each([['before', 600000], ['after', 60000]] as const)('%s timeout keeps the original duration and fails open', async (phase, timeout) => {
        const hook = () => new Promise<any>(() => {})
        if (phase === 'before') plugins.replacerbeforeRequest.add(hook)
        else plugins.replacerafterRequest.add(hook)
        let settled = false
        const pending = request(args(), 'model').then(value => { settled = true; return value })
        await flush()
        await vi.advanceTimersByTimeAsync(timeout - 1)
        expect(settled).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        await expect(pending).resolves.toMatchObject({ type: 'success', result: 'response' })
    })
    test('throwing and invalid replacers still fail open', async () => {
        plugins.replacerbeforeRequest.add(() => { throw new Error('before failure') })
        plugins.replacerbeforeRequest.add((() => null) as any)
        plugins.replacerafterRequest.add(() => { throw new Error('after failure') })
        plugins.replacerafterRequest.add((() => []) as any)
        await expect(request(args(), 'model')).resolves.toMatchObject({ type: 'success', result: 'response' })
    })
    test('already aborted requests skip every hook', async () => {
        const hook = vi.fn()
        plugins.replacerbeforeRequest.add(hook)
        const controller = new AbortController()
        controller.abort()
        await expect(request(args(), 'model', controller.signal)).resolves.toEqual({ type: 'fail', result: 'Aborted' })
        expect(hook).not.toHaveBeenCalled()
        expect(harness.provider).not.toHaveBeenCalled()
    })
    test('a provider ignoring the signal settles immediately and cannot mutate the prompt later', async () => {
        let resolve!: (value: any) => void
        let input: any
        harness.provider.mockImplementation(arg => { input = arg; return new Promise(r => { resolve = r }) })
        const controller = new AbortController()
        const argument = args()
        const pending = request(argument, 'model', controller.signal)
        await flush()
        expect(harness.provider.mock.calls[0][1]).toBe(controller.signal)
        controller.abort()
        await expect(pending).resolves.toEqual({ type: 'fail', result: 'Aborted' })
        input.prompt_chat[0].content = 'late provider mutation'
        resolve({ success: true, content: 'late' })
        await flush()
        expect(argument.formated[0].content).toBe('original')
    })
})

describe('beforeRequest meta hand-off', () => {
    let plugins: typeof import('src/ts/plugins/plugins.svelte').pluginV2
    let request: typeof import('../request').requestChatData
    const meta = () => ({
        lorebook: {
            placed: false,
            entries: [
                { role: 'system', content: 'always on', constant: true },
                { role: 'user', content: 'key matched', constant: false },
            ],
        },
    })
    const args = (extras: Record<string, unknown> = {}) => ({
        formated: [{ role: 'user' as const, content: 'original' }], bias: {}, tools: [], ...extras,
    }) as any
    beforeEach(async () => {
        plugins = (await import('src/ts/plugins/plugins.svelte')).pluginV2
        request = (await import('../request')).requestChatData
        plugins.replacerbeforeRequest.clear()
        plugins.replacerafterRequest.clear()
        harness.db.aiModel = 'pluginmodel:::meta-test'
        harness.models.set(harness.db.aiModel, model(harness.db.aiModel, harness.formats.Plugin, { flags: [FULL] }))
        harness.providers.set('meta-test', harness.provider)
        harness.provider.mockResolvedValue({ success: true, content: 'response' })
    })
    afterEach(() => {
        plugins.replacerbeforeRequest.clear()
        plugins.replacerafterRequest.clear()
    })

    test('a replacer receives the given meta as its third argument', async () => {
        const hook = vi.fn((input: any, ..._rest: any[]) => input)
        plugins.replacerbeforeRequest.add(hook)
        await expect(request(args({ beforeRequestMeta: meta() }), 'model')).resolves.toMatchObject({ type: 'success' })
        expect(hook).toHaveBeenCalledOnce()
        expect(hook.mock.calls[0][1]).toBe('model')
        expect(hook.mock.calls[0][2]).toEqual(meta())
    })

    test('each replacer receives its own copy, so one plugin cannot change what the next one or the app sees', async () => {
        const given = meta()
        const first = vi.fn((input: any, _type: string, received: any) => {
            received.lorebook.entries[0].content = 'changed by the first plugin'
            received.lorebook.entries.push({ role: 'system', content: 'added', constant: false })
            received.lorebook.placed = true
            return input
        })
        const second = vi.fn((input: any, ..._rest: any[]) => input)
        plugins.replacerbeforeRequest.add(first)
        plugins.replacerbeforeRequest.add(second)
        await request(args({ beforeRequestMeta: given }), 'model')
        expect(first.mock.calls[0][2]).not.toBe(given)
        expect(second.mock.calls[0][2]).not.toBe(given)
        expect(second.mock.calls[0][2]).not.toBe(first.mock.calls[0][2])
        expect(second.mock.calls[0][2]).toEqual(meta())
        expect(given).toEqual(meta())
    })

    test('a request without meta calls the replacer with undefined as its third argument', async () => {
        const hook = vi.fn((input: any, ..._rest: any[]) => input)
        plugins.replacerbeforeRequest.add(hook)
        await request(args(), 'model')
        expect(hook).toHaveBeenCalledOnce()
        expect(hook.mock.calls[0][2]).toBeUndefined()
    })

    test('a retry inside requestChatData hands a fresh copy of the meta to the replacer again', async () => {
        harness.db.requestRetrys = 1
        harness.provider
            .mockResolvedValueOnce({ success: false, content: 'transient failure' })
            .mockResolvedValueOnce({ success: true, content: 'second attempt' })
        const received: any[] = []
        const asReceived: any[] = []
        plugins.replacerbeforeRequest.add((input: any, _type: string, m: any) => {
            received.push(m)
            asReceived.push(structuredClone(m))
            if (m) m.lorebook.entries.length = 0
            return input
        })
        await expect(request(args({ beforeRequestMeta: meta() }), 'model')).resolves.toMatchObject({ type: 'success', result: 'second attempt' })
        expect(harness.provider).toHaveBeenCalledTimes(2)
        expect(asReceived).toEqual([meta(), meta()])
        expect(received[1]).not.toBe(received[0])
    })

    test('entries reach the replacer unescaped exactly as the prompt messages do, on every attempt', async () => {
        harness.db.requestRetrys = 1
        harness.provider
            .mockResolvedValueOnce({ success: false, content: 'transient failure' })
            .mockResolvedValueOnce({ success: true, content: 'second attempt' })
        const escaped = 'hp ok'
        const given = { lorebook: { placed: false, entries: [{ role: 'system', content: escaped, constant: true }] } }
        const prompt: string[] = []
        const entries: string[] = []
        plugins.replacerbeforeRequest.add((input: any, _type: string, m: any) => {
            prompt.push(input[0].content)
            entries.push(m.lorebook.entries[0].content)
            return input
        })
        await expect(request(args({ formated: [{ role: 'system', content: escaped }], beforeRequestMeta: given }), 'model'))
            .resolves.toMatchObject({ type: 'success', result: 'second attempt' })
        expect(entries).toEqual(['{{hp}} (ok):', '{{hp}} (ok):'])
        expect(entries).toEqual(prompt)
        expect(given.lorebook.entries[0].content).toBe(escaped)
    })

    test('a meta whose entries cannot be prepared gives the replacer undefined and the request is unchanged', async () => {
        const hook = vi.fn((input: any, ..._rest: any[]) => input)
        plugins.replacerbeforeRequest.add(hook)
        const broken = { lorebook: { placed: false, entries: [{ role: 'system', content: 42 as any, constant: true }] } }
        await expect(request(args({ beforeRequestMeta: broken }), 'model')).resolves.toMatchObject({ type: 'success', result: 'response' })
        expect(hook).toHaveBeenCalledOnce()
        expect(hook.mock.calls[0][0]).toEqual([{ role: 'user', content: 'original' }])
        expect(hook.mock.calls[0][2]).toBeUndefined()
    })
})

describe('reformater non-leading system serialization', () => {
    test('leaves non-leading system content unprefixed when systemContentReplacement is empty', () => {
        harness.db.systemContentReplacement = ''
        harness.db.systemRoleReplacement = 'user'
        const out = reformater([
            { role: 'system', content: 'Lead 1' },
            { role: 'system', content: 'Lead 2', cachePoint: true },
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Hi' },
            { role: 'system', content: '## Past Summary' },
            { role: 'user', content: 'Continue' },
        ], [LLMFlags.hasFirstSystemPrompt])

        expect(out).toEqual([
            { role: 'system', content: 'Lead 1\n\nLead 2', cachePoint: true },
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Hi' },
            { role: 'user', content: '## Past Summary' },
            { role: 'user', content: 'Continue' },
        ])
    })

    test('merges unprefixed non-leading system into adjacent user when requiresAlternateRole is set', () => {
        harness.db.systemContentReplacement = ''
        harness.db.systemRoleReplacement = 'user'
        const out = reformater([
            { role: 'system', content: 'Lead' },
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Hi' },
            { role: 'system', content: 'Past Summary' },
            { role: 'system', content: 'Author Note' },
            { role: 'user', content: 'Tail' },
        ], [LLMFlags.hasFirstSystemPrompt, LLMFlags.requiresAlternateRole])

        expect(out).toEqual([
            { role: 'system', content: 'Lead' },
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Hi' },
            { role: 'user', content: 'Past Summary\nAuthor Note\nTail' },
        ])
    })

    test('applies explicit systemContentReplacement template when configured', () => {
        harness.db.systemContentReplacement = '[NOTE] {{slot}}'
        harness.db.systemRoleReplacement = 'user'
        const out = reformater([
            { role: 'system', content: 'Lead' },
            { role: 'user', content: 'Hello' },
            { role: 'system', content: 'Mid card $& price' },
        ], [LLMFlags.hasFirstSystemPrompt])

        expect(out).toEqual([
            { role: 'system', content: 'Lead' },
            { role: 'user', content: 'Hello' },
            { role: 'user', content: '[NOTE] Mid card $& price' },
        ])
    })

    test('classic Anthropic path keeps non-leading system messages in place without "System: " prefix when hasFullSystemPrompt is enabled', async () => {
        harness.db.claudeAPIKey = 'sk-ant-test'
        harness.db.thinkingType = 'off'
        harness.models.set('claude-full', model('claude-full', harness.formats.Anthropic, {
            flags: [FULL],
            provider: harness.providersEnum.Anthropic,
        }))
        const body = await previewBody('claude-full', {
            formated: [
                { role: 'system', content: 'Lead 1' },
                { role: 'system', content: 'Lead 2' },
                { role: 'user', content: 'Hello' },
                { role: 'assistant', content: 'Hi' },
                { role: 'system', content: 'Past Summary' },
                { role: 'user', content: 'Tail' },
            ],
        })
        expect(body.system).toBe('Lead 1\n\nLead 2')
        expect(body.messages).toEqual([
            { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
            { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] },
            { role: 'user', content: [{ type: 'text', text: 'Past Summary\n\nTail' }] },
        ])
    })

    test('mustStartWithUserInput preserves leading consecutive system messages when hasFullSystemPrompt is active', () => {
        const alreadyUser = reformater([
            { role: 'system', content: 'Lead 1' },
            { role: 'system', content: 'Lead 2' },
            { role: 'user', content: 'Hello' },
        ], [LLMFlags.hasFullSystemPrompt, LLMFlags.mustStartWithUserInput])
        expect(alreadyUser).toEqual([
            { role: 'system', content: 'Lead 1' },
            { role: 'system', content: 'Lead 2' },
            { role: 'user', content: 'Hello' },
        ])

        const startsAssistant = reformater([
            { role: 'system', content: 'Lead 1' },
            { role: 'assistant', content: 'Greeting' },
        ], [LLMFlags.hasFullSystemPrompt, LLMFlags.mustStartWithUserInput])
        expect(startsAssistant).toEqual([
            { role: 'system', content: 'Lead 1' },
            { role: 'user', content: ' ' },
            { role: 'assistant', content: 'Greeting' },
        ])
    })

    test('requestModelPreset with startWithUserInput + alternateRole keeps leading systemInstruction/system and preserves cache_control', async () => {
        harness.db.modelPresets = [
            {
                id: 'preset-ant',
                name: 'Anthropic Preset',
                startWithUserInput: true,
                alternateRole: true,
                userValues: { apiKey: 'sk-ant', modelId: 'claude-demo' },
                createdAt: 0,
                updatedAt: 0,
                profileSnapshot: {
                    profileId: 'demo:anthropic',
                    profileVersion: 1,
                    providerBaseId: 'anthropic',
                    providerBaseVersion: 1,
                    adapterKind: 'anthropic-messages',
                    auth: { kind: 'x-api-key', fields: ['apiKey'] },
                    endpoint: { kind: 'static', url: 'https://demo.test/v1/messages' },
                    modelId: 'claude-demo',
                    schema: [
                        { key: 'apiKey', type: 'string', label: 'API Key', secret: true, mapsTo: { target: 'auth', path: 'apiKey' } },
                        { key: 'modelId', type: 'string', label: 'Model', default: 'claude-demo', mapsTo: { target: 'body', path: 'model' } },
                    ],
                    uiSchema: { groups: [], fields: [] },
                    defaults: { max_tokens: 1024 },
                    headerTemplate: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
                    capabilities: ['streaming'],
                },
            },
            {
                id: 'preset-gem',
                name: 'Gemini Preset',
                startWithUserInput: true,
                alternateRole: true,
                userValues: { apiKey: 'gk-test', modelId: 'gemini-demo' },
                createdAt: 0,
                updatedAt: 0,
                profileSnapshot: {
                    profileId: 'demo:google',
                    profileVersion: 1,
                    providerBaseId: 'google',
                    providerBaseVersion: 1,
                    adapterKind: 'google-gemini',
                    auth: { kind: 'x-goog-api-key', fields: ['apiKey'] },
                    endpoint: { kind: 'static', url: 'https://demo.test/v1beta/models' },
                    modelId: 'gemini-demo',
                    schema: [
                        { key: 'apiKey', type: 'string', label: 'API Key', secret: true, mapsTo: { target: 'auth', path: 'apiKey' } },
                        { key: 'modelId', type: 'string', label: 'Model', default: 'gemini-demo', mapsTo: { target: 'body', path: 'model' } },
                    ],
                    uiSchema: { groups: [], fields: [] },
                    defaults: {},
                    headerTemplate: { 'Content-Type': 'application/json' },
                    capabilities: ['streaming'],
                },
            },
        ]
        const formated = [
            { role: 'system', content: 'Main system' },
            { role: 'assistant', content: 'Bot greeting' },
            { role: 'user', content: 'Static lore', cachePoint: true },
            { role: 'system', content: 'Past Summary' },
            { role: 'user', content: 'Tail' },
        ]

        // Anthropic native preset
        harness.chat = {
            id: 'chat-ant',
            useModelPreset: true,
            modelBinding: { main: 'preset-ant', separateAux: false, aux: {} },
        }
        const antRes = await requestChatDataMain({
            formated,
            bias: {},
            useStreaming: false,
            previewBody: true,
        } as any, 'model')
        expect(antRes.type).toBe('success')
        const antBody = JSON.parse(antRes.result as string).body
        expect(antBody.system).toBe('Main system')
        expect(antBody.messages).toEqual([
            { role: 'user', content: [{ type: 'text', text: ' ' }] },
            { role: 'assistant', content: [{ type: 'text', text: 'Bot greeting' }] },
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'Static lore', cache_control: { type: 'ephemeral' } },
                    { type: 'text', text: 'Past Summary' },
                    { type: 'text', text: 'Tail' },
                ],
            },
        ])

        // Gemini native preset
        harness.chat = {
            id: 'chat-gem',
            useModelPreset: true,
            modelBinding: { main: 'preset-gem', separateAux: false, aux: {} },
        }
        const gemRes = await requestChatDataMain({
            formated,
            bias: {},
            useStreaming: false,
            previewBody: true,
        } as any, 'model')
        expect(gemRes.type).toBe('success')
        const gemBody = JSON.parse(gemRes.result as string).body
        expect(gemBody.systemInstruction).toEqual({ parts: [{ text: 'Main system' }] })
        expect(gemBody.contents).toEqual([
            { role: 'user', parts: [{ text: ' ' }] },
            { role: 'model', parts: [{ text: 'Bot greeting' }] },
            { role: 'user', parts: [{ text: 'Static lore\n\nPast Summary\n\nTail' }] },
        ])
    })

    test('requestModelPreset with google-interactions promotes mid-chat system after model to native system_input and keeps trailing system unprefixed', async () => {
        harness.db.modelPresets = [
            {
                id: 'preset-gi',
                name: 'Gemini Interactions Preset',
                startWithUserInput: true,
                alternateRole: true,
                userValues: { apiKey: 'gk-test', modelId: 'gemini-4-neon' },
                createdAt: 0,
                updatedAt: 0,
                profileSnapshot: {
                    profileId: 'google-interactions:gemini-4-neon',
                    profileVersion: 1,
                    providerBaseId: 'google-interactions',
                    providerBaseVersion: 1,
                    adapterKind: 'google-interactions',
                    auth: { kind: 'x-goog-api-key', fields: ['apiKey'] },
                    endpoint: { kind: 'static', url: 'https://generativelanguage.googleapis.com/v1beta/interactions' },
                    modelId: 'gemini-4-neon',
                    schema: [
                        { key: 'apiKey', type: 'string', label: 'API Key', secret: true, mapsTo: { target: 'auth', path: 'apiKey' } },
                        { key: 'modelId', type: 'string', label: 'Model', default: 'gemini-4-neon', mapsTo: { target: 'body', path: 'model' } },
                    ],
                    uiSchema: { groups: [], fields: [] },
                    defaults: {},
                    headerTemplate: { 'Content-Type': 'application/json', 'Api-Revision': '2026-05-20' },
                    capabilities: ['streaming', 'reasoning', 'vision', 'tools', 'json'],
                },
            },
        ]
        harness.chat = {
            id: 'chat-gi',
            useModelPreset: true,
            modelBinding: { main: 'preset-gi', separateAux: false, aux: {} },
        }
        const res = await requestChatDataMain({
            formated: [
                { role: 'system', content: 'Main system' },
                { role: 'assistant', content: 'Bot turn 1' },
                { role: 'assistant', content: 'Bot turn 2' },
                { role: 'system', content: 'Past Summary' },
                { role: 'system', content: 'Author Note' },
                { role: 'user', content: 'User tail' },
                { role: 'system', content: 'PostEverything card' },
            ],
            bias: {},
            useStreaming: false,
            previewBody: true,
        } as any, 'model')

        expect(res.type).toBe('success')
        const envelope = JSON.parse(res.result as string)
        expect(envelope.url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions')
        expect(envelope.headers['Api-Revision']).toBe('2026-05-20')
        expect(envelope.body.model).toBe('gemini-4-neon')
        expect(envelope.body.system_instruction).toBe('Main system')
        expect(envelope.body.store).toBe(false)
        expect(envelope.body.input).toEqual([
            { type: 'user_input', content: [{ type: 'text', text: ' ' }] },
            { type: 'model_output', content: [{ type: 'text', text: 'Bot turn 1\n\nBot turn 2' }] },
            { type: 'system_input', content: [{ type: 'text', text: 'Past Summary\n\nAuthor Note' }] },
            { type: 'user_input', content: [{ type: 'text', text: 'User tail\n\nPostEverything card' }] },
        ])
    })
})
