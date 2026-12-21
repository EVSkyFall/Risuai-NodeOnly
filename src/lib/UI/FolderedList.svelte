<script lang="ts">
    // Management list with collapsible folders. Items and folders are both
    // reorderable via Sortable (same pattern as SideChatList's chat folders:
    // one Sortable container per folder sharing a group, plus one for the
    // folder wrappers). Every drag action also has a menu equivalent so touch
    // users are never stuck.
    //
    // The parent owns the data. After any drag/menu action this component
    // reports the full new item order + folder membership via `onItemsChange`
    // and the folder array via `onFoldersChange`.
    import type { Snippet } from "svelte";
    import { ChevronDownIcon, ChevronRightIcon, ChevronsDownUp, ChevronsUpDown, EllipsisVerticalIcon, FolderIcon, FolderPlusIcon, Square, SquareCheck, SquareMinus } from "@lucide/svelte";
    import type { SortableEvent } from "sortablejs";
    import { v4 as uuidv4 } from "uuid";
    import { language } from "src/lang";
    import { alertConfirm, alertInput, alertSelect } from "src/ts/alert";
    import { tooltip } from "src/ts/gui/tooltip";
    import ShSearchInput from "./GUI/ShSearchInput.svelte";
    import { filterFolderGroups, groupByFolder, type FolderGroup } from "src/ts/folders";
    import type { PromptPresetFolder } from "src/ts/storage/database.svelte";
    import ShSortableList from "./GUI/ShSortableList.svelte";
    import ShButton from "./GUI/ShButton.svelte";
    import ShDropdownMenu from "./GUI/ShDropdownMenu.svelte";
    import ShDropdownMenuTrigger from "./GUI/ShDropdownMenuTrigger.svelte";
    import ShDropdownMenuContent from "./GUI/ShDropdownMenuContent.svelte";
    import ShDropdownMenuItem from "./GUI/ShDropdownMenuItem.svelte";
    import ShDropdownMenuSeparator from "./GUI/ShDropdownMenuSeparator.svelte";

    export interface FolderedItemPlacement {
        /** Index into the parent's current item array. */
        index: number
        folderId: string | undefined
    }

    interface Props {
        folders: PromptPresetFolder[];
        /** One entry per item, parallel to the parent's item array. */
        itemFolderIds: (string | undefined)[];
        /** Text used for the search filter, parallel to the item array. */
        itemSearchTexts: string[];
        selectedIndex?: number;
        searchPlaceholder?: string;
        /** localStorage key for remembering collapsed folders on this device. */
        storageKey?: string;
        onSelect: (index: number) => void;
        onItemsChange: (placements: FolderedItemPlacement[]) => void;
        onFoldersChange: (folders: PromptPresetFolder[]) => void;
        /** Optional per-item menu actions. Rendered only when provided. */
        onDuplicate?: (index: number) => void;
        onExport?: (index: number) => void;
        onDelete?: (index: number) => void;
        itemContent: Snippet<[number]>;
        /** Optional inline panel rendered under items for which `isExpanded` returns true.
         *  Unlike itemContent it sits outside the click/hover header, so it can hold inputs. */
        itemPanel?: Snippet<[number]>;
        isExpanded?: (index: number) => boolean;
        /** Extra menu entries per item, rendered before the destructive ones. */
        itemMenu?: Snippet<[number]>;
        /** Toolbar content shown top-left, opposite the "new folder" button. */
        actions?: Snippet;
        /** Optional bindable search query (defaults to internal state). */
        searchQuery?: string;
        /** Optional multi-select mode (opt-in; disables Sortable drag while on). */
        selectionMode?: boolean;
        selectedIndices?: ReadonlySet<number>;
        onToggleSelect?: (index: number, shiftKey: boolean, visibleOrder: number[]) => void;
        onToggleFolderSelect?: (folderVisibleIndexes: number[]) => void;
        /** Disable drag-and-drop externally (e.g. when a custom sort or filter is active). */
        disableDrag?: boolean;
        /** Custom group filter/sort hook overriding default `filterFolderGroups`. */
        transformGroups?: (groups: FolderGroup[], query: string) => FolderGroup[];
        /** Show expand-all / collapse-all toggle button in the top toolbar. */
        showExpandCollapseAll?: boolean;
        /** Optional controls rendered below the search input (e.g. filters, sort, bulk bar). */
        controls?: Snippet<[{
            visibleIndexes: number[];
            groups: FolderGroup[];
            expandAll: () => void;
            collapseAll: () => void;
            expandFolders: (folderKeys: Iterable<string>) => void;
        }]>;
    }

    let {
        folders,
        itemFolderIds,
        itemSearchTexts,
        selectedIndex = -1,
        searchPlaceholder = language.search,
        storageKey,
        onSelect,
        onItemsChange,
        onFoldersChange,
        onDuplicate,
        onExport,
        onDelete,
        itemContent,
        itemPanel,
        isExpanded = () => false,
        itemMenu,
        actions,
        searchQuery = $bindable(''),
        selectionMode = false,
        selectedIndices,
        onToggleSelect,
        onToggleFolderSelect,
        disableDrag = false,
        transformGroups,
        showExpandCollapseAll = false,
        controls,
    }: Props = $props();

    let rootEl: HTMLDivElement = $state();
    let collapsed = $state<Set<string>>(loadCollapsed());

    const groups = $derived(groupByFolder(itemFolderIds, folders));
    const query = $derived(searchQuery.trim());
    // Search auto-expands every matching group so results are never hidden
    // behind collapsed folders. Selection mode and custom filters/sorts still
    // allow folding folders freely, while disabling Sortable drag-and-drop.
    const collapseDisabled = $derived(query.length > 0);
    const dragDisabled = $derived(query.length > 0 || selectionMode || disableDrag);

    const visible = $derived(
        transformGroups
            ? transformGroups(groups, query)
            : filterFolderGroups(groups, itemSearchTexts, query),
    );

    // Flattened index order of items currently visible on screen (excluding
    // collapsed folders), matching exact top-to-bottom DOM order for Shift+click
    // range selection and "select visible".
    const expandedVisibleIndexes = $derived.by(() => {
        const out: number[] = [];
        for (const group of visible) {
            const key = group.folder?.id ?? '';
            const isCollapsed = !collapseDisabled && collapsed.has(key);
            if (!isCollapsed) {
                for (const idx of group.indexes) out.push(idx);
            }
        }
        return out;
    });

    const visibleCollapsibleKeys = $derived(visible.map(g => g.folder?.id ?? ''));
    const allCollapsed = $derived(
        visibleCollapsibleKeys.length > 0 && visibleCollapsibleKeys.every(k => collapsed.has(k)),
    );

    function loadCollapsed(): Set<string> {
        if (!storageKey) return new Set();
        try {
            const raw = localStorage.getItem(storageKey);
            return new Set(raw ? JSON.parse(raw) as string[] : []);
        } catch {
            return new Set();
        }
    }

    function persistCollapsed(next: Set<string>) {
        collapsed = next;
        if (storageKey) {
            try { localStorage.setItem(storageKey, JSON.stringify([...next])); } catch {}
        }
    }

    function toggleCollapsed(folderId: string) {
        if (collapseDisabled) return;
        const next = new Set(collapsed);
        if (next.has(folderId)) next.delete(folderId);
        else next.add(folderId);
        persistCollapsed(next);
    }

    function expandAll() {
        const next = new Set(collapsed);
        for (const key of visibleCollapsibleKeys) next.delete(key);
        persistCollapsed(next);
    }

    function collapseAll() {
        const next = new Set(collapsed);
        for (const key of visibleCollapsibleKeys) next.add(key);
        persistCollapsed(next);
    }

    function expandFolders(folderKeys: Iterable<string>) {
        let changed = false;
        const next = new Set(collapsed);
        for (const key of folderKeys) {
            if (next.delete(key)) changed = true;
        }
        if (changed) persistCollapsed(next);
    }

    function folderSelectionState(indexes: number[]): 'none' | 'some' | 'all' {
        if (!selectedIndices || indexes.length === 0) return 'none';
        let hit = 0;
        for (const idx of indexes) {
            if (selectedIndices.has(idx)) hit++;
        }
        if (hit === 0) return 'none';
        return hit === indexes.length ? 'all' : 'some';
    }

    /** Current placements as rendered in the DOM (source of truth right after a drop). */
    function placementsFromDom(): FolderedItemPlacement[] {
        const out: FolderedItemPlacement[] = [];
        rootEl.querySelectorAll<HTMLElement>('[data-folder-container]').forEach(container => {
            const folderId = container.dataset.folderContainer || undefined;
            // Items sit one level down inside the ShSortableList wrapper div.
            container.querySelectorAll<HTMLElement>('[data-sortable-key]').forEach(item => {
                out.push({ index: Number(item.dataset.sortableKey), folderId });
            });
        });
        return out;
    }

    /** Current placements from data (for menu-driven edits). */
    function placementsFromData(): FolderedItemPlacement[] {
        return groups.flatMap(group => group.indexes.map(index => ({ index, folderId: group.folder?.id })));
    }

    function onItemDrop(_orderedKeys: string[], _event: SortableEvent) {
        onItemsChange(placementsFromDom());
    }

    function onFolderDrop(orderedIds: string[]) {
        const byId = new Map(folders.map(folder => [folder.id, folder]));
        onFoldersChange(orderedIds.map(id => byId.get(id)).filter((folder): folder is PromptPresetFolder => !!folder));
    }

    async function createFolder() {
        const name = (await alertInput(language.folderNameInput))?.trim();
        if (!name) return;
        const id = uuidv4();
        onFoldersChange([...folders, { id, name }]);
    }

    async function renameFolder(folder: PromptPresetFolder) {
        const name = (await alertInput(language.folderNameInput, [], folder.name))?.trim();
        if (!name || name === folder.name) return;
        onFoldersChange(folders.map(f => f.id === folder.id ? { ...f, name } : f));
    }

    async function deleteFolder(folder: PromptPresetFolder) {
        if (!await alertConfirm(language.folderDeleteKeepItems)) return;
        onItemsChange(placementsFromData().map(p => p.folderId === folder.id ? { ...p, folderId: undefined } : p));
        onFoldersChange(folders.filter(f => f.id !== folder.id));
    }

    function moveFolder(folder: PromptPresetFolder, delta: -1 | 1) {
        const from = folders.findIndex(f => f.id === folder.id);
        const to = from + delta;
        if (from < 0 || to < 0 || to >= folders.length) return;
        const next = [...folders];
        next.splice(from, 1);
        next.splice(to, 0, folder);
        onFoldersChange(next);
    }

    async function moveItemToFolder(index: number) {
        const options = [...folders.map(f => f.name), language.folderUncategorized, language.cancel];
        const sel = parseInt(await alertSelect(options));
        if (Number.isNaN(sel) || sel >= options.length - 1) return;
        const folderId = sel < folders.length ? folders[sel].id : undefined;
        const placements = placementsFromData().filter(p => p.index !== index);
        // Append at the end of the chosen group.
        const lastInGroup = placements.map(p => p.folderId).lastIndexOf(folderId);
        placements.splice(lastInGroup + 1, 0, { index, folderId });
        onItemsChange(placements);
    }

    function moveItem(index: number, delta: -1 | 1) {
        const placements = placementsFromData();
        const from = placements.findIndex(p => p.index === index);
        const to = from + delta;
        if (from < 0 || to < 0 || to >= placements.length) return;
        if (placements[to].folderId !== placements[from].folderId) return;
        const [moved] = placements.splice(from, 1);
        placements.splice(to, 0, moved);
        onItemsChange(placements);
    }
