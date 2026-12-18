import { raceAbort, throwIfAborted } from "../../process/abort";
import { allowedDbKeys, pluginReadOnlyDbKeys, customProviderStore, getV2PluginAPIs, handlePluginInstallViaPlugin, pluginV2, type EditFunction, type PluginV2ProviderArgument, type PluginV2ProviderOptions, type RisuPlugin } from "../plugins.svelte";
import { SandboxHost } from "./factory";
import { getCurrentChat, getCurrentContextLite, getDatabase, normalizeChat } from "src/ts/storage/database.svelte";
import { resolveClassicModelId } from "src/ts/process/request/modelPresetBinding";
import { makeChatGPTPlanApi } from "./chatGPTPlan";
import { fetchChatForPlugin, savePluginChat } from "src/ts/storage/chatStorage";
import { SafeLocalPluginStorage, tagWhitelist } from "../pluginSafeClass";
import { recordOwner, removeOwner, clearOwners } from "../pluginStorageMeta";
import * as pluginStorageStore from "../pluginStorageStore";
import DOMPurify from 'dompurify';
import { additionalChatMenu, additionalFloatingActionButtons, additionalHamburgerMenu, additionalSettingsMenu, alertStore as alertStateStore, bodyIntercepterStore, chatPanelStore, DBState, selectedCharID, type MenuDef } from "src/ts/stores.svelte";
import { v4 } from "uuid";
import { sleep } from "src/ts/util";
import { alertConfirm, alertError, alertNormal, alertNormalWait, notifyInfo, notifyWarning } from "src/ts/alert";
import { language } from "src/lang";
import { checkCharOrder, forageStorage, getFetchLogs } from "src/ts/globalApi.svelte";
import { fetchLogUrlForPlugin } from "./fetchLogUrl";
import { changeColorScheme, updateColorScheme, updateTextThemeAndCSS, type ColorScheme } from "src/ts/gui/colorscheme";
import { get } from "svelte/store";
import { registerMCPModule, unregisterMCPModule } from "src/ts/process/mcp/pluginmcp";
import { getInlayAssetForPlugin } from "src/ts/process/files/inlays";
import { getLLMCache, searchLLMCache } from "src/ts/translator/translator";
import { hasher, risuChatParser, type CbsConditions } from "src/ts/parser/parser.svelte";
import { LLMFlags, LLMFormat, LLMProvider, LLMTokenizer, type LLMModel } from "src/ts/model/types";
import { readPersistentJson, removePersistentKey, writePersistentJson } from "src/ts/storage/persistentKv";
import { endAllGenerations } from "src/ts/process/generationState";
import { sendChat as processSendChat, doingChat } from "src/ts/process/index.svelte";
import { processScriptFull, type ScriptMode } from "src/ts/process/scripts";
import { getModelInfo } from "src/ts/model/modellist";
import type { ModelModeExtended } from "src/ts/process/request/shared";
import { requestChatDataMain } from "src/ts/process/request/request";
import type { OpenAIChat } from "src/ts/process/index.svelte";
import { authorizeIllustrationV3Plugin, createIllustrationV3CapabilityIfAuthorized, type AuthorizedIllustrationV3Bridge } from "src/ts/process/illustrationJobs/v3Bridge";
import {
    createPluginAtomicSandboxApi,
    createPluginInternalAtomicSandboxApi,
} from "src/ts/process/pluginPrimitives/pluginAtomic";
import { createDefaultPluginImagesApi } from "src/ts/process/pluginPrimitives/pluginImages";
import { createDefaultPluginInlayMediaApi } from "src/ts/process/pluginPrimitives/pluginInlayMedia";
import { createDefaultComfySandboxApi } from "src/ts/process/pluginPrimitives/comfyOrchestrator";
import { createAuthorizedIllustrationV3HostBridge } from "src/ts/process/illustrationJobs/v3BridgeHost";
import { tokenize as tokenizerTokenize, tokenizeAccurate as tokenizerTokenizeAccurate, encodeWithTokenizer, tokenizerList } from "src/ts/tokenizer";
import { getModuleLorebooks } from "src/ts/process/modules";
import { hydratePluginCharacterSnapshot, hydratePluginDatabaseSnapshot, restorePluginCharacterManifest } from "../pluginCharacterSnapshot";
import { PLUGIN_CUSTOM_STORAGE_KEY, wantsFullPluginStorage } from "../pluginDbProxy";
import { createInlayFromData } from "src/ts/process/files/inlays";
import {
    registerTTSPreprocessor,
    unregisterTTSPreprocessor,
    registerTTSPostprocessor,
    unregisterTTSPostprocessor,
    type BeforeTTSContext,
    type BeforeTTSResult,
    type AfterTTSContext,
    type AfterTTSResult,
    type TTSHookFn,
} from "src/ts/process/ttsHooks";
import {
    createPluginPermissionManager,
    type DbWriteSeedRecord,
    type PluginPermissionDesc,
    type PluginPermissionPresetState,
} from "./pluginPermissionState";
import { databaseWriteTarget, describeDbWriteTarget, runGuardedDbWrite, type DbWriteTarget } from "./dbWriteGuard";

export { pluginPermissionDescList } from "./pluginPermissionState";
export type { PluginPermissionDesc, PluginPermissionPresetState } from "./pluginPermissionState";
import isEqual from "lodash/isEqual";

/*
    V3 API for RisuAI Plugins

    Before adding new APIs here, please check the limitations

    - APIs must be a functions
        - If you want nested objects, first add as a plain function, `_getPluginStorage` for example
            And add it too _getAliases function ({'pluginStorage':{'getItem': '_getPluginStorage', ... }})
            This will make pluginStorage.getItem() work in plugins
        - If you need constants, use _getPropertiesForInitialization to set them up
            For example apiVersion and apiVersionCompatibleWith are set this way,
            Accessable in plugins as risuai.apiVersion
    - APIs must return, or accept as parameters, only the following types:
        - Serializable data (string, number, boolean, null, array, object)
        - Class instances marked with __classType = 'REMOTE_REQUIRED'
        - Callback functions (only as parameters)
        - Note that Class or Callbacks inside arrays or objects are not supported
*/

const pluginChannel = new Map<string, Function>();
type TrackedEventListener = {
    pluginName: string
    eventTarget: EventTarget
    type: string
    listener: EventListenerOrEventListenerObject
    options: AddEventListenerOptions
};
const pluginEventListeners: TrackedEventListener[] = [];

class SafeElement {
    #element: HTMLElement;
    #eventTarget: EventTarget;  // Differs from #element for SafeDocument
    protected readonly pluginName: string;
    __classType = 'REMOTE_REQUIRED' as const;

    constructor(element: HTMLElement, pluginName: string = '', eventTarget?: EventTarget) {
        if(element.getAttribute('freezed')){
            throw new Error("This element cannot be accessed by SafeELement")
        }
        this.#element = element;
        this.#eventTarget = eventTarget ?? element;
        this.pluginName = pluginName;
    }

    public appendChild(child: SafeElement) {
        this.#element.appendChild(child.#element);
    }

    public removeChild(child: SafeElement) {
        this.#element.removeChild(child.#element);
    }

    public replaceChild(newChild: SafeElement, oldChild: SafeElement) {
        this.#element.replaceChild(newChild.#element, oldChild.#element);
    }

    public replaceWith(newElement: SafeElement) {
        this.#element.replaceWith(newElement.#element);
    }

    public cloneNode(deep: boolean = false): SafeElement {
        const cloned = this.#element.cloneNode(deep);
        return new SafeElement(cloned as HTMLElement, this.pluginName);
    }

    public prepend(child: SafeElement) {
        this.#element.prepend(child.#element);
    }

    public remove() {
        this.#element.remove();
    }

    public innerText(): string {
        return this.#element.innerText;
    }

    public textContent(): string | null {
        return this.#element.textContent;
    }

    public setTextContent(value: string) {
        this.#element.textContent = value;
    }

    public setInnerText(value: string) {
        this.#element.innerText = value;
    }


