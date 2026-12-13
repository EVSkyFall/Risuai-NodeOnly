import { raceAbort, throwIfAborted } from "./abort";
import { asBuffer } from 'src/ts/util';
import { getChatVar, getChatVarOf, getGlobalChatVar, setChatVar, setChatVarOf } from "../parser/chatVar.svelte";
import { hasher, type simpleCharacterArgument, risuChatParser } from "../parser/parser.svelte";
import { LuaEngine, LuaFactory } from "wasmoon";
import luaWasmUrl from "wasmoon/dist/glue.wasm?url";
import { getCurrentCharacter, getCurrentChat, getDatabase, setDatabase, type Chat, type character, type Message, type triggerscript } from "../storage/database.svelte";
import { get } from "svelte/store";
import { ReloadChatPointer, ReloadGUIPointer, selectedCharID } from "../stores.svelte";
import { alertSelect, alertError, alertInput, alertNormal, alertConfirm } from "../alert";
import { HypaProcesser } from "./memory/hypamemory";
import { generateAIImage, type ImageOrientation } from "./stableDiff";
import { naiCharactersToIllustrationPrompt, normalizeNAICharacterList } from "./naiCharacterPrompts";
import { isNaiV4ImageModel, isNaiV5ImageModel } from "./illustrationJobs/imagePromptMeasurement";
import { writeInlayImage, getInlayAsset } from "./files/inlays";
import type { OpenAIChat, MultiModal } from "./index.svelte";
import { requestChatData, type StreamResponseChunk } from "./request/request";
import { v4 } from "uuid";
import { getModuleLorebooks, getModuleTriggers } from "./modules";
import { Mutex } from "../mutex";
import { tokenize } from "../tokenizer";
import { fetchNative, readImage } from "../globalApi.svelte";
import { loadLoreBookV3Prompt } from './lorebook.svelte';
import { getPersonaPrompt, getUserName, getUserIcon } from '../util';
import { stripIllustrationControlNodes } from './illustrationJobs/controlNodes';
let luaFactory:LuaFactory
let ScriptingSafeIds = new Set<string>()
let ScriptingEditDisplayIds = new Set<string>()
let ScriptingLowLevelIds = new Set<string>()
let lastRequestResetTime = 0
let lastRequestsCount = 0

interface BasicScriptingEngineState {
    code?: string;
    mutex: Mutex;
    lastUsedAt?: number;
    inUse?: number;
    chat?: Chat;
    setVar?: (key:string, value:string) => boolean|void,
    getVar?: (key:string) => string,
    // Per-run context for API closures: declareAPI callbacks are created once
    // at engine init and would otherwise capture the init run's locals — with
    // persistent engines those captures go permanently stale. Closures must
    // read these state fields, refreshed at the start of every run.
    stopSending?: boolean;
    char?: character|simpleCharacterArgument;

    // Engines persist in the (bucket, code) cache. moduleId is per-run state;
    // async work escaping the mutex can observe a later run's value, so model
    // calls must stay inside runExclusive.
    moduleId?: string;
    signal?: AbortSignal;
}

type LuaHandlerName = 'onInput' | 'onOutput' | 'onStart' | 'onButtonClick' | 'callListenMain';

interface LuaHandlers {
    onInput?: Function;
    onOutput?: Function;
    onStart?: Function;
    onButtonClick?: Function;
    callListenMain?: Function;
}

interface LuaScriptingEngineState extends BasicScriptingEngineState {
    editListeners?: Set<string>;
    engine?: LuaEngine;
    luaHandlers?: LuaHandlers;
    luaHandlerSnapshotMatches?: (name: LuaHandlerName) => boolean;
    warnedLuaHandlerOverrides?: Set<LuaHandlerName>;
    type: 'lua';
}

interface PythonScriptingEngineState extends BasicScriptingEngineState {
    pyodide?: PyodideContext
    type: 'py';
}

type ScriptingEngineState = LuaScriptingEngineState | PythonScriptingEngineState;

// One persistent engine per distinct script code within an execution class.
// listenEdit registers all edit-mode handlers in a single Lua state and
// callListenMain(mode, ...) dispatches per call, so one engine correctly
// serves every edit mode (keying each edit mode separately — the original
// scheme — made scripts sharing a mode slot evict each other on every call,
// re-running doString over MB-scale Lua each time). Non-edit calls
// (output/onButtonClick/start/manual…) get a SEPARATE engine per code:
// runScripted holds the engine mutex for the whole call, and a long-running
// call there (image generation, aux LLM requests) would otherwise block
// every editdisplay render pass behind it — observed as a blank chat while
// an illustration module generates.
let ScriptingEngines = new Map<string, Map<string, ScriptingEngineState>>()
let luaFactoryPromise: Promise<void> | null = null;
let pendingEngineCreations = new Map<string, Map<string, Promise<ScriptingEngineState>>>();
const MAX_SCRIPT_ENGINES = 24
let engineUseCounter = 0

// Bucket = engine type + execution class. Edit modes share one engine per
// code; everything else runs isolated from the render path. Exact whitelist,
// not a prefix check: manual triggers pass their user-defined name as `mode`
// (triggers.ts manualName), and a trigger named "editSomething" must not land
// in the render-path bucket.
const EDIT_ENGINE_MODES = new Set(['editRequest', 'editDisplay', 'editInput', 'editOutput'])
function engineBucket(type: 'lua'|'py', mode: string){
    return type + ':' + (EDIT_ENGINE_MODES.has(mode) ? 'edit' : 'main')
}

function warnIfLuaHandlerOverwritten(state: LuaScriptingEngineState, name: LuaHandlerName) {
    const warnedHandlers = state.warnedLuaHandlerOverrides
    if (!warnedHandlers || warnedHandlers.has(name)) {
        return
    }

    try {
        if (state.luaHandlerSnapshotMatches?.(name) === false) {
            warnedHandlers.add(name)
            console.warn(`[ScriptGuard] global ${name} was overwritten after bundle init — dispatching the init snapshot (module chunk leaked a global?)`)
        }
    } catch {
        // Telemetry must never block dispatch of the init snapshot.
    }
}

function evictUnusedScriptEngines() {
    let totalEngines = 0
    for (const enginesByCode of ScriptingEngines.values()) {
        totalEngines += enginesByCode.size
    }

    while (totalEngines > MAX_SCRIPT_ENGINES) {
        let evictionCandidate: {
            bucket: string,
            code: string,
            state: ScriptingEngineState,
            lastUsedAt: number,
        } | undefined

        for (const [bucket, enginesByCode] of ScriptingEngines) {
            for (const [code, state] of enginesByCode) {
                if ((state.inUse ?? 0) !== 0) {
                    continue
                }
                const lastUsedAt = state.lastUsedAt ?? 0
                if (!evictionCandidate || lastUsedAt < evictionCandidate.lastUsedAt) {
                    evictionCandidate = { bucket, code, state, lastUsedAt }
                }
            }
        }

        if (!evictionCandidate) {
            break
        }

        if (evictionCandidate.state.type === 'lua') {
            evictionCandidate.state.engine?.global.close()
        }
        else {
            evictionCandidate.state.pyodide?.close()
        }
        // A closed engine must never pass the code-match check again — any
        // straggling reference will re-initialize instead of running dead.
        evictionCandidate.state.code = undefined
        ScriptingEngines.get(evictionCandidate.bucket)?.delete(evictionCandidate.code)
        totalEngines--
        console.warn(`[ScriptPerf] evicted script engine (cap ${MAX_SCRIPT_ENGINES})`)
    }
}