</script>

<div class="flex flex-col gap-2" bind:this={rootEl}>
    <!-- flex-wrap: with 3+ actions the toolbar overflowed 360px phones -->
    <div class="flex flex-wrap items-center gap-2">
        {@render actions?.()}
        <div class="grow"></div>
        {#if showExpandCollapseAll && !collapseDisabled && visibleCollapsibleKeys.length > 0}
            <div use:tooltip={allCollapsed ? language.presetExpandAll : language.presetCollapseAll}>
                <ShButton
                    size="icon-sm"
                    variant="outline"
                    onclick={() => allCollapsed ? expandAll() : collapseAll()}
                    aria-label={allCollapsed ? language.presetExpandAll : language.presetCollapseAll}
                >
                    {#if allCollapsed}
                        <ChevronsUpDown />
                    {:else}
                        <ChevronsDownUp />
                    {/if}
                </ShButton>
            </div>
        {/if}
        <ShButton size="sm" variant="outline" onclick={createFolder}><FolderPlusIcon />{language.folderNew}</ShButton>
    </div>
    <ShSearchInput bind:value={searchQuery} placeholder={searchPlaceholder} />
    {@render controls?.({ visibleIndexes: expandedVisibleIndexes, groups, expandAll, collapseAll, expandFolders })}
    {#if !visible.length}
        <p role="status" class="text-center text-sm text-textcolor2 py-6">{language.searchNoResults}</p>
    {/if}

    <ShSortableList
        className="flex flex-col gap-2"
        disabled={dragDisabled}
        draggable="[data-folder-key]"
        dataAttribute="data-folder-key"
        options={{ group: 'foldered-list-folders' }}
        onReorder={onFolderDrop}
    >
        {#each visible as group (group.folder?.id ?? '')}
            {#if group.folder}
                {@const folder = group.folder}
                {@const isCollapsed = !collapseDisabled && collapsed.has(folder.id)}
                {@const selState = selectionMode ? folderSelectionState(group.indexes) : 'none'}
                <div data-folder-key={folder.id} class="rounded-md border border-darkborderc bg-darkbg">
                    <div class="flex items-center gap-2 px-2 py-2 text-textcolor cursor-pointer select-none"
                        role="button" tabindex={collapseDisabled ? -1 : 0} aria-expanded={!isCollapsed} aria-disabled={collapseDisabled}
                        onclick={() => toggleCollapsed(folder.id)}
                        onkeydown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleCollapsed(folder.id) } }}>
                        {#if collapseDisabled}<span class="w-4"></span>{:else if isCollapsed}<ChevronRightIcon size={16} class="shrink-0 text-textcolor2"/>{:else}<ChevronDownIcon size={16} class="shrink-0 text-textcolor2"/>{/if}
                        {#if selectionMode && group.indexes.length > 0}
                            <button
                                type="button"
                                role="checkbox"
                                aria-checked={selState === 'all' ? 'true' : selState === 'some' ? 'mixed' : 'false'}
                                aria-label={folder.name}
                                class="no-sort shrink-0 p-0.5 rounded hover:bg-selected/40 {selState !== 'none' ? 'text-primary' : 'text-textcolor2'}"
                                onclick={(e) => { e.stopPropagation(); onToggleFolderSelect?.(group.indexes) }}
                            >
                                {#if selState === 'all'}
                                    <SquareCheck size={16} />
                                {:else if selState === 'some'}
                                    <SquareMinus size={16} />
                                {:else}
                                    <Square size={16} />
                                {/if}
                            </button>
                        {/if}
                        <FolderIcon size={16} class="shrink-0 text-textcolor2"/>
                        <span class="truncate grow">{folder.name}</span>
                        <span class="text-xs text-textcolor2 tabular-nums">{group.indexes.length}</span>
                        {#if !selectionMode}
                            {@render folderMenu(folder)}
                        {:else}
                            <span class="shrink-0 p-1 w-6 h-6" aria-hidden="true"></span>
                        {/if}
                    </div>
                    <div data-folder-container={folder.id} class:hidden={isCollapsed}>
                        <ShSortableList
                            className="flex flex-col px-2 pb-2 gap-0.5 min-h-8"
                            disabled={dragDisabled}
                            options={{ group: 'foldered-list-items' }}
                            onReorder={onItemDrop}
                        >
                            {#each group.indexes as index (index)}
                                {@render row(index)}
                            {:else}
                                <div class="no-sort text-xs text-textcolor2 text-center py-1">{language.none}</div>
                            {/each}
                        </ShSortableList>
                    </div>
                </div>
            {/if}
        {/each}
    </ShSortableList>

    {#each visible as group (group.folder?.id ?? '')}
        {#if !group.folder}
            {@const isCollapsed = !collapseDisabled && collapsed.has('')}
            {@const selState = selectionMode ? folderSelectionState(group.indexes) : 'none'}
            <div class="rounded-md border border-darkborderc bg-darkbg">
                <!-- Always shown (even with no folders) so users discover that folders exist. -->
                    <!-- Same structure/sizing as a folder header (icon + menu-width spacer) so rows line up. -->
                    <div class="flex items-center gap-2 px-2 py-2 text-textcolor2 cursor-pointer select-none"
                        role="button" tabindex={collapseDisabled ? -1 : 0} aria-expanded={!isCollapsed} aria-disabled={collapseDisabled}
                        onclick={() => toggleCollapsed('')}
                        onkeydown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleCollapsed('') } }}>
                        {#if collapseDisabled}<span class="w-4"></span>{:else if isCollapsed}<ChevronRightIcon size={16} class="shrink-0"/>{:else}<ChevronDownIcon size={16} class="shrink-0"/>{/if}
                        {#if selectionMode && group.indexes.length > 0}
                            <button
                                type="button"
                                role="checkbox"
                                aria-checked={selState === 'all' ? 'true' : selState === 'some' ? 'mixed' : 'false'}
                                aria-label={language.folderUncategorized}
                                class="no-sort shrink-0 p-0.5 rounded hover:bg-selected/40 {selState !== 'none' ? 'text-primary' : 'text-textcolor2'}"
                                onclick={(e) => { e.stopPropagation(); onToggleFolderSelect?.(group.indexes) }}
                            >
                                {#if selState === 'all'}
                                    <SquareCheck size={16} />
                                {:else if selState === 'some'}
                                    <SquareMinus size={16} />
                                {:else}
                                    <Square size={16} />
                                {/if}
                            </button>
                        {/if}
                        <FolderIcon size={16} class="shrink-0"/>
                        <span class="truncate grow">{language.folderUncategorized}</span>
                        <span class="text-xs tabular-nums">{group.indexes.length}</span>
                        <span class="shrink-0 p-1 w-6 h-6" aria-hidden="true"></span>
                    </div>
                <div data-folder-container="" class:hidden={isCollapsed}>
                    <ShSortableList
                        className="flex flex-col px-2 pb-2 gap-0.5 min-h-8"
                        disabled={dragDisabled}
                        options={{ group: 'foldered-list-items' }}
                        onReorder={onItemDrop}
                    >
                        {#each group.indexes as index (index)}
                            {@render row(index)}
                        {/each}
                    </ShSortableList>
                </div>
            </div>
        {/if}
    {/each}
</div>

{#snippet row(index)}
    {@const isChecked = selectionMode && (selectedIndices?.has(index) ?? false)}
    <div data-sortable-key={String(index)} data-sortable-no-scale>
    <!-- Header line is the only click/hover target; an expanded panel below it is inert. -->
    <div
        class="flex items-center gap-2 rounded-md px-2 min-h-11 py-1 text-textcolor cursor-pointer {selectionMode ? 'select-none' : ''} {isChecked ? 'bg-primary/15 ring-1 ring-inset ring-primary/40' : index === selectedIndex ? 'bg-selected' : 'risu-interactive-surface'}"
        role="button"
        aria-pressed={selectionMode ? isChecked : undefined}
        tabindex="0"
        onclick={(e) => {
            if (selectionMode) {
                onToggleSelect?.(index, e.shiftKey, expandedVisibleIndexes);
            } else {
                onSelect(index);
            }
        }}
        onkeydown={(e) => {
            // Only the header itself — inputs rendered inside itemContent must keep their Space/Enter.
            if (e.target !== e.currentTarget) return
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                if (selectionMode) {
                    onToggleSelect?.(index, e.shiftKey, expandedVisibleIndexes);
                } else {
                    onSelect(index);
                }
            }
        }}>
        {#if selectionMode}
            <span class="no-sort shrink-0 {isChecked ? 'text-primary' : 'text-textcolor2'}" aria-hidden="true">
                {#if isChecked}
                    <SquareCheck size={16} />
                {:else}
                    <Square size={16} />
                {/if}
            </span>
        {/if}
        {@render itemContent(index)}
        {#if !selectionMode}
        <ShDropdownMenu>
            <ShDropdownMenuTrigger>
                {#snippet child({ props })}
                    <button {...props} class="no-sort shrink-0 p-1 rounded text-textcolor2 risu-interactive-accent" aria-label="menu"
                        onclick={(e) => { e.stopPropagation(); (props as { onclick?: (e: MouseEvent) => void }).onclick?.(e) }}>
                        <EllipsisVerticalIcon size={16}/>
                    </button>
                {/snippet}
            </ShDropdownMenuTrigger>
            <ShDropdownMenuContent align="end" class="min-w-40">
                {@render itemMenu?.(index)}
                <ShDropdownMenuItem onSelect={() => moveItemToFolder(index)}><FolderIcon /><span>{language.folderMoveTo}</span></ShDropdownMenuItem>
                {#if !disableDrag}
                    <ShDropdownMenuItem onSelect={() => moveItem(index, -1)}><span>{language.moveUp}</span></ShDropdownMenuItem>
                    <ShDropdownMenuItem onSelect={() => moveItem(index, 1)}><span>{language.moveDown}</span></ShDropdownMenuItem>
                {/if}
                {#if onDuplicate || onExport || onDelete}
                    <ShDropdownMenuSeparator />
                    {#if onDuplicate}<ShDropdownMenuItem onSelect={() => onDuplicate(index)}><span>{language.personaDuplicate}</span></ShDropdownMenuItem>{/if}
                    {#if onExport}<ShDropdownMenuItem onSelect={() => onExport(index)}><span>{language.export}</span></ShDropdownMenuItem>{/if}
                    {#if onDelete}<ShDropdownMenuItem variant="destructive" onSelect={() => onDelete(index)}><span>{language.remove}</span></ShDropdownMenuItem>{/if}
                {/if}
            </ShDropdownMenuContent>
        </ShDropdownMenu>
        {/if}
    </div>
    {#if itemPanel && isExpanded(index)}
        <div class="no-sort px-2 pb-2 cursor-default">
            {@render itemPanel(index)}
        </div>
    {/if}
    </div>
{/snippet}

{#snippet folderMenu(folder)}
    <ShDropdownMenu>
        <ShDropdownMenuTrigger>
            {#snippet child({ props })}
                <button {...props} class="no-sort shrink-0 p-1 rounded text-textcolor2 risu-interactive-accent" aria-label="menu"
                    onclick={(e) => { e.stopPropagation(); (props as { onclick?: (e: MouseEvent) => void }).onclick?.(e) }}>
                    <EllipsisVerticalIcon size={16}/>
                </button>
            {/snippet}
        </ShDropdownMenuTrigger>
        <ShDropdownMenuContent align="end" class="min-w-40">
            <ShDropdownMenuItem onSelect={() => renameFolder(folder)}><span>{language.renameFolder}</span></ShDropdownMenuItem>
            <ShDropdownMenuItem onSelect={() => moveFolder(folder, -1)}><span>{language.moveUp}</span></ShDropdownMenuItem>
            <ShDropdownMenuItem onSelect={() => moveFolder(folder, 1)}><span>{language.moveDown}</span></ShDropdownMenuItem>
            <ShDropdownMenuSeparator />
            <ShDropdownMenuItem variant="destructive" onSelect={() => deleteFolder(folder)}><span>{language.remove}</span></ShDropdownMenuItem>
        </ShDropdownMenuContent>
    </ShDropdownMenu>
{/snippet}
