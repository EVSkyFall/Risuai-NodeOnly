// @vitest-environment node
import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LLMTokenizer } from "./model/types";

const { database, modelTokenizers, providerOptions, persisted } = vi.hoisted(() => ({
    database: {
        aiModel: "",
        customTokenizer: "",
        currentPluginProvider: "",
        googleClaudeTokenizing: false,
        useTokenizerCaching: false,
    },
    modelTokenizers: new Map<string, number>(),
    providerOptions: new Map<string, { tokenizer: string }>(),
    persisted: new Map<string, unknown>(),
}));

vi.mock("./storage/database.svelte", () => ({
    getDatabase: () => database,
    getCurrentCharacter: () => null,
}));
vi.mock("./model/modellist", () => ({
    LLMTokenizer,
    getModelInfo: (id: string) => ({ id, internalID: id, tokenizer: modelTokenizers.get(id) ?? LLMTokenizer.Unknown }),
}));
vi.mock("./plugins/plugins.svelte", () => ({
    pluginV2: { providerOptions },
}));
vi.mock("./process/files/inlays", () => ({ supportsInlayImage: () => false }));
vi.mock("./parser/parser.svelte", () => ({ risuChatParser: (data: string) => data }));
vi.mock("./globalApi.svelte", () => ({ globalFetch: async () => ({ ok: false }) }));
vi.mock("./storage/persistentKv", () => ({
    makeHashedStorageKey: async (prefix: string, key: string) => prefix + key,
    readPersistentJson: async (key: string) => persisted.get(key) ?? null,
    writePersistentJson: async (key: string, value: unknown) => { persisted.set(key, value); },
}));

// The UMD bundle exports nothing when Node loads it as an ES module; it
// attaches itself to globalThis.tokenizers instead, and needs a file URL
// location to find its wasm binding.
vi.mock("@mlc-ai/web-tokenizers", async (importOriginal) => {
    // A file URL with a drive letter on Windows: "file:///" alone is not an
    // absolute path there.
    const { pathToFileURL } = await import("node:url");
    vi.stubGlobal("location", { href: pathToFileURL(process.cwd() + "/").href });
    const original = await importOriginal();
    // Depending on how the runner loads it, the bundle takes its CommonJS
    // branch and fills the module's exports instead.
    return (globalThis as unknown as { tokenizers?: unknown }).tokenizers ?? original;
});

// Vocab files are served from public/ in the app.
vi.stubGlobal("fetch", async (url: string) => {
    const file = await readFile(path.join(process.cwd(), "public", url));
    return {
        arrayBuffer: async () => file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength),
    };
});

import { ChatTokenizer, encode, encodeWithTokenizer, strongBan } from "./tokenizer";

const sample = "안녕하세요, 오늘은 날씨가 정말 좋네요. 你好，世界。こんにちは。Hello, world!";
const ids = async (tokens: Promise<ArrayLike<number>>) => Array.from(await tokens);

beforeEach(() => {
    database.aiModel = "";
    database.customTokenizer = "";
    database.currentPluginProvider = "";
    database.googleClaudeTokenizing = false;
    modelTokenizers.clear();
    providerOptions.clear();
    persisted.clear();
});

describe("encode tokenizer selection", () => {
    it("counts the llama3 custom tokenizer with the Llama 3 vocab", async () => {
        database.aiModel = "openrouter";
        database.customTokenizer = "llama3";

        const result = await ids(encode(sample));
        expect(result).toEqual(await ids(encodeWithTokenizer(sample, "llama3")));
        expect(result).not.toEqual(await ids(encodeWithTokenizer(sample, "llama")));
    });

    it("counts a plugin provider's llama3 tokenizer with the Llama 3 vocab", async () => {
        database.aiModel = "custom";
        database.currentPluginProvider = "provider";
        providerOptions.set("provider", { tokenizer: "llama3" });

        const result = await ids(encode(sample));
        expect(result).toEqual(await ids(encodeWithTokenizer(sample, "llama3")));
        expect(result).not.toEqual(await ids(encodeWithTokenizer(sample, "llama")));
    });

    it("counts Gemini models with the Gemma 3 vocab", async () => {
        database.aiModel = "gemini-test";
        modelTokenizers.set("gemini-test", LLMTokenizer.GoogleCloud);

        const result = await ids(encode(sample));
        expect(result).toEqual(await ids(encodeWithTokenizer(sample, "gemma")));
        expect(result).not.toEqual(await ids(encodeWithTokenizer(sample, "llama3")));
    });
});

describe("strongBan cache", () => {
    it("recomputes the banned ids when the tokenizer changes", async () => {
        database.aiModel = "openrouter";
        database.customTokenizer = "llama";
        const llamaBias = await strongBan("Hello", {});

        database.customTokenizer = "llama3";
        const llama3Bias = await strongBan("Hello", {});

        const [llama3Hello] = await ids(encodeWithTokenizer("Hello", "llama3"));
        expect(llama3Bias).not.toEqual(llamaBias);
        expect(llama3Bias[llama3Hello]).toBe(-100);
    });

    it("ignores ids persisted under the old text-only key", async () => {
        database.aiModel = "openrouter";
        database.customTokenizer = "llama3";
        persisted.set("cache/strong-ban/strongBan_Hi", { key: "strongBan_Hi", value: { 1: -100 } });

        const bias = await strongBan("Hi", {});

        const [llama3Hi] = await ids(encodeWithTokenizer("Hi", "llama3"));
        expect(bias).not.toEqual({ 1: -100 });
        expect(bias[llama3Hi]).toBe(-100);
    });
});

