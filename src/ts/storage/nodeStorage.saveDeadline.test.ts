import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

vi.mock('../alert', () => ({ alertInput: vi.fn(), waitAlert: vi.fn(), notifyError: vi.fn() }))
vi.mock('./risuSave', () => ({
    decodeRisuSave: vi.fn(async () => ({})),
    encodeRisuSaveLegacy: vi.fn(() => new Uint8Array([1])),
}))
vi.mock('./database.svelte', () => ({ normalizeChat: (chat: any) => chat }))

const { NodeStorage, saveResponseDeadlineMs, startLongTimer } = await import('./nodeStorage')
const { AutoStorage } = await import('./autoStorage')
const { alertInput } = await import('../alert')

const BASE_MS = saveResponseDeadlineMs(0)
const IDLE_MS = 60_000

function setUpStorage(fetchMock: ReturnType<typeof vi.fn>) {
    ;(NodeStorage as any).sessionInitialized = true
    ;(NodeStorage as any).sessionPending = null
    const storage = new NodeStorage(fetchMock as any, { baseDelayMs: 0, delay: vi.fn(async () => {}), random: () => 1 })
    storage.authChecked = true
    vi.spyOn(storage, 'createAuth').mockResolvedValue('token')
    return storage
}

/** A link that dropped silently and a fetch that ignores the abort. */
const silentFetch = () => vi.fn((_input: any, _init: RequestInit) => new Promise<Response>(() => {}))

/** Headers arrive with a first chunk, then the body never continues. */
function stalledBodyFetch(headers: Record<string, string> = {}, status = 200) {
    return vi.fn(async (_input: any, _init: RequestInit) => new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode('{')) },
    }), { status, headers }))
}

function track(promise: Promise<unknown>) {
    const state = { settled: false, error: undefined as unknown }
    promise.then(() => { state.settled = true }, (error) => { state.settled = true; state.error = error })
    return state
}

const requests: [string, (s: any) => Promise<unknown>][] = [
    ['POST /api/patch', (s) => s.patchItem('database/database.bin', { patch: [], expectedHash: 'h' })],
    ['POST /api/write', (s) => s.setItem('database/database.bin', new Uint8Array([1]), 'etag', undefined, { saveDeadline: true })],
    ['POST /api/chat-content', (s) => s.saveChatContentDelta('c', 0, 'chat', { message: [] }, null)],
    ['GET /api/read', (s) => s.getItem('database/database.bin', { saveDeadline: true })],
]