    public setAttribute(name: string, value: string) {
        if(!name.startsWith('x-')){
            throw new Error("Can only set attributes starting with 'x-' for security reasons. for other attributes, use dedicated methods.");
        }
        this.#element.setAttribute(name, value);
    }
    public getAttribute(name: string): string | null {
        if(!name.startsWith('x-')){
            throw new Error("Can only get attributes starting with 'x-' for security reasons. for other attributes, use dedicated methods.");
        }
        return this.#element.getAttribute(name);
    }
    public setStyle(property: string, value: string) {
        (this.#element.style as any)[property] = value;
    }
    public getStyle(property: string): string {
        return (this.#element.style as any)[property];
    }
    public getStyleAttribute(): string {
        return this.#element.getAttribute('style') || '';
    }
    public setStyleAttribute(value: string) {
        this.#element.setAttribute('style', value);
    }
    public addClass(className: string) {
        // 
        this.#element.classList.add(className);
    }
    public removeClass(className: string) {
        // 
        this.#element.classList.remove(className);
    }
    public setClassName(className: string){
        this.#element.className = className
    }
    public getClassName(){
        return this.#element.className
    }
    public hasClass(className: string): boolean {
        //We don't need to check the className here since we're just checking
        return this.#element.classList.contains(className);
    }
    public focus() {
        this.#element.focus();
    }
    public getChildren(): SafeClassArray<SafeElement> {
        const children: SafeElement[] = [];
        this.#element.childNodes.forEach(node => {
            if(node instanceof HTMLElement) {
                children.push(new SafeElement(node, this.pluginName));
            }
        });
        return new SafeClassArray<SafeElement>(children);
    }
    public getParent(): SafeElement | null {
        if(this.#element.parentElement) {
            return new SafeElement(this.#element.parentElement, this.pluginName);
        }
        return null;
    }
    public getInnerHTML(): string {
        return this.#element.innerHTML;
    }
    public getOuterHTML(): string {
        return this.#element.outerHTML;
    }
    public clientHeight(): number {
        return this.#element.clientHeight;
    }
    public clientWidth(): number {
        return this.#element.clientWidth;
    }
    public clientTop(): number {
        return this.#element.clientTop;
    }
    public clientLeft(): number {
        return this.#element.clientLeft;
    }
    public nodeName(): string {
        return this.#element.nodeName;
    }
    public nodeType(): number {
        return this.#element.nodeType;
    }
    public querySelectorAll(selector: string): SafeClassArray<SafeElement> {
        const nodeList = this.#element.querySelectorAll(selector);
        const elements: SafeElement[] = [];
        nodeList.forEach(node => {
            if(node instanceof HTMLElement) {
                elements.push(new SafeElement(node, this.pluginName));
            }
        });
        return new SafeClassArray<SafeElement>(elements);
    }
    public querySelector(selector: string): SafeElement | null {
        const element = this.#element.querySelector(selector);
        if(element instanceof HTMLElement) {
            return new SafeElement(element, this.pluginName);
        }
        return null;
    }
    public getElementById(id: string): SafeElement | null {
        const element = this.querySelector('#' + id);
        return element;
    }
    public getElementsByClassName(className: string): SafeClassArray<SafeElement> {
        return this.querySelectorAll('.' + className);
    }
    public getClientRects(): DOMRectList {
        return this.#element.getClientRects();
    }
    public getBoundingClientRect(): DOMRect {
        return this.#element.getBoundingClientRect();
    }
    public setInnerHTML(value: string) {
        const san = DOMPurify.sanitize(value);
        this.#element.innerHTML = san;
    }
    public setOuterHTML(value: string) {
        const san = DOMPurify.sanitize(value);
        this.#element.outerHTML = san;
    }
    public scrollIntoView(options?: boolean | ScrollIntoViewOptions) {
        this.#element.scrollIntoView(options);
    }
    #eventIdMap = new Map<string, TrackedEventListener>()

    public async addEventListener(type:string, listener: (event: any) => void, options?: boolean | AddEventListenerOptions):Promise<string> {
        const realOptions = typeof options === 'boolean' ? { capture: options } : options || {};

        //allowed with unlimited
        const allowedDocumentEventListeners = [
            'click',
            'dblclick',
            'contextmenu',
            'mousedown',
            'mouseup',
            'mousemove',
            'mouseover',
            'mouseleave',
            'pointercancel',
            'pointerdown',
            'pointerenter',
            'pointerleave',
            'pointermove',
            'pointerout',
            'pointerover',
            'pointerup',
            'scroll',
            'scrollend'
        ]

        //allowed, but it has fingerprinting issues,
        //so it will be delayed random ms.
        const allowedDelayedEventListeners = [
            'keydown',
            'keyup',
            'keypress'
        ]

        const id = v4()

        const trimEvent = (event: MouseEvent | KeyboardEvent | Event) => {
            if(event instanceof MouseEvent){
                return {
                    type: event.type,
                    clientX: event.clientX,
                    clientY: event.clientY,
                    button: event.button,
                    buttons: event.buttons,
                    altKey: event.altKey,
                    ctrlKey: event.ctrlKey,
                    shiftKey: event.shiftKey,
                    metaKey: event.metaKey,
                }
            }
            else if(event instanceof KeyboardEvent){
                return {
                    type: event.type,
                    key: event.key,
                    code: event.code,
                    repeat: event.repeat,
                    altKey: event.altKey,
                    ctrlKey: event.ctrlKey,
                    shiftKey: event.shiftKey,
                    metaKey: event.metaKey,
                }
            }
            else{
                return {
                    type: event.type
                }
            }

        }

        // Zombie-listener self-healing (2026-07-08): a plugin reload/unload tears its
        // iframe down, but nothing removes the instance's document-level listeners.
        // Every later event then fires the stale callback stub, which fast-rejects
        // ("plugin iframe is gone (stale callback stub)") — on move/scroll-class
        // events that floods the console indefinitely. A global sweep at unload
        // would kill OTHER live plugins' listeners (MARP + Omninode coexist), so
        // instead each wrapper detaches ITSELF the first time its stub reports the
        // iframe gone. Non-stale errors keep their previous (unhandled) surfacing.
        if(allowedDocumentEventListeners.includes(type)){
            const detachIfStale = (e: any) => {
                if (!String(e?.message ?? e).includes('stale callback stub')) return false;
                const tracked = this.#eventIdMap.get(id);
                if (tracked) {
                    tracked.eventTarget.removeEventListener(tracked.type, tracked.listener, tracked.options);
                    const idx = pluginEventListeners.indexOf(tracked);
                    if(idx !== -1) pluginEventListeners.splice(idx, 1);
                }
                this.#eventIdMap.delete(id);
                return true;
            }
            const modifiedListener = (event: any) => {
                try {
                    const r: any = listener(trimEvent(event))
                    if (r && typeof r.catch === 'function') r.catch((e: any) => {
                        if (!detachIfStale(e)) throw e;
                    });
                } catch (e) {
                    if (!detachIfStale(e)) throw e;
                }
            }
            const tracked: TrackedEventListener = {
                pluginName: this.pluginName,
                eventTarget: this.#eventTarget,
                type,
                listener: modifiedListener as EventListenerOrEventListenerObject,
                options: realOptions,
            };
            this.#eventIdMap.set(id, tracked);
            pluginEventListeners.push(tracked);
            tracked.eventTarget.addEventListener(tracked.type, tracked.listener, tracked.options);
            return id;
        }
        else if(allowedDelayedEventListeners.includes(type)){
            const detachIfStale = (e: any) => {
                if (!String(e?.message ?? e).includes('stale callback stub')) return false;
                const tracked = this.#eventIdMap.get(id);
                if (tracked) {
                    tracked.eventTarget.removeEventListener(tracked.type, tracked.listener, tracked.options);
                    const idx = pluginEventListeners.indexOf(tracked);
                    if(idx !== -1) pluginEventListeners.splice(idx, 1);
                }
                this.#eventIdMap.delete(id);
                return true;
            }
            const modifiedListener = (event: any) => {
                let delay = 0;
                try {
                    delay = (crypto.getRandomValues(new Uint32Array(1))[0] / 100) % 100; //0-99 ms
                } catch (error) {}
                setTimeout(() => {
                    try {
                        const r: any = listener(trimEvent(event));
                        if (r && typeof r.catch === 'function') r.catch((e: any) => {
                            if (!detachIfStale(e)) throw e;
                        });
                    } catch (e) {
                        if (!detachIfStale(e)) throw e;
                    }
                }, delay);
            }
            const tracked: TrackedEventListener = {
                pluginName: this.pluginName,
                eventTarget: this.#eventTarget,
                type,
                listener: modifiedListener as EventListenerOrEventListenerObject,
                options: realOptions,
            };
            this.#eventIdMap.set(id, tracked);
            pluginEventListeners.push(tracked);
            tracked.eventTarget.addEventListener(tracked.type, tracked.listener, tracked.options);
            return id;
        }
        else{
            throw new Error(`Event listener of type '${type}' is not allowed for security reasons.`);
        }        
    }

    public removeEventListener(type:string, id:string, options?: boolean | EventListenerOptions) {
        // type/options are unused, but are kept in the signature for API compatibility
        // DOM removal silently no-ops if type/capture don't exactly match the registration, so the stored record is replayed instead
        const tracked = this.#eventIdMap.get(id);
        if(tracked){
            tracked.eventTarget.removeEventListener(tracked.type, tracked.listener, tracked.options);
            const idx = pluginEventListeners.indexOf(tracked);
            if(idx !== -1) pluginEventListeners.splice(idx, 1);
            this.#eventIdMap.delete(id);
        }
    }

    public matches (selector: string): boolean {
        return this.#element.matches(selector);
    }
}

class SafeDocument extends SafeElement {
    __classType = 'REMOTE_REQUIRED' as const;
    constructor(document: Document, pluginName: string = '') {
        // document-level events (including viewport scroll) are bound to the Document
        super(document.documentElement, pluginName, document);
    }
    createElement(tagName: string): SafeElement {
        if(!tagWhitelist.includes(tagName.toLowerCase())) {
            console.warn(`Creation of <${tagName}> elements is restricted. Creating a <div> instead.`);
            tagName = 'div';
        }
        if(tagName.toLowerCase() === 'a'){
            console.warn(`<a> can be created but href attribute cannot be set directly for security reasons. Use .createAnchorElement(href: string) to create safe anchor elements.`);
        }
        const element = document.createElement(tagName);
        return new SafeElement(element, this.pluginName);
    }
    createAnchorElement(href: string): SafeElement {
        const anchor = document.createElement('a');
        try {
            const url = new URL(href);
            if(url.protocol !== 'http:' && url.protocol !== 'https:'){
                throw new Error("Invalid protocol");
            }
            anchor.setAttribute('href', url.toString());
        } catch (error) {
            console.warn(`Invalid URL provided for anchor element: ${href}. Setting href to '#' instead.`);
            anchor.setAttribute('href', '#');
        }
        return new SafeElement(anchor, this.pluginName);
    }
}

type SafeMutationRecordObject = {
    type: string;
    target: SafeElement;
    addedNodes: SafeElement[];
    removedNodes: SafeElement[];
}

class SafeClassArray<T> {
    #items: T[];
    __classType = 'REMOTE_REQUIRED' as const;
    constructor(items: T[] = []) {
        this.#items = items;
    }
    at(index: number): T {
        return this.#items.at(index);
    }
    length(): number {
        return this.#items.length;
    }
    push(item: T) {
        this.#items.push(item);
    }
}

class SafeMutationRecord{
    __classType = 'REMOTE_REQUIRED' as const;
    #type: string;
    #target: SafeElement;
    #addedNodes: SafeClassArray<SafeElement>;
    #removedNodes: SafeClassArray<SafeElement>;
    constructor(type: string, target: SafeElement, addedNodes: SafeElement[], removedNodes: SafeElement[]) {
        this.#type = type;
        this.#target = target;
        this.#addedNodes = new SafeClassArray<SafeElement>(addedNodes);
        this.#removedNodes = new SafeClassArray<SafeElement>(removedNodes);
    }
    getType(): string {
        return this.#type;
    }
    getTarget(): SafeElement {
        return this.#target;
    }
    getAddedNodes(): SafeClassArray<SafeElement> {
        return this.#addedNodes;
    }
    getRemovedNodes(): SafeClassArray<SafeElement> {
        return this.#removedNodes;
    }
}

type SafeMutationCallback = (mutations: SafeClassArray<SafeMutationRecord>) => void;

class SafeMutationObserver {
    #observer: MutationObserver;
    __classType = 'REMOTE_REQUIRED' as const;
    constructor(callback: SafeMutationCallback, pluginName: string = '') {
        this.#observer = new MutationObserver((mutations) => {
            const safeMutations: SafeMutationRecordObject[] = mutations.map(mutation => {

                const elementMapHelper = (nodeList: NodeList): SafeElement[] => {
                    const elements: SafeElement[] = [];
                    nodeList.forEach(node => {
                        if(node instanceof HTMLElement) {
                            elements.push(new SafeElement(node, pluginName));
                        }
                    })
                    return elements;
                }

                return {
                    type: mutation.type,
                    target: new SafeElement(mutation.target as HTMLElement, pluginName),
                    addedNodes: elementMapHelper(mutation.addedNodes),
                    removedNodes: elementMapHelper(mutation.removedNodes)
                    
                }
            })

            const safeClassed = new SafeClassArray<SafeMutationRecord>([]);
            for(const record of safeMutations){
                safeClassed.push(new SafeMutationRecord(
                    record.type,
                    record.target,
                    record.addedNodes,
                    record.removedNodes,
                ));
            }
            callback(safeClassed);
        });
    }

    observe(element:SafeElement, options: MutationObserverInit) {
        const identifier = v4();
        element.setAttribute('x-identifier', identifier);
        const rawElement = document.querySelector(`[x-identifier="${identifier}"]`) as HTMLElement;
        if(rawElement){
            this.#observer.observe(rawElement, options);
            element.setAttribute('x-identifier', '');
        }
    }

    disconnect() {
        this.#observer.disconnect();
    }

}

