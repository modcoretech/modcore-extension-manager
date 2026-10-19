/**
 * popup.js – modcore Extension Manager (Popup)
 */

'use strict';

import {
    applyProfile,
    registerKeyboardShortcuts,
    cleanupOrphanedProfileEntries,
    removeExtensionsFromAllProfiles,
    assignExtensionsToProfile,
    currentShortcuts,
    normalizeShortcut,
    loadProfileStore,
    getOrderedProfileIds
} from '../../shared/profiles.js';

// ─── Constants ───────────────────────────────────────────────────────────────

export const DEFAULT_ICON_PLACEHOLDER = '../../shared/assets/icons/svg/updatelogo.svg';

const Status = (typeof window !== 'undefined' && window.Status) || {
    success: () => {}, error: () => {}, info: () => {}, bar: () => {}
};

// ─── DOM cache ───────────────────────────────────────────────────────────────

export const el = {
    loadingIndicator:       document.getElementById('loading-indicator'),
    extensionList:          document.getElementById('extension-list'),
    extensionListHeader:    document.getElementById('extension-list-header'),
    emptyState:             document.getElementById('empty-state-message'),
    listStatus:             document.getElementById('list-status'),
    searchInput:            document.getElementById('search-input'),
    clearSearchButton:      document.getElementById('clear-search-btn'),
    statusFilter:           document.getElementById('status-filter'),
    bulkActionsContainer:   document.getElementById('bulk-actions-container'),
    selectedCountSpan:      document.getElementById('selected-count'),
    bulkAssignActionButton: document.getElementById('bulk-assign-action-btn'),
    bulkAssignDropdownMenu: document.getElementById('bulk-assign-dropdown-menu'),
    bulkEnableButton:       document.getElementById('bulk-enable-button'),
    bulkDisableButton:      document.getElementById('bulk-disable-button'),
    selectAllCheckbox:      document.getElementById('select-all-checkbox'),
    helpModal:              document.getElementById('help-modal'),
    helpModalTrigger:       document.getElementById('help-modal-trigger'),
    helpModalCloseButton:   document.querySelector('#help-modal .modal-close-button'),
    rowTemplate:            document.getElementById('extension-row-template'),
    contextMenu:            document.getElementById('extension-context-menu'),
    profileSwitcherBtn:     document.getElementById('profile-switcher-btn'),
    profileSwitcherPopover: document.getElementById('profile-switcher-popover'),
};

// ─── Session state ───────────────────────────────────────────────────────────

let searchDebounceTimer          = null;
export let allFetchedExtensions  = [];
export let extensionMap          = new Map();
export let selectedExtensionIds  = new Set();
let fuse                         = null;
let contextMenuExtensionId       = null;

// Ordering state — loaded once at init, mutated locally by pin/move helpers.
let pinnedIds  = [];
let reorderIds = [];

// ─── Utilities ───────────────────────────────────────────────────────────────

export function sanitizeText(str) {
    if (str === null || str === undefined) return '';
    return String(str);
}

function makeMenuIcon(iconName) {
    const span = document.createElement('span');
    span.className = `icon icon-${iconName}`;
    span.setAttribute('aria-hidden', 'true');
    return span;
}

function makeMenuItem({ action, iconName, label, extensionId, danger = false }) {
    const btn = document.createElement('button');
    btn.className = danger ? 'menu-item danger' : 'menu-item';
    btn.type = 'button';
    btn.dataset.action = action;
    if (extensionId) btn.dataset.extensionId = extensionId;
    btn.setAttribute('role', 'menuitem');
    btn.appendChild(makeMenuIcon(iconName));
    const span = document.createElement('span');
    span.textContent = label;
    btn.appendChild(span);
    return btn;
}

// ─── Help dialog ─────────────────────────────────────────────────────────────

export function initDialogs() {
    el.helpModalTrigger?.addEventListener('click', () => el.helpModal?.showModal());
    el.helpModalCloseButton?.addEventListener('click', () => el.helpModal?.close());
}

export function openHelpModal() { el.helpModal?.showModal(); }

// ─── Loading ─────────────────────────────────────────────────────────────────

export function showLoading() {
    if (!el.loadingIndicator) return;
    el.loadingIndicator.style.display = 'flex';
    el.loadingIndicator.setAttribute('aria-hidden', 'false');
}

export function hideLoading() {
    if (!el.loadingIndicator) return;
    el.loadingIndicator.style.display = 'none';
    el.loadingIndicator.setAttribute('aria-hidden', 'true');
}

// ─── Pin / reorder persistence ───────────────────────────────────────────────

async function loadPinAndReorder() {
    try {
        const data = await chrome.storage.local.get(['em_pin', 'em_reorder']);
        pinnedIds  = Array.isArray(data.em_pin)     ? data.em_pin.filter(id => typeof id === 'string')     : [];
        reorderIds = Array.isArray(data.em_reorder) ? data.em_reorder.filter(id => typeof id === 'string') : [];
    } catch (e) {
        console.error('loadPinAndReorder error:', e);
        pinnedIds = [];
        reorderIds = [];
    }
}

