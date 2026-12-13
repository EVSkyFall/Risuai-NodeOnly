import { describe, expect, it, vi } from 'vitest'
import {
    DB_WRITE_TARGET_CHANGED_MESSAGE,
    databaseWriteTarget,
    describeDbWriteTarget,
    runGuardedDbWrite,
    type DbWriteTarget,
} from './dbWriteGuard'
import { createPluginPermissionManager, type PluginPermissionDecision } from './pluginPermissionState'

const message = (chatId: string, data: string) => ({ role: 'char', data, chatId })
const chat = (id: string, ...messages: ReturnType<typeof message>[]) => ({ id, name: id, note: '', localLore: [], message: messages })

function makeDb() {
    return {
        characters: [
            { chaId: 'alice', chats: [chat('a1', message('m1', 'hello')), chat('a2', message('m2', 'second chat'))] },
            { chaId: 'bob', chats: [chat('b1', message('m3', 'hi bob'))] },
        ] as any[],
    }
}

function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((res) => { resolve = res })
    return { promise, resolve }
}

// One plugin write that waits on a dialog; `whileAsked` runs while it is open.
async function writeThroughDialog(
    db: ReturnType<typeof makeDb>,
    target: DbWriteTarget,
    whileAsked: () => void,
    decision: PluginPermissionDecision = { granted: true, waited: true },
) {
    const write = vi.fn()
    const onTargetChanged = vi.fn()
    const answer = deferred<PluginPermissionDecision>()
    const run = runGuardedDbWrite({
        answersWithoutDialog: false,
        describeTarget: () => describeDbWriteTarget(db.characters, target),
        decide: () => answer.promise,
        write,
        onTargetChanged,
    })
    whileAsked()
    answer.resolve(decision)
    const outcome = await run.then(() => 'applied', (error: Error) => error.message)
    return { outcome, write, onTargetChanged }
}

