import type { FolderGroup } from '../folders'
import type { botPreset, PromptPresetFolder } from '../storage/database.svelte'

export type PromptPresetFilter = 'all' | 'uncategorized' | 'duplicate-names' | 'exact-duplicates'
export type PromptPresetSort = 'manual' | 'name-asc' | 'name-desc'

export interface OrganizerItemPlacement {
    index: number
    folderId: string | undefined
}

export type BulkDeleteResult =
    | {
        ok: true
        nextPresets: botPreset[]
        removedCount: number
        removingActive: boolean
        removedIds: string[]
    }
    | {
        ok: false
        reason: 'empty-selection' | 'would-delete-all'
    }

export interface PresetZipEntry {
    index: number
    zipPath: string
}

// Instance/UI/secret metadata excluded when comparing whether two presets have
// identical prompt & parameter content.
const PRESET_CONTENT_IGNORED_KEYS = new Set<string>([
    'id',
    'name',
    'folderId',
    'image',
    'openAIKey',
    'forceReplaceUrl',
    'forceReplaceUrl2',
    'proxyKey',
    'textgenWebUIStreamURL',
    'textgenWebUIBlockingURL',
])

const naturalNameCollator = new Intl.Collator(undefined, {
    numeric: true,
    sensitivity: 'base',
})

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i

function stableCanonicalJson(value: unknown, seen = new WeakSet<object>()): string {
    if (value === null || value === undefined) return 'null'
    const t = typeof value
    if (t === 'boolean' || t === 'string') return JSON.stringify(value)
    if (t === 'number') return Number.isFinite(value) ? String(value) : 'null'
    if (t === 'bigint') return JSON.stringify(`${value.toString()}n`)
    if (t !== 'object') return 'null'
    if (value instanceof Date) return JSON.stringify(value.toISOString())
    if (value instanceof RegExp) return JSON.stringify(value.toString())

    const obj = value as Record<string, unknown>
    if (seen.has(obj)) return '"[Circular]"'
    seen.add(obj)

    try {
        if (Array.isArray(obj)) {
            const parts: string[] = []
            for (let i = 0; i < obj.length; i++) {
                parts.push(stableCanonicalJson(obj[i], seen))
            }
            return `[${parts.join(',')}]`
        }

        const keys = Object.keys(obj).sort()
        const parts: string[] = []
        for (const key of keys) {
            const prop = obj[key]
            if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') {
                continue
            }
            parts.push(`${JSON.stringify(key)}:${stableCanonicalJson(prop, seen)}`)
        }
        return `{${parts.join(',')}}`
    } finally {
        seen.delete(obj)
    }
}

/**
 * Deterministic content signature of a prompt preset, ignoring identity,
 * display name, folder membership, icon, and credential/endpoint secrets.
 */
export function computePresetContentSignature(preset: botPreset | null | undefined): string {
    if (!preset || typeof preset !== 'object') return ''
    const filtered: Record<string, unknown> = {}
    for (const key of Object.keys(preset as unknown as Record<string, unknown>)) {
        if (PRESET_CONTENT_IGNORED_KEYS.has(key)) continue
        const val = (preset as unknown as Record<string, unknown>)[key]
        if (val !== undefined) filtered[key] = val
    }
    return stableCanonicalJson(filtered)
}

/**
 * Indices belonging to any case-insensitive trimmed name shared by 2+ presets.
 */
export function findDuplicateNameIndices(presets: readonly botPreset[]): Set<number> {
    const byName = new Map<string, number[]>()
    for (let i = 0; i < presets.length; i++) {
        const key = (presets[i]?.name ?? '').trim().toLocaleLowerCase()
        const bucket = byName.get(key)
        if (bucket) bucket.push(i)
        else byName.set(key, [i])
    }
    const out = new Set<number>()
    for (const bucket of byName.values()) {
        if (bucket.length >= 2) {
            for (const idx of bucket) out.add(idx)
        }
    }
    return out
}

/**
 * Groups of 2+ preset indices with identical prompt/parameter content.
 */