async function savePin() {
    try { await chrome.storage.local.set({ em_pin: pinnedIds }); }
    catch (e) { console.error('savePin error:', e); Status.error('Could not update pin.'); }
}

async function saveReorder() {
    try { await chrome.storage.local.set({ em_reorder: reorderIds }); }
    catch (e) { console.error('saveReorder error:', e); Status.error('Could not reorder extensions.'); }
}

async function togglePin(extensionId) {
    const idx = pinnedIds.indexOf(extensionId);
    if (idx >= 0) pinnedIds.splice(idx, 1);
    else          pinnedIds.unshift(extensionId);
    await savePin();
    renderExtensionList();
    flashExtensionRow(extensionId);
}

/**
 * Current canonical order across ALL extensions (respects pin + reorder + alpha).
 */
function computeFullOrder() {
    const list = allFetchedExtensions.slice();
    const pinIndex = new Map();
    pinnedIds.forEach((id, i) => pinIndex.set(id, i));
    const orderIndex = new Map();
    reorderIds.forEach((id, i) => orderIndex.set(id, i));

    list.sort((a, b) => {
        const aPin = pinIndex.get(a.id);
        const bPin = pinIndex.get(b.id);
        if (aPin !== undefined && bPin !== undefined) return aPin - bPin;
        if (aPin !== undefined) return -1;
        if (bPin !== undefined) return 1;

        const aOrd = orderIndex.get(a.id);
        const bOrd = orderIndex.get(b.id);
        if (aOrd !== undefined && bOrd !== undefined) return aOrd - bOrd;
        if (aOrd !== undefined) return -1;
        if (bOrd !== undefined) return 1;

        return a._searchName.localeCompare(b._searchName, undefined, { sensitivity: 'base' });
    });

    return list.map(e => e.id);
}

/**
 * Move up / down one step in the *currently displayed* list.
 * No-ops at boundaries and when the swap would cross the pin group boundary.
 */
async function moveExtension(extensionId, direction) {
    const displayed = filterAndSortExtensions(allFetchedExtensions);
    const idx = displayed.findIndex(e => e.id === extensionId);
    if (idx < 0) return;

    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= displayed.length) return;

    const targetId = displayed[targetIdx].id;
    const aPinned = pinnedIds.includes(extensionId);
    const bPinned = pinnedIds.includes(targetId);
    if (aPinned !== bPinned) return;

    if (aPinned) {
        const a = pinnedIds.indexOf(extensionId);
        const b = pinnedIds.indexOf(targetId);
        if (a < 0 || b < 0) return;
        [pinnedIds[a], pinnedIds[b]] = [pinnedIds[b], pinnedIds[a]];
        await savePin();
    } else {
        const fullOrder = computeFullOrder();
        const a = fullOrder.indexOf(extensionId);
        const b = fullOrder.indexOf(targetId);
        if (a < 0 || b < 0) return;
        [fullOrder[a], fullOrder[b]] = [fullOrder[b], fullOrder[a]];
        reorderIds = fullOrder;
        await saveReorder();
    }

    renderExtensionList();
    flashExtensionRow(extensionId);
}

function flashExtensionRow(extensionId) {
    const row = el.extensionList?.querySelector(`.extension-item[data-extension-id="${extensionId}"]`);
    if (!row) return;
    row.classList.remove('flash');
    // Force reflow so the animation restarts if it's already running.
    void row.offsetWidth;
    row.classList.add('flash');
    setTimeout(() => row.classList.remove('flash'), 800);
}

// ─── Extension data ──────────────────────────────────────────────────────────

export function fetchAllExtensions() {
    return new Promise((resolve, reject) => {
        if (!chrome?.management?.getAll) {
            reject(new Error('Extension management API unavailable'));
            return;
        }
        chrome.management.getAll(exts => {
            if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
            else resolve(exts || []);
        });
    });
}

function rebuildFuse(extensions) {
    fuse = new Fuse(extensions, {
        keys: [
            { name: '_searchName', weight: 0.6 },
            { name: '_searchDesc', weight: 0.25 },
            { name: '_searchId',   weight: 0.15 }
        ],
        threshold: 0.35,
        ignoreLocation: true,
        minMatchCharLength: 1
    });
}

export function filterAndSortExtensions(extensions) {
    const search    = (el.searchInput?.value ?? '').trim();
    const statusVal = el.statusFilter?.value ?? 'all';

    let filtered = extensions.slice();
    if (statusVal === 'enabled')  filtered = filtered.filter(ext => ext.enabled);
    if (statusVal === 'disabled') filtered = filtered.filter(ext => !ext.enabled);

    if (search.length > 0 && fuse) {
        const matchedIds = new Set(fuse.search(search).map(r => r.item.id));
        filtered = filtered.filter(ext => matchedIds.has(ext.id));
    }

    const pinIndex = new Map();
    pinnedIds.forEach((id, i) => pinIndex.set(id, i));
    const orderIndex = new Map();
    reorderIds.forEach((id, i) => orderIndex.set(id, i));

    return filtered.sort((a, b) => {
        const aPin = pinIndex.get(a.id);
        const bPin = pinIndex.get(b.id);
        if (aPin !== undefined && bPin !== undefined) return aPin - bPin;
        if (aPin !== undefined) return -1;
        if (bPin !== undefined) return 1;

        const aOrd = orderIndex.get(a.id);
        const bOrd = orderIndex.get(b.id);
        if (aOrd !== undefined && bOrd !== undefined) return aOrd - bOrd;
        if (aOrd !== undefined) return -1;
        if (bOrd !== undefined) return 1;

        return a._searchName.localeCompare(b._searchName, undefined, { sensitivity: 'base' });
    });
}

