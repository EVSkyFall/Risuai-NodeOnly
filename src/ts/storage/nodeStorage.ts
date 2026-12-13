// ── NodeOnly: server-side JWT ────────────────────────────────────────────────
// Upstream uses client-side ECDSA JWT (crypto.subtle) which requires Secure
// Context (HTTPS/localhost). NodeOnly needs HTTP remote access, so JWT
// signing is moved to the server. The client only caches and forwards
// server-issued tokens. If upstream changes its auth flow, sync manually.
// Server counterpart: server/node/server.cjs (createServerJwt, checkAuth,
// /api/login, /api/token/refresh)
import { language } from "src/lang"
import { alertInput, waitAlert, notifyError } from "../alert"
import { decodeRisuSave, encodeRisuSaveLegacy } from "./risuSave"
import { normalizeChat } from "./database.svelte"
import type { PatchServerTimings } from "./saveMetrics"
import { isRequestTimeout } from "./requestErrors"

const AUTH_FETCH_TRANSIENT_MAX_RETRIES = 3
const AUTH_FETCH_TRANSIENT_BASE_DELAY_MS = 500
const AUTH_FETCH_TRANSIENT_JITTER_MIN = 0.5
const AUTH_FETCH_TRANSIENT_JITTER_MAX = 1.5
const AUTH_FETCH_TRANSIENT_STATUS = new Set([502, 503, 504])
// The autosave requests: chat bodies, patch, full write, the reads of a
// rebase, and the chat reads chat sync makes inside a chat's save queue. The
// save loop runs one save at a time, so one of them that never answers
// (dropped phone link) would stop every later save (#114). Each is cut off
// when its response headers have not arrived within the base time plus an
// allowance for uploading the body, or when its body stops arriving for
// SAVE_BODY_IDLE_MS, and the save is then tried again. fetch reports no
// upload progress, so the allowance assumes a slow link; every no-answer in a
// row doubles both times for the next save request, with no ceiling, so a
// link that is slow but alive gets enough time in the end. The base also
// covers the server's storage queue, where a database optimize or restore
// can sit ahead of the save. A live download of a large database.bin is not
// cut off however long it takes, as long as data keeps coming. The time spent
// in the shared authentication (a password prompt included) does not count.
const SAVE_RESPONSE_BASE_MS = 120_000
const SAVE_UPLOAD_MIN_BYTES_PER_SECOND = 16 * 1024
const SAVE_UPLOAD_ALLOWANCE_MAX_MS = 300_000
const SAVE_BODY_IDLE_MS = 60_000
// The requests of the shared authentication (test_auth, password hashing,
// set_password, login, token refresh, session cookie). Every storage call
// waits for it, so one that never answers would hold up the whole app, boot
// included. It is sent again with twice the time instead, as often as it
// takes; only the password prompt waits for the user without a limit.
const AUTH_PREFLIGHT_NO_ANSWER_BASE_MS = 60_000

export function saveResponseDeadlineMs(uploadBytes: number): number {
    const allowance = Math.ceil(uploadBytes / SAVE_UPLOAD_MIN_BYTES_PER_SECOND * 1000)
    return SAVE_RESPONSE_BASE_MS + Math.min(SAVE_UPLOAD_ALLOWANCE_MAX_MS, allowance)
}

export { isRequestTimeout }

// setTimeout fires at once for a delay above 2^31-1 ms (about 24.8 days),
// and a deadline that keeps doubling passes that in the end.
const MAX_TIMER_CHUNK_MS = 2 ** 31 - 1

/** setTimeout for a delay of any length (run in chunks). Returns the cancel function. */
export function startLongTimer(delayMs: number, fire: () => void): () => void {
    let remaining = Math.max(0, delayMs)
    let timer: ReturnType<typeof setTimeout> | undefined
    const arm = () => {
        const step = Math.min(remaining, MAX_TIMER_CHUNK_MS)
        remaining -= step
        timer = setTimeout(remaining > 0 ? arm : fire, step)
    }
    arm()
    return () => clearTimeout(timer)
}

/** The no-answer limits of one autosave request (see SAVE_RESPONSE_BASE_MS). */
interface SaveDeadline {
    responseMs: number
    idleMs: number
    /** Ends the request under way; set for each fetch the request makes. */
    abort: () => void
    /** A response was read to the end (or had no body). */
    onDone(): void
    /** A response body stopped arriving. */
    onIdle(): void
}

/**
 * The same response with its body read through an idle watchdog: a read that
 * gets no data for idleMs fails, and abort() ends the request. The watchdog
 * fails the stream itself, since a fetch that ignores the abort never rejects
 * read().
 */
function withBodyIdleTimeout(
    response: Response, idleMs: number, abort: () => void, label: string,
    hooks: { onDone(): void, onIdle(): void },
): Response {
    const source = response.body
    if (!source) {
        hooks.onDone()
        return response
    }
    const reader = source.getReader()
    let cancelTimer: () => void = () => {}
    const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
            const idle = new Promise<never>((_resolve, reject) => {
                cancelTimer = startLongTimer(idleMs, () => {
                    reject(new DOMException(`No response data for ${idleMs}ms: ${label}`, 'TimeoutError'))
                })
            })
            try {
                const chunk = await Promise.race([reader.read(), idle])
                if (chunk.done) {
                    hooks.onDone()
                    controller.close()
                }
                else controller.enqueue(chunk.value)
            } catch (error) {
                if (isRequestTimeout(error)) hooks.onIdle()
                abort()
                reader.cancel(error).catch(() => {})
                controller.error(error)
            } finally {
                cancelTimer()
            }
        },
        cancel(reason) {
            cancelTimer()
            abort()
            return reader.cancel(reason)
        },
    // Pulled only while the caller reads: a body nobody reads (an answer
    // authFetch sends again, such as a 503) is not watched.
    }, { highWaterMark: 0 })
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

const NO_ANSWER = Symbol('no answer')

/**
 * One request of the shared authentication, fetched and read. A request that
 * gets no answer within its time is sent again with twice the time (see
 * AUTH_PREFLIGHT_NO_ANSWER_BASE_MS); an answer, an HTTP error or a failed
 * fetch goes back to the caller as before. beforeResend runs before each new
 * send and may settle the request instead, for a request that is not safe to
 * send twice.
 */
async function preflightRequest<T>(
    input: string,
    init: RequestInit,
    read: (response: Response) => Promise<T>,
    beforeResend?: () => Promise<{ settled: T } | null>,
): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        if (attempt > 0 && beforeResend) {
            const outcome = await beforeResend()
            if (outcome) return outcome.settled
        }
        const limitMs = AUTH_PREFLIGHT_NO_ANSWER_BASE_MS * 2 ** attempt
        const controller = new AbortController()
        let cancelTimer: () => void = () => {}
        const noAnswer = new Promise<typeof NO_ANSWER>((resolve) => {
            cancelTimer = startLongTimer(limitMs, () => resolve(NO_ANSWER))
        })
        let outcome: T | typeof NO_ANSWER
        try {
            outcome = await Promise.race([fetch(input, { ...init, signal: controller.signal }).then(read), noAnswer])
        } finally {
            cancelTimer()
        }
        if (outcome !== NO_ANSWER) return outcome
        controller.abort()
        console.warn(`[Auth] No answer within ${limitMs}ms, sending again: ${input}`)
    }
}

export type StorageFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export interface AuthFetchRetryOptions {
    maxRetries: number
    baseDelayMs: number
    jitterMin: number
    jitterMax: number
    random: () => number
    delay: (ms: number) => Promise<void>
}

const defaultStorageFetch: StorageFetch = (input, init) => fetch(input, init)
const defaultAuthFetchRetryOptions: AuthFetchRetryOptions = {
    maxRetries: AUTH_FETCH_TRANSIENT_MAX_RETRIES,
    baseDelayMs: AUTH_FETCH_TRANSIENT_BASE_DELAY_MS,
    jitterMin: AUTH_FETCH_TRANSIENT_JITTER_MIN,
    jitterMax: AUTH_FETCH_TRANSIENT_JITTER_MAX,
    random: Math.random,
    delay: (ms) => new Promise(resolve => setTimeout(resolve, ms)),
}

// Custom error class for database conflict detection
export class ConflictError extends Error {
    currentEtag: string
    /** Server guard code (e.g. ARCHIVE_GUARD_REJECTED); undefined for a plain etag conflict. */
    code?: string
    constructor(message: string, currentEtag: string, code?: string) {
        super(message)
        this.name = 'ConflictError'
        this.currentEtag = currentEtag
        this.code = code
    }
}

export interface ChatContentBackupWarning {
    message: string
    source: string
}

export interface DurableChatSaveResult {
    success: true
    durable: true
    backupWarning?: ChatContentBackupWarning
}

/** What a chat-content POST came to (see server POST /api/chat-content). */
export type ChatPostOutcome =
    | { status: 'ok', revision: string | null, durable?: DurableChatSaveResult }
    /** The delta prefix did not verify; send the whole chat. */
    | { status: 'base-mismatch' }
    /** The server holds another revision than the base this save named. */
    | { status: 'conflict', revision: string | null }