const pluginUnloadCallbacks: Map<string, Function[]> = new Map();

const addPluginUnloadCallback = (pluginName: string, callback: Function) => {
    if(!pluginUnloadCallbacks.has(pluginName)){
        pluginUnloadCallbacks.set(pluginName, []);
    }
    pluginUnloadCallbacks.get(pluginName)?.push(callback);
}

const makeMenuUnloadCallback = (menuId:string, menuStore: MenuDef[]) =>{
    return () => {
        const index = menuStore.findIndex(item => item.id === menuId);
        if(index !== -1){
            menuStore.splice(index, 1);
        }
    }
}

const removeChatPanel = (id: string) => {
    const index = chatPanelStore.findIndex(item => item.id === id);
    if(index !== -1){
        chatPanelStore.splice(index, 1);
    }
}

const removePluginChatPanels = (pluginName: string) => {
    for(let i = chatPanelStore.length - 1; i >= 0; i--){
        if(chatPanelStore[i].pluginName === pluginName){
            chatPanelStore.splice(i, 1);
        }
    }
}

const unloadV3Plugin = async (pluginName: string) => {
    const callbacks = pluginUnloadCallbacks.get(pluginName);
    const instance = v3PluginInstances.find(p => p.name === pluginName);
    const promises: Promise<void>[] = [];
    if(instance?.illustrationBridge){
        promises.push(instance.illustrationBridge.unload());
    }
    if(instance){
        const index = v3PluginInstances.findIndex(p => p.name === pluginName);
        if(index !== -1){
            v3PluginInstances.splice(index, 1);
        }
    }
    if(callbacks){
        pluginUnloadCallbacks.delete(pluginName); 
        for(const callback of callbacks){
            const result = callback();
            if(result instanceof Promise){
                promises.push(result);
            }
        }

    }
    if(promises.length > 0){
        await Promise.any([
            Promise.all(promises),
            sleep(1000) //timeout after 1 second
        ]);
    }
    for(let i = pluginEventListeners.length - 1; i >= 0; i--){
        const entry = pluginEventListeners[i];
        if(entry.pluginName !== pluginName) continue;
        entry.eventTarget.removeEventListener(entry.type, entry.listener, entry.options);
        pluginEventListeners.splice(i, 1);
    }
    try {
        instance?.host?.terminate();        
    } catch (error) {
        console.error(`Error terminating plugin ${pluginName}:`, error);
    }
}

const pluginPermissionStateKey = 'cache/plugin-permissions/state.json';
const dbWriteSeedKey = 'cache/plugin-permissions/dbwrite-seed.json';
const pluginPermissionManager = createPluginPermissionManager({
    readState: () => readPersistentJson(pluginPermissionStateKey),
    writeState: (state) => writePersistentJson(pluginPermissionStateKey, state),
    removeState: () => removePersistentKey(pluginPermissionStateKey),
    getPluginScript: (pluginName) => DBState.db.plugins?.find(p => p.name === pluginName)?.script,
    hashPluginScript: (script) => hasher(new TextEncoder().encode(script)),
    dbWriteSeed: {
        read: async () => {
            try {
                return await readPersistentJson<DbWriteSeedRecord>(dbWriteSeedKey)
            } catch (error) {
                // Bytes that do not parse never will. Seeding again would grant
                // plugins installed since, so the record counts as seeding nobody:
                // those plugins are asked once instead of failing every write.
                if (error instanceof SyntaxError) {
                    console.error('[Plugins] dbWrite seed record is unreadable; treating it as empty:', error)
                    return { seededAt: 0, plugins: [] }
                }
                throw error
            }
        },
        write: (record) => writePersistentJson(dbWriteSeedKey, record),
        installedPlugins: () => (DBState.db.plugins ?? []).map(p => p.name),
    },
})

// A fullscreen plugin frame sits above the whole app (z-index 1000), which
// also covered the app's own alerts — among them the permission prompt the
// plugin itself is waiting on, so it could hang forever. While an alert is
// open the frame drops below the alert layer (z-50).
const fullscreenPluginFrames = new Set<HTMLIFrameElement>()
let appAlertOpen = false
let alertLayerWatched = false

function applyFullscreenFrameLayer(iframe: HTMLIFrameElement) {
    iframe.style.zIndex = appAlertOpen ? "40" : "1000"
}

function watchAlertLayer() {
    if (alertLayerWatched) return
    alertLayerWatched = true
    alertStateStore.subscribe((alert) => {
        appAlertOpen = alert.type !== 'none'
        for (const frame of fullscreenPluginFrames) applyFullscreenFrameLayer(frame)
    })
}

export async function resetAllPluginPermissions() {
    await pluginPermissionManager.resetAll()
}

export async function resetPluginPermission(pluginName: string) {
    await pluginPermissionManager.resetPlugin(pluginName)
}

export async function listPluginPermissionStates(
    pluginName: string,
): Promise<Record<PluginPermissionDesc, PluginPermissionPresetState>> {
    return pluginPermissionManager.listStates(pluginName)
}

export async function setPluginPermissionPreset(
    pluginName: string,
    desc: PluginPermissionDesc,
    state: PluginPermissionPresetState,
): Promise<void> {
    await pluginPermissionManager.setPreset(pluginName, desc, state)
    if (state === 'denied') {
        await alertNormalWait(language.pluginPermissionDenyGuide.replace('{}', pluginName))
    }
}

type PluginV3ProviderOptions = PluginV2ProviderOptions & {
    model?: LLMModel
}

export const customV3ProviderMetaStore:LLMModel[] = []

const askPluginPermission = async (pluginName: string, permissionDesc: PluginPermissionDesc) => {
    let alertTitle =
        permissionDesc === 'fetchLogs' ? language.fetchLogConsent.replace("{}", pluginName)
        : permissionDesc === 'db' ? language.getFullDatabaseConsent.replace("{}", pluginName)
        : permissionDesc === 'dbWrite' ? language.dbWriteConsent.replace("{}", pluginName)
        : permissionDesc === 'mainDom' ? language.mainDomAccessConsent.replace("{}", pluginName)
        : permissionDesc === 'replacer' ? language.replacerPermissionConsent.replace("{}", pluginName)
        : permissionDesc === 'provider' ? language.providerPermissionConsent.replace("{}", pluginName)
        : permissionDesc === 'sendChat' ? language.sendChatConsent.replace("{}", pluginName)
        : permissionDesc === 'inlay' ? language.inlayPermissionConsent.replace("{}", pluginName)
        : `Error`
    if(alertTitle === 'Error'){
        return false;
    }
    return alertConfirm(alertTitle, { abovePlugin: true })
}

const getPluginPermission = async (pluginName: string, permissionDesc: PluginPermissionDesc, reconfirm: boolean|'periodically' = false) => {
    return pluginPermissionManager.getPermission(pluginName, permissionDesc, reconfirm, () => askPluginPermission(pluginName, permissionDesc))
}

const urlBlacklist = [
    'risuai.xyz',
    'risuai.net',
    'sionyw.com',
]