export async function runScripted(code:string, arg:{
    char?:character|simpleCharacterArgument,
    chat?:Chat
    data?: string|OpenAIChat[],
    setVar?: (key:string, value:string) => boolean|void,
    getVar?: (key:string) => string,
    lowLevelAccess?: boolean,
    meta?: object,
    mode?: string,
    type?: 'lua'|'py',
    moduleId?: string
    signal?: AbortSignal
}){
    return raceAbort(() => runScriptedInner(code, arg), arg.signal)
}

async function runScriptedInner(code:string, arg: Parameters<typeof runScripted>[1]){
    throwIfAborted(arg.signal)
    const type: 'lua'|'py' = arg.type ?? 'lua'
    const char = arg.char ?? getCurrentCharacter()
    const data = arg.data ?? ''
    const setVar = arg.setVar ?? setChatVar
    const getVar = arg.getVar ?? getChatVar
    const meta = arg.meta ?? {}
    const mode = arg.mode ?? 'manual'

    let chat = arg.chat ?? getCurrentChat()
    let lowLevelAccess = arg.lowLevelAccess ?? false

    if(type === 'lua'){
        await ensureLuaFactory()
    }
    let ScriptingEngineState = await getOrCreateEngineState(type, engineBucket(type, mode), code);
    try {
        ScriptingEngineState.lastUsedAt = ++engineUseCounter
        evictUnusedScriptEngines()

        return await ScriptingEngineState.mutex.runExclusive(async () => {
        throwIfAborted(arg.signal)
        ScriptingEngineState.signal = arg.signal
        ScriptingEngineState.chat = chat
        ScriptingEngineState.setVar = (key, value) => { if (!arg.signal?.aborted) return setVar(key, value) }
        ScriptingEngineState.getVar = getVar
        ScriptingEngineState.stopSending = false
        ScriptingEngineState.char = char
        ScriptingEngineState.moduleId = arg.moduleId
        if (code !== ScriptingEngineState.code) {
            const initStart = performance.now()
            let declareAPI:(name: string, func:Function) => void

            if(ScriptingEngineState.type === 'lua'){
                console.log('Creating new Lua engine for mode:', mode)
                ScriptingEngineState.engine?.global.close()
                // code is stamped only after doString succeeds (like the py path):
                // stamping early would leave a poisoned persistent state on init
                // failure — later calls would skip re-init and run a dead engine.
                ScriptingEngineState.engine = await luaFactory.createEngine({injectObjects: true, enableProxy: false})
                const luaEngine = ScriptingEngineState.engine
                const editListeners = new Set<string>()
                ScriptingEngineState.editListeners = editListeners
                luaEngine.global.set('__registerEditListener', (eventType: string) => {
                    editListeners.add(eventType)
                })
                declareAPI = (name:string, func:Function) => {
                    luaEngine.global.set(name, func)
                }
            }
            if(ScriptingEngineState.type === 'py'){
                console.log('Creating new Pyodide context for mode:', mode)
                ScriptingEngineState.pyodide?.close()
                ScriptingEngineState.pyodide = new PyodideContext()
                declareAPI = (name:string, func:Function) => {
                    ScriptingEngineState.pyodide?.declareAPI(name, func as any)
                }
            }
            declareAPI('getChatVar', (id:string,key:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                return ScriptingEngineState.getVar(key)
            })
            declareAPI('setChatVar', (id:string,key:string, value:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id) && !ScriptingEditDisplayIds.has(id)){
                    return
                }
                ScriptingEngineState.setVar(key, value)
            })
            declareAPI('setChatVarChanged', (id:string,key:string, value:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id) && !ScriptingEditDisplayIds.has(id)){
                    return
                }
                if(ScriptingEngineState.setVar(key, value) === true){
                    return true
                }
            })
            declareAPI('getGlobalVar', (id:string, key:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                return getGlobalChatVar(key)
            })
            declareAPI('stopChat', (id:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                ScriptingEngineState.stopSending = true
            })
            declareAPI('alertError', (id:string, value:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                alertError(value)
            })
            declareAPI('alertNormal', (id:string, value:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                alertNormal(value)
            })
            declareAPI('alertInput', (id:string, value:string, defaultValue?:string) => {
                const signal = ScriptingEngineState.signal
                if (signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                return raceAbort(() => alertInput(value, undefined, defaultValue), signal).catch(error => {
                    if (signal?.aborted) return
                    throw error
                })
            })
            declareAPI('alertSelect', (id:string, value:string[]) => {
                const signal = ScriptingEngineState.signal
                if (signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                return raceAbort(() => alertSelect(value), signal).catch(error => {
                    if (signal?.aborted) return
                    throw error
                })
            })
            declareAPI('alertConfirm', (id:string, value:string) => {
                const signal = ScriptingEngineState.signal
                if (signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                return raceAbort(() => alertConfirm(value).then(res => res ? true : false), signal).catch(error => {
                    if (signal?.aborted) return
                    throw error
                })
            })

            declareAPI('getChatMain', (id:string, index:number) => {
                if (ScriptingEngineState.signal?.aborted) return
                const chat = ScriptingEngineState.chat.message.at(index)
                if(!chat){
                    return JSON.stringify(null)
                }
                const data = {
                    role: chat.role,
                    data: chat.data,
                    time: chat.time ?? 0,
                    chatId: chat.chatId
                }
                return JSON.stringify(data)
            })

            declareAPI('getChatData', (id:string, index:number) => {
                if (ScriptingEngineState.signal?.aborted) return
                const chat = ScriptingEngineState.chat.message.at(index)
                return chat?.data ?? ''
            })

            declareAPI('getChatRole', (id:string, index:number) => {
                if (ScriptingEngineState.signal?.aborted) return
                const chat = ScriptingEngineState.chat.message.at(index)
                return chat?.role ?? ''
            })

            declareAPI('getRecentChatsMain', (id:string, count:number) => {
                if (ScriptingEngineState.signal?.aborted) return
                const chats = ScriptingEngineState.chat.message
                const safeCount = Math.max(0, Math.floor(count || 0))
                const start = Math.max(0, chats.length - safeCount)
                return JSON.stringify(chats.slice(start).map((v) => ({
                    role: v.role,
                    data: v.data,
                    time: v.time ?? 0,
                    chatId: v.chatId,
                })))
            })

            declareAPI('setChat', (id:string, index:number, value:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                const message = ScriptingEngineState.chat.message?.at(index)
                if(message){
                    message.data = value ?? ''
                }
            })
            declareAPI('setChatRole', (id:string, index:number, value:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                const message = ScriptingEngineState.chat.message?.at(index)
                if(message){
                    message.role = value === 'user' ? 'user' : 'char'
                }
            })
            declareAPI('cutChat', (id:string, start:number, end:number) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                ScriptingEngineState.chat.message = ScriptingEngineState.chat.message.slice(start,end)
            })
            declareAPI('removeChat', (id:string, index:number) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                ScriptingEngineState.chat.message.splice(index, 1)
            })
            declareAPI('addChat', (id:string, role:string, value:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                let roleData:'user'|'char' = role === 'user' ? 'user' : 'char'
                ScriptingEngineState.chat.message.push({role: roleData, data: value ?? ''})
            })
            declareAPI('insertChat', (id:string, index:number, role:string, value:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                let roleData:'user'|'char' = role === 'user' ? 'user' : 'char'
                ScriptingEngineState.chat.message.splice(index, 0, {role: roleData, data: value ?? ''})
            })

            declareAPI('getTokens', async (id:string, value:string) => {
                const signal = ScriptingEngineState.signal
                try {
                    throwIfAborted(signal)
                    if(!ScriptingSafeIds.has(id)){
                        return
                    }
                    return await raceAbort(() => (tokenize(value)), signal)
                } catch (error) {
                    if (signal?.aborted) return
                    throw error
                }
            })

            declareAPI('getChatLength', (id:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                return ScriptingEngineState.chat.message.length
            })

            declareAPI('getFullChatMain', (id:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                const data = JSON.stringify(ScriptingEngineState.chat.message.map((v) => {
                    return {
                        role: v.role,
                        data: v.data,
                        time: v.time ?? 0,
                        chatId: v.chatId
                    }
                }))
                return data
            })

            declareAPI('sleep', (id:string, time:number) => {
                const signal = ScriptingEngineState.signal
                if (signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                return raceAbort(() => new Promise((resolve) => {
                    setTimeout(() => {
                        resolve(true)
                    }, time)
                }), signal).catch(error => {
                    if (signal?.aborted) return
                    throw error
                })
            })

            declareAPI('cbs', (value) => {
                if (ScriptingEngineState.signal?.aborted) return
                return risuChatParser(value, { chara: getCurrentCharacter() })
            })
            
            declareAPI('setFullChatMain', (id:string, value:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                const realValue = JSON.parse(value)
                const previousMessages = ScriptingEngineState.chat.message
                // Messages are matched by chatId (upstream 61398d48a), so a script
                // that reorders, inserts or deletes keeps each message's metadata.
                // Scripts that rebuild the table as {role, data} without chatId
                // kept their metadata by position before (86f2fe41f); that is kept
                // only while the length is unchanged, since after an insert or a
                // delete a position no longer names the same message.
                const byChatId = new Map<string, Message>()
                for(const message of previousMessages){
                    if(message.chatId){
                        byChatId.set(message.chatId, message)
                    }
                }
                const claimed = new Set<Message>()
                const matched = realValue.map((v) => {
                    const original = v?.chatId ? byChatId.get(v.chatId) : undefined
                    if(!original || claimed.has(original)){
                        return undefined
                    }
                    claimed.add(original)
                    return original
                })
                const sameLength = realValue.length === previousMessages.length

                ScriptingEngineState.chat.message = realValue.map((v, index) => {
                    const role:'user'|'char' = v.role === 'user' ? 'user' : 'char'
                    const data = v.data ?? ''
                    let original = matched[index]
                    if(!original && sameLength && !v?.chatId){
                        const candidate = previousMessages[index]
                        if(candidate && !claimed.has(candidate)){
                            claimed.add(candidate)
                            original = candidate
                        }
                    }
                    if(!original){
                        return { role, data }
                    }
                    original.role = role
                    original.data = data
                    return original
                })
            })

            declareAPI('logMain', (value:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                console.log(JSON.parse(value))
            })

            declareAPI('reloadDisplay', (id:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                ReloadGUIPointer.set(get(ReloadGUIPointer) + 1)
            })

            declareAPI('reloadChat', (id: string, index: number) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                ReloadChatPointer.update((v) => {
                    v[index] = (v[index] ?? 0) + 1
                    return v
                })
            })

            //Low Level Access
            declareAPI('similarity', async (id:string, source:string, value:string[]) => {
                const signal = ScriptingEngineState.signal
                try {
                    throwIfAborted(signal)
                    if(!ScriptingLowLevelIds.has(id)){
                        return
                    }
                    const processer = new HypaProcesser()
                    await raceAbort(() => (processer.addText(value)), signal)
                    return await raceAbort(() => (processer.similaritySearch(source)), signal)
                } catch (error) {
                    if (signal?.aborted) return
                    throw error
                }
            })

            declareAPI('request', async (id:string, url:string) => {
                const signal = ScriptingEngineState.signal
                if (signal?.aborted) return
                if(!ScriptingLowLevelIds.has(id)){
                    return
                }

                if(lastRequestResetTime + 60000 < Date.now()){
                    lastRequestsCount = 0
                    lastRequestResetTime = Date.now()
                }
                
                if(lastRequestsCount > 5){
                    return JSON.stringify({
                        status: 429,
                        data: 'Too many requests. you can request 5 times per minute'
                    })
                }

                lastRequestsCount++

                try {
                    //for security and other reasons, only get request in 120 char is allowed
                    if(url.length > 120){
                        return JSON.stringify({
                            status: 413,
                            data: 'URL to large. max is 120 characters'
                        })
                    }

                    if(!url.startsWith('https://')){
                        return JSON.stringify({
                            status: 400,
                            data: "Only https requests are allowed"
                        })
                    }

                    const bannedURL = [
                        "https://realm.risuai.net",
                        "https://risuai.net",
                        "https://risuai.xyz"
                    ]

                    for(const burl of bannedURL){

                        if(url.startsWith(burl)){
                            return JSON.stringify({
                                status: 400,
                                data: "request to " + url + ' is not allowed'
                            })
                        }
                    }

                    //browser fetch
                    const d = await raceAbort(() => (fetchNative(url, {
                        method: "GET",
                        signal
                    })), signal)
                    const text = await raceAbort(() => (d.text()), signal)
                    return JSON.stringify({
                        status: d.status,
                        data: text
                    })

                } catch (error) {
                    return JSON.stringify({
                        status: 400,
                        data: 'internal error'
                    })
                }
            })

            declareAPI('generateImage', async (id:string, value:string, negValue:string = '', options?:{ orientation?: ImageOrientation, characters?: unknown, use_coords?: unknown, name?: unknown }) => {
                const signal = ScriptingEngineState.signal
                if (signal?.aborted) return
                if(!ScriptingLowLevelIds.has(id)){
                    return
                }
                const orientation = options?.orientation
                if(orientation !== undefined && orientation !== 'landscape' && orientation !== 'portrait'){
                    return 'Error: Image orientation must be landscape or portrait, received ' + orientation
                }
                try {
                    const characters = normalizeNAICharacterList(options?.characters)
                    if(characters === null){
                        console.warn('generateImage: options.characters is not a table; generating without character prompts')
                    }
                    // Only NovelAI V4 and later take per-character captions. Without
                    // characters no illustration prompt is passed, so the request is
                    // the plain generation it has always been.
                    const db = getDatabase()
                    const model = db.NAIImgModel ?? ''
                    const illustrationPrompt = db.sdProvider === 'novelai' && (isNaiV4ImageModel(model) || isNaiV5ImageModel(model))
                        ? naiCharactersToIllustrationPrompt(value, negValue, characters ?? [], options?.use_coords)
                        : undefined
                    const imageOptions = illustrationPrompt ? { orientation, illustrationPrompt } : { orientation }
                    const gen = await raceAbort(() => (generateAIImage(value, (ScriptingEngineState.char ?? char) as character, negValue, 'inlay', 'interactive', signal, imageOptions)), signal)
                    if(!gen){
                        return 'Error: Image generation failed'
                    }
                    const imgHTML = new Image()
                    imgHTML.src = gen
                    const name = typeof options?.name === 'string' && options.name ? options.name : undefined
                    const inlay = await raceAbort(() => (writeInlayImage(imgHTML, { signal, name })), signal)
                    return `{{inlay::${inlay}}}`
                } catch (error) {
                    if (signal?.aborted) return 'Error: Image generation failed'
                    // Keep failures inside the script instead of aborting the whole run
                    console.error('Error in generateImage:', error)
                    return 'Error: Image generation failed'
                }
            })

            declareAPI('getCharacterImageMain', async (id:string) => {
                const signal = ScriptingEngineState.signal
                if (signal?.aborted) return
                try {
                    const db = getDatabase()
                    const selectedChar = get(selectedCharID)

                    if (selectedChar < 0 || selectedChar >= db.characters.length) {
                        return ''
                    }

                    const character = db.characters[selectedChar]
                    
                    if (!character || !character.image) {
                        return ''
                    }
                    
                    const img = await raceAbort(() => (readImage(character.image)), signal)
                    const imgObj = new Image()
                    const extention = character.image.split('.').at(-1)

                    imgObj.src = URL.createObjectURL(new Blob([asBuffer(img)], {type: `image/${extention}`}))

                    const imgid = await raceAbort(() => (writeInlayImage(imgObj, { name: character.image, ext: extention, id: character.image, signal})), signal)

                    if (imgid) {
                        return `{{inlayed::${imgid}}}`
                    }
                    console.warn('Failed to create character image inlay')
                    return ''
                } catch (error) {
                    if (signal?.aborted) return ''
                    console.error('Error in getCharacterImageMain:', error)
                    return ''
                }
            })

            declareAPI('getPersonaImageMain', async (id:string) => {
                const signal = ScriptingEngineState.signal
                if (signal?.aborted) return
                try {
                    const icon = getUserIcon()

                    if(!icon) {
                        return ''
                    }

                    const img = await raceAbort(() => (readImage(icon)), signal)
                    const imgObj = new Image()
                    const extention = icon.split('.').at(-1)

                    imgObj.src = URL.createObjectURL(new Blob([asBuffer(img)], {type: `image/${extention}`}))

                    const imgid = await raceAbort(() => (writeInlayImage(imgObj, { name: icon, ext: extention, id: icon, signal})), signal)

                    if (imgid) {
                        return `{{inlayed::${imgid}}}`
                    }
                    
                    console.warn('Failed to create character image inlay')
                    return ''
                } catch (error) {
                    if (signal?.aborted) return ''
                    console.error('Error in getCharacterImageMain:', error)
                    return ''
                }
            })

            declareAPI('hash', async (id:string, value:string) => {
                const signal = ScriptingEngineState.signal
                try {
                    throwIfAborted(signal)
                    return await raceAbort(() => (hasher(new TextEncoder().encode(value))), signal)
                } catch (error) {
                    if (signal?.aborted) return
                    throw error
                }
            })

            const parseLuaOptions = (optionsStr?: string) => {
                if (!optionsStr) {
                    return {};
                }
                try {
                    const parsed = JSON.parse(optionsStr);
                    return parsed && typeof parsed === 'object' ? parsed : {};
                } catch {
                    return {};
                }
            };

            const collectLuaStreamText = async (stream: ReadableStream<StreamResponseChunk>) => {
                const reader = stream.getReader();
                let text = '';
                try {
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        if (value && typeof value['0'] === 'string') {
                            text = value['0'];
                        }
                    }
                } finally {
                    reader.releaseLock();
                }
                return text;
            };

            declareAPI('LLMMain', async (id:string, promptStr:string, useMultimodal: boolean = false, optionsStr?: string) => {
                const signal = ScriptingEngineState.signal
                try {
                    throwIfAborted(signal)
                    let prompt:{
                        role: string,
                        content: string
                    }[] = JSON.parse(promptStr)
                    if(!ScriptingLowLevelIds.has(id)){
                        return
                    }
                    let promptbody:OpenAIChat[] = prompt.map((dict) => {
                        let role:'system'|'user'|'assistant' = 'assistant'
                        switch(dict['role']){
                            case 'system':
                            case 'sys':
                                role = 'system'
                                break
                            case 'user':
                                role = 'user'
                                break
                            case 'assistant':
                            case 'bot':
                            case 'char':{
                                role = 'assistant'
                                break
                            }
                        }

                        return {
                            content: stripIllustrationControlNodes(dict['content'] ?? ''),
                            role: role,
                        }
                    })

                    if(useMultimodal) {
                        for(const msg of promptbody) {
                            const inlays:string[] = []
                            msg.content = msg.content.replace(/{{(inlay|inlayed|inlayeddata)::(.+?)}}/g, (
                                match: string,
                                p1: string,
                                p2: string
                            ) => {
                                if(msg.role === 'assistant') {
                                    if(p2 && p1 === 'inlayeddata') {
                                        inlays.push(p2)
                                    }
                                }
                                else {
                                    if(p2) {
                                        inlays.push(p2)
                                    }
                                }
                                return ''
                            })

                            const multimodals: MultiModal[] = []
                            for(const inlay of inlays) {
                                const inlayData = await raceAbort(() => (getInlayAsset(inlay)), signal)
                                multimodals.push({
                                    type: inlayData?.type,
                                    base64: inlayData?.data,
                                    width: inlayData?.width,
                                    height: inlayData?.height
                                })
                            }

                            msg.multimodals = multimodals.length > 0 ? multimodals : undefined
                        }
                    }

                    const options = parseLuaOptions(optionsStr) as { streaming?: boolean }
                    const result = await raceAbort(() => (requestChatData({
                        formated: promptbody,
                        bias: {},
                        useStreaming: options.streaming === true,
                        forceStreaming: options.streaming === true,
                        noMultiGen: true,
                        moduleId: ScriptingEngineState.moduleId,
                    }, 'model', signal)), signal)

                    if(result.type === 'fail'){
                        return JSON.stringify({
                            success: false,
                            result: 'Error: ' + result.result
                        })
                    }

                    if(result.type === 'streaming'){
                        try {
                            return JSON.stringify({
                                success: true,
                                result: await raceAbort(() => (collectLuaStreamText(result.result)), signal)
                            })
                        } catch (error) {
                            throwIfAborted(signal);
                            return JSON.stringify({
                                success: false,
                                result: 'Error: ' + error
                            })
                        }
                    }

                    if(result.type === 'multiline'){
                        return JSON.stringify({
                            success: false,
                            result: result.result
                        })
                    }

                    return JSON.stringify({
                        success: true,
                        result: result.result
                    })
                } catch (error) {
                    if (signal?.aborted) return JSON.stringify({ success: false, result: 'Error: Aborted' })
                    throw error
                }
            })

            declareAPI('simpleLLM', async (id:string, prompt:string) => {
                const signal = ScriptingEngineState.signal
                try {
                    throwIfAborted(signal)
                    if(!ScriptingLowLevelIds.has(id)){
                        return
                    }
                    const result = await raceAbort(() => (requestChatData({
                        formated: [{
                            role: 'user',
                            content: prompt
                        }],
                        bias: {},
                        useStreaming: false,
                        noMultiGen: true,
                        moduleId: ScriptingEngineState.moduleId,
                    }, 'model', signal)), signal)

                    if(result.type === 'fail'){
                        return {
                            success: false,
                            result: 'Error: ' + result.result
                        }
                    }

                    if(result.type === 'streaming' || result.type === 'multiline'){
                        return {
                            success: false,
                            result: result.result
                        }
                    }

                    return {
                        success: true,
                        result: result.result
                    }
                } catch (error) {
                    if (signal?.aborted) return { success: false, result: 'Error: Aborted' }
                    throw error
                }
            })
            
            declareAPI('getName', (id:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                const db = getDatabase()
                const selectedChar = get(selectedCharID)
                const char = db.characters[selectedChar]
                return char.name
            })

            declareAPI('setName', (id:string, name:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                const db = getDatabase()
                const selectedChar = get(selectedCharID)
                if(typeof name !== 'string'){
                    throw('Invalid data type')
                }
                db.characters[selectedChar].name = name
            })

            declareAPI('getDescription', (id:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                const db = getDatabase()
                const selectedChar = get(selectedCharID)
                const char = db.characters[selectedChar]
                return char.desc
            })

            declareAPI('setDescription', (id:string, desc:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                const db = getDatabase()
                const selectedChar = get(selectedCharID)
                const char =db.characters[selectedChar]
                if(typeof data !== 'string'){
                    throw('Invalid data type')
                }
                char.desc = desc
                db.characters[selectedChar] = char
            })

            declareAPI('getCharacterFirstMessage', (id:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                const db = getDatabase()
                const selectedChar = get(selectedCharID)
                const char = db.characters[selectedChar]
                return char.firstMessage
            })

            declareAPI('setCharacterFirstMessage', (id:string, data:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                const db = getDatabase()
                const selectedChar = get(selectedCharID)
                const char = db.characters[selectedChar]
                if(typeof data !== 'string'){
                    return false
                }
                char.firstMessage = data
                db.characters[selectedChar] = char
                return true
            })

            declareAPI('getPersonaName', (id:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                return getUserName()
            })

            declareAPI('getPersonaDescription', (id:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                const db = getDatabase()
                const selectedChar = get(selectedCharID)
                const char = db.characters[selectedChar]

                return risuChatParser(getPersonaPrompt(), { chara: char })
            })

            declareAPI('getAuthorsNote', (id:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                return ScriptingEngineState.chat?.note ?? ''
            })

            declareAPI('getBackgroundEmbedding', (id:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                const db = getDatabase()
                const selectedChar = get(selectedCharID)
                const char = db.characters[selectedChar]
                return char.backgroundHTML
            })

            declareAPI('setBackgroundEmbedding', (id:string, data:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }
                const db = getDatabase()
                const selectedChar = get(selectedCharID)
                if(typeof data !== 'string'){
                    return false
                }
                db.characters[selectedChar].backgroundHTML = data
                return true
            })

            // Lore books
            declareAPI('getLoreBooksMain', (id:string, search:string) => {
                if (ScriptingEngineState.signal?.aborted) return
                const db = getDatabase()
                const selectedChar = db.characters[get(selectedCharID)]
                if (selectedChar.type !== 'character') {
                    return
                }

                const loreSources = [
                    selectedChar.chats[selectedChar.chatPage]?.localLore ?? [],
                    selectedChar.globalLore,
                    getModuleLorebooks()
                ]

                const found = []
                for (const source of loreSources) {
                    for (const b of source) {
                        if (b.comment === search) {
                            found.push({ ...b, content: risuChatParser(b.content, { chara: selectedChar }) })
                        }
                    }
                }

                return JSON.stringify(found)
            })

            type upsertLoreBookOptions = {
                alwaysActive?: boolean
                insertOrder?: number
                key?: string
                secondKey?: string
                regex?: boolean
            }

            declareAPI('upsertLocalLoreBook', (id:string, name:string, content:string, options:upsertLoreBookOptions) => {
                if (ScriptingEngineState.signal?.aborted) return
                if(!ScriptingSafeIds.has(id)){
                    return
                }

                if (char.type !== 'character') {
                    return
                }

                const {
                    alwaysActive = false,
                    insertOrder = 100,
                    key = '',
                    regex = false,
                    secondKey = '',
                } = options

                const currentChat = char.chats[char.chatPage]

                const newLocalLoreBooks = currentChat.localLore.filter((book) => book.comment !== name)
                newLocalLoreBooks.push({
                    alwaysActive,
                    comment: name,
                    content: content,
                    insertorder: insertOrder,
                    mode: 'normal',
                    key,
                    secondkey: secondKey,
                    selective: !!secondKey,
                    useRegex: regex,
                })
                currentChat.localLore = newLocalLoreBooks
            })

            declareAPI('loadLoreBooksMain', async (id:string, reserve:number) => {
                const signal = ScriptingEngineState.signal
                try {
                    throwIfAborted(signal)
                    if(!ScriptingLowLevelIds.has(id)){
                        return
                    }

                    const db = getDatabase()

                    const selectedChar = db.characters[get(selectedCharID)]

                    if (selectedChar.type !== 'character') {
                        return
                    }

                    const fullLoreBooks = (await raceAbort(() => (loadLoreBookV3Prompt()), signal)).actives
                    const maxContext = db.maxContext - reserve
                    if (maxContext < 0) {
                        return JSON.stringify([])
                    }

                    let totalTokens = 0
                    const loreBooks = []

                    for (const book of fullLoreBooks) {
                        const parsed = risuChatParser(book.prompt, { chara: selectedChar }).trim()
                        if (parsed.length === 0) {
                            continue
                        }

                        const tokens = await raceAbort(() => (tokenize(parsed)), signal)

                        if (totalTokens + tokens > maxContext) {
                            break
                        }
                        totalTokens += tokens
                        loreBooks.push({
                            data: parsed,
                            role: book.role === 'assistant' ? 'char' : book.role,
                        })
                    }

                    return JSON.stringify(loreBooks)
                } catch (error) {
                    if (signal?.aborted) return JSON.stringify([])
                    throw error
                }
            })

            declareAPI('axLLMMain', async (id:string, promptStr:string, useMultimodal: boolean = false, optionsStr?: string) => {
                const signal = ScriptingEngineState.signal
                try {
                    throwIfAborted(signal)
                    let prompt:{
                        role: string,
                        content: string
                    }[] = JSON.parse(promptStr)
                    if(!ScriptingLowLevelIds.has(id)){
                        return
                    }
                    let promptbody:OpenAIChat[] = prompt.map((dict) => {
                        let role:'system'|'user'|'assistant' = 'assistant'
                        switch(dict['role']){
                            case 'system':
                            case 'sys':
                                role = 'system'
                                break
                            case 'user':
                                role = 'user'
                                break
                            case 'assistant':
                            case 'bot':
                            case 'char':{
                                role = 'assistant'
                                break
                            }
                        }

                        return {
                            content: stripIllustrationControlNodes(dict['content'] ?? ''),
                            role: role,
                        }
                    })

                    if(useMultimodal) {
                        for(const msg of promptbody) {
                            const inlays:string[] = []
                            msg.content = msg.content.replace(/{{(inlay|inlayed|inlayeddata)::(.+?)}}/g, (
                                match: string,
                                p1: string,
                                p2: string
                            ) => {
                                if(msg.role === 'assistant') {
                                    if(p2 && p1 === 'inlayeddata') {
                                        inlays.push(p2)
                                    }
                                }
                                else {
                                    if(p2) {
                                        inlays.push(p2)
                                    }
                                }
                                return ''
                            })

                            const multimodals: MultiModal[] = []
                            for(const inlay of inlays) {
                                const inlayData = await raceAbort(() => (getInlayAsset(inlay)), signal)
                                multimodals.push({
                                    type: inlayData?.type,
                                    base64: inlayData?.data,
                                    width: inlayData?.width,
                                    height: inlayData?.height
                                })
                            }

                            msg.multimodals = multimodals.length > 0 ? multimodals : undefined
                        }
                    }

                    const options = parseLuaOptions(optionsStr) as { mode?: string, streaming?: boolean }
                    const modes = new Set(['emotion', 'memory', 'otherAx', 'submodel', 'translate'])
                    const mode = options.mode ?? 'otherAx'
                    if (!modes.has(mode)) {
                        return JSON.stringify({
                            result: 'Error: Invalid axLLM mode: ' + mode,
                            success: false
                        })
                    }
                    const result = await raceAbort(() => (requestChatData({
                        formated: promptbody,
                        bias: {},
                        useStreaming: options.streaming === true,
                        forceStreaming: options.streaming === true,
                        noMultiGen: true,
                        moduleId: ScriptingEngineState.moduleId,
                    }, mode as 'emotion' | 'memory' | 'otherAx' | 'submodel' | 'translate', signal)), signal)

                    if(result.type === 'fail'){
                        // Surface silent aux failures (see v2RunLLM warn) — Lua callers
                        // often ignore success:false, hiding the death entirely.
                        console.warn('[lua] axLLM request failed:', result.result)
                        return JSON.stringify({
                            success: false,
                            result: 'Error: ' + result.result
                        })
                    }

                    if(result.type === 'streaming'){
                        try {
                            return JSON.stringify({
                                success: true,
                                result: await raceAbort(() => (collectLuaStreamText(result.result)), signal)
                            })
                        } catch (error) {
                            throwIfAborted(signal);
                            return JSON.stringify({
                                success: false,
                                result: 'Error: ' + error
                            })
                        }
                    }

                    if(result.type === 'multiline'){
                        return JSON.stringify({
                            success: false,
                            result: result.result
                        })
                    }

                    return JSON.stringify({
                        success: true,
                        result: result.result
                    })
                } catch (error) {
                    if (signal?.aborted) return JSON.stringify({ success: false, result: 'Error: Aborted' })
                    throw error
                }
            })

            declareAPI('getCharacterLastMessage', (id: string) => {
                if (ScriptingEngineState.signal?.aborted) return
                const chat = ScriptingEngineState.chat
                if (!chat) {
                    return ''
                }

                const db = getDatabase()
                const selchar = db.characters[get(selectedCharID)]

                let pointer = chat.message.length - 1
                while (pointer >= 0) {
                    if (chat.message[pointer].role === 'char') {
                        const messageData = chat.message[pointer].data
                        return messageData
                    }
                    pointer--
                }

                return selchar.firstMessage
            })

            declareAPI('getUserLastMessage', (id: string) => {
                if (ScriptingEngineState.signal?.aborted) return
                const chat = ScriptingEngineState.chat
                if (!chat) {
                    return ''
                }

                let pointer = chat.message.length - 1
                while (pointer >= 0) {
                    if (chat.message[pointer].role === 'user') {
                        const messageData = chat.message[pointer].data
                        return messageData
                    }
                    pointer--
                }

                return ''
            })

            declareAPI('getCharacterLastMessage', (id: string) => {
                if (ScriptingEngineState.signal?.aborted) return
                const chat = ScriptingEngineState.chat
                if (!chat) {
                    return ''
                }

                const db = getDatabase()
                const selchar = db.characters[get(selectedCharID)]

                let pointer = chat.message.length - 1
                while (pointer >= 0) {
                    if (chat.message[pointer].role === 'char') {
                        const messageData = chat.message[pointer].data
                        return messageData
                    }
                    pointer--
                }

                return selchar.firstMessage
            })

            declareAPI('getUserLastMessage', (id: string) => {
                if (ScriptingEngineState.signal?.aborted) return
                const chat = ScriptingEngineState.chat
                if (!chat) {
                    return ''
                }

                let pointer = chat.message.length - 1
                while (pointer >= 0) {
                    if (chat.message[pointer].role === 'user') {
                        const messageData = chat.message[pointer].data
                        return messageData
                    }
                    pointer--
                }
                return ''
            })

            console.log('Running Lua code:', code)
            if(ScriptingEngineState.type === 'lua'){
                const luaEngine = ScriptingEngineState.engine
                await luaEngine?.doString(luaCodeWrapper(code))
                const luaHandlers: LuaHandlers = {
                    onInput: luaEngine?.global.get('onInput'),
                    onOutput: luaEngine?.global.get('onOutput'),
                    onStart: luaEngine?.global.get('onStart'),
                    onButtonClick: luaEngine?.global.get('onButtonClick'),
                    callListenMain: luaEngine?.global.get('callListenMain'),
                }
                // Detector only — it exists to WARN that a later chunk replaced a
                // global. It must never decide whether init succeeded: a throw here
                // would skip the `code` stamp below, so every later call would
                // re-init the engine (the MB-scale doString storm cf66d09c removed).
                // Failing it closed costs telemetry; failing it open costs nothing.
                let luaHandlerSnapshotMatches: ((name: string) => boolean) | undefined
                try {
                    luaHandlerSnapshotMatches = await luaEngine?.doString(`
local globals = _G
local snapshot = {
    onInput = onInput,
    onOutput = onOutput,
    onStart = onStart,
    onButtonClick = onButtonClick,
    callListenMain = callListenMain,
}
return function(name)
    return globals[name] == snapshot[name]
end
`)
                } catch (snapshotProbeError) {
                    console.warn('[ScriptGuard] handler-override detector unavailable (dispatch still uses the init snapshot):', snapshotProbeError)
                }
                ScriptingEngineState.luaHandlers = luaHandlers
                ScriptingEngineState.luaHandlerSnapshotMatches = luaHandlerSnapshotMatches
                ScriptingEngineState.warnedLuaHandlerOverrides = new Set()
            }
            if(ScriptingEngineState.type === 'py'){
                await ScriptingEngineState.pyodide?.init(code)
            }
            ScriptingEngineState.code = code
            const initDuration = performance.now() - initStart
            if (initDuration > 250) {
                console.warn(`[ScriptPerf] script engine init took ${Math.round(initDuration)}ms (${Math.round(code.length / 1024)}KB ${type})`)
            }
        }
        throwIfAborted(arg.signal)
        let accessKey = v4()
        const revokeAccess = () => {
            ScriptingSafeIds.delete(accessKey)
            ScriptingLowLevelIds.delete(accessKey)
            ScriptingEditDisplayIds.delete(accessKey)
        }
        arg.signal?.addEventListener('abort', revokeAccess, { once: true })
        try {
        if(mode === 'editDisplay'){
            ScriptingEditDisplayIds.add(accessKey)
        }
        else{
            ScriptingSafeIds.add(accessKey)
            if(lowLevelAccess){
                ScriptingLowLevelIds.add(accessKey)
            }
        }
        let res:any
        if(ScriptingEngineState.type === 'lua'){
            const luaEngine = ScriptingEngineState.engine
            try {
                switch(mode){
                    case 'input':{
                        const func = ScriptingEngineState.luaHandlers?.onInput
                        warnIfLuaHandlerOverwritten(ScriptingEngineState, 'onInput')
                        if(func){
                            res = await func(accessKey)
                        }
                        break
                    }
                    case 'output':{
                        const func = ScriptingEngineState.luaHandlers?.onOutput
                        warnIfLuaHandlerOverwritten(ScriptingEngineState, 'onOutput')
                        if(func){
                            res = await func(accessKey)
                        }
                        break
                    }
                    case 'start':{
                        const func = ScriptingEngineState.luaHandlers?.onStart
                        warnIfLuaHandlerOverwritten(ScriptingEngineState, 'onStart')
                        if(func){
                            res = await func(accessKey)
                        }
                        break
                    }
                    case 'onButtonClick':{
                        const func = ScriptingEngineState.luaHandlers?.onButtonClick
                        warnIfLuaHandlerOverwritten(ScriptingEngineState, 'onButtonClick')
                        if(func){
                            res = await func(accessKey, data)
                        }
                        break
                    }
                    case 'onFormSubmit':{
                        const func = luaEngine.global.get('onFormSubmit')
                        if(func){
                            res = await func(accessKey, data, JSON.stringify(meta))
                        }
                        break
                    }
                    case 'editRequest':
                    case 'editDisplay':
                    case 'editInput':
                    case 'editOutput':{
                        if (!ScriptingEngineState.editListeners?.has(mode)) {
                            res = data
                            break
                        }
                        const func = ScriptingEngineState.luaHandlers?.callListenMain
                        // Same override telemetry as the four standard handlers: this
                        // dispatches EVERY edit mode, so a clobber here silently kills
                        // every listenEdit registration at once.
                        warnIfLuaHandlerOverwritten(ScriptingEngineState, 'callListenMain')
                        if(func){
                            // editDisplay receives and returns raw strings.
                            const directString = mode === 'editDisplay'
                            const value = directString ? data : JSON.stringify(data)
                            const serializedMeta = JSON.stringify(meta)

                            res = await func(mode, accessKey, value, serializedMeta)
                            if (!directString) {
                                res = JSON.parse(res)
                            }
                        }
                        break
                    }
                    default:{
                        const func = luaEngine.global.get(mode)
                        if(func){
                            res = await func(accessKey)
                        }
                        break
                    }
                }   
                if(res === false){
                    ScriptingEngineState.stopSending = true
                }
            } catch (error) {
                console.error(error)
            }
        }
        if(ScriptingEngineState.type === 'py'){
            switch(mode){
                case 'input':{
                    res = await ScriptingEngineState.pyodide?.python(`onInput('${accessKey}')`)
                    break
                }
                case 'output':{
                    res = await ScriptingEngineState.pyodide?.python(`onOutput('${accessKey}')`)
                    break
                }
                case 'start':{
                    res = await ScriptingEngineState.pyodide?.python(`onStart('${accessKey}')`)
                    break
                }
                case 'onButtonClick':{
                    res = await ScriptingEngineState.pyodide?.python(`onButtonClick('${accessKey}', '${data as string}')`)
                    break
                }
                case 'editRequest':
                case 'editDisplay':
                case 'editInput':
                case 'editOutput':{
                    res = await ScriptingEngineState.pyodide?.python(`callListenMain('${mode}', '${accessKey}', '${JSON.stringify(data)}', '${JSON.stringify(meta)}')`)
                    res = JSON.parse(res)
                    break
                }
                default:{
                    res = await ScriptingEngineState.pyodide?.python(`${mode}('${accessKey}')`)
                    break
                }
            }
        }
        throwIfAborted(arg.signal)
        chat = ScriptingEngineState.chat

        return {
            stopSending: ScriptingEngineState.stopSending ?? false, chat, res
        }
        } finally {
            revokeAccess()
            arg.signal?.removeEventListener('abort', revokeAccess)
        }
        })
    } finally {
        ScriptingEngineState.inUse = ScriptingEngineState.inUse! - 1
    }
}

