// @vitest-environment node

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { beforeAll, expect, test, vi } from 'vitest'

vi.mock('../parser/parser.svelte', () => ({
  hasher: vi.fn(),
  risuChatParser: vi.fn(),
}))

vi.mock('../alert', () => ({
  alertConfirm: vi.fn(),
  alertError: vi.fn(),
  alertInput: vi.fn(),
  alertNormal: vi.fn(),
  alertSelect: vi.fn(),
}))

vi.mock('../globalApi.svelte', () => ({ fetchNative: vi.fn(), readImage: vi.fn() }))
vi.mock('../tokenizer', () => ({ tokenize: vi.fn() }))
vi.mock('../util', () => ({
  asBuffer: vi.fn(),
  getPersonaPrompt: vi.fn(),
  getUserIcon: vi.fn(),
  getUserName: vi.fn(),
  parseKeyValue: (template?: string) =>
    template ? template.split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]) : [],
}))

vi.mock('../storage/database.svelte', () => ({
  getCurrentCharacter: vi.fn(() => ({})),
  getCurrentChat: vi.fn(() => ({ message: [] })),
  getDatabase: vi.fn(() => ({ characters: [] })),
  setDatabase: vi.fn(),
}))

vi.mock('../stores.svelte', () => ({
  DBState: { db: {} },
  ReloadChatPointer: { update: vi.fn() },
  ReloadGUIPointer: { update: vi.fn() },
  selectedCharID: { subscribe: (run: (value: number) => void) => (run(0), () => undefined) },
}))

vi.mock('./modules', () => ({
  getModuleLorebooks: vi.fn(() => []),
  getModuleTriggers: vi.fn(() => []),
}))

vi.mock('./files/inlays', () => ({ getInlayAsset: vi.fn(), writeInlayImage: vi.fn(), InlayImageWriteError: class extends Error {} }))
vi.mock('./lorebook.svelte', () => ({ loadLoreBookV3Prompt: vi.fn() }))
vi.mock('./memory/hypamemory', () => ({ HypaProcesser: vi.fn() }))
vi.mock('./request/request', () => ({ requestChatData: vi.fn(async () => ({ type: 'success', result: 'ok' })) }))
vi.mock('./stableDiff', () => ({ generateAIImage: vi.fn() }))

let runScripted: typeof import('./scriptings').runScripted
let runLuaInteractionTrigger: typeof import('./scriptings').runLuaInteractionTrigger

beforeAll(async () => {
  const jsonLua = await readFile(resolve(process.cwd(), 'public/lua/json.lua'), 'utf8')
  vi.stubGlobal('fetch', vi.fn(async () => new Response(jsonLua, { status: 200 })))
  const scriptings = await import('./scriptings')
  runScripted = scriptings.runScripted
  runLuaInteractionTrigger = scriptings.runLuaInteractionTrigger
})

test('does not stop generation when setStateChanged is a no-op', async () => {
  const result = await runScripted(
    `
      function onStart(id)
        return setStateChanged(id, "unchanged", "value")
      end
    `,
    {
      char: {} as never,
      chat: { message: [] } as never,
      setVar: () => false,
      getVar: () => 'null',
      mode: 'start',
    }
  )

  expect(result.stopSending).toBe(false)
  expect(result.res).toBeNull()
})

test('keeps explicit false as the generation stop signal', async () => {
  const result = await runScripted('function onStart() return false end', {
    char: {} as never,
    chat: { message: [] } as never,
    mode: 'start',
  })

  expect(result.res).toBe(false)
  expect(result.stopSending).toBe(true)
})


