<script lang="ts">
    import { onMount, untrack } from 'svelte'
    import { language } from 'src/lang'
    import ChatGPTAccount from './ChatGPTAccount.svelte'

    type Choice = { account: string, model: string }
    let { pluginName, initial, done }: {
        pluginName:string, initial:Choice, done:(choice: Choice | null) => void
    } = $props()
    let dialog: HTMLDialogElement
    const preset = $state(untrack(() => ({ userValues: { chatGPTConnection: initial.account, modelId: initial.model } })))
    let account = $state('')
    const model = $derived(String(preset.userValues.modelId || '').trim())
    const t = $derived(language.chatGPTPlan)
    onMount(() => {
        dialog.showModal()
        return () => dialog.close()
    })
</script>

<dialog bind:this={dialog} oncancel={(e)=>{e.preventDefault(); done(null)}} aria-label={t.account}
    class="bg-background text-textcolor rounded-xl p-5 m-auto">
    <h2 class="font-bold text-lg mb-3">{pluginName} · {t.account}</h2>
    <ChatGPTAccount {preset} onAccount={id=>{account=id}} />
    <footer>
        <button onclick={()=>done(null)}>{t.cancel}</button>
        <button class="bg-blue-600 text-white" disabled={!account || !model} onclick={()=>done({account,model})}>
            {t.choose}
        </button>
    </footer>
</dialog>

<style>
    dialog { width: min(500px, calc(100vw - 24px)); max-height: 90dvh; overflow: auto; border: 1px solid var(--darkborderc); }
    dialog::backdrop { background: rgb(0 0 0 / 55%); }
    footer { display:flex; flex-wrap:wrap; gap:10px; justify-content:flex-end; }
    button { padding:9px 15px; border-radius:8px; border:1px solid var(--darkborderc); cursor:pointer; }
    button:disabled { opacity:.45; }
</style>
