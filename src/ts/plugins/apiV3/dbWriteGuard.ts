// The dbWrite write that had to wait for the permission dialog (owner,
// 2026-12-13: "적용, 단 그사이 채팅이 바뀌었으면 거절"). The plugin built its data
// before the dialog, and a reply may have streamed in or a message been edited
// while the user was asked. So, only when a dialog may come, the chats the
// write would replace are fingerprinted at the call, and again after Allow;
// any difference, or a target that moved or vanished, refuses that one write.
// With no dialog nothing is compared, so a granted plugin writing while a
// reply streams is never refused.
import { chatContentFingerprint } from '../../storage/chatFingerprint'
import type { PluginPermissionDecision } from './pluginPermissionState'

export const DB_WRITE_TARGET_CHANGED_MESSAGE = 'dbWrite permission was granted, but this write was not applied: '
    + 'the chat it would replace changed while the user was asked. Read the data again and retry.'

type ChatLike = { id?: string } | null | undefined
type CharacterLike = { chaId?: string, chats?: ChatLike[] } | null | undefined
export type CharacterList = Record<string, CharacterLike> | CharacterLike[] | null | undefined

/** What a database write would replace, resolved the way the write resolves it. */
export type DbWriteTarget =
    /** setChatToIndex: Object.keys(characters)[characterIndex], then chats[chatIndex]. */
    | { kind: 'chat', characterIndex: number, chatIndex: number }
    /** setCharacterToIndex: Object.keys(characters)[characterIndex]. */
    | { kind: 'characterAtIndex', characterIndex: number }
    /** setChar / setCharacter: characters[selectedCharID]. */
    | { kind: 'characterById', charId: number }
    /** setDatabase / setDatabaseLite with a `characters` key: every character. */
    | { kind: 'allCharacters' }
    /** A write that replaces no chat. */
    | { kind: 'none' }

const MISSING = '\u0000'

// Identity first (chat id, character chaId), then content: the same text in a
// different chat, or another chat now at the target's position, never matches.
const chatPrint = (chat: ChatLike) => chat
    ? `${JSON.stringify(chat.id ?? null)}:${chatContentFingerprint(chat)}`
    : MISSING

const characterPrint = (character: CharacterLike) => character
    ? `${JSON.stringify(character.chaId ?? null)}[${(Array.isArray(character.chats) ? character.chats : []).map(chatPrint).join(',')}]`
    : MISSING

const characterAtIndex = (characters: CharacterList, index: number): CharacterLike => {
    if (!characters) return undefined
    const charId = Object.keys(characters)[index]
    return charId === undefined ? undefined : (characters as Record<string, CharacterLike>)[charId]
}

export function describeDbWriteTarget(characters: CharacterList, target: DbWriteTarget): string {
    switch (target.kind) {
        case 'chat': {
            const character = characterAtIndex(characters, target.characterIndex)
            if (!character) return MISSING
            const chat = Array.isArray(character.chats) ? character.chats[target.chatIndex] : undefined
            return `${JSON.stringify(character.chaId ?? null)}/${chatPrint(chat)}`
        }
        case 'characterAtIndex':
            return characterPrint(characterAtIndex(characters, target.characterIndex))
        case 'characterById':
            return characterPrint(characters ? (characters as Record<string, CharacterLike>)[target.charId] : undefined)
        case 'allCharacters':
            return characters ? Object.keys(characters).map(key => characterPrint((characters as Record<string, CharacterLike>)[key])).join(';') : MISSING
        case 'none':
            return ''
    }
}

/** The chats setDatabase / setDatabaseLite replace: all of them when the payload carries `characters`. */
export const databaseWriteTarget = (newDb: unknown): DbWriteTarget =>
    newDb && typeof newDb === 'object' && Object.hasOwn(newDb, 'characters')
        ? { kind: 'allCharacters' }
        : { kind: 'none' }

export type GuardedDbWrite = {
    /** Must be read synchronously at the call (see answersWithoutDialog). */
    answersWithoutDialog: boolean
    /** Renders the current target; called at the call and again after a dialog. */
    describeTarget: () => string
    decide: () => Promise<PluginPermissionDecision>
    write: () => unknown
    /** Runs just before a write is refused because its target changed. */
    onTargetChanged?: () => void
}

/**
 * Runs one dbWrite-gated write. Declining returns quietly without writing.
 * After a dialog, the comparison and the start of the write run in one
 * synchronous stretch, so nothing can change the target in between.
 */
export async function runGuardedDbWrite(guarded: GuardedDbWrite): Promise<void> {
    const before = guarded.answersWithoutDialog ? null : guarded.describeTarget()
    const { granted, waited } = await guarded.decide()
    if (!granted) return
    // `before` is missing only if the stored answer was withdrawn between the
    // call and the decision; nothing then shows the target was unchanged.
    if (waited && (before === null || before !== guarded.describeTarget())) {
        guarded.onTargetChanged?.()
        throw new Error(DB_WRITE_TARGET_CHANGED_MESSAGE)
    }
    await guarded.write()
}
