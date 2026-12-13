// @vitest-environment node

// Node ends any request whose body has not fully arrived within its request
// time limit (300 s by default). The client answers a cut-off save by
// retrying with a doubled deadline, so on a slow enough link the same cut
// would repeat forever: the server lifts that limit and keeps the header
// limit. This runs the real server.cjs with Node's limit scaled down to 1 s.

import { afterEach, expect, it } from 'vitest'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { spawnServer, type ServerHandle } from '../../test/compat/helpers/spawnServer.js'
import { createClient } from '../../test/compat/helpers/client.js'

const LIMIT_MS = 1000
const UPLOAD_MS = 2500
const preload = fileURLToPath(new URL('../../test/compat/helpers/short-request-limit-preload.cjs', import.meta.url))
const KEY_HEX = Buffer.from('test/slow-upload.bin').toString('hex')

let server: ServerHandle | null = null
afterEach(async () => {
    await server?.cleanup()
    server = null
})

function slowUpload(port: number, token: string, body: Buffer, totalMs: number) {
    const parts = 10
    const size = Math.ceil(body.length / parts)
    return new Promise<{ status: number, text: string }>((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port, method: 'POST', path: '/api/write',
            headers: {
                'content-type': 'application/octet-stream',
                'content-length': body.length,
                'file-path': KEY_HEX,
                'risu-auth': token,
            },
        }, (res) => {
            let text = ''
            res.setEncoding('utf8')
            res.on('data', (chunk) => { text += chunk })
            res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
            res.on('error', reject)
        })
        req.on('error', reject)
        req.flushHeaders()
        let sent = 0
        const timer = setInterval(() => {
            if (req.destroyed) {
                clearInterval(timer)
                return
            }
            req.write(body.subarray(sent * size, (sent + 1) * size))
            sent++
            if (sent === parts) {
                clearInterval(timer)
                req.end()
            }
        }, totalMs / parts)
    })
}

it('lets an upload that takes longer than Node\'s request limit finish, and keeps the header limit', async () => {
    server = await spawnServer({
        env: {
            NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
            RISU_TEST_REQUEST_TIMEOUT_MS: String(LIMIT_MS),
            RISU_TUNNEL_DISABLED: 'true',
            RISU_UPDATE_CHECK: 'false',
        },
    })
    const limits = /\[test-limits\] requestTimeout=(\d+) headersTimeout=(\d+) createdRequestTimeout=(\d+) createdHeadersTimeout=(\d+)/
        .exec(server.getOutput().stdout)
    expect(limits, server.getOutput().stdout).not.toBeNull()
    const [, requestTimeout, headersTimeout, createdRequestTimeout, createdHeadersTimeout] = limits!.map(Number)
    expect(createdRequestTimeout).toBe(LIMIT_MS)
    expect(requestTimeout).toBe(0)
    // Whatever Node set it to at creation (here derived from the scaled
    // request limit), the server leaves the header limit alone.
    expect(createdHeadersTimeout).toBeGreaterThan(0)
    expect(headersTimeout).toBe(createdHeadersTimeout)

    const client = await createClient(server.port, server.password)
    const body = Buffer.from(Array.from({ length: 4000 }, (_, i) => i % 251))
    const started = Date.now()
    const upload = await slowUpload(server.port, client.token, body, UPLOAD_MS)
    expect(Date.now() - started).toBeGreaterThan(LIMIT_MS * 2)
    expect(upload, upload.text).toMatchObject({ status: 200 })

    const read = await client.fetch('/api/read', { headers: { 'file-path': KEY_HEX } })
    expect(read.status).toBe(200)
    expect(Buffer.from(await read.arrayBuffer()).equals(body)).toBe(true)
})
