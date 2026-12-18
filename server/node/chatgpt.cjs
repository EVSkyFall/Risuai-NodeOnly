const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { randomUUID } = require('node:crypto');
const { createChatGPTAuth } = require('./chatgpt-auth.cjs');
const { generatePlanResponse } = require('./chatgpt-plan.cjs');

function createChatGPT(options) {
    const auth = createChatGPTAuth(options);
    const attempts = new Map();

    async function generate(headers, body, signal) {
        const { model, input, text, reasoning } = body;
        try {
            return await auth.authorized(headers['x-risu-chatgpt-connection'], '/responses', {
                method: 'POST', signal,
                headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
                body: JSON.stringify({ model, input, text, reasoning, stream: true, store: false }),
            });
        } catch (error) {
            if (signal.aborted) throw error;
            return Response.json({ error: error.message }, { status: error.status || 502 });
        }
    }

    async function job({ headers, bodyBuffer, signal }) {
        const result = await generate(headers, JSON.parse(bodyBuffer.toString()), signal);
        return { status: result.status, headers: Object.fromEntries(result.headers), body: result.body };
    }

    function registerRoutes(app, checkAuth) {
        function route(name, handler) {
            app.post('/api/model-preset/chatgpt/' + name, async (req, res) => {
                if (!await checkAuth(req, res)) return;
                const controller = new AbortController();
                res.on('close', () => controller.abort());
                res.setHeader('Cache-Control', 'no-store, no-transform');
                res.setHeader('X-Content-Type-Options', 'nosniff');
                res.setHeader('X-Accel-Buffering', 'no');
                try {
                    await handler(req, res, controller.signal);
                } catch (error) {
                    if (res.destroyed || res.writableEnded) return;
                    const message = { error: error.message };
                    if (res.headersSent) res.destroy();
                    else res.status(error.status || 502).json(message);
                }
            });
        }
        route('accounts', (_req, res) => res.json(auth.accounts()));
        route('plugin-response', async (req, res, signal) => {
            res.json(await generatePlanResponse(auth, req.body, signal));
        });
        // End the first response before waiting for authorization. Some proxies
        // buffer small streams, which would leave the browser waiting for its own callback.
        route('login', async (req, res, signal) => {
            const attempt = randomUUID();
            const controller = new AbortController();
            signal.addEventListener('abort', () => {
                if (!res.writableFinished) controller.abort();
            });
            const task = { controller };
            task.result = auth.signIn(req.body.id, url => {
                attempts.set(attempt, task);
                res.json({ attempt, url });
            }, controller.signal).catch(error => ({ error }));
            const result = await task.result;
            if (!res.headersSent && result.error) throw result.error;
        });
        route('wait', async (req, res, signal) => {
            const task = attempts.get(req.body.attempt);
            if (!task) return res.status(404).json({ error: 'Start a new ChatGPT sign-in.' });
            signal.addEventListener('abort', () => task.controller.abort());
            const result = await task.result;
            attempts.delete(req.body.attempt);
            if (result.error) throw result.error;
            res.json(result);
        });
        route('cancel', (req, res) => {
            attempts.get(req.body.attempt)?.controller.abort();
            attempts.delete(req.body.attempt);
            res.json({ ok: true });
        });
        route('callback', (req, res) => {
            if (!URL.canParse(req.body.url) || !auth.accept(new URL(req.body.url))) {
                return res.status(400).json({ error: 'This callback does not match a pending ChatGPT sign-in.' });
            }
            res.json({ ok: true });
        });
        route('disconnect', async (req, res) => res.json(await auth.disconnect(req.body.id)));
        route('models', async (req, res, signal) => {
            const upstream = await auth.authorized(req.body.id, '/models', { signal });
            if (!upstream.ok) return res.status(upstream.status).type('application/json').send(await upstream.text());
            const catalog = await upstream.json();
            res.json((catalog.models ?? catalog.data ?? [])
                .filter(m => (!m.visibility || m.visibility === 'list') && (m.slug || m.id))
                .map(m => ({ slug: m.slug || m.id, name: m.display_name || m.slug || m.id })));
        });
        route('responses', async (req, res, signal) => {
            const upstream = await generate(req.headers, req.body, signal);
            res.status(upstream.status);
            for (const header of ['content-type', 'x-request-id', 'retry-after']) {
                const value = upstream.headers.get(header);
                if (value) res.setHeader(header, value);
            }
            if (!upstream.body) return res.end();
            await pipeline(Readable.fromWeb(upstream.body), res);
        });
    }
    return { registerRoutes, job };
}
module.exports = { createChatGPT };