const assertPluginUrlAllowed = (url: string) => {
    if(typeof url !== 'string'){
        throw new Error('Invalid URL');
    }
    const hostnames: string[] = [];
    for(const base of [undefined, location.href]){
        try {
            hostnames.push(new URL(url, base).hostname.toLowerCase().replace(/\.+$/, ''));
        } catch {}
    }
    if(hostnames.length === 0){
        throw new Error('Invalid URL');
    }
    for(const blocked of urlBlacklist){
        if(hostnames.some((hostname) => hostname === blocked || hostname.endsWith('.' + blocked))){
            throw new Error(`Requests to ${blocked} are blocked for security reasons.`);
        }
    }
}

const authorizationHeaders = [
    'x-api-key',
    'authorization',
    'proxy-authorization',
]

const makeRisuaiAPIV3 = (iframe:HTMLIFrameElement,plugin:RisuPlugin,illustrationBridge?:AuthorizedIllustrationV3Bridge) => {

    const oldApis = getV2PluginAPIs();

    // Server-authoritative atomic storage, scoped to THIS plugin installation.
    // Built once per plugin instance, so each plugin gets its own transport and
    // its own revision cache. The installId is read from the host's persisted
    // plugin record and is never accepted from the caller — see
    // pluginPrimitives/pluginAtomic.ts for why that makes the namespace
    // structurally inescapable.
    //
    // No permission prompt gates this API: it is the plugin's own private
    // namespace, and the pre-existing `pluginStorage` surface — which is a
    // SHARED global namespace, i.e. strictly more exposed — is likewise ungated.
    const pluginAtomicApi = createPluginAtomicSandboxApi({ installId: plugin.installId });
    const pluginInternalAtomicApi = createPluginInternalAtomicSandboxApi({ installId: plugin.installId });

    // Runs the user's configured image provider and lands the result as a
    // native inlay. Illustration-agnostic: it owns no jobs, coordinator, or
    // scheduling, and both halves already exist in the core — this is the one
    // capability a plugin has no other way to reach.
    const pluginImagesApi = createDefaultPluginImagesApi({
        installId: plugin.installId,
        atomic: pluginInternalAtomicApi,
    });
    const pluginInlayMediaApi = createDefaultPluginInlayMediaApi();
    const comfyApi = createDefaultComfySandboxApi();
    const getPermission = (permissionDesc: PluginPermissionDesc, reconfirm: boolean|'periodically' = false) =>
        getPluginPermission(plugin.name, permissionDesc, reconfirm)
    const chatGPTPlan = makeChatGPTPlanApi(plugin, () => getPermission('provider', 'periodically'),
        cleanup => addPluginUnloadCallback(plugin.name, cleanup));
    // Database writes need the dbWrite permission (upstream 43e5576df). A write
    // that had to wait for the dialog is applied after Allow unless a chat it
    // would replace changed meanwhile; then that one call rejects so the plugin
    // reads again and retries (see dbWriteGuard.ts).
    const withDbWrite = <W extends (...args: any[]) => unknown>(target: (...args: Parameters<W>) => DbWriteTarget, write: W) => {
        return (...args: Parameters<W>): Promise<void> => runGuardedDbWrite({
            answersWithoutDialog: pluginPermissionManager.answersWithoutDialog(plugin.name, 'dbWrite', 'periodically'),
            describeTarget: () => describeDbWriteTarget(DBState.db.characters, target(...args)),
            decide: () => pluginPermissionManager.getPermissionDecision(plugin.name, 'dbWrite', 'periodically', () => askPluginPermission(plugin.name, 'dbWrite')),
            write: () => write(...args),
            onTargetChanged: () => notifyInfo(language.dbWriteAllowedNextWrite.replace("{}", plugin.name)),
        })
    }
    const selectedCharacterTarget = (): DbWriteTarget => ({ kind: 'characterById', charId: get(selectedCharID) })
    // Same character as oldApis.getChar/setChar, but with lazy assets filled
    // on read and the manifest kept on an assets-unchanged write (#80).
    const getCharacterForPlugin = async () => {
        const char = DBState.db.characters?.[get(selectedCharID)]
        return await hydratePluginCharacterSnapshot(char ? $state.snapshot(char) : char)
    }
    const setCharacterForPlugin = (char: any) => {
        oldApis.setChar(restorePluginCharacterManifest(char, DBState.db.characters?.[get(selectedCharID)]))
    }
    const withPluginName = (options: any) => ({
        ...(options ?? {}),
        logPlugin: plugin.name,
    })
    return {

        //Old APIs from v2.1
        risuFetch: (url, options) => {
            console.error(`[DEPRECATION WARNING] risuFetch is deprecated and will be removed in future versions. Please use nativeFetch instead.`)
            assertPluginUrlAllowed(url);

            //scan headers
            const headers = options?.headers || {};
            for(const headerName in headers){
                if(authorizationHeaders.includes(headerName.toLowerCase())){
                    console.warn(`Request contains potentially sensitive header '${headerName}'. handling of such headers may be changed to only work with nativeFetch.`);
                }
            }
            return oldApis.risuFetch(url, withPluginName(options));
        },
        nativeFetch: (url, options) => {
            assertPluginUrlAllowed(url);

            //scan headers
            const headers = options?.headers || {};
            for(const headerName in headers){
                if(authorizationHeaders.includes(headerName.toLowerCase())){
                    console.warn(`Request contains potentially sensitive header '${headerName}'. handling of such headers may be changed to use server-side approch with write-only api access in the future for better security.`);
                }
            }
            return oldApis.nativeFetch(url, withPluginName(options));
        },
        tokenize: async (text: string, options?: { tokenizer?: string, accurate?: boolean }) => {
            if(typeof text !== 'string') throw new Error('tokenize: text must be a string');
            const tok = options?.tokenizer;
            if(tok){
                const arr = await encodeWithTokenizer(text, tok);
                return arr.length;
            }
            if(options?.accurate){
                return await tokenizerTokenizeAccurate(text);
            }
            return await tokenizerTokenize(text);
        },
        tokenizers: () => tokenizerList.map(([id, label]) => ({ id, label })),
        getChar: getCharacterForPlugin,
        setChar: withDbWrite(selectedCharacterTarget, setCharacterForPlugin),
        addProvider: (name: string, func: (arg: PluginV2ProviderArgument, abortSignal?: AbortSignal) => Promise<{ success: boolean, content: string | ReadableStream<string> }>, options?: PluginV3ProviderOptions) => {
            console.warn(`[WARN] addProvider is a powerful API that can potentially be unsafe if used incorrectly. addProvider's functionality might be limited or changed in future updates to ensure security. please use other APIs if possible.`);
            let provs = get(customProviderStore)
            provs.push(name)
            const provider = async (arg: PluginV2ProviderArgument, abortSignal?: AbortSignal) => {
               const conf = await getPermission('provider', 'periodically');
               if(!conf){
                   return { success: false, content: language.permissionDenied };
               }
               throwIfAborted(abortSignal);
               //mode is overridden to v3, due to vulnerabilities using mode.
               //Alternative to mode will be added in future
               arg.mode = 'v3'
               return await raceAbort(async () => {
                   return await func(arg, abortSignal);
               }, abortSignal);
            }
            pluginV2.providers.set(name, provider)
            pluginV2.providerOptions.set(name, options ?? {})
            customProviderStore.set(provs)

            const modelData:LLMModel = {
                id: `pluginmodel:::${name}`,
                name: options?.model?.name ?? name,
                shortName: options?.model?.shortName ?? name,
                fullName: options?.model?.fullName ?? name,
                internalID: options?.model?.internalID ?? `pluginmodel:::${name}`,
                provider: LLMProvider.AsIs,
                format: LLMFormat.Plugin,
                flags: options?.model?.flags ?? [LLMFlags.hasFullSystemPrompt],
                parameters: options?.model?.parameters ?? ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty', 'repetition_penalty', 'min_p', 'top_a', 'top_k', 'thinking_tokens'],
                tokenizer:options?.model?.tokenizer ??  LLMTokenizer.Unknown
            }
            customV3ProviderMetaStore.push(modelData);
            addPluginUnloadCallback(plugin.name, () => {
                // loadV2Plugin() clears the provider map before V3 plugins
                // unload, so the entry may already be gone; the name and model
                // entries this call added still have to come out.
                const current = pluginV2.providers.get(name);
                if(current === provider || current === undefined){
                    pluginV2.providers.delete(name);
                    pluginV2.providerOptions.delete(name);
                }

                const currentProviders = get(customProviderStore);
                const providerIndex = currentProviders.indexOf(name);
                if(providerIndex !== -1){
                    currentProviders.splice(providerIndex, 1);
                    customProviderStore.set(currentProviders);
                }

                const metaIndex = customV3ProviderMetaStore.indexOf(modelData);
                if(metaIndex !== -1){
                    customV3ProviderMetaStore.splice(metaIndex, 1);
                }
            });
        },
        addTTSPreprocessor: async (
            func: TTSHookFn<BeforeTTSContext, BeforeTTSResult>,
        ) => {
            registerTTSPreprocessor(func);
            addPluginUnloadCallback(plugin.name, () => unregisterTTSPreprocessor(func));
        },
        addTTSPostprocessor: async (
            func: TTSHookFn<AfterTTSContext, AfterTTSResult>,
        ) => {
            registerTTSPostprocessor(func);
            addPluginUnloadCallback(plugin.name, () => unregisterTTSPostprocessor(func));
        },
        addRisuScriptHandler: (name: ScriptMode, func: EditFunction) => {
            oldApis.addRisuScriptHandler(name, func);
            addPluginUnloadCallback(plugin.name, () => oldApis.removeRisuScriptHandler(name, func));
        },
        removeRisuScriptHandler: oldApis.removeRisuScriptHandler,
        addRisuReplacer: async (name:string,func:Function) => {
            //permission check for replacer
            const conf = await getPermission('replacer', 'periodically');
            if(!conf){
                // warn-level (survives the production console.log drop): a
                // refused registration silently removes the plugin from the
                // send pipeline — make it visible (2026-07-22 incident).
                console.warn(`[Plugins] ${plugin.name}: addRisuReplacer('${name}') refused by permission`)
                return;
            }
            oldApis.addRisuReplacer(name, func as any);
            addPluginUnloadCallback(plugin.name, () => oldApis.removeRisuReplacer(name, func as any));
            console.warn(`[Plugins] ${plugin.name}: addRisuReplacer('${name}') registered`)
        },
        removeRisuReplacer: oldApis.removeRisuReplacer,
        addRisuChatListener: async (mode:'output', func:Function) => {
            //permission check, lets use same as replacer
            const conf = await getPermission('replacer', 'periodically');
            if(!conf){
                return;
            }
            oldApis.addRisuChatListener(mode, func as any);
            addPluginUnloadCallback(plugin.name, () => oldApis.removeRisuChatListener(mode, func as any));
        },
        removeRisuChatListener: oldApis.removeRisuChatListener,
        setDatabaseLite: withDbWrite(databaseWriteTarget, (newDb: any) => {
            if(newDb && Object.hasOwn(newDb, 'plugins')){
                if(import.meta.env.DEV && !isEqual(newDb.plugins, $state.snapshot(DBState.db.plugins))){
                    console.warn(`Plugin "${plugin.name}" attempted to modify the plugin list using setDatabaseLite. The change was ignored.`);
                }

                const safeDb = {...newDb};
                delete safeDb.plugins;
                return oldApis.setDatabaseLite(safeDb);
            }

            return oldApis.setDatabaseLite(newDb);
        }),
        setDatabase: withDbWrite(databaseWriteTarget, oldApis.setDatabase),
        loadPlugins: oldApis.loadPlugins,
        readImage: oldApis.readImage,
        readInlay: async (id: string) => {
            const conf = await getPermission('inlay', 'periodically');
            if(!conf){
                return null;
            }
            return await getInlayAssetForPlugin(id);
        },
        saveAsset: oldApis.saveAsset,
        //Same functionality, but new implementation
        getDatabase: async (includeOnly:string[]|'all' = 'all') => {
            const conf = await getPermission('db', 'periodically');
            if(!conf){
                return null;
            }
            const db = DBState.db
            let liteDB = {}
            for(const key of [...allowedDbKeys, ...pluginReadOnlyDbKeys]){
                if(includeOnly !== 'all' && !includeOnly.includes(key)){
                    continue;
                }
                (liteDB as any)[key] = $state.snapshot((db as any)[key]);
            }
            // Lazy asset manifests are filled here for modules, persona-embedded
            // modules (#80 follow-up) and characters — a plugin reading the
            // database instead of getCharacter* must see the same shape.
            await hydratePluginDatabaseSnapshot(liteDB);
            // Plugin values live on the server, so the DB field is always {}.
            // Fill it with every stored value only when the user allowed it
            // for this plugin (see wantsFullPluginStorage); otherwise say once
            // why it is empty.
            if (PLUGIN_CUSTOM_STORAGE_KEY in liteDB) {
                const configuredPlugin = DBState.db.plugins.find(entry => plugin.installId
                    ? entry.installId === plugin.installId : entry.name === plugin.name);
                if (wantsFullPluginStorage(configuredPlugin)) {
                    (liteDB as any)[PLUGIN_CUSTOM_STORAGE_KEY] = await pluginStorageStore.snapshotAll();
                } else if (!fullStorageHintShown.has(plugin.name)) {
                    fullStorageHintShown.add(plugin.name);
                    console.warn(`[RisuAI Plugin: ${plugin.name}] getDatabase() returns an empty pluginCustomStorage on PocketRisu. Read other plugins' values with pluginStorage.getItem(key), or allow full storage access for this plugin in Settings > Plugins. See docs/en/plugin-storage.md.`);
                }
            }
            return liteDB;
        },

        installPlugin: handlePluginInstallViaPlugin,

        // --- Color Scheme APIs ---
        changeColorScheme: (name: string) => {
            changeColorScheme(name)
        },
        setColorScheme: (scheme: ColorScheme) => {
            const requiredKeys = ['bgcolor','darkbg','borderc','selected','draculared','textcolor','textcolor2','darkBorderc','darkbutton','type'] as const
            for (const key of requiredKeys) {
                if (typeof (scheme as any)[key] !== 'string') {
                    throw new Error(`Invalid color scheme: missing or invalid '${key}'`)
                }
            }
            if (scheme.type !== 'light' && scheme.type !== 'dark') {
                throw new Error('Invalid color scheme type: must be "light" or "dark"')
            }
            const db = DBState.db
            db.colorSchemeName = 'custom'
            db.colorScheme = scheme
            updateColorScheme()
        },
        getColorScheme: () => {
            const db = DBState.db
            return {
                name: db.colorSchemeName,
                scheme: $state.snapshot(db.colorScheme)
            }
        },

        // --- Text Theme APIs ---
        changeTextTheme: (name: string) => {
            if (!['standard','highcontrast'].includes(name)) {
                throw new Error(`Invalid text theme: ${name}`)
            }
            const db = DBState.db
            db.textTheme = name
            updateTextThemeAndCSS()
        },
        setCustomTextTheme: (theme: {
            FontColorStandard: string,
            FontColorBold: string,
            FontColorItalic: string,
            FontColorItalicBold: string,
            FontColorQuote1: string,
            FontColorQuote2: string
        }) => {
            const requiredKeys = ['FontColorStandard','FontColorBold','FontColorItalic','FontColorItalicBold','FontColorQuote1','FontColorQuote2'] as const
            for (const key of requiredKeys) {
                if (typeof (theme as any)[key] !== 'string') {
                    throw new Error(`Invalid text theme: missing or invalid '${key}'`)
                }
            }
            const db = DBState.db
            db.textTheme = 'custom'
            db.customTextTheme = theme
            updateTextThemeAndCSS()
        },
        getTextTheme: () => {
            const db = DBState.db
            return {
                name: db.textTheme,
                customTheme: $state.snapshot(db.customTextTheme)
            }
        },

        //Deprecated APIs from v2.1
        //Use getArgument / setArgument instead if possible
        getArg: oldApis.getArg,
        setArg: oldApis.setArg,

        //New APIs for v3
        getArgument: async (key:string) => {
            const db = getDatabase()
            for (const p of db.plugins) {
                if (p.name === plugin.name) {
                    return p.realArg[key];
                }
            }
        },
        setArgument: async (key:string, value:string) => {
            const db = getDatabase();
            for (const p of db.plugins) {
                if (p.name === plugin.name) {
                    p.realArg[key] = value;
                }
            }
        },
        getCurrentContextLite: getCurrentContextLite,
        createInlay: async (data: Uint8Array | string, options?: { name?: string }) => {
            if(typeof data !== 'string' && !(data instanceof Uint8Array)){
                throw new Error('data must be a Uint8Array or an image data URI string')
            }
            const conf = await getPermission('inlay', 'periodically');
            if(!conf){
                return null;
            }
            return await createInlayFromData(data, options?.name)
        },
        getCharacterFromIndex: async (index:number) => {
            const db = DBState.db
            const charIds = Object.keys(db.characters);
            const charId = charIds[index];
            if(charId){
                return await hydratePluginCharacterSnapshot($state.snapshot(db.characters[charId]));
            }
            return null;
        },
        setCharacterToIndex: withDbWrite((index:number): DbWriteTarget => ({ kind: 'characterAtIndex', characterIndex: index }), (index:number, char:any) => {
            const db = DBState.db
            const charIds = Object.keys(db.characters);
            const charId = charIds[index];
            if(charId){
                DBState.db.characters[charId] = restorePluginCharacterManifest(char, db.characters[charId])
            }
        }),
        getChatFromIndex: async (characterIndex:number, chatIndex:number) => {
            const db = DBState.db
            const charIds = Object.keys(db.characters);
            const charId = charIds[characterIndex];
            if(charId){
                const chats = db.characters[charId].chats;
                const slot = chats?.[chatIndex];
                if(slot){
                    // A chat not opened yet is only a placeholder here (no
                    // messages). Hand out the server's copy without loading
                    // it into the app, like exports do; a fetch error throws.
                    if(slot._placeholder){
                        if(!slot.id) return null;
                        return await fetchChatForPlugin(db.characters[charId].chaId, chatIndex, slot.id);
                    }
                    return $state.snapshot(slot);
                }
            }
            return null;
        },
        parseRisuChat: async (text:string, options?:{
            messageIndex?: number
            role?: string
            processRegex?: boolean
            runVar?: boolean
            rmVar?: boolean
            tokenizeAccurate?: boolean
            cbsConditions?: CbsConditions
        }) => {
            const db = DBState.db
            const char = db.characters[get(selectedCharID)];
            if(!char){
                throw new Error('No character selected');
            }
            const chat = char.chats?.[char.chatPage];
            if(!chat){
                throw new Error('No active chat found');
            }
            const chatID = options?.messageIndex ?? -1;
            if(!Number.isInteger(chatID) || chatID < -1 || chatID >= chat.message.length){
                throw new Error(`Invalid messageIndex: ${chatID}`);
            }
            const role = options?.role;
            const cbsConditions:CbsConditions = {
                ...(role ? { chatRole: role } : {}),
                ...(options?.cbsConditions ?? {}),
            };
            const parsed = risuChatParser(text ?? '', {
                chara: char,
                chatID,
                role,
                runVar: options?.runVar,
                rmVar: options?.rmVar,
                tokenizeAccurate: options?.tokenizeAccurate,
                cbsConditions,
            });

            if(!options?.processRegex){
                return parsed;
            }

            return (await processScriptFull(char, parsed, 'editprocess', chatID, cbsConditions)).data;
        },
        setChatToIndex: withDbWrite((characterIndex:number, chatIndex:number): DbWriteTarget => ({ kind: 'chat', characterIndex, chatIndex }), async (characterIndex:number, chatIndex:number, chat:any) => {
            // A placeholder (an unopened chat taken from getCharacter* or
            // getDatabase) has no messages: writing it back would empty the
            // chat. Its contents come from getChatFromIndex.
            if(chat?._placeholder === true){
                throw new Error('setChatToIndex: this chat is not loaded; read it with getChatFromIndex first');
            }
            const db = DBState.db
            const charIds = Object.keys(db.characters);
            const charId = charIds[characterIndex];
            if(charId){
                const chats = db.characters[charId].chats;
                if(chats && chats[chatIndex]){
                    // A chat built from scratch keeps the slot's id: the
                    // server stores chat bodies by id.
                    if(chat && typeof chat === 'object' && !chat.id && chats[chatIndex].id){
                        chat.id = chats[chatIndex].id
                    }
                    const wasLoaded = chats[chatIndex]._placeholder !== true
                    DBState.db.characters[charId].chats[chatIndex] = normalizeChat(chat)
                    // Only the open chat is saved by change tracking; save any
                    // other chat directly or the write is lost on reload.
                    const char = DBState.db.characters[charId]
                    const isOpen = Number(charId) === get(selectedCharID) && char.chatPage === chatIndex
                    if(!isOpen){
                        const saved = char.chats[chatIndex]
                        await savePluginChat(char.chaId, chatIndex, saved.id, $state.snapshot(saved) as any, wasLoaded)
                    }
                }
            }
        }),
        getCurrentCharacterIndex: () => {
            return get(selectedCharID)
        },
        getCurrentChatIndex: () => {
            const db = DBState.db
            const charId = get(selectedCharID)
            return db.characters[charId].chatPage
        },
        getCurrentLorebookEntries: () => {
            const charId = get(selectedCharID)
            const char = DBState.db.characters[charId]
            if(!char){
                return []
            }
            const page = char.chatPage
            const characterLore = char.globalLore ?? []
            const chatLore = char.chats?.[page]?.localLore ?? []
            const moduleLore = getModuleLorebooks()
            return $state.snapshot(characterLore.concat(chatLore).concat(moduleLore))
        },
        //New names for character APIs, to match API naming conventions
        getCharacter: getCharacterForPlugin,
        setCharacter: withDbWrite(selectedCharacterTarget, setCharacterForPlugin),

        showContainer: (
            //more types may be added in future
            type: 'fullscreen' = 'fullscreen'
        ) => {
            iframe.style.display = "block";
            
            switch(type) {
                case 'fullscreen': {
                    //move iframe to body if not already there
                    if(iframe.parentElement !== document.body) {
                        document.body.appendChild(iframe);
                    }

                    //Make iframe cover whole screen
                    iframe.style.position = "fixed";
                    iframe.style.top = "0";
                    iframe.style.left = "0";
                    iframe.style.width = "100%";
                    iframe.style.height = "100%";
                    iframe.style.border = "none";
                    fullscreenPluginFrames.add(iframe);
                    watchAlertLayer();
                    applyFullscreenFrameLayer(iframe);
                    break;
                }
                default: {
                    return
                }
            }
        },
        hideContainer: () => {
            iframe.style.display = "none";
            fullscreenPluginFrames.delete(iframe);
        },
        getRootDocument: async () => {
            const conf = await getPermission('mainDom');
            if(!conf){
                return null;
            }
            return new SafeDocument(document, plugin.name);
        },
        registerSetting: (
            name:string,
            callback: any,
            icon:string = '',
            iconType:'html'|'img'|'none' = 'none',
            id?:string
        ) => {
            if(iconType !== 'html' && iconType !== 'img' && iconType !== 'none'){
                throw new Error("iconType must be 'html', 'img' or 'none'");
            }
            if(typeof name !== 'string' || name.trim() === ''){
                throw new Error("name must be a non-empty string");
            }
            const menuId = id || v4()
            const menuDef:MenuDef = {
                id: menuId,
                name,
                icon,
                iconType,
                callback
            }
            const existingIndex = additionalSettingsMenu.findIndex(item => item.id === menuId)
            if(existingIndex !== -1){
                additionalSettingsMenu[existingIndex] = menuDef
                addPluginUnloadCallback(
                    plugin.name,
                    makeMenuUnloadCallback(menuId, additionalSettingsMenu)
                )
                return {id: menuId}
            }
            additionalSettingsMenu.push(menuDef)
            addPluginUnloadCallback(
                plugin.name,
                makeMenuUnloadCallback(menuId, additionalSettingsMenu)
            )
            return {id: menuId};
        },
        registerBodyIntercepter: async (callback: (body: any, type: string) => any) => {

            if(await getPermission('replacer') === false){
                return null;
            }
            
            const id = v4();
            bodyIntercepterStore.push({
                id,
                callback
            })
            addPluginUnloadCallback(plugin.name, () => {
                const index = bodyIntercepterStore.findIndex(item => item.id === id);
                if(index !== -1){
                    bodyIntercepterStore.splice(index, 1);
                }
            })
            return {id:id};
        },
        
        unregisterBodyIntercepter: (id: string) => {
            const index = bodyIntercepterStore.findIndex(item => item.id === id);
            if(index !== -1){
                bodyIntercepterStore.splice(index, 1);
            }
        },
            
        registerButton: (
            arg: {
                name: string,
                icon: string,
                iconType: 'html'|'img'|'none',
                location?: 'action'|'chat'|'hamburger',
                id?: string
            },
            callback: () => void
        ) => {
            let { name, icon, iconType, location, id: providedId } = arg;
            location = location || 'action';
            if(iconType !== 'html' && iconType !== 'img' && iconType !== 'none'){
                throw new Error("iconType must be 'html', 'img' or 'none'");
            }
            if(typeof name !== 'string' || name.trim() === ''){
                throw new Error("name must be a non-empty string");
            }
            if(typeof icon !== 'string'){
                throw new Error("icon must be a string");
            }
            const id = providedId || v4()
            const menuDef:MenuDef = {
                name,
                icon,
                iconType,
                callback,
                id
            }

            const buttonStores = [additionalFloatingActionButtons, additionalHamburgerMenu, additionalChatMenu]
            for(const store of buttonStores){
                const existingIndex = store.findIndex(item => item.id === id)
                if(existingIndex !== -1){
                    store[existingIndex] = menuDef
                    addPluginUnloadCallback(
                        plugin.name,
                        makeMenuUnloadCallback(id, store)
                    )
                    return {id}
                }
            }

            switch(location){
                case 'action':{
                    additionalFloatingActionButtons.push(menuDef)
                    addPluginUnloadCallback(
                        plugin.name,
                        makeMenuUnloadCallback(menuDef.id, additionalFloatingActionButtons)
                    )
                    break
                }
                case 'hamburger':{
                    additionalHamburgerMenu.push(menuDef)
                    addPluginUnloadCallback(
                        plugin.name,
                        makeMenuUnloadCallback(menuDef.id, additionalHamburgerMenu)
                    )
                    break
                }
                case 'chat':{
                    additionalChatMenu.push(menuDef)
                    addPluginUnloadCallback(
                        plugin.name,
                        makeMenuUnloadCallback(menuDef.id, additionalChatMenu)
                    )
                    break
                }
                default:{
                    throw new Error("Invalid location for button")
                }
            }
            return {id};
        },
        setChatPanel: (
            content: string | null,
            options: {
                id?: string,
                className?: string,
            } = {}
        ) => {
            const id = options.id || `${plugin.name}:default`;

            if(content === null || content === ''){
                removeChatPanel(id);
                return {id};
            }

            if(typeof content !== 'string'){
                throw new Error("content must be a string or null");
            }

            const panel = {
                id,
                pluginName: plugin.name,
                html: DOMPurify.sanitize(content),
                className: typeof options.className === 'string'
                    ? DOMPurify.sanitize(options.className, {ALLOWED_TAGS: [], ALLOWED_ATTR: []})
                    : undefined,
            }

            const existingIndex = chatPanelStore.findIndex(item => item.id === id);
            if(existingIndex !== -1){
                chatPanelStore[existingIndex] = panel;
            }
            else{
                chatPanelStore.push(panel);
            }
            addPluginUnloadCallback(plugin.name, () => removePluginChatPanels(plugin.name));
            return {id};
        },
        registerMCP: registerMCPModule,
        unregisterMCP: unregisterMCPModule,
        unregisterUIPart: (id: string) => {
            const removeFromMenuStore = (menuStore: MenuDef[]) => {
                const index = menuStore.findIndex(item => item.id === id);
                if(index !== -1){
                    menuStore.splice(index, 1);
                }
            }

            removeFromMenuStore(additionalSettingsMenu);
            removeFromMenuStore(additionalFloatingActionButtons);
            removeFromMenuStore(additionalHamburgerMenu);
            removeFromMenuStore(additionalChatMenu);
            removeChatPanel(id);
        },
        log: (message:string) => {
            console.log(`[RisuAI Plugin: ${plugin.name}] ${message}`);
        },
        createMutationObserver(callback: SafeMutationCallback): SafeMutationObserver {
            const observer = new SafeMutationObserver(callback, plugin.name)
            addPluginUnloadCallback(plugin.name, () => {
                observer.disconnect()
            })
            return observer
        },
        onUnload: (callback: () => void) => {
            addPluginUnloadCallback(plugin.name, callback);
        },
        getFetchLogs: async () => {
            const conf = await getPermission('fetchLogs');
            if(!conf){
                return null;
            }
            // Reads the server request log; the shape returned to plugins is
            // unchanged from when this came from the in-memory fetch log.
            const unsafeFetchLog = await getFetchLogs()
            return unsafeFetchLog.map(log => {
                return {
                    url: fetchLogUrlForPlugin(log.url),
                    body: log.requestBody ?? '',
                    status: log.status,
                    response: log.responseBody,
                    timestamp: log.timestamp,
                }
            })
        },

        alert: (msg:string) => {
            return alertNormal(msg)
        },
        alertConfirm: (msg:string) => {
            return alertConfirm(msg)
        },
        alertError: (msg:string) => {
            return alertError(msg)
        },
        getRuntimeInfo: () => {
            return {
                apiVersion: "3.0",
                platform: 'node',
                saveMethod:
                    forageStorage.isAccount ? 'account' :
                    'local',
            }
        },
        getLocalPluginStorage: () => {
            return new SafeLocalPluginStorage(plugin.name)
        },
        checkCharOrder: checkCharOrder,
        requestPluginPermission: (permission:string) => {
            return pluginPermissionManager.requestByName(plugin.name, permission, (permissionDesc) => askPluginPermission(plugin.name, permissionDesc));
        },
        //Internal use APIs
        _getOldKeys: () => {
            return Object.keys(oldApis)
        },
        _getPropertiesForInitialization: () => {
            const v = {
                apiVersion: "3.0",
                apiVersionCompatibleWith: ["3.0"],
            } as any;

            v.list = Object.keys(v);
            
            return v;
        },
        // `??`, not `||`: a stored 0, false or '' is a value (upstream
        // returns it as is), only a missing key reads as null.
        _getPluginStorage: async (key: string) => (await pluginStorageStore.getItem(key)) ?? null,
        _getManyPluginStorage: (keys: string[]) => Promise.all(keys.map(async (key) => (await pluginStorageStore.getItem(key)) ?? null)),
        _setPluginStorage: async (key: string, value: any) => {
            await pluginStorageStore.setItem(key, value)
            recordOwner('save', key, plugin.name)
        },
        _removePluginStorage: async (key: string) => {
            await pluginStorageStore.removeItem(key)
            removeOwner('save', key)
        },
        _clearPluginStorage: async () => {
            await pluginStorageStore.clear()
            clearOwners('save')
        },
        _keyPluginStorage: pluginStorageStore.key,
        _keysPluginStorage: pluginStorageStore.keys,
        _lengthPluginStorage: pluginStorageStore.length,
        _getPluginBlobStorage: oldApis.pluginBlobStorage.getItem,
        _setPluginBlobStorage: oldApis.pluginBlobStorage.setItem,
        _removePluginBlobStorage: oldApis.pluginBlobStorage.removeItem,
        _keysPluginBlobStorage: oldApis.pluginBlobStorage.keys,
        _getSafeLocalStorage: oldApis.safeLocalStorage.getItem,
        _setSafeLocalStorage: (key: string, value: string) => {
            oldApis.safeLocalStorage.setItem(key, value)
            recordOwner('local', key, plugin.name)
        },
        _removeSafeLocalStorage: (key: string) => {
            oldApis.safeLocalStorage.removeItem(key)
            removeOwner('local', key)
        },
        _clearSafeLocalStorage: () => {
            oldApis.safeLocalStorage.clear()
            clearOwners('local')
        },
        //bound call: SafeLocalStorage.key uses `this`
        _keySafeLocalStorage: (index: number) => oldApis.safeLocalStorage.key(index),
        _keysSafeLocalStorage: oldApis.safeLocalStorage.keys,
        _lengthSafeLocalStorage: () => oldApis.safeLocalStorage.length,
        // pluginAtomic.* — every method takes a plugin-RELATIVE key; the host
        // prepends `p:<installId>:`. There is deliberately no parameter through
        // which a namespace could be supplied.
        _readPluginAtomic: (key: string) => pluginAtomicApi.read(key),
        _readManyPluginAtomic: (keys: string[]) => pluginAtomicApi.readMany(keys),
        _listPluginAtomic: (input: any) => pluginAtomicApi.list(input),
        _casPluginAtomic: (input: any) => pluginAtomicApi.cas(input),
        _removePluginAtomic: (input: any) => pluginAtomicApi.remove(input),
        _receiptPluginAtomic: (operationKey: string) => pluginAtomicApi.getReceipt(operationKey),
        _changesPluginAtomic: (input: any) => pluginAtomicApi.changes(input),
        // pluginImages/pluginInlays.* — paid work answers with a status
        // envelope instead of throwing. The sandbox boundary carries only
        // `err.message`, and a caller must be able to distinguish "definitely
        // did not run" from "cannot tell" without parsing prose, because the
        // second must never be auto-retried.
        _measurePluginImagePrompt: (input: any) => pluginImagesApi.measurePrompt(input),
        _generatePluginImageToInlay: (input: any) => pluginImagesApi.generateToInlay(input),
        _putPluginInlayImage: (input: any) => pluginImagesApi.putImage(input),
        _putPluginInlayMedia: (input: any) => pluginImagesApi.putMedia(input),
        _removePluginInlay: (input: any) => pluginImagesApi.remove(input),
        _readPluginInlay: (input: any) => pluginImagesApi.read(input),
        _readPluginInlayMedia: (input: any) => pluginInlayMediaApi.readMedia(input),
        _submitComfy: (input: any) => comfyApi.submit(input),
        _pollComfy: (input: any) => comfyApi.poll(input),
        _findComfyByOperationKey: (input: any) => comfyApi.findByOperationKey(input),
        _cancelComfy: (input: any) => comfyApi.cancel(input),
        _analyzeComfyTemplate: (graphJson: any) => comfyApi.analyzeTemplate(graphJson),
        _registerComfyTemplate: (input: any) => comfyApi.registerTemplate(input),
        _updateComfyTemplateMetadata: (input: any) => comfyApi.updateTemplateMetadata(input),
        _removeComfyTemplate: (id: string) => comfyApi.removeTemplate(id),
        _listComfyTemplates: (kind?: 'video' | 'image') => comfyApi.listTemplates(kind),
        _getComfyConfig: () => comfyApi.getConfig(),
        _updateComfyEndpoint: (input: any) => comfyApi.updateEndpoint(input),
        _getComfyHealth: () => comfyApi.getHealth(),
        getCapabilities: async () => {
            // Generic, illustration-agnostic capability handshake (request §3).
            // Additive only — the illustration bridge keeps its own separate
            // `_ijGetCapabilities` contract, which is pinned by a test and must
            // not gain fields here.
            return {
                pluginAtomicV1: 1,
                pluginImagesV1: 1,
                pluginInlaysV1: 1,
                pluginInlaysMediaV1: 1,
                pluginInlaysPutImageV1: 1,
                pluginInlaysPutMediaV1: 1,
                comfyOrchestratorV1: 1,
                // Aggregate readiness marker: every primitive advertised in
                // this handshake is wired and usable.
                pluginPrimitiveSuiteV1: { epoch: 1, ready: true },
            }
        },
        searchTranslationCache: async (partialKey: string) => {
            return searchLLMCache(partialKey)
        },
        getTranslationCache: async (key: string) => {
            return getLLMCache(key)
        },
        _getAliases: () => {
            return {
                'pluginStorage':{
                    'getItem': '_getPluginStorage',
                    'getMany': '_getManyPluginStorage',
                    'setItem': '_setPluginStorage',
                    'removeItem': '_removePluginStorage',
                    'clear': '_clearPluginStorage',
                    'key': '_keyPluginStorage',
                    'keys': '_keysPluginStorage',
                    'length': '_lengthPluginStorage',
                },
                'pluginBlobStorage':{
                    'getItem': '_getPluginBlobStorage',
                    'setItem': '_setPluginBlobStorage',
                    'removeItem': '_removePluginBlobStorage',
                    'keys': '_keysPluginBlobStorage',
                },
                'safeLocalStorage':{
                    'getItem': '_getSafeLocalStorage',
                    'setItem': '_setSafeLocalStorage',
                    'removeItem': '_removeSafeLocalStorage',
                    'clear': '_clearSafeLocalStorage',
                    'key': '_keySafeLocalStorage',
                    'keys': '_keysSafeLocalStorage',
                    'length': '_lengthSafeLocalStorage',
                },
                'pluginAtomic':{
                    'read': '_readPluginAtomic',
                    'readMany': '_readManyPluginAtomic',
                    'list': '_listPluginAtomic',
                    'cas': '_casPluginAtomic',
                    'remove': '_removePluginAtomic',
                    'getReceipt': '_receiptPluginAtomic',
                    'changes': '_changesPluginAtomic',
                },
                'pluginImages':{
                    'measurePrompt': '_measurePluginImagePrompt',
                    'generateToInlay': '_generatePluginImageToInlay',
                },
                'pluginInlays':{
                    'putImage': '_putPluginInlayImage',
                    'putMedia': '_putPluginInlayMedia',
                    'remove': '_removePluginInlay',
                    'read': '_readPluginInlay',
                    'readMedia': '_readPluginInlayMedia',
                },
                'comfy':{
                    'submit': '_submitComfy',
                    'poll': '_pollComfy',
                    'findByOperationKey': '_findComfyByOperationKey',
                    'cancel': '_cancelComfy',
                    'analyzeTemplate': '_analyzeComfyTemplate',
                    'registerTemplate': '_registerComfyTemplate',
                    'removeTemplate': '_removeComfyTemplate',
                    'updateTemplateMetadata': '_updateComfyTemplateMetadata',
                    'listTemplates': '_listComfyTemplates',
                    'getConfig': '_getComfyConfig',
                    'updateEndpoint': '_updateComfyEndpoint',
                    'getHealth': '_getComfyHealth',
                },
                ...(illustrationBridge?.aliases ?? {})
            }
        },
        chatGPTPlan,
        runLLMModel: illustrationBridge?.runLLMModel ?? (async (options: {
            mode: ModelModeExtended
            messages: OpenAIChat[]
            staticModel?: string
            allowPlugins?: boolean
        }) => {
            return requestChatDataMain({
                formated: options.messages,
                bias: {},
                staticModel: options.staticModel,

                // Calls into plugin-provided models are blocked by default to
                // guard against accidental IPC loops between provider plugins.
                // Plugin authors who need to reach the user's plugin-supplied
                // main or auxiliary model (e.g. a TTS preprocessor that
                // rewrites text with the configured otherAx model) can opt in
                // explicitly with `allowPlugins: true`, accepting responsibility
                // for avoiding provider-to-provider call loops.
                blockPlugins: !options.allowPlugins,
            }, options.mode)
        }),
        sendChat: async (message: string) => {
            const conf = await getPermission('sendChat');
            if(!conf){
                return false;
            }

            if(typeof message !== 'string'){
                throw new Error("Message must be a string");
            }

            if(get(doingChat)){
                throw new Error("A chat is already in progress");
            }

            // The model the main request would go to: a plugin provider there
            // (global or slot-pinned) is blocked; a ModelPreset main is not.
            const mainModelId = resolveClassicModelId(getCurrentChat(), 'model')
            if(mainModelId && getModelInfo(mainModelId).id.startsWith('pluginmodel:::')){
                // Executing plugin provider is block because it can be used for loopholes for ipc right now.
                throw new Error("Sending chat with plugin-based model is currently blocked");
            }

            const charId = get(selectedCharID);
            const char = DBState.db.characters[charId];
            if(!char){
                throw new Error("No character selected");
            }

            const chat = char.chats[char.chatPage];
            if(!chat){
                throw new Error("No active chat found");
            }

            if(message){
                chat.message.push({
                    role: 'user',
                    data: message,
                    time: Date.now(),
                });
            }

            try {
                await processSendChat(-1, {});
            } finally {
                // Plugin API path does not pass through the UI unlock logic,
                // so release doingChat here on both success and failure.
                endAllGenerations();
            }

            return true;
        },
        addPluginChannelListener: (channelName: string, callback: Function) => {
            pluginChannel.set(plugin.name + channelName, callback);
            addPluginUnloadCallback(plugin.name, () => {
                pluginChannel.delete(plugin.name + channelName);
            })
        },
        postPluginChannelMessage: (pluginName: string, channelName: string, message: any) => {

            const currentPluginName = plugin.name;
            const receiverPlugin = DBState.db.plugins.find(p => p.name === pluginName);

            if(!receiverPlugin){
                console.warn(`[RisuAI Plugin: ${currentPluginName}] Attempted to send message to non-existent plugin '${pluginName}' on channel '${channelName}'.`);
                return;
            }

            if(!receiverPlugin.allowedIPC?.includes(currentPluginName)){
                console.warn(`[RisuAI Plugin: ${currentPluginName}] Attempted to send message to plugin '${pluginName}' but receiver plugin does not allow IPC communication from this plugin. declare //@allowed-ipc ${currentPluginName} in the reciver plugin script to allow IPC communication.`);
                return;
            }

            if(!plugin.allowedIPC?.includes(receiverPlugin.name)){
                console.warn(`[RisuAI Plugin: ${currentPluginName}] Attempted to send message to plugin '${pluginName}' but the sender plugin does not allow IPC communication to this plugin. declare //@allowed-ipc ${receiverPlugin.name} in the sender plugin script to allow IPC communication.`);
                return;
            }


            const callback = pluginChannel.get(pluginName + channelName);
            if(callback){
                callback(message, {
                    sender: currentPluginName,
                    channel: channelName
                });
            }
        },
        saveSecretHeader: async (key: string, value: string|string[]) => {
            //TODO: Implement server-side secret storage with write-only access for plugins, to enhance security when handling sensitive information like API keys.
            //This will have rate-limit, to prevent saving it publicly and writing as secret every time before using it.
            console.warn(`[RisuAI Plugin: ${plugin.name}] saveServerSecret is not implemented yet. This API is intended for securely storing sensitive information like API keys with write-only access for plugins. Please avoid using this API until it is implemented.`);
        },
        ...(illustrationBridge?.rootMethods ?? {})
    }
}

