import { afterEach, describe, expect, test, vi } from 'vitest'
import { runInNewContext } from 'node:vm'
import { AWAIT_PARSED_DOCUMENT, GUEST_BRIDGE_SCRIPT, guestDocument, rootMethodNames, SandboxHost } from './factory'

// collectTransferables() checks `instanceof ImageBitmap`, which happy-dom lacks.
if (typeof ImageBitmap === 'undefined') vi.stubGlobal('ImageBitmap', class {})

// A host whose iframe is a stub: callbacks from the plugin come back as
// wrappers that post INVOKE_CALLBACK and wait for CALLBACK_RETURN, which a
// stub never sends — the state of a plugin that was unloaded mid-call.
function hostWithCallback() {
    const host = new SandboxHost({})
    const postMessage = vi.fn()
    ;(host as any).iframe = { contentWindow: { postMessage }, remove: vi.fn() }
    const [callback] = (host as any).deserializeArgs([{ __type: 'CALLBACK_REF', id: 'cb1' }])
    return { host, callback: callback as (...args: any[]) => Promise<unknown>, postMessage }
}

const unhandled: unknown[] = []
const onUnhandled = (reason: unknown) => { unhandled.push(reason) }

afterEach(() => {
    process.off('unhandledRejection', onUnhandled)
    unhandled.length = 0
})

