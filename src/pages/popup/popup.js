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

// ─── Helpers ─────────────────────────────────────────────────────────────────

const Status = { success() {}, error() {}, info() {}, bar() {}, ...(window.Status ?? {}) };
const $ = id => document.getElementById(id);

/** Promisified chrome callback API. */
const chromeCall = (fn, ...args) => new Promise((resolve, reject) =>
    fn(...args, result => chrome.runtime.lastError
        ? reject(new Error(chrome.runtime.lastError.message))
        : resolve(result)));

const h = ModEl;

const sanitizeText = str => (str == null ? '' : String(str));
const capitalize = str => (str ? str.charAt(0).toUpperCase() + str.slice(1) : '');

const setHidden = (node, hidden) => { if (node) node.hidden = hidden; };

function makeMenuItem({ action, iconName, label, extensionId, value }) {
    const btn = h('button', 'menu-item');
    btn.type = 'button';
    btn.setAttribute('role', 'menuitem');
    btn.dataset.action = action;
    if (extensionId) btn.dataset.extensionId = extensionId;
    if (value) btn.dataset.value = value;

    btn.append(ModIcon(iconName), h('span', null, label));
    return btn;
}

function makeLink(href, text, onClick) {
    const a = h('a', null, text);
    a.href = href;
    if (onClick) a.addEventListener('click', e => { e.preventDefault(); onClick(); });
    else { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
    return a;
}

/** Arrow / Home / End navigation inside any menu container. */
function enableMenuKeyNav(container) {
    container.addEventListener('keydown', e => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
        const items = [...container.querySelectorAll('.menu-item')];
        if (!items.length) return;
        e.preventDefault();
        const idx = items.indexOf(document.activeElement);
        const next = e.key === 'Home' ? 0
            : e.key === 'End' ? items.length - 1
            : e.key === 'ArrowDown' ? (idx + 1) % items.length
            : (idx - 1 + items.length) % items.length;
        items[next].focus();
    });
}

// ─── DOM cache ───────────────────────────────────────────────────────────────

const el = {
    loadingIndicator:       $('loading-indicator'),
    extensionList:          $('extension-list'),
    extensionListHeader:    $('extension-list-header'),
    emptyState:             $('empty-state-message'),
    listStatus:             $('list-status'),
    searchInput:            $('search-input'),
    clearSearchButton:      $('clear-search-btn'),
    statusFilter:           $('status-filter'),
    bulkActionsContainer:   $('bulk-actions-container'),
    selectedCountSpan:      $('selected-count'),
    bulkAssignActionButton: $('bulk-assign-action-btn'),
    bulkAssignDropdownMenu: $('bulk-assign-dropdown-menu'),
    bulkEnableButton:       $('bulk-enable-button'),
    bulkDisableButton:      $('bulk-disable-button'),
    selectAllCheckbox:      $('select-all-checkbox'),
    detailsModal:           $('details-modal'),
    rowTemplate:            $('extension-row-template'),
    contextMenu:            $('extension-context-menu'),
    profileSwitcherBtn:     $('profile-switcher-btn'),
    profileSwitcherPopover: $('profile-switcher-popover'),
};

// ─── State ───────────────────────────────────────────────────────────────────

let searchDebounceTimer         = null;
let allFetchedExtensions = [];
const extensionMap       = new Map();
const selectedExtensionIds = new Set();
let fuse                        = null;
let contextMenuExtensionId      = null;
let permissionsDb               = null;
let pinnedIds                   = [];
let reorderIds                  = [];

const rowSelector = id => `.ext-row[data-extension-id="${CSS.escape(id)}"]`;
const findRow = id => el.extensionList?.querySelector(rowSelector(id));

// ─── Dialogs & loading ───────────────────────────────────────────────────────

// Reference-counted so overlapping operations don't hide the spinner early.
let loadingCount = 0;
function showLoading() {
    loadingCount++;
    setHidden(el.loadingIndicator, false);
}
function hideLoading() {
    loadingCount = Math.max(0, loadingCount - 1);
    if (loadingCount === 0) setHidden(el.loadingIndicator, true);
}

// ─── Pin / reorder ───────────────────────────────────────────────────────────