type V3PluginInstance = {
    name: string;
    host: SandboxHost;
    illustrationBridge?: AuthorizedIllustrationV3Bridge;
}

const v3PluginInstances: V3PluginInstance[] = [];
const pendingV3PluginGenerations = new Map<string, number>();
const pendingV3PluginTokens = new Map<string, symbol>();
const requestedV3Reloads = new Map<string, symbol>();
let v3LoadGeneration = 0;

// Plugins already told (once per session) why pluginCustomStorage is empty.
const fullStorageHintShown = new Set<string>()

export async function loadV3Plugins(plugins:RisuPlugin[]){
    // The one-time dbWrite seed takes the plugins installed when the state
    // first loads after the update. Loading it at boot, not at the first
    // permission call, keeps a plugin installed later in that session out.
    void pluginPermissionManager.prepare().catch((error) => {
        console.error('[Plugins] could not load plugin permission state:', error);
    });
    const loadGeneration = ++v3LoadGeneration;
    // Snapshot before iterating: unloadV3Plugin splices v3PluginInstances
    // SYNCHRONOUSLY (before its first await), so mapping over the live array
    // skips every other instance. The skipped survivor then hits
    // executePluginV3's "already running" guard, its script never re-runs,
    // and — since reload now clears the pluginV2 replacer Sets — it silently
    // loses its replacer registration until a full page reload.
    const instances = [...v3PluginInstances];
    await Promise.all(instances.map(async (instance) => {
        await unloadV3Plugin(instance.name);
    }));
    if(loadGeneration !== v3LoadGeneration) return;

    for(const entry of pluginEventListeners){
        entry.eventTarget.removeEventListener(entry.type, entry.listener, entry.options);
    }
    pluginEventListeners.length = 0;

    const loadPromises = plugins.map(plugin => executePluginV3(plugin, loadGeneration));
    await Promise.all(loadPromises);
}

