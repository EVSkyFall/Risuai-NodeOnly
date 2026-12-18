<script lang="ts">
    import { onMount } from 'svelte'
    import { ExternalLinkIcon, RefreshCwIcon } from '@lucide/svelte'
    import { language } from 'src/lang'
    import { alertNormal } from 'src/ts/alert'
    import { chatGPTFetch, checkChatGPTResponse } from 'src/ts/preset/adapter/chatgpt'
    import type { ModelPreset } from 'src/ts/preset/types'

    type Account = { id: string, email?: string, connected: boolean, sharing: boolean }
    type Model = { slug: string, name: string }

    let { preset, onAccount }: {
        preset: Pick<ModelPreset,'userValues'>
        onAccount?: (id: string) => void
    } = $props()
    const t = $derived(language.chatGPTPlan)
    let accounts = $state<Account[]>([])
    let models = $state<Model[]>([])
    const selected = $derived(String(preset.userValues.chatGPTConnection ?? ''))
    const current = $derived(accounts.find(a => a.id === selected))
    const model = $derived(String(preset.userValues.modelId ?? ''))
    let login = $state<AbortController>()
    let authUrl = $state('')
    let callback = $state('')
    let error = $state('')
    let loading = $state(false)
    let ready = $state(false)
    let modelRequest: AbortController
    const page = new AbortController()
    $effect(() => { onAccount?.(current?.sharing ? current.id : '') })

    onMount(() => {
        void loadAccounts()
        return () => {
            page.abort()
            login?.abort()
            modelRequest?.abort()
        }
    })

    async function post(action: string, args = {}, signal = page.signal) {
        const response = await chatGPTFetch(action, { method: 'POST', body: JSON.stringify(args), signal })
        await checkChatGPTResponse(response)
        return response
    }

    function report(err: unknown) {
        if (!page.signal.aborted) error = err instanceof Error ? err.message : String(err)
    }

    async function loadAccounts() {
        error = ''
        try {
            accounts = await (await post('accounts')).json()
            ready = true
            if (current?.sharing) await loadModels(current.id)
        } catch (err) { report(err) }
    }

    async function loadModels(id: string) {
        modelRequest?.abort()
        const request = modelRequest = new AbortController()
        loading = true
        error = ''
        try {
            const list = await (await post('models', { id }, request.signal)).json()
            if (!request.signal.aborted && selected === id) models = list
        } catch (err) {
            if (!request.signal.aborted) report(err)
        } finally {
            if (request === modelRequest) loading = false
        }
    }

    function choose(id: string) {
        error = ''
        models = []
        modelRequest?.abort()
        if (onAccount && selected !== id) preset.userValues.modelId = ''
        preset.userValues.chatGPTConnection = id
        if (accounts.find(a => a.id === id)?.sharing) void loadModels(id)
    }

    async function signIn(id?: string) {
        const popup = window.open('about:blank', '_blank')
        if (popup) popup.opener = null
        const controller = new AbortController()
        login = controller
        error = authUrl = callback = ''
        let attempt: string | undefined
        try {
            const start = await (await post('login', { id }, controller.signal)).json()
            attempt = start.attempt
            authUrl = start.url
            if (popup && !popup.closed) popup.location.replace(authUrl)
            const result = await (await post('wait', { attempt }, controller.signal)).json()
            if (controller.signal.aborted) return
            const account: Account = result.account
            accounts = [...accounts.filter(a => a.id !== account.id), account]
            ready = true
            choose(account.id)
            if (result.welcome && !onAccount) alertNormal(t.welcome)
        } catch (err) {
            if (attempt) void post('cancel', { attempt }, new AbortController().signal).catch(report)
            if (!controller.signal.aborted) report(err)
        } finally {
            popup?.close()
            if (login === controller) {
                login = undefined
                authUrl = callback = ''
            }
        }
    }

    async function finishRemote() {
        error = ''
        try { await post('callback', { url: callback.trim() }) }
        catch (err) { report(err) }
    }

    async function signOut(id: string) {
        error = ''
        modelRequest?.abort()
        try {
            const { revoked } = await (await post('disconnect', { id })).json()
            if (!revoked) error = t.revokeFailed
            accounts = accounts.map(a => a.id === id ? { ...a, connected: false, sharing: false } : a)
            if (selected === id) models = []
        } catch (err) { report(err) }
    }
