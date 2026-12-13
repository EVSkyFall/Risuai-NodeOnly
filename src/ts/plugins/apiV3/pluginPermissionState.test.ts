import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
    createPluginPermissionManager,
    pluginPermissionDescList,
    type DbWriteSeedRecord,
    type PersistedPluginPermissionState,
} from './pluginPermissionState'

const permissionKeyOf = (pluginName: string, permissionDesc: string) =>
    JSON.stringify([pluginName, permissionDesc])

type HarnessOptions = {
    /** Plugins installed (DBState.db.plugins); turns the dbWrite seed on. */
    installed?: string[]
    seedRecord?: DbWriteSeedRecord | null
}

function makeHarness(initialState: PersistedPluginPermissionState | null = null, options: HarnessOptions = {}) {
    let storedState = initialState ? structuredClone(initialState) : null
    let seedRecord = options.seedRecord ? structuredClone(options.seedRecord) : null
    let seedReadFailures = 0
    let seedWriteFailures = 0
    let seedReadGate: Promise<void> | null = null
    let seedWriteGate: Promise<void> | null = null
    let removeCount = 0
    const writes: PersistedPluginPermissionState[] = []
    const seedWrites: DbWriteSeedRecord[] = []
    const scripts = new Map<string, string>()
    const installed = [...(options.installed ?? [])]
    // One manager per page load; restart() is a reload of the same storage.
    const create = () => createPluginPermissionManager({
        readState: async () => storedState ? structuredClone(storedState) : null,
        writeState: async (state) => {
            storedState = structuredClone(state)
            writes.push(structuredClone(state))
        },
        removeState: async () => {
            storedState = null
            removeCount++
        },
        getPluginScript: (pluginName) => scripts.get(pluginName),
        hashPluginScript: async (script) => `hash:${script ?? ''}`,
        ...(options.installed ? {
            dbWriteSeed: {
                read: async () => {
                    if (seedReadGate) await seedReadGate
                    if (seedReadFailures > 0) {
                        seedReadFailures--
                        throw new Error('seed read failed')
                    }
                    return seedRecord ? structuredClone(seedRecord) : null
                },
                write: async (record: DbWriteSeedRecord) => {
                    if (seedWriteGate) await seedWriteGate
                    if (seedWriteFailures > 0) {
                        seedWriteFailures--
                        throw new Error('seed write failed')
                    }
                    seedRecord = structuredClone(record)
                    seedWrites.push(structuredClone(record))
                },
                installedPlugins: () => [...installed],
            },
        } : {}),
        now: () => 1_234,
    })
    const harness = {
        manager: create(),
        scripts,
        writes,
        seedWrites,
        installed,
        getStoredState: () => storedState,
        setStoredState: (state: PersistedPluginPermissionState | null) => { storedState = state ? structuredClone(state) : null },
        getSeedRecord: () => seedRecord,
        failSeedReads: (count: number) => { seedReadFailures = count },
        failSeedWrites: (count: number) => { seedWriteFailures = count },
        /** Seed reads wait (a link that never answers) until the returned release is called. */
        holdSeedReads: () => {
            const gate = deferred<void>()
            seedReadGate = gate.promise
            return () => {
                seedReadGate = null
                gate.resolve()
            }
        },
        /** Seed writes wait (a link that never answers) until the returned release is called. */
        holdSeedWrites: () => {
            const gate = deferred<void>()
            seedWriteGate = gate.promise
            return () => {
                seedWriteGate = null
                gate.resolve()
            }
        },
        getRemoveCount: () => removeCount,
        restart: () => {
            harness.manager = create()
            return harness.manager
        },
    }
    return harness
}

function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

async function waitFor(predicate: () => boolean) {
    for (let attempt = 0; attempt < 20; attempt++) {
        if (predicate()) return
        await new Promise(resolve => setTimeout(resolve, 0))
    }
    throw new Error('condition was not reached')
}

function track<T>(promise: Promise<T>) {
    const state = { settled: false, value: undefined as T | undefined, error: undefined as unknown }
    promise.then((value) => {
        state.settled = true
        state.value = value
    }, (error) => {
        state.settled = true
        state.error = error
    })
    return state
}

/** The promise's value, failing the test unless it settles within a few ticks. */
async function settlesSoon<T>(promise: Promise<T>): Promise<T> {
    const state = track(promise)
    await waitFor(() => state.settled)
    if (state.error) throw state.error
    return state.value as T
}