// ─── Extension list rendering ────────────────────────────────────────────────

function buildExtensionRow(ext) {
    const template = el.rowTemplate;
    if (!template) return null;

    const node = template.content.firstElementChild.cloneNode(true);
    const isSelected  = selectedExtensionIds.has(ext.id);
    const safeName    = sanitizeText(ext.name);
    const userManaged = ext.mayDisable !== false;

    node.dataset.extensionId = ext.id;
    node.classList.toggle('selected', isSelected);

    const cb = node.querySelector('.extension-select-checkbox');
    cb.dataset.extensionId = ext.id;
    cb.checked = isSelected;
    cb.setAttribute('aria-label', `Select ${safeName}`);

    const iconImg = node.querySelector('.extension-icon');
    const bestIcon = ext.icons?.length
        ? ext.icons.reduce((a, b) => (b.size > a.size ? b : a))
        : null;
    iconImg.src = bestIcon?.url ?? DEFAULT_ICON_PLACEHOLDER;
    iconImg.onerror = () => {
        iconImg.onerror = null;
        iconImg.src = DEFAULT_ICON_PLACEHOLDER;
    };

    const nameEl = node.querySelector('.extension-name');
    nameEl.title = safeName;
    nameEl.textContent = safeName;

    const toggleBtn = node.querySelector('.toggle-button');
    const toggleLabelSpan = toggleBtn.querySelector('.toggle-button-label');
    const actionWord = ext.enabled ? 'Disable' : 'Enable';
    toggleLabelSpan.textContent = actionWord;
    const toggleLabel = `${actionWord} ${safeName}`;
    toggleBtn.classList.add(ext.enabled ? 'button-danger' : 'button-success');
    toggleBtn.title = toggleLabel;
    toggleBtn.setAttribute('aria-label', toggleLabel);
    toggleBtn.setAttribute('aria-pressed', String(ext.enabled));
    toggleBtn.dataset.extensionId = ext.id;
    toggleBtn.dataset.currentState = ext.enabled ? 'enabled' : 'disabled';
    if (!userManaged) {
        toggleBtn.disabled = true;
        const msg = `${safeName} is managed by your browser and cannot be toggled.`;
        toggleBtn.title = msg;
        toggleBtn.setAttribute('aria-label', msg);
    }

    const detailsBtn = node.querySelector('.details-button');
    detailsBtn.title = `View details for ${safeName}`;
    detailsBtn.setAttribute('aria-label', `View details for ${safeName}`);
    detailsBtn.dataset.extensionId = ext.id;

    const moreBtn = node.querySelector('.more-button');
    moreBtn.title = `More actions for ${safeName}`;
    moreBtn.setAttribute('aria-label', `More actions for ${safeName}`);
    moreBtn.dataset.extensionId = ext.id;

    return node;
}

function updateListStatus(count) {
    if (!el.listStatus) return;
    el.listStatus.textContent = count === 0
        ? 'No extensions to display.'
        : `${count} extension${count === 1 ? '' : 's'} displayed.`;
}

export function renderExtensionList() {
    try {
        if (!el.extensionList) { hideLoading(); return; }

        const filteredExtensions = filterAndSortExtensions(allFetchedExtensions);
        const total = filteredExtensions.length;

        if (total === 0) {
            if (el.extensionListHeader) el.extensionListHeader.style.display = 'none';
            if (el.emptyState) {
                el.emptyState.style.display = 'block';
                el.emptyState.replaceChildren();

                const hasActiveFilters =
                    Boolean(el.searchInput?.value.trim()) ||
                    (el.statusFilter?.value ?? 'all') !== 'all';

                const p1 = document.createElement('p');
                p1.textContent = hasActiveFilters
                    ? 'No extensions match your criteria.'
                    : 'No extensions found.';
                el.emptyState.appendChild(p1);

                if (hasActiveFilters) {
                    const p2 = document.createElement('p');
                    p2.textContent = 'Try clearing your search or adjusting filters.';
                    el.emptyState.appendChild(p2);

                    const clearBtn = document.createElement('button');
                    clearBtn.className = 'button-small button-primary';
                    clearBtn.type = 'button';
                    clearBtn.textContent = 'Clear Filters';
                    clearBtn.addEventListener('click', clearAllFilters);
                    el.emptyState.appendChild(clearBtn);
                }
            }
            el.extensionList.replaceChildren();
            el.extensionList.style.display = 'none';
            hideLoading();
            updateSelectAllCheckboxState();
            updateBulkActionsUI();
            updateListStatus(0);
            return;
        }

        if (el.extensionListHeader) el.extensionListHeader.style.display = 'flex';
        if (el.emptyState) el.emptyState.style.display = 'none';
        el.extensionList.style.display = '';

        const frag = document.createDocumentFragment();
        for (const ext of filteredExtensions) {
            const row = buildExtensionRow(ext);
            if (row) frag.appendChild(row);
        }
        el.extensionList.replaceChildren(frag);

        hideLoading();
        updateSelectAllCheckboxState();
        updateBulkActionsUI();
        updateListStatus(total);
    } catch (e) {
        hideLoading();
        console.error('renderExtensionList error:', e);
        Status.error('Error rendering extension list.');
    }
}