async function makeLuaFactory(){
    const nodeRuntime = typeof process === 'object' && !!process.versions?.node
    const _luaFactory = new LuaFactory(nodeRuntime ? undefined : luaWasmUrl)
    async function mountFile(name:string){
        let code = ''
        for(let i = 0; i < 3; i++){
            try {
                const res = await fetch('/lua/' + name)
                if(res.status >= 200 && res.status < 300){
                    code = await res.text()
                    break
                }
            } catch (error) {}
        }
        await _luaFactory.mountFile(name,code)
    }

    await mountFile('json.lua')
    luaFactory = _luaFactory
}

async function ensureLuaFactory() {
    if (luaFactory) return;
    
    if (luaFactoryPromise) {
        try {
            await luaFactoryPromise;
        } catch (error) {
            luaFactoryPromise = null;
        }
        return;
    }

    try {
        luaFactoryPromise = makeLuaFactory();
        await luaFactoryPromise;
    } finally {
        luaFactoryPromise = null;
    }
}

async function getOrCreateEngineState(
    type: 'lua'|'py',
    bucket: string,
    code: string,
): Promise<ScriptingEngineState> {
    let enginesByCode = ScriptingEngines.get(bucket);
    if (!enginesByCode) {
        enginesByCode = new Map<string, ScriptingEngineState>()
        ScriptingEngines.set(bucket, enginesByCode)
    }

    let engineState = enginesByCode.get(code);
    if (engineState) {
        engineState.inUse = (engineState.inUse ?? 0) + 1
        return engineState;
    }

    let pendingByCode = pendingEngineCreations.get(bucket)
    if (!pendingByCode) {
        pendingByCode = new Map<string, Promise<ScriptingEngineState>>()
        pendingEngineCreations.set(bucket, pendingByCode)
    }

    let pendingCreation = pendingByCode.get(code);
    if (pendingCreation) {
        const pendingState = await pendingCreation;
        pendingState.inUse = (pendingState.inUse ?? 0) + 1
        return pendingState;
    }

    const creationPromise = Promise.resolve().then(() => {
        const engineState: ScriptingEngineState = {
            mutex: new Mutex(),
            type: type,
            lastUsedAt: ++engineUseCounter,
            inUse: 1,
        };
        enginesByCode.set(code, engineState);
        return engineState;
    });

    pendingByCode.set(code, creationPromise);
    const clearPendingCreation = () => {
        if (pendingByCode.get(code) === creationPromise) {
            pendingByCode.delete(code)
        }
    }
    void creationPromise.then(clearPendingCreation, clearPendingCreation)

    return creationPromise;
}