describe('plugin permission preset state', () => {
    it('supports granted, explicit denied, unset, and resumes periodic prompts', async () => {
        const harness = makeHarness()
        harness.scripts.set('Plug', 'script-a')

        expect(await harness.manager.listStates('Plug')).toEqual(
            Object.fromEntries(pluginPermissionDescList.map(desc => [desc, 'unset'])),
        )

        await harness.manager.setPreset('Plug', 'provider', 'granted')
        expect((await harness.manager.listStates('Plug')).provider).toBe('granted')

        const grantedPrompt = vi.fn(async () => false)
        await expect(harness.manager.getPermission(
            'Plug',
            'provider',
            'periodically',
            grantedPrompt,
        )).resolves.toBe(true)
        expect(grantedPrompt).not.toHaveBeenCalled()

        const grantedState = harness.getStoredState()!
        expect(grantedState.given).toContain(permissionKeyOf('Plug', 'provider'))
        expect(grantedState.cache).toContainEqual(['hash:script-a_provider', true])
        expect(grantedState.cache).toContainEqual([
            permissionKeyOf('Plug', 'provider') + '_lastGrantTime',
            1_234,
        ])

        await harness.manager.setPreset('Plug', 'provider', 'denied')
        expect((await harness.manager.listStates('Plug')).provider).toBe('denied')

        const deniedPrompt = vi.fn(async () => true)
        await expect(harness.manager.getPermission(
            'Plug',
            'provider',
            'periodically',
            deniedPrompt,
        )).resolves.toBe(false)
        expect(deniedPrompt).not.toHaveBeenCalled()

        await harness.manager.setPreset('Plug', 'provider', 'unset')
        expect((await harness.manager.listStates('Plug')).provider).toBe('unset')

        const answers = [false, true]
        const resumedPrompt = vi.fn(async () => answers.shift()!)
        await expect(harness.manager.getPermission(
            'Plug',
            'provider',
            'periodically',
            resumedPrompt,
        )).resolves.toBe(false)
        await expect(harness.manager.getPermission(
            'Plug',
            'provider',
            'periodically',
            resumedPrompt,
        )).resolves.toBe(true)
        expect(resumedPrompt).toHaveBeenCalledTimes(2)
    })

    it('loads the legacy schema without making periodic runtime denials sticky', async () => {
        const providerKey = permissionKeyOf('Legacy', 'provider')
        const replacerKey = permissionKeyOf('Legacy', 'replacer')
        const sendChatKey = permissionKeyOf('Legacy', 'sendChat')
        const harness = makeHarness({
            given: [],
            denied: [providerKey, replacerKey, sendChatKey],
            cache: [],
        })

        const states = await harness.manager.listStates('Legacy')
        expect(states.provider).toBe('unset')
        expect(states.replacer).toBe('unset')
        expect(states.sendChat).toBe('denied')

        const periodicPrompt = vi.fn(async () => false)
        await expect(harness.manager.getPermission(
            'Legacy',
            'replacer',
            'periodically',
            periodicPrompt,
        )).resolves.toBe(false)
        expect(periodicPrompt).toHaveBeenCalledOnce()

        const nonPeriodicPrompt = vi.fn(async () => true)
        await expect(harness.manager.getPermission(
            'Legacy',
            'replacer',
            false,
            nonPeriodicPrompt,
        )).resolves.toBe(false)
        expect(nonPeriodicPrompt).not.toHaveBeenCalled()
    })

    it('promotes a hash-only grant and removes every observed hash on unset', async () => {
        const dbKey = permissionKeyOf('Plug', 'db')
        const harness = makeHarness({
            given: [],
            denied: [],
            cache: [['hash:script-a_db', true]],
        })
        harness.scripts.set('Plug', 'script-a')

        expect((await harness.manager.listStates('Plug')).db).toBe('granted')
        expect(harness.getStoredState()!.given).toContain(dbKey)
        expect(harness.getStoredState()!.cacheKeysByPermission).toContainEqual([
            dbKey,
            ['hash:script-a_db'],
        ])

        harness.scripts.set('Plug', 'script-b')
        expect((await harness.manager.listStates('Plug')).db).toBe('granted')
        await harness.manager.setPreset('Plug', 'db', 'unset')

        harness.scripts.set('Plug', 'script-a')
        expect((await harness.manager.listStates('Plug')).db).toBe('unset')
        expect(harness.getStoredState()!.cache).not.toContainEqual(['hash:script-a_db', true])

        const prompt = vi.fn(async () => false)
        await expect(harness.manager.getPermission('Plug', 'db', false, prompt)).resolves.toBe(false)
        expect(prompt).toHaveBeenCalledOnce()
    })

    it('clears explicit denials in scoped and global resets without prefix collisions', async () => {
        const harness = makeHarness()
        harness.scripts.set('foo', 'foo-script')
        harness.scripts.set('foo_bar', 'bar-script')
        await harness.manager.setPreset('foo', 'provider', 'denied')
        await harness.manager.setPreset('foo_bar', 'provider', 'denied')

        await harness.manager.resetPlugin('foo')
        expect((await harness.manager.listStates('foo')).provider).toBe('unset')
        expect((await harness.manager.listStates('foo_bar')).provider).toBe('denied')

        await harness.manager.resetAll()
        expect(harness.getRemoveCount()).toBe(1)
        expect((await harness.manager.listStates('foo_bar')).provider).toBe('unset')
    })

    it('ignores a dialog answer when a newer unset mutation wins', async () => {
        const harness = makeHarness()
        harness.scripts.set('Plug', 'script-a')
        const answer = deferred<boolean>()
        let dialogOpened = false

        const pending = harness.manager.getPermission('Plug', 'sendChat', false, async () => {
            dialogOpened = true
            return answer.promise
        })
        await waitFor(() => dialogOpened)

        await harness.manager.setPreset('Plug', 'sendChat', 'unset')
        answer.resolve(true)

        await expect(pending).resolves.toBe(false)
        expect((await harness.manager.listStates('Plug')).sendChat).toBe('unset')
        expect(harness.getStoredState()!.given).not.toContain(permissionKeyOf('Plug', 'sendChat'))
        expect(harness.getStoredState()!.cache).not.toContainEqual(['hash:script-a_sendChat', true])
    })

    it('serializes concurrent preset writes in invocation order', async () => {
        const harness = makeHarness()
        harness.scripts.set('Plug', 'script-a')

        const granted = harness.manager.setPreset('Plug', 'db', 'granted')
        const denied = harness.manager.setPreset('Plug', 'db', 'denied')
        await Promise.all([granted, denied])

        expect((await harness.manager.listStates('Plug')).db).toBe('denied')
        expect(harness.getStoredState()!.explicitDenied).toContain(permissionKeyOf('Plug', 'db'))
        expect(harness.getStoredState()!.cache).not.toContainEqual(['hash:script-a_db', true])
    })
})

