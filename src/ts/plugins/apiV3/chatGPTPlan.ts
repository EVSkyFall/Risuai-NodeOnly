import { mount, unmount } from 'svelte'
import { isNodeServer } from 'src/ts/platform'
import { chatGPTFetch } from 'src/ts/preset/adapter/chatgpt'
import { readPersistentJson, writePersistentJson, removePersistentKey } from 'src/ts/storage/persistentKv'

interface Choice { account: string, model: string }
type Options = Partial<Choice> & {
    action: 'capabilities' | 'choose' | 'models' | 'generate' | 'disconnect' | 'usage'
    messages?: unknown[]
    effort?: string
}

async function choose(pluginName: string, initial: Choice, signal: AbortSignal) {
    const Dialog = (await import('src/lib/Setting/Pages/Model/ChatGPTPlanDialog.svelte')).default
    return new Promise<Choice | null>(resolve => {
        if (signal.aborted) return resolve(null)
        const done = (value: Choice | null) => {
            signal.removeEventListener('abort', cancel)
            void unmount(handle)
            resolve(value)
        }
        const cancel = () => done(null)
        const handle = mount(Dialog, { target: document.body, props: { pluginName, initial, done } })
        signal.addEventListener('abort', cancel, { once: true })
    })
}

export function makeChatGPTPlanApi(
    plugin: { name: string, installId?: string },
    permission: () => Promise<boolean>,
    onUnload: (cleanup: () => void) => unknown,
) {
    const controller = new AbortController()
    const { signal } = controller
    onUnload(() => controller.abort())
    // The existing provider permission controls model access. Only the host's account
    // picker can bind this installation to a particular registration.
    const key = (id: string) => 'cache/plugin-permissions/chatgpt-' + encodeURIComponent(plugin.installId || plugin.name)
        + '-' + encodeURIComponent(id) + '.json'
    return async (input: Options) => {
        if (input?.action === 'capabilities') return { supported: isNodeServer, provider: 'chatgpt' }
        if (!isNodeServer) return { ok: false, message: 'ChatGPT · NodeOnly 서버 연결이 필요해요.' }
        if (input?.action === 'usage') {
            window.open('https://chatgpt.com/settings/usage','_blank','noopener,noreferrer')
            return { ok: true }
        }
        if (!await permission() || signal.aborted)
            return { ok: false, status: 403, message: 'ChatGPT · 플러그인 공급자 권한을 확인해 주세요.' }
        const account = String(input.account || '')
        if (input.action === 'choose') {
            const result = await choose(plugin.name, { account, model: String(input.model || '') }, signal)
            if (!result || signal.aborted) return { ok: false, cancelled: true }
            await writePersistentJson(key(result.account), { account: result.account })
            return { ok: true, ...result }
        }
        if (input.action === 'disconnect') {
            if (account) await removePersistentKey(key(account))
            return { ok: true }
        }
        if (!account || (await readPersistentJson<{ account: string }>(key(account)))?.account !== account)
            return { ok: false, status: 401, message: 'ChatGPT 계정과 모델을 선택해 주세요.' }
        const models = input.action === 'models'
        if (!models && input.action !== 'generate') return { ok: false, message: 'Unknown ChatGPT operation.' }
        const data = models ? { id: account } : {
            account, model: input.model, messages: input.messages, effort: input.effort,
        }
        try {
            const response = await chatGPTFetch(models ? 'models' : 'plugin-response', {
                method: 'POST', body: JSON.stringify(data), signal,
            })
            const result = await response.json().catch(() => null)
            if (!response.ok || !result) {
                return { ok: false, status: response.status, message: result?.error?.message || result?.error || 'ChatGPT HTTP ' + response.status,
                    uncertain: !models && (response.ok || response.status >= 500 || response.status === 408) }
            }
            return models ? { ok: true, models: result } : result
        } catch {
            return { ok: false, message: 'ChatGPT · 본체 연결이 끊어졌어요.', uncertain: !models }
        }
    }
}
