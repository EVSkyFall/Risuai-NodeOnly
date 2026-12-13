export const pluginPermissionDescList = [
    'fetchLogs',
    'db',
    'dbWrite',
    'mainDom',
    'replacer',
    'provider',
    'sendChat',
    'inlay',
] as const

export type PluginPermissionDesc = (typeof pluginPermissionDescList)[number]
export type PluginPermissionPresetState = 'granted' | 'denied' | 'unset'
export type PluginPermissionReconfirm = boolean | 'periodically'
export type PluginPermissionDecision = { granted: boolean, waited: boolean }

export const isPluginPermissionDesc = (value: unknown): value is PluginPermissionDesc =>
    (pluginPermissionDescList as readonly unknown[]).includes(value)

type PermissionCacheValue = boolean | number

export type PersistedPluginPermissionState = {
    given?: string[]
    denied?: string[]
    cache?: [string, PermissionCacheValue][]
    explicitDenied?: string[]
    cacheKeysByPermission?: [string, string[]][]
}

// The one-time dbWrite Allow for the plugins installed when this permission
// arrived. It lives under its own key: a tab still running older code rewrites
// the state file from its own memory (dropping the grants), and resetAll
// deletes that file; neither can touch this record, so the seed never runs a
// second time and the seeded plugins keep their Allow.
export type DbWriteSeedRecord = {
    seededAt: number
    plugins: string[]
}

export type DbWriteSeedDependencies = {
    read: () => Promise<DbWriteSeedRecord | null>
    write: (record: DbWriteSeedRecord) => Promise<void>
    installedPlugins: () => string[]
}

export type PluginPermissionManagerDependencies = {
    readState: () => Promise<PersistedPluginPermissionState | null>
    writeState: (state: PersistedPluginPermissionState) => Promise<void>
    removeState: () => Promise<void>
    getPluginScript: (pluginName: string) => string | undefined
    hashPluginScript: (script: string | undefined) => Promise<string>
    dbWriteSeed?: DbWriteSeedDependencies
    now?: () => number
}

type PermissionResolution = {
    resolved: boolean
    value: boolean
    pluginHash: string
    promoted: boolean
}

// These descriptors use the runtime's deliberately non-sticky denial policy:
// a "No" in the dialog is asked again next time, Block in the panel is final.
// `replacer` also has one legacy non-periodic call site; preset state follows
// the descriptor-level periodic policy from the settings contract, while the
// two runtime call modes retain their existing behavior.
const periodicallyReconfirmedPermissions = new Set<PluginPermissionDesc>([
    'provider',
    'replacer',
    'db',
    'inlay',
    'dbWrite',
])

/** The reconfirm mode a permission's own API calls use. */
export const pluginPermissionReconfirmPolicy = (permissionDesc: PluginPermissionDesc): PluginPermissionReconfirm =>
    periodicallyReconfirmedPermissions.has(permissionDesc) ? 'periodically' : false

const permissionKeyOf = (pluginName: string, permissionDesc: PluginPermissionDesc) =>
    JSON.stringify([pluginName, permissionDesc])

