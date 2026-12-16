import type { Chat, Message } from 'src/ts/storage/database.svelte'
import type { JobClaimHandle } from './jobFetch'

export interface RerollAttempt {
    tail: Message[]
    job?: JobClaimHandle
}

// Reroll removes the previous reply and trailing comments from the working
// prompt. Keep them with the chat until its replacement is durable.
export function stageReroll(chat: Chat, generationId: string, tail: Message[]) {
    if (tail.length) chat.pendingReroll = { generationId, tail, after: chat.message.at(-1)?.chatId }
}

export function finishReroll(chat: Chat, generationId: string | undefined, success: boolean): boolean {
    const pending = chat.pendingReroll
    if (!pending || !generationId || pending.generationId !== generationId) return false
    const messages = chat.message
    const index = messages.findIndex(m => m.generationInfo?.generationId === generationId || m.chatId === generationId)
    const reply = messages[index]
    const saved = pending.tail
    let prev = saved.length - 1
    while (prev >= 0 && (saved[prev].isComment || saved[prev].disabled)) prev--
    if (success && reply && prev >= 0) {
        const original = saved[prev]
        reply.swipes = [...(original.swipes ?? [original.data]), reply.data]
        reply.swipeId = reply.swipes.length - 1
        const comments = saved.slice(prev + 1).filter(m => !messages.some(item => item.chatId === m.chatId))
        messages.splice(index + 1, 0, ...comments)
    } else {
        const anchor = pending.after ? messages.findIndex(m => m.chatId === pending.after) : -1
        const at = reply ? index : anchor >= 0 ? anchor + 1 : messages.length
        const missing = saved.filter(m => !m.chatId || !messages.some(item => item.chatId === m.chatId))
        messages.splice(at, reply ? 1 : 0, ...missing)
    }
    delete chat.pendingReroll
    return true
}