test('Stop releases a Lua await, revokes its late writes, and leaves the engine usable', async () => {
  const { requestChatData } = await import('./request/request')
  let release!: (value: any) => void
  let started!: () => void
  const entered = new Promise<void>(resolve => { started = resolve })
  vi.mocked(requestChatData).mockImplementationOnce(() => {
    started()
    return new Promise(resolve => { release = resolve })
  })
  const controller = new AbortController()
  const setVar = vi.fn()
  const code = `
    onStart = async(function(id)
      pcall(function() return simpleLLM(id, "wait"):await() end)
      setState(id, "late", "value")
    end)
  `
  const pending = runScripted(code, {
    char: {} as never, chat: { message: [] } as never,
    mode: 'start', lowLevelAccess: true, setVar, signal: controller.signal,
  })
  await entered
  expect(setVar).not.toHaveBeenCalled()
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(setVar).not.toHaveBeenCalled()
  release({ type: 'success', result: 'late' })
  vi.mocked(requestChatData).mockResolvedValue({ type: 'success', result: 'normal' })
  await runScripted(code, {
    char: {} as never, chat: { message: [] } as never,
    mode: 'start', lowLevelAccess: true, setVar,
  })
  expect(setVar).toHaveBeenCalledTimes(1)
  expect(setVar).toHaveBeenCalledWith('__late', '"value"')
})


test.each(['simpleLLM(id, "wait")', 'LLMMain(id, "[]")', 'axLLMMain(id, "[]")'])('unawaited Lua %s resolves cancellation without unhandledRejection', async call => {
  const { requestChatData } = await import('./request/request')
  let entered!: () => void
  const started = new Promise<void>(r => { entered = r })
  vi.mocked(requestChatData).mockImplementation(() => { entered(); return new Promise(() => {}) })
  const controller = new AbortController()
  const unhandled = vi.fn()
  process.on('unhandledRejection', unhandled)
  try {
    await runScripted(`function onStart(id) ${call}; return true end`, {
      char: {} as never, chat: { message: [] } as never,
      mode: 'start', lowLevelAccess: true, signal: controller.signal,
    })
    await started
    controller.abort()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(unhandled).not.toHaveBeenCalled()
  } finally {
    process.off('unhandledRejection', unhandled)
    // The never-settling request must not reach the tests after this one.
    vi.mocked(requestChatData).mockImplementation(async () => ({ type: 'success', result: 'ok' }) as never)
  }
})

const asyncApiCases = [
  { api: 'getTokens', call: 'getTokens(id, "text")', cancelled: null, normal: 7 },
  { api: 'hash', call: 'hash(id, "text")', cancelled: null, normal: 'digest' },
  { api: 'similarity', call: 'similarity(id, "text", {"entry"})', cancelled: null, normal: ['entry'] },
  { api: 'request', call: 'request(id, "https://example.invalid/test")', cancelled: '{"status":400,"data":"internal error"}', normal: '{"status":200,"data":"body"}' },
  { api: 'generateImage', call: 'generateImage(id, "text")', cancelled: 'Error: Image generation failed', normal: '{{inlay::image-id}}' },
  { api: 'getCharacterImageMain', call: 'getCharacterImageMain(id)', cancelled: '', normal: '{{inlayed::image-id}}' },
  { api: 'getPersonaImageMain', call: 'getPersonaImageMain(id)', cancelled: '', normal: '{{inlayed::image-id}}' },
  { api: 'loadLoreBooksMain', call: 'loadLoreBooksMain(id, 0)', cancelled: '[]', normal: '[{"data":"book","role":"user"}]' },
  { api: 'alertInput', call: 'alertInput(id, "text")', cancelled: null, normal: 'answer' },
  { api: 'alertSelect', call: 'alertSelect(id, {"text"})', cancelled: null, normal: '0' },
  { api: 'alertConfirm', call: 'alertConfirm(id, "text")', cancelled: null, normal: true },
  { api: 'sleep', call: 'sleep(id, 50)', cancelled: null, normal: true },
]