async function loadPinAndReorder() {
    try {
        const data = await chrome.storage.local.get(['em_pin', 'em_reorder']);
        const clean = v => (Array.isArray(v) ? v.filter(id => typeof id === 'string') : []);
        pinnedIds = clean(data.em_pin);
        reorderIds = clean(data.em_reorder);
    } catch (e) {
        console.error('loadPinAndReorder error:', e);
        pinnedIds = []; reorderIds = [];
    }
}

async function persist(key, value, errorMsg) {
    try { await chrome.storage.local.set({ [key]: value }); }
    catch (e) { console.error(`${key} save error:`, e); Status.error(errorMsg); }
}
const savePin     = () => persist('em_pin', pinnedIds, 'Could not update pin.');
const saveReorder = () => persist('em_reorder', reorderIds, 'Could not reorder extensions.');

/** One comparator for every ordering use: pinned → custom order → name. */
function makeComparator() {
    const pin = new Map(pinnedIds.map((id, i) => [id, i]));
    const ord = new Map(reorderIds.map((id, i) => [id, i]));
    const rank = (x, y) => (x === undefined ? (y === undefined ? 0 : 1) : (y === undefined ? -1 : x - y));
    return (a, b) =>
        rank(pin.get(a.id), pin.get(b.id)) ||
        rank(ord.get(a.id), ord.get(b.id)) ||
        a._searchName.localeCompare(b._searchName, undefined, { sensitivity: 'base' });
}

const computeFullOrder = () => allFetchedExtensions.slice().sort(makeComparator()).map(e => e.id);

async function togglePin(extensionId) {
    const idx = pinnedIds.indexOf(extensionId);
    if (idx >= 0) pinnedIds.splice(idx, 1);
    else pinnedIds.unshift(extensionId);
    await savePin();
    renderExtensionList();
    flashExtensionRow(extensionId);
}

async function moveExtension(extensionId, direction) {
    const displayed = filterAndSortExtensions(allFetchedExtensions);
    const idx = displayed.findIndex(e => e.id === extensionId);
    const target = displayed[direction === 'up' ? idx - 1 : idx + 1];
    if (idx < 0 || !target) return;

    const selfPinned = pinnedIds.includes(extensionId);
    if (selfPinned !== pinnedIds.includes(target.id)) return;

    const swap = (arr, a, b) => { [arr[a], arr[b]] = [arr[b], arr[a]]; };
    if (selfPinned) {
        swap(pinnedIds, pinnedIds.indexOf(extensionId), pinnedIds.indexOf(target.id));
        await savePin();
    } else {
        const order = computeFullOrder();
        swap(order, order.indexOf(extensionId), order.indexOf(target.id));
        reorderIds = order;
        await saveReorder();
    }
    renderExtensionList();
    flashExtensionRow(extensionId);
}

function flashExtensionRow(extensionId) {
    const row = findRow(extensionId);
    if (!row) return;
    row.classList.remove('flash');
    void row.offsetWidth; // restart animation
    row.classList.add('flash');
    setTimeout(() => row.classList.remove('flash'), 800);
}

// ─── Extension data ──────────────────────────────────────────────────────────

async function fetchAllExtensions() {
    if (!chrome?.management?.getAll) throw new Error('Extension management API unavailable');
    return (await chromeCall(chrome.management.getAll.bind(chrome.management))) || [];
}

function rebuildFuse(extensions) {
    fuse = new Fuse(extensions, {
        keys: [
            { name: '_searchName', weight: 0.6 },
            { name: '_searchDesc', weight: 0.25 },
            { name: '_searchId',   weight: 0.15 }
        ],
        threshold: 0.35, ignoreLocation: true, minMatchCharLength: 1
    });
}

function filterAndSortExtensions(extensions) {
    const search = (el.searchInput?.value ?? '').trim();
    const mode   = el.statusFilter?.value ?? 'all';
    const pinned = new Set(pinnedIds);

    let list = extensions.filter(ext =>
        mode === 'all' ||
        (mode === 'enabled' && ext.enabled) ||
        (mode === 'disabled' && !ext.enabled) ||
        (mode === 'pinned' && pinned.has(ext.id)));

    if (search && fuse) {
        const matched = new Set(fuse.search(search).map(r => r.item.id));
        list = list.filter(ext => matched.has(ext.id));
    }
    return list.sort(makeComparator());
}

