import { afterEach, expect, test, vi } from 'vitest'
import { mount, tick, unmount } from 'svelte'
import PluginStorageViewer from './PluginStorageViewer.svelte'
import { language } from 'src/lang'

function pendingValue<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>(done => { resolve = done })
    return { resolve, promise }
}

const storage = vi.hoisted(() => ({
    removeItem: vi.fn(), removeLocal: vi.fn(), removeOwner: vi.fn(), getItem: vi.fn(), flushImmediate: vi.fn(async () => {}),
    keys: vi.fn(() => ['first', 'second']),
}))
vi.mock('src/ts/plugins/pluginStorageStore', () => ({
    refreshIndex: async () => {}, keys: storage.keys, size: () => 42,
    removeItem: storage.removeItem, getItem: storage.getItem, setItem: vi.fn(), flushImmediate: storage.flushImmediate,
}))
vi.mock('src/ts/plugins/pluginSafeClass', () => ({
    SafeLocalStorage: class {
        keys() { return ['second'] }
        getItem() { return 'local' }
        setItem() {}
        removeItem = storage.removeLocal
    },
    SafeLocalPluginStorage: class {},
}))
vi.mock('src/ts/plugins/pluginStorageMeta', () => ({ getOwners: async () => ({}), removeOwner: storage.removeOwner }))
vi.mock('src/ts/alert', () => ({ alertConfirm: async () => true, notifyError: vi.fn(), notifySuccess: vi.fn() }))

let component: ReturnType<typeof mount> | undefined
async function renderViewer() {
    component = mount(PluginStorageViewer, { target: document.body })
    await vi.waitFor(() => expect(document.querySelector('[title="first"]')).toBeTruthy())
}
function button(text: string) {
    return [...document.querySelectorAll('button')].find(el => el.textContent.trim() === text)!
}

afterEach(async () => {
    if (component) await unmount(component)
    component = undefined
    document.body.replaceChildren()
    vi.clearAllMocks()
})

test('a slow delete cannot switch the remaining keys or owner records to a different backend', async () => {
    const pending = pendingValue<void>()
    storage.removeItem.mockReturnValueOnce(pending.promise)
    await renderViewer()
    button(language.pluginStorageBulkDeleteAll(2)).click()
    await vi.waitFor(() => expect(storage.removeItem).toHaveBeenCalledWith('first'))
    button(language.pluginStorageBackendLocal).click()
    await tick()
    pending.resolve()
    await vi.waitFor(() => expect(storage.removeOwner).toHaveBeenCalledTimes(2))
    expect(storage.removeLocal).not.toHaveBeenCalled()
    expect(storage.removeOwner.mock.calls).toEqual([['save', 'first'], ['save', 'second']])
    expect(storage.removeItem.mock.calls).toEqual([['first'], ['second']])
})

test('a late value must not open for editing after switching backends', async () => {
    const pending = pendingValue<string>()
    storage.getItem.mockReturnValueOnce(pending.promise)
    await renderViewer()
    document.querySelector<HTMLElement>('[title="first"]')!.click()
    await tick()
    expect(storage.getItem).toHaveBeenCalledWith('first')
    button(language.pluginStorageBackendLocal).click()
    await tick()
    pending.resolve('old save value')
    await pending.promise
    await tick()
    await tick()
    expect(document.querySelector('[role=dialog]')).toBeNull()
})

test('leaving the page stops a running value search', async () => {
    const pending = pendingValue<string>()
    storage.getItem.mockReturnValueOnce(pending.promise)
    await renderViewer()
    const valueInput = document.querySelectorAll('input')[1]
    valueInput.value = 'needle'
    valueInput.dispatchEvent(new Event('input', { bubbles: true }))
    await vi.waitFor(() => expect(storage.getItem).toHaveBeenCalledWith('first'))
    await unmount(component!)
    component = undefined
    pending.resolve('needle')
    await pending.promise
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(storage.getItem.mock.calls).toEqual([['first']])
})

test('Enter on a row\'s delete button does not also open the row; Space on the row opens it', async () => {
    await renderViewer()
    const row = document.querySelector<HTMLElement>('[title="first"]')!.closest<HTMLElement>('[role="button"]')!
    const deleteButton = row.querySelector('button')!
    deleteButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await tick()
    expect(storage.getItem).not.toHaveBeenCalled()
    expect(document.querySelector('[role=dialog]')).toBeNull()
    row.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))
    await vi.waitFor(() => expect(storage.getItem).toHaveBeenCalledWith('first'))
})

test('a search that matches nothing says so instead of calling the storage empty', async () => {
    await renderViewer()
    const keyInput = document.querySelectorAll('input')[0]
    keyInput.value = 'missing'
    keyInput.dispatchEvent(new Event('input', { bubbles: true }))
    await tick()
    const status = document.querySelector('[role=status]')!
    expect(status.textContent).toBe(language.searchNoResults)
    expect(button(language.pluginStorageBulkDeleteShown(0)).disabled).toBe(true)
    keyInput.value = ''
    keyInput.dispatchEvent(new Event('input', { bubbles: true }))
    await tick()
    expect(document.querySelector('[role=status]')).toBeNull()
})

test('a failed single delete reloads the list, since the value may already be gone', async () => {
    storage.removeOwner.mockRejectedValueOnce(new Error('meta write failed'))
    await renderViewer()
    expect(storage.keys).toHaveBeenCalledTimes(1)
    const row = document.querySelector<HTMLElement>('[title="first"]')!.closest<HTMLElement>('[role="button"]')!
    row.querySelector('button')!.click()
    await vi.waitFor(() => expect(storage.keys).toHaveBeenCalledTimes(2))
    expect(storage.removeItem).toHaveBeenCalledWith('first')
})
