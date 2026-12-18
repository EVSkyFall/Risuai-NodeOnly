import { expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, webcrypto } from 'node:crypto'

const { makePlanFixture } = require('./fixtures/socialrisu-plan.cjs')
const { createConnector } = require('./socialrisu-connect.cjs')
const { createChatGPTAuth } = require('./chatgpt-auth.cjs')
const { generatePlanResponse } = require('./chatgpt-plan.cjs')

const request = { model: 'sample-a', effort: 'low', messages: [
    { role: 'system', content: 'private rule' }, { role: 'user', content: [
        { type: 'text', text: 'test' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ] },
] }
it('local OAuth, pairing, model catalog and authenticated round trip with no leaked credentials', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sr-connector-'))
    const { state, fetchImpl, callback } = makePlanFixture()
    const app = createConnector({ directory, fetchImpl, launch: () => {} })
    const url = await app.listen()
    const post = (action: string, extra = {}, origin = url) => fetch(url + '/admin', {
        method: 'POST', body: JSON.stringify({ action, ...extra }), headers: { Origin: origin, 'X-SocialRisu': 'connect' },
    })
    try {
        expect((await post('pair', {}, 'https://example.invalid')).status).toBe(403)
        const { attempt, url: authUrl } = await (await post('login')).json()
        const query = new URL(authUrl).searchParams
        expect(query.get('agent_name_hint')).toBe('SocialRisu Connect')
        expect(query.get('client_id')).toBe('dynamic_agent_client')
        expect(query.get('scope')).toContain('chatgpt.tokens.use.direct')
        expect((await fetch(callback(authUrl))).ok).toBe(true)
        const result = await (await post('wait', { attempt })).json()
        expect(result.account.sharing).toBe(true)
        expect(JSON.stringify(result)).not.toMatch(/synthetic-secret|renew-first|issued/)
        const account = result.account.id
        const { code } = await (await post('pair')).json()
        const { instance } = await (await fetch(url + '/hello')).json()
        const { subtle } = webcrypto
        const key = await subtle.importKey('raw', Buffer.from(code.split('.')[2], 'base64url'), 'AES-GCM', false, ['encrypt', 'decrypt'])
        const rpc = (body: string) => fetch(url + '/rpc', { method: 'POST', body })
        const call = async (action: string, data = {}) => {
            const iv = randomBytes(12)
            const encrypted = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: Buffer.from('request:' + instance) },
                key, Buffer.from(JSON.stringify({ action, account, ...data })))
            const id = iv.toString('base64url')
            const message = JSON.stringify({ iv: id, data: Buffer.from(encrypted).toString('base64url') })
            const raw = await (await rpc(message)).json()
            expect(JSON.stringify([message, raw])).not.toMatch(/private rule|renew-first|synthetic-secret|example\.invalid/)
            const decrypted = await subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(raw.iv, 'base64url'),
                additionalData: Buffer.from('response:' + instance + ':' + id) }, key, Buffer.from(raw.data, 'base64url'))
            return { value: JSON.parse(Buffer.from(decrypted).toString()), message }
        }
        const list = await call('accounts')
        expect(list.value.accounts).toEqual([{ id: account, connected: true, sharing: true }])
        expect((await call('models')).value.models.map((m:any) => m.slug)).toEqual(['sample-a', 'sample-b'])
        const sent = await call('generate', request)
        expect(sent.value).toMatchObject({ ok: true, text: '답변 완료', usage: { total_tokens: 31 } })
        expect((await rpc(sent.message)).status).toBe(409)
        expect(state.requests).toHaveLength(1)
        expect(state.requests[0]).toEqual({
            model: 'sample-a', store: false, stream: true, reasoning: { effort: 'low' }, input: [
                { role: 'developer', content: 'private rule' },
                { role: 'user', content: [{ type: 'input_text', text: 'test' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] },
            ],
        })
        await post('rotate')
        expect((await rpc(list.message)).status).toBe(403)
        await post('disconnect', { id: account })
        expect(state.revoked).toEqual(['renew-first'])
        const next = await (await post('login', { id: account })).json()
        const again = new URL(next.url).searchParams
        expect(again.get('client_id')).toBe('issued')
        expect(again.get('ext_agent_host_id')).toBe(query.get('ext_agent_host_id'))
        await post('cancel', { attempt: next.attempt })
    } finally {
        app.close()
        rmSync(directory, { recursive: true, force: true })
    }
})