export function createPluginPermissionManager(deps: PluginPermissionManagerDependencies) {
    const permissionGivenPlugins = new Set<string>()
    const permissionDeniedPlugins = new Set<string>()
    const permissionExplicitDenied = new Set<string>()
    const permissionCache = new Map<string, PermissionCacheValue>()
    const cacheKeysByPermission = new Map<string, Set<string>>()
    const permissionRevisions = new Map<string, number>()
    const now = deps.now ?? Date.now

    let resetRevision = 0
    let loadPromise: Promise<void> | null = null
    let loaded = false
    let mutationChain: Promise<unknown> = Promise.resolve()
    // All plugins share one alert surface, so permission prompts must never overlap.
    let dialogChain: Promise<unknown> = Promise.resolve()
    // Plugins whose dbWrite starts at Allow (DbWriteSeedRecord.plugins).
    let dbWriteSeeded = new Set<string>()
    // The seed is loaded apart from the state file, and its storage requests
    // stay out of mutationChain: a record that cannot be read, or whose read
    // or write never answers, holds up only the dbWrite decisions of plugins
    // without one of their own (a failed load is retried by the next call),
    // never the other permissions.
    let dbWriteSeedLoaded = !deps.dbWriteSeed
    let dbWriteSeedPromise: Promise<void> | null = null
    // A plugin's preset choices and resets run one at a time, in call order,
    // so a reset always lands after a choice made before it (seed withdrawal
    // included). A reset-all waits for every choice made before it, and
    // choices made after it wait for it. Different plugins have separate
    // turns; the one thing they share is the seed record file, so a plugin
    // whose Ask or Block withdraws it from the record waits behind another
    // plugin's withdrawal that is still writing.
    const pluginTurns = new Map<string, Promise<unknown>>()
    let resetAllTail: Promise<unknown> | null = null
    // Withdrawals from the seed record are a read-modify-write of one file:
    // they run one at a time.
    let seedRecordChain: Promise<unknown> = Promise.resolve()

    const enqueueMutation = <T>(operation: () => Promise<T>): Promise<T> => {
        const run = mutationChain.catch(() => {}).then(operation)
        mutationChain = run.catch(() => {})
        return run
    }

    const hasDbWriteDecision = (pluginName: string) => {
        const permissionKey = permissionKeyOf(pluginName, 'dbWrite')
        return permissionGivenPlugins.has(permissionKey) || permissionExplicitDenied.has(permissionKey)
    }

    // A seeded plugin can never have been shown a dbWrite dialog, so a plain
    // runtime denial on it is the one older code recorded for the unknown name
    // without asking; it is dropped, not treated as the user's answer.
    const applyDbWriteSeed = (pluginNames: Iterable<string>) => {
        for (const pluginName of pluginNames) {
            if (!dbWriteSeeded.has(pluginName) || hasDbWriteDecision(pluginName)) continue
            const permissionKey = permissionKeyOf(pluginName, 'dbWrite')
            permissionGivenPlugins.add(permissionKey)
            permissionDeniedPlugins.delete(permissionKey)
        }
    }

    const loadDbWriteSeed = async (seed: DbWriteSeedDependencies) => {
        let record = await seed.read()
        if (!record) {
            const plugins = [...new Set(seed.installedPlugins())].filter(name => !hasDbWriteDecision(name))
            record = { seededAt: now(), plugins }
            await seed.write(record)
        }
        const seeded = new Set(Array.isArray(record.plugins) ? record.plugins.filter(name => typeof name === 'string') : [])
        await enqueueMutation(async () => {
            if (dbWriteSeedLoaded) return
            dbWriteSeeded = seeded
            applyDbWriteSeed(dbWriteSeeded)
            dbWriteSeedLoaded = true
        })
    }

    // The plugin stays in dbWriteSeeded until the record no longer lists it,
    // so a failed write is written again by the next try.
    const unseedDbWrite = (pluginName: string): Promise<void> => {
        // A plugin the record does not list has nothing to withdraw, so it
        // never waits behind another plugin's record write.
        if (!deps.dbWriteSeed || !dbWriteSeeded.has(pluginName)) return Promise.resolve()
        const run = seedRecordChain.catch(() => {}).then(async () => {
            const seed = deps.dbWriteSeed
            if (!seed || !dbWriteSeeded.has(pluginName)) return
            const record = await seed.read()
            await seed.write({
                seededAt: record?.seededAt ?? now(),
                plugins: (Array.isArray(record?.plugins) ? record.plugins : []).filter(name => name !== pluginName),
            })
            dbWriteSeeded.delete(pluginName)
        })
        seedRecordChain = run.catch(() => {})
        return run
    }

    const ensureLoaded = async () => {
        if (!loadPromise) {
            const loading = (async () => {
                const payload = await deps.readState()
                if (payload) {
                    permissionGivenPlugins.clear()
                    permissionDeniedPlugins.clear()
                    permissionExplicitDenied.clear()
                    permissionCache.clear()
                    cacheKeysByPermission.clear()

                    for (const key of payload.given ?? []) {
                        permissionGivenPlugins.add(key)
                    }
                    for (const key of payload.denied ?? []) {
                        permissionDeniedPlugins.add(key)
                    }
                    for (const key of payload.explicitDenied ?? []) {
                        permissionExplicitDenied.add(key)
                    }
                    for (const [key, value] of payload.cache ?? []) {
                        permissionCache.set(key, value)
                    }
                    for (const [permissionKey, cacheKeys] of payload.cacheKeysByPermission ?? []) {
                        cacheKeysByPermission.set(permissionKey, new Set(cacheKeys))
                    }
                }
                loaded = true
            })()
            loadPromise = loading
            // A failed read is retried by the next call instead of failing
            // every permission check until the page is reloaded.
            loading.catch(() => {
                if (loadPromise === loading) loadPromise = null
            })
        }
        await loadPromise
    }

    // Never call from inside enqueueMutation: it queues a mutation itself.
    const ensureDbWriteSeed = async () => {
        const seed = deps.dbWriteSeed
        if (dbWriteSeedLoaded || !seed) return
        await ensureLoaded()
        if (!dbWriteSeedPromise) {
            const seeding = loadDbWriteSeed(seed)
            dbWriteSeedPromise = seeding
            seeding.catch(() => {
                if (dbWriteSeedPromise === seeding) dbWriteSeedPromise = null
            })
        }
        await dbWriteSeedPromise
    }

    const prepare = async () => {
        await ensureLoaded()
        await ensureDbWriteSeed()
    }

    const persist = async () => {
        await deps.writeState({
            given: [...permissionGivenPlugins],
            denied: [...permissionDeniedPlugins],
            cache: [...permissionCache.entries()],
            explicitDenied: [...permissionExplicitDenied],
            cacheKeysByPermission: [...cacheKeysByPermission.entries()]
                .map(([permissionKey, cacheKeys]) => [permissionKey, [...cacheKeys]]),
        })
    }

    const revisionOf = (permissionKey: string) => ({
        reset: resetRevision,
        permission: permissionRevisions.get(permissionKey) ?? 0,
    })

    const revisionMatches = (
        permissionKey: string,
        revision: ReturnType<typeof revisionOf>,
    ) => revision.reset === resetRevision
        && revision.permission === (permissionRevisions.get(permissionKey) ?? 0)

    const bumpPermissionRevision = (permissionKey: string) => {
        permissionRevisions.set(permissionKey, (permissionRevisions.get(permissionKey) ?? 0) + 1)
    }

    const rememberCacheKey = (permissionKey: string, pluginHash: string) => {
        let cacheKeys = cacheKeysByPermission.get(permissionKey)
        if (!cacheKeys) {
            cacheKeys = new Set()
            cacheKeysByPermission.set(permissionKey, cacheKeys)
        }
        cacheKeys.add(pluginHash)
    }

    const clearPermissionCache = (
        permissionKey: string,
        currentPluginHash?: string,
    ) => {
        for (const cacheKey of cacheKeysByPermission.get(permissionKey) ?? []) {
            permissionCache.delete(cacheKey)
        }
        cacheKeysByPermission.delete(permissionKey)
        if (currentPluginHash) {
            permissionCache.delete(currentPluginHash)
        }
        permissionCache.delete(permissionKey + '_lastGrantTime')
    }

    const pluginHashOf = async (
        pluginName: string,
        permissionDesc: PluginPermissionDesc,
    ) => `${await deps.hashPluginScript(deps.getPluginScript(pluginName))}_${permissionDesc}`

    const resolvePermission = async (
        pluginName: string,
        permissionDesc: PluginPermissionDesc,
        requiresReconfirm: boolean,
    ): Promise<PermissionResolution> => {
        const permissionKey = permissionKeyOf(pluginName, permissionDesc)
        if (permissionExplicitDenied.has(permissionKey)) {
            return { resolved: true, value: false, pluginHash: '', promoted: false }
        }
        if (!requiresReconfirm && permissionGivenPlugins.has(permissionKey)) {
            return { resolved: true, value: true, pluginHash: '', promoted: false }
        }
        if (!requiresReconfirm && permissionDeniedPlugins.has(permissionKey)) {
            return { resolved: true, value: false, pluginHash: '', promoted: false }
        }

        const pluginHash = await pluginHashOf(pluginName, permissionDesc)
        if (!requiresReconfirm && permissionCache.get(pluginHash)) {
            permissionGivenPlugins.add(permissionKey)
            rememberCacheKey(permissionKey, pluginHash)
            bumpPermissionRevision(permissionKey)
            return { resolved: true, value: true, pluginHash, promoted: true }
        }

        return { resolved: false, value: false, pluginHash, promoted: false }
    }

    const resolveAndPersistPromotion = async (
        pluginName: string,
        permissionDesc: PluginPermissionDesc,
        requiresReconfirm: boolean,
    ) => {
        const resolution = await resolvePermission(pluginName, permissionDesc, requiresReconfirm)
        if (resolution.promoted) {
            await persist()
        }
        return resolution
    }

    // After a reset, a seed load that failed is tried again, without waiting
    // for it: seeded plugins get their Allow back once the record is read.
    // Started after the reset, so a record created by this load already sees
    // the choices the reset cleared.
    const retrySeedLoad = () => {
        void ensureDbWriteSeed().catch((error) => {
            console.error('[Plugins] dbWrite seed record could not be read:', error)
        })
    }

    // Runs work in the plugin's turn: at once when nothing earlier is still
    // running (so its mutation is queued in call order with reads made right
    // after the call), otherwise after the earlier turn and any reset-all.
    const inPluginTurn = <T>(pluginName: string, work: () => Promise<T>): Promise<T> => {
        const earlier = [pluginTurns.get(pluginName), resetAllTail].filter((turn): turn is Promise<unknown> => !!turn)
        const run = earlier.length === 0
            ? work()
            : Promise.all(earlier.map(turn => turn.catch(() => {}))).then(work)
        const tail = run.catch(() => {})
        pluginTurns.set(pluginName, tail)
        void tail.then(() => {
            if (pluginTurns.get(pluginName) === tail) pluginTurns.delete(pluginName)
        })
        return run
    }

    const resetAll = () => {
        const earlier = [...pluginTurns.values(), ...(resetAllTail ? [resetAllTail] : [])]
        const work = () => resetAllLoaded().finally(retrySeedLoad)
        const run = earlier.length === 0
            ? work()
            : Promise.all(earlier.map(turn => turn.catch(() => {}))).then(work)
        const tail = run.catch(() => {})
        resetAllTail = tail
        void tail.then(() => {
            if (resetAllTail === tail) resetAllTail = null
        })
        return run
    }

    const resetAllLoaded = () => enqueueMutation(async () => {
        await ensureLoaded()
        permissionGivenPlugins.clear()
        permissionDeniedPlugins.clear()
        permissionExplicitDenied.clear()
        permissionCache.clear()
        cacheKeysByPermission.clear()
        permissionRevisions.clear()
        resetRevision++
        loadPromise = Promise.resolve()
        loaded = true
        // The seed record is not a response, so a reset returns seeded
        // plugins to their starting Allow rather than to Ask.
        applyDbWriteSeed(dbWriteSeeded)
        await deps.removeState()
    })

    const resetPlugin = (pluginName: string) => inPluginTurn(pluginName, () => (
        resetPluginLoaded(pluginName).finally(retrySeedLoad)
    ))

    const resetPluginLoaded = (pluginName: string) => enqueueMutation(async () => {
        await ensureLoaded()
        const script = deps.getPluginScript(pluginName)
        const scriptHash = script ? await deps.hashPluginScript(script) : null

        for (const permissionDesc of pluginPermissionDescList) {
            const permissionKey = permissionKeyOf(pluginName, permissionDesc)
            permissionGivenPlugins.delete(permissionKey)
            permissionDeniedPlugins.delete(permissionKey)
            permissionExplicitDenied.delete(permissionKey)
            clearPermissionCache(
                permissionKey,
                scriptHash ? `${scriptHash}_${permissionDesc}` : undefined,
            )
            bumpPermissionRevision(permissionKey)
        }

        // Clear legacy name-only entries without prefix matching another plugin.
        permissionGivenPlugins.delete(pluginName)
        permissionDeniedPlugins.delete(pluginName)
        applyDbWriteSeed([pluginName])
        await persist()
    })

    const listStates = (pluginName: string) => {
        // The panel does not wait for the seed record: until it has loaded
        // (or when it cannot be read), the dbWrite row shows what the state
        // file holds. Starting the load here retries one that failed.
        void ensureDbWriteSeed().catch((error) => {
            console.error('[Plugins] dbWrite seed record could not be read:', error)
        })
        return listStatesLoaded(pluginName)
    }

    const listStatesLoaded = (pluginName: string) => enqueueMutation(async () => {
        await ensureLoaded()
        const scriptHash = await deps.hashPluginScript(deps.getPluginScript(pluginName))
        const states = {} as Record<PluginPermissionDesc, PluginPermissionPresetState>
        let promoted = false

        for (const permissionDesc of pluginPermissionDescList) {
            const permissionKey = permissionKeyOf(pluginName, permissionDesc)
            if (permissionExplicitDenied.has(permissionKey)) {
                states[permissionDesc] = 'denied'
                continue
            }
            if (permissionGivenPlugins.has(permissionKey)) {
                states[permissionDesc] = 'granted'
                continue
            }
            if (permissionDeniedPlugins.has(permissionKey)) {
                states[permissionDesc] = periodicallyReconfirmedPermissions.has(permissionDesc)
                    ? 'unset'
                    : 'denied'
                continue
            }

            const pluginHash = `${scriptHash}_${permissionDesc}`
            if (permissionCache.get(pluginHash)) {
                permissionGivenPlugins.add(permissionKey)
                rememberCacheKey(permissionKey, pluginHash)
                bumpPermissionRevision(permissionKey)
                states[permissionDesc] = 'granted'
                promoted = true
                continue
            }
            states[permissionDesc] = 'unset'
        }

        if (promoted) {
            await persist()
        }
        return states
    })

    const setPreset = async (
        pluginName: string,
        permissionDesc: PluginPermissionDesc,
        state: PluginPermissionPresetState,
    ) => {
        // Every choice takes the plugin's turn, so it keeps its call order with
        // a reset of the same plugin that is still waiting for an earlier choice.
        if (permissionDesc !== 'dbWrite') {
            return inPluginTurn(pluginName, () => setPresetLoaded(pluginName, permissionDesc, state))
        }
        return inPluginTurn(pluginName, async () => {
            // Allow needs no seed: a plugin with a decision is never seeded.
            if (state !== 'granted') {
                // Ask or Block must see the seed, or a seed loaded later would
                // put the Allow back over it. It must also outlast a state file
                // rewritten without it, so the seeded Allow is withdrawn at its
                // source first; if that fails, the choice is not applied at all.
                await ensureDbWriteSeed()
                await unseedDbWrite(pluginName)
            }
            await setPresetLoaded(pluginName, permissionDesc, state)
        })
    }

    const setPresetLoaded = (
        pluginName: string,
        permissionDesc: PluginPermissionDesc,
        state: PluginPermissionPresetState,
    ) => enqueueMutation(async () => {
        await ensureLoaded()
        const permissionKey = permissionKeyOf(pluginName, permissionDesc)
        const pluginHash = await pluginHashOf(pluginName, permissionDesc)

        if (state === 'granted') {
            permissionGivenPlugins.add(permissionKey)
            permissionDeniedPlugins.delete(permissionKey)
            permissionExplicitDenied.delete(permissionKey)
            permissionCache.set(pluginHash, true)
            rememberCacheKey(permissionKey, pluginHash)
            if (periodicallyReconfirmedPermissions.has(permissionDesc)) {
                permissionCache.set(permissionKey + '_lastGrantTime', now())
            }
        }
        else if (state === 'denied') {
            permissionGivenPlugins.delete(permissionKey)
            permissionDeniedPlugins.add(permissionKey)
            permissionExplicitDenied.add(permissionKey)
            clearPermissionCache(permissionKey, pluginHash)
        }
        else {
            permissionGivenPlugins.delete(permissionKey)
            permissionDeniedPlugins.delete(permissionKey)
            permissionExplicitDenied.delete(permissionKey)
            clearPermissionCache(permissionKey, pluginHash)
        }

        bumpPermissionRevision(permissionKey)
        await persist()
    })

    // In this fork, "periodically" keeps grants permanent but deliberately
    // bypasses ordinary runtime denials so the next call asks again.
    const requiresReconfirmFor = (permissionKey: string, reconfirm: PluginPermissionReconfirm) => {
        if (reconfirm === 'periodically') {
            return !permissionGivenPlugins.has(permissionKey)
        }
        return reconfirm === true
    }

    /**
     * True when getPermission is certain to answer from stored state without a
     * dialog. Synchronous, so a caller can decide before its first await whether
     * it must remember what the answer may arrive too late for. False when
     * unsure (state not loaded yet, or a grant still only in the hash cache).
     */
    const answersWithoutDialog = (
        pluginName: string,
        permissionDesc: PluginPermissionDesc,
        reconfirm: PluginPermissionReconfirm = false,
    ) => {
        if (!loaded) return false
        if (permissionDesc === 'dbWrite' && !dbWriteSeedLoaded && !hasDbWriteDecision(pluginName)) return false
        const permissionKey = permissionKeyOf(pluginName, permissionDesc)
        if (permissionExplicitDenied.has(permissionKey)) return true
        const requiresReconfirm = requiresReconfirmFor(permissionKey, reconfirm)
        return !requiresReconfirm
            && (permissionGivenPlugins.has(permissionKey) || permissionDeniedPlugins.has(permissionKey))
    }

    /**
     * Like getPermission, and also reports whether the answer had to wait for a
     * dialog (this call's own, or one queued before it). A caller holding data
     * it built before asking can tell that the data may be stale by then.
     */
    const getPermissionDecision = async (
        pluginName: string,
        permissionDesc: PluginPermissionDesc,
        reconfirm: PluginPermissionReconfirm = false,
        requestPermission: () => Promise<boolean>,
    ): Promise<PluginPermissionDecision> => {
        // Plugins can pass any string through requestPluginPermission; a name
        // this fork does not know is neither asked nor recorded.
        if (!isPluginPermissionDesc(permissionDesc)) {
            return { granted: false, waited: false }
        }
        await ensureLoaded()
        // A plugin with its own dbWrite decision (Allow or Block) answers from
        // the state file; only one without it waits for the seed record.
        if (permissionDesc === 'dbWrite' && !hasDbWriteDecision(pluginName)) await ensureDbWriteSeed()
        const permissionKey = permissionKeyOf(pluginName, permissionDesc)
        const computeRequiresReconfirm = () => requiresReconfirmFor(permissionKey, reconfirm)

        const early = await enqueueMutation(() => resolveAndPersistPromotion(
            pluginName,
            permissionDesc,
            computeRequiresReconfirm(),
        ))
        if (early.resolved) {
            return { granted: early.value, waited: false }
        }
        // The decision this call relied on to skip the seed may have been reset
        // since: a dbWrite answer that needs the seed reads it (a no-op once
        // loaded) and is resolved again before any dialog.
        if (permissionDesc === 'dbWrite') {
            await ensureDbWriteSeed()
            const seeded = await enqueueMutation(() => resolveAndPersistPromotion(
                pluginName,
                permissionDesc,
                computeRequiresReconfirm(),
            ))
            if (seeded.resolved) {
                return { granted: seeded.value, waited: false }
            }
        }

        const showDialog = async (): Promise<boolean> => {
            const recheck = await enqueueMutation(() => resolveAndPersistPromotion(
                pluginName,
                permissionDesc,
                computeRequiresReconfirm(),
            ))
            if (recheck.resolved) {
                return recheck.value
            }

            const pluginHash = recheck.pluginHash
            const revision = revisionOf(permissionKey)
            const confirmed = await requestPermission()

            return enqueueMutation(async () => {
                if (!revisionMatches(permissionKey, revision)) {
                    if (permissionExplicitDenied.has(permissionKey)) {
                        return false
                    }
                    if (!computeRequiresReconfirm() && permissionGivenPlugins.has(permissionKey)) {
                        return true
                    }
                    if (!computeRequiresReconfirm() && permissionDeniedPlugins.has(permissionKey)) {
                        return false
                    }
                    return false
                }

                if (confirmed && pluginHash) {
                    permissionGivenPlugins.add(permissionKey)
                    permissionDeniedPlugins.delete(permissionKey)
                    permissionExplicitDenied.delete(permissionKey)
                    permissionCache.set(pluginHash, true)
                    rememberCacheKey(permissionKey, pluginHash)
                    if (reconfirm === 'periodically') {
                        permissionCache.set(permissionKey + '_lastGrantTime', now())
                    }
                    bumpPermissionRevision(permissionKey)
                    await persist()
                    return true
                }

                permissionDeniedPlugins.add(permissionKey)
                bumpPermissionRevision(permissionKey)
                await persist()
                return false
            })
        }

        const run = dialogChain.catch(() => {}).then(showDialog)
        dialogChain = run.catch(() => {})
        return { granted: await run, waited: true }
    }

    const getPermission = async (
        pluginName: string,
        permissionDesc: PluginPermissionDesc,
        reconfirm: PluginPermissionReconfirm = false,
        requestPermission: () => Promise<boolean>,
    ) => (await getPermissionDecision(pluginName, permissionDesc, reconfirm, requestPermission)).granted

    /**
     * requestPluginPermission(name): the same policy as the permission's own
     * API calls, so after a runtime "No" to a non-sticky permission the up-front
     * request asks again instead of returning false silently.
     */
    const requestByName = async (
        pluginName: string,
        permissionName: string,
        requestPermission: (permissionDesc: PluginPermissionDesc) => Promise<boolean>,
    ) => {
        if (!isPluginPermissionDesc(permissionName)) return false
        return getPermission(
            pluginName,
            permissionName,
            pluginPermissionReconfirmPolicy(permissionName),
            () => requestPermission(permissionName),
        )
    }

    return {
        answersWithoutDialog,
        getPermission,
        getPermissionDecision,
        listStates,
        prepare,
        requestByName,
        resetAll,
        resetPlugin,
        setPreset,
    }
}