describe('the write that opened the dbWrite dialog', () => {
    const openChat: DbWriteTarget = { kind: 'chat', characterIndex: 0, chatIndex: 0 }

    it('is applied after Allow when its chat did not change', async () => {
        const db = makeDb()
        const { outcome, write, onTargetChanged } = await writeThroughDialog(db, openChat, () => {
            // Other chats and other characters may change freely.
            db.characters[0].chats[1].message[0].data = 'edited elsewhere'
            db.characters[1].chats[0].message.push(message('m9', 'new'))
        })
        expect(outcome).toBe('applied')
        expect(write).toHaveBeenCalledOnce()
        expect(onTargetChanged).not.toHaveBeenCalled()
    })

    it('is refused when a message was updated in place while the dialog was open', async () => {
        const db = makeDb()
        const { outcome, write, onTargetChanged } = await writeThroughDialog(db, openChat, () => {
            db.characters[0].chats[0].message[0].data += ' (streamed more)'
        })
        expect(outcome).toBe(DB_WRITE_TARGET_CHANGED_MESSAGE)
        expect(write).not.toHaveBeenCalled()
        expect(onTargetChanged).toHaveBeenCalledOnce()
    })

    it('is refused when a message was added while the dialog was open', async () => {
        const db = makeDb()
        const { outcome, write } = await writeThroughDialog(db, openChat, () => {
            db.characters[0].chats[0].message.push(message('m4', 'a reply'))
        })
        expect(outcome).toBe(DB_WRITE_TARGET_CHANGED_MESSAGE)
        expect(write).not.toHaveBeenCalled()
    })

    it('is refused when its chat moved and another chat with the same content took the slot', async () => {
        const db = makeDb()
        const { outcome, write } = await writeThroughDialog(db, openChat, () => {
            const moved = db.characters[0].chats[0]
            db.characters[0].chats.unshift({ ...structuredClone(moved), id: 'a0' })
        })
        expect(outcome).toBe(DB_WRITE_TARGET_CHANGED_MESSAGE)
        expect(write).not.toHaveBeenCalled()
    })

    it('is refused when its character moved to another index', async () => {
        const db = makeDb()
        const { outcome } = await writeThroughDialog(db, openChat, () => {
            db.characters.reverse()
        })
        expect(outcome).toBe(DB_WRITE_TARGET_CHANGED_MESSAGE)
    })

    it('is refused when its chat vanished', async () => {
        const db = makeDb()
        const { outcome } = await writeThroughDialog(db, { kind: 'chat', characterIndex: 0, chatIndex: 1 }, () => {
            db.characters[0].chats.splice(1, 1)
        })
        expect(outcome).toBe(DB_WRITE_TARGET_CHANGED_MESSAGE)
    })

    it('covers every chat of the character for character writes, and a switch of the selected character', async () => {
        const byId: DbWriteTarget = { kind: 'characterById', charId: 0 }
        expect((await writeThroughDialog(makeDb(), byId, () => {})).outcome).toBe('applied')

        let db = makeDb()
        expect((await writeThroughDialog(db, byId, () => {
            db.characters[0].chats[1].message[0].data = 'edited'
        })).outcome).toBe(DB_WRITE_TARGET_CHANGED_MESSAGE)

        db = makeDb()
        expect((await writeThroughDialog(db, byId, () => {
            db.characters[0].chats.push(chat('a3'))
        })).outcome).toBe(DB_WRITE_TARGET_CHANGED_MESSAGE)

        // setChar writes to whichever character is selected when it runs.
        db = makeDb()
        let selected = 0
        const write = vi.fn()
        const answer = deferred<PluginPermissionDecision>()
        const run = runGuardedDbWrite({
            answersWithoutDialog: false,
            describeTarget: () => describeDbWriteTarget(db.characters, { kind: 'characterById', charId: selected }),
            decide: () => answer.promise,
            write,
        })
        selected = 1
        answer.resolve({ granted: true, waited: true })
        await expect(run).rejects.toThrow(DB_WRITE_TARGET_CHANGED_MESSAGE)
        expect(write).not.toHaveBeenCalled()

        db = makeDb()
        expect((await writeThroughDialog(db, { kind: 'characterAtIndex', characterIndex: 1 }, () => {
            db.characters.unshift({ chaId: 'carol', chats: [] })
        })).outcome).toBe(DB_WRITE_TARGET_CHANGED_MESSAGE)
    })

    it('covers every chat for whole-database writes that carry characters, and nothing otherwise', async () => {
        const withCharacters = databaseWriteTarget({ characters: [], temperature: 1 })
        const withoutCharacters = databaseWriteTarget({ temperature: 1 })
        expect(withCharacters).toEqual({ kind: 'allCharacters' })
        expect(withoutCharacters).toEqual({ kind: 'none' })
        expect(databaseWriteTarget(null)).toEqual({ kind: 'none' })

        expect((await writeThroughDialog(makeDb(), withCharacters, () => {})).outcome).toBe('applied')
        let db = makeDb()
        expect((await writeThroughDialog(db, withCharacters, () => {
            db.characters[1].chats[0].message[0].data = 'edited'
        })).outcome).toBe(DB_WRITE_TARGET_CHANGED_MESSAGE)
        db = makeDb()
        expect((await writeThroughDialog(db, withCharacters, () => {
            db.characters.push({ chaId: 'new', chats: [] })
        })).outcome).toBe(DB_WRITE_TARGET_CHANGED_MESSAGE)

        db = makeDb()
        expect((await writeThroughDialog(db, withoutCharacters, () => {
            db.characters[0].chats[0].message.push(message('m4', 'reply'))
        })).outcome).toBe('applied')
    })

    it('declining returns quietly without writing', async () => {
        const db = makeDb()
        const { outcome, write, onTargetChanged } = await writeThroughDialog(db, openChat, () => {
            db.characters[0].chats[0].message.push(message('m4', 'reply'))
        }, { granted: false, waited: true })
        expect(outcome).toBe('applied')
        expect(write).not.toHaveBeenCalled()
        expect(onTargetChanged).not.toHaveBeenCalled()
    })

    it('compares nothing when no dialog was shown, so a granted plugin writing during a reply is applied', async () => {
        const db = makeDb()
        const describeTarget = vi.fn(() => describeDbWriteTarget(db.characters, openChat))
        const write = vi.fn()
        const run = runGuardedDbWrite({
            answersWithoutDialog: true,
            describeTarget,
            decide: async () => {
                db.characters[0].chats[0].message[0].data += ' streaming'
                return { granted: true, waited: false }
            },
            write,
        })
        await run
        expect(write).toHaveBeenCalledOnce()
        expect(describeTarget).not.toHaveBeenCalled()
    })

    it('fingerprints at the call, before the first await', async () => {
        const db = makeDb()
        const write = vi.fn()
        const run = runGuardedDbWrite({
            answersWithoutDialog: false,
            describeTarget: () => describeDbWriteTarget(db.characters, openChat),
            decide: async () => ({ granted: true, waited: true }),
            write,
        })
        // Changed right after the call, while the decision is still pending.
        db.characters[0].chats[0].message[0].data = 'changed'
        await expect(run).rejects.toThrow(DB_WRITE_TARGET_CHANGED_MESSAGE)
    })

    it('refuses a write whose stored answer was withdrawn before its decision, with nothing to compare', async () => {
        const write = vi.fn()
        await expect(runGuardedDbWrite({
            answersWithoutDialog: true,
            describeTarget: () => 'x',
            decide: async () => ({ granted: true, waited: true }),
            write,
        })).rejects.toThrow(DB_WRITE_TARGET_CHANGED_MESSAGE)
        expect(write).not.toHaveBeenCalled()
    })

    it('ignores message ids minted while loading but not the chat identity', () => {
        const a = makeDb()
        const b = makeDb()
        b.characters[0].chats[0].message[0].chatId = 'reminted'
        expect(describeDbWriteTarget(a.characters, openChat)).toBe(describeDbWriteTarget(b.characters, openChat))
        b.characters[0].chats[0].id = 'other'
        expect(describeDbWriteTarget(a.characters, openChat)).not.toBe(describeDbWriteTarget(b.characters, openChat))
    })
})