export interface ChatPostOptions {
    /** Delta: the prefix the server is expected to hold; `chat.message` carries the rest. */
    deltaBase?: { count: number, fp: string } | null
    /** Revision this save builds on. Absent for a chat the server does not hold yet. */
    baseRev?: string | null
    /** Id of the chat this one was forked from; the server then lists the new chat itself. */
    forkOf?: string
    /** Resolve only on a durable ACK; anything else throws DurableChatSaveError. */
    strict?: boolean
}

export class DurableChatSaveError extends Error {
    status: number
    source?: string
    constructor(message: string, status: number, source?: string) {
        super(message)
        this.name = 'DurableChatSaveError'
        this.status = status
        this.source = source

    }
}

export class StorageRequestError extends Error {
    constructor(
        message: string,
        public readonly op: string,
        public readonly status?: number,
        public readonly serverMessage?: string
    ) {
        super(message)
        this.name = 'StorageRequestError'
        Object.setPrototypeOf(this, StorageRequestError.prototype)
    }
}

// Thrown by importBackup when the server rejects a backup. `code` is the
// server's machine-readable reason (e.g. BACKUP_ENCRYPTED) so the UI can show
// a localized explanation instead of the raw message.
export class BackupImportError extends Error {
    constructor(message: string, public readonly code: string | null = null) {
        super(message)
        this.name = 'BackupImportError'
        Object.setPrototypeOf(this, BackupImportError.prototype)
    }
}

// Warning the server attaches to /api/patch responses when the most recent
// debounced persist failed (Stage 1 visibility — see issues.md).
export interface PersistWarning {
    timestamp: number
    message: string
    attemptedSize: number | null
    source: string
}

export interface PatchItemResult {
    success: boolean
    etag?: string
    persistWarning?: PersistWarning
    /** Set when the server's chat-internal-field guard rejected the patch. */
    chatGuardRejected?: boolean
    /** Server-side per-key hashes sent with a hash-mismatch 409. */
    hashDiagnostics?: PatchHashDiagnostics
    /** `code` / `error` of a 409 body, for logging which guard rejected the patch. */
    conflictCode?: string
    conflictError?: string
    /** Server stage timings on success (older servers omit them). */
    serverTimings?: PatchServerTimings
}

/** Hash fields a 409 or a full-write response may carry; null when absent. */
export function parseHashDiagnostics(data: any): PatchHashDiagnostics | null {
    if (!data || typeof data !== 'object') return null
    if (!(data.keyHashes || data.characterHashes || typeof data.serverHash === 'string')) return null
    return {
        serverHash: typeof data.serverHash === 'string' ? data.serverHash : undefined,
        keyHashes: data.keyHashes && typeof data.keyHashes === 'object' ? data.keyHashes : undefined,
        characterHashes: data.characterHashes && typeof data.characterHashes === 'object' ? data.characterHashes : undefined,
        duplicateCharIds: Array.isArray(data.duplicateCharIds) ? data.duplicateCharIds.filter((id: unknown) => typeof id === 'string') : undefined,
    }
}

export interface PatchHashDiagnostics {
    serverHash?: string
    /** Root key → hex hash of the server's current value. */
    keyHashes?: Record<string, string>
    /** chaId (or `#index` when missing) → hex hash of the server's stubbed character (first occurrence). */
    characterHashes?: Record<string, string>
    /** chaIds that repeat in the server's characters array. */
    duplicateCharIds?: string[]
}

export interface ExportBackupOptions {
    /** Strip NodeOnly-only inlay namespaces so upstream RisuAI can import it. */
    target?: 'upstream'
    /** Drop characters, chats and inlay images — a seed for a fresh instance. */
    mode?: 'settings'
    /**
     * Carry asset-pack module images. Defaults to true; set false to leave out
     * what is usually the bulk of a settings backup. Only meaningful with
     * `mode: 'settings'`.
     */
    moduleAssets?: boolean
}

/** Size breakdown backing the settings-only confirm dialog. */
export interface PluginStorageIndex {
    entries: { key: string, size: number, updatedAt?: number | null }[]
    migrated: boolean
}

export interface SettingsBackupEstimate {
    dbBytes: number
    baseAssets: { count: number, bytes: number }
    moduleAssets: { count: number, bytes: number, moduleCount: number }
}

/** Server-side RisuAI account import (server/node/risu-account-import.cjs). */
export type RisuAccountImportState =
    'idle' | 'preparing' | 'ready' | 'downloading' | 'paused' | 'needs-login' | 'downloaded' | 'applying'

export interface RisuAccountImportSummary {
    accountId: string
    characters: number
    chats: number
    assets: number
    assetsStaged: number
    cold: number
    coldStaged: number
    skipped: number
    unresolvedRemotes: number
    /** Blocks of the account database that could not be read (left out). */
    damaged: number
    damagedNames: string[]
    estimatedSeconds: number
}

export interface RisuAccountImportStep {
    done: number
    total: number
    bytes?: number
}

export interface RisuAccountImportStatus {
    state: RisuAccountImportState
    /** Set from the user's confirmation until the import is applied or cancelled; the app shows only the import screen. */
    blocking: boolean
    error: { message: string, code: string | null } | null
    accountId: string | null
    summary: RisuAccountImportSummary | null
    /** The account check (database, remote characters). */
    progress: { phase: 'database' | 'remotes', done: number, total: number | null, bytes: number } | null
    phase: 'cold' | 'assets' | 'apply' | null
    /** apply counts bytes. */
    steps: { cold: RisuAccountImportStep, assets: RisuAccountImportStep, apply: RisuAccountImportStep | null } | null
    remainingSeconds: number | null
    missingCount: number
    missing: { kind: 'asset' | 'cold', key: string, status: number, reason: 'not-found' | 'unreadable' }[]
    result: { missing: number, assetsRestored?: number, coldStorageFailed?: number, pluginStorageColdFailed?: number } | null
    /** Files already downloaded by a started import the server lost its plan for (after a restart). */
    staged: { files: number, total: number | null } | null
}

export class RisuAccountImportError extends Error {
    code: string | null
    status: number
    constructor(message: string, code: string | null, status: number) {
        super(message)
        this.code = code
        this.status = status
    }
}

export type AssetManifestTuple = [string, string] | [string, string, string]

export type AssetNameResolution = { resolved: Record<string, string>; fuzzy: string[] }

export interface AssetManifestDescriptor {
    id: string
    version: number
    count: number
    sha256: string
    ownerKind?: 'module' | 'character' | 'persona-module'
    ownerId?: string
}

export interface AssetManifestPage {
    total: number
    offset: number
    limit: number
    items: AssetManifestTuple[]
}

export type AssetManifestOperation =
    | { type: 'append'; item: AssetManifestTuple }
    | { type: 'insert'; index: number; item: AssetManifestTuple }
    | { type: 'remove'; index: number }
    | { type: 'rename'; index: number; name: string }
    | { type: 'replace'; index: number; item: AssetManifestTuple }

export class NodeStorage{
    private static readonly BULK_WRITE_CLIENT_BATCH = 20

    _lastDbEtag: string | null = null

    private _lastDbWriteDiagnostics: PatchHashDiagnostics | null = null
    authChecked = false
    private cachedJwt: { token: string; expiresAt: number } | null = null
    private refreshPending: Promise<string> | null = null
    private refreshTimer: ReturnType<typeof setTimeout> | undefined
    private refreshRetryDelay = 5000

    constructor(
        private readonly fetchFn: StorageFetch = defaultStorageFetch,
        private readonly retryOptions: Partial<AuthFetchRetryOptions> = {}
    ) {}

    async createAuth(forceRefresh = false){
        if (!forceRefresh && this.cachedJwt && this.cachedJwt.expiresAt > Date.now()) {
            return this.cachedJwt.token
        }
        try {
            return await this._refreshToken()
        } finally {
            this.authWaitEndedAt = performance.now()
        }
    }

    private authWaitEndedAt: number | null = null

    /**
     * When the shared authentication last finished a wait (a password prompt,
     * a login, a token refresh), as performance.now(); null before the first.
     * The save-error clock does not count that wait. Requests that found the
     * authentication ready leave it as it is.
     */
    authReadyAt(): number | null {
        return this.authWaitEndedAt
    }