export function findExactDuplicateGroups(presets: readonly botPreset[]): number[][] {
    const bySig = new Map<string, number[]>()
    for (let i = 0; i < presets.length; i++) {
        const preset = presets[i]
        if (!preset) continue
        const sig = computePresetContentSignature(preset)
        const bucket = bySig.get(sig)
        if (bucket) bucket.push(i)
        else bySig.set(sig, [i])
    }
    const groups: number[][] = []
    for (const bucket of bySig.values()) {
        if (bucket.length >= 2) groups.push(bucket)
    }
    return groups
}

/**
 * Flattens precomputed exact-duplicate groups into a single set of indices.
 */
export function findExactDuplicateIndicesFromGroups(groups: readonly (readonly number[])[]): Set<number> {
    const out = new Set<number>()
    for (const group of groups) {
        for (const idx of group) out.add(idx)
    }
    return out
}

/**
 * All indices that have at least one exact-content duplicate.
 */
export function findExactDuplicateIndices(presets: readonly botPreset[]): Set<number> {
    return findExactDuplicateIndicesFromGroups(findExactDuplicateGroups(presets))
}

/**
 * Computes redundant duplicate indices from precomputed exact-duplicate groups
 * without rescanning presets.
 */
export function findRedundantExactDuplicateIndicesFromGroups(
    groups: readonly (readonly number[])[],
    activeIndex: number,
    candidateIndices?: ReadonlySet<number>,
): Set<number> {
    const out = new Set<number>()
    for (const group of groups) {
        const scoped = candidateIndices
            ? group.filter((idx) => candidateIndices.has(idx))
            : group
        if (scoped.length < 2) continue
        const keeper = scoped.includes(activeIndex) ? activeIndex : scoped[0]
        for (const idx of scoped) {
            if (idx !== keeper) out.add(idx)
        }
    }
    return out
}

/**
 * Redundant exact-content duplicates only — preserves one keeper per identical
 * group (preferring `activeIndex` when present, else the earliest index).
 * When `candidateIndices` is provided (e.g. active search results), only
 * presets inside `candidateIndices` are considered so hidden presets are never
 * silently selected.
 */
export function findRedundantExactDuplicateIndices(
    presets: readonly botPreset[],
    activeIndex: number,
    candidateIndices?: ReadonlySet<number>,
): Set<number> {
    return findRedundantExactDuplicateIndicesFromGroups(
        findExactDuplicateGroups(presets),
        activeIndex,
        candidateIndices,
    )
}

/**
 * Filters and sorts folder groups for display without mutating source order.
 * Natural numeric sorting keeps versioned names ordered intuitively
 * (`v2` before `v10`, and `v10` first under `name-desc`).
 */
export function applyOrganizerView(
    groups: readonly FolderGroup[],
    presets: readonly botPreset[],
    options: {
        search?: string
        filter?: PromptPresetFilter
        sort?: PromptPresetSort
        duplicateNameSet?: ReadonlySet<number>
        exactDuplicateSet?: ReadonlySet<number>
    } = {},
): FolderGroup[] {
    const query = (options.search ?? '').trim().toLocaleLowerCase()
    const filter = options.filter ?? 'all'
    const sort = options.sort ?? 'manual'
    const activeFilter = query.length > 0 || filter !== 'all'

    const duplicateNameSet = filter === 'duplicate-names'
        ? (options.duplicateNameSet ?? findDuplicateNameIndices(presets))
        : undefined
    const exactDuplicateSet = filter === 'exact-duplicates'
        ? (options.exactDuplicateSet ?? findExactDuplicateIndices(presets))
        : undefined

    const out: FolderGroup[] = []
    for (const group of groups) {
        if (filter === 'uncategorized' && group.folder !== null) continue

        let indexes = group.indexes.filter((idx) => {
            const preset = presets[idx]
            if (!preset) return false
            if (query.length > 0 && !(preset.name ?? '').toLocaleLowerCase().includes(query)) {
                return false
            }
            if (duplicateNameSet && !duplicateNameSet.has(idx)) return false
            if (exactDuplicateSet && !exactDuplicateSet.has(idx)) return false
            return true
        })

        if (activeFilter && indexes.length === 0) continue

        if (sort !== 'manual' && indexes.length > 1) {
            const dir = sort === 'name-asc' ? 1 : -1
            indexes = [...indexes].sort((a, b) => {
                const nameA = presets[a]?.name ?? ''
                const nameB = presets[b]?.name ?? ''
                const cmp = naturalNameCollator.compare(nameA, nameB)
                return cmp !== 0 ? cmp * dir : a - b
            })
        }

        out.push({ folder: group.folder, indexes })
    }

    return out
}

