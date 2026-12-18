'use strict';

// Shared by the V3 host and the standalone loopback connector. Callers choose a
// model and messages, never the upstream endpoint, headers or credential.
function planInput(messages) {
    return messages.map(row => {
        const role = row.role === 'system' ? 'developer' : row.role;
        if (!Array.isArray(row.content)) return { role, content: String(row.content ?? '') };
        const content = row.content.map(part => {
            const url = part?.image_url?.url;
            if (role === 'user' && typeof url === 'string' && /^data:image\/[\w.+-]+;base64,/i.test(url))
                return { type: 'input_image', image_url: url };
            return { type: role === 'assistant' ? 'output_text' : 'input_text',
                text: typeof part === 'string' ? part : String(part?.text ?? '') };
        });
        return { role, content };
    });
}

function responseText(response) {
    return (response?.output || []).filter(m => m.type === 'message')
        .flatMap(m => m.content || []).map(p => p.text ?? p.refusal ?? '').join('');
}
function failure(status, err, extra = {}) {
    const detail = err?.error || err || {};
    const limited = detail.code === 'subscription_sharing_usage_limit_exceeded';
    const temporary = ['subscription_sharing_usage_unavailable', 'subscription_sharing_user_unavailable'].includes(detail.code);
    if (!status) status = limited ? 429 : temporary ? 503 : 0;
    const safeRetry = status === 503 && temporary && !extra.partial;
    const message = detail.message || err?.detail || (typeof detail === 'string' && detail) || 'ChatGPT HTTP ' + status;
    return { ok: false, status, message: String(message), code: detail.code, param: detail.param, ...extra,
        safeRetry, uncertain: extra.uncertain || !!extra.partial || (!safeRetry && (status === 408 || status >= 500)) };
}

async function consumePlanStream(upstream) {
    const requestId = upstream.headers.get('x-request-id') || undefined;
    const decoder = new TextDecoder();
    let buffer = '', event = '', data = [], text = '', result;
    const consume = () => {
        const raw = data.join('\n'), kind = event;
        event = ''; data = [];
        if (!raw.trim() || raw.trim() === '[DONE]') return;
        const value = JSON.parse(raw), type = value.type || kind, res = value.response;
        if (type === 'response.output_text.delta' || type === 'response.refusal.delta')
            text += value.delta ?? '';
        if (type === 'response.completed') {
            const final = responseText(res) || text;
            if (final) result = { ok: true, text: final, requestId, usage: res?.usage, model: res?.model };
            else result = failure(200, 'ChatGPT returned an empty result.', { requestId, uncertain: true });
        } else if (['response.failed', 'response.incomplete', 'error'].includes(type)) {
            const partial = responseText(res) || text;
            result = failure(res?.status_code || value.status || 0,
                res?.error || value.error || (value.code ? value : value.message) || res?.incomplete_details?.reason || type,
                { requestId, partial: partial || undefined, incomplete: true, uncertain: type === 'response.incomplete' });
        }
    };
    const lines = eof => {
        while (!result) {
            const at = buffer.search(/[\r\n]/);
            if (at < 0 || (!eof && at === buffer.length - 1 && buffer[at] === '\r')) break;
            const line = buffer.slice(0, at);
            buffer = buffer.slice(at + (buffer.startsWith('\r\n', at) ? 2 : 1));
            if (!line) consume();
            else if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        }
    };
    try {
        for await (const chunk of upstream.body) {
            buffer += decoder.decode(chunk, { stream: true });
            lines(false);
            if (result) return result;
        }
        buffer += decoder.decode() + '\n\n';
        lines(true);
    } catch { /* The provider may have processed the request before the stream was lost. */ }
    return result || failure(0, 'ChatGPT stream ended before response.completed.', {
        requestId, uncertain: true, partial: text || undefined,
    });
}

async function generatePlanResponse(auth, payload, signal) {
    const { account, model, messages, effort } = payload;
    if (!account || !model || !Array.isArray(messages))
        return failure(400, 'Select a ChatGPT account and model.');
    const body = { model, input: planInput(messages), store: false, stream: true };
    if (effort) body.reasoning = { effort };
    let upstream;
    try {
        upstream = await auth.authorized(account, '/responses', {
            method: 'POST', signal, headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
            body: JSON.stringify(body),
        }, { retry: false });
    } catch (error) {
        if (error.status) return failure(error.status, error);
        return failure(0, 'ChatGPT connection interrupted.', { uncertain: true });
    }
    if (upstream.ok) return consumePlanStream(upstream);
    const data = await upstream.json().catch(() => ({}));
    const status = upstream.status;
    return failure(status, data, {
        requestId: upstream.headers.get('x-request-id') || undefined,
        retryAfter: upstream.headers.get('retry-after') || undefined,
    });
}
module.exports = { generatePlanResponse, consumePlanStream };