</script>

<section class="rounded-lg border border-darkborderc bg-darkbg/40 p-4 mb-4 flex flex-col gap-3 text-sm text-textcolor">
    <div class="flex flex-wrap items-center justify-between gap-2">
        <strong>{current?.sharing ? t.connected : t.account}</strong>
        <a class="inline-flex items-center gap-1 text-xs text-textcolor2 hover:text-textcolor hover:underline" href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">
            {t.manage} <ExternalLinkIcon size={13} />
        </a>
    </div>
    {#if accounts.length}
        <div class="flex flex-wrap items-center gap-2">
            <select class="min-w-0 flex-1 bg-darkbg border border-darkborderc rounded-md p-2" aria-label={t.account}
                value={current?.id ?? ''} onchange={e => choose(e.currentTarget.value)}>
                <option disabled value="">{t.account}</option>
                {#each accounts as a}
                    <option value={a.id}>{a.email ?? 'ChatGPT'} · {a.id.slice(0, 6)}{a.connected ? '' : ' · ' + t.disconnected}</option>
                {/each}
            </select>
            {#if !login}
                <button class="action" onclick={() => signIn()}>{t.add}</button>
                {#if current?.connected}
                    <button class="action" onclick={() => signOut(selected)}>{t.signOut}</button>
                {/if}
            {/if}
        </div>
    {/if}
    {#if login}
        <p role="status">{t.pending}</p>
        <div class="flex gap-4 items-center flex-wrap">
            {#if authUrl}
                <a href={authUrl} target="_blank" rel="noreferrer" class="underline">{t.reopen}</a>
            {/if}
            <button class="action" onclick={() => login?.abort()}>{t.cancel}</button>
        </div>
        {#if authUrl}
            <details>
                <summary class="text-textcolor2 cursor-pointer">{t.remote}</summary>
                <p class="my-2">{t.paste}</p>
                <div class="flex items-center gap-2">
                    <input type="password" autocomplete="off" aria-label={t.paste} bind:value={callback} class="bg-darkbg border border-darkborderc p-2 rounded-md flex-1 min-w-0" />
                    <button class="action" onclick={finishRemote}>{t.submit}</button>
                </div>
            </details>
        {/if}
    {:else if ready && !current?.sharing}
        <button class="bg-black text-white px-4 py-2.5 rounded-lg font-medium cursor-pointer hover:bg-neutral-800"
            onclick={() => signIn(current?.id)}>
            {current?.connected ? t.connect : current ? t.reconnect : t.signIn}
        </button>
    {/if}
    {#if current?.sharing}
        <div class="flex items-center gap-2">
            <select class="min-w-0 flex-1 bg-darkbg border border-darkborderc rounded-md p-2" aria-label={t.choose} value={model}
                onchange={e => preset.userValues.modelId = e.currentTarget.value}>
                <option value="" disabled>{t.choose}</option>
                {#if model && !models.some(m => m.slug === model)}
                    <option value={model}>{model}</option>
                {/if}
                {#each models as entry}
                    <option value={entry.slug}>{entry.name}</option>
                {/each}
            </select>
            <button class="action" title={t.refresh} aria-label={t.refresh} onclick={() => loadModels(selected)}>
                <RefreshCwIcon size={16} class={loading ? 'animate-spin' : ''} />
            </button>
        </div>
        <details open={!loading && models.length === 0}>
            <summary class="text-textcolor2 cursor-pointer text-xs">{t.modelId}</summary>
            <input class="mt-2 w-full rounded-md p-2 bg-darkbg border border-darkborderc" value={model} aria-label={t.modelId}
                oninput={e => preset.userValues.modelId = e.currentTarget.value.trim()} />
        </details>
        {#if !login}
            <button class="action self-start" onclick={() => signIn(selected)}>{t.reconnect}</button>
        {/if}
    {/if}
    {#if error}
        <div role="alert" class="text-red-400 break-words">{error}</div>
        {#if !ready}<button class="action" onclick={loadAccounts}>{t.retry}</button>{/if}
    {/if}
</section>

<style>
    .action { cursor: pointer; color: inherit; border: 1px solid var(--darkborderc); border-radius: 0.4rem; padding: .45rem .65rem; }
    .action:hover { background: color-mix(in srgb, currentColor 10%, transparent); }
</style>
