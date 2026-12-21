// @vitest-environment node
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import * as fflate from 'fflate'
import { decode as decodeMsgpack } from 'msgpackr'

const rpackMapBytes = readFileSync(resolve(process.cwd(), 'src/ts/rpack/rpack_map.bin'))

beforeAll(() => {
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.includes('rpack_map.bin')) {
            return new Response(rpackMapBytes, { status: 200 })
        }
        throw new Error(`Unexpected fetch in presetZipExport.test.ts: ${url}`)
    })
})

afterAll(() => {
    vi.unstubAllGlobals()
})

const captured = vi.hoisted(() => ({
    downloads: [] as Array<{ name: string; data: Uint8Array }>,
    onEncrypt: null as null | (() => void),
    failEncryptOnce: false,
}))

async function aesGcm(mode: 'encrypt' | 'decrypt', data: Uint8Array, secret: string): Promise<Uint8Array> {
    const keyHash = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))
    const key = await globalThis.crypto.subtle.importKey('raw', keyHash, 'AES-GCM', false, ['encrypt', 'decrypt'])
    const buf = new Uint8Array(data).buffer
    const iv = new Uint8Array(12)
    const out = mode === 'encrypt'
        ? await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, buf)
        : await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, buf)
    return new Uint8Array(out)
}

vi.mock('dompurify', () => ({
    default: {
        addHook: () => {},
        sanitize: (s: string) => s,
    },
}))

vi.mock('../model/modellist', () => ({
    LLMFlags: {},
    LLMFormat: {},
    LLMTokenizer: {},
}))

vi.mock('../plugins/plugins.svelte', () => ({
    pluginV2: { providers: new Map(), providerOptions: new Map() },
    customProviderStore: [],
}))

vi.mock('../platform', () => ({
    isNodeServer: false,
    isTauri: false,
    isCapacitor: false,
    isInStandaloneMode: false,
    isMobile: false,
    isLite: false,
    isWeb: true,
}))

vi.mock('../util', () => ({
    encryptBuffer: async (data: Uint8Array, secret: string) => {
        if (captured.failEncryptOnce) {
            captured.failEncryptOnce = false
            throw new Error('simulated crypto failure')
        }
        captured.onEncrypt?.()
        return aesGcm('encrypt', data, secret)
    },
    decryptBuffer: (data: Uint8Array, secret: string) => aesGcm('decrypt', data, secret),
}))

vi.mock('../stores.svelte', () => {
    const state: { db: any } = { db: {} }
    const noopStore = { subscribe: () => () => {}, set: () => {}, update: () => {} }
    return {
        DBState: state,
        selectedCharID: noopStore,
        selIdState: { selId: -1 },
    }
})

vi.mock('../globalApi.svelte', () => ({
    forageStorage: { realStorage: null },
    downloadFile: vi.fn((name: string, data: Uint8Array) => {
        captured.downloads.push({ name, data: new Uint8Array(data) })
    }),
    saveAsset: () => Promise.resolve(''),
}))

vi.mock('../alert', () => ({
    notifySuccess: () => {},
    notifyWarning: vi.fn(),
    alertError: () => {},
}))

vi.mock('../../lang', () => ({
    language: { recoveredPresetName: 'Recovered Preset', recoveredPresetNotice: 'recovered' },
    changeLanguage: () => {},
}))

const { decodeRPack } = await import('../rpack/rpack_js')
const { decryptBuffer } = await import('../util')
const { exportPresetsAsZip, presetTemplate } = await import('./database.svelte')
const { DBState } = (await import('../stores.svelte')) as any

beforeEach(() => {
    captured.downloads = []
    captured.onEncrypt = null
    captured.failEncryptOnce = false
    const preset1 = {
        ...structuredClone(presetTemplate),
        id: 'p-1',
        name: 'Mythos v1',
        folderId: 'f-mythos',
        mainPrompt: 'Main 1',
        openAIKey: 'sk-secret-key',
        proxyKey: 'pk-secret',
        forceReplaceUrl: 'https://secret.example',
        forceReplaceUrl2: 'https://secret2.example',
        textgenWebUIStreamURL: 'wss://stream.secret',
        textgenWebUIBlockingURL: 'https://block.secret',
    }
    DBState.db = {
        ...structuredClone(preset1),
        botPresetsId: 0,
        promptPresetFolders: [{ id: 'f-mythos', name: 'Mythos' }],
        botPresets: [
            preset1,
            {
                ...structuredClone(presetTemplate),
                id: 'p-2',
                name: 'Mythos v1',
                folderId: 'f-mythos',
                mainPrompt: 'Main 2',
                openAIKey: 'sk-secret-key-2',
                proxyKey: 'pk-secret-2',
                forceReplaceUrl: 'https://secret-p2.example',
                forceReplaceUrl2: 'https://secret2-p2.example',
                textgenWebUIStreamURL: 'wss://stream-p2.secret',
                textgenWebUIBlockingURL: 'https://block-p2.secret',
            },
            {
                ...structuredClone(presetTemplate),
                id: 'p-3',
                name: 'Uncat Test',
                mainPrompt: 'Main 3',
            },
        ],
    }
})