// ─── List rendering ──────────────────────────────────────────────────────────

/** Single place that styles a row's toggle button from the extension's state. */
function applyToggleState(row, ext) {
    const btn = row.querySelector('.ext-toggle');
    const name = sanitizeText(ext.name);
    const word = ext.enabled ? 'Disable' : 'Enable';
    const userManaged = ext.mayDisable !== false;
    const label = userManaged ? `${word} ${name}` : `${name} is managed by your browser and cannot be toggled.`;

    btn.textContent = word;
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.dataset.extensionId = ext.id;
    btn.dataset.currentState = ext.enabled ? 'enabled' : 'disabled';
    btn.disabled = !userManaged;
    row.classList.toggle('is-disabled', !ext.enabled);
}

function buildExtensionRow(ext) {
    const row = el.rowTemplate?.content.firstElementChild.cloneNode(true);
    if (!row) return null;

    const name = sanitizeText(ext.name);
    const selected = selectedExtensionIds.has(ext.id);
    row.dataset.extensionId = ext.id;
    row.classList.toggle('selected', selected);

    const cb = row.querySelector('.ext-select');
    cb.dataset.extensionId = ext.id;
    cb.checked = selected;
    cb.setAttribute('aria-label', `Select ${name}`);

    ModExtIcon(row.querySelector('.ext-icon'), ext.icons);

    const nameEl = row.querySelector('.ext-name');
    nameEl.textContent = nameEl.title = name;

    applyToggleState(row, ext);

    for (const [action, text] of [['details', 'View details for'], ['more', 'More actions for']]) {
        const btn = row.querySelector(`[data-action="${action}"]`);
        btn.title = `${text} ${name}`;
        btn.setAttribute('aria-label', btn.title);
        btn.dataset.extensionId = ext.id;
    }
    return row;
}

function renderEmptyState() {
    const box = el.emptyState;
    const search = (el.searchInput?.value ?? '').trim();
    const mode = el.statusFilter?.value ?? 'all';
    const filtered = Boolean(search) || mode !== 'all';
    const pinnedOnly = mode === 'pinned' && !search;

    box.replaceChildren(h('p', 'empty-title',
        pinnedOnly ? 'No pinned extensions yet'
        : filtered ? 'No extensions match'
        : 'No extensions found'));

    if (pinnedOnly) box.append(h('p', 'empty-text', 'Open the menu on any extension and choose Pin.'));
    else if (filtered) box.append(h('p', 'empty-text', 'Try clearing your search or changing the filter.'));

    if (filtered) {
        const btn = h('button', 'btn btn-secondary btn-sm', 'Clear filters');
        btn.type = 'button';
        btn.addEventListener('click', clearAllFilters);
        box.append(btn);
    }
}

function renderExtensionList() {
    try {
        if (!el.extensionList) return;
        const list = filterAndSortExtensions(allFetchedExtensions);
        const empty = list.length === 0;

        setHidden(el.extensionListHeader, empty);
        setHidden(el.emptyState, !empty);
        el.extensionList.hidden = empty;
        if (empty) renderEmptyState();

        const frag = document.createDocumentFragment();
        for (const ext of list) {
            const row = buildExtensionRow(ext);
            if (row) frag.append(row);
        }
        el.extensionList.replaceChildren(frag);

        updateSelectAllCheckboxState();
        updateBulkActionsUI();
        el.listStatus.textContent = empty ? '' : `${list.length} extension${list.length === 1 ? '' : 's'}`;
    } catch (e) {
        console.error('renderExtensionList error:', e);
        Status.error('Error rendering extension list.');
    }
}

async function refreshExtensionDataAndRender() {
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
        // Drop selections for extensions that no longer exist.
        for (const id of selectedExtensionIds) if (!extensionMap.has(id)) selectedExtensionIds.delete(id);

        rebuildFuse(allFetchedExtensions);
        await cleanupOrphanedProfileEntries(new Set(extensionMap.keys()));
        renderExtensionList();
    } catch (e) {
        Status.bar(`Error fetching extensions: ${e?.message ?? 'Unknown error'}`);
        console.error('Extension fetch/render error:', e);
    } finally {
        hideLoading();
    }
}

// ─── Row actions ─────────────────────────────────────────────────────────────

