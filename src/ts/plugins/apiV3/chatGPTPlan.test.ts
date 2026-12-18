import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { tick } from 'svelte'
import { makeChatGPTPlanApi } from './chatGPTPlan'

const { stored, send } = vi.hoisted(() => ({
    stored: new Map<string,unknown>(),
    send: vi.fn<(action:string, options:RequestInit) => Promise<Response>>(),
}))
vi.mock('src/ts/platform', () => ({ isNodeServer: true }))
vi.mock('src/ts/alert', () => ({ alertNormal: vi.fn() }))
vi.mock('src/lang', () => ({ language: {chatGPTPlan: {
    account:'Account', choose:'Choose', cancel:'Cancel', modelId:'Model ID', manage:'Usage'
}} }))
vi.mock('src/ts/storage/persistentKv', () => ({
    readPersistentJson: async (key:string) => stored.get(key),
    writePersistentJson: async (key:string, value:unknown) => stored.set(key,value),
    removePersistentKey: async (key:string) => stored.delete(key),
}))
vi.mock('src/ts/preset/adapter/chatgpt', () => ({
    chatGPTFetch: send,
    checkChatGPTResponse: async (r:Response) => {if (!r.ok) throw Error(r.statusText)},
}))

await import('src/lib/Setting/Pages/Model/ChatGPTPlanDialog.svelte')
const cleanup: Array<()=>void> = []
const permission=vi.fn(async()=>true)
const api=(installId='first')=>makeChatGPTPlanApi({name:'Sample',installId}, permission, fn=>cleanup.push(fn))
const generate={action:'generate' as const, account:'test-account',model:'sample-b',effort:'low',messages:[{role:'user',content:'text'}]}
const selector=(label:string)=>document.querySelector<HTMLSelectElement>('dialog select[aria-label="'+label+'"]')
const ok=()=>document.querySelector<HTMLButtonElement>('dialog footer button:last-child')!
const set=async (sel:HTMLSelectElement,value:string)=>{
    sel.value=value
    sel.dispatchEvent(new Event('change',{bubbles:true}))
    await tick()
}
beforeEach(()=>{
    stored.clear()
    permission.mockClear()
    send.mockReset()
    send.mockImplementation(async (action,opts)=>{
        if (action==='accounts') return Response.json([
            {id:'test-account',email:'user@example.invalid',connected:true,sharing:true},
            {id:'other-account',connected:true,sharing:true},
        ])
        if (action==='models') return Response.json([{slug:'sample-a',name:'A'},{slug:'sample-b',name:'B'}])
        expect(action).toBe('plugin-response')
        const {action:_,...data}=generate
        expect(JSON.parse(String(opts.body))).toEqual(data)
        return Response.json({ok:true,text:'response'})
    })
})
afterEach(()=>{
    for(const dispose of cleanup.splice(0))dispose()
    document.body.replaceChildren()
})

it('opens the host dialog, binds only the chosen account and exposes no identifying text to the guest',async()=>{
    const plan=api()
    expect(await plan({action:'capabilities'})).toEqual({provider:'chatgpt',supported:true})
    expect(permission).not.toHaveBeenCalled()
    expect(await plan(generate)).toMatchObject({ok:false,status:401})
    expect(send).not.toHaveBeenCalled()
    const choosing=plan({action:'choose'})
    await vi.waitFor(()=>expect(selector('Account')).toBeTruthy())
    expect(ok().disabled).toBe(true)
    expect(document.querySelector('dialog')!.textContent).toContain('user@example.invalid')
    await set(selector('Account')!,generate.account)
    await vi.waitFor(()=>expect(selector('Choose')?.options.length).toBe(3))
    await set(selector('Choose')!,generate.model)
    expect(ok().disabled).toBe(false)
    await set(selector('Account')!,'other-account')
    expect(ok().disabled).toBe(true)
    await set(selector('Account')!,generate.account)
    await vi.waitFor(()=>expect(selector('Choose')?.options.length).toBe(3))
    await set(selector('Choose')!,generate.model)
    ok().click()
    expect(await choosing).toEqual({ok:true,account:generate.account,model:generate.model})
    expect([...stored.values()]).toEqual([{account:generate.account}])
    expect(await api('other')(generate)).toMatchObject({ok:false,status:401})
    expect(await plan({...generate,account:'other-account'})).toMatchObject({ok:false,status:401})
    expect(await api()(generate)).toEqual({ok:true,text:'response'})
    expect(await plan({action:'models',account:generate.account})).toMatchObject({ok:true,models:[{slug:'sample-a'},{slug:'sample-b'}]})
    await plan({action:'disconnect',account:generate.account})
    expect(await api()(generate)).toMatchObject({ok:false,status:401})
    expect(stored.size).toBe(0)
})

it('keeps the picker cancellable and does not choose a billing route on permission denial or unload',async()=>{
    const plan=api()
    permission.mockResolvedValueOnce(false)
    expect(await plan({action:'choose'})).toMatchObject({ok:false,status:403})
    expect(send).not.toHaveBeenCalled()
    const choosing=plan({action:'choose'})
    await vi.waitFor(()=>expect(selector('Account')).toBeTruthy())
    document.querySelector<HTMLButtonElement>('dialog footer button')!.click()
    expect(await choosing).toEqual({ok:false,cancelled:true})
    const pending=plan({action:'choose'})
    await vi.waitFor(()=>expect(selector('Account')).toBeTruthy())
    cleanup[0]()
    expect(await pending).toEqual({ok:false,cancelled:true})
    expect(stored.size).toBe(0)
})