export async function refreshExtensionDataAndRender() {
    showLoading();
    try {
        allFetchedExtensions = await fetchAllExtensions();
        extensionMap.clear();
        for (const ext of allFetchedExtensions) {
            ext._searchName = (ext.name ?? '').toLowerCase();
            ext._searchDesc = (ext.description ?? '').toLowerCase();
            ext._searchId   = (ext.id ?? '').toLowerCase();
            extensionMap.set(ext.id, ext);
        }
        rebuildFuse(allFetchedExtensions);
        await cleanupOrphanedProfileEntries(new Set(allFetchedExtensions.map(e => e.id)));
        renderExtensionList();
    } catch (e) {
        hideLoading();
        Status.bar(`Error fetching extensions: ${e?.message ?? 'Unknown error'}`);
        console.error('Extension fetch/render error:', e);
    }
}

// ─── Row actions ─────────────────────────────────────────────────────────────

export function handleExtensionListClick(event) {
    const target = event.target;

    if (target.classList.contains('extension-select-checkbox')) {
        const id = target.dataset.extensionId;
        const item = target.closest('.extension-item');
        if (target.checked) { selectedExtensionIds.add(id); item?.classList.add('selected'); }
        else { selectedExtensionIds.delete(id); item?.classList.remove('selected'); }
        updateBulkActionsUI();
        updateSelectAllCheckboxState();
        return;
    }

    const btn = target.closest('button[data-action]');
    if (!btn || btn.disabled) return;
    const { action, extensionId, currentState } = btn.dataset;
    if (!extensionId) return;

    switch (action) {
        case 'toggle':  toggleExtension(extensionId, currentState === 'disabled', btn); break;
        case 'details': openDetailsPage(extensionId); break;
        case 'more':    toggleExtensionContextMenu(btn, extensionId); break;
    }
}

export function toggleExtension(extensionId, enable, buttonElement) {
    showLoading();
    chrome.management.setEnabled(extensionId, enable, () => {
        try {
            hideLoading();
            if (chrome.runtime.lastError) {
                Status.error(`Error: ${chrome.runtime.lastError.message}`);
                return;
            }
            Status.success(`Extension ${enable ? 'enabled' : 'disabled'}.`, 2000);

            const ext = extensionMap.get(extensionId);
            if (ext) ext.enabled = enable;

            if ((el.statusFilter?.value ?? 'all') !== 'all') {
                refreshExtensionDataAndRender();
                return;
            }

            const item = el.extensionList?.querySelector(`.extension-item[data-extension-id="${extensionId}"]`);
            const btn  = buttonElement || item?.querySelector('.toggle-button');
            if (item && btn && ext) {
                const actionWord = enable ? 'Disable' : 'Enable';
                const label = `${actionWord} ${sanitizeText(ext.name)}`;
                btn.dataset.currentState = enable ? 'enabled' : 'disabled';
                btn.title = label;
                btn.setAttribute('aria-label', label);
                btn.setAttribute('aria-pressed', String(enable));
                btn.classList.toggle('button-danger', enable);
                btn.classList.toggle('button-success', !enable);
                const labelSpan = btn.querySelector('.toggle-button-label');
                if (labelSpan) labelSpan.textContent = actionWord;
                flashExtensionRow(extensionId);
            } else {
                renderExtensionList();
            }
        } catch (e) {
            hideLoading();
            console.error('toggleExtension error:', e);
            Status.error('Unexpected error toggling extension.');
        }
    });
}

export function openDetailsPage(extensionId) {
    try {
        chrome.tabs.create({ url: `chrome://extensions/?id=${encodeURIComponent(extensionId)}` });
    } catch (e) {
        console.error('openDetailsPage error:', e);
        Status.error('Failed to open extension details.');
    }
}

export function openOptionsPage(extensionId) {
    const ext = extensionMap.get(extensionId);
    if (!ext?.optionsUrl) {
        Status.error('This extension has no options page.');
        return;
    }
    try {
        chrome.tabs.create({ url: ext.optionsUrl });
    } catch (e) {
        console.error('openOptionsPage error:', e);
        Status.error('Failed to open options page.');
    }
}

