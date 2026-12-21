import { describe, expect, test } from 'vitest'
import { groupByFolder } from '../folders'
import type { botPreset, PromptPresetFolder } from '../storage/database.svelte'
import {
    applyOrganizerView,
    buildBulkMovePlacements,
    buildPresetZipEntries,
    computeBulkDeleteResult,
    computePresetContentSignature,
    computeRangeSelection,
    findDuplicateNameIndices,
    findExactDuplicateGroups,
    findExactDuplicateIndices,
    findRedundantExactDuplicateIndices,
    formatBackupZipFilename,
    invertVisibleSelection,
    sanitizeZipSegment,
    toggleFolderSelection,
    toggleSelection,
} from './promptPresetOrganizer'

function makePreset(overrides: Partial<botPreset> = {}): botPreset {
    return {
        id: overrides.id ?? 'p-1',
        name: overrides.name ?? 'Preset',
        folderId: overrides.folderId,
        mainPrompt: overrides.mainPrompt ?? 'System',
        jailbreak: overrides.jailbreak ?? '',
        globalNote: overrides.globalNote ?? '',
        temperature: overrides.temperature ?? 80,
        maxContext: overrides.maxContext ?? 4000,
        maxResponse: overrides.maxResponse ?? 500,
        frequencyPenalty: overrides.frequencyPenalty ?? 0,
        PresensePenalty: overrides.PresensePenalty ?? 0,
        formatingOrder: overrides.formatingOrder ?? ['main', 'chats'],
        promptPreprocess: overrides.promptPreprocess ?? false,
        bias: overrides.bias ?? [],
        ooba: overrides.ooba ?? ({} as any),
        ainconfig: overrides.ainconfig ?? ({} as any),
        ...overrides,
    }
}

describe('duplicate detection', () => {
    test('computePresetContentSignature ignores identity, name, folder, image, and secrets', () => {
        const a = makePreset({
            id: 'a',
            name: 'Mythos v1',
            folderId: 'f1',
            image: 'img-a',
            openAIKey: 'sk-1',
            proxyKey: 'pk-1',
            forceReplaceUrl: 'https://a.test',
            mainPrompt: 'Same prompt',
            temperature: 90,
        })
        const b = makePreset({
            id: 'b',
            name: 'Mythos v1 copy',
            folderId: undefined,
            image: 'img-b',
            openAIKey: 'sk-2',
            proxyKey: 'pk-2',
            forceReplaceUrl: 'https://b.test',
            mainPrompt: 'Same prompt',
            temperature: 90,
        })
        const c = makePreset({
            id: 'c',
            name: 'Mythos v2',
            mainPrompt: 'Different prompt',
            temperature: 90,
        })

        expect(computePresetContentSignature(a)).toBe(computePresetContentSignature(b))
        expect(computePresetContentSignature(a)).not.toBe(computePresetContentSignature(c))
    })

    test('findDuplicateNameIndices matches case-insensitively and ignores outer whitespace', () => {
        const presets = [
            makePreset({ id: '0', name: 'Mythos v1' }),
            makePreset({ id: '1', name: '  mythos v1  ' }),
            makePreset({ id: '2', name: 'Unique' }),
            makePreset({ id: '3', name: 'MYTHOS V1' }),
        ]
        expect(findDuplicateNameIndices(presets)).toEqual(new Set([0, 1, 3]))
    })

    test('findExactDuplicateGroups & findRedundantExactDuplicateIndices keep activeIndex or earliest index and support candidate scoping', () => {
        const presets = [
            makePreset({ id: '0', name: 'A v1', mainPrompt: 'Body A' }),
            makePreset({ id: '1', name: 'A v2', mainPrompt: 'Body A' }),
            makePreset({ id: '2', name: 'A v3', mainPrompt: 'Body A' }),
            makePreset({ id: '3', name: 'B v1', mainPrompt: 'Body B' }),
            makePreset({ id: '4', name: 'B v2', mainPrompt: 'Body B' }),
            makePreset({ id: '5', name: 'Unique', mainPrompt: 'Body C' }),
        ]

        expect(findExactDuplicateGroups(presets)).toEqual([[0, 1, 2], [3, 4]])
        expect(findExactDuplicateIndices(presets)).toEqual(new Set([0, 1, 2, 3, 4]))

        // Active preset (index 2) is preserved as the keeper for group [0, 1, 2];
        // group [3, 4] has no active preset so earliest index (3) is kept.
        expect(findRedundantExactDuplicateIndices(presets, 2)).toEqual(new Set([0, 1, 4]))

        // Candidate scoping (e.g. search matches only A presets) never selects hidden B copies
        expect(findRedundantExactDuplicateIndices(presets, 2, new Set([0, 1, 2]))).toEqual(new Set([0, 1]))
        // If only 1 member of a duplicate group matches candidates, nothing is selected
        expect(findRedundantExactDuplicateIndices(presets, 0, new Set([1, 3]))).toEqual(new Set())
    })
})