function luaCodeWrapper(code:string){
    return `
json = require 'json'

function getChat(id, index)
    return json.decode(getChatMain(id, index))
end

function getFullChat(id)
    return json.decode(getFullChatMain(id))
end

function getRecentChats(id, count)
    return json.decode(getRecentChatsMain(id, count))
end

function setFullChat(id, value)
    setFullChatMain(id, json.encode(value))
end

function log(value)
    logMain(json.encode(value))
end

function getLoreBooks(id, search)
    return json.decode(getLoreBooksMain(id, search))
end


function loadLoreBooks(id)
    return json.decode(loadLoreBooksMain(id):await())
end

function LLM(id, prompt, useMultimodal, options)
    useMultimodal = useMultimodal or false
    options = options or {}
    return json.decode(LLMMain(id, json.encode(prompt), useMultimodal, json.encode(options)):await())
end

function axLLM(id, prompt, useMultimodal, options)
    useMultimodal = useMultimodal or false
    options = options or {}
    return json.decode(axLLMMain(id, json.encode(prompt), useMultimodal, json.encode(options)):await())
end

function getCharacterImage(id)
    return getCharacterImageMain(id):await()
end

function getPersonaImage(id)
    return getPersonaImageMain(id):await()
end

local editRequestFuncs = {}
local editDisplayFuncs = {}
local editInputFuncs = {}
local editOutputFuncs = {}

function listenEdit(type, func)
    if type == 'editRequest' then
        editRequestFuncs[#editRequestFuncs + 1] = func
        __registerEditListener(type)
        return
    end

    if type == 'editDisplay' then
        editDisplayFuncs[#editDisplayFuncs + 1] = func
        __registerEditListener(type)
        return
    end

    if type == 'editInput' then
        editInputFuncs[#editInputFuncs + 1] = func
        __registerEditListener(type)
        return
    end

    if type == 'editOutput' then
        editOutputFuncs[#editOutputFuncs + 1] = func
        __registerEditListener(type)
        return
    end

    throw('Invalid type')
end

function getState(id, name)
    local escapedName = "__"..name
    return json.decode(getChatVar(id, escapedName))
end

function setState(id, name, value)
    local escapedName = "__"..name
    setChatVar(id, escapedName, json.encode(value))
end

function setStateChanged(id, name, value)
    local escapedName = "__"..name
    return setChatVarChanged(id, escapedName, json.encode(value))
end

function async(callback)
    return function(...)
        local co = coroutine.create(callback)
        local safe, result = coroutine.resume(co, ...)

        return Promise.create(function(resolve, reject)
            local checkresult
            local step = function()
                if coroutine.status(co) == "dead" then
                    local send = safe and resolve or reject
                    return send(result)
                end

                safe, result = coroutine.resume(co)
                checkresult()
            end

            checkresult = function()
                if safe and result == Promise.resolve(result) then
                    result:finally(step)
                else
                    step()
                end
            end

            checkresult()
        end)
    end
end

callListenMain = async(function(eventType, id, value, meta)
    local realValue = value
    local realMeta = json.decode(meta)

    if eventType == 'editDisplay' then
        local realValue = value
        for _, func in ipairs(editDisplayFuncs) do
            local output = func(id, realValue, realMeta)
            local outputType = type(output)
            if outputType == 'string' then
                realValue = output
            else
                print('Error: Lua editDisplay must return a string, received ' .. outputType)
            end
        end
        return realValue
    end

    realValue = json.decode(value)

    if eventType == 'editRequest' then
        for _, func in ipairs(editRequestFuncs) do
            realValue = func(id, realValue, realMeta)
        end
    end

    if eventType == 'editInput' then
        for _, func in ipairs(editInputFuncs) do
            realValue = func(id, realValue, realMeta)
        end
    end

    if eventType == 'editOutput' then
        for _, func in ipairs(editOutputFuncs) do
            realValue = func(id, realValue, realMeta)
        end
    end

    return json.encode(realValue)
end)

${code}
`
}

