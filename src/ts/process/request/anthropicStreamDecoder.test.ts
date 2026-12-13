import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { describe, expect, test, vi } from 'vitest'
import { throwIfAborted } from '../abort'

// Drives the Anthropic SSE reader from requestClaudeHTTP as written in
// anthropic.ts, with fake byte streams in place of the network.
const path = 'src/ts/process/request/anthropic.ts'
const ast = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
let streamSource = ''
function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'stream' && node.initializer
        && ts.isNewExpression(node.initializer) && node.initializer.getText(ast).includes('parserData')) {
        streamSource = node.initializer.getText(ast)
    }
    ts.forEachChild(node, visit)
}
visit(ast)
const depNames = ['res', 'db', 'arg', 'body', 'headers', 'replacerURL', 'copilotTaskId', 'fetchNative', 'sleep',
    'textifyReadableStream', 'throwIfAborted', 'callTool', 'encodeToolCall', 'requestClaudeHTTP', 'console']
const createStream = new Function(...depNames, ts.transpileModule(
    `let breakError = ''; let thinking = false; let streamToolUseBlocks = []; let currentToolBlock = null;
    let streamStopReason = null; let streamContentBlocks = []; return ${streamSource}`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
).outputText)

const encoder = new TextEncoder()
const sse = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`
const delta = (text: string) => sse({ type: 'content_block_delta', delta: { type: 'text_delta', text } })
const textBlock = sse({ type: 'content_block_start', content_block: { type: 'text' } })
const end = sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })

// Byte chunks, then (optionally) a dropped connection. A real stream whose read
// has failed answers cancel() with a promise rejected with that error.
function body(chunks: Uint8Array[], dropAfter = false, cancelRejects = false) {
    return {
        getReader: () => ({
            read: async () => {
                const value = chunks.shift()
                if (value) return { done: false, value }
                if (dropAfter) throw new TypeError('network error')
                return { done: true, value: undefined }
            },
            cancel: () => cancelRejects ? Promise.reject(new TypeError('network error')) : Promise.resolve(),
        }),
    }
}

// Splits the UTF-8 of `text` inside the first occurrence of `char`.
function splitInside(text: string, char: string) {
    const bytes = encoder.encode(text)
    const at = encoder.encode(text.slice(0, text.indexOf(char))).length + 1
    return [bytes.slice(0, at), bytes.slice(at)]
}

async function run(
    first: ReturnType<typeof body>, reconnect?: ReturnType<typeof body>, db = { antiServerOverloads: false },
    retry = { status: 200, errorBody: '' }, fetchImpl?: (url: string, init: { body: string, interceptor?: string }) => Promise<unknown>,
) {
    const fetchNative = vi.fn(fetchImpl ?? (async () => ({ status: retry.status, body: reconnect })))
    const callTool = vi.fn(async () => [{ type: 'text', text: 'sunny' }])
    const requestClaudeHTTP = vi.fn(async () => ({ type: 'success', result: 'It is sunny.' }))
    const deps: Record<string, unknown> = {
        res: { status: 200, body: first }, db, arg: { chatId: 'chat' },
        body: { messages: [] }, headers: {}, replacerURL: 'https://example.invalid', copilotTaskId: undefined,
        fetchNative, sleep: async () => {}, textifyReadableStream: async () => retry.errorBody, throwIfAborted,
        callTool, encodeToolCall: vi.fn(), requestClaudeHTTP,
        console: { warn: vi.fn(), log: vi.fn(), error: vi.fn() },
    }
    const stream: ReadableStream<{ '0': string }> = createStream(...depNames.map((name) => deps[name]))
    const reader = stream.getReader()
    let last = ''
    while (true) {
        const { done, value } = await reader.read()
        if (done) break
        last = value['0']
    }
    return { text: last, fetchNative, toolCalls: callTool.mock.calls, followUps: requestClaudeHTTP.mock.calls }
}

test('the stream reader was found in anthropic.ts', () => {
    expect(streamSource).toContain('decoder.decode(value, { stream: true })')
})

test('a character split across two chunks of one stream stays intact', async () => {
    const [head, tail] = splitInside(textBlock + delta('가나다') + end, '나')
    const { text } = await run(body([head, tail]))
    expect(text).toBe('가나다')
})

test.each([
    ['continuation', textBlock + delta('가') + delta('나')],
    ['full retry', delta('나')],
])('bytes left by a cut stream do not corrupt the first event after a %s reconnect', async (_path, cut) => {
    // The connection drops in the middle of 나's bytes.
    const [sent] = splitInside(cut, '나')
    const { text, fetchNative } = await run(body([sent], true), body([encoder.encode(delta('다') + end)]))
    expect(fetchNative).toHaveBeenCalledOnce()
    expect(text.endsWith('다')).toBe(true)
    expect(text).not.toContain('�')
})

test('bytes left by a stream cut for an overload retry do not corrupt the first event of the retry', async () => {
    // The overload error is the first line, so the retry starts parsing at its first line.
    const overload = sse({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })
    const [sent] = splitInside(overload + delta('나'), '나')
    const { text, fetchNative } = await run(body([sent]), body([encoder.encode(delta('다') + end)]), { antiServerOverloads: true })
    expect(fetchNative).toHaveBeenCalledOnce()
    expect(text).toBe('다')
})

describe('an overload retry starts a new answer', () => {
    const overload = sse({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })
    const thinkingBlock = sse({ type: 'content_block_start', content_block: { type: 'thinking' } })
    const thinkingDelta = (thinking: string) => sse({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking } })
    const blockStop = sse({ type: 'content_block_stop' })
    const retry = (first: string, second: string) => run(
        body([encoder.encode(first)]), body([encoder.encode(second)]), { antiServerOverloads: true },
    )

    test('from the first line of the retried stream when the overload comes mid-stream', async () => {
        const { text, fetchNative } = await retry(textBlock + delta('가') + delta('나') + overload, textBlock + delta('다') + delta('라') + end)
        expect(fetchNative).toHaveBeenCalledOnce()
        expect(text).toBe('다라')
    })

    test.each([
        ['its error body', 'retry refused: overloaded', 'retry refused: overloaded'],
        ['its status when the body is empty', '', 'HTTP 529'],
    ])('answered with an error status shows %s, as a first request does', async (_name, errorBody, shown) => {
        const { text, fetchNative } = await run(
            body([encoder.encode(textBlock + delta('가') + overload)]), body([]), { antiServerOverloads: true }, { status: 529, errorBody },
        )
        expect(fetchNative).toHaveBeenCalledOnce()
        expect(text).toBe(shown)
    })

    test('answered with an error status shows only the error after an overload during thinking', async () => {
        const { text } = await run(
            body([encoder.encode(thinkingBlock + thinkingDelta('old') + overload)]), body([]),
            { antiServerOverloads: true }, { status: 529, errorBody: 'refused' },
        )
        expect(text).toBe('refused')
    })

    test('answered with an error status runs no tool from the abandoned attempt and sends no follow-up', async () => {
        const tool = sse({ type: 'content_block_start', content_block: { type: 'tool_use', id: 'tool-1', name: 'get_weather' } })
            + sse({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"city":"Seoul"}' } })
            + blockStop
        const { text, toolCalls, followUps } = await run(
            body([encoder.encode(textBlock + delta('Checking.') + blockStop + tool + overload)]), body([]),
            { antiServerOverloads: true }, { status: 529, errorBody: 'refused' },
        )
        expect(toolCalls).toEqual([])
        expect(followUps).toEqual([])
        expect(text).toBe('refused')
    })

    describe('whose request fails outright', () => {
        // The retry request throws once; the next request is answered with `새 답`.
        const failingOnce = () => {
            let calls = 0
            return async () => {
                if (++calls === 1) throw new TypeError('network error')
                return { status: 200, body: body([encoder.encode(textBlock + delta('새 답') + end)]) }
            }
        }
        const sentAfterFailure = (fetchNative: { mock: { calls: unknown[][] } }) =>
            fetchNative.mock.calls[1]?.[1] as { body: string, interceptor: string } | undefined

        test('falls back to the full retry instead of continuing the abandoned answer', async () => {
            const { text, fetchNative } = await run(
                body([encoder.encode(textBlock + delta('옛 답') + blockStop + overload)]), undefined,
                { antiServerOverloads: true }, undefined, failingOnce(),
            )
            const sent = sentAfterFailure(fetchNative)
            expect(sent?.interceptor).toBe('anthropic_streaming_retry')
            expect(JSON.parse(sent?.body ?? '{}').messages).toEqual([])
            expect(text).toBe('새 답')
        })

        test('runs no tool from the abandoned attempt and sends no follow-up', async () => {
            const tool = sse({ type: 'content_block_start', content_block: { type: 'tool_use', id: 'tool-1', name: 'get_weather' } })
                + sse({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"city":"Seoul"}' } })
                + blockStop
            const { text, toolCalls, followUps } = await run(
                body([encoder.encode(tool + overload)]), undefined, { antiServerOverloads: true }, undefined, failingOnce(),
            )
            expect(toolCalls).toEqual([])
            expect(followUps).toEqual([])
            expect(text).toBe('새 답')
        })
    })

    test('completes with no unhandled rejection when cancelling the overloaded stream rejects', async () => {
        const unhandled = vi.fn()
        process.on('unhandledRejection', unhandled)
        try {
            const { text, fetchNative } = await run(
                body([encoder.encode(textBlock + delta('가') + overload)], false, true),
                body([encoder.encode(textBlock + delta('다') + end)]),
                { antiServerOverloads: true },
            )
            await new Promise((resolve) => setTimeout(resolve, 20))
            expect(fetchNative).toHaveBeenCalledOnce()
            expect(text).toBe('다')
            expect(unhandled).not.toHaveBeenCalled()
        } finally {
            process.off('unhandledRejection', unhandled)
        }
    })

    test('without thinking state left from the overloaded stream', async () => {
        const { text } = await retry(
            thinkingBlock + thinkingDelta('old') + overload,
            thinkingBlock + thinkingDelta('new') + blockStop + textBlock + delta('답') + end,
        )
        expect(text).toBe('<Thoughts>\nnew</Thoughts>\n\n답')
    })
})

describe('each complete line is parsed once, however the network splits the stream', () => {
    // Anthropic's own framing: an event line, a data line, then a blank line.
    const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
    const thinkingThenText = ev('message_start', { message: { id: 'msg' } })
        + ev('content_block_start', { index: 0, content_block: { type: 'thinking' } })
        + ev('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: '생각 중' } })
        + ev('content_block_stop', { index: 0 })
        + ev('content_block_start', { index: 1, content_block: { type: 'text' } })
        + ev('content_block_delta', { index: 1, delta: { type: 'text_delta', text: '안녕' } })
        + ev('content_block_delta', { index: 1, delta: { type: 'text_delta', text: '하세요' } })
        + ev('content_block_stop', { index: 1 })
        + ev('message_delta', { delta: { stop_reason: 'end_turn' } })
        + ev('message_stop', {})
    const toolUse = ev('message_start', { message: { id: 'msg' } })
        + ev('content_block_start', { index: 0, content_block: { type: 'text' } })
        + ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Checking.' } })
        + ev('content_block_stop', { index: 0 })
        + ev('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'tool-1', name: 'get_weather' } })
        + ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"city":' } })
        + ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '"Seoul"}' } })
        + ev('content_block_stop', { index: 1 })
        + ev('message_delta', { delta: { stop_reason: 'tool_use' } })
        + ev('message_stop', {})
    const whole = (stream: string) => run(body([encoder.encode(stream)]))
    const splitBytes = (stream: string, at: number) => {
        const bytes = encoder.encode(stream)
        return run(body([bytes.slice(0, at), bytes.slice(at)]))
    }
    // Splits into two chunks just after the first `marker` at or after the first `after`.
    const splitAfter = (stream: string, after: string, marker: string) => {
        const found = stream.indexOf(marker, stream.indexOf(after))
        expect(stream.includes(after) && found >= 0).toBe(true)
        return splitBytes(stream, encoder.encode(stream.slice(0, found + marker.length)).length)
    }

    test('the unsplit streams give the expected answers', async () => {
        expect((await whole(thinkingThenText)).text).toBe('<Thoughts>\n생각 중</Thoughts>\n\n안녕하세요')
        const tool = await whole(toolUse)
        expect(tool.text).toBe('Checking.It is sunny.')
        expect(tool.toolCalls).toEqual([['get_weather', { city: 'Seoul' }, undefined]])
    })

    test.each([
        ['between the two newlines after an event', '"thinking":"생각 중"', '}}\n'],
        ['in the middle of a data line', '"text_delta","text":"안녕"', '"text":"'],
        ['exactly after data:', 'event: content_block_delta', 'data:'],
        ['right after a single newline that ends an event line', '안녕', 'event: content_block_delta\n'],
    ])('a chunk that ends %s', async (_name, after, marker) => {
        expect((await splitAfter(thinkingThenText, after, marker)).text).toBe((await whole(thinkingThenText)).text)
    })

    test.each([
        ['inside its first data line', 'partial_json'],
        ['between the two newlines after it', '\\"city\\":"}}\n'],
    ])('a tool input_json_delta split %s reaches the tool whole', async (_name, marker) => {
        const split = await splitAfter(toolUse, '"input_json_delta"', marker)
        const unsplit = await whole(toolUse)
        expect(split.toolCalls).toEqual(unsplit.toolCalls)
        expect(split.text).toBe(unsplit.text)
    })

    test.each([['thinking then text', thinkingThenText], ['tool use', toolUse]])(
        'every two-chunk split of the %s stream gives the unsplit answer', async (_name, stream) => {
            const unsplit = await whole(stream)
            const length = encoder.encode(stream).length
            const wrong: number[] = []
            for (let at = 1; at < length; at++) {
                const split = await splitBytes(stream, at)
                if (split.text !== unsplit.text || JSON.stringify(split.toolCalls) !== JSON.stringify(unsplit.toolCalls)) wrong.push(at)
            }
            expect(wrong).toEqual([])
        },
    )
})

describe('a connection lost mid-stream', () => {
    const blockStop = sse({ type: 'content_block_stop' })
    const tool = sse({ type: 'content_block_start', content_block: { type: 'tool_use', id: 'tool-1', name: 'get_weather' } })
        + sse({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"city":"Seoul"}' } })
        + blockStop

    test.each([
        ['runs its completed tool', tool, undefined, 'It is sunny.'],
        ['continues its partial answer', textBlock + delta('가') + blockStop, delta('나') + end, '가나'],
        ['retries in full', 'data: {"type":"content_block_del', textBlock + delta('다') + end, '다'],
    ])('%s with no unhandled rejection from cancelling the broken stream', async (_path, cut, retried, shown) => {
        const unhandled = vi.fn()
        process.on('unhandledRejection', unhandled)
        try {
            const reconnect = retried === undefined ? undefined : body([encoder.encode(retried)])
            const { text } = await run(body([encoder.encode(cut)], true, true), reconnect)
            await new Promise((resolve) => setTimeout(resolve, 20))
            expect(text).toBe(shown)
            expect(unhandled).not.toHaveBeenCalled()
        } finally {
            process.off('unhandledRejection', unhandled)
        }
    })

    test('a full retry after complete lines were parsed reads the new stream from its first line', async () => {
        // message_start and ping move the line index past 0 but carry no content,
        // so the drop leads to a full retry rather than a continuation.
        const started = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg"}}\n\n'
            + 'event: ping\ndata: {"type":"ping"}\n\n'
        const { text, fetchNative } = await run(body([encoder.encode(started)], true), body([encoder.encode(textBlock + delta('다') + end)]))
        expect(fetchNative).toHaveBeenCalledOnce()
        expect((fetchNative.mock.calls[0][1] as { interceptor: string }).interceptor).toBe('anthropic_streaming_retry')
        expect(text).toBe('다')
    })
})