function handleExtensionListClick(event) {
    const target = event.target;

    if (target.classList.contains('ext-select')) {
        const { extensionId: id } = target.dataset;
        if (target.checked) selectedExtensionIds.add(id);
        else selectedExtensionIds.delete(id);
        target.closest('.ext-row')?.classList.toggle('selected', target.checked);
        updateBulkActionsUI();
        updateSelectAllCheckboxState();
        return;
    }

    const btn = target.closest('button[data-action]');
    if (!btn || btn.disabled || !btn.dataset.extensionId) return;
    const { action, extensionId, currentState } = btn.dataset;

    if (action === 'toggle')    toggleExtension(extensionId, currentState === 'disabled');
    else if (action === 'details') openDetailsModal(extensionId);
    else if (action === 'more') toggleExtensionContextMenu(btn, extensionId);
}


async function toggleExtension(extensionId, enable) {
    showLoading();
    try {
        await chromeCall(chrome.management.setEnabled.bind(chrome.management), extensionId, enable);
        Status.success(`Extension ${enable ? 'enabled' : 'disabled'}.`, 2000);

        const ext = extensionMap.get(extensionId);
        if (ext) ext.enabled = enable;

        const row = findRow(extensionId);
        // Under an Enabled/Disabled filter the row must disappear, so re-render.
        if ((el.statusFilter?.value ?? 'all') === 'all' && row && ext) {
            applyToggleState(row, ext);
            flashExtensionRow(extensionId);
        } else {
            renderExtensionList();
        }
    } catch (e) {
        Status.error(`Error: ${e.message}`);
    } finally {
        hideLoading();
    }
}

function openTab(url, errorMsg) {
    try { chrome.tabs.create({ url }); }
    catch (e) { console.error(errorMsg, e); Status.error(errorMsg); }
}

const openDetailsPage = id =>
    openTab(`chrome://extensions/?id=${encodeURIComponent(id)}`, 'Failed to open extension details.');

function openOptionsPage(extensionId) {
    const url = extensionMap.get(extensionId)?.optionsUrl;
    if (url) openTab(url, 'Failed to open options page.');
    else Status.error('This extension has no options page.');
}

async function uninstallExtension(extensionId) {
    const name = sanitizeText(extensionMap.get(extensionId)?.name ?? 'this extension');
    showLoading();
    try {
        await chromeCall(chrome.management.uninstall.bind(chrome.management), extensionId, { showConfirmDialog: false });
        Status.success(`"${name}" uninstalled.`);
        selectedExtensionIds.delete(extensionId);
        pinnedIds = pinnedIds.filter(id => id !== extensionId);
        reorderIds = reorderIds.filter(id => id !== extensionId);
        savePin(); saveReorder();
        await refreshExtensionDataAndRender();
        registerKeyboardShortcuts().catch(console.error);
    } catch (e) {
        Status.error(`Error uninstalling "${name}": ${e.message}`);
    } finally {
        hideLoading();
    }
}

// ─── Extension "more" menu (native <dialog>) ─────────────────────────────────

function buildExtensionContextMenu(ext) {
    const menu = el.contextMenu;
    const add = (action, iconName, label) =>
        menu.append(makeMenuItem({ action, iconName, label, extensionId: ext.id }));
    menu.replaceChildren();

    const pinned = pinnedIds.includes(ext.id);
    const displayed = filterAndSortExtensions(allFetchedExtensions);
    const idx = displayed.findIndex(e => e.id === ext.id);
    const sameGroup = other => other && pinnedIds.includes(other.id) === pinned;

    if (ext.optionsUrl) add('options', 'settings', 'Options');
    add('pin', 'pin', pinned ? 'Unpin' : 'Pin');
    if (idx > 0 && sameGroup(displayed[idx - 1])) add('move-up', 'arrow-up', 'Move up');
    if (idx >= 0 && sameGroup(displayed[idx + 1])) add('move-down', 'arrow-down', 'Move down');
    if (ext.mayDisable !== false) add('delete', 'trash', 'Uninstall');
}

function positionContextMenu(anchorBtn) {
    const menu = el.contextMenu;
    const m = menu.getBoundingClientRect();
    const a = anchorBtn.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;

    let left = Math.min(Math.max(4, a.right - m.width), Math.max(4, vw - m.width - 4));
    let top = a.bottom + 4;
    if (top + m.height > vh - 4) top = a.top - m.height - 4;
    menu.style.left = `${left}px`;
    menu.style.top = `${Math.max(4, top)}px`;
}