async function configureAsyncApis() {
  const { tokenize } = await import('../tokenizer')
  const { hasher, risuChatParser } = await import('../parser/parser.svelte')
  const { fetchNative, readImage } = await import('../globalApi.svelte')
  const { generateAIImage } = await import('./stableDiff')
  const { writeInlayImage } = await import('./files/inlays')
  const { getDatabase } = await import('../storage/database.svelte')
  const { getUserIcon, asBuffer } = await import('../util')
  const { loadLoreBookV3Prompt } = await import('./lorebook.svelte')
  const { HypaProcesser } = await import('./memory/hypamemory')
  const { alertInput, alertSelect, alertConfirm } = await import('../alert')
  const addText = vi.fn(async () => {})
  const similaritySearch = vi.fn(async () => ['entry'])
  vi.mocked(HypaProcesser).mockImplementation(class { addText = addText; similaritySearch = similaritySearch } as any)
  vi.mocked(tokenize).mockResolvedValue(7)
  vi.mocked(hasher).mockResolvedValue('digest')
  vi.mocked(risuChatParser).mockImplementation(value => value)
  vi.mocked(fetchNative).mockResolvedValue(new Response('body'))
  vi.mocked(generateAIImage).mockResolvedValue('data:image/png;base64,eA==')
  vi.mocked(readImage).mockResolvedValue(new Uint8Array([1]))
  vi.mocked(writeInlayImage).mockResolvedValue('image-id')
  vi.mocked(getDatabase).mockReturnValue({ characters: [{ type: 'character', image: 'image.png' }], maxContext: 100 } as any)
  vi.mocked(getUserIcon).mockReturnValue('persona.png')
  vi.mocked(asBuffer).mockImplementation(value => value as any)
  vi.mocked(loadLoreBookV3Prompt).mockResolvedValue({ actives: [{ prompt: 'book', role: 'user' }] } as any)
  vi.mocked(alertInput).mockResolvedValue('answer')
  vi.mocked(alertSelect).mockResolvedValue('0')
  vi.mocked(alertConfirm).mockResolvedValue(true)
  vi.stubGlobal('Image', class { src = '' })
  return { getTokens: tokenize, hash: hasher, similarity: addText, request: fetchNative,
    generateImage: generateAIImage, getCharacterImageMain: readImage, getPersonaImageMain: readImage,
    loadLoreBooksMain: loadLoreBookV3Prompt, alertInput, alertSelect, alertConfirm, sleep: undefined }
}

test.each(asyncApiCases)('unawaited Lua $api keeps its call signal and never emits unhandledRejection on Stop', async ({ api, call, cancelled }) => {
  const mocks = await configureAsyncApis()
  const dependency = mocks[api as keyof typeof mocks]
  let release: (value?: any) => void = () => {}
  if (dependency) vi.mocked(dependency).mockImplementationOnce(() => new Promise(resolve => { release = resolve }) as any)
  const controller = new AbortController()
  const unhandled = vi.fn()
  const code = `
    runs = 0
    onStart = async(function(id)
      runs = runs + 1
      if runs == 1 then pending = ${call}; return true end
      if runs == 3 then return pending:await() end
      return true
    end)
  `
  const args = { char: {} as never, chat: { message: [] } as never, mode: 'start', lowLevelAccess: true }
  process.on('unhandledRejection', unhandled)
  try {
    await runScripted(code, { ...args, signal: controller.signal })
    await runScripted(code, { ...args, signal: new AbortController().signal })
    controller.abort()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(unhandled).not.toHaveBeenCalled()
    expect((await runScripted(code, args)).res).toEqual(cancelled)
    release()
  } finally {
    process.off('unhandledRejection', unhandled)
    vi.unstubAllGlobals()
  }
})

test.each(asyncApiCases)('Lua $api preserves its no-Stop return contract', async ({ call, normal }) => {
  await configureAsyncApis()
  try {
    const result = await runScripted(`onStart = async(function(id) return ${call}:await() end)`, {
      char: {} as never, chat: { message: [] } as never, mode: 'start', lowLevelAccess: true,
    })
    expect(result.res).toEqual(normal)
  } finally {
    vi.unstubAllGlobals()
  }
})

test.each(asyncApiCases)('fire-and-forget Lua $api has no unhandledRejection after Stop', async ({ api, call }) => {
  const mocks = await configureAsyncApis()
  const dependency = mocks[api as keyof typeof mocks]
  if (dependency) vi.mocked(dependency).mockImplementationOnce(() => new Promise(() => {}) as any)
  const controller = new AbortController()
  const unhandled = vi.fn()
  process.on('unhandledRejection', unhandled)
  try {
    await runScripted(`function onStart(id) ${call}; return true end`, {
      char: {} as never, chat: { message: [] } as never,
      mode: 'start', lowLevelAccess: true, signal: controller.signal,
    })
    controller.abort()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(unhandled).not.toHaveBeenCalled()
  } finally {
    process.off('unhandledRejection', unhandled)
    vi.unstubAllGlobals()
  }
})