describe('applyOrganizerView (filter + natural version sort)', () => {
    const folders: PromptPresetFolder[] = [
        { id: 'f-main', name: 'Main' },
        { id: 'f-empty', name: 'Empty' },
    ]
    const presets = [
        makePreset({ id: '0', name: 'Mythos v10', folderId: 'f-main', mainPrompt: 'x' }),
        makePreset({ id: '1', name: 'Mythos v2', folderId: 'f-main', mainPrompt: 'y' }),
        makePreset({ id: '2', name: 'Mythos v1', folderId: 'f-main', mainPrompt: 'x' }),
        makePreset({ id: '3', name: 'Test v2', folderId: undefined, mainPrompt: 'z' }),
        makePreset({ id: '4', name: 'Test v10', folderId: undefined, mainPrompt: 'z' }),
    ]
    const baseGroups = groupByFolder(presets.map((p) => p.folderId), folders)

    test('natural sort puts v2 before v10 (name-asc) and v10 first (name-desc)', () => {
        const asc = applyOrganizerView(baseGroups, presets, { sort: 'name-asc' })
        expect(asc[0].indexes).toEqual([2, 1, 0]) // v1, v2, v10
        expect(asc[2].indexes).toEqual([3, 4]) // Test v2, Test v10
        // Empty folder remains visible when no filter/search is active
        expect(asc[1].folder?.id).toBe('f-empty')

        const desc = applyOrganizerView(baseGroups, presets, { sort: 'name-desc' })
        expect(desc[0].indexes).toEqual([0, 1, 2]) // v10, v2, v1
        expect(desc[2].indexes).toEqual([4, 3]) // Test v10, Test v2
    })

    test('filters by uncategorized, exact-duplicates, and search query', () => {
        const uncat = applyOrganizerView(baseGroups, presets, { filter: 'uncategorized' })
        expect(uncat).toEqual([{ folder: null, indexes: [3, 4] }])

        const exact = applyOrganizerView(baseGroups, presets, { filter: 'exact-duplicates' })
        expect(exact.map((g) => [g.folder?.id ?? null, g.indexes])).toEqual([
            ['f-main', [0, 2]],
            [null, [3, 4]],
        ])

        const searched = applyOrganizerView(baseGroups, presets, { search: 'v10', sort: 'name-asc' })
        expect(searched.map((g) => [g.folder?.id ?? null, g.indexes])).toEqual([
            ['f-main', [0]],
            [null, [4]],
        ])
    })
})

