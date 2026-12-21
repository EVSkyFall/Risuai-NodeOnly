import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { mount, tick, unmount } from 'svelte'
import { language } from 'src/lang'
import { DBState } from 'src/ts/stores.svelte'

const mocks = vi.hoisted(() => ({
    alertConfirm: vi.fn(),
    alertInput: vi.fn(),
    alertSelect: vi.fn(),
    doingAlert: vi.fn(() => false),
    notifyError: vi.fn(),
    notifyInfo: vi.fn(),
    notifySuccess: vi.fn(),
    requestImmediateSave: vi.fn(),
    exportPresetsAsZip: vi.fn(),
    changeToPreset: vi.fn(),
    saveCurrentPreset: vi.fn(),
}))

vi.mock('src/ts/alert', () => ({
    alertConfirm: mocks.alertConfirm,
    alertInput: mocks.alertInput,
    alertSelect: mocks.alertSelect,
    doingAlert: mocks.doingAlert,
    notifyError: mocks.notifyError,
    notifyInfo: mocks.notifyInfo,
    notifySuccess: mocks.notifySuccess,
}))

vi.mock('@lucide/svelte', () => {
    const icon = () => ({})
    return {
        ArrowLeftIcon: icon,
        ChevronDownIcon: icon,
        ChevronRightIcon: icon,
        ChevronsDownUp: icon,
        ChevronsUpDown: icon,
        CopyCheck: icon,
        Download: icon,
        EllipsisVerticalIcon: icon,
        FolderIcon: icon,
        FolderInput: icon,
        FolderPlusIcon: icon,
        GitCompare: icon,
        HardDriveUploadIcon: icon,
        InfoIcon: icon,
        ListChecks: icon,
        PlusIcon: icon,
        SearchIcon: icon,
        Square: icon,
        SquareCheck: icon,
        SquareMinus: icon,
        Trash2: icon,
        XIcon: icon,
    }
})
vi.mock('sortablejs', () => ({
    default: {
        create: () => ({ destroy: () => {} }),
    },
}))
vi.mock('../SettingRenderer.svelte', () => ({ default: () => ({}) }))
vi.mock('src/lib/Others/PromptDiffModal.svelte', () => ({ default: () => ({}) }))
vi.mock('src/ts/setting/promptPresetSettingsData.svelte', () => ({
    promptPresetBasicInfoItems: [],
    promptPresetPromptItems: [],
    promptPresetParameterItems: [],
    promptPresetAdvancedItems: [],
}))
vi.mock('src/ts/globalApi.svelte', () => ({
    requestImmediateSave: mocks.requestImmediateSave,
    forageStorage: { realStorage: null },
    downloadFile: () => {},
    saveAsset: () => Promise.resolve(''),
}))

import * as database from 'src/ts/storage/database.svelte'
import PromptPresetSettings from './PromptPresetSettings.svelte'

function makePreset(id: string, name: string, mainPrompt: string, folderId?: string) {
    return {
        id,
        name,
        folderId,
        mainPrompt,
        jailbreak: '',
        globalNote: '',
        temperature: 80,
        maxContext: 4000,
        maxResponse: 500,
        frequencyPenalty: 0,
        PresensePenalty: 0,
        formatingOrder: ['main', 'chats'],
        promptPreprocess: false,
        bias: [],
        ooba: {},
        ainconfig: {},
    } as any
}

function clickButtonByText(root: HTMLElement, text: string) {
    const buttons = Array.from(root.querySelectorAll('button'))
    const found = buttons.find((b) => b.textContent?.includes(text))
    if (!found) {
        throw new Error(`Button containing "${text}" not found. Available: ${buttons.map((b) => b.textContent?.trim()).join(' | ')}`)
    }
    found.click()
}

let container: HTMLElement | null = null
let mounted: ReturnType<typeof mount> | null = null

beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
    Object.values(mocks).forEach((fn) => fn.mockReset())
    mocks.doingAlert.mockReturnValue(false)
    vi.spyOn(database, 'exportPresetsAsZip').mockImplementation(mocks.exportPresetsAsZip)
    vi.spyOn(database, 'saveCurrentPreset').mockImplementation(mocks.saveCurrentPreset)
    vi.spyOn(database, 'changeToPreset').mockImplementation(mocks.changeToPreset)
    DBState.db.promptPresetFolders = [{ id: 'f-keep', name: 'Keepers' }]
    DBState.db.botPresets = [
        makePreset('p-10', 'Mythos v10', 'Prompt v10', 'f-keep'),
        makePreset('p-2', 'Mythos v2', 'Prompt old', undefined),
        makePreset('p-1', 'Mythos v1', 'Prompt old', undefined),
        makePreset('p-3', 'Draft', 'Prompt draft', undefined),
    ]
    DBState.db.botPresetsId = 0
    mocks.exportPresetsAsZip.mockResolvedValue({ count: 3, filename: 'backup.zip' })
})