export function uninstallExtension(extensionId) {
    const ext = extensionMap.get(extensionId);
    const safeName = sanitizeText(ext?.name ?? 'this extension');

    showLoading();
    chrome.management.uninstall(extensionId, { showConfirmDialog: false }, () => {
        try {
            hideLoading();
            if (chrome.runtime.lastError) {
                Status.error(`Error uninstalling "${safeName}": ${chrome.runtime.lastError.message}`);
            } else {
                Status.success(`"${safeName}" uninstalled.`);
                selectedExtensionIds.delete(extensionId);
                refreshExtensionDataAndRender();
                registerKeyboardShortcuts();
            }
        } catch (e) {
            hideLoading();
            console.error('uninstallExtension error:', e);
            Status.error('Unexpected error during uninstall.');
        }
    });
}

// ─── Extension "more" menu (native <dialog>) ─────────────────────────────────

function buildExtensionContextMenu(ext) {
    const menu = el.contextMenu;
    if (!menu) return;
    menu.replaceChildren();

    if (ext.optionsUrl) {
        menu.appendChild(makeMenuItem({
            action: 'options', iconName: 'settings', label: 'Options', extensionId: ext.id
        }));
    }

    const isPinned = pinnedIds.includes(ext.id);
    menu.appendChild(makeMenuItem({
        action: 'pin', iconName: 'pin',
        label: isPinned ? 'Unpin' : 'Pin', extensionId: ext.id
    }));

    // Move up/down — only shown when actually applicable.
    const displayed = filterAndSortExtensions(allFetchedExtensions);
    const idx = displayed.findIndex(e => e.id === ext.id);
    const selfPinned = isPinned;

    const prev = idx > 0 ? displayed[idx - 1] : null;
    const next = idx >= 0 && idx < displayed.length - 1 ? displayed[idx + 1] : null;

    const canMoveUp   = prev && (pinnedIds.includes(prev.id) === selfPinned);
    const canMoveDown = next && (pinnedIds.includes(next.id) === selfPinned);

    if (canMoveUp) {
        menu.appendChild(makeMenuItem({
            action: 'move-up', iconName: 'arrow-up', label: 'Move up', extensionId: ext.id
        }));
    }
    if (canMoveDown) {
        menu.appendChild(makeMenuItem({
            action: 'move-down', iconName: 'arrow-down', label: 'Move down', extensionId: ext.id
        }));
    }

    if (ext.mayDisable !== false) {
        menu.appendChild(makeMenuItem({
            action: 'delete', iconName: 'trash', label: 'Uninstall',
            extensionId: ext.id, danger: true
        }));
    }
}

function positionContextMenu(anchorBtn) {
    const menu = el.contextMenu;
    if (!menu) return;

    const menuRect   = menu.getBoundingClientRect();
    const anchorRect = anchorBtn.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;

    let left = anchorRect.right - menuRect.width;
    let top  = anchorRect.bottom + 4;

    if (left < 4) left = 4;
    if (left + menuRect.width > vw - 4) left = Math.max(4, vw - menuRect.width - 4);
    if (top + menuRect.height > vh - 4) top = anchorRect.top - menuRect.height - 4;
    if (top < 4) top = 4;

    menu.style.left = `${left}px`;
    menu.style.top  = `${top}px`;
}

export function toggleExtensionContextMenu(anchorBtn, extensionId) {
    const menu = el.contextMenu;
    if (!menu) return;

    if (menu.open && contextMenuExtensionId === extensionId) {
        closeExtensionContextMenu();
        return;
    }
    if (menu.open) menu.close();

    const ext = extensionMap.get(extensionId);
    if (!ext) return;

    if (contextMenuExtensionId && contextMenuExtensionId !== extensionId) {
        el.extensionList
            ?.querySelector(`.more-button[data-extension-id="${contextMenuExtensionId}"]`)
            ?.setAttribute('aria-expanded', 'false');
    }

    buildExtensionContextMenu(ext);
    if (menu.children.length === 0) return;

    contextMenuExtensionId = extensionId;
    anchorBtn.setAttribute('aria-expanded', 'true');

    menu.showModal();
    positionContextMenu(anchorBtn);
    menu.querySelector('.menu-item')?.focus({ preventScroll: true });
}

export function closeExtensionContextMenu() {
    const menu = el.contextMenu;
    if (menu?.open) menu.close();
}

function setupExtensionContextMenu() {
    const menu = el.contextMenu;
    if (!menu) return;

    menu.addEventListener('click', event => {
        if (event.target === menu) {
            closeExtensionContextMenu();
            return;
        }
        const btn = event.target.closest('button[data-action]');
        if (!btn) return;
        const { action, extensionId } = btn.dataset;
        closeExtensionContextMenu();

        switch (action) {
            case 'options':   openOptionsPage(extensionId); break;
            case 'delete':    uninstallExtension(extensionId); break;
            case 'pin':       togglePin(extensionId); break;
            case 'move-up':   moveExtension(extensionId, 'up'); break;
            case 'move-down': moveExtension(extensionId, 'down'); break;
        }
    });

    menu.addEventListener('close', () => {
        menu.replaceChildren();
        menu.style.left = '';
        menu.style.top  = '';

        if (contextMenuExtensionId) {
            el.extensionList
                ?.querySelector(`.more-button[data-extension-id="${contextMenuExtensionId}"]`)
                ?.setAttribute('aria-expanded', 'false');
        }
        contextMenuExtensionId = null;
    });
}