describe('selection math (Shift range, folder toggle, invert)', () => {
    const visible = [10, 2, 7, 4, 9]

    test('Shift+click selects and deselects contiguous visible ranges while keeping anchor stable', () => {
        expect(computeRangeSelection(visible, 2, 9)).toEqual([2, 7, 4, 9])
        expect(computeRangeSelection(visible, 9, 2)).toEqual([2, 7, 4, 9])

        // Plain click selects 2 (anchor=2)
        const s1 = toggleSelection(new Set(), visible, 2, { shiftKey: false, anchorIndex: null })
        expect(s1.selected).toEqual(new Set([2]))
        expect(s1.anchorIndex).toBe(2)

        // Shift+click on 4 selects [2, 7, 4] and keeps anchor=2
        const s2 = toggleSelection(s1.selected, visible, 4, { shiftKey: true, anchorIndex: s1.anchorIndex })
        expect(s2.selected).toEqual(new Set([2, 7, 4]))
        expect(s2.anchorIndex).toBe(2)

        // Shift+click on already-selected 7 deselects [2, 7]
        const s3 = toggleSelection(s2.selected, visible, 7, { shiftKey: true, anchorIndex: s2.anchorIndex })
        expect(s3.selected).toEqual(new Set([4]))
    })

    test('toggleFolderSelection and invertVisibleSelection respect folder/visible scope', () => {
        const s1 = toggleFolderSelection(new Set([99]), [2, 7])
        expect(s1).toEqual(new Set([99, 2, 7]))
        const s2 = toggleFolderSelection(s1, [2, 7])
        expect(s2).toEqual(new Set([99]))

        // Invert flips only visible items and preserves hidden item 99
        const inv = invertVisibleSelection(new Set([99, 10, 7]), [10, 2, 7])
        expect(inv).toEqual(new Set([99, 2]))
    })
})

describe('bulk move & bulk delete', () => {
    const folders: PromptPresetFolder[] = [
        { id: 'f1', name: 'Folder 1' },
        { id: 'f2', name: 'Folder 2' },
    ]
    const presets = [
        makePreset({ id: 'a', name: 'A', folderId: 'f1' }),
        makePreset({ id: 'b', name: 'B', folderId: 'f1' }),
        makePreset({ id: 'c', name: 'C', folderId: 'f2' }),
        makePreset({ id: 'd', name: 'D', folderId: undefined }),
    ]
    const groups = groupByFolder(presets.map((p) => p.folderId), folders)

    test('buildBulkMovePlacements moves selected items to existing, new, or uncategorized folder without dropping items', () => {
        const toF2 = buildBulkMovePlacements(groups, new Set([0, 3]), 'f2')
        expect(toF2).toEqual([
            { index: 1, folderId: 'f1' },
            { index: 2, folderId: 'f2' },
            { index: 0, folderId: 'f2' },
            { index: 3, folderId: 'f2' },
        ])

        const toNew = buildBulkMovePlacements(groups, new Set([1, 2]), 'f-new')
        expect(toNew).toEqual([
            { index: 0, folderId: 'f1' },
            { index: 3, folderId: undefined },
            { index: 1, folderId: 'f-new' },
            { index: 2, folderId: 'f-new' },
        ])

        const toUncat = buildBulkMovePlacements(groups, new Set([0, 2]), undefined)
        expect(toUncat).toEqual([
            { index: 1, folderId: 'f1' },
            { index: 3, folderId: undefined },
            { index: 0, folderId: undefined },
            { index: 2, folderId: undefined },
        ])
    })

    test('computeBulkDeleteResult enforces at least one preset remaining and flags active removal', () => {
        expect(computeBulkDeleteResult(presets, 0, new Set())).toEqual({
            ok: false,
            reason: 'empty-selection',
        })
        expect(computeBulkDeleteResult(presets, 0, new Set([0, 1, 2, 3]))).toEqual({
            ok: false,
            reason: 'would-delete-all',
        })

        const ok = computeBulkDeleteResult(presets, 1, new Set([1, 3, 99]))
        expect(ok.ok).toBe(true)
        if (ok.ok) {
            expect(ok.removedCount).toBe(2)
            expect(ok.removingActive).toBe(true)
            expect(ok.removedIds).toEqual(['b', 'd'])
            expect(ok.nextPresets.map((p) => p.id)).toEqual(['a', 'c'])
        }
    })
})

