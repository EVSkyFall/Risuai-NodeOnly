'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createChatGPTAuth } = require('./chatgpt-auth.cjs');
const { generatePlanResponse } = require('./chatgpt-plan.cjs');
const page = require('./socialrisu-connect-ui.cjs');

const host = '127.0.0.1';
const defaultPort = 36847;
const agentName = 'SocialRisu Connect';
const random = bytes => crypto.randomBytes(bytes).toString('base64url');
const fail = (status, message) => Object.assign(new Error(message), { status });

function openBrowser(url) {
    const command = process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
        : [process.platform === 'darwin' ? 'open' : 'xdg-open', url];
    const child = spawn(command[0], command.slice(1), { windowsHide: true, stdio: 'ignore' });
    child.on('error', () => console.error('Open the local address shown above in a browser.'));
    child.unref();
}

function openEnvelope(key, instance, value) {
    try {
        const iv = Buffer.from(value.iv, 'base64url'), data = Buffer.from(value.data, 'base64url');
        const cipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        cipher.setAAD(Buffer.from('request:' + instance));
        cipher.setAuthTag(data.subarray(-16));
        const plain = Buffer.concat([cipher.update(data.subarray(0, -16)), cipher.final()]);
        return { id: iv.toString('base64url'), data: JSON.parse(plain.toString('utf8')) };
    } catch { throw fail(403, '연결 프로그램에서 새 연결 코드를 복사해 주세요.'); }
}
function seal(key, instance, request, data) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from('response:' + instance + ':' + request));
    const payload = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final(), cipher.getAuthTag()]);
    return { iv: iv.toString('base64url'), data: payload.toString('base64url') };
}

async function readJson(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
    catch { throw fail(400, 'Invalid JSON'); }
}