// ─── Menu popovers (shared positioning helper) ───────────────────────────────

async function openMenuPopover(popover, anchorBtn, preferredDirection = 'below') {
    if (!popover || !anchorBtn) return;

    // Measure without flashing at (0, 0).
    popover.style.visibility = 'hidden';
    popover.showPopover();

    const anchorRect = anchorBtn.getBoundingClientRect();
    const popRect    = popover.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;

    let openBelow;
    if (preferredDirection === 'below') {
        openBelow = true;
    } else if (preferredDirection === 'above') {
        openBelow = false;
    } else {
        // 'auto' — prefer above if space is tight above AND more space below.
        openBelow = (anchorRect.top < popRect.height + 8) && ((vh - anchorRect.bottom) > anchorRect.top);
    }

    let top  = openBelow ? anchorRect.bottom + 4 : anchorRect.top - popRect.height - 4;
    let left = anchorRect.left;

    if (top < 4) top = 4;
    if (top + popRect.height > vh - 4) top = Math.max(4, vh - popRect.height - 4);
    if (left + popRect.width > vw - 4) left = Math.max(4, vw - popRect.width - 4);

    popover.style.left = `${left}px`;
    popover.style.top  = `${top}px`;
    popover.style.visibility = '';

    popover.querySelector('.menu-item')?.focus({ preventScroll: true });
}

function bindPopoverToggle(popover, btn) {
    popover.addEventListener('toggle', event => {
        btn.setAttribute('aria-expanded', String(event.newState === 'open'));
    });
}

// ─── Profile switcher popover ────────────────────────────────────────────────

async function populateProfileSwitcherPopover() {
    const popover = el.profileSwitcherPopover;
    if (!popover) return;
    popover.replaceChildren();

    const { profiles } = await loadProfileStore();
    const orderedIds = await getOrderedProfileIds();

    if (orderedIds.length === 0) {
        const placeholder = document.createElement('div');
        placeholder.className = 'context-menu-placeholder';
        placeholder.setAttribute('role', 'status');
        placeholder.textContent = 'No profiles yet.';
        popover.appendChild(placeholder);
        return;
    }

    for (const profileId of orderedIds) {
        const profile = profiles[profileId];
        if (!profile) continue;

        const btn = document.createElement('button');
        btn.className = 'menu-item';
        btn.type = 'button';
        btn.setAttribute('role', 'menuitem');
        btn.appendChild(makeMenuIcon('profiles'));
        const span = document.createElement('span');
        span.textContent = sanitizeText(profile.name);
        btn.appendChild(span);

        btn.addEventListener('click', async () => {
            popover.hidePopover();
            const result = await applyProfile(profileId, extensionMap);
            if (result.ok) renderExtensionList();
        });

        popover.appendChild(btn);
    }
}

function setupProfileSwitcher() {
    const btn     = el.profileSwitcherBtn;
    const popover = el.profileSwitcherPopover;
    if (!btn || !popover) return;

    btn.addEventListener('click', async event => {
        event.stopPropagation();
        if (popover.matches(':popover-open')) {
            popover.hidePopover();
            return;
        }
        await populateProfileSwitcherPopover();
        await openMenuPopover(popover, btn, 'below');
    });

    bindPopoverToggle(popover, btn);
}

// ─── Bulk actions ────────────────────────────────────────────────────────────

export function updateBulkActionsUI() {
    if (!el.bulkActionsContainer) return;
    const count = selectedExtensionIds.size;
    if (count > 0) {
        if (el.selectedCountSpan) el.selectedCountSpan.textContent = `${count} selected`;
        el.bulkActionsContainer.style.display = 'flex';
        [el.bulkEnableButton, el.bulkDisableButton, el.bulkAssignActionButton]
            .forEach(b => b && (b.disabled = false));
    } else {
        el.bulkActionsContainer.style.display = 'none';
        if (el.bulkAssignDropdownMenu?.matches(':popover-open')) {
            el.bulkAssignDropdownMenu.hidePopover();
        }
    }
}

export function updateSelectAllCheckboxState() {
    if (!el.selectAllCheckbox) return;
    const cbs = el.extensionList?.querySelectorAll('.extension-select-checkbox');
    const total = cbs?.length ?? 0;
    if (!total) {
        el.selectAllCheckbox.checked = false;
        el.selectAllCheckbox.indeterminate = false;
        el.selectAllCheckbox.disabled = true;
        return;
    }
    el.selectAllCheckbox.disabled = false;
    let checkedCount = 0;
    for (const cb of cbs) if (cb.checked) checkedCount++;
    el.selectAllCheckbox.checked = checkedCount === total;
    el.selectAllCheckbox.indeterminate = checkedCount > 0 && checkedCount < total;
}

export function handleSelectAllChange(event) {
    const checked = event.target.checked;
    const items = el.extensionList?.querySelectorAll('.extension-item');
    if (!items?.length) return;

    items.forEach(item => {
        const id = item.dataset.extensionId;
        const cb = item.querySelector('.extension-select-checkbox');
        if (checked) selectedExtensionIds.add(id);
        else selectedExtensionIds.delete(id);
        item.classList.toggle('selected', checked);
        if (cb) cb.checked = checked;
    });

    updateBulkActionsUI();
    updateSelectAllCheckboxState();
}