test.each(['editDisplay', 'editInput', 'editOutput', 'editRequest'])(
  'skips %s without listeners after initializing the script once',
  async (mode) => {
    const getVar = vi.fn(() => 'initialized')
    const code = `
      local testMode = '${mode}'
      getChatVar('', 'initialization')
      json.decode = function() error('Unexpected listener dispatch') end
      json.encode = function() error('Unexpected listener dispatch') end
    `
    const data = mode === 'editRequest' ? [{ content: 'hello', role: 'user' as const }] : 'hello'

    for (let index = 0; index < 2; index++) {
      const result = await runScripted(code, {
        char: {} as never,
        chat: { message: [] } as never,
        data,
        getVar,
        meta: {},
        mode,
      })

      expect(result.res).toBe(data)
      expect(result.stopSending).toBe(false)
    }
    expect(getVar).toHaveBeenCalledExactlyOnceWith('initialization')
  }
)

test.each(['editDisplay', 'editInput', 'editOutput', 'editRequest'])(
  'executes registered %s listeners',
  async (mode) => {
    const result = await runScripted(
      `
        local event = '${mode}'
        listenEdit(event, function(id, value, meta)
          return value .. meta.suffix
        end)
      `,
      {
        char: {} as never,
        chat: { message: [] } as never,
        data: 'hello',
        meta: { suffix: ' world' },
        mode,
      }
    )

    expect(result.res).toBe('hello world')
  }
)

test('runs editDisplay without JSON-encoding its value or result', async () => {
  const data = '"quoted"\nline'
  const result = await runScripted(
    `
      listenEdit('editDisplay', function(id, value)
        json.encode = function() error('Unexpected JSON encoding') end
        return value .. ' edited'
      end)
    `,
    {
      char: {} as never,
      chat: { message: [] } as never,
      data,
      meta: {},
      mode: 'editDisplay',
    }
  )

  expect(result.res).toBe(`${data} edited`)
})

test('clears listener registration when script replacement recreates the engine', async () => {
  const options = {
    char: {} as never,
    chat: { message: [] } as never,
    data: 'original',
    mode: 'editDisplay',
  }
  const registered = await runScripted(
    `
      listenEdit('editDisplay', function() return 'edited' end)
    `,
    options
  )
  expect(registered.res).toBe('edited')

  const unregistered = await runScripted(
    `
      json.decode = function() error('Stale listener registration') end
    `,
    options
  )
  expect(unregistered.res).toBe('original')
})

test('tracks a listener registered after initialization', async () => {
  let register: () => void = () => {
    throw new Error('Missing registration callback')
  }
  const code = `
    getChatVar('', function()
      listenEdit('editDisplay', function(id, value) return value .. ' edited' end)
    end)
  `
  const options = {
    char: {} as never,
    chat: { message: [] } as never,
    data: 'original',
    getVar: vi.fn((callback: unknown) => {
      register = callback as () => void
      return ''
    }),
    mode: 'editDisplay',
  }

  const before = await runScripted(code, options)
  expect(before.res).toBe('original')
  register()
  const after = await runScripted(code, options)
  expect(after.res).toBe('original edited')
})

test('passes API results to Lua as plain tables without JS constructors', async () => {
  const result = await runScripted(
    `
      onStart = async(function(id)
        local response = simpleLLM(id, "prompt"):await()
        return { type = type(response), hasConstructor = response.constructor ~= nil }
      end)
    `,
    {
      char: { type: 'character' } as never,
      chat: { message: [] } as never,
      lowLevelAccess: true,
      mode: 'start',
    }
  )

  expect(result.res).toEqual({ type: 'table', hasConstructor: false })
})

