import { expect, test, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'

// Execute production functions and handlers without booting a second server.
const source = fs.readFileSync('server/node/server.cjs', 'utf8')
const ast = ts.createSourceFile('server.cjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
function functionText(name: string) {
    const node = ast.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name)
    if (!node) throw new Error(`No function ${name}`)
    return node.getText(ast)
}
function routeText(method: string, route: string) {
    for (const n of ast.statements) {
        if (!ts.isExpressionStatement(n) || !ts.isCallExpression(n.expression)) continue
        const call = n.expression
        if (call.expression.getText(ast) === `app.${method}` && call.arguments[0]?.getText(ast) === `'${route}'`) return call.arguments.at(-1)!.getText(ast)
    }
    throw new Error(`No route ${route}`)
}
function harness(deps: Record<string, any>, names: string[] = []) {
    const ctx = vm.createContext({ Set, Map, Date, Object, Array, Buffer, console, ...deps })
    for (const name of names) vm.runInContext(functionText(name), ctx)
    return { ctx, fn: (name: string) => vm.runInContext(name, ctx), route: (method: string, route: string) => vm.runInContext(`(${routeText(method, route)})`, ctx) }
}
const archivedStubsOf = (db: any) => db?.nodeOnlyArchivedCharacters ?? []
const archiveRowId = (id: string, at: number) => `${id}/${at}`
const parseArchiveRowKey = (key: string, prefix: string) => {
    const [chaId, at] = key.slice(prefix.length).split('/')
    return at ? { chaId, archivedAt: Number(at), rowId: `${chaId}/${at}` } : null
}
const logger = () => ({ warn: vi.fn(), info: vi.fn() })
const referenceNames = ['referencedArchiveRowIds', 'retainedArchiveRowIds', 'listOrphanArchiveRows']

test.each([false, true])('S1: stats never decode snapshot blobs, archive rows present=%s', async present => {
    const scan = vi.fn(() => { throw new Error('stats must not scan snapshots') })
    const json = vi.fn(), next = vi.fn()
    const h = harness({
        checkAuth: async () => true, process, path, statSafe: () => null, diskFreeStat: async () => ({}),
        backupsDir: 'backups', DEFAULT_BACKUPS_DIR: 'backups', fs: { readdir: async () => [] },
        sqliteDb: { pragma: () => 0, prepare: () => ({ get: () => ({ c: 0, b: 0, s: 0 }) }) },
        DB_BLOB_KEY: 'database/database.bin', DB_BACKUP_PREFIX: 'database/dbbackup-',
        kvSize: () => 0, reclaimableChunkBytes: () => 0, isDbBlobChunked: () => false,
        kvList: prefix => prefix === 'archive/' && present ? ['archive/c/1000'] : [],
        kvListWithSizes: () => [], snapshotPluginSizer: () => () => ({ bytes: 0 }),
        assetFileStore: { list: async () => [], stats: async () => ({ assetFileBytes: 0, fileSize: 0 }) },
        ASSET_PREFIXES: ['assets/', 'archive/'], ARCHIVE_PREFIX: 'archive/',
        dbCache: { db: { characters: [] } }, DB_HEX_KEY: 'db', archivedStubsOf,
        ASSET_SWEEP_DISABLED_REASON: 'disabled', estimateServerBackupSize: async () => 0,
        sumInlayFsBytes: async () => 0, dbEtag: 'etag', logger: logger(), listOrphanArchiveRows: scan,
        decodeRisuSave: scan, kvGet: scan,
    })
    await h.route('get', '/api/db/stats')({}, { json }, next)
    expect(next).not.toHaveBeenCalled()
    expect(json.mock.calls[0][0].archiveOrphan).toEqual({ available: !present, count: 0, totalSize: 0 })
    expect(scan).not.toHaveBeenCalled()
})

test('S1: empty archive skips retained snapshot and migration scans even with stale metadata', async () => {
    const snapshots = vi.fn(() => { throw new Error('no scan needed') })
    const h = harness({ kvList: p => p === 'archive-meta/' ? ['archive-meta/c/1'] : [], ARCHIVE_PREFIX: 'archive/', ARCHIVE_META_PREFIX: 'archive-meta/', listSnapshotKeys: snapshots }, ['listOrphanArchiveRows'])
    expect(await h.fn('listOrphanArchiveRows')({})).toEqual({ payloads: [], metas: [], bytes: 0 })
    expect(snapshots).not.toHaveBeenCalled()
})

test('S2: one missing and one undecodable payload keep only their stubs and do not block export', async () => {
    const log = logger(), warnings: string[] = []
    const stubs = ['good', 'gone', 'bad'].map(chaId => ({ chaId, archivedAt: 1 }))
    const h = harness({ archivedStubsOf, isValidArchivedAt: Number.isFinite, logger: log,
        decodeArchivePayload: async id => { if (id === 'bad') throw new Error('corrupt'); return id === 'gone' ? null : { payload: { character: { chaId: id, chats: [] } } } },
    }, ['inlineArchivedCharacters'])
    const db = { characters: [{ chaId: 'live' }], nodeOnlyArchivedCharacters: stubs }
    await expect(h.fn('inlineArchivedCharacters')(db, warnings)).resolves.toBe(db)
    expect(db.characters.map(c => c.chaId)).toEqual(['live', 'good'])
    expect(db.nodeOnlyArchivedCharacters.map(c => c.chaId)).toEqual(['gone', 'bad'])
    expect(log.warn).toHaveBeenCalledOnce()
    expect(warnings[0]).toContain('gone, bad')
})

test('S2: explicit deletion uses the same live/snapshot/migration/pending reference union as purge', async () => {
    const stubs = (at: number) => ({ nodeOnlyArchivedCharacters: [{ chaId: 'c', archivedAt: at }] })
    const keys = [1, 2, 3, 4, 5].map(at => `archive/c/${at}`)
    const metas = keys.map(k => k.replace('archive/', 'archive-meta/'))
    const deleted: string[] = [], json = vi.fn(), log = logger()
    const db = { characters: [], ...stubs(1) }
    const h = harness({ archivedStubsOf, archiveRowId, parseArchiveRowKey, pendingActivations: new Map([['c', 4]]),
        listSnapshotKeys: () => ['snapshot'], kvList: p => p === 'migration-backup/' ? ['migration'] : p.startsWith('archive-meta/') ? metas : keys,
        decodeRisuSave: async value => value === 'snapshot' ? stubs(2) : stubs(3), kvGet: x => x,
        logger: log, ARCHIVE_PREFIX: 'archive/', ARCHIVE_META_PREFIX: 'archive-meta/', ARCHIVE_ORPHAN_GRACE_MS: 0,
        checkAuth: async () => true, isArchivableChaId: () => true, queueStorageOperation: fn => fn(), flushPendingDb: async () => {},
        loadDbCacheIfMissing: async () => true, dbCache: { db }, DB_HEX_KEY: 'db', listArchivePayloadKeysFor: () => keys,
        kvSize: () => 10, kvDel: k => deleted.push(k), sqliteDb: { transaction: fn => fn },
    }, referenceNames)
    const orphan = await h.fn('listOrphanArchiveRows')(db)
    expect(orphan.payloads.map(p => p.key)).toEqual(['archive/c/5'])
    await h.route('delete', '/api/characters/:chaId/archive')({ params: { chaId: 'c' } }, { json }, e => { throw e })
    expect(deleted).toEqual(['archive/c/5', 'archive-meta/c/5'])
    expect(json.mock.calls[0][0]).toMatchObject({ ok: true, deleted: 1, metas: 1 })
})

test('S3: dormant sweep includes live manifests and archives, keeps archived remotes and uses exported row API', async () => {
    const db = { characters: [{ chaId: 'live' }], nodeOnlyArchivedCharacters: [{ chaId: 'cold' }] }
    const live = vi.fn((refs, value) => { expect(value).toBe(db); refs.add('live.png') })
    const archive = vi.fn(refs => refs.add('cold.png'))
    const removed = vi.fn(), del = vi.fn()
    const rows = ['remotes/cold.local.bin', 'remotes/cold.local.bin.meta', 'remotes/meta-only.local.bin.meta'].map(key => ({ key, size: 10 }))
    db.nodeOnlyArchivedCharacters.push({ chaId: 'meta-only' })
    const h = harness({ ASSET_SWEEP_DISABLED_REASON: '', flushPendingDb: async () => {}, kvGet: () => 'db', DB_BLOB_KEY: 'database/database.bin',
        decodeRisuSave: async () => db, buildUncleanableSet: () => new Set(), addLiveManifestRefs: live, addArchivedCharacterRefs: archive,
        assetFileStore: { list: async () => ['live.png', 'cold.png'].map(k => ({ key: `assets/${k}`, size: 1 })), legacyBatch: async fn => fn({ remove: removed }) },
        collectPluginStorageAssetRefs: () => [], statsBasename: k => k.split('/').at(-1), archivedStubsOf,
        kvListWithSizes: () => rows, kvGetUpdatedAt: () => 1, AUTO_SWEEP_GRACE_MS: 0, kvDel: del,
        decodeRemoteMetaLastUsed: () => 0,
    }, ['computeAssetSweep'])
    expect(await h.fn('computeAssetSweep')({ includeAssets: true, includeRemotes: true })).toMatchObject({ assetsDeleted: 0, remotesDeleted: 0 })
    expect(live).toHaveBeenCalledOnce(); expect(archive).toHaveBeenCalledOnce()
    expect(removed).not.toHaveBeenCalled(); expect(del).not.toHaveBeenCalled()
    h.ctx.ASSET_SWEEP_DISABLED_REASON = 'still disabled'
    expect(await h.fn('computeAssetSweep')({ includeAssets: true })).toMatchObject({ disabled: true })
})

test('S4: corrupt rows do not block restoration; missing keys are cached until a new row appears', async () => {
    const keys = ['archive/c/1', 'archive/c/2']
    const decode = vi.fn(async (_id, at) => {
        if (at === 2) throw new Error('corrupt')
        return { payload: { character: { chats: [{ id: at === 3 ? 'missing' : 'found', message: [{ data: 'recovered' }] }] } } }
    })
    const h = harness({ listArchivePayloadKeysFor: () => keys, parseArchiveRowKey, ARCHIVE_PREFIX: 'archive/', decodeArchivePayload: decode,
        missingArchiveChatRows: new Map(), mergeChatStubWithFullChat: (stub, full) => ({ ...full, ...stub, message: full.message }), logger: logger(),
    }, ['restoreUnmergedArchivedChats'])
    const db = { characters: [{ chaId: 'c', chats: [{ id: 'found', _stub: true }, { id: 'missing', _stub: true }] }] }
    const first = await h.fn('restoreUnmergedArchivedChats')(db)
    expect(first.restored).toEqual(['c/found'])
    expect(first.unresolved).toEqual(['c/missing'])
    decode.mockClear()
    await h.fn('restoreUnmergedArchivedChats')(first.db)
    expect(decode).not.toHaveBeenCalled()
    keys.push('archive/c/3')
    const next = await h.fn('restoreUnmergedArchivedChats')(first.db)
    expect(next.restored).toEqual(['c/missing'])
})

const coldHeader = '\uEF01COLDSTORAGE\uEF01'
const INLAY_REFS_VERSION = Number(/^const INLAY_REFS_VERSION = (\d+);/m.exec(source)![1])
function inlayHarness(read: any, extra: Record<string, any> = {}) {
    return harness({ COLD_STORAGE_HEADER: coldHeader, INLAY_REF_RE: /\{\{(?:inlay|inlayed|inlayeddata)::(.+?)\}\}/g,
        readColdStorageJsonEntry: read, INLAY_REFS_VERSION, ...extra,
    }, ['isColdStorageChat', 'addInlayRefCounts', 'archiveColdStorageKeys'])
}
const archiveMetaKey = (id: string, at: number) => `archive-meta/${id}/${at}`
function scanRoute(h: ReturnType<typeof inlayHarness>) {
    const route = h.route('get', '/api/inlays/references')
    return async () => {
        const json = vi.fn(), status = vi.fn().mockReturnThis()
        await route({}, { json, status })
        return { status: status.mock.calls.at(-1)?.[0] ?? 200, body: json.mock.calls.at(-1)![0] }
    }
}
test.each([true, false])('S6: cold chats count inlays from array and object cold bodies (array=%s)', array => {
    const messages = [{ data: '{{inlay::cold}} {{inlayed::cold}}' }]
    const h = inlayHarness(() => ({ coldData: array ? messages : { message: messages } }))
    const counts = Object.create(null)
    expect(h.fn('addInlayRefCounts')(counts, [{ message: [{ data: coldHeader + 'key' }] }])).toBe(1)
    expect(counts).toEqual({ cold: 2 })
})

test.each(['missing', 'corrupt'])('S6: unreadable cold chat fails the entire deletion-reference request (%s)', kind => {
    const h = inlayHarness(() => { if (kind === 'corrupt') throw new Error('bad gzip'); return null })
    expect(() => h.fn('addInlayRefCounts')({}, [{ message: [{ data: coldHeader + 'lost' }] }])).toThrow('Cold chat inlay references could not be read (lost)')
})

test('S6: existing archive metadata with empty counts is corrected by scanning its cold payload, and failures reject the route', async () => {
    let broken = false
    const stored = new Map<string, any>()
    const h = inlayHarness(() => { if (broken) throw new Error('bad gzip'); return { coldData: [{ data: '{{inlay::archived-cold}}' }] } }, {
        checkAuth: async () => true, queueStorageOperation: fn => fn(), ensureChatStore: async () => {}, fullChatStore: new Map(),
        listArchiveMetas: () => [{ chaId: 'c', archivedAt: 1, inlayRefs: {} }], archiveRowId, logger: logger(),
        decodeArchivePayload: async () => ({ payload: { character: { chats: [{ message: [{ data: coldHeader + 'key' }] }] } } }),
        archiveMetaKey, kvSet: (key: string, value: Buffer) => stored.set(key, JSON.parse(value.toString())),
    })
    const json = vi.fn(), status = vi.fn().mockReturnThis(), res = { json, status }
    const route = h.route('get', '/api/inlays/references')
    await route({}, res)
    expect(json.mock.calls[0][0].refCounts).toEqual({ 'archived-cold': 1 })
    // The row now says it has a cold chat, so it keeps being read every scan.
    expect(stored.get('archive-meta/c/1')).toMatchObject({ coldStorageKeys: ['key'], inlayRefs: { 'archived-cold': 1 }, inlayRefsVersion: INLAY_REFS_VERSION })
    broken = true
    await route({}, res)
    expect(status).toHaveBeenLastCalledWith(500)
    expect(json.mock.calls.at(-1)![0].error).toContain('Cold chat inlay references could not be read')
})

test('S6: inlays kept in other swipes and chat variables count, including the variables of a cold chat', () => {
    const h = inlayHarness(key => ({ coldData: key === 'obj'
        ? { message: [{ data: 'cold {{inlay::cold-text}}', swipes: ['{{inlay::cold-swipe}}'] }], scriptstate: { $img: '{{inlay::cold-var}}' } }
        : [{ data: '{{inlayed::array-cold}}' }] }))
    const counts = Object.create(null)
    const messages = h.fn('addInlayRefCounts')(counts, [
        { scriptstate: { $img: '{{inlay::live-var}}', $n: 3 }, message: [
            { data: 'shown {{inlay::live-text}}', swipes: ['old {{inlay::live-swipe}}', 'shown {{inlay::live-text}}'] },
        ] },
        // A cold chat's own variables are replaced by the cold entry's on restore.
        { scriptstate: { $img: '{{inlay::stale-var}}' }, message: [{ data: coldHeader + 'obj' }] },
        // An array cold body has no variables; the chat keeps its own.
        { scriptstate: { $img: '{{inlay::kept-var}}' }, message: [{ data: coldHeader + 'arr' }] },
    ])
    expect(messages).toBe(3)
    expect({ ...counts }).toEqual({
        'live-var': 1, 'live-text': 2, 'live-swipe': 1,
        'cold-var': 1, 'cold-text': 1, 'cold-swipe': 1,
        'kept-var': 1, 'array-cold': 1,
    })
})

test('S6: a row from before cold-chat tracking is read once, recorded, and then served from the index', async () => {
    const rows = new Map<string, any>([['archive-meta/c/1', { chaId: 'c', archivedAt: 1, inlayRefs: { 'only-text': 1 } }]])
    const decode = vi.fn(async () => ({ payload: { character: { chats: [
        { scriptstate: { $v: '{{inlay::in-var}}' }, message: [{ data: '{{inlay::only-text}}', swipes: ['{{inlay::in-swipe}}'] }] },
    ] } } }))
    const h = inlayHarness(() => { throw new Error('no cold chats here') }, {
        checkAuth: async () => true, queueStorageOperation: fn => fn(), ensureChatStore: async () => {}, fullChatStore: new Map(),
        listArchiveMetas: () => Array.from(rows.values()), archiveRowId, logger: logger(), decodeArchivePayload: decode,
        archiveMetaKey, kvSet: (key: string, value: Buffer) => rows.set(key, JSON.parse(value.toString())),
    })
    const scan = scanRoute(h)
    const expected = { 'only-text': 1, 'in-swipe': 1, 'in-var': 1 }
    expect((await scan()).body.refCounts).toEqual(expected)
    expect(rows.get('archive-meta/c/1')).toEqual({ chaId: 'c', archivedAt: 1, coldStorageKeys: [], inlayRefs: expected, inlayRefsVersion: INLAY_REFS_VERSION })
    expect(decode).toHaveBeenCalledOnce()
    expect((await scan()).body.refCounts).toEqual(expected)
    expect(decode).toHaveBeenCalledOnce()
})

test.each(['throws', 'missing'])('S6: a row without cold chats counted by the old scanner fails the scan while its payload is unreadable (%s), then is counted again once', async kind => {
    const oldRow = { chaId: 'c', archivedAt: 1, coldStorageKeys: [], inlayRefs: { 'only-text': 1 } }
    const rows = new Map<string, any>([['archive-meta/c/1', structuredClone(oldRow)]])
    let unreadable = true
    const decode = vi.fn(async () => {
        if (unreadable) {
            if (kind === 'throws') throw new Error('payload damaged')
            return null
        }
        return { payload: { character: { chats: [{ scriptstate: { $v: '{{inlay::in-var}}' }, message: [{ data: '{{inlay::only-text}}', swipes: ['{{inlay::in-swipe}}'] }] }] } } }
    })
    const h = inlayHarness(() => null, {
        checkAuth: async () => true, queueStorageOperation: fn => fn(), ensureChatStore: async () => {}, fullChatStore: new Map(),
        listArchiveMetas: () => Array.from(rows.values()), archiveRowId, logger: logger(), decodeArchivePayload: decode,
        archiveMetaKey, kvSet: (key: string, value: Buffer) => rows.set(key, JSON.parse(value.toString())),
    })
    const scan = scanRoute(h)
    // Its old counts cover no swipes or variables, so they cannot vouch for the row.
    const failed = await scan()
    expect(failed.status).toBe(500)
    expect(failed.body.error).toContain('c/1')
    expect(failed.body.refCounts).toBeUndefined()
    expect(rows.get('archive-meta/c/1')).toEqual(oldRow)

    unreadable = false
    const counted = await scan()
    expect(counted.status).toBe(200)
    expect(counted.body.refCounts).toEqual({ 'only-text': 1, 'in-swipe': 1, 'in-var': 1 })
    expect(rows.get('archive-meta/c/1')).toMatchObject({ coldStorageKeys: [], inlayRefsVersion: INLAY_REFS_VERSION })
    expect(decode).toHaveBeenCalledTimes(2)
    await scan()
    expect(decode).toHaveBeenCalledTimes(2)
})

test('a backup import that cannot enter the gate leaves the running import\'s pre-import snapshot exempt from trimming', async () => {
    let finishA!: () => void
    let enter = 0
    const h = harness({
        preImportSnapshotKey: null,
        // The second import is refused at the gate, before it runs.
        withComfyWorldReplacementGate: (action: () => Promise<unknown>) => ++enter === 1 ? action() : Promise.reject(new Error('gate refused')),
        importBackupFromSourceUnlocked: async (source: string) => {
            if (source === 'fails') throw new Error('import failed')
            h.ctx.preImportSnapshotKey = `snapshot-${source}`
            if (source === 'A') await new Promise<void>(resolve => { finishA = resolve })
            return { ok: source }
        },
    }, ['importBackupFromSource'])
    const importA = h.fn('importBackupFromSource')('A')
    await vi.waitFor(() => expect(h.ctx.preImportSnapshotKey).toBe('snapshot-A'))

    await expect(h.fn('importBackupFromSource')('B')).rejects.toThrow('gate refused')
    expect(h.ctx.preImportSnapshotKey).toBe('snapshot-A')

    finishA()
    await expect(importA).resolves.toEqual({ ok: 'A' })
    expect(h.ctx.preImportSnapshotKey).toBeNull()

    // However a gated import ends, its own exemption ends with it.
    enter = 0
    h.ctx.preImportSnapshotKey = 'left-over'
    await expect(h.fn('importBackupFromSource')('fails')).rejects.toThrow('import failed')
    expect(h.ctx.preImportSnapshotKey).toBeNull()
})


test('S6: an unreadable cold body does not block archiving, but the following reference request fails', async () => {
    const rows = new Map<string, Buffer>(), log = logger()
    const char = { chaId: 'cold', name: 'Cold', chats: [{ id: 'x', message: [{ data: coldHeader + 'lost' }] }] }
    let meta: any
    const h = inlayHarness(() => null, {
        archivedStubsOf, archiveRowId, ARCHIVE_FORMAT_VERSION: 1,
        hydrateCharacterForArchive: async () => char,
        archiveKey: (id, at) => `archive/${id}/${at}`, archiveMetaKey: (id, at) => `archive-meta/${id}/${at}`,
        kvSize: () => 0, kvGet: () => null, kvDel: vi.fn(),
        kvSet: (key, value) => { rows.set(key, value); if (key.startsWith('archive-meta/')) meta = JSON.parse(value.toString()) },
        encodeRisuSaveLegacy: value => Buffer.from(JSON.stringify(value)),
        decodeArchivePayload: async (id, at) => ({ payload: JSON.parse(rows.get(`archive/${id}/${at}`)!.toString()) }),
        calculateHash: JSON.stringify, buildUncleanableSet: () => new Set(), logger: log,
        checkAuth: async () => true, queueStorageOperation: fn => fn(), ensureChatStore: async () => {}, fullChatStore: new Map(),
        listArchiveMetas: () => [meta],
    })
    for (const name of ['archiveInlayRefCounts', 'jsonLength', 'buildArchivedCharacterStub', 'writeArchiveRow']) vm.runInContext(functionText(name), h.ctx)
    expect(await h.fn('writeArchiveRow')({ characters: [char] }, 'cold')).toMatchObject({ ok: true, stub: { chaId: 'cold' } })
    expect(meta).toMatchObject({ inlayRefs: null, coldStorageKeys: ['lost'], inlayRefsVersion: INLAY_REFS_VERSION })
    expect(log.warn).toHaveBeenCalledOnce()
    const json = vi.fn(), status = vi.fn().mockReturnThis()
    await h.route('get', '/api/inlays/references')({}, { json, status })
    expect(status).toHaveBeenCalledWith(500)
    expect(json.mock.calls[0][0].error).toContain('Cold chat inlay references could not be read (lost)')
})
