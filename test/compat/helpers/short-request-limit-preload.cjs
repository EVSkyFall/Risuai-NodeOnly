// Test-only, loaded into the server via NODE_OPTIONS=--require. Creates every
// HTTP(S) server with Node's whole-request time limit at a test-friendly
// scale (RISU_TEST_REQUEST_TIMEOUT_MS instead of 300 s), checked every 100 ms,
// and prints the limits each server had right after it was created and the
// ones it is listening with, both read from the server, so a test can see
// what server.cjs changed after creating it.
//
// The limit is passed as a constructor option so Node derives headersTimeout
// from it, as it does from its own default: Node's checker swaps the two
// limits when headersTimeout is the larger, so lowering requestTimeout alone
// would leave a 60 s limit on the body.
const http = require('node:http');
const https = require('node:https');

const limit = Number(process.env.RISU_TEST_REQUEST_TIMEOUT_MS);

for (const mod of [http, https]) {
    const create = mod.createServer;
    mod.createServer = function createServerWithShortLimit(...args) {
        const options = args[0] && typeof args[0] === 'object' ? args.shift() : {};
        const server = create.call(this, {
            ...options,
            connectionsCheckingInterval: 100,
            ...(Number.isFinite(limit) ? { requestTimeout: limit } : {}),
        }, ...args);
        const createdRequestTimeout = server.requestTimeout;
        const createdHeadersTimeout = server.headersTimeout;
        server.once('listening', () => {
            console.log(`[test-limits] requestTimeout=${server.requestTimeout} headersTimeout=${server.headersTimeout} createdRequestTimeout=${createdRequestTimeout} createdHeadersTimeout=${createdHeadersTimeout}`);
        });
        return server;
    };
}