describe('plugin permission dialog queue', () => {
    it('serializes dialogs for different permissions', async () => {
        const harness = makeHarness()
        harness.scripts.set('A', 'a')
        harness.scripts.set('B', 'b')
        let active = 0
        let maximumActive = 0
        const prompt = async () => {
            active++
            maximumActive = Math.max(maximumActive, active)
            await new Promise(resolve => setTimeout(resolve, 5))
            active--
            return true
        }

        await Promise.all([
            harness.manager.getPermission('A', 'fetchLogs', false, prompt),
            harness.manager.getPermission('B', 'fetchLogs', false, prompt),
        ])
        expect(maximumActive).toBe(1)
    })

    it('rechecks a duplicate under the lock and prompts only once', async () => {
        const harness = makeHarness()
        harness.scripts.set('Plug', 'script-a')
        const prompt = vi.fn(async () => true)

        await expect(Promise.all([
            harness.manager.getPermission('Plug', 'fetchLogs', false, prompt),
            harness.manager.getPermission('Plug', 'fetchLogs', false, prompt),
        ])).resolves.toEqual([true, true])
        expect(prompt).toHaveBeenCalledOnce()
    })

    it('recovers the dialog chain after a prompt throws', async () => {
        const harness = makeHarness()
        harness.scripts.set('A', 'a')
        harness.scripts.set('B', 'b')
        const first = harness.manager.getPermission('A', 'mainDom', false, async () => {
            throw new Error('boom')
        })
        const second = harness.manager.getPermission('B', 'mainDom', false, async () => true)

        await expect(first).rejects.toThrow('boom')
        await expect(second).resolves.toBe(true)
    })

    it('lets granted and explicit-denied fast paths bypass a pending dialog', async () => {
        const harness = makeHarness()
        harness.scripts.set('Pending', 'pending')
        harness.scripts.set('Granted', 'granted')
        harness.scripts.set('Denied', 'denied')
        await harness.manager.setPreset('Granted', 'db', 'granted')
        await harness.manager.setPreset('Denied', 'db', 'denied')

        const answer = deferred<boolean>()
        let dialogOpened = false
        const pending = harness.manager.getPermission('Pending', 'db', false, async () => {
            dialogOpened = true
            return answer.promise
        })
        await waitFor(() => dialogOpened)

        const unexpectedPrompt = vi.fn(async () => true)
        await expect(harness.manager.getPermission(
            'Granted',
            'db',
            'periodically',
            unexpectedPrompt,
        )).resolves.toBe(true)
        await expect(harness.manager.getPermission(
            'Denied',
            'db',
            'periodically',
            unexpectedPrompt,
        )).resolves.toBe(false)
        expect(unexpectedPrompt).not.toHaveBeenCalled()

        answer.resolve(false)
        await expect(pending).resolves.toBe(false)
    })
})