afterEach(async () => {
    if (mounted) {
        await unmount(mounted)
        mounted = null
    }
    container?.remove()
    container = null
})

describe('PromptPresetSettings bulk organizer UI', () => {
    test('sorts versioned presets naturally (v10 vs v2) and supports Shift+click range selection, ZIP backup, and bulk delete', async () => {
        container = document.createElement('div')
        document.body.appendChild(container)
        mounted = mount(PromptPresetSettings, { target: container })
        await tick()

        // Sort descending puts Mythos v2 before Mythos v1 in Uncategorized
        const sortSelect = container.querySelector(`select[aria-label="${language.presetSortLabel}"]`) as HTMLSelectElement
        expect(sortSelect).toBeTruthy()
        sortSelect.value = 'name-desc'
        sortSelect.dispatchEvent(new Event('change', { bubbles: true }))
        await tick()

        // Enter Organize (selection) mode
        clickButtonByText(container, language.presetOrganize)
        await tick()

        const rows = Array.from(container.querySelectorAll('[data-sortable-key] > [role="button"]')) as HTMLElement[]
        expect(rows.map((r) => r.textContent?.trim())).toEqual([
            expect.stringContaining('Mythos v10'),
            expect.stringContaining('Mythos v2'),
            expect.stringContaining('Mythos v1'),
            expect.stringContaining('Draft'),
        ])

        // Click row 1 (Mythos v2), then Shift+click row 3 (Draft) → selects 3 rows (v2, v1, Draft)
        rows[1].click()
        await tick()
        rows[3].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
        await tick()
        expect(container.textContent).toContain(language.presetBulkSelected(3))

        // Bulk ZIP backup
        clickButtonByText(container, language.presetBulkBackupZip)
        await vi.waitFor(() =>
            expect(mocks.notifySuccess).toHaveBeenCalledWith(language.presetBulkBackupDone(3)),
        )
        expect(mocks.exportPresetsAsZip).toHaveBeenCalledTimes(1)
        expect(mocks.exportPresetsAsZip.mock.calls[0][0].sort((a: number, b: number) => a - b)).toEqual([1, 2, 3])

        // Bulk delete with confirmation removes indices 1, 2, 3 and keeps active preset p-10
        mocks.alertConfirm.mockResolvedValueOnce(true)
        clickButtonByText(container, language.presetBulkDelete)
        await vi.waitFor(() => expect(DBState.db.botPresets.map((p) => p.id)).toEqual(['p-10']))
        expect(DBState.db.botPresetsId).toBe(0)
        expect(mocks.changeToPreset).not.toHaveBeenCalled()
        expect(mocks.requestImmediateSave).toHaveBeenCalled()
        expect(mocks.notifySuccess).toHaveBeenCalledWith(language.presetBulkDeleted(3))
    })

    test('refuses deleting all presets and safely switches active preset when active is included in partial delete', async () => {
        container = document.createElement('div')
        document.body.appendChild(container)
        mounted = mount(PromptPresetSettings, { target: container })
        await tick()

        clickButtonByText(container, language.presetOrganize)
        await tick()

        // Select all 4 visible presets → delete refused
        clickButtonByText(container, language.presetSelectVisible)
        await tick()
        clickButtonByText(container, language.presetBulkDelete)
        await tick()
        expect(mocks.notifyError).toHaveBeenCalledWith(language.presetBulkCannotDeleteAll)
        expect(mocks.alertConfirm).not.toHaveBeenCalled()
        expect(DBState.db.botPresets).toHaveLength(4)

        // Uncheck index 3 (Draft) so active preset (index 0) IS deleted while Draft survives
        const rows = Array.from(container.querySelectorAll('[data-sortable-key] > [role="button"]')) as HTMLElement[]
        rows[3].click()
        await tick()
        mocks.alertConfirm.mockResolvedValueOnce(true)
        clickButtonByText(container, language.presetBulkDelete)
        await vi.waitFor(() => expect(DBState.db.botPresets.map((p) => p.id)).toEqual(['p-3']))
        expect(mocks.changeToPreset).toHaveBeenCalledWith(0, false)
    })

    test('selects redundant identical duplicate copies while keeping original, and bulk-moves into a newly created folder', async () => {
        container = document.createElement('div')
        document.body.appendChild(container)
        mounted = mount(PromptPresetSettings, { target: container })
        await tick()

        clickButtonByText(container, language.presetOrganize)
        await tick()

        // p-2 and p-1 share identical content ('Prompt old') → selects only redundant p-1 (index 2)
        clickButtonByText(container, language.presetSelectDuplicateCopies)
        await tick()
        expect(container.textContent).toContain(language.presetBulkSelected(1))
        expect(mocks.notifyInfo).toHaveBeenCalledWith(language.presetSelectedDuplicateCopies(1))

        // Bulk move → pick "+ New folder..." (index 2 in [Keepers, Uncategorized, + New folder..., Cancel])
        mocks.alertSelect.mockResolvedValueOnce('2')
        mocks.alertInput.mockResolvedValueOnce('Old Versions')
        clickButtonByText(container, language.presetBulkMoveTo)

        await vi.waitFor(() =>
            expect(DBState.db.promptPresetFolders?.some((f) => f.name === 'Old Versions')).toBe(true),
        )
        const createdFolder = DBState.db.promptPresetFolders!.find((f) => f.name === 'Old Versions')!
        const moved = DBState.db.botPresets.find((p) => p.id === 'p-1')!
        expect(moved.folderId).toBe(createdFolder.id)
        expect(DBState.db.botPresets).toHaveLength(4)
        expect(mocks.notifySuccess).toHaveBeenCalledWith(language.presetBulkMoved(1))
    })

    test('supports folder tri-state checkbox, expand/collapse all, and Escape exit guard', async () => {
        container = document.createElement('div')
        document.body.appendChild(container)
        mounted = mount(PromptPresetSettings, { target: container })
        await tick()

        // Collapse all then expand all
        const collapseBtn = container.querySelector(`button[aria-label="${language.presetCollapseAll}"]`) as HTMLButtonElement
        expect(collapseBtn).toBeTruthy()
        collapseBtn.click()
        await tick()
        expect(container.querySelector(`button[aria-label="${language.presetExpandAll}"]`)).toBeTruthy()
        ;(container.querySelector(`button[aria-label="${language.presetExpandAll}"]`) as HTMLButtonElement).click()
        await tick()

        clickButtonByText(container, language.presetOrganize)
        await tick()

        // Uncategorized folder has 3 presets (p-2, p-1, p-3). Click one row -> mixed state
        const rows = Array.from(container.querySelectorAll('[data-sortable-key] > [role="button"]')) as HTMLElement[]
        rows[1].click()
        await tick()
        const uncatCheckbox = container.querySelector(`button[role="checkbox"][aria-label="${language.folderUncategorized}"]`) as HTMLButtonElement
        expect(uncatCheckbox.getAttribute('aria-checked')).toBe('mixed')

        // Click folder checkbox -> selects all 3 in Uncategorized (aria-checked="true")
        uncatCheckbox.click()
        await tick()
        expect(uncatCheckbox.getAttribute('aria-checked')).toBe('true')
        expect(container.textContent).toContain(language.presetBulkSelected(3))

        // Click again -> clears all 3 in Uncategorized (aria-checked="false")
        uncatCheckbox.click()
        await tick()
        expect(uncatCheckbox.getAttribute('aria-checked')).toBe('false')
        expect(container.textContent).toContain(language.presetBulkSelected(0))

        // Escape while focused inside search input must NOT exit selection mode
        const searchInput = container.querySelector('input') as HTMLInputElement
        searchInput.focus()
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        await tick()
        expect(container.textContent).toContain(language.presetOrganizeDone)

        // Escape while an alert modal is open must NOT exit selection mode
        searchInput.blur()
        mocks.doingAlert.mockReturnValueOnce(true)
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        await tick()
        expect(container.textContent).toContain(language.presetOrganizeDone)

        // Escape outside input intercepts in capture phase BEFORE a bubbling document hotkey listener
        const docHotkeyListener = vi.fn()
        document.addEventListener('keydown', docHotkeyListener)
        try {
            const escEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
            document.body.dispatchEvent(escEvent)
            await tick()
            expect(escEvent.defaultPrevented).toBe(true)
            expect(docHotkeyListener).not.toHaveBeenCalled()
            expect(container.textContent).not.toContain(language.presetOrganizeDone)
        } finally {
            document.removeEventListener('keydown', docHotkeyListener)
        }
    })

    test('flushes active preset on exact-duplicates filter, surfaces hidden selection count, and guards deleted target folder', async () => {
        container = document.createElement('div')
        document.body.appendChild(container)
        mounted = mount(PromptPresetSettings, { target: container })
        await tick()

        // Clicking Identical content filter pill flushes active edits first
        clickButtonByText(container, language.presetFilterExactDuplicates)
        await tick()
        expect(mocks.saveCurrentPreset).toHaveBeenCalledTimes(1)

        // Switch back to All, enter Organize mode, select all 4, then switch to Uncategorized (1 hidden in Keepers)
        clickButtonByText(container, language.presetFilterAll)
        await tick()
        clickButtonByText(container, language.presetOrganize)
        await tick()
        clickButtonByText(container, language.presetSelectVisible)
        await tick()
        clickButtonByText(container, `${language.folderUncategorized} (3)`)
        await tick()
        expect(container.textContent).toContain(language.presetBulkSelectedHidden(1))

        // Bulk move passes count + hidden prompt to alertSelect and rejects if target folder disappeared mid-dialog
        mocks.alertSelect.mockImplementationOnce(async (_opts: string[], prompt?: string) => {
            expect(prompt).toBe(language.presetBulkMovePrompt(4, 1))
            DBState.db.promptPresetFolders = []
            return '0'
        })
        clickButtonByText(container, language.presetBulkMoveTo)
        await vi.waitFor(() =>
            expect(mocks.notifyError).toHaveBeenCalledWith(language.presetBulkTargetFolderMissing),
        )
        expect(mocks.notifySuccess).not.toHaveBeenCalled()
    })

    test('completes bulk move cleanly even when saveCurrentPreset recovers an out-of-range active preset (#100)', async () => {
        // Simulate saveCurrentPreset appending a recovered preset on flush
        mocks.saveCurrentPreset.mockImplementationOnce(() => {
            DBState.db.botPresets = [
                ...DBState.db.botPresets,
                makePreset('p-rec', 'Recovered Preset', 'Recovered', undefined),
            ]
            DBState.db.botPresetsId = DBState.db.botPresets.length - 1
        })

        container = document.createElement('div')
        document.body.appendChild(container)
        mounted = mount(PromptPresetSettings, { target: container })
        await tick()

        clickButtonByText(container, language.presetOrganize)
        await tick()
        const rows = Array.from(container.querySelectorAll('[data-sortable-key] > [role="button"]')) as HTMLElement[]
        rows[3].click() // Draft (p-3)
        await tick()

        mocks.alertSelect.mockResolvedValueOnce('0') // Keepers (f-keep)
        clickButtonByText(container, language.presetBulkMoveTo)

        await vi.waitFor(() => expect(mocks.notifySuccess).toHaveBeenCalledWith(language.presetBulkMoved(1)))
        expect(DBState.db.botPresets.find((p) => p.id === 'p-3')?.folderId).toBe('f-keep')
        expect(DBState.db.botPresets.some((p) => p.id === 'p-rec')).toBe(true)
    })

    test('recomputes exact-duplicates view after returning from editor when a preset is edited in place', async () => {
        container = document.createElement('div')
        document.body.appendChild(container)
        mounted = mount(PromptPresetSettings, { target: container })
        await tick()

        // Activate exact-duplicates filter (p-2 and p-1 share 'Prompt old')
        clickButtonByText(container, language.presetFilterExactDuplicates)
        await tick()
        expect(container.textContent).toContain(`${language.presetFilterExactDuplicates} (2)`)

        // Open editor for p-2 (first row shown in exact-duplicates view)
        const rows = Array.from(container.querySelectorAll('[data-sortable-key] > [role="button"]')) as HTMLElement[]
        expect(rows).toHaveLength(2)
        rows[0].click()
        await tick()

        // Simulate in-place slot update by saveCurrentPreset (same array ref and length)
        mocks.saveCurrentPreset.mockImplementationOnce(() => {
            const arr = DBState.db.botPresets
            arr[1] = { ...arr[1], mainPrompt: 'Prompt now unique' }
            DBState.db.botPresets = arr
        })
        clickButtonByText(container, language.backToList)
        await tick()

        // Exact-duplicates filter must immediately reflect 0 duplicates
        expect(container.textContent).toContain(`${language.presetFilterExactDuplicates} (0)`)
        expect(container.querySelectorAll('[data-sortable-key] > [role="button"]')).toHaveLength(0)
    })
})