describe('ZIP backup entry paths', () => {
    test('sanitizeZipSegment strips illegal characters, traversal, dotted Windows reserved names, and keeps emoji surrogates intact', () => {
        expect(sanitizeZipSegment('../evil\\name:v1*?', 'fallback')).toBe('_evil_name_v1__')
        expect(sanitizeZipSegment('CON', 'fallback')).toBe('_CON')
        expect(sanitizeZipSegment('CON.v1', 'fallback')).toBe('_CON.v1')
        expect(sanitizeZipSegment('nul.backup', 'fallback')).toBe('_nul.backup')
        expect(sanitizeZipSegment('AUX.2', 'fallback')).toBe('_AUX.2')
        expect(sanitizeZipSegment('   ...  ', 'fallback')).toBe('fallback')
        expect(sanitizeZipSegment('Ψ Mythos v4.2', 'fallback')).toBe('Ψ Mythos v4.2')

        // 79 ASCII chars + 1 emoji (surrogate pair) must not leave an unpaired high surrogate
        const withEmoji = `${'a'.repeat(79)}🔥tail`
        const sanitizedEmoji = sanitizeZipSegment(withEmoji, 'fallback')
        expect(sanitizedEmoji).toBe(`${'a'.repeat(79)}🔥`)
        expect(Array.from(sanitizedEmoji)).toHaveLength(80)
    })

    test('buildPresetZipEntries organizes by folder, handles sparse/null entries, and avoids root file/folder collisions', () => {
        const folders: PromptPresetFolder[] = [
            { id: 'f1', name: 'Archive/Old' },
            { id: 'f2', name: 'archive_old' },
            { id: 'f3', name: 'Mythos_preset.risup' },
            null as any,
        ]
        const presets = [
            makePreset({ id: '0', name: 'Mythos', folderId: 'f1' }),
            makePreset({ id: '1', name: 'mythos', folderId: 'f1' }),
            makePreset({ id: '2', name: 'Mythos', folderId: 'f2' }),
            makePreset({ id: '3', name: 'Loose', folderId: undefined }),
            makePreset({ id: '4', name: 'Loose', folderId: 'missing-folder' }),
            makePreset({ id: '5', name: 'Mythos', folderId: undefined }),
            makePreset({ id: '6', name: 'Inside', folderId: 'f3' }),
            null as any,
        ]

        expect(buildPresetZipEntries(presets, folders, [7, 6, 5, 4, 0, 1, 2, 3])).toEqual([
            { index: 0, zipPath: 'Archive_Old/Mythos_preset.risup' },
            { index: 1, zipPath: 'Archive_Old/mythos (2)_preset.risup' },
            { index: 2, zipPath: 'archive_old (2)/Mythos_preset.risup' },
            { index: 3, zipPath: 'Loose_preset.risup' },
            { index: 4, zipPath: 'Loose (2)_preset.risup' },
            { index: 5, zipPath: 'Mythos (2)_preset.risup' },
            { index: 6, zipPath: 'Mythos_preset.risup/Inside_preset.risup' },
        ])
    })

    test('computePresetContentSignature safely handles nullish inputs and BigInt fields', () => {
        expect(computePresetContentSignature(null as any)).toBe('')
        const a = computePresetContentSignature({ ...makePreset({ id: '1', name: 'A' }), extra: 1n } as any)
        const b = computePresetContentSignature({ ...makePreset({ id: '2', name: 'B' }), extra: 2n } as any)
        expect(a).not.toBe(b)
    })

    test('formatBackupZipFilename formats portable timestamped filename', () => {
        const dt = new Date(2026, 11, 22, 1, 5, 9)
        expect(formatBackupZipFilename(dt)).toBe('risu-prompt-presets-20261222-010509.zip')
    })
})