test.each(['button', 'form'] as const)('keeps a %s script on the chat it started on', async (type) => {
  const started = { message: [], scriptstate: {} }
  const opened = { message: [], scriptstate: {} }
  const { getCurrentChat } = await import('../storage/database.svelte')
  vi.mocked(getCurrentChat).mockReturnValue(opened as never)
  const code = `
    function onButtonClick(id, data)
      setChatVar(id, 'picked', data .. ':' .. getChatVar(id, 'fallback'))
      addChat(id, 'char', 'clicked')
    end
    function onFormSubmit(id, data)
      onButtonClick(id, data)
    end
  `
  const char = {
    type: 'character',
    defaultVariables: 'fallback=default',
    triggerscript: [{ comment: '', type: 'manual', conditions: [], effect: [{ type: 'triggerlua', code }] }],
  }

  const result = await runLuaInteractionTrigger(type, char as never, 'A', undefined, started as never)

  expect(started.scriptstate).toEqual({ $picked: 'A:default' })
  expect(started.message).toEqual([{ role: 'char', data: 'clicked' }])
  expect(opened).toEqual({ message: [], scriptstate: {} })
  expect(result.chat).toBe(started)
})

test('setFullChat preserves message metadata on an identity round-trip', async () => {
  const message = [
    {
      role: 'user',
      data: 'hello',
      chatId: 'id-user',
      time: 100,
      name: 'alice',
      otherUser: true,
    },
    {
      role: 'char',
      data: 'hi',
      chatId: 'id-char',
      time: 200,
      saying: 'char-a',
      generationInfo: { generationId: 'gen-1', model: 'model-x' },
      promptInfo: { promptText: [] },
    },
  ]

  const result = await runScripted(
    `
      function onStart(id)
        setFullChat(id, getFullChat(id))
      end
    `,
    {
      char: {} as never,
      chat: { message: structuredClone(message) } as never,
      mode: 'start',
    }
  )

  expect(result.chat.message).toEqual(message)
})

test('setFullChat matches messages by chatId and only overwrites role and data', async () => {
  const result = await runScripted(
    `
      function onStart(id)
        local chat = getFullChat(id)
        chat[1].data = "edited"
        chat[2].role = "user"
        chat[2].time = 999
        table.insert(chat, 1, { role = "char", data = "prepended" })
        setFullChat(id, chat)
      end
    `,
    {
      char: {} as never,
      chat: {
        message: [
          { role: 'user', data: 'first', chatId: 'id-1', time: 1 },
          { role: 'char', data: 'second', chatId: 'id-2', time: 2, generationInfo: { generationId: 'gen-2' } },
        ],
      } as never,
      mode: 'start',
    }
  )

  expect(result.chat.message).toEqual([
    { role: 'char', data: 'prepended' },
    { role: 'user', data: 'edited', chatId: 'id-1', time: 1 },
    { role: 'user', data: 'second', chatId: 'id-2', time: 2, generationInfo: { generationId: 'gen-2' } },
  ])
})

test('setFullChat drops messages that are no longer present and does not alias duplicated chatIds', async () => {
  const result = await runScripted(
    `
      function onStart(id)
        local chat = getFullChat(id)
        table.remove(chat, 1)
        table.insert(chat, { role = chat[1].role, data = "copy", chatId = chat[1].chatId })
        setFullChat(id, chat)
      end
    `,
    {
      char: {} as never,
      chat: {
        message: [
          { role: 'user', data: 'first', chatId: 'id-1', time: 1 },
          { role: 'char', data: 'second', chatId: 'id-2', time: 2 },
        ],
      } as never,
      mode: 'start',
    }
  )

  expect(result.chat.message).toEqual([
    { role: 'char', data: 'second', chatId: 'id-2', time: 2 },
    { role: 'char', data: 'copy' },
  ])
  expect(result.chat.message[0]).not.toBe(result.chat.message[1])
})

// PocketRisu: scripts written before getFullChat exposed chatId rebuild the
// table as { role, data }. Their metadata is kept by position while the length
// is unchanged (86f2fe41f); after an insert or a delete it is not guessed.
test('setFullChat keeps metadata by position for a same-length rebuild without chatId', async () => {
  const result = await runScripted(
    `
      function onStart(id)
        local chat = getFullChat(id)
        local rebuilt = {}
        for i, m in ipairs(chat) do
          rebuilt[i] = { role = m.role, data = m.data .. "!" }
        end
        setFullChat(id, rebuilt)
      end
    `,
    {
      char: {} as never,
      chat: {
        message: [
          { role: 'user', data: 'first', chatId: 'id-1', time: 1 },
          { role: 'char', data: 'second', chatId: 'id-2', time: 2, generationInfo: { generationId: 'gen-2' } },
        ],
      } as never,
      mode: 'start',
    }
  )

  expect(result.chat.message).toEqual([
    { role: 'user', data: 'first!', chatId: 'id-1', time: 1 },
    { role: 'char', data: 'second!', chatId: 'id-2', time: 2, generationInfo: { generationId: 'gen-2' } },
  ])
})

