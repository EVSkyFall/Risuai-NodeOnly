import { requeueChatSave } from 'src/ts/globalApi.svelte'
import type { Chat } from 'src/ts/storage/database.svelte'
import { saveChatToServerStrict } from 'src/ts/storage/chatStorage'
import type { JobClaimHandle } from './jobFetch'
import { clearPendingSend } from './pendingSends'
import { finishReroll } from './rerollRecovery'

export interface MainJobCompletionContext {
    generationId: string
    chatId: string
    handles: JobClaimHandle[]
    locate: () => { chaId: string, chatIndex: number, chat: Chat } | undefined
}

export async function saveMainJobInput(context: MainJobCompletionContext): Promise<void> {
    const target = context.locate()
    if (!target || target.chat._placeholder || (!target.chat.pendingReroll && target.chat.message.at(-1)?.role !== 'user')) return
    try {
        await saveChatToServerStrict(target.chaId, target.chatIndex, context.chatId, target.chat)
    } catch (error) {
        console.warn('[ModelJob] Could not persist input before generation', error)
        requeueChatSave(target.chaId, context.chatId)
    }
}

export async function prepareMainJobContinuation(context: MainJobCompletionContext): Promise<void> {
    const target = context.locate()
    const message = target?.chat.message.find((m) => m.generationInfo?.generationId === context.generationId)
    if (!target || !message) throw new Error('Continuation message is unavailable')
    message.generationInfo.completed = false
    message.generationInfo.continuePrefix = message.data
    // The target slot and prefix must survive a crash even before the first
    // streamed partial save, otherwise the new generation looks like an insert.
    await saveChatToServerStrict(target.chaId, target.chatIndex, context.chatId, target.chat)
}

/** One send owns these handles, including transport retries of that send. */
export function createMainJobCompletion(context: MainJobCompletionContext): (deliveredError?: boolean, continuing?: boolean) => Promise<boolean> {
    let completion: Promise<boolean> | undefined
    return (deliveredError = false, continuing = false) => completion ??= (async () => {
        // A disconnected continuation still needs the saved prefix on recovery.
        if (deliveredError && !context.handles.every(handle => handle.terminal)) return false
        const target = context.locate()
        const message = target?.chat.message.find((m) => m.generationInfo?.generationId === context.generationId)
        if (target && !continuing) finishReroll(target.chat, context.generationId, !deliveredError)
        if (message?.generationInfo) {
            // Postprocessing completion applies to direct/fallback sends too.
            // Only a strict ACK proves durability when concluding recovery.
            message.generationInfo.completed = true
            delete message.generationInfo.continuePrefix
        }
        if (context.handles.length === 0) {
            return clearPendingSend(context.chatId, context.generationId)
        }
        // A rendered admission error may have no assistant message at all.
        // Claim only confirmed terminal jobs, never a disconnected live stream.
        if (!target || target.chat._placeholder || (!message && !deliveredError)) return false
        try {
            await saveChatToServerStrict(target.chaId, target.chatIndex, context.chatId, target.chat)
        } catch {
            requeueChatSave(target.chaId, context.chatId)
            for (const handle of context.handles) {
                if (await handle.ownsClaim()) await handle.release()
            }
            return false
        }
        if (!(continuing && target.chat.pendingReroll) && !await clearPendingSend(context.chatId, context.generationId)) return false
        const claims = await Promise.all(context.handles.map((handle) => handle.claim()))
        return claims.every(Boolean)
    })()
}