describe('save request deadlines (#114)', () => {
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

    for (const [name, run] of requests) {
        test(`${name}: no answer fails after the deadline even when fetch ignores the abort`, async () => {
            const fetchMock = silentFetch()
            const state = track(run(setUpStorage(fetchMock)))
            await vi.advanceTimersByTimeAsync(BASE_MS - 1000)
            expect(state.settled).toBe(false)
            await vi.advanceTimersByTimeAsync(2000)
            expect(state.settled).toBe(true)
            expect((state.error as Error).name).toBe('TimeoutError')
            expect(fetchMock).toHaveBeenCalledTimes(1)
            expect((fetchMock.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true)
        })

        test(`${name}: a body that stops arriving fails after the idle time`, async () => {
            // A chat save reads its body only for a refused delta.
            const chat = name.includes('chat-content')
            const fetchMock = stalledBodyFetch({}, chat ? 409 : 200)
            const state = track(chat
                ? setUpStorage(fetchMock).saveChatContentDelta('c', 0, 'chat', { message: [] }, { count: 1, fp: 'f' })
                : run(setUpStorage(fetchMock)))
            await vi.advanceTimersByTimeAsync(IDLE_MS - 1000)
            expect(state.settled).toBe(false)
            await vi.advanceTimersByTimeAsync(2000)
            expect(state.settled).toBe(true)
            expect((state.error as Error).name).toBe('TimeoutError')
            expect((fetchMock.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true)
        })
    }

    const errorAnswers: [string, (s: any) => Promise<unknown>][] = [
        ['POST /api/patch', (s) => s.patchItem('database/database.bin', { patch: [], expectedHash: 'h' })],
        ['POST /api/write', (s) => s.setItem('database/database.bin', new Uint8Array([1]), 'etag', undefined, { saveDeadline: true })],
        ['GET /api/read', (s) => s.getItem('database/database.bin', { saveDeadline: true })],
    ]
    for (const [name, run] of errorAnswers) {
        test(`${name}: an error answer whose body stops arriving is reported as no answer`, async () => {
            const state = track(run(setUpStorage(stalledBodyFetch({}, 500))))
            await vi.advanceTimersByTimeAsync(IDLE_MS + 1000)
            expect(state.settled).toBe(true)
            expect((state.error as Error)?.name).toBe('TimeoutError')
        })
    }

    test('a slow download that keeps arriving is not cut off, however long it takes', async () => {
        const chunks = 10
        const fetchMock = vi.fn(async () => {
            let sent = 0
            return new Response(new ReadableStream<Uint8Array>({
                async pull(controller) {
                    if (sent === chunks) { controller.close(); return }
                    await new Promise((resolve) => setTimeout(resolve, 30_000))
                    controller.enqueue(new Uint8Array([sent++]))
                },
            }), { status: 200, headers: { 'x-db-etag': 'server-etag' } })
        })
        const storage = setUpStorage(fetchMock)
        const pending = storage.getItem('database/database.bin', { saveDeadline: true })
        const state = track(pending)
        await vi.advanceTimersByTimeAsync(chunks * 30_000 + 1000)
        expect(state.settled).toBe(true)
        expect(Array.from(await pending)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
        expect(storage._lastDbEtag).toBe('server-etag')
    })

    test('the first deadline grows with the upload, up to an allowance of 300 s', async () => {
        expect(saveResponseDeadlineMs(1024 * 1024)).toBe(BASE_MS + 64_000)
        expect(saveResponseDeadlineMs(500 * 1024 * 1024)).toBe(BASE_MS + 300_000)

        const fetchMock = silentFetch()
        const state = track(setUpStorage(fetchMock).setItem('database/database.bin', new Uint8Array(1024 * 1024), 'etag', undefined, { saveDeadline: true }))
        await vi.advanceTimersByTimeAsync(BASE_MS + 63_000)
        expect(state.settled).toBe(false)
        await vi.advanceTimersByTimeAsync(2000)
        expect((state.error as Error).name).toBe('TimeoutError')
    })

    test('a read whose body stalls keeps the etag the client held', async () => {
        const storage = setUpStorage(stalledBodyFetch({ 'x-db-etag': 'foreign' }))
        storage.setDbEtag('mine')
        const state = track(storage.getItem('database/database.bin', { saveDeadline: true }))
        await vi.advanceTimersByTimeAsync(IDLE_MS + 1000)
        expect((state.error as Error).name).toBe('TimeoutError')
        expect(storage._lastDbEtag).toBe('mine')
    })

    test('reads and writes outside the save cycle (boot, assets) get no deadline', async () => {
        const fetchMock = silentFetch()
        const storage = setUpStorage(fetchMock)
        const read = track(storage.getItem('database/database.bin'))
        const write = track(storage.setItem('assets/a.png', new Uint8Array([1])))
        await vi.advanceTimersByTimeAsync(30 * 60_000)
        expect([read.settled, write.settled]).toEqual([false, false])
        expect((fetchMock.mock.calls[0][1] as RequestInit).signal).toBeUndefined()
        expect((fetchMock.mock.calls[1][1] as RequestInit).signal).toBeUndefined()
    })

    test('a patch is not encoded a second time to size its deadline, which allows three bytes a character', async () => {
        const encode = vi.spyOn(TextEncoder.prototype, 'encode')
        const patchData = { patch: [{ op: 'add', path: '/x', value: 'a'.repeat(1024 * 1024) }], expectedHash: 'h' }
        const limit = saveResponseDeadlineMs(JSON.stringify(patchData).length * 3)
        const state = track(setUpStorage(silentFetch()).patchItem('database/database.bin', patchData))
        await vi.advanceTimersByTimeAsync(limit - 1000)
        expect(state.settled).toBe(false)
        await vi.advanceTimersByTimeAsync(2000)
        expect((state.error as Error).name).toBe('TimeoutError')
        expect(encode).not.toHaveBeenCalled()
    })

    test('an answer that arrives in time is read as usual', async () => {
        const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true, etag: 'next' }), { status: 200 }))
        const storage = setUpStorage(fetchMock)
        await expect(storage.patchItem('database/database.bin', { patch: [], expectedHash: 'h' }))
            .resolves.toMatchObject({ success: true, etag: 'next' })
        expect(storage._lastDbEtag).toBe('next')
    })
})