export function clearSelection() {
    selectedExtensionIds.clear();
    el.extensionList?.querySelectorAll('.extension-item.selected').forEach(item => {
        item.classList.remove('selected');
        const cb = item.querySelector('.extension-select-checkbox');
        if (cb) cb.checked = false;
    });
    updateBulkActionsUI();
    updateSelectAllCheckboxState();
}

export async function performBulkAction(action) {
    const ids = new Set(selectedExtensionIds);
    if (ids.size === 0) return;

    const enable = action === 'enable';

    showLoading();
    const ops = Array.from(ids).map(id =>
        new Promise((res, rej) =>
            chrome.management.setEnabled(id, enable, () =>
                chrome.runtime.lastError ? rej({ error: chrome.runtime.lastError, id }) : res(id)
            )
        ).catch(e => e)
    );

    const results = await Promise.all(ops);
    let success = 0, errors = 0;

    for (const r of results) {
        if (typeof r === 'string') {
            success++;
            const ext = extensionMap.get(r);
            if (ext) ext.enabled = enable;
        } else {
            errors++;
            console.error('Bulk action error:', r?.id, r?.error?.message);
        }
    }

    hideLoading();
    if (errors) Status.error(`Done with errors. ${success} ${action}d, ${errors} failed.`);
    else if (success) Status.success(`${success} extension(s) ${action}d.`);

    clearSelection();
    await refreshExtensionDataAndRender();
}

// ─── Bulk assign popover ─────────────────────────────────────────────────────

async function populateBulkAssignMenu() {
    const menu = el.bulkAssignDropdownMenu;
    if (!menu) return;
    menu.replaceChildren();

    const { profiles } = await loadProfileStore();
    const orderedIds = await getOrderedProfileIds();

    const list = document.createElement('div');
    list.className = 'submenu';
    menu.appendChild(list);

    if (orderedIds.length === 0) {
        const placeholder = document.createElement('div');
        placeholder.className = 'context-menu-placeholder';
        placeholder.setAttribute('role', 'status');
        placeholder.textContent = 'No profiles created yet.';
        list.appendChild(placeholder);

        const createBtn = document.createElement('button');
        createBtn.className = 'menu-item';
        createBtn.type = 'button';
        createBtn.appendChild(makeMenuIcon('plus'));
        const sp = document.createElement('span');
        sp.textContent = 'Create Profile…';
        createBtn.appendChild(sp);
        createBtn.addEventListener('click', () => {
            menu.hidePopover();
            window.open('../profiles-page/profiles-page.html', '_blank');
        });
        list.appendChild(createBtn);
        return;
    }

    for (const profileId of orderedIds) {
        const profile = profiles[profileId];
        if (!profile) continue;

        const btn = document.createElement('button');
        btn.className = 'menu-item';
        btn.type = 'button';
        btn.dataset.action = 'assign-profile';
        btn.dataset.value = profileId;
        btn.setAttribute('role', 'menuitem');
        btn.appendChild(makeMenuIcon('profiles'));
        const sp = document.createElement('span');
        sp.textContent = sanitizeText(profile.name);
        btn.appendChild(sp);
        list.appendChild(btn);
    }

    const removeBtn = document.createElement('button');
    removeBtn.className = 'menu-item danger';
    removeBtn.type = 'button';
    removeBtn.dataset.action = 'remove-profile';
    removeBtn.setAttribute('role', 'menuitem');
    removeBtn.appendChild(makeMenuIcon('trash'));
    const removeSpan = document.createElement('span');
    removeSpan.textContent = 'Remove from all Profiles';
    removeBtn.appendChild(removeSpan);
    list.appendChild(removeBtn);

    list.addEventListener('keydown', e => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        const items = [...list.querySelectorAll('.menu-item')];
        const idx = items.indexOf(document.activeElement);
        if (idx < 0) return;
        e.preventDefault();
        if (e.key === 'ArrowDown') items[Math.min(idx + 1, items.length - 1)]?.focus();
        else                       items[Math.max(idx - 1, 0)]?.focus();
    });
}

async function handleBulkAssignMenuClick(event) {
    const target = event.target.closest('button[data-action]');
    if (!target) return;
    const { action, value } = target.dataset;
    const ids = selectedExtensionIds;

    switch (action) {
        case 'assign-profile':
            if (ids.size > 0) await assignExtensionsToProfile(ids, value);
            el.bulkAssignDropdownMenu?.hidePopover();
            break;
        case 'remove-profile':
            if (ids.size > 0) await removeExtensionsFromAllProfiles(ids);
            el.bulkAssignDropdownMenu?.hidePopover();
            break;
    }
}