export async function reloadV3Plugin(plugin:RisuPlugin){
    const reloadToken = Symbol(plugin.name);
    const loadGeneration = v3LoadGeneration;
    requestedV3Reloads.set(plugin.name, reloadToken);
    pendingV3PluginGenerations.delete(plugin.name);
    pendingV3PluginTokens.delete(plugin.name);
    try {
        await unloadV3Plugin(plugin.name);
        if (requestedV3Reloads.get(plugin.name) !== reloadToken || loadGeneration !== v3LoadGeneration) return;
        if (plugin.enabled !== false) await executePluginV3(plugin, loadGeneration);
    } finally {
        if (requestedV3Reloads.get(plugin.name) === reloadToken) requestedV3Reloads.delete(plugin.name);
    }
}

export async function executePluginV3(plugin:RisuPlugin, loadGeneration = v3LoadGeneration){

    const alreadyRunning = v3PluginInstances.find(p => p.name === plugin.name);
    if(alreadyRunning || pendingV3PluginGenerations.get(plugin.name) === loadGeneration){
        console.log(`[RisuAI Plugin: ${plugin.name}] Plugin is already running. Skipping load.`);
        return;
    }

    pendingV3PluginGenerations.set(plugin.name, loadGeneration);
    const loadToken = Symbol(plugin.name);
    pendingV3PluginTokens.set(plugin.name, loadToken);
    const pluginSnapshot = {
        ...plugin,
        name: plugin.name,
        script: plugin.script,
        version: plugin.version,
    };
    try {
        // SandboxHost snapshots aliases during startup, so authorization must
        // settle against this captured plugin before the API object is built.
        const authorization = await authorizeIllustrationV3Plugin({
            pluginName: pluginSnapshot.name,
            pluginScript: pluginSnapshot.script,
            apiVersion: pluginSnapshot.version,
            persistedPluginNames: DBState.db.plugins.map(p => p.name),
        });
        if(
            loadGeneration !== v3LoadGeneration
            || pendingV3PluginGenerations.get(pluginSnapshot.name) !== loadGeneration
            || pendingV3PluginTokens.get(pluginSnapshot.name) !== loadToken
            || v3PluginInstances.some(p => p.name === pluginSnapshot.name)
        ){
            return;
        }

        const illustrationBridge = createIllustrationV3CapabilityIfAuthorized(
            authorization,
            (context) => createAuthorizedIllustrationV3HostBridge(context, crypto.randomUUID()),
        );
        const iframe = document.createElement('iframe');
        iframe.style.display = "none";
        document.body.appendChild(iframe);
        const host = new SandboxHost(makeRisuaiAPIV3(iframe, pluginSnapshot, illustrationBridge), (error) => {
            const name = pluginSnapshot.displayName || pluginSnapshot.name;
            console.error(`[RisuAI Plugin: ${name}] sandbox died`, error);
            notifyWarning(language.pluginSandboxDied.replace('{}', () => name));
        });
        v3PluginInstances.push({
            name: pluginSnapshot.name,
            host,
            illustrationBridge,
        });
        host.run(iframe, pluginSnapshot.script);
        console.log(`[RisuAI Plugin: ${pluginSnapshot.name}] Loaded API V3 plugin.`);
    } finally {
        if(pendingV3PluginTokens.get(pluginSnapshot.name) === loadToken){
            pendingV3PluginGenerations.delete(pluginSnapshot.name);
            pendingV3PluginTokens.delete(pluginSnapshot.name);
        }
    }
}

export function getV3PluginInstance(name: string) {
    return v3PluginInstances.find(p => p.name === name);
}

globalThis.__debugV3Plugin = (code: string|Function, pluginName: string = '') => {
    if(code instanceof Function){
        code = `(${code.toString()})()`;
    }
    if(pluginName === ''){
        return v3PluginInstances[0].host.executeInIframe(code);
    }
    const instance = v3PluginInstances.find(p => p.name === pluginName);
    if(!instance){
        throw new Error(`Plugin ${pluginName} not found.`);
    }
    return instance.host.executeInIframe(code);
};