    private cacheToken(token: string) {
        const payload = JSON.parse(Buffer.from(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8'))
        const receiptTime = Date.now()
        const remaining = Number.isFinite(payload.exp) && Number.isFinite(payload.iat)
            ? (payload.exp - payload.iat) * 1000
            : 5 * 60 * 1000
        this.cachedJwt = { token, expiresAt: receiptTime + remaining }
        if (Number.isFinite(remaining) && remaining > 0) {
            this.refreshRetryDelay = 5000
            this.scheduleTokenRefresh(remaining / 2)
        } else {
            this.scheduleTokenRefresh(this.refreshRetryDelay)
            this.refreshRetryDelay = Math.min(this.refreshRetryDelay * 2, 60000)
        }
    }

    private scheduleTokenRefresh(delay: number) {
        if (this.refreshTimer) clearTimeout(this.refreshTimer)
        this.refreshTimer = setTimeout(() => {
            this.refreshTimer = undefined
            void this._refreshToken().catch((error) => {
                console.error('[Auth] Background refresh failed:', error)
                this.scheduleTokenRefresh(this.refreshRetryDelay)
                this.refreshRetryDelay = Math.min(this.refreshRetryDelay * 2, 60000)
            })
        }, delay)
        ;(this.refreshTimer as any).unref?.()
    }

    // Issue at boot and renew after JWT refresh for headerless asset requests.
    private async initSession(token: string) {
        try {
            const status = await preflightRequest('/api/session', {
                method: 'POST',
                headers: { 'risu-auth': token },
            }, async (res) => res.status)
            if (status < 200 || status >= 300) throw new Error(`Session renewal failed with HTTP ${status}`)
        } catch (error) {
            console.warn('[Auth] Session renewal failed:', error)
        }
    }

    private async _refreshToken(): Promise<string> {
        if (this.refreshPending) return this.refreshPending
        this.refreshPending = this._doRefreshToken()
        try { return await this.refreshPending }
        finally { this.refreshPending = null }
    }

    private async _doRefreshToken(): Promise<string> {
        try {
            const data = await preflightRequest('/api/token/refresh', {
                method: 'POST',
                headers: { 'risu-auth': this.cachedJwt?.token ?? '' }
            }, async (res) => {
                if (!res.ok) throw new Error(`Token refresh failed with HTTP ${res.status}`)
                return await res.json()
            })
            this.cacheToken(data.token)
            void this.initSession(data.token)
            return data.token
        } catch {
            this.authChecked = false
            // Renew the session after recovery so token refresh never waits for it.
            await this.checkAuth(false)
            if (!this.cachedJwt || this.cachedJwt.expiresAt <= Date.now()) {
                this.authChecked = false
                throw new Error('Authentication did not issue an unexpired token')
            }
            void this.initSession(this.cachedJwt.token)
            return this.cachedJwt.token
        }
    }

    private async loginWithPassword(password: string) {
        const { status, data } = await preflightRequest('/api/login', {
            method: "POST",
            body: JSON.stringify({ password }),
            headers: {
                'content-type': 'application/json'
            }
        }, async (response) => ({
            status: response.status,
            // A success must carry JSON; an error body is optional.
            data: response.ok ? await response.json() : await response.json().catch(() => null),
        }))

        if(status === 429){
            notifyError(`Too many attempts. Please wait and try again later.`)
            await waitAlert()
            throw new Error('Too many login attempts')
        }

        if(status < 200 || status >= 300){
            throw new Error(data?.error ?? 'Node login failed')
        }

        if (data.token) {
            this.cacheToken(data.token)
        }
        this.authChecked = true
    }

    private async shouldRetryAuth(response: Response) {
        if(response.status !== 400 && response.status !== 401){
            return false
        }

        try {
            const data = await response.clone().json()
            return [
                'No auth header',
                'Invalid Signature',
                'Token Expired'
            ].includes(data?.error)
        } catch {
            return false
        }
    }

    private getAuthFetchRetryOptions(): AuthFetchRetryOptions {
        return {
            ...defaultAuthFetchRetryOptions,
            ...this.retryOptions,
        }
    }

    private getTransientRetryDelay(attempt: number, options: AuthFetchRetryOptions): number {
        if (options.baseDelayMs <= 0) return 0
        const jitterRange = options.jitterMax - options.jitterMin
        const jitter = options.jitterMin + (options.random() * jitterRange)
        return options.baseDelayMs * (2 ** attempt) * jitter
    }

    private isAbortError(error: unknown): boolean {
        return error instanceof DOMException && error.name === 'AbortError'
            || error instanceof Error && error.name === 'AbortError'
    }

    private isTransientStatus(status: number): boolean {
        return AUTH_FETCH_TRANSIENT_STATUS.has(status)
    }

    private abortReason(signal: AbortSignal): unknown {
        return (signal as AbortSignal & { reason?: unknown }).reason
            ?? new DOMException('The operation was aborted.', 'AbortError')
    }

    private async authFetch(input: RequestInfo | URL, init: RequestInit = {}, retry = true, deadline?: SaveDeadline) {
        const retryOptions = this.getAuthFetchRetryOptions()
        let transientRetries = 0

        while (true) {
            if (init.signal?.aborted) {
                throw this.abortReason(init.signal)
            }

            try {
                const response = await this.authFetchOnce(input, init, retry, deadline)
                if (!this.isTransientStatus(response.status) || transientRetries >= retryOptions.maxRetries) {
                    return response
                }

                const delayMs = this.getTransientRetryDelay(transientRetries, retryOptions)
                transientRetries += 1
                await retryOptions.delay(delayMs)
            } catch (error) {
                if (init.signal?.aborted || this.isAbortError(error)) {
                    throw error
                }
                // Only genuine network failures retry — fetch rejects those as
                // TypeError. Auth/login errors and bugs must surface at once.
                if (!(error instanceof TypeError)) {
                    throw error
                }
                if (transientRetries >= retryOptions.maxRetries) {
                    throw error
                }

                const delayMs = this.getTransientRetryDelay(transientRetries, retryOptions)
                transientRetries += 1
                await retryOptions.delay(delayMs)
            }
        }
    }

    private saveNoAnswerStreak = 0

    /**
     * authFetch for an autosave request (see SAVE_RESPONSE_BASE_MS). The
     * deadlines double with each no-answer in a row and start over once a
     * save request is answered in full (its body read to the end, or none).
     */
    private async authFetchForSave(input: string, init: RequestInit, uploadBytes: number): Promise<Response> {
        const scale = 2 ** this.saveNoAnswerStreak
        const deadline: SaveDeadline = {
            responseMs: saveResponseDeadlineMs(uploadBytes) * scale,
            idleMs: SAVE_BODY_IDLE_MS * scale,
            abort: () => {},
            onDone: () => { this.saveNoAnswerStreak = 0 },
            onIdle: () => { this.saveNoAnswerStreak += 1 },
        }
        try {
            return await this.authFetch(input, init, true, deadline)
        } catch (error) {
            if (isRequestTimeout(error)) this.saveNoAnswerStreak += 1
            throw error
        }
    }

    /**
     * The fetch of a save request, cut off at its deadline. Only this part is
     * timed: the shared authentication before it waits as long as it takes,
     * so nothing times out while the password prompt is open.
     */
    private async fetchWithinDeadline(input: RequestInfo | URL, init: RequestInit, deadline: SaveDeadline): Promise<Response> {
        const controller = new AbortController()
        const callerSignal = init.signal
        if (callerSignal) {
            if (callerSignal.aborted) throw this.abortReason(callerSignal)
            callerSignal.addEventListener('abort', () => controller.abort(this.abortReason(callerSignal)), { once: true })
        }
        deadline.abort = () => controller.abort()
        let cancelTimer: () => void = () => {}
        // Raced as well as aborted: a fetch that ignores the abort must end too.
        const timeout = new Promise<never>((_resolve, reject) => {
            cancelTimer = startLongTimer(deadline.responseMs, () => {
                const error = new DOMException(`No response within ${deadline.responseMs}ms: ${String(input)}`, 'TimeoutError')
                reject(error)
                controller.abort(error)
            })
        })
        try {
            return await Promise.race([this.fetchFn(input, { ...init, signal: controller.signal }), timeout])
        } finally {
            cancelTimer()
        }
    }

    private async authFetchOnce(input: RequestInfo | URL, init: RequestInit = {}, retry = true, deadline?: SaveDeadline) {
        await this.checkAuth()
        const headers = new Headers(init.headers)
        headers.set('risu-auth', await this.createAuth())
        if (init.signal?.aborted) {
            throw this.abortReason(init.signal)
        }

        // Storage calls share one URL per endpoint and differ only by headers,
        // so Chrome's HTTP cache can serialize them on one cache entry. An asset
        // read once sat "Stalled" forever without ever reaching the server.
        const request: RequestInit = {
            cache: 'no-store',
            ...init,
            headers
        }
        let response = deadline
            ? await this.fetchWithinDeadline(input, request, deadline)
            : await this.fetchFn(input, request)
        // Watched from here on: the auth check below reads an error body too.
        if (deadline) response = withBodyIdleTimeout(response, deadline.idleMs, deadline.abort, String(input), deadline)

        if(retry && await this.shouldRetryAuth(response)){
            this.authChecked = false
            this.cachedJwt = null
            await this.checkAuth()
            return this.authFetchOnce(input, init, false, deadline)
        }

        return response
    }

    private async readStorageServerMessage(response: Response): Promise<string | undefined> {
        try {
            const data = await response.clone().json()
            return typeof data?.error === 'string' ? data.error : undefined
        } catch (error) {
            // A save request whose error body stopped arriving: report that,
            // not an error without detail (see SAVE_RESPONSE_BASE_MS).
            if (isRequestTimeout(error)) throw error
            return undefined
        }
    }

    private buildStorageRequestMessage(op: string, status?: number, serverMessage?: string): string {
        let message = status === 413 && (op === 'setItem' || op === 'setItems')
            ? language.errors.storageRequestTooLarge
            : `${op} failed${status ? ` with HTTP ${status}` : ''}`
        if (serverMessage) {
            message += `: ${serverMessage}`
        }
        return message
    }

    private async storageRequestError(op: string, response: Response): Promise<StorageRequestError> {
        const serverMessage = await this.readStorageServerMessage(response)
        return new StorageRequestError(
            this.buildStorageRequestMessage(op, response.status, serverMessage),
            op,
            response.status,
            serverMessage
        )
    }

    /**
     * signal: stops the write (inlay writes pass the generation's).
     * saveDeadline: an autosave write, cut off like the other save requests (SAVE_RESPONSE_BASE_MS).
     */
    async setItem(key:string, value:Uint8Array, etag?:string, signal?:AbortSignal, options?: { saveDeadline?: boolean }) {
        const headers: Record<string, string> = {
            'content-type': 'application/octet-stream',
            'file-path': Buffer.from(key, 'utf-8').toString('hex')
        }
        if (etag) {
            headers['x-if-match'] = etag
        }
        const init: RequestInit = {
            method: "POST",
            body: value as any,
            headers,
            signal
        }
        const da = options?.saveDeadline
            ? await this.authFetchForSave('/api/write', init, value.byteLength)
            : await this.authFetch('/api/write', init)
        if(da.status === 409){
            const data = await da.json()
            throw new ConflictError(data.error, data.currentEtag, typeof data.code === 'string' ? data.code : undefined)
        }
        if(da.status < 200 || da.status >= 300){
            throw await this.storageRequestError('setItem', da)
        }
        const data = await da.json()
        if(data.error){
            throw data.error
        }
        const nextEtag = data.etag as string | undefined
        if (key === 'database/database.bin' && nextEtag) {
            this._lastDbEtag = nextEtag
        }
        if (key === 'database/database.bin') {
            this._lastDbWriteDiagnostics = parseHashDiagnostics(data)
        }
    }

    /** Hashes of the view the last database.bin full write persisted; consumed once. */
    takeDbWriteDiagnostics(): PatchHashDiagnostics | null {
        const diagnostics = this._lastDbWriteDiagnostics
        this._lastDbWriteDiagnostics = null
        return diagnostics
    }
    /** saveDeadline: a read of the autosave cycle, cut off like the save requests (SAVE_RESPONSE_BASE_MS). */
    async getItem(key:string, options?: { saveDeadline?: boolean }):Promise<Buffer> {
        const headers: Record<string, string> = {
            'file-path': Buffer.from(key, 'utf-8').toString('hex')
        }

        // database.bin keeps HTTP revalidation (304 on an unchanged boot).
        const cache: RequestCache = key === 'database/database.bin' ? 'default' : 'no-store'
        const init: RequestInit = { method: "GET", headers, cache }
        const da = options?.saveDeadline
            ? await this.authFetchForSave('/api/read', init, 0)
            : await this.authFetch('/api/read', init)
        if(da.status < 200 || da.status >= 300){
            throw await this.storageRequestError('getItem', da)
        }

        const data = Buffer.from(await da.arrayBuffer())

        // Capture ETag for database.bin, only once its data has arrived: a
        // read that fails midway must leave the revision this client holds.
        const etag = da.headers.get('x-db-etag')
        if (etag) {
            this._lastDbEtag = etag
        }

        if (data.length === 0){
            return null
        }

        return data
    }
    async keys(prefix: string = ''):Promise<string[]>{
        const headers: Record<string, string> = {
        }
        if (prefix) {
            headers['key-prefix'] = prefix
        }
        const da = await this.authFetch('/api/list', {
            method: "GET",
            headers
        })
        if(da.status < 200 || da.status >= 300){
            throw await this.storageRequestError('listItem', da)
        }
        const data = await da.json()
        if(data.error){
            throw data.error
        }
        return data.content
    }
    async removeItem(key:string){
        const da = await this.authFetch('/api/remove', {
            method: "GET",
            headers: {
                'file-path': Buffer.from(key, 'utf-8').toString('hex')
            }
        })
        if(da.status < 200 || da.status >= 300){
            throw await this.storageRequestError('removeItem', da)
        }
        const data = await da.json()
        if(data.error){
            throw data.error
        }
    }

    private testAuth(): Promise<any> {
        return preflightRequest('/api/test_auth', {
            headers: {
                'risu-auth': this.cachedJwt?.token ?? ''
            }
        }, (res) => res.json())
    }

    private passwordPromptsOpen = 0

    /** A password prompt of the shared authentication is waiting for the user. */
    isWaitingForPassword(): boolean {
        return this.passwordPromptsOpen > 0
    }

    private async askPassword(message: string): Promise<string> {
        this.passwordPromptsOpen += 1
        try {
            return await alertInput(message, undefined, undefined, { hideText: true })
        } finally {
            this.passwordPromptsOpen -= 1
        }
    }

    private authPending: Promise<void> | null = null
    private async checkAuth(initializeSession = true) {
        if (this.authChecked) return
        try {
            this.authPending ??= this.runAuthCheck().finally(() => { this.authPending = null })
            await this.authPending
            if (initializeSession && this.cachedJwt) await this.initSession(this.cachedJwt.token)
        } finally {
            // Also when it failed (a wrong password after a long prompt).
            this.authWaitEndedAt = performance.now()
        }
    }
    private async runAuthCheck() {
        const initializeSession = false

        if(!this.authChecked){
            const data = await this.testAuth()

            if(data.status === 'unset'){
                const input = await digestPassword(await this.askPassword(language.setNodePassword))
                const passwordSet = await preflightRequest('/api/set_password',{
                    method: "POST",
                    body:JSON.stringify({
                        password: input 
                    }),
                    headers: {
                        'content-type': 'application/json'
                    }
                }, async (res) => res.ok, async () => {
                    // The send that got no answer may have set the password,
                    // and the server refuses a second one ("already set"):
                    // ask before sending it again.
                    const state = await this.testAuth()
                    if (state?.status === 'unset') return null
                    if (state?.status === 'success' || state?.status === 'incorrect') return { settled: true }
                    // Neither says whether a password exists: fail this
                    // attempt, and the save loop tries again later.
                    throw new Error(`test_auth gave an unexpected answer while setting the node password: ${JSON.stringify({ status: state?.status, error: state?.error })}`)
                })

                if(!passwordSet){
                    throw new Error('Failed to set node password')
                }

                await this.loginWithPassword(input)
                if (initializeSession && this.cachedJwt) await this.initSession(this.cachedJwt.token)
                return
            }
            else if(data.status === 'incorrect'){
                const input = await digestPassword(await this.askPassword(language.inputNodePassword))
                await this.loginWithPassword(input)
                if (initializeSession && this.cachedJwt) await this.initSession(this.cachedJwt.token)
                return
            }
            else{
                if (data.status !== 'success' || !data.token) {
                    throw new Error('Authentication did not issue a token')
                }
                if (data.token) {
                    this.cacheToken(data.token)
                }
                this.authChecked = true
            }
            if (initializeSession && this.cachedJwt) await this.initSession(this.cachedJwt.token)
        }
    }

    listItem = this.keys

    /** Set cached ETag for database.bin */
    setDbEtag(etag: string | null) {
        this._lastDbEtag = etag
    }

    async patchItem(key: string, patchData: { patch: any[], expectedHash: string }): Promise<PatchItemResult> {
        const body = JSON.stringify(patchData)
        // The deadline is sized by body.length * 3, an upper bound on its UTF-8
        // bytes, so a large patch is not encoded a second time just for that.
        const da = await this.authFetchForSave('/api/patch', {
            method: "POST",
            body,
            headers: {
                'content-type': 'application/json',
                'file-path': Buffer.from(key, 'utf-8').toString('hex')
            }
        }, body.length * 3)

        if (da.status === 409) {
            const data = await da.json()
            // The server's etag is returned for the caller to compare, not
            // adopted: if it differs from the one this client last synced
            // against, someone else wrote in between, and adopting it would
            // let the full-write fallback pass x-if-match and overwrite them.
            const currentEtag = data.currentEtag as string | undefined
            // Server signals chat-guard rejection via explicit fields. The
            // error string fallback is kept for forward-compat with deployed
            // servers that haven't shipped the explicit fields yet.
            const rejectedByChatGuard = data.chatGuardRejected === true
                || data.code === 'CHAT_GUARD_REJECTED'
                || (typeof data.error === 'string' && data.error.includes('chat-internal field ops'))
            return {
                success: false,
                etag: currentEtag,
                chatGuardRejected: rejectedByChatGuard,
                hashDiagnostics: parseHashDiagnostics(data) ?? undefined,
                conflictCode: typeof data.code === 'string' ? data.code : undefined,
                conflictError: typeof data.error === 'string' ? data.error : undefined,
            }
        }
        if (da.status === 423) {
            // A started RisuAI account import refuses every write; the full
            // write it would fall back to (a whole-database encode) is
            // refused the same way, so fail the save attempt instead.
            throw await this.storageRequestError('patchItem', da)
        }
        if (da.status < 200 || da.status >= 300) {
            // Surface the server's error detail — without this the browser
            // console shows nothing while every save silently falls back to
            // a full write.
            const body = await da.text().catch((error) => {
                if (isRequestTimeout(error)) throw error
                return ''
            })
            console.error(`[Patch] Server rejected patch (${da.status}):`, body)
            return { success: false }
        }
        const data = await da.json()
        if (data.error) {
            return { success: false }
        }
        const nextEtag = data.etag as string | undefined
        if (key === 'database/database.bin' && nextEtag) {
            this._lastDbEtag = nextEtag
        }
        const persistWarning = data.persistWarning as PersistWarning | undefined
        const serverTimings = data.timings && typeof data.timings === 'object'
            ? data.timings as PatchServerTimings
            : undefined
        return { success: true, etag: nextEtag, persistWarning, serverTimings }
    }

    // ── Bulk asset operations (3-2-B) ──────────────────────────────────────────
    async getItems(keys: string[]): Promise<{key: string, value: Buffer}[]> {
        const da = await this.authFetch('/api/assets/bulk-read', {
            method: 'POST',
            body: JSON.stringify(keys),
            headers: {
                'content-type': 'application/json',
                'accept': 'application/octet-stream'
            }
        })
        if (da.status < 200 || da.status >= 300) throw 'getItems Error'

        const ct = da.headers.get('content-type') || ''
        if (ct.includes('application/octet-stream')) {
            // Binary protocol: [count(4)] then per entry: [keyLen(4)][key][valLen(4)][value]
            const buf = Buffer.from(await da.arrayBuffer())
            let offset = 0
            const count = buf.readUInt32BE(offset); offset += 4
            const results: {key: string, value: Buffer}[] = []
            for (let i = 0; i < count; i++) {
                const keyLen = buf.readUInt32BE(offset); offset += 4
                const key = buf.subarray(offset, offset + keyLen).toString('utf-8'); offset += keyLen
                const valLen = buf.readUInt32BE(offset); offset += 4
                const value = buf.subarray(offset, offset + valLen) as Buffer; offset += valLen
                results.push({ key, value })
            }
            return results
        }

        // Fallback: JSON+base64
        const results: {key: string, value: string}[] = await da.json()
        return results.map(r => ({ key: r.key, value: Buffer.from(r.value, 'base64') }))
    }

    async setItems(entries: {key: string, value: Uint8Array}[]) {
        for (let i = 0; i < entries.length; i += NodeStorage.BULK_WRITE_CLIENT_BATCH) {
            const batch = entries.slice(i, i + NodeStorage.BULK_WRITE_CLIENT_BATCH)
            const body = batch.map(e => ({
                key: e.key,
                value: Buffer.from(e.value).toString('base64')
            }))
            const da = await this.authFetch('/api/assets/bulk-write', {
                method: 'POST',
                body: JSON.stringify(body),
                headers: {
                    'content-type': 'application/json'
                }
            })
            if (da.status < 200 || da.status >= 300) throw await this.storageRequestError('setItems', da)
        }
    }

    // ── Lazy asset-reference manifests ────────────────────────────────────────
    async getAssetManifestPage(
        manifest: string | AssetManifestDescriptor,
        options: { offset?: number; limit?: number; search?: string } = {},
    ): Promise<AssetManifestPage> {
        const descriptor = typeof manifest === 'string' ? null : manifest
        let manifestId = typeof manifest === 'string' ? manifest : manifest.id
        const params = new URLSearchParams()
        if (options.offset != null) params.set('offset', String(options.offset))
        if (options.limit != null) params.set('limit', String(options.limit))
        if (options.search) params.set('search', options.search)
        // The server caches pages as immutable (content-addressed ids); the
        // format version in the URL keeps a newer client from reading a page
        // shape cached by an older one.
        if (descriptor?.version != null) params.set('v', String(descriptor.version))
        const query = params.toString()
        for (let attempt = 0; attempt < 2; attempt++) {
            const da = await this.authFetch(`/api/asset-manifests/${encodeURIComponent(manifestId)}${query ? `?${query}` : ''}`)
            if (da.ok) return await da.json()
            if (da.status !== 404 || !descriptor?.ownerKind || !descriptor.ownerId || attempt > 0) {
                throw new Error(`asset manifest read error: ${da.status}`)
            }

            // Superseded manifest rows are pruned on activation. A 404 for a
            // descriptor that carries owner information means the client must
            // refresh the owner's live descriptor and retry once.
            const live = await this.getAssetManifestOwner(descriptor.ownerKind, descriptor.ownerId)
            if (!live) throw new Error('asset manifest owner is no longer live')
            Object.assign(descriptor, live)
            manifestId = live.id
        }
        throw new Error('asset manifest read retry exhausted')
    }

    async getAssetManifestOwner(ownerKind: string, ownerId: string): Promise<AssetManifestDescriptor | null> {
        const da = await this.authFetch(
            `/api/asset-manifests/owner/${encodeURIComponent(ownerKind)}/${encodeURIComponent(ownerId)}`,
        )
        if (da.status === 404) return null
        if (!da.ok) throw new Error(`asset manifest owner read error: ${da.status}`)
        return await da.json()
    }

    async getAllAssetManifestItems(manifest: AssetManifestDescriptor): Promise<AssetManifestTuple[]> {
        const pageSize = 500
        // Pages are fetched in parallel: sequential paging cost one RTT per
        // 500 assets (a 5,000-asset manifest = ~10 round trips), which is
        // what made warming the manifest cache slow over remote links.
        // getAssetManifestPage may refresh the descriptor in place when the
        // revision was superseded mid-flight; tuples from two revisions must
        // never mix, so any id change discards everything and restarts
        // against the fresh descriptor.
        for (let attempt = 0; attempt < 3; attempt++) {
            const requestedManifestId = manifest.id
            const count = manifest.count
            if (count <= 0) return []
            const pageCount = Math.ceil(count / pageSize)
            const pages = await Promise.all(Array.from({ length: pageCount }, (_, i) =>
                this.getAssetManifestPage(manifest, { offset: i * pageSize, limit: pageSize }),
            ))
            if (manifest.id !== requestedManifestId) continue
            const items = pages.flatMap((page) => page.items)
            if (items.length !== count) {
                throw new Error(`asset manifest count mismatch: expected ${count}, got ${items.length}`)
            }
            return items
        }
        throw new Error('asset manifest kept changing while loading; retry exhausted')
    }

    async resolveAssetManifestNames(
        owners: Array<{ kind?: string; ownerId?: string; manifestId?: string; fuzzy?: boolean }>,
        names: string[],
        maxDistance: number,
    ): Promise<AssetNameResolution> {
        const da = await this.authFetch('/api/asset-manifests/resolve', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ owners, names, maxDistance }),
        })
        if (!da.ok) throw new Error(`asset manifest resolve error: ${da.status}`)
        const body = await da.json()
        // `fuzzy` lists the names only the fuzzy fallback matched (older
        // servers omit it: treat everything as exact, as before).
        return { resolved: body.resolved ?? {}, fuzzy: Array.isArray(body.fuzzy) ? body.fuzzy : [] }
    }

    async editAssetManifest(
        ownerKind: string,
        ownerId: string,
        expectedManifestId: string,
        operations: AssetManifestOperation[],
    ): Promise<AssetManifestDescriptor> {
        const da = await this.authFetch(
            `/api/asset-manifests/owner/${encodeURIComponent(ownerKind)}/${encodeURIComponent(ownerId)}`,
            {
                method: 'PATCH',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ expectedManifestId, operations }),
            },
        )
        if (da.status === 409) {
            const body = await da.json().catch(() => ({}))
            const error = new ConflictError('Asset manifest revision conflict', '') as ConflictError & {
                current?: AssetManifestDescriptor
            }
            error.current = body?.current
            throw error
        }
        if (!da.ok) throw new Error(`asset manifest edit error: ${da.status}`)
        return await da.json()
    }

    /** Hands the backup export to the browser's own download manager. */
    async downloadBackupExport(opts?: ExportBackupOptions): Promise<void> {
        const params = new URLSearchParams()
        if (opts?.target === 'upstream') params.set('target', 'upstream')
        if (opts?.mode === 'settings') params.set('mode', 'settings')
        if (opts?.moduleAssets === false) params.set('moduleAssets', '0')
        const query = params.toString()
        await this.startCookieDownload(query ? `/api/backup/export?${query}` : '/api/backup/export')
    }

    // A backup is streamed by the browser's download manager straight to disk
    // instead of relayed through this tab (whose memory Safari fills with the
    // whole file, and which non-secure origins route through a third-party
    // page). The GET authenticates with the session cookie, so refresh it
    // first.
    private async startCookieDownload(url: string): Promise<void> {
        const res = await fetch('/api/session', {
            method: 'POST',
            headers: { 'risu-auth': await this.createAuth() },
        })
        if (!res.ok) throw new Error(`session refresh failed: ${res.status}`)
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = ''
        anchor.style.display = 'none'
        document.body.appendChild(anchor)
        anchor.click()
        anchor.remove()
    }

    // Key names + sizes only; values stay on the server until read per key.
    async getPluginStorageIndex(): Promise<PluginStorageIndex> {
        const da = await this.authFetch('/api/plugin-storage/index', { method: 'GET' })
        if (da.status < 200 || da.status >= 300) throw await this.storageRequestError('pluginStorageIndex', da)
        return await da.json()
    }

    // Streams every plugin-storage value (NDJSON `[key, json]` per line).
    async getPluginStorageAll(onEntry: (key: string, text: string) => void): Promise<void> {
        const da = await this.authFetch('/api/plugin-storage/all', { method: 'GET' })
        if (da.status < 200 || da.status >= 300) throw await this.storageRequestError('pluginStorageAll', da)
        const reader = da.body!.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        while (true) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            const lines = buffer.split('\n')
            buffer = lines.pop()!
            for (const line of lines) {
                if (!line) continue
                const [key, text] = JSON.parse(line)
                onEntry(key, text)
            }
        }
        buffer += decoder.decode()
        if (buffer.trim()) {
            const [key, text] = JSON.parse(buffer)
            onEntry(key, text)
        }
    }

    async settingsBackupEstimate(): Promise<SettingsBackupEstimate> {
        const da = await this.authFetch('/api/backup/export/settings-estimate')
        if (da.status < 200 || da.status >= 300) throw `settings estimate error: ${da.status}`
        return await da.json()
    }

    async prepareImport(size: number): Promise<void> {
        const da = await this.authFetch('/api/backup/import/prepare', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ size }),
        })
        if (da.status === 409) throw new Error('Another import is already in progress')
        if (da.status === 413) throw new Error('Backup file is too large')
        if (da.status === 507) {
            const body = await da.json().catch(() => ({}))
            const avail = body.available != null ? ` (available: ${Math.round(body.available / 1024 / 1024)} MB)` : ''
            throw new Error(`Insufficient disk space${avail}`)
        }
        if (da.status < 200 || da.status >= 300) throw new Error(`backup prepare error: ${da.status}`)
    }

    async importBackup(
        file: Blob,
        onProgress?: (loaded: number, total: number) => void
    ): Promise<{ok: boolean, assetsRestored: number, coldStorageFailed?: number, pluginStorageColdFailed?: number}> {
        await this.prepareImport(file.size)
        const authHeader = await this.createAuth()

        return await new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest()
            xhr.open('POST', '/api/backup/import')
            xhr.setRequestHeader('content-type', 'application/x-risu-backup')
            xhr.setRequestHeader('risu-auth', authHeader)
            // Opt into NDJSON streaming so the server keeps the response socket
            // alive during long post-upload work — prevents reverse-proxy 502s.
            xhr.setRequestHeader('accept', 'application/x-ndjson')

            let uploadComplete = false
            xhr.upload.onprogress = (event) => {
                if (event.lengthComputable) {
                    onProgress?.(event.loaded, event.total)
                }
            }
            xhr.upload.onload = () => { uploadComplete = true }

            let parsedIndex = 0
            let leftover = ''
            let result: {ok: boolean, assetsRestored: number, coldStorageFailed?: number, pluginStorageColdFailed?: number} | null = null
            let serverErrorMsg: string | null = null
            let serverErrorCode: string | null = null

            const drainNdjson = () => {
                const text = xhr.responseText
                if (text.length <= parsedIndex) return
                leftover += text.slice(parsedIndex)
                parsedIndex = text.length
                const lines = leftover.split('\n')
                leftover = lines.pop() ?? ''
                for (const line of lines) {
                    if (!line) continue
                    let msg: any
                    try { msg = JSON.parse(line) } catch { continue }
                    if (msg.type === 'progress' && uploadComplete) {
                        // After upload finishes, surface server-side processing
                        // progress through the same callback for UI continuity.
                        onProgress?.(msg.bytes, msg.totalBytes)
                    } else if (msg.type === 'done') {
                        result = msg
                    } else if (msg.type === 'error') {
                        serverErrorMsg = typeof msg.message === 'string' ? msg.message : 'backup import failed'
                        serverErrorCode = typeof msg.code === 'string' ? msg.code : null
                    }
                    // Ignore 'heartbeat' and unknown event types.
                }
            }

            xhr.onprogress = drainNdjson
            xhr.onerror = () => reject(new Error('backup import request failed'))
            xhr.onload = () => {
                if (xhr.status < 200 || xhr.status >= 300) {
                    let msg = `backup import error: ${xhr.status}`
                    try {
                        const body = JSON.parse(xhr.responseText)
                        if (body?.error) msg = String(body.error)
                    } catch {}
                    reject(new Error(msg))
                    return
                }
                drainNdjson()
                if (serverErrorMsg) reject(new BackupImportError(serverErrorMsg, serverErrorCode))
                else if (result) resolve(result)
                else reject(new Error('backup import: no result received'))
            }

            xhr.send(file)
        })
    }

    // ── Server-side backup ─────────────────────────────────────────────────────

    async saveServerBackup(
        onProgress?: (current: number, total: number, bytes: number, totalBytes: number) => void
    ): Promise<{ok: boolean, filename: string, size: number, dir?: string, warnings?: string[]}> {
        const da = await this.authFetch('/api/backup/server/save', {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
            },
        })
        if (da.status < 200 || da.status >= 300) {
            const body = await da.json().catch(() => ({}))
            throw new Error(body.error || `server backup save error: ${da.status}`)
        }

        const reader = da.body!.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        let result: {ok: boolean, filename: string, size: number, dir?: string, warnings?: string[]} | null = null

        while (true) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            const lines = buffer.split('\n')
            buffer = lines.pop()!
            for (const line of lines) {
                if (!line) continue
                const msg = JSON.parse(line)
                if (msg.type === 'progress') {
                    onProgress?.(msg.current, msg.total, msg.bytes, msg.totalBytes)
                } else if (msg.type === 'done') {
                    result = msg
                } else if (msg.type === 'error') {
                    throw new Error(msg.message)
                }
            }
        }
        if (!result) throw new Error('Server backup: no result received')
        return result
    }

    async listServerBackups(): Promise<{backups: Array<{filename: string, size: number, createdAt: number}>}> {
        const da = await this.authFetch('/api/backup/server/list')
        if (da.status < 200 || da.status >= 300) throw new Error(`server backup list error: ${da.status}`)
        return da.json()
    }

    async restoreServerBackup(
        filename: string,
        onProgress?: (bytes: number, totalBytes: number) => void
    ): Promise<{ok: boolean, assetsRestored: number, coldStorageFailed?: number, pluginStorageColdFailed?: number}> {
        const da = await this.authFetch('/api/backup/server/restore', {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
            },
            body: JSON.stringify({ filename }),
        })
        if (da.status === 404) throw new Error('Backup file not found')
        if (da.status === 409) throw new Error('Another import is already in progress')
        if (da.status < 200 || da.status >= 300) {
            const body = await da.json().catch(() => ({}))
            throw new Error(body.error || `server backup restore error: ${da.status}`)
        }

        const reader = da.body!.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        let result: {ok: boolean, assetsRestored: number, coldStorageFailed?: number, pluginStorageColdFailed?: number} | null = null

        while (true) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            const lines = buffer.split('\n')
            buffer = lines.pop()!
            for (const line of lines) {
                if (!line) continue
                const msg = JSON.parse(line)
                if (msg.type === 'progress') {
                    onProgress?.(msg.bytes, msg.totalBytes)
                } else if (msg.type === 'done') {
                    result = msg
                } else if (msg.type === 'error') {
                    throw new Error(msg.message)
                }
            }
        }
        if (!result) throw new Error('Server backup restore: no result received')
        return result
    }

    async deleteServerBackup(filename: string): Promise<void> {
        const da = await this.authFetch(`/api/backup/server/${encodeURIComponent(filename)}`, {
            method: 'DELETE',
        })
        if (da.status === 404) throw new Error('Backup file not found')
        if (da.status < 200 || da.status >= 300) throw new Error(`server backup delete error: ${da.status}`)
    }

    async downloadServerBackup(filename: string): Promise<void> {
        await this.startCookieDownload(`/api/backup/server/download/${encodeURIComponent(filename)}`)
    }

    // ── RisuAI account import ───────────────────────────────────────────────

    private async risuAccountRequest<T>(urlPath: string, init: RequestInit = {}): Promise<T> {
        if (!this.authChecked) await this.checkAuth()
        const da = await this.authFetch(urlPath, init)
        const ok = da.status >= 200 && da.status < 300
        // A success body that is cut off must fail, not read as an empty
        // answer; only an error answer may lack a JSON body.
        const body = ok ? await da.json() : await da.json().catch(() => ({}))
        if (!ok) {
            throw new RisuAccountImportError(body.error || `RisuAI account import error: ${da.status}`, body.code ?? null, da.status)
        }
        return body as T
    }

    private postRisuAccount<T>(action: string, body: unknown = {}): Promise<T> {
        return this.risuAccountRequest<T>(`/api/risu-account/${action}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        })
    }

    getRisuAccountImportConfig(): Promise<{ loginUrl: string, loginOrigin: string }> {
        return this.risuAccountRequest('/api/risu-account/config')
    }

    getRisuAccountImportStatus(): Promise<RisuAccountImportStatus> {
        return this.risuAccountRequest('/api/risu-account/status')
    }

    /** Starts reading the account database; poll the status for the summary. */
    async prepareRisuAccountImport(token: string, id: string): Promise<void> {
        await this.postRisuAccount('prepare', { token, id })
    }

    async startRisuAccountDownload(): Promise<void> {
        await this.postRisuAccount('download')
    }

    async cancelRisuAccountImport(): Promise<void> {
        await this.postRisuAccount('cancel')
    }

    /** Applies a download that has missing items; poll the status for the outcome. */
    async applyRisuAccountImport(): Promise<void> {
        await this.postRisuAccount('apply')
    }

    // ── Chat content (runtime lazy load) ────────────────────────────────────

    async fetchChatContent(chaId: string, chatIndex: number, chatId: string): Promise<any | null> {
        const da = await this.authFetch(`/api/chat-content/${encodeURIComponent(chaId)}/${chatIndex}`, {
            headers: { 'x-chat-id': chatId },
        })
        if (da.status === 404) return null
        if (da.status < 200 || da.status >= 300) throw new Error(`fetchChatContent error: ${da.status}`)
        const buffer = new Uint8Array(await da.arrayBuffer())
        return normalizeChat(await decodeRisuSave(buffer))
    }

    private chatSaveChains = new Map<string, Promise<unknown>>()

    enqueueChatSave<T>(chaId: string, chatId: string, save: () => Promise<T>): Promise<T> {
        const key = JSON.stringify([chaId, chatId])
        const previous = this.chatSaveChains.get(key) ?? Promise.resolve()
        const next = previous.then(save, save)
        this.chatSaveChains.set(key, next)
        const cleanup = () => {
            if (this.chatSaveChains.get(key) === next) this.chatSaveChains.delete(key)
        }
        void next.then(cleanup, cleanup)
        return next
    }

    /**
     * Chat delta sync (see server `sendChatContent`): with a base, the server
     * answers with only the messages after it when the prefix verifies —
     * `deltaBase` is then set and `chat.message` holds just the rest.
     */
    async fetchChatContentDelta(
        chaId: string, chatIndex: number, chatId: string,
        base: { count: number, fp: string } | null,
        baseRev?: string | null,
        /** saveDeadline: a read inside the chat's save queue, cut off like the save requests (SAVE_RESPONSE_BASE_MS). */
        options?: { saveDeadline?: boolean },
    ): Promise<{ chat: any, deltaBase: number | null, revision: string | null } | { notModified: true, revision: string | null } | null> {
        const headers: Record<string, string> = { 'x-chat-id': chatId }
        if (base) {
            headers['x-chat-base-count'] = String(base.count)
            headers['x-chat-base-fp'] = base.fp
        }
        // With the revision this tab holds, an unchanged chat costs no body.
        if (baseRev) headers['x-chat-base-rev'] = baseRev
        const url = `/api/chat-content/${encodeURIComponent(chaId)}/${chatIndex}`
        const da = options?.saveDeadline
            ? await this.authFetchForSave(url, { headers }, 0)
            : await this.authFetch(url, { headers })
        if (da.status < 200 || da.status >= 300) {
            // A save request's answer starts the deadlines over once its body
            // has arrived (see authFetchForSave), so a body this does not use
            // is still read to its end; one that stops arriving is no answer.
            if (options?.saveDeadline) await da.arrayBuffer()
            if (da.status === 404) return null
            throw new Error(`fetchChatContent error: ${da.status}`)
        }
        const revision = da.headers.get('x-chat-rev')
        if (da.status === 204) return { notModified: true, revision }
        const deltaHeader = da.headers.get('x-chat-delta-base')
        const deltaBase = deltaHeader !== null && base && Number(deltaHeader) === base.count ? base.count : null
        const buffer = new Uint8Array(await da.arrayBuffer())
        return { chat: normalizeChat(await decodeRisuSave(buffer)), deltaBase, revision }
    }

    /** The whole chat with the revision the server holds it under. */
    async fetchChatContentWithRevision(chaId: string, chatIndex: number, chatId: string): Promise<{ chat: any, revision: string | null } | null> {
        const da = await this.authFetch(`/api/chat-content/${encodeURIComponent(chaId)}/${chatIndex}`, {
            headers: { 'x-chat-id': chatId },
        })
        if (da.status === 404) return null
        if (da.status < 200 || da.status >= 300) throw new Error(`fetchChatContent error: ${da.status}`)
        const buffer = new Uint8Array(await da.arrayBuffer())
        return { chat: normalizeChat(await decodeRisuSave(buffer)), revision: da.headers.get('x-chat-rev') }
    }

    /**
     * Save a chat, optionally as a delta: `base` names the prefix the server
     * already holds and `chat.message` carries only the messages after it.
     * The body is gzipped when the browser can. Returns 'base-mismatch' when
     * the server could not verify the prefix (the caller then saves in full).
     */
    async saveChatContentDelta(chaId: string, chatIndex: number, chatId: string, chat: any, base: { count: number, fp: string } | null): Promise<'ok' | 'base-mismatch'> {
        return this.enqueueChatSave(chaId, chatId, () => this.saveChatContentDeltaUnqueued(chaId, chatIndex, chatId, chat, base))
    }

    async saveChatContentDeltaUnqueued(chaId: string, chatIndex: number, chatId: string, chat: any, base: { count: number, fp: string } | null): Promise<'ok' | 'base-mismatch'> {
        const outcome = await this.postChatContent(chaId, chatIndex, chatId, chat, { deltaBase: base })
        if (outcome.status === 'conflict') throw new Error('saveChatContent error: 409')
        return outcome.status
    }

    /**
     * One chat-content POST, not queued (callers hold the chat's queue slot).
     * The body is encoded synchronously at the call, so it is the chat as it
     * is now even if it keeps changing while the request is in flight. A
     * revision conflict is an outcome, not an error: the caller resolves it.
     */
    async postChatContent(chaId: string, chatIndex: number, chatId: string, chat: any, options: ChatPostOptions = {}): Promise<ChatPostOutcome> {
        const encoded = encodeRisuSaveLegacy(chat)
        const headers: Record<string, string> = {
            'content-type': 'application/octet-stream',
            'x-chat-id': chatId,
        }
        const deltaBase = options.deltaBase ?? null
        if (deltaBase) {
            headers['x-chat-base-count'] = String(deltaBase.count)
            headers['x-chat-base-fp'] = deltaBase.fp
        }
        if (options.baseRev) headers['x-chat-base-rev'] = options.baseRev
        if (options.forkOf) headers['x-chat-fork-of'] = options.forkOf
        if (options.strict) headers['x-strict-flush'] = '1'
        const requestFailed = (error: unknown) => new DurableChatSaveError(
            `saveChatContentStrict request failed: ${error instanceof Error ? error.message : String(error)}`, 0)
        let da: Response
        try {
            const gzipped = await gzipForUpload(encoded)
            if (gzipped) headers['content-encoding'] = 'gzip'
            const body = gzipped ?? encoded
            da = await this.authFetchForSave(`/api/chat-content/${encodeURIComponent(chaId)}/${chatIndex}`, {
                method: 'POST',
                headers,
                body: body as BodyInit,
            }, body.byteLength)
        } catch (error) {
            if (!options.strict) throw error
            throw requestFailed(error)
        }

        let data: Record<string, unknown> | null = null
        try {
            const decoded: unknown = await da.json()
            if (decoded !== null && typeof decoded === 'object') data = decoded as Record<string, unknown>
        } catch (error) {
            // A body that stopped arriving is no answer, not an invalid one:
            // the save is tried again like a request that got none.
            if (isRequestTimeout(error)) {
                if (!options.strict) throw error
                throw requestFailed(error)
            }
            if (options.strict) throw new DurableChatSaveError(`saveChatContentStrict invalid response: ${da.status}`, da.status)
        }
        if (da.status === 409) {
            if (data?.code === 'CHAT_REV_CONFLICT') {
                return { status: 'conflict', revision: typeof data.revision === 'string' ? data.revision : da.headers.get('x-chat-rev') }
            }
            if (deltaBase && data?.code === 'CHAT_DELTA_BASE_MISMATCH') return { status: 'base-mismatch' }
        }
        const revision = typeof data?.revision === 'string' ? data.revision : da.headers.get('x-chat-rev')
        if (options.strict) {
            if (!da.ok || data?.success !== true || data.durable !== true) {
                const message = typeof data?.error === 'string'
                    ? data.error
                    : `saveChatContentStrict did not receive a durable ACK: ${da.status}`
                const source = typeof data?.source === 'string' ? data.source : undefined
                throw new DurableChatSaveError(message, da.status, source)
            }
            return { status: 'ok', revision, durable: data as unknown as DurableChatSaveResult }
        }
        if (da.status < 200 || da.status >= 300) throw new Error(`saveChatContent error: ${da.status}`)
        return { status: 'ok', revision }
    }

    async saveChatContent(chaId: string, chatIndex: number, chatId: string, chat: any): Promise<void> {
        return this.enqueueChatSave(chaId, chatId, async () => {
            const encoded = encodeRisuSaveLegacy(chat)
            const da = await this.authFetch(`/api/chat-content/${encodeURIComponent(chaId)}/${chatIndex}`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/octet-stream',
                    'x-chat-id': chatId,
                },
                body: encoded,
            })
            if (da.status < 200 || da.status >= 300) throw new Error(`saveChatContent error: ${da.status}`)
        })
    }

    async saveChatContentStrict(chaId: string, chatIndex: number, chatId: string, chat: any): Promise<DurableChatSaveResult> {
        return this.enqueueChatSave(chaId, chatId, async () => {
            const encoded = encodeRisuSaveLegacy(chat)
            let da: Response
            try {
                da = await this.authFetch(`/api/chat-content/${encodeURIComponent(chaId)}/${chatIndex}`, {
                    method: 'POST',
                    headers: {
                        'content-type': 'application/octet-stream',
                        'x-chat-id': chatId,
                        'x-strict-flush': '1',
                    },
                    body: encoded,
                })
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                throw new DurableChatSaveError(`saveChatContentStrict request failed: ${message}`, 0)
            }

            let decoded: unknown
            try {
                decoded = await da.json()
            } catch {
                throw new DurableChatSaveError(`saveChatContentStrict invalid response: ${da.status}`, da.status)
            }

            const data = decoded !== null && typeof decoded === 'object'
                ? decoded as Record<string, unknown>
                : null
            if (!da.ok || data?.success !== true || data.durable !== true) {
                const message = typeof data?.error === 'string'
                    ? data.error
                    : `saveChatContentStrict did not receive a durable ACK: ${da.status}`
                const source = typeof data?.source === 'string' ? data.source : undefined
                throw new DurableChatSaveError(message, da.status, source)
            }

            return data as unknown as DurableChatSaveResult
        })
    }

    // ── Character archive (deactivate / activate) — see src/ts/characterArchive.ts ──

    /** Server writes + verifies the payload; returns the stub to keep in the database. */
    async archiveCharacter(chaId: string, arg: { acceptLostChats?: boolean } = {}): Promise<any> {
        const da = await this.authFetch(`/api/characters/${encodeURIComponent(chaId)}/archive`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ acceptLostChats: arg.acceptLostChats === true }),
        })
        const body = await da.json().catch(() => ({})) as { ok?: boolean; stub?: any; error?: string; code?: string; chats?: string[] }
        if (da.status < 200 || da.status >= 300 || !body?.stub) {
            throw new CharacterArchiveError(body?.code ?? `HTTP_${da.status}`, body?.error ?? `archive error: ${da.status}`, body?.chats)
        }
        return body.stub
    }

    /**
     * Archive rows for many characters in one request. Throws only when the
     * request as a whole fails; each character's outcome is in its result.
     */
    async archiveCharacters(chaIds: string[], arg: { acceptLostChats?: boolean } = {}): Promise<ArchiveBatchResult[]> {
        const da = await this.authFetch('/api/characters/archive-batch', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ chaIds, acceptLostChats: arg.acceptLostChats === true }),
        })
        const body = await da.json().catch(() => ({})) as { ok?: boolean; results?: ArchiveBatchResult[]; error?: string; code?: string }
        if (da.status < 200 || da.status >= 300 || !Array.isArray(body?.results)) {
            throw new CharacterArchiveError(body?.code ?? `HTTP_${da.status}`, body?.error ?? `archive error: ${da.status}`, [], da.status)
        }
        return body.results
    }

    /** Server registers the chats and returns the client-view character (stub chats, manifest descriptor). */
    async activateCharacter(chaId: string, archivedAt?: number): Promise<any> {
        const da = await this.authFetch(`/api/characters/${encodeURIComponent(chaId)}/activate`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ archivedAt }),
        })
        const body = await da.json().catch(() => ({})) as { ok?: boolean; character?: any; error?: string; code?: string }
        if (da.status < 200 || da.status >= 300 || !body?.character) {
            throw new CharacterArchiveError(body?.code ?? `HTTP_${da.status}`, body?.error ?? `activate error: ${da.status}`)
        }
        return body.character
    }

    /** Delete unreferenced archive rows (the caller drops the stub; retained references keep their rows). */
    async deleteArchivedCharacter(chaId: string): Promise<void> {
        const da = await this.authFetch(`/api/characters/${encodeURIComponent(chaId)}/archive`, { method: 'DELETE' })
        if (da.status < 200 || da.status >= 300) {
            const body = await da.json().catch(() => ({})) as { error?: string; code?: string }
            throw new CharacterArchiveError(body?.code ?? `HTTP_${da.status}`, body?.error ?? `archive delete error: ${da.status}`)
        }
    }

    /** Server-side inlay reference scan over every chat body (lazy-loaded and deactivated ones included). */
    async fetchInlayReferences(): Promise<{ scannedAt: number; totalMessages: number; refCounts: Record<string, number> }> {
        const da = await this.authFetch('/api/inlays/references')
        if (da.status < 200 || da.status >= 300) {
            const body = await da.json().catch(() => ({})) as { error?: string }
            throw new Error(body?.error ?? `inlay reference scan error: ${da.status}`)
        }
        return await da.json()
    }

    /** Every deactivated character as a full legacy record (partial backup). */
    async fetchArchivedCharactersInline(): Promise<{ characters: any[]; nodeOnlyArchivedCharacters: any[]; warnings: string[] }> {
        const da = await this.authFetch('/api/characters/archived/inline')
        if (da.status < 200 || da.status >= 300) {
            const body = await da.json().catch(() => ({})) as { error?: string; code?: string }
            throw new CharacterArchiveError(body?.code ?? `HTTP_${da.status}`, body?.error ?? `archived inline error: ${da.status}`)
        }
        const decoded = await decodeRisuSave(new Uint8Array(await da.arrayBuffer())) as { characters?: any[]; nodeOnlyArchivedCharacters?: any[]; warnings?: string[] }
        return {
            characters: Array.isArray(decoded?.characters) ? decoded.characters : [],
            nodeOnlyArchivedCharacters: Array.isArray(decoded?.nodeOnlyArchivedCharacters) ? decoded.nodeOnlyArchivedCharacters : [],
            warnings: Array.isArray(decoded?.warnings) ? decoded.warnings : [],
        }
    }

    // ── Save-folder migration ─────────────────────────────────────────────────

    async scanSaveFolder(folderPath?: string): Promise<{count: number, totalSize: number, hasDatabase: boolean}> {
        const da = await this.authFetch('/api/migrate/save-folder/scan', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path: folderPath }),
        })
        if (da.status < 200 || da.status >= 300) {
            const body = await da.json().catch(() => ({}))
            throw new Error(body.error || `scan error: ${da.status}`)
        }
        return da.json()
    }

    async executeSaveFolderImport(folderPath?: string): Promise<{ok: boolean, imported: number}> {
        const da = await this.authFetch('/api/migrate/save-folder/execute', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path: folderPath }),
        })
        if (da.status === 409) throw new Error('Another import is already in progress')
        if (da.status < 200 || da.status >= 300) {
            const body = await da.json().catch(() => ({}))
            throw new Error(body.error || `import error: ${da.status}`)
        }
        return da.json()
    }

    async uploadSaveFolderZip(
        file: Blob,
        onProgress?: (loaded: number, total: number) => void
    ): Promise<{ok: boolean, imported: number}> {
        const authHeader = await this.createAuth()

        return await new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest()
            xhr.open('POST', '/api/migrate/save-folder/upload')
            xhr.setRequestHeader('content-type', 'application/zip')
            xhr.setRequestHeader('risu-auth', authHeader)

            xhr.upload.onprogress = (event) => {
                if (event.lengthComputable) {
                    onProgress?.(event.loaded, event.total)
                }
            }

            xhr.onerror = () => reject(new Error('zip upload failed'))
            xhr.onload = () => {
                if (xhr.status < 200 || xhr.status >= 300) {
                    let msg = `zip import error: ${xhr.status}`
                    try { msg = JSON.parse(xhr.responseText).error || msg } catch {}
                    reject(new Error(msg))
                    return
                }
                try {
                    resolve(JSON.parse(xhr.responseText))
                } catch (error) {
                    reject(error)
                }
            }

            xhr.send(file)
        })
    }

    async scanCleanup(): Promise<{count: number, totalSize: number}> {
        const da = await this.authFetch('/api/migrate/save-folder/cleanup/scan', {
            method: 'POST',
        })
        if (da.status < 200 || da.status >= 300) {
            const body = await da.json().catch(() => ({}))
            throw new Error(body.error || `cleanup scan error: ${da.status}`)
        }
        return da.json()
    }

    async executeCleanup(): Promise<{ok: boolean, removed: number, freedBytes: number}> {
        const da = await this.authFetch('/api/migrate/save-folder/cleanup/execute', {
            method: 'POST',
        })
        if (da.status < 200 || da.status >= 300) {
            const body = await da.json().catch(() => ({}))
            throw new Error(body.error || `cleanup error: ${da.status}`)
        }
        return da.json()
    }

}

async function digestPassword(message:string) {
    return await preflightRequest('/api/crypto', {
        body: JSON.stringify({
            data: message
        }),
        headers: {
            'content-type': 'application/json'
        },
        method: "POST"
    }, async (res) => {
        if(res.status < 200 || res.status >= 300){
            throw new Error(`Password hashing failed (${res.status})`)
        }
        return await res.text()
    })
}

/** Failure reported by the character archive endpoints; `code` is the server's error code. */
/** One character's outcome in /api/characters/archive-batch. */
export type ArchiveBatchResult =
    | { chaId: string; ok: true; stub: any }
    | { chaId: string; ok: false; code: string; error: string; chats?: string[] }

export class CharacterArchiveError extends Error {
    code: string
    /** Names of the chats the failure is about (ARCHIVE_CHATS_UNAVAILABLE). */
    chats: string[]
    constructor(code: string, message: string, chats: string[] = [], public status?: number) {
        super(message)
        this.name = 'CharacterArchiveError'
        this.code = code
        this.chats = Array.isArray(chats) ? chats : []
    }
}

// Chat bodies are text-heavy (Korean prose is ~3 bytes a character), so the
// upload shrinks several-fold; small bodies are not worth the round trip
// through the stream. The server's express.raw() inflates Content-Encoding
// gzip transparently, and old servers never see this header from old code.
const GZIP_MIN_BYTES = 8 * 1024

async function gzipForUpload(bytes: Uint8Array): Promise<Uint8Array | null> {
    if (bytes.byteLength < GZIP_MIN_BYTES || typeof CompressionStream === 'undefined') return null
    try {
        const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream('gzip'))
        return new Uint8Array(await new Response(stream).arrayBuffer())
    } catch {
        return null
    }
}