function createConnector({ directory, fetchImpl = fetch, launch = openBrowser }) {
    const auth = createChatGPTAuth({ directory, fetchImpl, agentName });
    const attempts = new Map();
    const instance = random(24);
    const spent = new Set();
    let key = crypto.randomBytes(32);
    const mainUrl = () => 'http://' + host + ':' + server.address().port;
    const code = () => 'sr.' + server.address().port + '.' + key.toString('base64url');

    async function rpc(body, signal) {
        if (body.action === 'accounts') return { ok: true, accounts: auth.accounts().map(({ id, connected, sharing }) =>
            ({ id, connected, sharing })) };
        if (body.action === 'models') {
            const response = await auth.authorized(body.account, '/models', { signal });
            if (!response.ok) return { ok: false, status: response.status, message: 'ChatGPT 모델 목록 · HTTP ' + response.status };
            const data = await response.json();
            const models = (data.models ?? data.data ?? []).filter(m => (!m.visibility || m.visibility === 'list') && (m.slug || m.id))
                .map(m => ({ slug: m.slug || m.id, name: m.display_name || m.slug || m.id }));
            return { ok: true, models };
        }
        if (body.action === 'generate') return generatePlanResponse(auth, body, signal);
        if (body.action === 'manage' || body.action === 'usage') {
            launch(body.action === 'manage' ? mainUrl() : 'https://chatgpt.com/settings/usage');
            return { ok: true };
        }
        return { ok: false, status: 400, message: 'Unknown operation' };
    }
    async function admin(data, signal) {
        if (data.action === 'accounts') return { accounts: auth.accounts() };
        if (data.action === 'pair') return { code: code() };
        if (data.action === 'rotate') {
            key = crypto.randomBytes(32);
            spent.clear();
            return { ok: true };
        }
        if (data.action === 'login') {
            const attempt = random(24);
            const controller = new AbortController();
            return new Promise((resolve, reject) => {
                const entry = { controller };
                entry.result = auth.signIn(data.id, url => {
                    attempts.set(attempt, entry);
                    resolve({ attempt, url });
                }, controller.signal).catch(error => {
                    reject(error);
                    return { error };
                });
            });
        }
        if (data.action === 'wait') {
            const entry = attempts.get(data.attempt);
            if (!entry) throw fail(404, '이 로그인 요청을 찾지 못했어요.');
            signal.addEventListener('abort', () => entry.controller.abort(), { once: true });
            const result = await entry.result;
            attempts.delete(data.attempt);
            if (result.error) throw result.error;
            return result;
        }
        if (data.action === 'cancel') {
            attempts.get(data.attempt)?.controller.abort();
            attempts.delete(data.attempt);
            return { ok: true };
        }
        if (data.action === 'disconnect') return auth.disconnect(data.id);
        if (data.action === 'quit') {
            setImmediate(() => close());
            return { ok: true };
        }
        throw fail(404, 'Unknown operation');
    }

    const server = http.createServer(async (req, res) => {
        const controller = new AbortController();
        res.on('close', () => { if (!res.writableFinished) controller.abort(); });
        const json = (status, value) => {
            if (res.destroyed || res.writableEnded) return;
            res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(value));
        };
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');
        try {
            if (req.headers.host !== new URL(mainUrl()).host) throw fail(403, 'Local address required');
            if (req.url === '/hello' || req.url === '/rpc') {
                res.setHeader('Access-Control-Allow-Origin', '*');
                res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
                res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
                res.setHeader('Access-Control-Allow-Private-Network', 'true');
                if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
                if (req.url === '/hello' && req.method === 'GET') return json(200, { name: agentName, instance });
                if (req.url !== '/rpc' || req.method !== 'POST') throw fail(405, 'Unsupported request');
                const packet = await readJson(req), secret = key;
                const { id, data } = openEnvelope(secret, instance, packet);
                if (spent.has(id)) throw fail(409, 'Already processed');
                if (['generate', 'usage', 'manage'].includes(data.action)) spent.add(id);
                let answer;
                try { answer = await rpc(data, controller.signal); }
                catch (error) { answer = { ok: false, status: error.status || 0, message: error.message, uncertain: !error.status && data.action === 'generate' }; }
                return json(200, seal(secret, instance, id, answer));
            }
            if (req.url === '/' && req.method === 'GET') {
                const nonce = random(18);
                res.setHeader('Content-Type', 'text/html; charset=utf-8');
                res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; connect-src 'self'; base-uri 'none'; style-src 'nonce-" + nonce + "'; script-src 'nonce-" + nonce + "'");
                return res.end(page.replaceAll('__NONCE__', nonce));
            }
            if (req.url === '/admin' && req.method === 'POST' &&
                req.headers.origin === mainUrl() && req.headers['x-socialrisu'] === 'connect')
                return json(200, await admin(await readJson(req), controller.signal));
            throw fail(403, 'Open the local app to manage accounts.');
        } catch (error) {
            json(error.status || 500, { error: error.status ? error.message : '연결 프로그램이 요청을 처리하지 못했어요. ' + (error.code || error.name) });
        }
    });
    function close() {
        for (const a of attempts.values()) a.controller.abort();
        attempts.clear();
        server.close();
        server.closeAllConnections();
    }
    const listen = (port = 0) => new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => { server.off('error', reject); resolve(mainUrl()); });
    });
    return { listen, close };
}

async function main() {
    const directory = path.join(process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'SocialRisu-Connect');
    const app = createConnector({ directory });
    let url;
    try { url = await app.listen(defaultPort); }
    catch (e) {
        if (e.code !== 'EADDRINUSE') throw e;
        const local = 'http://' + host + ':' + defaultPort;
        const other = await fetch(local + '/hello', { redirect: 'error' }).then(r => r.json()).catch(() => null);
        if (other?.name === agentName) {
            console.log('SocialRisu Connect · ' + local);
            if (!process.argv.includes('--no-open')) openBrowser(local);
            return;
        }
        url = await app.listen();
    }
    console.log('SocialRisu Connect · ' + url + '\nClose this window or press Ctrl+C to stop.');
    if (!process.argv.includes('--no-open')) openBrowser(url);
    process.once('SIGINT', app.close);
    process.once('SIGTERM', app.close);
}
module.exports = { createConnector, main };
if (require.main === module) main().catch(e => { console.error('SocialRisu Connect:', e.code || e.name); process.exitCode = 1; });