function toggleExtensionContextMenu(anchorBtn, extensionId) {
    const menu = el.contextMenu;
    const ext = extensionMap.get(extensionId);
    if (!menu || !ext) return;

    if (menu.open) {
        const same = contextMenuExtensionId === extensionId;
        menu.close();
        if (same) return;
    }

    buildExtensionContextMenu(ext);
    if (!menu.children.length) return;

    contextMenuExtensionId = extensionId;
    anchorBtn.setAttribute('aria-expanded', 'true');
    menu.showModal();
    positionContextMenu(anchorBtn);
    menu.querySelector('.menu-item')?.focus({ preventScroll: true });
}

const closeExtensionContextMenu = () => { if (el.contextMenu?.open) el.contextMenu.close(); };

function setupExtensionContextMenu() {
    const menu = el.contextMenu;
    if (!menu) return;
    enableMenuKeyNav(menu);

    menu.addEventListener('click', event => {
        if (event.target === menu) return closeExtensionContextMenu();
        const btn = event.target.closest('button[data-action]');
        if (!btn) return;
        const { action, extensionId } = btn.dataset;
        closeExtensionContextMenu();

        ({
            options:     () => openOptionsPage(extensionId),
            delete:      () => uninstallExtension(extensionId),
            pin:         () => togglePin(extensionId),
            'move-up':   () => moveExtension(extensionId, 'up'),
            'move-down': () => moveExtension(extensionId, 'down'),
        })[action]?.();
    });

    menu.addEventListener('close', () => {
        menu.replaceChildren();
        menu.style.left = menu.style.top = '';
        if (contextMenuExtensionId) {
            el.extensionList
                ?.querySelector(`.more-button[data-extension-id="${CSS.escape(contextMenuExtensionId)}"]`)
                ?.setAttribute('aria-expanded', 'false');
            contextMenuExtensionId = null;
        }
    });
}

// ─── Details modal ───────────────────────────────────────────────────────────

async function loadPermissionsDb() {
    if (permissionsDb) return permissionsDb;
    try {
        const resp = await fetch(new URL('../../shared/permissions.json', import.meta.url));
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        permissionsDb = await resp.json();
    } catch (e) {
        console.error('Failed to load permissions.json:', e);
        permissionsDb = { permissions: {} };
    }
    return permissionsDb;
}

function buildDetailRow(label, value, mono = false) {
    const row = h('div', 'kv-row');
    const dd = h('div', mono ? 'kv-value mono' : 'kv-value');
    if (value instanceof Node) dd.append(value);
    else dd.textContent = value || 'None';
    row.append(h('span', 'kv-label', label), dd);
    return row;
}

const HIGH_RISK = new Set(['high', 'critical']);

function buildPermissionCard(name, description, riskLevel) {
    const card = h('div', 'perm-card');
    const header = h('div', 'perm-head');
    header.append(h('span', 'perm-name', name));
    if (riskLevel) header.append(h('span', HIGH_RISK.has(riskLevel) ? 'badge badge-solid' : 'badge', `${riskLevel} risk`));
    card.append(header, h('p', 'perm-text', description));
    return card;
}