test('setFullChat does not guess metadata by position after an insert without chatId', async () => {
  const result = await runScripted(
    `
      function onStart(id)
        setFullChat(id, {
          { role = "char", data = "new" },
          { role = "user", data = "first" },
          { role = "char", data = "second" },
        })
      end
    `,
    {
      char: {} as never,
      chat: {
        message: [
          { role: 'user', data: 'first', chatId: 'id-1', time: 1 },
          { role: 'char', data: 'second', chatId: 'id-2', time: 2 },
        ],
      } as never,
      mode: 'start',
    }
  )

  expect(result.chat.message).toEqual([
    { role: 'char', data: 'new' },
    { role: 'user', data: 'first' },
    { role: 'char', data: 'second' },
  ])
})

test('setFullChat does not reuse a message already claimed by chatId for a position fallback', async () => {
  const result = await runScripted(
    `
      function onStart(id)
        local chat = getFullChat(id)
        setFullChat(id, {
          { role = "user", data = "a" },
          { role = chat[1].role, data = "moved", chatId = chat[1].chatId },
        })
      end
    `,
    {
      char: {} as never,
      chat: {
        message: [
          { role: 'user', data: 'first', chatId: 'id-1', time: 1 },
          { role: 'char', data: 'second', chatId: 'id-2', time: 2 },
        ],
      } as never,
      mode: 'start',
    }
  )

  expect(result.chat.message).toEqual([
    { role: 'user', data: 'a' },
    { role: 'user', data: 'moved', chatId: 'id-1', time: 1 },
  ])
})

async function runGenerateImage(db: Record<string, unknown>, luaArgs: string) {
  await configureAsyncApis()
  const { getDatabase } = await import('../storage/database.svelte')
  const { generateAIImage } = await import('./stableDiff')
  const { writeInlayImage } = await import('./files/inlays')
  vi.mocked(getDatabase).mockReturnValue({ characters: [], ...db } as any)
  vi.mocked(generateAIImage).mockClear()
  vi.mocked(writeInlayImage).mockClear()
  try {
    const result = await runScripted(`onStart = async(function(id) return generateImage(id, ${luaArgs}):await() end)`, {
      char: {} as never, chat: { message: [] } as never, mode: 'start', lowLevelAccess: true,
    })
    const calls = vi.mocked(generateAIImage).mock.calls
    return { res: result.res, calls, options: calls[0]?.[6] as Record<string, any> | undefined, writes: vi.mocked(writeInlayImage).mock.calls }
  } finally {
    vi.unstubAllGlobals()
  }
}

const twoCharacters = `"base (tag)", "lowres", { characters = { { prompt = "1girl (smile)", negative = "blurry", x = 0.3, y = 0.5 }, { prompt = "1boy" } } }`

test.each(['nai-diffusion-4-full', 'nai-diffusion-4-5-curated', 'nai-diffusion-5-full', 'nai-diffusion-5-full-medium'])(
  'Lua generateImage characters reach the illustration prompt on NovelAI %s',
  async (NAIImgModel) => {
    const { res, calls, options } = await runGenerateImage({ sdProvider: 'novelai', NAIImgModel }, twoCharacters)
    expect(res).toBe('{{inlay::image-id}}')
    expect(calls[0].slice(0, 6)).toEqual(['base (tag)', {}, 'lowres', 'inlay', 'interactive', undefined])
    expect(options).toEqual({
      orientation: undefined,
      illustrationPrompt: {
        schemaVersion: 1,
        layout: 'nai-v4-characters',
        basePositive: 'base (tag)',
        baseNegative: 'lowres',
        characterPositives: ['1girl {smile}', '1boy'],
        characterNegatives: ['blurry', ''],
        characterCenters: [{ x: 0.3, y: 0.5 }, null],
      },
    })
  },
)