export async function runLuaEditTrigger<T extends string|OpenAIChat[]>(char:character|simpleCharacterArgument, mode:string, content:T, meta?:object, signal?: AbortSignal):Promise<T>{
    throwIfAborted(signal)
    switch(mode){
        case 'editinput':
            mode = 'editInput'
            break
        case 'editoutput':
            mode = 'editOutput'
            break
        case 'editdisplay':
            mode = 'editDisplay'
            break
        case 'editprocess':
            return content
    }

    try {
        let data = content

        const triggers = char.triggerscript.map((v) => {
            v.lowLevelAccess = false
            return v
        }).concat(getModuleTriggers())
    
        for(let trigger of triggers){
            if(trigger?.effect?.[0]?.type === 'triggerlua'){
                const start = performance.now()
                const code = trigger.effect[0].code
                const runResult = await raceAbort(() => (runScripted(code, {
                    char: char,
                    lowLevelAccess: false,
                    mode: mode,
                    data,
                    meta,
                    signal,
                })), signal)
                const dur = performance.now() - start
                if(dur > 250){
                    console.warn(`[ScriptPerf] Lua trigger '${trigger.comment || 'unnamed'}' (${mode}) took ${Math.round(dur)}ms`)
                }
                data = runResult.res ?? data
            }
        }
        
    
        return data   
    } catch (error) {
        throwIfAborted(signal)
        return content
    }
}

