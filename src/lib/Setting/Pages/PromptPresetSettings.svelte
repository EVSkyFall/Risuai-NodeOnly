<script lang="ts">
    import SettingPage from "src/lib/UI/GUI/SettingPage.svelte";
    import SettingTabs from "src/lib/UI/GUI/SettingTabs.svelte";
    import ShAlert from "src/lib/UI/GUI/ShAlert.svelte";
    import ShBadge from "src/lib/UI/GUI/ShBadge.svelte";
    import ShButton from "src/lib/UI/GUI/ShButton.svelte";
    import SettingRenderer from "../SettingRenderer.svelte";
    import FolderedList, { type FolderedItemPlacement } from "src/lib/UI/FolderedList.svelte";
    import {
        ArrowLeftIcon,
        CopyCheck,
        Download,
        FolderInput,
        GitCompare,
        HardDriveUploadIcon,
        InfoIcon,
        ListChecks,
        PlusIcon,
        Trash2,
    } from "@lucide/svelte";
    import PromptDiffModal from "src/lib/Others/PromptDiffModal.svelte";
    import { untrack } from "svelte";
    import { tooltip } from "src/ts/gui/tooltip";
    import { language } from "src/lang";
    import { alertConfirm, alertInput, alertSelect, doingAlert, notifyError, notifyInfo, notifySuccess } from "src/ts/alert";
    import { DBState, PromptPresetEditorOpen, PromptPresetSubmenuIndex } from "src/ts/stores.svelte";
    import {
        changeToPreset,
        copyPreset,
        downloadPreset,
        exportPresetsAsZip,
        getActiveBotPreset,
        importPreset,
        saveCurrentPreset,
        withStableActivePreset,
    } from "src/ts/storage/database.svelte";
    import { prebuiltPresets } from "src/ts/process/templates/templates";
    import { requestImmediateSave } from "src/ts/globalApi.svelte";
    import { groupByFolder, type FolderGroup } from "src/ts/folders";
    import {
        applyOrganizerView,
        buildBulkMovePlacements,
        computeBulkDeleteResult,
        findDuplicateNameIndices,
        findExactDuplicateGroups,
        findExactDuplicateIndices,
        findExactDuplicateIndicesFromGroups,
        findRedundantExactDuplicateIndicesFromGroups,
        invertVisibleSelection,
        toggleFolderSelection,
        toggleSelection,
        type PromptPresetFilter,
        type PromptPresetSort,
    } from "src/ts/preset/promptPresetOrganizer";
    import { v4 as uuidv4 } from "uuid";
    import { get } from "svelte/store";
    import {
        promptPresetBasicInfoItems,
        promptPresetPromptItems,
        promptPresetParameterItems,
        promptPresetAdvancedItems,
    } from "src/ts/setting/promptPresetSettingsData.svelte";

    // The page opens on the list; tapping a preset activates it and switches
    // to the editor. The editor still edits the DB top-level preset fields
    // via the setting schema exactly as before — only the shell changed.
    // A settings-search deep link asks for the editor directly; it stays on the
    // list when the active index has no preset, so tapping one recovers it.
    let view = $state<'list' | 'edit'>(get(PromptPresetEditorOpen) && getActiveBotPreset() ? 'edit' : 'list')
    PromptPresetEditorOpen.set(false)

    const presets = $derived(DBState.db.botPresets ?? [])
    const folders = $derived(DBState.db.promptPresetFolders ?? [])

    // Organizer / bulk-selection state.
    let selectionMode = $state(false)
    let selectedIndices = $state<Set<number>>(new Set())
    let selectionAnchor = $state<number | null>(null)
    let filter = $state<PromptPresetFilter>('all')
    let sort = $state<PromptPresetSort>('manual')
    let searchQuery = $state('')
    let exportingZip = $state(false)
    let exactScanVersion = $state(0)
    let prefetchedExact = $state<{
        presetsRef: unknown
        length: number
        version: number
        set: Set<number>
    } | null>(null)

    const folderIdSet = $derived(new Set(folders.map((f) => f.id)))
    const uncategorizedCount = $derived.by(() => {
        let count = 0
        for (const p of presets) {
            if (!p?.folderId || !folderIdSet.has(p.folderId)) count++
        }
        return count
    })
    const duplicateNameSet = $derived(findDuplicateNameIndices(presets))
    // Content hashing is computed lazily only when the identical-content filter
    // is active, and runs inside `untrack` so 400+ presets do not subscribe to
    // tens of thousands of deep Svelte `$state` proxy fields.
    const exactDuplicateSet = $derived.by(() => {
        if (filter !== 'exact-duplicates') return null
        const list = presets
        const len = list.length
        const ver = exactScanVersion
        if (
            prefetchedExact
            && prefetchedExact.presetsRef === list
            && prefetchedExact.length === len
            && prefetchedExact.version === ver
        ) {
            return prefetchedExact.set
        }
        return untrack(() => findExactDuplicateIndices(list))
    })

    function clearSelection() {
        selectedIndices = new Set()
        selectionAnchor = null
    }

    function countSelectedStats(visibleIndexes: readonly number[]): { validCount: number; hiddenCount: number } {
        const visibleSet = new Set(visibleIndexes)
        let validCount = 0
        let hiddenCount = 0
        for (const idx of selectedIndices) {
            if (Number.isInteger(idx) && idx >= 0 && idx < presets.length) {
                validCount++
                if (!visibleSet.has(idx)) hiddenCount++
            }
        }
        return { validCount, hiddenCount }
    }

    function invalidateExactDuplicateScan() {
        prefetchedExact = null
        exactScanVersion++
    }

    function activateExactDuplicatesFilter() {
        saveCurrentPreset()
        invalidateExactDuplicateScan()
        filter = 'exact-duplicates'
    }

    function toggleSelectionMode() {
        selectionMode = !selectionMode
        clearSelection()
        closeDiff()
    }

    function handleToggleSelect(index: number, shiftKey: boolean, visibleOrder: number[]) {
        const res = toggleSelection(selectedIndices, visibleOrder, index, {
            shiftKey,
            anchorIndex: selectionAnchor,
        })
        selectedIndices = res.selected
        selectionAnchor = res.anchorIndex
    }

    function handleToggleFolderSelect(folderVisibleIndexes: number[]) {
        selectedIndices = toggleFolderSelection(selectedIndices, folderVisibleIndexes)
        selectionAnchor = null
    }

    function selectAllVisible(visibleIndexes: number[]) {
        const next = new Set(selectedIndices)
        for (const idx of visibleIndexes) next.add(idx)
        selectedIndices = next
        selectionAnchor = null
    }

    function invertVisible(visibleIndexes: number[]) {
        selectedIndices = invertVisibleSelection(selectedIndices, visibleIndexes)
        selectionAnchor = null
    }

    function selectRedundantDuplicates(expandFolders: (folderKeys: Iterable<string>) => void) {
        saveCurrentPreset()
        const curPresets = DBState.db.botPresets ?? []
        const q = searchQuery.trim().toLocaleLowerCase()
        let candidates: Set<number> | undefined
        if (q.length > 0) {
            candidates = new Set<number>()
            curPresets.forEach((p, idx) => {
                if ((p?.name ?? '').toLocaleLowerCase().includes(q)) candidates!.add(idx)
            })
        }
        const groups = untrack(() => findExactDuplicateGroups(curPresets))
        const redundant = findRedundantExactDuplicateIndicesFromGroups(
            groups,
            DBState.db.botPresetsId,
            candidates,
        )
        if (redundant.size === 0) {
            notifyInfo(language.presetNoDuplicateCopies)
            return
        }
        const allExact = findExactDuplicateIndicesFromGroups(groups)
        exactScanVersion++
        prefetchedExact = {
            presetsRef: curPresets,
            length: curPresets.length,
            version: exactScanVersion,
            set: allExact,
        }
        filter = 'exact-duplicates'
        if (q.length === 0) {
            const folderKeys = new Set<string>()
            for (const idx of allExact) {
                const fid = curPresets[idx]?.folderId
                folderKeys.add(fid && folderIdSet.has(fid) ? fid : '')
            }
            expandFolders(folderKeys)
        }
        selectedIndices = redundant
        selectionAnchor = null
        notifyInfo(language.presetSelectedDuplicateCopies(redundant.size))
    }

    function transformOrganizerGroups(groups: FolderGroup[], query: string): FolderGroup[] {
        return applyOrganizerView(groups, presets, {
            search: query,
            filter,
            sort,
            duplicateNameSet,
            exactDuplicateSet: exactDuplicateSet ?? undefined,
        })
    }

    // Re-resolve selected indices against the live `botPresets` array by object
    // identity / id after async confirmation dialogs so concurrent background
    // syncs can never shift deletion or move targets.
    function snapshotSelectedRefs(): { refs: Set<object>; ids: Set<string> } {
        const refs = new Set<object>()
        const ids = new Set<string>()
        for (const idx of selectedIndices) {
            const p = DBState.db.botPresets[idx]
            if (!p) continue
            refs.add(p)
            if (p.id) ids.add(p.id)
        }
        return { refs, ids }
    }

    function resolveLiveSelectedIndices(snap: { refs: Set<object>; ids: Set<string> }): Set<number> {
        const live = new Set<number>()
        DBState.db.botPresets.forEach((p, idx) => {
            if (!p) return
            if (snap.refs.has(p) || (p.id && snap.ids.has(p.id))) {
                live.add(idx)
            }
        })
        return live
    }

    async function bulkBackupZip() {
        if (selectedIndices.size === 0 || exportingZip) return
        exportingZip = true
        try {
            const { count } = await exportPresetsAsZip([...selectedIndices])
            if (count > 0) {
                notifySuccess(language.presetBulkBackupDone(count))
            }
        } catch (err) {
            notifyError(err instanceof Error ? err.message : String(err))
        } finally {
            exportingZip = false
        }
    }

    async function bulkMoveToFolder(visibleIndexes: readonly number[]) {
        if (selectedIndices.size === 0 || exportingZip) return
        const { validCount, hiddenCount } = countSelectedStats(visibleIndexes)
        if (validCount === 0) {
            clearSelection()
            return
        }
        const snap = snapshotSelectedRefs()
        const currentFolders = [...folders]
        const options = [
            ...currentFolders.map((f) => f.name),
            language.folderUncategorized,
            language.presetBulkMoveNewFolder,
            language.cancel,
        ]
        const sel = parseInt(await alertSelect(options, language.presetBulkMovePrompt(validCount, hiddenCount)))
        if (Number.isNaN(sel) || sel < 0 || sel >= options.length - 1) return

        let targetFolderId: string | undefined
        let newFolderName: string | null = null

        if (sel < currentFolders.length) {
            targetFolderId = currentFolders[sel].id
        } else if (sel === currentFolders.length) {
            targetFolderId = undefined
        } else {
            const name = (await alertInput(language.folderNameInput))?.trim()
            if (!name) return
            targetFolderId = uuidv4()
            newFolderName = name
        }

        // Flush unsaved active edits / recover missing active preset BEFORE
        // resolving indices and building placements so array lengths stay aligned.
        saveCurrentPreset()
        const liveSelected = resolveLiveSelectedIndices(snap)
        if (liveSelected.size === 0) {
            clearSelection()
            return
        }

        const existingFolders = DBState.db.promptPresetFolders ?? []
        if (newFolderName === null && targetFolderId !== undefined) {
            if (!existingFolders.some((f) => f.id === targetFolderId)) {
                notifyError(language.presetBulkTargetFolderMissing)
                return
            }
        }

        const nextFolders = newFolderName !== null && targetFolderId !== undefined
            ? [...existingFolders, { id: targetFolderId, name: newFolderName }]
            : existingFolders
        const liveGroups = groupByFolder(
            DBState.db.botPresets.map((p) => p.folderId),
            nextFolders,
        )
        const placements = buildBulkMovePlacements(liveGroups, liveSelected, targetFolderId)
        if (newFolderName !== null) {
            DBState.db.promptPresetFolders = nextFolders
        }
        if (applyPlacements(placements)) {
            notifySuccess(language.presetBulkMoved(liveSelected.size))
        }
    }

    async function bulkDeleteSelected() {
        if (selectedIndices.size === 0 || exportingZip) return
        const previewCheck = computeBulkDeleteResult(presets, DBState.db.botPresetsId, selectedIndices)
        if ('reason' in previewCheck) {
            if (previewCheck.reason === 'would-delete-all') {
                notifyError(language.presetBulkCannotDeleteAll)
            } else {
                clearSelection()
            }
            return
        }

        const sortedSelected = [...selectedIndices]
            .filter((i) => Number.isInteger(i) && i >= 0 && i < presets.length)
            .sort((a, b) => a - b)
        const previewLines = sortedSelected
            .slice(0, 5)
            .map((i) => `• ${presets[i]?.name || language.presetUnnamed(i + 1)}`)
        if (sortedSelected.length > 5) {
            previewLines.push(`… (+${sortedSelected.length - 5})`)
        }
        const snap = snapshotSelectedRefs()
        const confirmed = await alertConfirm(
            language.presetBulkDeleteConfirm(
                previewCheck.removedCount,
                previewLines.join('\n'),
                previewCheck.removingActive,
            ),
        )
        if (!confirmed) return

        // Flush in-flight top-level edits into the active preset before mutating.
        saveCurrentPreset()
        const liveSelected = resolveLiveSelectedIndices(snap)
        const result = computeBulkDeleteResult(DBState.db.botPresets, DBState.db.botPresetsId, liveSelected)
        if ('reason' in result) {
            if (result.reason === 'would-delete-all') {
                notifyError(language.presetBulkCannotDeleteAll)
            }
            clearSelection()
            return
        }

        withStableActivePreset(() => {
            DBState.db.botPresets = result.nextPresets
        })
        if (result.removingActive) changeToPreset(0, false)
        invalidateExactDuplicateScan()
        closeDiff()
        clearSelection()
        notifySuccess(language.presetBulkDeleted(result.removedCount))
        void requestImmediateSave()
    }

    function handleWindowKeydown(e: KeyboardEvent) {
        if (e.isComposing || e.key !== 'Escape' || !selectionMode || view !== 'list' || showDiffModal || e.defaultPrevented) {
            return
        }
        const activeEl = document.activeElement as HTMLElement | null
        if (
            activeEl
            && (activeEl.tagName === 'INPUT'
                || activeEl.tagName === 'TEXTAREA'
                || activeEl.tagName === 'SELECT'
                || activeEl.isContentEditable)
        ) {
            return
        }
        if (doingAlert() || document.querySelector('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')) {
            return
        }
        // Intercept in capture phase so global document `hotkey.ts` does not close Settings.
        e.preventDefault()
        e.stopPropagation()
        selectionMode = false
        clearSelection()
        closeDiff()
    }

    function openEditor(index: number) {
        selectionMode = false
        clearSelection()
        changeToPreset(index)
        view = 'edit'
    }

    function backToList() {
        saveCurrentPreset()
        invalidateExactDuplicateScan()
        view = 'list'
    }

    /** Rebuilds `db.botPresets` from the list's reported order/folder membership. */
    function applyPlacements(placements: FolderedItemPlacement[]): boolean {
        saveCurrentPreset()
        const cur = DBState.db.botPresets
        const seen = new Set<number>()
        const fullPlacements: FolderedItemPlacement[] = []
        for (const p of placements) {
            if (!Number.isInteger(p.index) || p.index < 0 || p.index >= cur.length || seen.has(p.index)) {
                return false
            }
            seen.add(p.index)
            fullPlacements.push(p)
        }
        // If `saveCurrentPreset()` recovered an out-of-range active preset by
        // appending it to `cur`, retain that newly recovered preset at the end
        // rather than silently discarding the user's move.
        for (let i = 0; i < cur.length; i++) {
            if (!seen.has(i)) {
                fullPlacements.push({ index: i, folderId: cur[i]?.folderId })
            }
        }
        if (fullPlacements.length !== cur.length) return false
        const next = fullPlacements.map(({ index, folderId }) => ({ ...cur[index], folderId }))
        withStableActivePreset(() => {
            DBState.db.botPresets = next
        })
        invalidateExactDuplicateScan()
        clearSelection()
        closeDiff()
        void requestImmediateSave()
        return true
    }

    function createPreset() {
        saveCurrentPreset()
        const newPreset = safeStructuredClone(prebuiltPresets.OAI2)
        newPreset.id = uuidv4()
        newPreset.name = 'New Preset'
        DBState.db.botPresets = [...DBState.db.botPresets, newPreset]
        invalidateExactDuplicateScan()
        openEditor(DBState.db.botPresets.length - 1)
        void requestImmediateSave()
    }

    async function importPresetFile() {
        saveCurrentPreset()
        const before = DBState.db.botPresets.length
        await importPreset()
        if (DBState.db.botPresets.length > before) {
            changeToPreset(DBState.db.botPresets.length - 1)
            invalidateExactDuplicateScan()
            clearSelection()
            notifySuccess(language.presetImported)
        }
        void requestImmediateSave()
    }

    function duplicatePreset(index: number) {
        const before = DBState.db.botPresets.length
        copyPreset(index)
        if (DBState.db.botPresets.length > before) {
            changeToPreset(DBState.db.botPresets.length - 1)
            invalidateExactDuplicateScan()
            clearSelection()
            notifySuccess(language.presetDuplicated)
        }
        void requestImmediateSave()
    }

    function exportPreset(index: number) {
        downloadPreset(index, 'risupreset')
        notifySuccess(language.presetExported)
    }

    async function deletePreset(index: number) {
        const preset = DBState.db.botPresets[index]
        if (!preset) return
        if (DBState.db.botPresets.length === 1) {
            notifyError(language.errors.onlyOnePreset)
            return
        }
        if (!await alertConfirm(`${language.removeConfirm}${preset.name}`)) return
        // Flush in-flight top-level edits into the active preset before mutating the array.
        saveCurrentPreset()
        const removingActive = index === DBState.db.botPresetsId
        withStableActivePreset(() => {
            DBState.db.botPresets = DBState.db.botPresets.filter((_, i) => i !== index)
        })
        if (removingActive) changeToPreset(0, false)
        invalidateExactDuplicateScan()
        clearSelection()
        closeDiff()
        notifySuccess(language.presetDeleted)
        void requestImmediateSave()
    }

    // Prompt diff (display.showPromptComparison): pick two presets with the
    // compare icon to open the diff modal. Same flow as the sidebar picker.
    let showDiffModal = $state(false)
    let selectedDiffPreset = $state<number | null>(null)
    let firstPresetId = $state<number | null>(null)
    let secondPresetId = $state<number | null>(null)

    function handleDiffMode(index: number) {
        if (selectedDiffPreset === index) {
            selectedDiffPreset = null
            firstPresetId = null
            secondPresetId = null
            return
        }
        selectedDiffPreset = index
        if (firstPresetId === null) {
            firstPresetId = index
            secondPresetId = null
            return
        }
        secondPresetId = index
        selectedDiffPreset = null
        showDiffModal = true
    }

    function closeDiff() {
        showDiffModal = false
        firstPresetId = null
        secondPresetId = null
        selectedDiffPreset = null
    }