function setupBulkAssignPopover() {
    const menu = el.bulkAssignDropdownMenu;
    const btn  = el.bulkAssignActionButton;
    if (!menu || !btn) return;

    btn.addEventListener('click', async event => {
        event.stopPropagation();
        if (menu.matches(':popover-open')) {
            menu.hidePopover();
            return;
        }
        await populateBulkAssignMenu();
        await openMenuPopover(menu, btn, 'auto');
    });

    menu.addEventListener('click', handleBulkAssignMenuClick);
    bindPopoverToggle(menu, btn);
}

// ─── Filters & search ────────────────────────────────────────────────────────

function updateClearSearchVisibility() {
    if (!el.clearSearchButton) return;
    el.clearSearchButton.classList.toggle('visible', Boolean(el.searchInput?.value.trim()));
}

export function clearAllFilters() {
    if (el.searchInput)  el.searchInput.value = '';
    if (el.statusFilter) el.statusFilter.value = 'all';
    clearTimeout(searchDebounceTimer);
    updateClearSearchVisibility();
    clearSelection();
    renderExtensionList();
}

export function setupFiltersAndSearch() {
    const handleFilterChange = () => {
        clearSelection();
        renderExtensionList();
    };

    el.statusFilter?.addEventListener('change', handleFilterChange);

    el.searchInput?.addEventListener('input', () => {
        updateClearSearchVisibility();
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = setTimeout(handleFilterChange, 150);
    });

    el.clearSearchButton?.addEventListener('click', () => {
        if (!el.searchInput) return;
        el.searchInput.value = '';
        updateClearSearchVisibility();
        el.searchInput.focus();
        clearTimeout(searchDebounceTimer);
        handleFilterChange();
    });

    updateClearSearchVisibility();
}

// ─── Event wiring ────────────────────────────────────────────────────────────

export function setupBulkActionListeners() {
    el.selectAllCheckbox?.addEventListener('change', handleSelectAllChange);
    el.bulkEnableButton?.addEventListener('click', () => performBulkAction('enable'));
    el.bulkDisableButton?.addEventListener('click', () => performBulkAction('disable'));
}

// ─── Keyboard shortcuts ──────────────────────────────────────────────────────

export function handleGlobalKeydown(event) {
    if (document.querySelector('dialog[open]')) return;
    if (document.querySelector('[popover]:popover-open')) return;

    const active = document.activeElement;
    const isInput = active && (
        ['INPUT', 'SELECT', 'TEXTAREA'].includes(active.tagName) ||
        active.isContentEditable
    );

    if (event.key === 'Escape' && isInput) {
        if (active === el.searchInput && active.value) {
            active.value = '';
            updateClearSearchVisibility();
            clearTimeout(searchDebounceTimer);
            renderExtensionList();
        } else {
            active.blur();
        }
        return;
    }

    if (isInput) return;

    const pressed = [];
    if (event.ctrlKey)  pressed.push('Ctrl');
    if (event.altKey)   pressed.push('Alt');
    if (event.shiftKey) pressed.push('Shift');
    pressed.push(event.key.toUpperCase());
    const normalized = normalizeShortcut(pressed.join('+'));
    if (normalized && currentShortcuts.has(normalized)) {
        event.preventDefault();
        applyProfile(currentShortcuts.get(normalized), extensionMap).then(() => window.close());
        return;
    }

    if (event.key === '/') {
        event.preventDefault();
        el.searchInput?.focus();
        el.searchInput?.select();
        return;
    }

    if (event.ctrlKey && event.shiftKey) {
        switch (event.key.toUpperCase()) {
            case 'P': event.preventDefault(); window.open('../profiles-page/profiles-page.html', '_blank'); break;
            case 'A': event.preventDefault(); if (el.selectAllCheckbox && !el.selectAllCheckbox.disabled) el.selectAllCheckbox.click(); break;
            case 'F': event.preventDefault(); clearAllFilters(); el.searchInput?.focus(); break;
            case 'H': event.preventDefault(); openHelpModal(); break;
            case 'R': event.preventDefault(); refreshExtensionDataAndRender(); break;
        }
    }
}

// ─── Init ────────────────────────────────────────────────────────────────────

export async function initializePopup() {
    try {
        await loadPinAndReorder();

        initDialogs();
        setupFiltersAndSearch();
        setupBulkActionListeners();
        setupBulkAssignPopover();
        setupExtensionContextMenu();
        setupProfileSwitcher();

        el.extensionList?.addEventListener('click', handleExtensionListClick);
        document.addEventListener('keydown', handleGlobalKeydown);

        await refreshExtensionDataAndRender();
        el.searchInput?.focus({ preventScroll: true });

        registerKeyboardShortcuts().catch(console.error);

        const footerEl = document.getElementById('footer-info');
        if (footerEl) {
            try {
                const manifest = chrome.runtime.getManifest();
                const year = new Date().getFullYear();
                footerEl.textContent = `Version ${manifest?.version ?? '?'} | © ${year} modcore`;
            } catch {
                footerEl.textContent = `© ${new Date().getFullYear()} modcore`;
            }
        }
    } catch (e) {
        console.error('Initialization error:', e);
        Status.error('Failed to initialize popup. Please reload.', 10000);
        hideLoading();
    }
}

document.addEventListener('DOMContentLoaded', initializePopup);