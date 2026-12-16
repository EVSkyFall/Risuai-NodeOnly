import { test, expect, vi } from 'vitest'
import fs from 'node:fs'
import ts from 'typescript'
import { raceAbort, throwIfAborted } from '../abort'

vi.mock('src/ts/globalApi.svelte', () => ({ forageStorage: {} }))
const { ModelJobBusyError, ModelJobConnectionLostError } = await import('./jobFetch')
const source = fs.readFileSync('src/ts/process/request/request.ts', 'utf8')
const ast = ts.createSourceFile('request.ts', source, ts.ScriptTarget.Latest, true)
const fn = (name: string) => ast.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name)!
const presetTry = fn('requestModelPreset').body!.statements.find((node): node is ts.TryStatement => ts.isTryStatement(node) && !!node.catchClause?.block.getText(ast).includes('noRetry'))!
const failedResult = presetTry.catchClause!.block.statements.find(ts.isReturnStatement)!.getText(ast)
function evaluate(code: string, deps: Record<string, unknown>) {
    const js = ts.transpileModule(`const { ${Object.keys(deps).join(',')} } = deps; ${code}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
    return new Function('deps', js)(deps)
}

test.each(['model', 'memory'])('a transient job connection loss remains retryable for %s requests', async mode => {
    const failed = evaluate(failedResult, {
        err: new ModelJobConnectionLostError(), ModelJobBusyError, ModelJobConnectionLostError,
        wireModel: 'wire-model', preset: { name: 'Preset' }, kind: 'chatgpt',
    })
    const dispatch = vi.fn().mockResolvedValueOnce(failed).mockResolvedValueOnce({ type: 'success', result: 'reattached response', model: 'wire-model' })
    const request = evaluate(`${fn('unescapeBeforeRequestMeta').getText(ast)}; ${fn('requestChatDataInner').getText(ast)}; return requestChatDataInner;`, {
        getDatabase: () => ({ requestRetrys: 1 }), safeStructuredClone: structuredClone,
        getTools: async () => [], risuUnescape: (x: string) => x,
        pluginV2: { replacerbeforeRequest: new Set(), replacerafterRequest: new Set() },
        getCurrentCharacter: () => undefined, getCurrentChat: () => undefined,
        captureRequestBinding: () => ({ plan: true }), shouldStageMainRequestSnapshot: () => false,
        requestChatDataMain: dispatch, raceAbort, throwIfAborted,
        console: { warn: vi.fn(), error: vi.fn() },
    })
    const arg = { replayExact: true, formated: [{ role: 'user', content: 'request' }], ...(mode === 'model' ? { chatId: 'same-generation', realChatId: 'chat' } : {}) }
    await expect(request(arg, mode)).resolves.toMatchObject({ type: 'success', result: 'reattached response' })
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(dispatch.mock.calls[0][0].chatId).toBe(dispatch.mock.calls[1][0].chatId)
})

function hookedRequest(deps: Record<string, unknown>) {
    const helpers = ['unescapeBeforeRequestMeta', 'copyBeforeRequestMeta', 'replacerWithTimeout', 'requestChatDataInner']
    return evaluate(`${helpers.map(name => fn(name).getText(ast)).join('; ')}; return requestChatDataInner;`, {
        REPLACER_BEFORE_TIMEOUT_MS: 600000, REPLACER_AFTER_TIMEOUT_MS: 60000,
        getDatabase: () => ({ requestRetrys: 1 }), safeStructuredClone: structuredClone,
        getTools: async () => [], risuUnescape: (x: string) => x,
        getCurrentCharacter: () => ({}), getCurrentChat: () => ({}), shouldStageMainRequestSnapshot: () => false,
        captureRequestBinding: () => ({ plan: false }),
        raceAbort, throwIfAborted,
        ...deps,
    })
}

test.each([true, false])('the sending ChatGPT chat owns the request even after navigation or an old paid fallback (replay=%s)', async replayExact => {
    let selected = 'plan'
    const dispatch = vi.fn(async () => ({ type: 'fail', result: '429', noRetry: true }))
    const request = hookedRequest({
        getDatabase: () => ({ requestRetrys: 1, fallbackModels: { model: ['paid', '', 'also-paid'] } }),
        getCurrentChat: () => ({ id: selected }),
        captureRequestBinding: (chat: any) => ({ plan: chat.id === 'plan', chat }),
        getTools: async () => { selected = 'other'; return [] },
        pluginV2: { replacerbeforeRequest: new Set(), replacerafterRequest: new Set() },
        runTrigger: async () => null, requestChatDataMain: dispatch,
        console: { warn: vi.fn(), error: vi.fn() },
    })
    await expect(request({
        realChatId: 'plan', currentChar: { chats: [{ id: 'plan' }] },
        replayExact, replayStaticModel: 'paid', formated: [{ role: 'user', content: 'message' }],
    }, 'model')).resolves.toMatchObject({ type: 'fail', result: '429' })
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch.mock.calls[0]).toMatchObject([{ staticModel: '' }, 'model', null, { plan: true, chat: { id: 'plan' } }])
})

test('each attempt applies request hooks to the original messages once', async () => {
    const before = vi.fn((messages: { content: string }[]) => {
        messages[0].content += 'B'
        return messages
    })
    const runTrigger = vi.fn(async (_char, _mode, args) => {
        const messages = JSON.parse(args.displayData)
        messages[0].content += 'T'
        return { displayData: JSON.stringify(messages) }
    })
    const seen: string[] = []
    const dispatch = vi.fn(async (arg: { formated: { content: string }[] }) => {
        seen.push(arg.formated[0].content)
        return seen.length === 1 ? { type: 'fail', result: 'retry' } : { type: 'success', result: 'ok' }
    })
    const request = hookedRequest({
        pluginV2: { replacerbeforeRequest: new Set([before]), replacerafterRequest: new Set() },
        runTrigger, requestChatDataMain: dispatch,
        console: { warn: vi.fn(), error: vi.fn(), log: vi.fn() },
    })
    const messages = [{ role: 'user', content: 'A' }]
    await expect(request({ replayExact: false, formated: messages, bias: {}, tools: [] }, 'model')).resolves.toMatchObject({ type: 'success', result: 'ok' })
    expect(seen).toEqual(['ABT', 'ABT'])
    expect(messages[0].content).toBe('A')
})

test('a request with no request trigger passes the prompt through without logging an error', async () => {
    const error = vi.fn()
    const seen: string[] = []
    const request = hookedRequest({
        pluginV2: { replacerbeforeRequest: new Set(), replacerafterRequest: new Set() },
        // runTrigger answers null when the character and modules have no triggers.
        runTrigger: vi.fn(async () => null),
        requestChatDataMain: vi.fn(async (arg: { formated: { content: string }[] }) => {
            seen.push(arg.formated[0].content)
            return { type: 'success', result: 'ok' }
        }),
        console: { warn: vi.fn(), error, log: vi.fn() },
    })
    await expect(request({ replayExact: false, formated: [{ role: 'user', content: 'A' }], bias: {}, tools: [] }, 'model')).resolves.toMatchObject({ type: 'success' })
    expect(seen).toEqual(['A'])
    expect(error).not.toHaveBeenCalled()
})