export async function runLuaInteractionTrigger(type: 'button'|'form', char: character|simpleCharacterArgument, triggerKey: string, meta?: object, chat: Chat = getCurrentChat()): Promise<any> {
    const mode = type === 'button' ? 'onButtonClick' : 'onFormSubmit'
    // The caller awaits this while the user can open another chat, so every
    // script here works on, and keeps its variables in, the chat it started on.
    const defaultVariables = char.type !== 'simple' ? char.defaultVariables : undefined
    const getVar = (key:string) => getChatVarOf(chat, key, defaultVariables)
    const setVar = (key:string, value:string) => setChatVarOf(chat, key, value)

    let runResult
    try {
        const triggers = char.triggerscript.map<triggerscript>((v) => ({
            ...v,
            lowLevelAccess: char.type !== 'simple' ? char.lowLevelAccess ?? false : false
        })).concat(getModuleTriggers())

        for(let trigger of triggers){
            if(trigger?.effect?.[0]?.type === 'triggerlua'){
                runResult = await runScripted(trigger.effect[0].code, {
                    char,
                    chat,
                    data: triggerKey,
                    getVar,
                    setVar,
                    lowLevelAccess: trigger.lowLevelAccess,
                    meta,
                    mode,
                    moduleId: trigger.moduleId,
                })
            }
        }
    } catch (error) {
        throw(error)
    }
    return runResult   
}

