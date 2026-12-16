import { expect, it, afterEach } from 'vitest'
import express from 'express'
import * as crypto from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'

const { createChatGPT } = require('./chatgpt.cjs')
const { createChatGPTAuth } = require('./chatgpt-auth.cjs')
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const issuer = 'https://auth.openai.com'
const client = 'issued-client'
const plan = 'chatgpt.tokens.use.direct'
const base64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url')
const dirs: string[] = []
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'pocketrisu-chatgpt-'))
    dirs.push(directory)
    const state = {
        nonce: '', granted: true, expired: false, refreshes: 0, revoked: '',
        exchange: new URLSearchParams(), requests: [] as any[], invalid: false, badSignature: false,
        upstreamCodes: [] as number[], refreshCodes: [] as number[],
    }
    const fetchImpl = async (url: string, init: any) => {
        const path = new URL(url).pathname
        if (path.endsWith('openid-configuration')) return Response.json({ issuer, jwks_uri: issuer + '/keys' })
        if (path === '/keys') return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k' }] })
        if (path.endsWith('/oauth/revoke')) {
            state.revoked = init.body.get('token')
            return new Response()
        }
        if (path.endsWith('/oauth/token')) {
            const body = init.body as URLSearchParams
            if (body.get('grant_type') === 'refresh_token') {
                state.refreshes++
                expect(body.get('refresh_token')).toBe('renew-1')
                const status = state.refreshCodes.shift()
                if (status) return new Response(null, { status })
                if (state.invalid) return Response.json({ error: 'invalid_grant' }, { status: 400 })
                return Response.json({ access_token: 'access-2', refresh_token: 'renew-2', expires_in: 3600 })
            }
            state.exchange = body
            const payload = base64({ alg: 'RS256', kid: 'k' }) + '.' + base64({
                iss: issuer, aud: client, sub: 'person', exp: Date.now() / 1000 + 90, nonce: state.nonce,
            })
            const signature = crypto.sign('sha256', Buffer.from(payload), privateKey).toString('base64url')
            return Response.json({
                id_token: payload + '.' + (state.badSignature ? 'broken' : signature),
                access_token: 'access-1', refresh_token: 'renew-1', expires_in: state.expired ? 0 : 3600,
                scope: state.granted ? plan : 'email',
            })
        }
        state.requests.push({ url, ...init })
        const status = state.upstreamCodes.shift()
        if (status) return Response.json({ detail: 'plan error' }, { status })
        if (path === '/v1/models') return Response.json({ models: [
            { visibility: 'list', slug: 'chosen', display_name: 'Chosen' }, { visibility: 'hidden', slug: 'hidden' },
        ] })
        if (path === '/v1/responses') return new Response('data: {"type":"response.completed"}\n\n', {
            headers: { 'content-type': 'text/event-stream' },
        })
        throw Error('Unexpected URL')
    }
    const options = { directory, fetchImpl }
    const auth = createChatGPTAuth(options)
    function callback(url: string) {
        const q = new URL(url).searchParams
        const back = new URL(q.get('redirect_uri')!)
        state.nonce = q.get('nonce')!
        back.search = new URLSearchParams({ code: 'permission', state: q.get('state')!, client_id: client }).toString()
        return back
    }
    const login = (id?: string) => auth.signIn(id, (url: string) => auth.accept(callback(url)), new AbortController().signal)
    return { options, auth, state, callback, login }
}