/**
 * Inclusive slice of indices in `visibleOrder` between `anchorIndex` and
 * `targetIndex`. Falls back to `[targetIndex]` when either endpoint is absent.
 */
export function computeRangeSelection(
    visibleOrder: readonly number[],
    anchorIndex: number | null,
    targetIndex: number,
): number[] {
    if (anchorIndex === null) return [targetIndex]
    const a = visibleOrder.indexOf(anchorIndex)
    const b = visibleOrder.indexOf(targetIndex)
    if (a < 0 || b < 0) return [targetIndex]
    const lo = Math.min(a, b)
    const hi = Math.max(a, b)
    return visibleOrder.slice(lo, hi + 1)
}

/**
 * Toggle single selection or Shift+click range selection across `visibleOrder`.
 */
export function toggleSelection(
    selected: ReadonlySet<number>,
    visibleOrder: readonly number[],
    targetIndex: number,
    options: { shiftKey?: boolean; anchorIndex: number | null },
): { selected: Set<number>; anchorIndex: number } {
    const next = new Set(selected)
    if (
        options.shiftKey
        && options.anchorIndex !== null
        && visibleOrder.includes(options.anchorIndex)
        && visibleOrder.includes(targetIndex)
    ) {
        const range = computeRangeSelection(visibleOrder, options.anchorIndex, targetIndex)
        const shouldSelect = !selected.has(targetIndex)
        for (const idx of range) {
            if (shouldSelect) next.add(idx)
            else next.delete(idx)
        }
        return { selected: next, anchorIndex: options.anchorIndex }
    }

    if (next.has(targetIndex)) next.delete(targetIndex)
    else next.add(targetIndex)
    return { selected: next, anchorIndex: targetIndex }
}

/**
 * Select all visible items in a folder group, or deselect them all if already
 * completely selected.
 */
export function toggleFolderSelection(
    selected: ReadonlySet<number>,
    folderVisibleIndexes: readonly number[],
): Set<number> {
    const next = new Set(selected)
    if (folderVisibleIndexes.length === 0) return next
    const allSelected = folderVisibleIndexes.every((idx) => next.has(idx))
    for (const idx of folderVisibleIndexes) {
        if (allSelected) next.delete(idx)
        else next.add(idx)
    }
    return next
}

/**
 * Flips selection state only for currently visible items (keeping any hidden
 * selections in other folders/filters untouched).
 */
export function invertVisibleSelection(
    selected: ReadonlySet<number>,
    visibleOrder: readonly number[],
): Set<number> {
    const next = new Set(selected)
    for (const idx of visibleOrder) {
        if (next.has(idx)) next.delete(idx)
        else next.add(idx)
    }
    return next
}

/**
 * Builds complete `FolderedList` placements moving every selected index to
 * `targetFolderId` (preserving relative order of both moved and unmoved items).
 */
export function buildBulkMovePlacements(
    groups: readonly FolderGroup[],
    selectedIndices: ReadonlySet<number>,
    targetFolderId: string | undefined,
): OrganizerItemPlacement[] {
    const moved: OrganizerItemPlacement[] = []
    for (const group of groups) {
        for (const index of group.indexes) {
            if (selectedIndices.has(index)) {
                moved.push({ index, folderId: targetFolderId })
            }
        }
    }

    const out: OrganizerItemPlacement[] = []
    let inserted = false
    for (const group of groups) {
        const groupFolderId = group.folder?.id
        for (const index of group.indexes) {
            if (!selectedIndices.has(index)) {
                out.push({ index, folderId: groupFolderId })
            }
        }
        if (!inserted && groupFolderId === targetFolderId) {
            out.push(...moved)
            inserted = true
        }
    }
    if (!inserted) {
        out.push(...moved)
    }
    return out
}

/**
 * Computes the post-delete preset array while guaranteeing at least one preset
 * remains.
 */