it('serves the private plugin through the authenticated host account and protects ambiguous responses', async () => {
    const directory=mkdtempSync(join(tmpdir(), 'sr-host-'))
    const express=require('express')
    const { createChatGPT }=require('./chatgpt.cjs')
    const { state, fetchImpl, callback }=makePlanFixture()
    const app=express()
    app.use(express.json())
    createChatGPT({directory,fetchImpl}).registerRoutes(app,(req:any,res:any)=>{
        if (req.headers['risu-auth']==='synthetic') return true
        res.sendStatus(401)
        return false
    })
    const server=app.listen(0,'127.0.0.1')
    try {
        await new Promise(resolve=>server.once('listening',resolve))
        const url='http://127.0.0.1:'+server.address().port+'/api/model-preset/chatgpt/'
        const post=(action:string,body={})=>fetch(url+action,{
            method:'POST',headers:{'Content-Type':'application/json','risu-auth':'synthetic'},body:JSON.stringify(body),
        }).then(res=>res.json())
        expect((await fetch(url+'plugin-response',{method:'POST'})).status).toBe(401)
        const start=await post('login')
        expect(new URL(start.url).searchParams.get('agent_name_hint')).toBe('PocketRisu')
        await post('callback',{url:callback(start.url).href})
        const {account:{id:account}}=await post('wait',{attempt:start.attempt})
        const catalog=await post('models',{id:account})
        expect(catalog.map((m:any)=>m.slug)).toEqual(['sample-a','sample-b'])
        const reply=await post('plugin-response',{account,...request})
        expect(reply).toMatchObject({ok:true,text:'답변 완료'})
        expect(JSON.stringify(reply)).not.toMatch(/renew-first|synthetic-secret|tester@example/)
        state.mode='lost'
        expect(await post('plugin-response',{account,...request})).toMatchObject({ok:false,partial:'답변 완료',uncertain:true})
        await post('disconnect',{id:account})
        expect(await post('plugin-response',{account,...request})).toMatchObject({ok:false,status:401})
        expect(state.requests).toHaveLength(2)
    } finally {
        server.closeAllConnections()
        await new Promise(resolve=>server.close(resolve))
        rmSync(directory,{recursive:true,force:true})
    }
})

it('honors plan limits and temporary unavailability even if the HTTP stream started with 200',async()=>{
    const { consumePlanStream }=require('./chatgpt-plan.cjs')
    const decode=(value:unknown)=>consumePlanStream(new Response('data: '+JSON.stringify(value)+'\n\n'))
    expect(await decode({type:'response.failed',response:{error:{code:'subscription_sharing_usage_limit_exceeded'}}}))
        .toMatchObject({status:429,code:'subscription_sharing_usage_limit_exceeded'})
    expect(await decode({type:'error',code:'subscription_sharing_user_unavailable',message:'later'}))
        .toMatchObject({status:503,safeRetry:true})
    expect(await decode({type:'response.incomplete',response:{output:[{type:'message',content:[{text:'partial'}]}]}}))
        .toMatchObject({ok:false,partial:'partial',uncertain:true})
})

it('401 refresh retained, no automatic repeat on ambiguous failure, valid partial text never marked complete', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sr-stream-'))
    try {
        const { state, fetchImpl, callback } = makePlanFixture()
        const auth = createChatGPTAuth({ directory, fetchImpl })
        const signal = new AbortController().signal
        const session = await auth.signIn(null, (url: string) => auth.accept(callback(url)), signal)
        const run = () => generatePlanResponse(auth, { account: session.account.id, ...request }, signal)
        state.once = 401
        expect(await run()).toMatchObject({ ok: true })
        expect(state.tokens).toEqual(['authorization_code', 'refresh_token'])
        expect(state.requests.length).toBe(2)
        for (const status of [408, 502]) {
            state.once = status
            expect(await run()).toMatchObject({ ok: false, uncertain: true, status })
        }
        state.mode = 'lost'
        expect(await run()).toMatchObject({ ok: false, partial: '답변 완료', uncertain: true })
        state.mode = 'drop'
        expect(await run()).toMatchObject({ ok: false, uncertain: true })
        state.mode = 'limit'
        expect(await run()).toMatchObject({ ok: false, status: 429, code: 'subscription_sharing_usage_limit_exceeded' })
        expect(state.requests.length).toBe(7)
    } finally {
        rmSync(directory, { recursive: true, force: true })
    }
})