test.each([
  ['NovelAI V3', { sdProvider: 'novelai', NAIImgModel: 'nai-diffusion-3' }],
  ['WebUI', { sdProvider: 'webui', NAIImgModel: 'nai-diffusion-4-full' }],
  ['ComfyUI', { sdProvider: 'comfyui', NAIImgModel: 'nai-diffusion-4-full' }],
  ['no image settings', {}],
])('Lua generateImage characters leave the request unchanged on %s', async (_name, db) => {
  const { res, options } = await runGenerateImage(db, twoCharacters)
  expect(res).toBe('{{inlay::image-id}}')
  expect(options).toStrictEqual({ orientation: undefined })
})

test.each([
  ['no options', '"base", "neg"'],
  ['options without characters', '"base", "neg", { orientation = "portrait" }'],
  ['an empty characters table', '"base", "neg", { characters = {} }'],
  ['characters that are not a table', '"base", "neg", { characters = "1girl" }'],
])('Lua generateImage with %s passes the same request as before on NovelAI V4', async (_name, args) => {
  const { res, options } = await runGenerateImage({ sdProvider: 'novelai', NAIImgModel: 'nai-diffusion-4-full' }, args)
  expect(res).toBe('{{inlay::image-id}}')
  expect(options).toStrictEqual({ orientation: args.includes('portrait') ? 'portrait' : undefined })
})

test.each([
  ['holes', '{ { prompt = "a" }, nil, { prompt = "c", x = 0.7 } }', ['a', 'c'], [null, { x: 0.7, y: 0 }]],
  ['named keys', '{ { prompt = "a" }, foo = "bar" }', ['a'], [null]],
  ['an explicit index 0', '{ [0] = { prompt = "z" }, { prompt = "a" } }', ['z', 'a'], [null, null]],
  ['plain string entries', '{ "1girl (smile)", { prompt = "1boy" } }', ['1girl {smile}', '1boy'], [null, null]],
])('Lua generateImage reads a characters table with %s as a list', async (_name, table, positives, centers) => {
  const { res, options } = await runGenerateImage({ sdProvider: 'novelai', NAIImgModel: 'nai-diffusion-4-5-full' }, `"base", "", { characters = ${table} }`)
  expect(res).toBe('{{inlay::image-id}}')
  expect(options?.illustrationPrompt.characterPositives).toEqual(positives)
  expect(options?.illustrationPrompt.characterCenters).toEqual(centers)
})

test('Lua generateImage honours use_coords and names its inlay', async () => {
  const { options, writes } = await runGenerateImage(
    { sdProvider: 'novelai', NAIImgModel: 'nai-diffusion-4-full' },
    '"base", "", { characters = { { prompt = "a" } }, use_coords = true, name = "portrait" }',
  )
  expect(options?.illustrationPrompt.characterCenters).toEqual([{ x: 0, y: 0 }])
  expect(writes[0][1]).toEqual({ signal: undefined, name: 'portrait' })
})

test('Lua generateImage keeps a failure inside the script', async () => {
  const { generateAIImage } = await import('./stableDiff')
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await configureAsyncApis()
    vi.mocked(generateAIImage).mockRejectedValueOnce(new Error('provider down'))
    const result = await runScripted(`onStart = async(function(id)
      local first = generateImage(id, "base"):await()
      return first .. "|continued"
    end)`, { char: {} as never, chat: { message: [] } as never, mode: 'start', lowLevelAccess: true })
    expect(result.res).toBe('Error: Image generation failed|continued')
    expect(error).toHaveBeenCalledWith('Error in generateImage:', expect.any(Error))
  } finally {
    error.mockRestore()
    vi.unstubAllGlobals()
  }
})

test('Lua alertInput passes its default value', async () => {
  const { alertInput } = await import('../alert')
  await configureAsyncApis()
  try {
    const result = await runScripted(`onStart = async(function(id) return alertInput(id, "name?", "Alice"):await() end)`, {
      char: {} as never, chat: { message: [] } as never, mode: 'start',
    })
    expect(result.res).toBe('answer')
    expect(alertInput).toHaveBeenLastCalledWith('name?', undefined, 'Alice')
  } finally {
    vi.unstubAllGlobals()
  }
})