</script>

<svelte:window onkeydowncapture={handleWindowKeydown} />

{#if view === 'list'}
<SettingPage title={language.promptPresetMenu}>
    <FolderedList
        {folders}
        itemFolderIds={presets.map(p => p.folderId)}
        itemSearchTexts={presets.map(p => p.name ?? '')}
        selectedIndex={DBState.db.botPresetsId}
        storageKey="risu-prompt-preset-folders-collapsed"
        bind:searchQuery
        {selectionMode}
        {selectedIndices}
        disableDrag={filter !== 'all' || sort !== 'manual'}
        transformGroups={transformOrganizerGroups}
        showExpandCollapseAll={true}
        onToggleSelect={handleToggleSelect}
        onToggleFolderSelect={handleToggleFolderSelect}
        onSelect={openEditor}
        onItemsChange={applyPlacements}
        onFoldersChange={(next) => { DBState.db.promptPresetFolders = next; void requestImmediateSave() }}
        onDuplicate={duplicatePreset}
        onExport={exportPreset}
        onDelete={deletePreset}
    >
        {#snippet actions()}
            <ShButton size="sm" onclick={createPreset}><PlusIcon />{language.presetNew}</ShButton>
            <ShButton size="sm" variant="outline" onclick={importPresetFile}><HardDriveUploadIcon />{language.presetImport}</ShButton>
            <ShButton
                size="sm"
                variant={selectionMode ? 'primary' : 'outline'}
                onclick={toggleSelectionMode}
            >
                <ListChecks />
                <span>{selectionMode ? language.presetOrganizeDone : language.presetOrganize}</span>
            </ShButton>
            <ShBadge size="sm" variant="secondary" className="tabular-nums">{presets.length}</ShBadge>
        {/snippet}
        {#snippet controls({ visibleIndexes, expandFolders })}
            {@const selStats = selectionMode ? countSelectedStats(visibleIndexes) : { validCount: 0, hiddenCount: 0 }}
            <!-- Filter pills + natural version sort -->
            <div class="flex flex-wrap items-center gap-1.5">
                <ShButton
                    size="xs"
                    variant={filter === 'all' ? 'primary' : 'outline'}
                    onclick={() => { filter = 'all' }}
                >
                    {language.presetFilterAll} ({presets.length})
                </ShButton>
                <ShButton
                    size="xs"
                    variant={filter === 'uncategorized' ? 'primary' : 'outline'}
                    onclick={() => { filter = 'uncategorized' }}
                >
                    {language.folderUncategorized} ({uncategorizedCount})
                </ShButton>
                <ShButton
                    size="xs"
                    variant={filter === 'duplicate-names' ? 'primary' : duplicateNameSet.size > 0 ? 'warning' : 'outline'}
                    onclick={() => { filter = 'duplicate-names' }}
                >
                    {language.presetFilterDuplicateNames} ({duplicateNameSet.size})
                </ShButton>
                <ShButton
                    size="xs"
                    variant={filter === 'exact-duplicates' ? 'primary' : 'outline'}
                    onclick={activateExactDuplicatesFilter}
                >
                    {language.presetFilterExactDuplicates}{exactDuplicateSet !== null ? ` (${exactDuplicateSet.size})` : ''}
                </ShButton>
                <div class="grow"></div>
                <select
                    aria-label={language.presetSortLabel}
                    bind:value={sort}
                    class="h-7 rounded-md border border-darkborderc bg-darkbg px-2 text-xs text-textcolor focus:outline-none focus:ring-1 focus:ring-primary"
                >
                    <option value="manual">{language.presetSortManual}</option>
                    <option value="name-asc">{language.presetSortNameAsc}</option>
                    <option value="name-desc">{language.presetSortNameDesc}</option>
                </select>
            </div>

            {#if selectionMode}
                <div class="sticky top-0 z-10 flex flex-col gap-1.5 rounded-md border border-primary/40 bg-darkbg/95 p-2 shadow-sm backdrop-blur-xs">
                    <div class="flex flex-wrap items-center gap-1.5">
                        <ShBadge size="sm" variant={selStats.validCount > 0 ? 'info' : 'secondary'} className="tabular-nums">
                            {language.presetBulkSelected(selStats.validCount)}{selStats.hiddenCount > 0 ? ` ${language.presetBulkSelectedHidden(selStats.hiddenCount)}` : ''}
                        </ShBadge>
                        <ShButton
                            size="xs"
                            variant="outline"
                            disabled={visibleIndexes.length === 0 || exportingZip}
                            onclick={() => selectAllVisible(visibleIndexes)}
                        >
                            {language.presetSelectVisible} ({visibleIndexes.length})
                        </ShButton>
                        <ShButton
                            size="xs"
                            variant="outline"
                            disabled={visibleIndexes.length === 0 || exportingZip}
                            onclick={() => invertVisible(visibleIndexes)}
                        >
                            {language.presetInvertSelection}
                        </ShButton>
                        <ShButton
                            size="xs"
                            variant="outline"
                            disabled={exportingZip}
                            onclick={() => selectRedundantDuplicates(expandFolders)}
                        >
                            <CopyCheck />
                            <span>{language.presetSelectDuplicateCopies}</span>
                        </ShButton>
                        <ShButton
                            size="xs"
                            variant="ghost"
                            disabled={selStats.validCount === 0 || exportingZip}
                            onclick={clearSelection}
                        >
                            {language.presetClearSelection}
                        </ShButton>
                        <span class="hidden sm:inline text-xs text-textcolor2 ml-auto">{language.presetShiftRangeHint}</span>
                    </div>
                    <div class="flex flex-wrap items-center gap-1.5">
                        <ShButton
                            size="sm"
                            variant="outline"
                            disabled={selStats.validCount === 0 || exportingZip}
                            onclick={bulkBackupZip}
                        >
                            <Download />
                            <span>{exportingZip ? language.presetBulkBackupWorking : language.presetBulkBackupZip}</span>
                        </ShButton>
                        <ShButton
                            size="sm"
                            variant="outline"
                            disabled={selStats.validCount === 0 || exportingZip}
                            onclick={() => bulkMoveToFolder(visibleIndexes)}
                        >
                            <FolderInput />
                            <span>{language.presetBulkMoveTo}</span>
                        </ShButton>
                        <ShButton
                            size="sm"
                            variant="destructive"
                            disabled={selStats.validCount === 0 || exportingZip}
                            onclick={bulkDeleteSelected}
                        >
                            <Trash2 />
                            <span>{language.presetBulkDelete}</span>
                        </ShButton>
                    </div>
                </div>
            {/if}
        {/snippet}
        {#snippet itemContent(index)}
            {@const preset = presets[index]}
            {#if preset.image}
                <img src={preset.image} alt="" class="h-8 w-8 shrink-0 rounded-md object-cover" decoding="async"/>
            {:else}
                <div class="h-8 w-8 shrink-0 rounded-md bg-textcolor2/30"></div>
            {/if}
            <span class="min-w-0 grow truncate">{preset.name}</span>
            {#if index === DBState.db.botPresetsId}
                <ShBadge size="xs" variant="info">{language.presetActiveBadge}</ShBadge>
            {/if}
            {#if filter === 'duplicate-names'}
                <ShBadge size="xs" variant="warning">{language.presetDuplicateBadge}</ShBadge>
            {:else if filter === 'exact-duplicates'}
                <ShBadge size="xs" variant="attention">{language.presetIdenticalBadge}</ShBadge>
            {/if}
            {#if DBState.db.showPromptComparison && !selectionMode}
                <button class="no-sort shrink-0 p-1 rounded {selectedDiffPreset === index ? 'text-green-500' : 'text-textcolor2 hover:text-primary'}"
                    aria-label="compare" use:tooltip={language.showPromptComparison}
                    onclick={(e) => { e.stopPropagation(); handleDiffMode(index) }}>
                    <GitCompare size={16}/>
                </button>
            {/if}
        {/snippet}
    </FolderedList>
</SettingPage>
{#if showDiffModal && firstPresetId !== null && secondPresetId !== null}
    <!-- The modal is `absolute inset-0`; anchor it to the viewport, not the settings panel. -->
    <div class="fixed inset-0 z-50">
        <PromptDiffModal {firstPresetId} {secondPresetId} onClose={closeDiff} />
    </div>
{/if}
{:else}
<div class="flex items-center gap-2 mt-2 mb-2">
    <ShButton size="sm" variant="ghost" onclick={backToList}><ArrowLeftIcon />{language.backToList}</ShButton>
    <span class="text-sm text-textcolor2 truncate">{DBState.db.botPresets?.[DBState.db.botPresetsId]?.name ?? '—'}</span>
</div>
<SettingTabs
    tabs={[
        { label: language.basicInfo, value: 0 },
        { label: language.prompt, value: 1 },
        { label: language.parameters, value: 2 },
        { label: language.advancedSettings, value: 3 },
    ]}
    bind:selected={$PromptPresetSubmenuIndex}
/>

{#if $PromptPresetSubmenuIndex === 0}
    <SettingRenderer items={promptPresetBasicInfoItems} layout="row" />
{:else if $PromptPresetSubmenuIndex === 1}
    <SettingRenderer items={promptPresetPromptItems} layout="row" />
{:else if $PromptPresetSubmenuIndex === 2}
    <ShAlert className="mt-4 mb-2">
        {#snippet icon()}<InfoIcon />{/snippet}
        {language.promptPresetParamScopeDesc}
    </ShAlert>
    <SettingRenderer items={promptPresetParameterItems} layout="block" />
{:else if $PromptPresetSubmenuIndex === 3}
    <SettingRenderer items={promptPresetAdvancedItems} layout="row" />
{/if}
{/if}