describe('save deadlines escalate and always lead to another try (fork)', () => {
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

    const patch = (s: any) => s.patchItem('database/database.bin', { patch: [], expectedHash: 'h' })
    const answered = () => new Response(JSON.stringify({ success: true, etag: 'next' }), { status: 200 })

    test('each no-answer in a row doubles the next deadline, and an answer starts over', async () => {
        const fetchMock = vi.fn((_input: any, _init: RequestInit) => new Promise<Response>(() => {}))
        const storage = setUpStorage(fetchMock)
        for (const limit of [BASE_MS, 2 * BASE_MS, 4 * BASE_MS]) {
            const state = track(patch(storage))
            await vi.advanceTimersByTimeAsync(limit - 1000)
            expect(state.settled).toBe(false)
            await vi.advanceTimersByTimeAsync(2000)
            expect((state.error as Error).name).toBe('TimeoutError')
        }
        fetchMock.mockImplementationOnce(async () => answered())
        await expect(patch(storage)).resolves.toMatchObject({ success: true })
        const state = track(patch(storage))
        await vi.advanceTimersByTimeAsync(BASE_MS + 1000)
        expect((state.error as Error).name).toBe('TimeoutError')
    })

    test('a body that stalls counts as no answer and doubles the idle time too', async () => {
        const storage = setUpStorage(stalledBodyFetch({}, 200))
        const first = track(patch(storage))
        await vi.advanceTimersByTimeAsync(IDLE_MS + 1000)
        expect((first.error as Error).name).toBe('TimeoutError')
        const second = track(patch(storage))
        await vi.advanceTimersByTimeAsync(2 * IDLE_MS - 1000)
        expect(second.settled).toBe(false)
        await vi.advanceTimersByTimeAsync(2000)
        expect((second.error as Error).name).toBe('TimeoutError')
    })

    for (const status of [400, 401]) {
        test(`a ${status} answer whose body stalls while the auth check reads it is no answer`, async () => {
            const storage = setUpStorage(stalledBodyFetch({}, status))
            const state = track(patch(storage))
            await vi.advanceTimersByTimeAsync(IDLE_MS - 1000)
            expect(state.settled).toBe(false)
            await vi.advanceTimersByTimeAsync(2000)
            expect(state.settled).toBe(true)
            expect((state.error as Error).name).toBe('TimeoutError')
        })

        test(`a ${status} answer whose body stalls while the auth check reads it counts as one no-answer`, async () => {
            const fetchMock = stalledBodyFetch({}, status)
            const storage = setUpStorage(fetchMock)
            const first = track(patch(storage))
            await vi.advanceTimersByTimeAsync(IDLE_MS + 1000)
            expect((first.error as Error).name).toBe('TimeoutError')
            // The next request gets twice the time, not four times.
            fetchMock.mockImplementation(() => new Promise<Response>(() => {}))
            const second = track(patch(storage))
            await vi.advanceTimersByTimeAsync(2 * BASE_MS - 1000)
            expect(second.settled).toBe(false)
            await vi.advanceTimersByTimeAsync(2000)
            expect((second.error as Error).name).toBe('TimeoutError')
        })
    }

    test('a stalled error body on the request sent again after an auth retry counts as one no-answer', async () => {
        const token = `synthetic.${Buffer.from(JSON.stringify({ iat: 100, exp: 100000 })).toString('base64url')}.synthetic`
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
            if (url === '/api/test_auth') return new Response(JSON.stringify({ status: 'success', token }))
            if (url === '/api/session') return new Response(JSON.stringify({ ok: true }))
            throw new Error(`Unexpected URL: ${url}`)
        }))
        try {
            const stalled = stalledBodyFetch({}, 400)
            const fetchMock = vi.fn(async (input: any, init: RequestInit) => fetchMock.mock.calls.length === 1
                ? new Response(JSON.stringify({ error: 'Token Expired' }), { status: 401 })
                : stalled(input, init))
            const storage = setUpStorage(fetchMock)
            const first = track(patch(storage))
            await vi.advanceTimersByTimeAsync(IDLE_MS + 1000)
            expect(fetchMock).toHaveBeenCalledTimes(2)
            expect((first.error as Error).name).toBe('TimeoutError')
            fetchMock.mockImplementation(() => new Promise<Response>(() => {}))
            const second = track(patch(storage))
            await vi.advanceTimersByTimeAsync(2 * BASE_MS - 1000)
            expect(second.settled).toBe(false)
            await vi.advanceTimersByTimeAsync(2000)
            expect((second.error as Error).name).toBe('TimeoutError')
        } finally {
            vi.unstubAllGlobals()
        }
    })

    const chatAnswers: [string, (s: any) => Promise<unknown>, () => Response][] = [
        ['a chat read answered 500', (s) => expect(s.fetchChatContentDelta('c', 0, 'chat', null, null, { saveDeadline: true })).rejects.toThrow('fetchChatContent error: 500'),
            () => new Response(JSON.stringify({ error: 'busy' }), { status: 500 })],
        ['a chat read answered 404', (s) => expect(s.fetchChatContentDelta('c', 0, 'chat', null, null, { saveDeadline: true })).resolves.toBeNull(),
            () => new Response(JSON.stringify({ error: 'not found' }), { status: 404 })],
        ['a chat save answered 200', (s) => expect(s.saveChatContentDelta('c', 0, 'chat', { message: [] }, null)).resolves.toBe('ok'),
            () => new Response(JSON.stringify({ success: true }), { status: 200 })],
    ]
    for (const [name, request, answer] of chatAnswers) {
        test(`${name} after three no-answers starts the deadlines over, whether or not its body is used`, async () => {
            const fetchMock = vi.fn((_input: any, _init: RequestInit) => new Promise<Response>(() => {}))
            const storage = setUpStorage(fetchMock)
            for (const limit of [BASE_MS, 2 * BASE_MS, 4 * BASE_MS]) {
                const state = track(patch(storage))
                await vi.advanceTimersByTimeAsync(limit + 1000)
                expect((state.error as Error).name).toBe('TimeoutError')
            }
            fetchMock.mockImplementationOnce(async () => answer())
            await request(storage)
            const state = track(patch(storage))
            await vi.advanceTimersByTimeAsync(BASE_MS + 1000)
            expect((state.error as Error | undefined)?.name).toBe('TimeoutError')
        })
    }

    test('a chat read answered 404 whose body stalls is still no answer', async () => {
        const state = track(setUpStorage(stalledBodyFetch({}, 404)).fetchChatContentDelta('c', 0, 'chat', null, null, { saveDeadline: true }))
        await vi.advanceTimersByTimeAsync(IDLE_MS - 1000)
        expect(state.settled).toBe(false)
        await vi.advanceTimersByTimeAsync(2000)
        expect((state.error as Error | undefined)?.name).toBe('TimeoutError')
    })

    test('an upload slower than the first deadline allows completes on a later try', async () => {
        // The link needs 1.5 times the first deadline to take the request.
        const needed = 1.5 * BASE_MS
        const fetchMock = vi.fn((_input: any, init: RequestInit) => new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(() => resolve(answered()), needed)
            init.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('aborted', 'AbortError')) })
        }))
        const storage = setUpStorage(fetchMock)
        const first = track(patch(storage))
        await vi.advanceTimersByTimeAsync(BASE_MS + 1000)
        expect((first.error as Error).name).toBe('TimeoutError')
        const second = patch(storage)
        await vi.advanceTimersByTimeAsync(needed + 1000)
        await expect(second).resolves.toMatchObject({ success: true })
    })

    test('a deadline far past the browser timer limit still waits it out', () => {
        const fire = vi.fn()
        const days30 = 30 * 24 * 60 * 60 * 1000
        startLongTimer(days30, fire)
        vi.advanceTimersByTime(days30 - 1000)
        expect(fire).not.toHaveBeenCalled()
        vi.advanceTimersByTime(2000)
        expect(fire).toHaveBeenCalledTimes(1)
        const cancelled = vi.fn()
        const cancel = startLongTimer(days30, cancelled)
        vi.advanceTimersByTime(days30 / 2)
        cancel()
        vi.advanceTimersByTime(days30)
        expect(cancelled).not.toHaveBeenCalled()
    })

    test('a write keeps its abort signal with or without the save deadline', async () => {
        const fetchMock = vi.fn((_input: any, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(init.signal!.reason ?? new DOMException('aborted', 'AbortError')))
        }))
        const storage = setUpStorage(fetchMock)
        for (const options of [undefined, { saveDeadline: true }]) {
            const controller = new AbortController()
            const state = track(storage.setItem('inlay/x', new Uint8Array([1]), undefined, controller.signal, options))
            await vi.advanceTimersByTimeAsync(1000)
            expect(state.settled).toBe(false)
            controller.abort()
            await vi.advanceTimersByTimeAsync(0)
            expect(state.settled).toBe(true)
            expect((state.error as Error).name).toBe('AbortError')
        }
    })

    test('the full database write through AutoStorage hands the deadline over as an option, not as the signal', async () => {
        const fetchMock = silentFetch()
        const auto = new AutoStorage()
        auto.realStorage = setUpStorage(fetchMock)
        const state = track(auto.setItem('database/database.bin', new Uint8Array([1]), 'etag', { saveDeadline: true }))
        await vi.advanceTimersByTimeAsync(0)
        const init = fetchMock.mock.calls[0][1] as RequestInit
        expect(init.signal).toBeInstanceOf(AbortSignal)
        expect(new Headers(init.headers).get('x-if-match')).toBe('etag')
        await vi.advanceTimersByTimeAsync(BASE_MS + 1000)
        expect((state.error as Error).name).toBe('TimeoutError')
    })
})