it('authenticates routes, finishes a loopback sign-in, and keeps secrets out of browser, jobs and upstream overrides', async () => {
    const { options, state, callback } = fixture()
    const app = express()
    app.use(express.json())
    const chat = createChatGPT(options)
    chat.registerRoutes(app, (req: any, res: any) => {
        if (req.headers['risu-auth'] === 'local') return true
        res.sendStatus(401)
        return false
    })
    const server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/model-preset/chatgpt/'
    const post = (route: string, body = {}, headers = {}) => fetch(base + route, {
        method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', 'risu-auth': 'local', ...headers },
    })
    try {
        expect((await post('login', {}, { 'risu-auth': '' })).status).toBe(401)
        const { url, attempt } = await (await post('login')).json()
        const q = new URL(url).searchParams
        expect(q.get('client_id')).toBe('dynamic_agent_client')
        expect(q.get('scope')).toContain(plan)
        expect(q.get('ext_agent_host_id')).toMatch(/^urn:uuid:/)
        const back = callback(url)
        expect((await fetch(back.href.replace(q.get('state')!, 'wrong'))).status).toBe(400)
        expect((await fetch(back)).status).toBe(200)
        const result = await (await post('wait', { attempt })).json()
        expect(result.account.sharing).toBe(true)
        expect(result.welcome).toBe(true)
        expect(JSON.stringify(result)).not.toMatch(/access-1|renew-1|issued-client/)
        expect(state.exchange.get('client_id')).toBe(client)
        expect(crypto.createHash('sha256').update(state.exchange.get('code_verifier')!).digest('base64url')).toBe(q.get('code_challenge'))
        const id = result.account.id
        expect(await (await post('models', { id })).json()).toEqual([{ slug: 'chosen', name: 'Chosen' }])
        const headers = { 'x-risu-chatgpt-connection': id, Authorization: 'custom' }
        const body = { input: [], model: 'chosen', stream: false, store: true, temperature: 2, max_output_tokens: 22 }
        expect(await (await post('responses', body, headers)).text()).toContain('response.completed')
        const job = await chat.job({ headers, bodyBuffer: Buffer.from(JSON.stringify(body)), signal: new AbortController().signal })
        expect(await new Response(job.body).text()).toContain('response.completed')
        for (const r of state.requests.slice(1)) {
            expect(r.url).toBe('https://api.openai.com/v1/responses')
            expect(r.headers.Authorization).toBe('Bearer access-1')
            expect(JSON.parse(r.body)).toEqual({ input: [], model: 'chosen', stream: true, store: false })
        }
        const second = await (await post('login', { id })).json()
        const next = new URL(second.url).searchParams
        expect(next.get('ext_agent_host_id')).toBe(q.get('ext_agent_host_id'))
        expect(next.get('client_id')).toBe(client)
        expect((await post('callback', { url: callback(second.url).href })).ok).toBe(true)
        expect((await (await post('wait', { attempt: second.attempt })).json()).welcome).toBe(false)
        const third = await (await post('login')).json()
        await post('cancel', { attempt: third.attempt })
        expect((await post('callback', { url: callback(third.url).href })).ok).toBe(false)
    } finally {
        server.close()
        server.closeAllConnections()
    }
})

it('joins parallel refreshes after a restart, stores rotation and retains the registration on logout', async () => {
    const { state, login, options } = fixture()
    state.expired = true
    const { account: { id } } = await login()
    const restored = createChatGPTAuth(options)
    await Promise.all([1, 2].map(() => restored.authorized(id, '/models', {})))
    expect(state.refreshes).toBe(1)
    expect(state.requests.map(r => r.headers.Authorization)).toEqual(['Bearer access-2', 'Bearer access-2'])
    const again = createChatGPTAuth(options)
    await again.disconnect(id)
    expect(state.revoked).toBe('renew-2')
    expect(again.accounts()[0]).toMatchObject({ id, connected: false })
    await expect(again.authorized(id, '/models', {})).rejects.toMatchObject({ status: 401 })
})

it('rejects an invalid identity and keeps the primary account when reauthorization fails', async () => {
    const { auth, state, login, callback } = fixture()
    const { account } = await login()
    state.badSignature = true
    await expect(login(account.id)).rejects.toThrow(/signature/)
    state.badSignature = false
    await expect(auth.signIn(account.id, (url: string) => {
        const back = callback(url)
        state.nonce = 'wrong'
        auth.accept(back)
    }, new AbortController().signal)).rejects.toThrow(/does not match/)
    expect(auth.accounts()).toEqual([account])
})

it('distinguishes identity-only consent and a lost refresh grant from an authorized account', async () => {
    const { auth, state, login } = fixture()
    state.granted = false
    const { account } = await login()
    await expect(auth.authorized(account.id, '/models', {})).rejects.toMatchObject({ status: 403 })
    state.granted = state.expired = state.invalid = true
    await login(account.id)
    await expect(auth.authorized(account.id, '/models', {})).rejects.toThrow(/invalid_grant/)
    expect(auth.accounts()[0].connected).toBe(false)
    expect(state.requests).toHaveLength(0)
})

it('renews a rejected session, retries transient faults on the same connection, and surfaces the quota error', async () => {
    const { auth, login, state } = fixture()
    const { account: { id } } = await login()
    state.upstreamCodes.push(503, 401, 429)
    state.refreshCodes.push(502)
    const response = await auth.authorized(id, '/responses', {})
    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({ detail: 'plan error' })
    expect(state.refreshes).toBe(2)
    expect(state.requests.map(r => r.headers.Authorization)).toEqual(['Bearer access-1', 'Bearer access-1', 'Bearer access-2'])
    expect(new Set(state.requests.map(r => r.url))).toEqual(new Set(['https://api.openai.com/v1/responses']))
})
