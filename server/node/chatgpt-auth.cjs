const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');

const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const PLAN = 'chatgpt.tokens.use.direct';
const REGISTER = 'dynamic_agent_client';
const random = () => crypto.randomBytes(32).toString('base64url');
const failure = (status, message) => Object.assign(new Error(message), { status });

async function request(fetchImpl, url, init, retry = true) {
    const send = () => fetchImpl(url, { ...init, redirect: 'error' });
    if (!retry) return send();
    try {
        const response = await send();
        if (response.status < 500 && response.status !== 408) return response;
        await response.body?.cancel();
    } catch (error) {
        if (init.signal?.aborted) throw error;
    }
    await delay(500, null, { signal: init.signal });
    return send();
}

function store(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + '.' + random();
    try {
        fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx', flush: true });
        fs.renameSync(temp, file);
    } finally {
        fs.rmSync(temp, { force: true });
    }
}

function createChatGPTAuth({ directory, fetchImpl = fetch, agentName = 'PocketRisu' }) {
    const file = path.join(directory, 'accounts.json');
    const refreshing = new Map();
    const pending = new Map();
    let saved;
    function database() {
        if (!saved) {
            if (fs.existsSync(file)) saved = JSON.parse(fs.readFileSync(file, 'utf8'));
            else {
                const data = { host: 'urn:uuid:' + crypto.randomUUID(), accounts: [] };
                store(file, data);
                saved = data;
            }
        }
        return saved;
    }
    const lookup = id => database().accounts.find(a => a.id === id);
    function update(account) {
        const data = database();
        const accounts = data.accounts.filter(a => a.id !== account.id);
        const next = { ...data, accounts: [...accounts, account] };
        store(file, next);
        saved = next;
        return account;
    }
    const enabled = account => !!account.session?.scopes.includes(PLAN);
    const info = account => ({
        id: account.id, email: account.email, connected: !!account.session, sharing: enabled(account),
    });
    async function discovery() {
        try {
            const res = await request(fetchImpl, ISSUER + '/.well-known/openid-configuration', {});
            const meta = await res.json();
            if (res.ok && meta.issuer === ISSUER) return meta;
        } catch (err) {
            console.warn('[ChatGPT] OIDC discovery:', err.message);
        }
        return {};
    }

    async function verifyIdentity(idToken, clientId, nonce) {
        const [header, payload, sig, extra] = String(idToken).split('.');
        const decode = part => JSON.parse(Buffer.from(part, 'base64url').toString());
        const { kid, alg } = decode(header);
        const meta = await discovery();
        const response = await request(fetchImpl, meta.jwks_uri || ISSUER + '/.well-known/jwks.json', {});
        const { keys } = await response.json();
        const key = keys?.find(k => k.kid === kid && (!k.alg || k.alg === alg));
        if (!key || alg !== 'RS256' || extra !== undefined ||
            !crypto.verify('RSA-SHA256', Buffer.from(header + '.' + payload),
                crypto.createPublicKey({ key, format: 'jwk' }), Buffer.from(sig, 'base64url'))) {
            throw failure(401, 'ChatGPT ID token signature verification failed.');
        }
        const claims = decode(payload);
        if (claims.iss !== ISSUER || ![claims.aud].flat().includes(clientId) ||
            !(claims.exp > Date.now() / 1000) || claims.nonce !== nonce || !claims.sub) {
            throw failure(401, 'ChatGPT ID token does not match this sign-in.');
        }
        return claims;
    }

    async function exchange(fields) {
        // A lost response can already have consumed an authorization code or rotated a refresh token.
        const res = await request(fetchImpl, ISSUER + '/api/accounts/oauth/token', {
            method: 'POST', body: new URLSearchParams({ ...fields, resource: RESOURCE }),
        }, false);
        if (res.status >= 500) throw failure(res.status, 'ChatGPT OAuth HTTP ' + res.status);
        const data = await res.json();
        if (!res.ok || !data.access_token) {
            const code = data.error?.code || data.error || 'token_exchange_failed';
            throw Object.assign(failure(res.ok ? 401 : res.status, 'ChatGPT OAuth: ' + code), { code });
        }
        return data;
    }
    function session(tokens, previous) {
        return {
            access: tokens.access_token,
            refresh: tokens.refresh_token || previous?.refresh,
            scopes: tokens.scope == null ? previous?.scopes ?? [] : tokens.scope.split(/\s+/),
            expires: Date.now() + Number(tokens.expires_in) * 1000,
            earliest: Number(tokens.earliest_refresh_at || 0) * 1000,
        };
    }

    async function signIn(id, onOpen, signal) {
        const prior = id ? lookup(id) : null;
        if (id && !prior) throw failure(404, 'ChatGPT account not found.');
        const state = random(), nonce = random(), verifier = random();
        const params = new URLSearchParams({
            client_id: prior?.client || REGISTER, response_type: 'code',
            ext_agent_host_id: database().host, scope: 'openid profile email offline_access resource.invoke ' + PLAN,
            resource: RESOURCE, state, nonce, code_challenge_method: 'S256',
            code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
        });
        if (!prior) params.set('agent_name_hint', agentName);
        else {
            if (prior.email) params.set('login_hint', prior.email);
            if (prior.session && !enabled(prior)) params.set('prompt', 'consent');
        }
        const server = http.createServer((req, res) => {
            const url = URL.parse(req.url, redirect);
            const valid = req.method === 'GET' && url?.searchParams.get('state') === state && accept(url);
            res.writeHead(valid ? 200 : 400, {
                'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
                'Referrer-Policy': 'no-referrer', 'Connection': 'close',
            });
            res.end(valid ? 'ChatGPT · ' + agentName + '로 돌아가 연결 결과를 확인해 주세요. Return to ' + agentName + '.' : 'Invalid callback.');
        });
        let redirect;
        try {
            await new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(0, '127.0.0.1', resolve);
            });
            redirect = 'http://127.0.0.1:' + server.address().port + '/auth/callback';
            params.set('redirect_uri', redirect);
            const query = await new Promise((resolve, reject) => {
                signal.throwIfAborted();
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                pending.set(state, { redirect, resolve });
                onOpen(ISSUER + '/api/accounts/authorize?' + params.toString());
            });
            if (query.has('error')) throw failure(400, 'ChatGPT OAuth: ' + query.get('error'));
            const client = query.get('client_id') || prior?.client;
            if (!client || client === REGISTER || (prior && client !== prior.client) || !query.get('code')) {
                throw failure(400, 'ChatGPT registration incomplete. Sign in again.');
            }
            const tokens = await exchange({
                grant_type: 'authorization_code', client_id: client, code: query.get('code'),
                redirect_uri: redirect, code_verifier: verifier,
            });
            const claims = await verifyIdentity(tokens.id_token, client, nonce);
            signal.throwIfAborted();
            const registered = database().accounts.find(a => a.client === client);
            if (registered && (registered.subject !== claims.sub || registered.id !== prior?.id)) {
                throw failure(401, 'ChatGPT account does not match this registration.');
            }
            const account = {
                id: prior?.id || crypto.randomUUID(), client, subject: claims.sub, email: claims.email,
                session: session(tokens), welcomed: prior?.welcomed,
            };
            const welcome = !account.welcomed && enabled(account);
            if (welcome) account.welcomed = true;
            return { account: info(update(account)), welcome };
        } finally {
            pending.delete(state);
            server.close();
            server.closeAllConnections();
        }
    }

    // A browser on a different machine reaches its own loopback. The same
    // pending state and redirect checks apply when the user pastes that URL.
    function accept(url) {
        const state = url.searchParams.get('state');
        const attempt = pending.get(state);
        if (!attempt || url.origin + url.pathname !== attempt.redirect ||
            (!url.searchParams.has('code') && !url.searchParams.has('error'))) return false;
        pending.delete(state);
        attempt.resolve(url.searchParams);
        return true;
    }

    async function renew(account) {
        if (refreshing.has(account)) return refreshing.get(account);
        const run = async () => {
            const { id, client } = account;
            if (!account.session.refresh) throw failure(401, 'Sign in with ChatGPT again.');
            try {
                const fields = {
                    grant_type: 'refresh_token', client_id: client, refresh_token: account.session.refresh,
                };
                const tokens = await exchange(fields).catch(async error => {
                    if (!(error.status >= 500)) throw error;
                    await delay(500);
                    return exchange(fields);
                });
                if (lookup(id) !== account) throw failure(401, 'ChatGPT session changed.');
                return update({ ...account, session: session(tokens, account.session) });
            } catch (err) {
                if (lookup(id) === account && ['invalid_grant', 'invalid_refresh_token', 'token_expired',
                    'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused'].includes(err.code)) {
                    update({ ...account, session: null });
                    throw failure(401, err.message + '. Sign in with ChatGPT again.');
                }
                throw err;
            }
        };
        const promise = run().finally(() => refreshing.delete(account));
        refreshing.set(account, promise);
        return promise;
    }

    async function authorized(id, endpoint, init, { retry = true } = {}) {
        let account = lookup(id);
        if (!account?.session) throw failure(401, 'Sign in with ChatGPT in the model preset.');
        const send = async current => {
            if (!current || !enabled(current)) throw failure(403, 'Enable ChatGPT plan usage in the model preset.');
            return request(fetchImpl, RESOURCE + endpoint, {
                ...init, headers: { ...init.headers, Authorization: 'Bearer ' + current.session.access },
            }, retry);
        };
        if (account.session.refresh && account.session.expires <= Date.now() + 30000 &&
            !(account.session.earliest > Date.now())) account = await renew(account);
        const result = await send(account);
        if (result.status !== 401 || !account.session.refresh || account.session.earliest > Date.now()) return result;
        await result.body?.cancel();
        const current = lookup(id);
        return send(current === account ? await renew(account) : current);
    }

    async function disconnect(id) {
        const before = lookup(id);
        if (!before) throw failure(404, 'ChatGPT account not found.');
        await refreshing.get(before)?.catch(() => {});
        const account = lookup(id);
        update({ ...account, session: null });
        if (!account.session?.refresh) return { revoked: true };
        try {
            const meta = await discovery();
            const result = await request(fetchImpl, meta.revocation_endpoint || ISSUER + '/api/accounts/oauth/revoke', {
                method: 'POST', body: new URLSearchParams({
                    client_id: account.client, token: account.session.refresh, token_type_hint: 'refresh_token',
                }),
            });
            return { revoked: result.ok };
        } catch {
            return { revoked: false };
        }
    }
    return { accounts: () => database().accounts.map(info), signIn, accept, authorized, disconnect };
}
module.exports = { createChatGPTAuth };