describe('the dbWrite guard on the real permission manager', () => {
    function manager() {
        let state: any = null
        return createPluginPermissionManager({
            readState: async () => state && structuredClone(state),
            writeState: async (next) => { state = structuredClone(next) },
            removeState: async () => { state = null },
            getPluginScript: () => 'script',
            hashPluginScript: async (script) => `hash:${script ?? ''}`,
        })
    }

    async function guardedWrite(permissions: ReturnType<typeof manager>, db: ReturnType<typeof makeDb>, ask: () => Promise<boolean>) {
        const write = vi.fn()
        const run = runGuardedDbWrite({
            answersWithoutDialog: permissions.answersWithoutDialog('Plug', 'dbWrite', 'periodically'),
            describeTarget: () => describeDbWriteTarget(db.characters, { kind: 'chat', characterIndex: 0, chatIndex: 0 }),
            decide: () => permissions.getPermissionDecision('Plug', 'dbWrite', 'periodically', ask),
            write,
        })
        return { run, write }
    }

    it('applies the asking write when nothing changed, refuses it when a reply arrived, and never compares once allowed', async () => {
        const permissions = manager()
        const db = makeDb()
        const answer = deferred<boolean>()
        let asked = 0
        const ask = () => { asked++; return answer.promise }

        // Two writes queued behind one dialog; a reply arrives between them.
        const first = await guardedWrite(permissions, db, ask)
        db.characters[0].chats[0].message.push(message('m4', 'reply streamed in'))
        const second = await guardedWrite(permissions, db, ask)
        await vi.waitFor(() => expect(asked).toBe(1))
        answer.resolve(true)

        await expect(first.run).rejects.toThrow(DB_WRITE_TARGET_CHANGED_MESSAGE)
        await second.run
        expect(first.write).not.toHaveBeenCalled()
        expect(second.write).toHaveBeenCalledOnce()

        const third = await guardedWrite(permissions, db, ask)
        db.characters[0].chats[0].message.push(message('m5', 'another reply'))
        await third.run
        expect(third.write).toHaveBeenCalledOnce()
        expect(asked).toBe(1)
    })
})
