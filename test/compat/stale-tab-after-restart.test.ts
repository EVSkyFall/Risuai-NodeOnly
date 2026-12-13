/**
 * A tab loaded before a server restart cannot save its older copy over writes
 * another tab made before that restart. The server keeps no writer lock;
 * every write is compare-and-swap on a value derived from the stored content
 * (root patch: expectedHash, root full write: x-if-match etag, chat: its
 * revision), and a restart derives those again from disk.
 *
 * Each stale request is the first one the restarted server gets, so it meets
 * the server with nothing cached. The newer writes are flushed before each
 * stop because stopping a child on Windows ends it without the shutdown flush.
 */
import { afterAll, describe, expect, test } from 'vitest'
import { spawnServer, type ServerHandle } from './helpers/spawnServer.js'
import { createClient, type RisuClient } from './helpers/client.js'
import { createSeedBackup } from './helpers/seed.js'

const utils = require('../../server/node/utils.cjs') as typeof import('../../server/node/utils.cjs')

const DB_KEY_HEX = Buffer.from('database/database.bin').toString('hex')
const CHA = 'test-char-0'
const CHAT = 'chat-0-0'
const ENV = { RISU_TUNNEL_DISABLED: 'true', RISU_UPDATE_CHECK: 'false' }

let first: ServerHandle | null = null
let running: ServerHandle | null = null
afterAll(async () => {
  if (running && running !== first) await running.stop().catch(() => {})
  if (!first) return
  for (let attempt = 0; ; attempt++) {
    try {
      await first.cleanup()
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (!['EBUSY', 'ENOTEMPTY', 'EPERM'].includes(code ?? '') || attempt === 3) throw error
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)))
    }
  }
})

async function restart(): Promise<RisuClient> {
  await running!.stop()
  running = await spawnServer({ env: ENV, cwd: first!.cwd })
  return createClient(running.port, running.password)
}

async function readDb(client: RisuClient) {
  const res = await client.fetch('/api/read', { headers: { 'file-path': DB_KEY_HEX } })
  expect(res.status).toBe(200)
  const db = utils.normalizeJSON(await utils.decodeRisuSave(Buffer.from(await res.arrayBuffer()))) as any
  return { db, etag: res.headers.get('x-db-etag')!, hash: utils.calculateHash(db).toString(16) }
}

function patch(client: RisuClient, ops: unknown[], expectedHash: string) {
  return client.fetch('/api/patch', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'file-path': DB_KEY_HEX },
    body: JSON.stringify({ patch: ops, expectedHash }),
  })
}

async function getChat(client: RisuClient) {
  const res = await client.fetch(`/api/chat-content/${CHA}/0`, { headers: { 'x-chat-id': CHAT } })
  expect(res.status).toBe(200)
  return { chat: await utils.decodeRisuSave(Buffer.from(await res.arrayBuffer())) as any, rev: res.headers.get('x-chat-rev')! }
}

function postChat(client: RisuClient, chat: unknown, baseRev: string, strict = false) {
  return client.fetch(`/api/chat-content/${CHA}/0`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream', 'x-chat-id': CHAT, 'x-chat-base-rev': baseRev,
      ...(strict ? { 'x-strict-flush': '1' } : {}),
    },
    body: new Uint8Array(utils.encodeRisuSaveLegacy(chat)),
  })
}

describe('a tab loaded before a server restart', () => {
  test('cannot overwrite root database or chat writes made before the restart', async () => {
    first = await spawnServer({ env: ENV })
    running = first
    let client = await createClient(first.port, first.password)
    expect((await client.importBackup(createSeedBackup({ characterCount: 2 }))).ok).toBe(true)

    // Tab A loads everything and keeps it.
    const tabA = await readDb(client)
    const chatA = await getChat(client)
    const originalName = tabA.db.characters[0].name

    // Tab B saves newer data: a root patch and a chat reply.
    const fromB = await patch(client, [{ op: 'replace', path: '/characters/1/name', value: 'from-B' }], tabA.hash)
    expect(fromB.status).toBe(200)
    const chatB = { ...chatA.chat, message: [...chatA.chat.message, { role: 'char', data: 'reply saved by B' }] }
    expect((await postChat(client, chatB, chatA.rev, true)).status).toBe(200)
    const flushed = await client.fetch('/api/db/flush', { method: 'POST' })
    expect(flushed.status).toBe(200)

    const expectBWins = async (c: RisuClient) => {
      const { db } = await readDb(c)
      expect(db.characters[1].name).toBe('from-B')
      expect(db.characters[0].name).toBe(originalName)
    }

    // A full write still carrying A's etag from before the restart.
    client = await restart()
    const staleDb = structuredClone(tabA.db)
    staleDb.characters[0].name = 'from-A'
    const write = await client.fetch('/api/write', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'file-path': DB_KEY_HEX, 'x-if-match': tabA.etag },
      body: Buffer.from(utils.encodeRisuSaveLegacy(staleDb)),
    })
    expect(write.status).toBe(409)
    expect((await write.json() as { currentEtag: string }).currentEtag).not.toBe(tabA.etag)
    await expectBWins(client)

    // A patch computed against A's view from before the restart.
    client = await restart()
    const stalePatch = await patch(client, [{ op: 'replace', path: '/characters/0/name', value: 'from-A' }], tabA.hash)
    expect(stalePatch.status).toBe(409)
    expect(await stalePatch.json()).toMatchObject({ code: 'HASH_MISMATCH' })
    await expectBWins(client)

    // A chat save based on the revision A read before the restart.
    client = await restart()
    const staleChat = { ...chatA.chat, message: [...chatA.chat.message, { role: 'user', data: 'sent by A' }] }
    const chatWrite = await postChat(client, staleChat, chatA.rev)
    expect(chatWrite.status).toBe(409)
    expect(await chatWrite.json()).toMatchObject({ code: 'CHAT_REV_CONFLICT' })
    const stored = await getChat(client)
    expect(stored.chat.message.at(-1).data).toBe('reply saved by B')
    expect(stored.chat.message.map((m: any) => m.data)).not.toContain('sent by A')
  })
})