describe("tiktoken special token text (#110)", () => {
    // Chat text can contain these strings literally (pasted prompts, model output).
    const text = "before <|endoftext|> middle <|im_start|> after";

    it("counts cl100k special token strings as ordinary text instead of throwing", async () => {
        const tokens = await ids(encodeWithTokenizer(text, "tik"));
        expect(tokens.length).toBeGreaterThan(6);
        // 100257 is <|endoftext|> as a single special token in cl100k
        expect(tokens).not.toContain(100257);
    });

    it("counts o200k special token strings as ordinary text instead of throwing", async () => {
        database.aiModel = "o200k-test";
        modelTokenizers.set("o200k-test", LLMTokenizer.tiktokenO200Base);

        const tokens = await ids(encode(text));
        expect(tokens.length).toBeGreaterThan(6);
        // 199999 is <|endoftext|> as a single special token in o200k
        expect(tokens).not.toContain(199999);
    });
});

describe("gemma tokenizer", () => {
    it("uses the Gemma 3 vocab", async () => {
        // 9259 "Hello", 1902 "▁world" in the 262k Gemma 3 vocab
        expect(await ids(encodeWithTokenizer("Hello world", "gemma"))).toEqual([9259, 1902]);
    });
});

describe("claude tokenizer", () => {
    it("counts with the bundled claude.json and ignores per-language factors left in old saves", async () => {
        const legacy = database as typeof database & Record<string, number>;
        legacy.claudeTokenizerFactorKO = 1.5;
        legacy.claudeTokenizerFactorEN = 1.5;
        legacy.claudeTokenizerFactorJP = 1.5;
        try {
            const tokens = await ids(encodeWithTokenizer(sample, "claude"));
            expect(tokens.length).toBeGreaterThan(0);
            // A scaled count used to come back as a zero-filled array.
            expect(tokens.some((id) => id !== 0)).toBe(true);

            database.aiModel = "claude-test";
            modelTokenizers.set("claude-test", LLMTokenizer.Claude);
            expect(await ids(encode(sample))).toEqual(tokens);

            const anthropic = {
                tokenizerOverride: "", userValues: {},
                profileSnapshot: { adapterKind: "anthropic-messages", modelId: "claude", recommendedTokenizer: "", schema: [] },
            } as unknown as import("./preset/types").ModelPreset;
            expect(await ChatTokenizer.forPreset(anthropic, 0).tokenizeChat({ role: "user", content: sample })).toBe(tokens.length);
        } finally {
            delete legacy.claudeTokenizerFactorKO;
            delete legacy.claudeTokenizerFactorEN;
            delete legacy.claudeTokenizerFactorJP;
        }
    });
});

describe("model preset chat counts", () => {
    const preset = (override = "", recommended = "gemma", adapterKind = "google-gemini") => ({
        tokenizerOverride: override, userValues: {},
        profileSnapshot: { adapterKind, modelId: "gemini", recommendedTokenizer: recommended, schema: [] },
    } as unknown as import("./preset/types").ModelPreset)
    const message = { role: "user" as const, content: sample }

    it("uses Auto, then an explicit override, without reusing the wrong cached count", async () => {
        database.useTokenizerCaching = true
        try {
            database.customTokenizer = "llama3"
            database.aiModel = "gpt-4o"
            const gemma = (await encodeWithTokenizer(sample, "gemma")).length
            const llama = (await encodeWithTokenizer(sample, "llama3")).length
            expect(gemma).not.toBe(llama)
            expect(await ChatTokenizer.forPreset(preset()).tokenizeChat(message)).toBe(gemma + 3)
            database.aiModel = "reverse_proxy"
            expect(await ChatTokenizer.forPreset(preset()).tokenizeChat(message)).toBe(gemma + 3)
            expect(await ChatTokenizer.forPreset(preset("llama3")).tokenizeChat(message)).toBe(llama + 3)
            expect(await ChatTokenizer.forPreset(preset("", ""), 0).tokenizeChat(message)).toBe(llama)
        } finally { database.useTokenizerCaching = false }
    })

    it("matches the classic custom tik vocabulary without changing the cl100k API", async () => {
        database.customTokenizer = "tik"
        const expected = (await encode(sample, "openrouter")).length
        expect(expected).not.toBe((await encodeWithTokenizer(sample, "tik")).length)
        expect(await ChatTokenizer.forPreset(preset("tik"), 0).tokenizeChat(message)).toBe(expected)
    })

    it("uses the adapter default for content, names and thoughts when no setting exists", async () => {
        const count = (await encodeWithTokenizer(sample, "gemma")).length
        expect(await ChatTokenizer.forPreset(preset("", ""), 0).tokenizeChat({
            ...message, name: sample, thoughts: [sample],
        }, { countThoughts: true })).toBe(count * 3 + 2)
        expect(await ChatTokenizer.forPreset(preset("", "", "google-interactions"), 0).tokenizeChat(message)).toBe(count)
    })
})