describe('guestDocument', () => {
    // CPM's stream check (v1.30.84 bundle): unless it finds the bridge here,
    // CPM reads every provider stream to the end and returns one string.
    const cpmSeesBridge = (doc: Document) => {
        const match = (doc.querySelector('script')?.textContent || '').match(/function\s+collectTransferables\b[\s\S]{0,3000}?return\s+transferables/)
        return !!match && match[0].includes('ReadableStream')
    }

    test('the bridge stays the first script after a plugin appends scripts to <head>', () => {
        const doc = new DOMParser().parseFromString(guestDocument('default-src none', 'n0', 'pluginCode()', ['pluginMethod']), 'text/html')
        expect(cpmSeesBridge(doc)).toBe(true)

        // CPM runs each sub-plugin as a <script> appended to <head>, before its check.
        const subPlugin = doc.createElement('script')
        subPlugin.textContent = 'subPlugin()'
        doc.head.appendChild(subPlugin)

        expect(cpmSeesBridge(doc)).toBe(true)
        const bridge = doc.querySelector('script')!
        expect(bridge.parentNode).toBe(doc.head)
        expect(bridge.getAttribute('nonce')).toBe('n0')
        expect(bridge.textContent).toContain('pluginCode()')
        // The CSP <meta> must come first: its policy covers only what follows it.
        const csp = doc.querySelector('meta#csp-meta')!
        expect(csp.parentNode).toBe(doc.head)
        expect(csp.compareDocumentPosition(bridge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    test('plugin code starts after the whole bridge and the parser wait', () => {
        const script = new DOMParser().parseFromString(guestDocument('c', 'n', 'pluginCode()', ['pluginMethod']), 'text/html').querySelector('script')!.textContent!
        expect(() => new Function(script)).not.toThrow()
        const bridgeEnd = script.indexOf(GUEST_BRIDGE_SCRIPT) + GUEST_BRIDGE_SCRIPT.length
        expect(bridgeEnd).toBeGreaterThan(GUEST_BRIDGE_SCRIPT.length - 1)
        const wait = script.indexOf(AWAIT_PARSED_DOCUMENT)
        expect(wait).toBeGreaterThanOrEqual(bridgeEnd)
        expect(wait).toBeLessThan(script.indexOf('pluginCode()'))
    })

    test('the parser wait holds plugin code only while the document is still loading', async () => {
        const start = (readyState: string) => {
            const listeners: (() => void)[] = []
            const doc = {
                readyState,
                addEventListener: (name: string, listener: () => void) => { if (name === 'DOMContentLoaded') listeners.push(listener) },
            }
            const state = { ran: 0, listeners, done: undefined as unknown as Promise<void> }
            state.done = new Function('document', 'mark', `return (async () => { ${AWAIT_PARSED_DOCUMENT}\nmark() })()`)(doc, () => { state.ran++ })
            return state
        }
        const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

        for (const parsed of ['interactive', 'complete']) {
            const run = start(parsed)
            await run.done
            expect(run.ran).toBe(1)
            expect(run.listeners).toHaveLength(0)
        }

        const loading = start('loading')
        await settle()
        expect(loading.ran).toBe(0)
        expect(loading.listeners).toHaveLength(1)
        loading.listeners[0]()
        await loading.done
        expect(loading.ran).toBe(1)
    })
})

// Runs the fork's bridge (first <script> in <head>) for `methods`, with plugin
// code that sets window.result and calls window.finish(); returns the result.
async function runGuest(methods: Record<string, unknown>, pluginCode: string) {
    const iframe = document.createElement('iframe')
    const host = new SandboxHost(methods)
    const unload = host.run(iframe, pluginCode)
    try {
        const script = new DOMParser().parseFromString(iframe.srcdoc, 'text/html').querySelector('script')?.textContent
        expect(script).toContain(GUEST_BRIDGE_SCRIPT)
        const callbacks: ((event: unknown) => Promise<void>)[] = []
        const parent = {
            postMessage(request: { type: string, reqId: string, method: string }) {
                if (request?.type !== 'CALL_ROOT') return
                const data = { type: 'RESPONSE', reqId: request.reqId, result: (methods as any)[request.method]() }
                queueMicrotask(() => { for (const callback of callbacks) void callback({ source: parent, data, ports: [] }) })
            },
        }
        // The iframe's window is its global object: the bridge reads `risuai` bare.
        const guest: Record<string, any> = {
            parent,
            addEventListener: (type: string, callback: (event: unknown) => Promise<void>) => { if (type === 'message') callbacks.push(callback) },
            postMessage: () => {},
            result: undefined,
            finish: () => {},
            document: { querySelector: () => null },
            console: { log: () => {}, error: () => {}, warn: () => {} },
            MessagePort, MessageChannel, ImageBitmap, ReadableStream, AbortController, AbortSignal,
            queueMicrotask, setTimeout, clearTimeout,
        }
        guest.window = guest
        const finished = new Promise<void>(resolve => { guest.finish = resolve })
        runInNewContext(script!, guest)
        await finished
        return guest.result
    } finally {
        unload()
    }
}

// upstream 25d96dcd, run against the fork's bridge (first <script> in <head>).
test('a guest can detect optional root methods without breaking available methods', async () => {
    const methods = {
        _getPropertiesForInitialization: () => ({ list: ['version'], version: '3' }),
        _getAliases: () => ({}),
        available: () => 'called',
        notAMethod: 'value',
    }
    expect(await runGuest(methods, `
        window.result = {
            available: typeof window.risuai.available,
            optional: typeof window.risuai.optional,
            inherited: typeof window.risuai.toString,
            notAMethod: typeof window.risuai.notAMethod,
            thenable: typeof window.risuai.then,
            value: await window.risuai.available(),
            version: window.risuai.version,
        };
        window.finish();
    `)).toEqual({
        available: 'function', optional: 'undefined', inherited: 'undefined', notAMethod: 'undefined',
        thenable: 'undefined', value: 'called', version: '3',
    })
})

test('an alias name, which is not a root method, still resolves through the guest proxy', async () => {
    const methods = {
        _getPropertiesForInitialization: () => ({ list: [] }),
        _getAliases: () => ({ pluginStorage: { getItem: '_getPluginStorageItem', missing: '_notARootMethod' } }),
        _getPluginStorageItem: () => 'stored',
    }
    expect(await runGuest(methods, `
        try {
            window.result = {
                alias: typeof window.risuai.pluginStorage,
                getItem: typeof window.risuai.pluginStorage.getItem,
                value: await window.risuai.pluginStorage.getItem('key'),
                missing: typeof window.risuai.pluginStorage.missing,
            };
        } catch (error) {
            window.result = { error: String(error) };
        }
        window.finish();
    `)).toEqual({ alias: 'object', getItem: 'function', value: 'stored', missing: 'undefined' })
})

test('the guest document lists exactly the API object\'s functions', () => {
    expect(rootMethodNames({ a: () => 1, b: 2, c: async () => 3, d: null })).toEqual(['a', 'c'])
    const doc = new DOMParser().parseFromString(guestDocument('c', 'n', 'pluginCode()', ['a', '</script><script>x']), 'text/html')
    const scripts = doc.querySelectorAll('script')
    expect(scripts).toHaveLength(1)
    const script = scripts[0].textContent!
    expect(script.indexOf('const availableRootMethods = new Set(')).toBeLessThan(script.indexOf(GUEST_BRIDGE_SCRIPT))
    expect(new Function(`${script.slice(script.indexOf('const availableRootMethods'), script.indexOf(GUEST_BRIDGE_SCRIPT))}; return [...availableRootMethods]`)())
        .toEqual(['a', '</script><script>x'])
})

describe('SandboxHost.terminate', () => {
    test('rejects a callback still waiting on the iframe', async () => {
        const { host, callback, postMessage } = hostWithCallback()
        const call = callback('x')
        expect(postMessage).toHaveBeenCalledTimes(1)

        host.terminate()

        await expect(call).rejects.toThrow(/sandbox terminated/i)
    })

    test('fails a callback called after termination without posting it', async () => {
        const { host, callback, postMessage } = hostWithCallback()
        host.terminate()

        await expect(callback('x')).rejects.toThrow(/sandbox terminated/i)
        // terminate() itself tells the guest it ended (SANDBOX_TERMINATED);
        // the callback must post nothing.
        expect(postMessage.mock.calls.filter(([message]) => message?.type !== 'SANDBOX_TERMINATED')).toEqual([])
    })

    test('a call nobody awaits does not become an unhandled rejection', async () => {
        process.on('unhandledRejection', onUnhandled)
        const { host, callback } = hostWithCallback()

        callback('pending at terminate')
        host.terminate()
        callback('after terminate')
        await new Promise((r) => setTimeout(r, 10))

        expect(unhandled).toEqual([])
    })
})