class PyodideContext{
    worker: Worker;
    apis: Record<string, (...args:any[]) => any> = {};
    inited: boolean = false;
    constructor(){
        this.worker = new Worker(new URL('./pyworker.ts', import.meta.url), {
            type: 'module'
        })
        this.worker.onmessage = (event:MessageEvent) => {
            if(event.data.type === 'call'){
                const { function: func, args, callId } = event.data;
                if(this.apis[func]){
                    this.apis[func](...args).then((result) => {
                        this.worker.postMessage({
                            type: 'functionResult',
                            callId: callId,
                            result: result
                        });
                    }).catch((error) => {
                        this.worker.postMessage({
                            type: 'error',
                            error: error.message,
                            id: callId
                        });
                    });
                } else {
                    this.worker.postMessage({
                        type: 'error',
                        error: `Function ${func} not found`,
                        id: callId
                    });
                }
            }
        }
    }
    declareAPI(name:string, func:(...args:any[]) => any){
        this.apis[name] = func;
    }
    async init(code:string){
        if(this.inited){
            return;
        }
        const id = v4();
        return new Promise<void>((resolve, reject) => {
            this.worker.onmessage = (event:MessageEvent) => {
                if(event.data.id !== id){
                    return
                }

                if(event.data.type === 'init'){
                    this.inited = true;
                    resolve();
                } else if(event.data.type === 'error'){
                    reject(new Error(event.data.error));
                }
            };
            this.worker.postMessage({
                type: 'init',
                code: code,
                id: id,
                moduleFunctions: Object.keys(this.apis)
            });
        });
    }
    async python(call:string){
        const id = v4();
        return new Promise<any>((resolve, reject) => {
            this.worker.onmessage = (event:MessageEvent) => {
                if(event.data.id !== id){
                    return
                }

                if(event.data.type === 'python'){
                    resolve(event.data.call);
                } else if(event.data.type === 'error'){
                    reject(new Error(event.data.error));
                }
            };
            this.worker.postMessage({
                type: 'python',
                call: call,
                id: id
            });
        });
    }
    close(){
        this.worker.terminate();
    }
}