function describeHostPattern(pattern) {
    if (pattern === '<all_urls>' || pattern === '*://*/*')
        return 'Grants access to all URLs. This is the broadest host permission possible.';
    if (/^\*:\/\//.test(pattern) || /\/\*$/.test(pattern))
        return 'Grants access to a wildcard range of URLs. This may cover many sites.';
    return 'Grants access to pages matching this URL pattern.';
}

async function openDetailsModal(extensionId) {
    const ext = extensionMap.get(extensionId);
    const modal = el.detailsModal;
    if (!ext || !modal) return;

    ModExtIcon(modal.querySelector('.details-icon'), ext.icons);
    modal.querySelector('#details-modal-title').textContent = sanitizeText(ext.name);
    modal.querySelector('.details-version').textContent = ext.version ? `v${ext.version}` : '';

    const details = $('details-panel-details');
    details.replaceChildren();
    const rows = h('div', 'kv');
    details.append(rows);
    if (ext.description) rows.append(buildDetailRow('Description', ext.description));
    rows.append(
        buildDetailRow('Status', ext.enabled ? 'Enabled' : 'Disabled'),
        buildDetailRow('Version', ext.version),
        buildDetailRow('Type', capitalize(ext.type)),
        buildDetailRow('Install Type', capitalize(ext.installType))
    );
    if (ext.mayDisable === false) rows.append(buildDetailRow('Managed', 'Cannot be disabled'));
    rows.append(buildDetailRow('Extension ID', ext.id, true));
    if (ext.homepageUrl) rows.append(buildDetailRow('Homepage', makeLink(ext.homepageUrl, ext.homepageUrl)));
    details.append(makeLink('#', 'Open in chrome://extensions', () => openDetailsPage(ext.id)));

    const permsEl = $('details-panel-permissions');
    permsEl.replaceChildren();
    const db = await loadPermissionsDb();
    const perms = ext.permissions ?? [];
    const hosts = ext.hostPermissions ?? [];

    if (!perms.length && !hosts.length) {
        permsEl.append(h('p', 'card-text', 'This extension does not request any permissions.'));
    }
    if (perms.length) {
        permsEl.append(h('h3', 'perm-heading', `Permissions (${perms.length})`));
        for (const p of perms) {
            const info = db.permissions?.[p];
            permsEl.append(buildPermissionCard(
                info?.name || p,
                info?.detailedDescription || info?.shortDescription || 'No details available for this permission.',
                info?.riskLevel));
        }
    }
    if (hosts.length) {
        permsEl.append(h('h3', 'perm-heading', `Host permissions (${hosts.length})`));
        for (const hp of hosts) permsEl.append(buildPermissionCard(hp, describeHostPattern(hp)));
    }

    modal.querySelector('[role="tab"]').click(); // always open on the first tab
    modal.showModal();
}

// ─── Menu popovers (profile switcher & bulk assign) ──────────────────────────

function openMenuPopover(popover, anchorBtn, direction = 'below') {
    popover.style.visibility = 'hidden';
    popover.showPopover();

    const a = anchorBtn.getBoundingClientRect();
    const p = popover.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;

    const below = direction === 'below' ? true
        : direction === 'above' ? false
        : a.top < p.height + 8 && vh - a.bottom > a.top;

    let top = below ? a.bottom + 4 : a.top - p.height - 4;
    top = Math.min(Math.max(4, top), Math.max(4, vh - p.height - 4));
    const left = Math.min(a.left, Math.max(4, vw - p.width - 4));

    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
    popover.style.visibility = '';
    popover.querySelector('.menu-item')?.focus({ preventScroll: true });
}

function bindPopoverToggle(popover, btn) {
    popover.addEventListener('toggle', e => btn.setAttribute('aria-expanded', String(e.newState === 'open')));
    enableMenuKeyNav(popover);
}

/** Shared open/close wiring for both popovers. */
function setupPopoverTrigger(btn, popover, populate, direction) {
    if (!btn || !popover) return;
    btn.addEventListener('click', async event => {
        event.stopPropagation();
        if (popover.matches(':popover-open')) return popover.hidePopover();
        await populate();
        openMenuPopover(popover, btn, direction);
    });
    bindPopoverToggle(popover, btn);
}

const placeholder = text => {
    const p = h('div', 'menu-note', text);
    p.setAttribute('role', 'status');
    return p;
};

async function populateProfileSwitcherPopover() {
    const popover = el.profileSwitcherPopover;
    popover.replaceChildren();
    const [{ profiles }, ids] = await Promise.all([loadProfileStore(), getOrderedProfileIds()]);

    if (!ids.length) return popover.append(placeholder('No profiles yet'));
    for (const id of ids) {
        if (profiles[id]) popover.append(makeMenuItem({
            action: 'apply-profile', iconName: 'profiles', label: sanitizeText(profiles[id].name), value: id
        }));
    }
}

function setupProfileSwitcher() {
    setupPopoverTrigger(el.profileSwitcherBtn, el.profileSwitcherPopover, populateProfileSwitcherPopover, 'below');

    el.profileSwitcherPopover?.addEventListener('click', async e => {
        const btn = e.target.closest('button[data-action="apply-profile"]');
        if (!btn) return;
        el.profileSwitcherPopover.hidePopover();
        const result = await applyProfile(btn.dataset.value, extensionMap);
        if (result.ok) {
            if (result.changed) await refreshExtensionDataAndRender();
            else renderExtensionList();
        }
    });
}

// ─── Bulk actions ────────────────────────────────────────────────────────────

function updateBulkActionsUI() {
    const count = selectedExtensionIds.size;
    setHidden(el.bulkActionsContainer, count === 0);
    if (count > 0) {
        el.selectedCountSpan.textContent = `${count} selected`;
    } else if (el.bulkAssignDropdownMenu?.matches(':popover-open')) {
        el.bulkAssignDropdownMenu.hidePopover();
    }
}

function updateSelectAllCheckboxState() {
    const box = el.selectAllCheckbox;
    if (!box) return;
    const cbs = el.extensionList?.querySelectorAll('.ext-select') ?? [];
    const checked = [...cbs].filter(cb => cb.checked).length;
    box.disabled = cbs.length === 0;
    box.checked = cbs.length > 0 && checked === cbs.length;
    box.indeterminate = checked > 0 && checked < cbs.length;
}

function handleSelectAllChange(event) {
    const checked = event.target.checked;
    el.extensionList?.querySelectorAll('.ext-row').forEach(item => {
        const { extensionId: id } = item.dataset;
        if (checked) selectedExtensionIds.add(id);
        else selectedExtensionIds.delete(id);
        item.classList.toggle('selected', checked);
        item.querySelector('.ext-select').checked = checked;
    });
    updateBulkActionsUI();
    updateSelectAllCheckboxState();
}

function clearSelection() {
    selectedExtensionIds.clear();
    el.extensionList?.querySelectorAll('.ext-row.selected').forEach(item => {
        item.classList.remove('selected');
        item.querySelector('.ext-select').checked = false;
    });
    updateBulkActionsUI();
    updateSelectAllCheckboxState();
}

async function performBulkAction(action) {
    const ids = [...selectedExtensionIds];
    if (!ids.length) return;
    const enable = action === 'enable';

    showLoading();
    try {
        const results = await Promise.allSettled(
            ids.map(id => chromeCall(chrome.management.setEnabled.bind(chrome.management), id, enable)));
        const failed = results.filter(r => r.status === 'rejected');
        failed.forEach(r => console.error('Bulk action error:', r.reason?.message));
        const ok = results.length - failed.length;

        if (failed.length) Status.error(`Done with errors. ${ok} ${action}d, ${failed.length} failed.`);
        else Status.success(`${ok} extension(s) ${action}d.`);
    } finally {
        hideLoading();
    }
    clearSelection();
    await refreshExtensionDataAndRender();
}

async function populateBulkAssignMenu() {
    const menu = el.bulkAssignDropdownMenu;
    menu.replaceChildren();
    const [{ profiles }, ids] = await Promise.all([loadProfileStore(), getOrderedProfileIds()]);

    const list = h('div', 'menu-list');
    menu.append(list);
    if (!ids.length) return list.append(placeholder('No profiles yet'));

    for (const id of ids) {
        if (profiles[id]) list.append(makeMenuItem({
            action: 'assign-profile', iconName: 'profiles', label: sanitizeText(profiles[id].name), value: id
        }));
    }
    list.append(makeMenuItem({ action: 'remove-profile', iconName: 'trash', label: 'Remove from all profiles' }));
}

function setupBulkAssignPopover() {
    const menu = el.bulkAssignDropdownMenu;
    setupPopoverTrigger(el.bulkAssignActionButton, menu, populateBulkAssignMenu, 'auto');

    menu?.addEventListener('click', async e => {
        const btn = e.target.closest('button[data-action]');
        if (!btn) return;
        const ids = new Set(selectedExtensionIds);
        menu.hidePopover();
        if (!ids.size) return;
        try {
            if (btn.dataset.action === 'assign-profile') await assignExtensionsToProfile(ids, btn.dataset.value);
            else if (btn.dataset.action === 'remove-profile') await removeExtensionsFromAllProfiles(ids);
        } catch (err) {
            console.error('Bulk assign error:', err);
        }
    });
}

// ─── Filters & search ────────────────────────────────────────────────────────

const updateClearSearchVisibility = () => {
    if (el.clearSearchButton) el.clearSearchButton.hidden = !el.searchInput?.value.trim();
};

function clearAllFilters() {
    if (el.searchInput) el.searchInput.value = '';
    if (el.statusFilter) el.statusFilter.value = 'all';
    clearTimeout(searchDebounceTimer);
    updateClearSearchVisibility();
    clearSelection();
    renderExtensionList();
}

function setupFiltersAndSearch() {
    const apply = () => { clearSelection(); renderExtensionList(); };

    el.statusFilter?.addEventListener('change', apply);
    el.searchInput?.addEventListener('input', () => {
        updateClearSearchVisibility();
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = setTimeout(apply, 150);
    });
    el.clearSearchButton?.addEventListener('click', () => {
        el.searchInput.value = '';
        updateClearSearchVisibility();
        el.searchInput.focus();
        clearTimeout(searchDebounceTimer);
        apply();
    });
    updateClearSearchVisibility();
}

function setupBulkActionListeners() {
    el.selectAllCheckbox?.addEventListener('change', handleSelectAllChange);
    el.bulkEnableButton?.addEventListener('click', () => performBulkAction('enable'));
    el.bulkDisableButton?.addEventListener('click', () => performBulkAction('disable'));
}

// ─── Keyboard shortcuts ──────────────────────────────────────────────────────

function handleGlobalKeydown(event) {
    if (document.querySelector('dialog[open], [popover]:popover-open')) return;

    const active = document.activeElement;
    const isInput = active && (['INPUT', 'SELECT', 'TEXTAREA'].includes(active.tagName) || active.isContentEditable);

    if (isInput) {
        if (event.key !== 'Escape') return;
        if (active === el.searchInput && active.value) {
            active.value = '';
            updateClearSearchVisibility();
            clearTimeout(searchDebounceTimer);
            renderExtensionList();
        } else active.blur();
        return;
    }

    // Profile shortcuts (Ctrl/Alt/Shift + key)
    // event.code keeps digits working while Shift is held (event.key would be "!" etc.).
    const codeMatch = /^(?:Key([A-Z])|Digit(\d))$/.exec(event.code);
    const keyName = codeMatch ? (codeMatch[1] ?? codeMatch[2]) : event.key.toUpperCase();
    const combo = [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', keyName]
        .filter(Boolean).join('+');
    const profileId = currentShortcuts.get(normalizeShortcut(combo));
    if (profileId) {
        event.preventDefault();
        applyProfile(profileId, extensionMap).then(() => window.close());
        return;
    }

    if (event.key === '/') {
        event.preventDefault();
        el.searchInput?.focus();
        el.searchInput?.select();
        return;
    }

    if (event.ctrlKey && event.shiftKey) {
        const actions = {
            P: () => window.open('../profiles-page/profiles-page.html', '_blank'),
            A: () => { if (!el.selectAllCheckbox?.disabled) el.selectAllCheckbox?.click(); },
            F: () => { clearAllFilters(); el.searchInput?.focus(); },
            R: refreshExtensionDataAndRender,
        };
        const run = actions[event.key.toUpperCase()];
        if (run) { event.preventDefault(); run(); }
    }
}

// ─── Init ────────────────────────────────────────────────────────────────────

// Keep the list in sync if extensions change while the popup is open.
function watchExtensionChanges() {
    let timer = null;
    const refresh = () => { clearTimeout(timer); timer = setTimeout(refreshExtensionDataAndRender, 200); };
    for (const evt of ['onInstalled', 'onUninstalled', 'onEnabled', 'onDisabled']) {
        chrome.management?.[evt]?.addListener(id => {
            // Our own toggles already update the UI; only resync for external changes.
            const known = extensionMap.get(id);
            if (evt === 'onEnabled' && known?.enabled === true) return;
            if (evt === 'onDisabled' && known?.enabled === false) return;
            refresh();
        });
    }
}

async function initializePopup() {
    try {
        await loadPinAndReorder();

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
        watchExtensionChanges();
    } catch (e) {
        console.error('Initialization error:', e);
        Status.error('Failed to initialize popup. Please reload.', 10000);
        hideLoading();
    }
}

document.addEventListener('DOMContentLoaded', initializePopup);