describe('v3 permission wiring', () => {
    it('exports the preset contract and enforces provider denial before invocation', () => {
        const source = readFileSync(join(import.meta.dirname, 'v3.svelte.ts'), 'utf8')
        expect(source).toContain('export async function listPluginPermissionStates(')
        expect(source).toContain('export async function setPluginPermissionPreset(')
        expect(source).toContain('export { pluginPermissionDescList }')

        const providerStart = source.indexOf('const provider = async')
        const providerEnd = source.indexOf('pluginV2.providerOptions.set(name', providerStart)
        const providerBlock = source.slice(providerStart, providerEnd)
        expect(providerBlock).toContain("const conf = await getPermission('provider', 'periodically')")
        expect(providerBlock).toContain('if(!conf)')
        expect(providerBlock).toContain('return { success: false, content: language.permissionDenied }')
        expect(providerBlock.indexOf('if(!conf)')).toBeLessThan(providerBlock.indexOf('return await func'))
    })

    it('gates the six database writes with dbWrite and asks by name with the permission policy', () => {
        const source = readFileSync(join(import.meta.dirname, 'v3.svelte.ts'), 'utf8')
        expect(source).toContain('setChar: withDbWrite(selectedCharacterTarget, setCharacterForPlugin)')
        expect(source).toContain('setCharacter: withDbWrite(selectedCharacterTarget, setCharacterForPlugin)')
        expect(source).toContain('setDatabaseLite: withDbWrite(databaseWriteTarget, (newDb: any) => {')
        expect(source).toContain('setDatabase: withDbWrite(databaseWriteTarget, oldApis.setDatabase)')
        expect(source).toMatch(/setCharacterToIndex: withDbWrite\(\(index:number\): DbWriteTarget => \(\{ kind: 'characterAtIndex', characterIndex: index \}\),/)
        expect(source).toMatch(/setChatToIndex: withDbWrite\(\(characterIndex:number, chatIndex:number\): DbWriteTarget => \(\{ kind: 'chat', characterIndex, chatIndex \}\),/)
        expect(source.match(/withDbWrite\(/g)).toHaveLength(6)

        const guard = source.slice(source.indexOf('const withDbWrite ='), source.indexOf('const selectedCharacterTarget'))
        expect(guard).toContain("answersWithoutDialog: pluginPermissionManager.answersWithoutDialog(plugin.name, 'dbWrite', 'periodically')")
        expect(guard).toContain("pluginPermissionManager.getPermissionDecision(plugin.name, 'dbWrite', 'periodically'")
        expect(source).toContain(": permissionDesc === 'dbWrite' ? language.dbWriteConsent.replace(\"{}\", pluginName)")

        const request = source.slice(source.indexOf('requestPluginPermission: (permission:string) =>'), source.indexOf('_getOldKeys:'))
        expect(request).toContain('pluginPermissionManager.requestByName(plugin.name, permission,')
        expect(request).not.toContain('as any')

        const load = source.slice(source.indexOf('export async function loadV3Plugins('), source.indexOf('const loadGeneration = ++v3LoadGeneration'))
        expect(load).toContain('pluginPermissionManager.prepare()')
        expect(source).toContain("const dbWriteSeedKey = 'cache/plugin-permissions/dbwrite-seed.json'")
        expect(source).not.toMatch(/pluginPermissionCache|createPluginPermissionGate|getPluginScriptHash/)
    })

    it('words the Korean database permissions and the refused-write notice in plain language', async () => {
        const { languageKorean } = await import('../../../lang/ko')
        expect(languageKorean.pluginPermissionLabels.db).toEqual({
            name: '전체 데이터베이스 읽기',
            desc: "채팅, 캐릭터, 설정을 포함한 데이터베이스 전체를 읽을 수 있습니다. 수정하려면 '데이터베이스 수정' 권한이 따로 필요합니다.",
        })
        expect(languageKorean.pluginPermissionLabels.dbWrite).toEqual({
            name: '데이터베이스 수정',
            desc: '캐릭터, 채팅, 모듈, 설정을 수정하고 저장할 수 있습니다. 예를 들어 캐릭터를 편집하거나 채팅 내용을 다시 쓸 수 있습니다.',
        })
        // v3.svelte.ts fills the plugin's name in with .replace("{}", name).
        expect(languageKorean.dbWriteAllowedNextWrite.replace('{}', 'Plug')).toBe(
            '"Plug" 플러그인의 데이터 수정을 허용했지만, 이번 수정 한 건은 적용하지 않았습니다. 허용 여부를 묻는 동안 플러그인이 덮어쓰려던 채팅이 바뀌어, 데이터를 다시 읽고 재시도하라고 플러그인에 알렸습니다.',
        )
    })
})

// Upstream's three dbWrite tests (pluginPermissionCache.test.ts, removed with
// that file), on the fork's name-keyed manager. Difference: a runtime "No" to
// dbWrite is not remembered here, so the next call asks again.
describe('dbWrite decisions', () => {
    it('reports whether a decision had to wait for a dialog', async () => {
        const harness = makeHarness()
        const asks: string[] = []
        let answer = true
        const prompt = (name: string) => async () => { asks.push(name); return answer }

        expect(await harness.manager.getPermissionDecision('Plug', 'dbWrite', 'periodically', prompt('Plug'))).toEqual({ granted: true, waited: true })
        expect(await harness.manager.getPermissionDecision('Plug', 'dbWrite', 'periodically', prompt('Plug'))).toEqual({ granted: true, waited: false })
        expect(await harness.restart().getPermissionDecision('Plug', 'dbWrite', 'periodically', prompt('Plug'))).toEqual({ granted: true, waited: false })
        expect(asks).toEqual(['Plug'])

        answer = false
        expect(await harness.manager.getPermissionDecision('Other', 'dbWrite', 'periodically', prompt('Other'))).toEqual({ granted: false, waited: true })
        expect(await harness.manager.getPermissionDecision('Other', 'dbWrite', 'periodically', prompt('Other'))).toEqual({ granted: false, waited: true })
        expect(asks).toEqual(['Plug', 'Other', 'Other'])
        expect((await harness.manager.listStates('Other')).dbWrite).toBe('unset')
    })

    it('a write queued behind the same dialog also counts as waited', async () => {
        const harness = makeHarness()
        const prompt = vi.fn(async () => true)
        const results = await Promise.all([
            harness.manager.getPermissionDecision('Plug', 'dbWrite', 'periodically', prompt),
            harness.manager.getPermissionDecision('Plug', 'dbWrite', 'periodically', prompt),
        ])
        expect(results).toEqual([{ granted: true, waited: true }, { granted: true, waited: true }])
        expect(prompt).toHaveBeenCalledOnce()
    })

    it('keeps grants saved before dbWrite existed and asks for dbWrite separately', async () => {
        const harness = makeHarness({ given: [permissionKeyOf('Plug', 'db')], denied: [], cache: [] })
        const prompt = vi.fn(async () => true)
        expect(await harness.manager.getPermission('Plug', 'db', 'periodically', prompt)).toBe(true)
        expect(prompt).not.toHaveBeenCalled()

        expect(await harness.manager.getPermissionDecision('Plug', 'dbWrite', 'periodically', prompt)).toEqual({ granted: true, waited: true })
        expect(prompt).toHaveBeenCalledOnce()
        expect(harness.getStoredState()!.given).toEqual(expect.arrayContaining([
            permissionKeyOf('Plug', 'db'),
            permissionKeyOf('Plug', 'dbWrite'),
        ]))
    })

    it('knows synchronously when no dialog can come', async () => {
        const harness = makeHarness()
        expect(harness.manager.answersWithoutDialog('Plug', 'dbWrite', 'periodically')).toBe(false)
        await harness.manager.prepare()
        expect(harness.manager.answersWithoutDialog('Plug', 'dbWrite', 'periodically')).toBe(false)

        await harness.manager.getPermission('Plug', 'dbWrite', 'periodically', async () => false)
        // A runtime "No" to a non-sticky permission is asked again.
        expect(harness.manager.answersWithoutDialog('Plug', 'dbWrite', 'periodically')).toBe(false)

        await harness.manager.setPreset('Plug', 'dbWrite', 'granted')
        expect(harness.manager.answersWithoutDialog('Plug', 'dbWrite', 'periodically')).toBe(true)
        await harness.manager.setPreset('Plug', 'dbWrite', 'denied')
        expect(harness.manager.answersWithoutDialog('Plug', 'dbWrite', 'periodically')).toBe(true)
        await harness.manager.setPreset('Plug', 'dbWrite', 'unset')
        expect(harness.manager.answersWithoutDialog('Plug', 'dbWrite', 'periodically')).toBe(false)
    })

    it('shows the panel a runtime "No" to inlay or dbWrite as Ask, since both are asked again', async () => {
        const harness = makeHarness()
        await harness.manager.getPermission('Plug', 'inlay', 'periodically', async () => false)
        await harness.manager.getPermission('Plug', 'dbWrite', 'periodically', async () => false)
        const states = await harness.manager.listStates('Plug')
        expect(states.inlay).toBe('unset')
        expect(states.dbWrite).toBe('unset')
    })
})

describe('dbWrite seed for plugins installed at the update', () => {
    const dbWritePrompt = () => vi.fn(async () => false)

    it('starts installed plugins at Allow and plugins installed later at Ask', async () => {
        const harness = makeHarness(null, { installed: ['A', 'B'] })
        await harness.manager.prepare()
        expect(harness.getSeedRecord()).toEqual({ seededAt: 1_234, plugins: ['A', 'B'] })

        const prompt = dbWritePrompt()
        expect(await harness.manager.getPermissionDecision('A', 'dbWrite', 'periodically', prompt)).toEqual({ granted: true, waited: false })
        expect(await harness.manager.getPermissionDecision('B', 'dbWrite', 'periodically', prompt)).toEqual({ granted: true, waited: false })
        expect(prompt).not.toHaveBeenCalled()
        expect((await harness.manager.listStates('A')).dbWrite).toBe('granted')
        expect(harness.manager.answersWithoutDialog('A', 'dbWrite', 'periodically')).toBe(true)

        // Installed after the first load, in the same session or a later one.
        harness.installed.push('C')
        expect(await harness.manager.getPermission('C', 'dbWrite', 'periodically', prompt)).toBe(false)
        expect(prompt).toHaveBeenCalledOnce()
        const later = dbWritePrompt()
        expect(await harness.restart().getPermission('C', 'dbWrite', 'periodically', later)).toBe(false)
        expect(later).toHaveBeenCalledOnce()
        expect(harness.seedWrites).toHaveLength(1)
        expect(harness.getSeedRecord()!.plugins).toEqual(['A', 'B'])
    })

    it('writes an empty record when nothing is installed, so a later plugin is asked', async () => {
        const harness = makeHarness(null, { installed: [] })
        await harness.manager.prepare()
        expect(harness.getSeedRecord()).toEqual({ seededAt: 1_234, plugins: [] })
        harness.installed.push('New')
        const prompt = dbWritePrompt()
        await harness.restart().getPermission('New', 'dbWrite', 'periodically', prompt)
        expect(prompt).toHaveBeenCalledOnce()
    })

    it('seeds only plugins with no dbWrite decision yet; an old unasked denial is not a decision', async () => {
        const harness = makeHarness({
            given: [],
            // Older code recorded this for the unknown name without asking.
            denied: [permissionKeyOf('Junk', 'dbWrite')],
            explicitDenied: [permissionKeyOf('Blocked', 'dbWrite')],
            cache: [],
        }, { installed: ['Junk', 'Blocked', 'Plain'] })
        await harness.manager.prepare()
        expect(harness.getSeedRecord()!.plugins).toEqual(['Junk', 'Plain'])

        const prompt = dbWritePrompt()
        expect(await harness.manager.getPermission('Junk', 'dbWrite', 'periodically', prompt)).toBe(true)
        expect(await harness.manager.getPermission('Blocked', 'dbWrite', 'periodically', prompt)).toBe(false)
        expect(prompt).not.toHaveBeenCalled()
        expect((await harness.manager.listStates('Blocked')).dbWrite).toBe('denied')
    })

    it('keeps the seed after a reset-all: no second seeding, seeded plugins back at Allow', async () => {
        const harness = makeHarness(null, { installed: ['A'] })
        await harness.manager.prepare()
        harness.installed.push('Later')

        await harness.manager.resetAll()
        expect(harness.getStoredState()).toBeNull()
        expect(harness.getSeedRecord()!.plugins).toEqual(['A'])

        const prompt = dbWritePrompt()
        expect(await harness.manager.getPermission('A', 'dbWrite', 'periodically', prompt)).toBe(true)
        const manager = harness.restart()
        expect(await manager.getPermission('A', 'dbWrite', 'periodically', prompt)).toBe(true)
        expect(await manager.getPermission('Later', 'dbWrite', 'periodically', prompt)).toBe(false)
        expect(prompt).toHaveBeenCalledOnce()
        expect(harness.seedWrites).toHaveLength(1)
    })

    it('keeps the seed when a tab on older code rewrites the state file without it', async () => {
        const harness = makeHarness(null, { installed: ['A', 'B'] })
        await harness.manager.prepare()
        await harness.manager.getPermission('A', 'db', 'periodically', async () => true)
        expect(harness.getStoredState()!.given).toContain(permissionKeyOf('A', 'dbWrite'))
        harness.installed.push('Later')

        // A pre-update tab persists from the state it loaded before the seed,
        // including the unasked denial older code recorded for 'dbWrite'.
        harness.setStoredState({ given: [permissionKeyOf('A', 'db')], denied: [permissionKeyOf('B', 'dbWrite')], cache: [] })

        const manager = harness.restart()
        const prompt = dbWritePrompt()
        expect(await manager.getPermission('A', 'dbWrite', 'periodically', prompt)).toBe(true)
        expect(await manager.getPermission('B', 'dbWrite', 'periodically', prompt)).toBe(true)
        expect(await manager.getPermission('Later', 'dbWrite', 'periodically', prompt)).toBe(false)
        expect(prompt).toHaveBeenCalledOnce()
        expect(harness.seedWrites).toHaveLength(1)
    })

    it('makes Ask or Block chosen in the panel stick, while a per-plugin reset returns to Allow', async () => {
        const harness = makeHarness(null, { installed: ['A', 'B', 'C'] })
        await harness.manager.prepare()

        await harness.manager.resetPlugin('A')
        expect((await harness.manager.listStates('A')).dbWrite).toBe('granted')

        await harness.manager.setPreset('B', 'dbWrite', 'unset')
        await harness.manager.setPreset('C', 'dbWrite', 'denied')
        expect(harness.getSeedRecord()!.plugins).toEqual(['A'])

        // Even if the state file loses the choice, the seed no longer covers them.
        harness.setStoredState({ given: [], denied: [], cache: [] })
        const manager = harness.restart()
        const prompt = dbWritePrompt()
        expect(await manager.getPermission('B', 'dbWrite', 'periodically', prompt)).toBe(false)
        expect(prompt).toHaveBeenCalledOnce()
        expect((await manager.listStates('A')).dbWrite).toBe('granted')
    })

    it.each(['read', 'write'] as const)('a failed seed %s fails only dbWrite, never seeds wrongly, and is retried', async (failing) => {
        const harness = makeHarness({ given: [permissionKeyOf('A', 'provider')], denied: [], cache: [] }, { installed: ['A'] })
        if (failing === 'read') harness.failSeedReads(2)
        else harness.failSeedWrites(2)
        const prompt = dbWritePrompt()

        await expect(harness.manager.prepare()).rejects.toThrow(`seed ${failing} failed`)
        // The other permissions answer from the state file as before.
        expect(await harness.manager.getPermission('A', 'provider', 'periodically', prompt)).toBe(true)
        expect(harness.manager.answersWithoutDialog('A', 'provider', 'periodically')).toBe(true)
        expect(harness.manager.answersWithoutDialog('A', 'dbWrite', 'periodically')).toBe(false)
        await expect(harness.manager.getPermission('A', 'dbWrite', 'periodically', prompt)).rejects.toThrow(`seed ${failing} failed`)
        expect(harness.getSeedRecord()).toBeNull()
        expect((await harness.manager.listStates('A')).provider).toBe('granted')

        expect(await harness.manager.getPermission('A', 'dbWrite', 'periodically', prompt)).toBe(true)
        expect(prompt).not.toHaveBeenCalled()
        expect(harness.getSeedRecord()!.plugins).toEqual(['A'])
        expect(harness.manager.answersWithoutDialog('A', 'dbWrite', 'periodically')).toBe(true)
    })

    it('a failed seed write while choosing Ask changes nothing, so the retry withdraws the seed for good', async () => {
        const harness = makeHarness(null, { installed: ['A'] })
        await harness.manager.prepare()

        harness.failSeedWrites(1)
        await expect(harness.manager.setPreset('A', 'dbWrite', 'unset')).rejects.toThrow('seed write failed')
        expect(harness.getSeedRecord()!.plugins).toEqual(['A'])
        expect((await harness.manager.listStates('A')).dbWrite).toBe('granted')

        await harness.manager.setPreset('A', 'dbWrite', 'unset')
        expect(harness.getSeedRecord()!.plugins).toEqual([])

        const manager = harness.restart()
        const prompt = dbWritePrompt()
        expect(await manager.getPermission('A', 'dbWrite', 'periodically', prompt)).toBe(false)
        expect(prompt).toHaveBeenCalledOnce()
        expect((await manager.listStates('A')).dbWrite).toBe('unset')
    })

    it('concurrent dbWrite choices withdraw every seeded plugin they cover and keep the last choice', async () => {
        const harness = makeHarness(null, { installed: ['A', 'B'] })
        await harness.manager.prepare()
        await Promise.all([
            harness.manager.setPreset('A', 'dbWrite', 'unset'),
            harness.manager.setPreset('B', 'dbWrite', 'denied'),
            harness.manager.setPreset('A', 'dbWrite', 'granted'),
        ])
        expect(harness.getSeedRecord()!.plugins).toEqual([])
        expect((await harness.manager.listStates('A')).dbWrite).toBe('granted')
        expect((await harness.manager.listStates('B')).dbWrite).toBe('denied')
    })

    it('a seed read that never answers holds up only the dbWrite answers that need the seed', async () => {
        const harness = makeHarness({
            given: [permissionKeyOf('A', 'provider'), permissionKeyOf('Allowed', 'dbWrite')],
            denied: [],
            explicitDenied: [permissionKeyOf('Blocked', 'dbWrite')],
            cache: [],
        }, { installed: ['A', 'Allowed', 'Blocked', 'Fresh', 'Chosen'] })
        const release = harness.holdSeedReads()
        const boot = track(harness.manager.prepare())
        const prompt = vi.fn(async () => true)

        // Other permissions, the panel, and presets of other permissions.
        expect(await settlesSoon(harness.manager.getPermission('A', 'provider', 'periodically', prompt))).toBe(true)
        expect(await settlesSoon(harness.manager.getPermission('A', 'fetchLogs', false, prompt))).toBe(true)
        expect(prompt).toHaveBeenCalledOnce()
        expect((await settlesSoon(harness.manager.listStates('A'))).provider).toBe('granted')
        await settlesSoon(harness.manager.setPreset('A', 'sendChat', 'denied'))
        expect((await settlesSoon(harness.manager.listStates('A'))).sendChat).toBe('denied')

        // A plugin with its own dbWrite decision answers from the state file,
        // and Allow chosen in the panel needs no seed either.
        await settlesSoon(harness.manager.setPreset('Chosen', 'dbWrite', 'granted'))
        expect(await settlesSoon(harness.manager.getPermissionDecision('Chosen', 'dbWrite', 'periodically', prompt)))
            .toEqual({ granted: true, waited: false })
        expect(await settlesSoon(harness.manager.getPermissionDecision('Allowed', 'dbWrite', 'periodically', prompt)))
            .toEqual({ granted: true, waited: false })
        expect(await settlesSoon(harness.manager.getPermission('Blocked', 'dbWrite', 'periodically', prompt))).toBe(false)
        expect(harness.manager.answersWithoutDialog('Allowed', 'dbWrite', 'periodically')).toBe(true)
        expect(harness.manager.answersWithoutDialog('Blocked', 'dbWrite', 'periodically')).toBe(true)
        expect(harness.manager.answersWithoutDialog('Fresh', 'dbWrite', 'periodically')).toBe(false)

        // One without waits for the seed, and then starts at Allow.
        const fresh = track(harness.manager.getPermission('Fresh', 'dbWrite', 'periodically', prompt))
        for (let tick = 0; tick < 5; tick++) await new Promise(resolve => setTimeout(resolve, 0))
        expect(fresh.settled).toBe(false)
        expect(boot.settled).toBe(false)
        release()
        await waitFor(() => fresh.settled && boot.settled)
        expect(fresh.value).toBe(true)
        expect(prompt).toHaveBeenCalledOnce()
        expect(harness.getSeedRecord()!.plugins).toEqual(['A', 'Fresh'])
        expect((await harness.manager.listStates('Chosen')).dbWrite).toBe('granted')
    })

    it('a dbWrite choice waiting on the seed record does not hold up another plugin\'s choice', async () => {
        const harness = makeHarness(undefined, { installed: ['A', 'B'] })
        const release = harness.holdSeedReads()
        const prompt = vi.fn(async () => true)

        // A's Ask needs the seed, whose read never answers for now.
        const askA = track(harness.manager.setPreset('A', 'dbWrite', 'unset'))
        for (let tick = 0; tick < 5; tick++) await new Promise(resolve => setTimeout(resolve, 0))
        expect(askA.settled).toBe(false)

        // B's Allow needs no seed and is applied at once.
        await settlesSoon(harness.manager.setPreset('B', 'dbWrite', 'granted'))
        expect(await settlesSoon(harness.manager.getPermissionDecision('B', 'dbWrite', 'periodically', prompt)))
            .toEqual({ granted: true, waited: false })

        // A's later Allow needs no seed, yet waits for A's own Ask: it must not
        // overtake it and then be overwritten by it.
        const allowA = track(harness.manager.setPreset('A', 'dbWrite', 'granted'))
        for (let tick = 0; tick < 5; tick++) await new Promise(resolve => setTimeout(resolve, 0))
        expect(allowA.settled).toBe(false)
        release()
        await waitFor(() => askA.settled && allowA.settled)
        expect(askA.error).toBeUndefined()
        expect(allowA.error).toBeUndefined()
        expect((await harness.manager.listStates('A')).dbWrite).toBe('granted')
        expect(harness.getSeedRecord()!.plugins).not.toContain('A')
        expect(prompt).not.toHaveBeenCalled()
    })

    it('a plugin\'s dbWrite choices apply in call order even when one settles while others still run', async () => {
        const harness = makeHarness(undefined, { installed: ['A'] })
        await harness.manager.prepare()
        expect(harness.getSeedRecord()!.plugins).toEqual(['A'])

        // 1 (Allow) and 2 (Ask, whose seed withdrawal never answers for now) queue together.
        const release = harness.holdSeedWrites()
        const first = track(harness.manager.setPreset('A', 'dbWrite', 'granted'))
        const second = track(harness.manager.setPreset('A', 'dbWrite', 'unset'))
        await waitFor(() => first.settled)
        expect(second.settled).toBe(false)

        // 3 (Allow) arrives after 1 settled while 2 still runs: it waits for 2.
        const third = track(harness.manager.setPreset('A', 'dbWrite', 'granted'))
        for (let tick = 0; tick < 5; tick++) await new Promise(resolve => setTimeout(resolve, 0))
        expect(third.settled).toBe(false)
        release()
        await waitFor(() => second.settled && third.settled)
        expect([first.error, second.error, third.error]).toEqual([undefined, undefined, undefined])
        expect((await harness.manager.listStates('A')).dbWrite).toBe('granted')
    })

    it('a plugin the seed record does not list never waits behind another plugin\'s record write', async () => {
        const harness = makeHarness(undefined, { installed: ['A'] })
        await harness.manager.prepare()
        expect(harness.getSeedRecord()!.plugins).toEqual(['A'])
        harness.installed.push('Later')

        // A's Ask withdraws A from the record; that write never answers for now.
        const release = harness.holdSeedWrites()
        const askA = track(harness.manager.setPreset('A', 'dbWrite', 'unset'))
        for (let tick = 0; tick < 5; tick++) await new Promise(resolve => setTimeout(resolve, 0))
        expect(askA.settled).toBe(false)

        // Later was installed after the seed, so it has nothing to withdraw.
        await settlesSoon(harness.manager.setPreset('Later', 'dbWrite', 'denied'))
        expect((await settlesSoon(harness.manager.listStates('Later'))).dbWrite).toBe('denied')

        release()
        await waitFor(() => askA.settled)
        expect(askA.error).toBeUndefined()
        expect(harness.getSeedRecord()!.plugins).toEqual([])
        expect((await harness.manager.listStates('A')).dbWrite).toBe('unset')
    })

    it('a reset waits for an earlier choice of the same plugin, and a later choice waits for the reset', async () => {
        const harness = makeHarness(undefined, { installed: ['A', 'B'] })
        const release = harness.holdSeedReads()

        // Block waits for the seed record, whose read does not answer yet.
        const blockA = track(harness.manager.setPreset('A', 'dbWrite', 'denied'))
        const resetA = track(harness.manager.resetPlugin('A'))
        const providerA = track(harness.manager.setPreset('A', 'provider', 'granted'))
        // Another plugin is not held up.
        await settlesSoon(harness.manager.resetPlugin('B'))
        await settlesSoon(harness.manager.setPreset('B', 'sendChat', 'denied'))
        for (let tick = 0; tick < 5; tick++) await new Promise(resolve => setTimeout(resolve, 0))
        expect([blockA.settled, resetA.settled, providerA.settled]).toEqual([false, false, false])

        release()
        await waitFor(() => blockA.settled && resetA.settled && providerA.settled)
        expect([blockA.error, resetA.error, providerA.error]).toEqual([undefined, undefined, undefined])
        // In call order: Block withdrew A from the seed, the reset then cleared
        // A's choices (A is no longer seeded, so Ask), and Allow for provider
        // came after the reset.
        const states = await harness.manager.listStates('A')
        expect(states.dbWrite).toBe('unset')
        expect(states.provider).toBe('granted')
        expect(harness.getSeedRecord()!.plugins).toEqual(['B'])
        expect((await harness.manager.listStates('B')).sendChat).toBe('denied')
    })

    it('a read made right after a choice or a reset, without awaiting it, sees the change', async () => {
        const harness = makeHarness(undefined, { installed: ['A'] })
        await harness.manager.prepare()
        const prompt = vi.fn(async () => true)

        void harness.manager.setPreset('A', 'sendChat', 'denied')
        expect(await harness.manager.getPermission('A', 'sendChat', false, prompt)).toBe(false)
        void harness.manager.resetPlugin('A')
        expect(await harness.manager.getPermissionDecision('A', 'dbWrite', 'periodically', prompt))
            .toEqual({ granted: true, waited: false })
        expect(prompt).not.toHaveBeenCalled()
    })

    it('a reset retries a seed load that failed at boot, after the reset', async () => {
        const harness = makeHarness({
            given: [permissionKeyOf('A', 'dbWrite')],
            denied: [],
            explicitDenied: [],
            cache: [],
        }, { installed: ['A', 'B'] })
        harness.failSeedReads(1)
        await expect(harness.manager.prepare()).rejects.toThrow('seed read failed')
        expect(harness.manager.answersWithoutDialog('B', 'dbWrite', 'periodically')).toBe(false)

        // Nothing else asks for the seed: the reset's retry loads it, after A's
        // own Allow was cleared, so the new record lists A as well.
        await harness.manager.resetPlugin('A')
        await waitFor(() => harness.manager.answersWithoutDialog('B', 'dbWrite', 'periodically'))
        expect(harness.getSeedRecord()!.plugins).toEqual(['A', 'B'])
        expect(harness.manager.answersWithoutDialog('A', 'dbWrite', 'periodically')).toBe(true)
    })

    it('a reset-all waits for every earlier choice, and a later choice waits for it', async () => {
        const harness = makeHarness(undefined, { installed: ['A', 'B'] })
        const release = harness.holdSeedReads()

        const blockA = track(harness.manager.setPreset('A', 'dbWrite', 'denied'))
        const all = track(harness.manager.resetAll())
        const sendChatB = track(harness.manager.setPreset('B', 'sendChat', 'denied'))
        for (let tick = 0; tick < 5; tick++) await new Promise(resolve => setTimeout(resolve, 0))
        expect([blockA.settled, all.settled, sendChatB.settled]).toEqual([false, false, false])

        release()
        await waitFor(() => blockA.settled && all.settled && sendChatB.settled)
        expect([blockA.error, all.error, sendChatB.error]).toEqual([undefined, undefined, undefined])
        expect((await harness.manager.listStates('A')).dbWrite).toBe('unset')
        expect((await harness.manager.listStates('B')).sendChat).toBe('denied')
        expect((await harness.manager.listStates('B')).dbWrite).toBe('granted')
        expect(harness.getSeedRecord()!.plugins).toEqual(['B'])
    })

    it('a dbWrite call that raced a reset reads the seed before asking', async () => {
        const harness = makeHarness({
            given: [permissionKeyOf('A', 'dbWrite')],
            denied: [],
            explicitDenied: [],
            cache: [],
        }, { installed: ['A'], seedRecord: { seededAt: 1, plugins: ['A'] } })
        const release = harness.holdSeedReads()
        const prompt = vi.fn(async () => true)

        // The call starts while A still has its own Allow, and the reset clears it.
        const reset = track(harness.manager.resetPlugin('A'))
        const decision = track(harness.manager.getPermissionDecision('A', 'dbWrite', 'periodically', prompt))
        await waitFor(() => reset.settled)
        expect(reset.error).toBeUndefined()
        for (let tick = 0; tick < 5; tick++) await new Promise(resolve => setTimeout(resolve, 0))
        // The reset cleared A's own Allow: the answer now waits for the seed.
        expect(decision.settled).toBe(false)
        expect(prompt).not.toHaveBeenCalled()

        release()
        await waitFor(() => decision.settled)
        expect(decision.error).toBeUndefined()
        expect(decision.value).toEqual({ granted: true, waited: false })
        expect(prompt).not.toHaveBeenCalled()
    })

    it('a plugin set to Allow or Block answers while the seed write keeps failing', async () => {
        const harness = makeHarness({
            given: [permissionKeyOf('Allowed', 'dbWrite')],
            denied: [],
            explicitDenied: [permissionKeyOf('Blocked', 'dbWrite')],
            cache: [],
        }, { installed: ['Allowed', 'Blocked', 'Fresh', 'Chosen'] })
        harness.failSeedWrites(Number.POSITIVE_INFINITY)
        const prompt = vi.fn(async () => true)

        await expect(harness.manager.prepare()).rejects.toThrow('seed write failed')
        await harness.manager.setPreset('Chosen', 'dbWrite', 'granted')
        expect(await harness.manager.getPermissionDecision('Chosen', 'dbWrite', 'periodically', prompt))
            .toEqual({ granted: true, waited: false })
        expect(await harness.manager.getPermissionDecision('Allowed', 'dbWrite', 'periodically', prompt))
            .toEqual({ granted: true, waited: false })
        expect(await harness.manager.getPermission('Blocked', 'dbWrite', 'periodically', prompt)).toBe(false)
        await expect(harness.manager.getPermission('Fresh', 'dbWrite', 'periodically', prompt)).rejects.toThrow('seed write failed')
        expect(prompt).not.toHaveBeenCalled()
        expect(harness.getSeedRecord()).toBeNull()
    })

    it('a dbWrite choice in the panel waits for the seed, so the seed cannot undo it', async () => {
        const harness = makeHarness(null, { installed: ['A'] })
        await harness.manager.setPreset('A', 'dbWrite', 'unset')
        expect(harness.getSeedRecord()!.plugins).toEqual([])
        expect((await harness.manager.listStates('A')).dbWrite).toBe('unset')
    })

    it('tolerates a record with unknown fields', async () => {
        const harness = makeHarness(null, {
            installed: ['A', 'Later'],
            seedRecord: { seededAt: 1, plugins: ['A'], futureField: true } as DbWriteSeedRecord,
        })
        const prompt = dbWritePrompt()
        expect(await harness.manager.getPermission('A', 'dbWrite', 'periodically', prompt)).toBe(true)
        expect(await harness.manager.getPermission('Later', 'dbWrite', 'periodically', prompt)).toBe(false)
        expect(prompt).toHaveBeenCalledOnce()
        expect(harness.seedWrites).toHaveLength(0)
    })
})

describe('requestPluginPermission by name', () => {
    const nonSticky = ['db', 'replacer', 'provider', 'inlay', 'dbWrite'] as const

    it.each(nonSticky)('asks again for %s after an earlier runtime "No"', async (permission) => {
        const harness = makeHarness()
        // The permission's own API call got a "No".
        expect(await harness.manager.getPermission('Plug', permission, 'periodically', async () => false)).toBe(false)

        const prompt = vi.fn(async () => true)
        expect(await harness.manager.requestByName('Plug', permission, prompt)).toBe(true)
        expect(prompt).toHaveBeenCalledWith(permission)

        // An up-front "No" is not remembered either.
        const harness2 = makeHarness()
        const no = vi.fn(async () => false)
        expect(await harness2.manager.requestByName('Plug', permission, no)).toBe(false)
        expect(await harness2.manager.requestByName('Plug', permission, no)).toBe(false)
        expect(no).toHaveBeenCalledTimes(2)
    })

    it.each(['fetchLogs', 'mainDom', 'sendChat'] as const)('keeps %s sticky after a runtime "No"', async (permission) => {
        const harness = makeHarness()
        expect(await harness.manager.requestByName('Plug', permission, async () => false)).toBe(false)
        const prompt = vi.fn(async () => true)
        expect(await harness.manager.requestByName('Plug', permission, prompt)).toBe(false)
        expect(prompt).not.toHaveBeenCalled()
    })

    it('answers Block without asking', async () => {
        const harness = makeHarness()
        await harness.manager.setPreset('Plug', 'dbWrite', 'denied')
        const prompt = vi.fn(async () => true)
        expect(await harness.manager.requestByName('Plug', 'dbWrite', prompt)).toBe(false)
        expect(prompt).not.toHaveBeenCalled()
    })

    it('returns false for an unknown name without asking or storing anything', async () => {
        const harness = makeHarness()
        const prompt = vi.fn(async () => true)
        for (const name of ['unknownPermission', 'toString', '__proto__', '']) {
            expect(await harness.manager.requestByName('Plug', name, prompt)).toBe(false)
        }
        expect(prompt).not.toHaveBeenCalled()
        expect(harness.writes).toEqual([])
        expect(harness.getStoredState()).toBeNull()
        await expect(harness.manager.getPermissionDecision('Plug', 'unknownPermission' as any, false, prompt))
            .resolves.toEqual({ granted: false, waited: false })
    })
})