describe('the shared authentication before a save (fork)', () => {
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    const token = `synthetic.${Buffer.from(JSON.stringify({ iat: 100, exp: 100000 })).toString('base64url')}.synthetic`

    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.mocked(alertInput).mockReset() })

    function unauthenticated(storageFetch: ReturnType<typeof vi.fn>) {
        const storage = new NodeStorage(storageFetch as any, { baseDelayMs: 0, delay: vi.fn(async () => {}), random: () => 1 })
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        return storage
    }

    test('no save deadline runs while the password prompt is open', async () => {
        let enter!: (value: string) => void
        vi.mocked(alertInput).mockImplementation(() => new Promise<string>((resolve) => { enter = resolve }))
        const preflight = vi.fn(async (url: string) => {
            if (url === '/api/test_auth') return json({ status: 'incorrect' })
            if (url === '/api/crypto') return new Response('digest')
            if (url === '/api/login') return json({ status: 'success', token })
            if (url === '/api/session') return json({ ok: true })
            throw new Error(`Unexpected URL: ${url}`)
        })
        vi.stubGlobal('fetch', preflight)
        const storageFetch = vi.fn((_input: any, _init: RequestInit) => new Promise<Response>(() => {}))
        const storage = unauthenticated(storageFetch)
        const state = track(storage.patchItem('database/database.bin', { patch: [], expectedHash: 'h' }))

        await vi.advanceTimersByTimeAsync(60 * 60_000)
        expect(state.settled).toBe(false)
        expect(storage.isWaitingForPassword()).toBe(true)
        expect(storageFetch).not.toHaveBeenCalled()

        enter('password')
        await vi.advanceTimersByTimeAsync(0)
        expect(storage.isWaitingForPassword()).toBe(false)
        expect(storageFetch).toHaveBeenCalledTimes(1)
        // The deadline counts from here.
        await vi.advanceTimersByTimeAsync(BASE_MS - 1000)
        expect(state.settled).toBe(false)
        await vi.advanceTimersByTimeAsync(2000)
        expect((state.error as Error).name).toBe('TimeoutError')
    })

    test.each([
        ['succeeds', json({ status: 'success', token })],
        ['fails', json({ error: 'wrong password' }, 401)],
    ])('reports when a wait at the password prompt ended, whether the login %s; a request that did not wait leaves it', async (outcome, login) => {
        let enter!: (value: string) => void
        vi.mocked(alertInput).mockImplementation(() => new Promise<string>((resolve) => { enter = resolve }))
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
            if (url === '/api/test_auth') return json({ status: 'incorrect' })
            if (url === '/api/crypto') return new Response('digest')
            if (url === '/api/login') return login.clone()
            if (url === '/api/session') return json({ ok: true })
            throw new Error(`Unexpected URL: ${url}`)
        }))
        const storage = unauthenticated(vi.fn(async () => new Response(JSON.stringify({ success: true, etag: 'next' }), { status: 200 })))
        const save = () => storage.patchItem('database/database.bin', { patch: [], expectedHash: 'h' })
        expect(storage.authReadyAt()).toBeNull()

        const promptOpened = performance.now()
        const state = track(save())
        await vi.advanceTimersByTimeAsync(11 * 60_000)
        expect(storage.authReadyAt()).toBeNull()
        enter('password')
        await vi.advanceTimersByTimeAsync(0)
        expect(state.settled).toBe(true)
        expect(state.error === undefined).toBe(outcome === 'succeeds')
        const readyAt = storage.authReadyAt()
        expect(readyAt).toBeGreaterThanOrEqual(promptOpened + 11 * 60_000)

        if (outcome === 'succeeds') {
            await vi.advanceTimersByTimeAsync(60_000)
            await save()
            expect(storage.authReadyAt()).toBe(readyAt)
        }
    })

    test.each([
        ['success', { status: 'success', token }, 1],
        ['incorrect', { status: 'incorrect' }, 1],
        ['unset', { status: 'unset' }, 2],
    ] as const)('after a set_password that got no answer, test_auth answering %s decides whether it is sent again', async (_name, answer, sends) => {
        vi.mocked(alertInput).mockResolvedValue('new password')
        let testAuthCalls = 0
        let setCalls = 0
        vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
            if (url === '/api/test_auth') return Promise.resolve(json(++testAuthCalls === 1 ? { status: 'unset' } : answer))
            if (url === '/api/crypto') return Promise.resolve(new Response('digest'))
            if (url === '/api/set_password') {
                if (++setCalls === 1) return new Promise<Response>((_resolve, reject) => {
                    init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
                })
                return Promise.resolve(json({ status: 'success' }))
            }
            if (url === '/api/login') return Promise.resolve(json({ status: 'success', token }))
            if (url === '/api/session') return Promise.resolve(json({ ok: true }))
            throw new Error(`Unexpected URL: ${url}`)
        }))
        const storage = unauthenticated(vi.fn(async () => new Response(JSON.stringify({ success: true, etag: 'next' }), { status: 200 })))
        const state = track(storage.patchItem('database/database.bin', { patch: [], expectedHash: 'h' }))
        await vi.advanceTimersByTimeAsync(60_000 + 1000)
        expect(state.settled).toBe(true)
        expect(state.error).toBeUndefined()
        expect(setCalls).toBe(sends)
    })

    test.each([
        ['no status', {}, '{}'],
        ['an error', { error: 'storage busy' }, 'storage busy'],
    ])('after a set_password that got no answer, a test_auth answer with %s fails the attempt instead of logging in', async (_name, answer, named) => {
        vi.mocked(alertInput).mockResolvedValue('new password')
        const calls: string[] = []
        let testAuthCalls = 0
        vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
            calls.push(url)
            if (url === '/api/test_auth') return Promise.resolve(json(++testAuthCalls === 1 ? { status: 'unset' } : answer))
            if (url === '/api/crypto') return Promise.resolve(new Response('digest'))
            if (url === '/api/set_password') return new Promise<Response>((_resolve, reject) => {
                init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
            })
            if (url === '/api/login') return Promise.resolve(json({ status: 'success', token }))
            if (url === '/api/session') return Promise.resolve(json({ ok: true }))
            throw new Error(`Unexpected URL: ${url}`)
        }))
        const storageFetch = vi.fn(async () => new Response(JSON.stringify({ success: true, etag: 'next' }), { status: 200 }))
        const storage = unauthenticated(storageFetch)
        const state = track(storage.patchItem('database/database.bin', { patch: [], expectedHash: 'h' }))
        await vi.advanceTimersByTimeAsync(60_000 + 1000)
        expect(state.settled).toBe(true)
        expect((state.error as Error | undefined)?.message).toContain('unexpected answer')
        expect((state.error as Error).message).toContain(named)
        expect(calls).toEqual(['/api/test_auth', '/api/crypto', '/api/set_password', '/api/test_auth'])
        expect(storageFetch).not.toHaveBeenCalled()
    })

    test('a test_auth that never answers is sent again with twice the time, and the save then goes through', async () => {
        let testAuthCalls = 0
        const preflight = vi.fn((url: string, init: RequestInit) => {
            if (url === '/api/test_auth') {
                testAuthCalls += 1
                if (testAuthCalls <= 2) return new Promise<Response>((_resolve, reject) => {
                    init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
                })
                return Promise.resolve(json({ status: 'success', token }))
            }
            if (url === '/api/session') return Promise.resolve(json({ ok: true }))
            throw new Error(`Unexpected URL: ${url}`)
        })
        vi.stubGlobal('fetch', preflight)
        const storage = unauthenticated(vi.fn(async () => new Response(JSON.stringify({ success: true, etag: 'next' }), { status: 200 })))
        const state = track(storage.patchItem('database/database.bin', { patch: [], expectedHash: 'h' }))

        await vi.advanceTimersByTimeAsync(60_000 - 1000)
        expect(testAuthCalls).toBe(1)
        await vi.advanceTimersByTimeAsync(2000)
        expect(testAuthCalls).toBe(2)
        expect((preflight.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true)
        await vi.advanceTimersByTimeAsync(2 * 60_000 - 2000)
        expect(testAuthCalls).toBe(2)
        await vi.advanceTimersByTimeAsync(2000)
        expect(testAuthCalls).toBe(3)
        await vi.advanceTimersByTimeAsync(0)
        expect(state.settled).toBe(true)
        expect(state.error).toBeUndefined()
    })

    test('an HTTP error or failed fetch in the authentication is not sent again', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
        const storage = unauthenticated(vi.fn())
        await expect(storage.patchItem('database/database.bin', { patch: [], expectedHash: 'h' })).rejects.toThrow('Failed to fetch')
        expect(vi.mocked(fetch).mock.calls.every(([url]) => url === '/api/test_auth')).toBe(true)
        // authFetch's three network retries, one test_auth each.
        expect(vi.mocked(fetch)).toHaveBeenCalledTimes(4)
    })

    test('a set_password that got no answer is not sent again once the password is set', async () => {
        vi.mocked(alertInput).mockResolvedValue('new password')
        let passwordSet = false
        const calls: string[] = []
        const preflight = vi.fn((url: string, init: RequestInit) => {
            calls.push(url)
            if (url === '/api/test_auth') return Promise.resolve(json({ status: passwordSet ? 'incorrect' : 'unset' }))
            if (url === '/api/crypto') return Promise.resolve(new Response('digest'))
            if (url === '/api/set_password') {
                // The server sets it, and the answer is lost.
                passwordSet = true
                return new Promise<Response>((_resolve, reject) => {
                    init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
                })
            }
            if (url === '/api/login') return Promise.resolve(json({ status: 'success', token }))
            if (url === '/api/session') return Promise.resolve(json({ ok: true }))
            throw new Error(`Unexpected URL: ${url}`)
        })
        vi.stubGlobal('fetch', preflight)
        const storage = unauthenticated(vi.fn(async () => new Response(JSON.stringify({ success: true, etag: 'next' }), { status: 200 })))
        const state = track(storage.patchItem('database/database.bin', { patch: [], expectedHash: 'h' }))
        await vi.advanceTimersByTimeAsync(60_000 + 1000)
        expect(state.settled).toBe(true)
        expect(state.error).toBeUndefined()
        expect(calls.filter((url) => url === '/api/set_password')).toHaveLength(1)
        expect(calls).toEqual(['/api/test_auth', '/api/crypto', '/api/set_password', '/api/test_auth', '/api/login', '/api/session'])
    })

    test('a set_password that got no answer and did not arrive is sent again', async () => {
        vi.mocked(alertInput).mockResolvedValue('new password')
        let setCalls = 0
        let passwordSet = false
        const preflight = vi.fn((url: string, init: RequestInit) => {
            if (url === '/api/test_auth') return Promise.resolve(json({ status: passwordSet ? 'incorrect' : 'unset' }))
            if (url === '/api/crypto') return Promise.resolve(new Response('digest'))
            if (url === '/api/set_password') {
                setCalls += 1
                if (setCalls === 1) return new Promise<Response>((_resolve, reject) => {
                    init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
                })
                passwordSet = true
                return Promise.resolve(json({ status: 'success' }))
            }
            if (url === '/api/login') return Promise.resolve(json({ status: 'success', token }))
            if (url === '/api/session') return Promise.resolve(json({ ok: true }))
            throw new Error(`Unexpected URL: ${url}`)
        })
        vi.stubGlobal('fetch', preflight)
        const storage = unauthenticated(vi.fn(async () => new Response(JSON.stringify({ success: true, etag: 'next' }), { status: 200 })))
        const state = track(storage.patchItem('database/database.bin', { patch: [], expectedHash: 'h' }))
        await vi.advanceTimersByTimeAsync(60_000 + 1000)
        expect(state.error).toBeUndefined()
        expect(state.settled).toBe(true)
        expect(setCalls).toBe(2)
    })
})