export function computeBulkDeleteResult(
    presets: readonly botPreset[],
    activeIndex: number,
    selectedIndices: ReadonlySet<number>,
): BulkDeleteResult {
    const validSelected = new Set<number>()
    for (const idx of selectedIndices) {
        if (Number.isInteger(idx) && idx >= 0 && idx < presets.length) {
            validSelected.add(idx)
        }
    }
    if (validSelected.size === 0) {
        return { ok: false, reason: 'empty-selection' }
    }
    if (validSelected.size >= presets.length) {
        return { ok: false, reason: 'would-delete-all' }
    }

    const nextPresets: botPreset[] = []
    const removedIds: string[] = []
    for (let i = 0; i < presets.length; i++) {
        if (validSelected.has(i)) {
            const id = presets[i]?.id
            if (id) removedIds.push(id)
        } else {
            nextPresets.push(presets[i])
        }
    }

    return {
        ok: true,
        nextPresets,
        removedCount: validSelected.size,
        removingActive: validSelected.has(activeIndex),
        removedIds,
    }
}

/**
 * Sanitizes a single path segment (folder name or preset name) for portable
 * cross-platform ZIP archives (Windows/macOS/Linux safe).
 */
export function sanitizeZipSegment(raw: string | undefined, fallback: string): string {
    const pre = (raw ?? '')
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .replace(/[<>:"/\\|?*]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^\.+/, '')
        .replace(/[. ]+$/, '')
    // Slice by Unicode code points so surrogate pairs (e.g. emoji) are never split.
    const cleaned = Array.from(pre)
        .slice(0, 80)
        .join('')
        .trim()
        .replace(/[. ]+$/, '')

    if (!cleaned) return fallback
    if (WINDOWS_RESERVED_NAMES.test(cleaned)) return `_${cleaned}`
    return cleaned
}

/**
 * Builds collision-free ZIP entry paths (`<folder>/<name>_preset.risup` or
 * `<name>_preset.risup`) for selected prompt presets. Deduplication is
 * locale-independent and case-insensitive so Windows/macOS unzipping never
 * overwrites entries or collides a root file with a folder name.
 */
export function buildPresetZipEntries(
    presets: readonly botPreset[],
    folders: readonly PromptPresetFolder[],
    selectedIndices: Iterable<number>,
): PresetZipEntry[] {
    const folderNameById = new Map<string, string>()
    const usedFolderSegments = new Map<string, string>()
    for (const folder of folders) {
        if (!folder) continue
        const baseSeg = sanitizeZipSegment(folder.name, 'folder')
        let seg = baseSeg
        let suffix = 2
        while (usedFolderSegments.has(seg.toLowerCase())) {
            seg = `${baseSeg} (${suffix++})`
        }
        usedFolderSegments.set(seg.toLowerCase(), folder.id)
        folderNameById.set(folder.id, seg)
    }

    const sortedUnique = Array.from(
        new Set(
            Array.from(selectedIndices).filter(
                (i) => Number.isInteger(i) && i >= 0 && i < presets.length,
            ),
        ),
    ).sort((a, b) => a - b)

    const usedPaths = new Set<string>()
    const entries: PresetZipEntry[] = []

    for (const index of sortedUnique) {
        const preset = presets[index]
        if (!preset) continue
        const folderSeg = preset.folderId ? folderNameById.get(preset.folderId) : undefined
        const prefix = folderSeg ? `${folderSeg}/` : ''
        const baseName = sanitizeZipSegment(preset.name, `preset-${index + 1}`)

        let candidate = `${prefix}${baseName}_preset.risup`
        let n = 2
        while (
            usedPaths.has(candidate.toLowerCase())
            || (!prefix && usedFolderSegments.has(candidate.toLowerCase()))
        ) {
            candidate = `${prefix}${baseName} (${n++})_preset.risup`
        }
        usedPaths.add(candidate.toLowerCase())
        entries.push({ index, zipPath: candidate })
    }

    return entries
}

export function formatBackupZipFilename(now: Date = new Date()): string {
    const pad = (v: number) => String(v).padStart(2, '0')
    const y = now.getFullYear()
    const m = pad(now.getMonth() + 1)
    const d = pad(now.getDate())
    const hh = pad(now.getHours())
    const mm = pad(now.getMinutes())
    const ss = pad(now.getSeconds())
    return `risu-prompt-presets-${y}${m}${d}-${hh}${mm}${ss}.zip`
}