describe('exportPresetsAsZip', () => {
    test('flushes unsaved active preset edits, strips all 6 secrets without mutating live DB, and produces decodable .risup files', async () => {
        // Simulate unsaved active-preset edit sitting on top-level DBState.db
        DBState.db.mainPrompt = 'Main 1 (unsaved top-level edit)'

        const res = await exportPresetsAsZip([0, 1, 2])
        expect(res.count).toBe(3)
        expect(res.filename).toMatch(/^risu-prompt-presets-\d{8}-\d{6}\.zip$/)
        expect(captured.downloads).toHaveLength(1)

        const unzipped = fflate.unzipSync(captured.downloads[0].data)
        expect(Object.keys(unzipped).sort()).toEqual([
            'Mythos/Mythos v1 (2)_preset.risup',
            'Mythos/Mythos v1_preset.risup',
            'Uncat Test_preset.risup',
        ])

        // Decode first .risup entry (active preset) through the real importPreset pipeline
        const rawRpack = unzipped['Mythos/Mythos v1_preset.risup']
        const decodedOuter = decodeMsgpack(fflate.decompressSync(await decodeRPack(rawRpack))) as any
        expect(decodedOuter.presetVersion).toBe(2)
        expect(decodedOuter.type).toBe('preset')

        const decryptedInner = decodeMsgpack(
            Buffer.from(await decryptBuffer(decodedOuter.preset, 'risupreset')),
        ) as any
        expect(decryptedInner.name).toBe('Mythos v1')
        expect(decryptedInner.mainPrompt).toBe('Main 1 (unsaved top-level edit)')
        expect(decryptedInner.openAIKey).toBe('')
        expect(decryptedInner.proxyKey).toBe('')
        expect(decryptedInner.forceReplaceUrl).toBe('')
        expect(decryptedInner.forceReplaceUrl2).toBe('')
        expect(decryptedInner.textgenWebUIStreamURL).toBe('')
        expect(decryptedInner.textgenWebUIBlockingURL).toBe('')

        // Decode second .risup entry (non-active preset with all 6 secrets including legacy forceReplaceUrl2)
        const rawSecond = unzipped['Mythos/Mythos v1 (2)_preset.risup']
        const outerSecond = decodeMsgpack(fflate.decompressSync(await decodeRPack(rawSecond))) as any
        const innerSecond = decodeMsgpack(
            Buffer.from(await decryptBuffer(outerSecond.preset, 'risupreset')),
        ) as any
        expect(innerSecond.openAIKey).toBe('')
        expect(innerSecond.proxyKey).toBe('')
        expect(innerSecond.forceReplaceUrl).toBe('')
        expect(innerSecond.forceReplaceUrl2).toBe('')
        expect(innerSecond.textgenWebUIStreamURL).toBe('')
        expect(innerSecond.textgenWebUIBlockingURL).toBe('')

        // Live DB presets must NOT have their secrets mutated
        expect(DBState.db.botPresets[0].openAIKey).toBe('sk-secret-key')
        expect(DBState.db.botPresets[1].openAIKey).toBe('sk-secret-key-2')
        expect(DBState.db.botPresets[1].proxyKey).toBe('pk-secret-2')
        expect(DBState.db.botPresets[1].forceReplaceUrl).toBe('https://secret-p2.example')
        expect(DBState.db.botPresets[1].forceReplaceUrl2).toBe('https://secret2-p2.example')
        expect(DBState.db.botPresets[1].textgenWebUIStreamURL).toBe('wss://stream-p2.secret')
        expect(DBState.db.botPresets[1].textgenWebUIBlockingURL).toBe('https://block-p2.secret')
    })

    test('handles out-of-range active botPresetsId (#100 recovery) cleanly during ZIP export', async () => {
        DBState.db.botPresetsId = 99
        DBState.db.mainPrompt = 'Recovered active prompt'

        const res = await exportPresetsAsZip([0, 2])
        expect(res.count).toBe(2)
        expect(DBState.db.botPresets).toHaveLength(4)
        expect(DBState.db.botPresets[3].name).toBe('Recovered Preset')
        expect(DBState.db.botPresetsId).toBe(3)
    })

    test('snapshots presets synchronously before async encoding so concurrent botPresets mutations never corrupt ZIP entries', async () => {
        let mutated = false
        captured.onEncrypt = () => {
            if (!mutated) {
                mutated = true
                // Mutate and shrink live botPresets mid-export
                DBState.db.botPresets = [DBState.db.botPresets[2]]
                DBState.db.botPresets[0].mainPrompt = 'MUTATED AFTER SNAPSHOT'
            }
        }

        const res = await exportPresetsAsZip([0, 1, 2])
        expect(res.count).toBe(3)
        const unzipped = fflate.unzipSync(captured.downloads[0].data)
        const secondRaw = unzipped['Mythos/Mythos v1 (2)_preset.risup']
        const secondOuter = decodeMsgpack(fflate.decompressSync(await decodeRPack(secondRaw))) as any
        const secondInner = decodeMsgpack(
            Buffer.from(await decryptBuffer(secondOuter.preset, 'risupreset')),
        ) as any
        expect(secondInner.mainPrompt).toBe('Main 2')

        const thirdRaw = unzipped['Uncat Test_preset.risup']
        const thirdOuter = decodeMsgpack(fflate.decompressSync(await decodeRPack(thirdRaw))) as any
        const thirdInner = decodeMsgpack(
            Buffer.from(await decryptBuffer(thirdOuter.preset, 'risupreset')),
        ) as any
        expect(thirdInner.mainPrompt).toBe('Main 3')
    })

    test('includes preset name and 1-based index when encoding fails', async () => {
        captured.failEncryptOnce = true
        await expect(exportPresetsAsZip([0, 1])).rejects.toThrow(/Failed to encode preset "Mythos v1" \(#1\): simulated crypto failure/)
        expect(captured.downloads).toHaveLength(0)
    })

    test('returns count 0 and skips download when no valid indices are provided', async () => {
        const res = await exportPresetsAsZip([])
        expect(res).toEqual({ count: 0, filename: '' })
        expect(captured.downloads).toHaveLength(0)
    })
})
