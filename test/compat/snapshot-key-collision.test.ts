/**
 * The forced snapshot taken right before a backup import must survive a
 * second snapshot forced right after it, inside the same import. Both used to
 * land on the same 100 ms key, so the imported data replaced the pre-import
 * copy; and with a small snapshot limit the second one's trim dropped it.
 *
 * Here the second snapshot comes from this server's own path: the imported
 * backup carries upstream's reserved `_coldplugin` key as an ordinary plugin
 * row (as written by builds that leaked it into kv), and the first decode of
 * the imported database recovers it, forcing a snapshot. The server's clock
 * is stopped (frozen-clock-preload.cjs) so the two snapshots always fall in
 * the same key step instead of only on a fast run.
 */
import { describe, test, expect, afterAll } from 'vitest'
import { cp } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnServer, type ServerHandle } from './helpers/spawnServer.js'
import { createClient, type RisuClient } from './helpers/client.js'
import { createSeedBackup } from './helpers/seed.js'
import { encodeBackupEntry } from './helpers/encode.js'

const servers: ServerHandle[] = []
afterAll(async () => {
  await Promise.allSettled(servers.map(s => s.cleanup()))
})

const frozenClock = fileURLToPath(new URL('./helpers/frozen-clock-preload.cjs', import.meta.url))

function pluginRow(key: string) {
  return `plugin-custom-storage/${Buffer.from(key, 'utf-8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.json`
}

/** A three-character backup whose plugin rows still hold a leaked `_coldplugin` key. */
function backupWithLeakedReservedKey() {
  return Buffer.concat([
    createSeedBackup({ characterCount: 3 }),
    encodeBackupEntry(pluginRow('_coldplugin'), Buffer.from('{}', 'utf-8')),
  ])
}

async function frozenServer() {
  const srv = await spawnServer({ env: { NODE_OPTIONS: `--require ${JSON.stringify(frozenClock)}` } })
  servers.push(srv)
  return { srv, client: await createClient(srv.port, srv.password) }
}

async function listSnapshots(client: RisuClient): Promise<Array<{ key: string, timestamp: number }>> {
  return (await (await client.fetch('/api/db/snapshots')).json()).snapshots
}

// Restores the oldest snapshot and returns the character count it brought back.
async function restoreOldest(client: RisuClient) {
  const oldest = [...await listSnapshots(client)].sort((a, b) => a.timestamp - b.timestamp)[0]
  const res = await client.fetch('/api/db/snapshots/restore', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: oldest.key }),
  })
  expect(res.status).toBe(200)
  return (await (await client.fetch('/api/db/stats/characters')).json()).characters.length
}

describe('pre-import snapshot', () => {
  test('keeps the old library when a second snapshot lands in the same key step during the import', async () => {
    const { client } = await frozenServer()

    // The library before: one character.
    expect((await client.importBackup(createSeedBackup({ characterCount: 1 }))).ok).toBe(true)
    expect(await listSnapshots(client)).toHaveLength(0)
    // Snapshot before the import, then the recovery's forced snapshot after it.
    expect((await client.importBackup(backupWithLeakedReservedKey())).ok).toBe(true)

    const snapshots = await listSnapshots(client)
    expect(snapshots).toHaveLength(2)
    expect(new Set(snapshots.map((s) => s.key)).size).toBe(2)
    // The oldest snapshot is the pre-import one: restoring it brings back one character.
    expect(await restoreOldest(client)).toBe(1)
  })

  test('a server whose clock went back still keeps its new pre-import snapshot', async () => {
    // First run: a snapshot of a one-character library, at the real time.
    const first = await spawnServer()
    servers.push(first)
    const firstClient = await createClient(first.port, first.password)
    expect((await firstClient.importBackup(createSeedBackup({ characterCount: 1 }))).ok).toBe(true)
    expect((await firstClient.importBackup(createSeedBackup({ characterCount: 2 }))).ok).toBe(true)
    const stopped = new Promise((resolve) => first.child.once('exit', resolve))
    first.child.kill('SIGTERM')
    await stopped

    // Second run on the same save folder, one day behind, keeping one snapshot.
    const preload = fileURLToPath(new URL('./helpers/clock-behind-preload.cjs', import.meta.url))
    const second = await spawnServer({
      env: { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` },
      seedSave: (saveDir) => cp(path.join(first.cwd, 'save'), saveDir, { recursive: true }),
    })
    servers.push(second)
    const client = await createClient(second.port, second.password)
    await setOneSnapshot(client)
    // The forced snapshot before this import holds the two-character library.
    expect((await client.importBackup(createSeedBackup({ characterCount: 3 }))).ok).toBe(true)
    expect(await restoreNewest(client)).toBe(2)
  })

  test('keeps the pre-import snapshot when only one snapshot is allowed', async () => {
    const { client } = await frozenServer()

    expect((await client.importBackup(createSeedBackup({ characterCount: 1 }))).ok).toBe(true)
    await setOneSnapshot(client)
    // The recovery's snapshot right after the pre-import one trims to one
    // snapshot; the pre-import one is exempt while the import runs.
    expect((await client.importBackup(backupWithLeakedReservedKey())).ok).toBe(true)

    expect(await listSnapshots(client)).toHaveLength(2)
    expect(await restoreOldest(client)).toBe(1)
  })
})

async function setOneSnapshot(client: RisuClient) {
  const res = await client.fetch('/api/db/snapshots/limits', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ maxCount: 1, maxBytes: 500 * 1024 * 1024 }),
  })
  expect(res.status).toBe(200)
}

// Restores the newest snapshot and returns the character count it brought back.
async function restoreNewest(client: RisuClient) {
  const snapshots: Array<{ key: string, timestamp: number }> =
    (await (await client.fetch('/api/db/snapshots')).json()).snapshots
  const newest = [...snapshots].sort((a, b) => b.timestamp - a.timestamp)[0]
  const res = await client.fetch('/api/db/snapshots/restore', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: newest.key }),
  })
  expect(res.status).toBe(200)
  return (await (await client.fetch('/api/db/stats/characters')).json()).characters.length
}
