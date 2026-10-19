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

// ─── Constants & helpers ─────────────────────────────────────────────────────

export const DEFAULT_ICON_PLACEHOLDER = '../../shared/assets/icons/svg/updatelogo.svg';

const Status = { success() {}, error() {}, info() {}, bar() {}, ...(window.Status ?? {}) };
const $ = id => document.getElementById(id);

/** Promisified chrome callback API. */
const chromeCall = (fn, ...args) => new Promise((resolve, reject) =>
    fn(...args, result => chrome.runtime.lastError
        ? reject(new Error(chrome.runtime.lastError.message))
        : resolve(result)));

/** Tiny element factory. */
function h(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

export const sanitizeText = str => (str == null ? '' : String(str));
const capitalize = str => (str ? str.charAt(0).toUpperCase() + str.slice(1) : '');
const bestIconUrl = ext =>
    ext.icons?.length ? ext.icons.reduce((a, b) => (b.size > a.size ? b : a)).url : DEFAULT_ICON_PLACEHOLDER;

function setIcon(img, ext) {
    img.src = bestIconUrl(ext);
    img.onerror = () => { img.onerror = null; img.src = DEFAULT_ICON_PLACEHOLDER; };
}

const setHidden = (node, hidden) => { if (node) node.hidden = hidden; };

function makeMenuItem({ action, iconName, label, extensionId, value, danger = false }) {
    const btn = h('button', danger ? 'menu-item danger' : 'menu-item');
    btn.type = 'button';
    btn.setAttribute('role', 'menuitem');
    btn.dataset.action = action;
    if (extensionId) btn.dataset.extensionId = extensionId;
    if (value) btn.dataset.value = value;

    const icon = h('span', `icon icon-${iconName}`);
    icon.setAttribute('aria-hidden', 'true');
    btn.append(icon, h('span', null, label));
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

export const el = {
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
    helpModal:              $('help-modal'),
    helpModalTrigger:       $('help-modal-trigger'),
    helpModalCloseButton:   document.querySelector('#help-modal .modal-close-button'),
    detailsModal:           $('details-modal'),
    rowTemplate:            $('extension-row-template'),
    contextMenu:            $('extension-context-menu'),
    profileSwitcherBtn:     $('profile-switcher-btn'),
    profileSwitcherPopover: $('profile-switcher-popover'),
};

// ─── State ───────────────────────────────────────────────────────────────────

let searchDebounceTimer         = null;
export let allFetchedExtensions = [];
export const extensionMap       = new Map();
export const selectedExtensionIds = new Set();
let fuse                        = null;
let contextMenuExtensionId      = null;
let permissionsDb               = null;
let pinnedIds                   = [];
let reorderIds                  = [];

const rowSelector = id => `.extension-item[data-extension-id="${CSS.escape(id)}"]`;
const findRow = id => el.extensionList?.querySelector(rowSelector(id));

// ─── Dialogs & loading ───────────────────────────────────────────────────────

export function initDialogs() {
    el.helpModalTrigger?.addEventListener('click', () => el.helpModal?.showModal());
    el.helpModalCloseButton?.addEventListener('click', () => el.helpModal?.close());
    for (const dlg of [el.helpModal, el.detailsModal]) closeOnBackdropClick(dlg);
}

/** Clicking the backdrop (outside the dialog box) closes it. */
function closeOnBackdropClick(dlg) {
    dlg?.addEventListener('click', e => {
        if (e.target !== dlg) return;
        const r = dlg.getBoundingClientRect();
        const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
        if (!inside) dlg.close();
    });
}

export const openHelpModal = () => el.helpModal?.showModal();

// Reference-counted so overlapping operations don't hide the spinner early.
let loadingCount = 0;
export function showLoading() {
    loadingCount++;
    setHidden(el.loadingIndicator, false);
}
export function hideLoading() {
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

export async function fetchAllExtensions() {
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

export function filterAndSortExtensions(extensions) {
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
    const btn = row.querySelector('.toggle-button');
    const name = sanitizeText(ext.name);
    const actionWord = ext.enabled ? 'Disable' : 'Enable';
    const userManaged = ext.mayDisable !== false;
    const label = userManaged ? `${actionWord} ${name}` : `${name} is managed by your browser and cannot be toggled.`;

    btn.querySelector('.toggle-button-label').textContent = actionWord;
    btn.classList.toggle('button-danger', ext.enabled);
    btn.classList.toggle('button-success', !ext.enabled);
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.setAttribute('aria-pressed', String(ext.enabled));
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

    const cb = row.querySelector('.extension-select-checkbox');
    cb.dataset.extensionId = ext.id;
    cb.checked = selected;
    cb.setAttribute('aria-label', `Select ${name}`);

    setIcon(row.querySelector('.extension-icon'), ext);

    const nameEl = row.querySelector('.extension-name');
    nameEl.textContent = nameEl.title = name;

    applyToggleState(row, ext);

    for (const [selector, text] of [['.details-button', 'View details for'], ['.more-button', 'More actions for']]) {
        const btn = row.querySelector(selector);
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

    box.replaceChildren(h('p', null,
        pinnedOnly ? 'No pinned extensions yet.'
        : filtered ? 'No extensions match your criteria.'
        : 'No extensions found.'));

    if (pinnedOnly) box.append(h('p', null, 'Open the row menu on any extension and choose "Pin" to pin it.'));
    else if (filtered) box.append(h('p', null, 'Try clearing your search or adjusting filters.'));

    if (filtered) {
        const btn = h('button', 'button-small button-primary', 'Clear Filters');
        btn.type = 'button';
        btn.addEventListener('click', clearAllFilters);
        box.append(btn);
    }
}

export function renderExtensionList() {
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
        el.listStatus.textContent = empty
            ? 'No extensions to display.'
            : `${list.length} extension${list.length === 1 ? '' : 's'} displayed.`;
    } catch (e) {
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

export function handleExtensionListClick(event) {
    const target = event.target;

    if (target.classList.contains('extension-select-checkbox')) {
        const { extensionId: id } = target.dataset;
        if (target.checked) selectedExtensionIds.add(id);
        else selectedExtensionIds.delete(id);
        target.closest('.extension-item')?.classList.toggle('selected', target.checked);
        updateBulkActionsUI();
        updateSelectAllCheckboxState();
        return;
    }

    const btn = target.closest('button[data-action]');
    if (!btn || btn.disabled || !btn.dataset.extensionId) return;
    const { action, extensionId, currentState } = btn.dataset;

    if (action === 'toggle')       toggleExtension(extensionId, currentState === 'disabled', btn);
    else if (action === 'details') openDetailsModal(extensionId);
    else if (action === 'more')    toggleExtensionContextMenu(btn, extensionId);
}

export async function toggleExtension(extensionId, enable) {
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

export const openDetailsPage = id =>
    openTab(`chrome://extensions/?id=${encodeURIComponent(id)}`, 'Failed to open extension details.');

export function openOptionsPage(extensionId) {
    const url = extensionMap.get(extensionId)?.optionsUrl;
    if (url) openTab(url, 'Failed to open options page.');
    else Status.error('This extension has no options page.');
}

export async function uninstallExtension(extensionId) {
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
    const add = (action, iconName, label, danger = false) =>
        menu.append(makeMenuItem({ action, iconName, label, extensionId: ext.id, danger }));
    menu.replaceChildren();

    const pinned = pinnedIds.includes(ext.id);
    const displayed = filterAndSortExtensions(allFetchedExtensions);
    const idx = displayed.findIndex(e => e.id === ext.id);
    const sameGroup = other => other && pinnedIds.includes(other.id) === pinned;

    if (ext.optionsUrl) add('options', 'settings', 'Options');
    add('pin', 'pin', pinned ? 'Unpin' : 'Pin');
    if (idx > 0 && sameGroup(displayed[idx - 1])) add('move-up', 'arrow-up', 'Move up');
    if (idx >= 0 && sameGroup(displayed[idx + 1])) add('move-down', 'arrow-down', 'Move down');
    if (ext.mayDisable !== false) add('delete', 'trash', 'Uninstall', true);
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

export function toggleExtensionContextMenu(anchorBtn, extensionId) {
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

export const closeExtensionContextMenu = () => { if (el.contextMenu?.open) el.contextMenu.close(); };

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
    const row = h('div', 'detail-row');
    const dd = h('div', mono ? 'detail-value mono' : 'detail-value');
    if (value instanceof Node) dd.append(value);
    else dd.textContent = value || '—';
    row.append(h('span', 'detail-label', label), dd);
    return row;
}

function buildPermissionCard(name, description, riskLevel) {
    const card = h('div', 'permission-card');
    const header = h('div', 'permission-header');
    header.append(h('span', 'permission-name', name));
    if (riskLevel) header.append(h('span', `permission-risk risk-${riskLevel}`, riskLevel));
    card.append(header, h('p', 'permission-description', description));
    return card;
}

function describeHostPattern(pattern) {
    if (pattern === '<all_urls>' || pattern === '*://*/*')
        return 'Grants access to all URLs. This is the broadest host permission possible.';
    if (/^\*:\/\//.test(pattern) || /\/\*$/.test(pattern))
        return 'Grants access to a wildcard range of URLs. Use with care — this may cover many sites.';
    return 'Grants access to pages matching this URL pattern.';
}

function switchDetailsTab(tabName) {
    const modal = el.detailsModal;
    modal?.querySelectorAll('.details-tab').forEach(t => {
        const active = t.dataset.tab === tabName;
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', String(active));
        t.tabIndex = active ? 0 : -1;
    });
    modal?.querySelectorAll('.details-tab-content').forEach(c => { c.hidden = c.dataset.tabContent !== tabName; });
}

async function openDetailsModal(extensionId) {
    const ext = extensionMap.get(extensionId);
    const modal = el.detailsModal;
    if (!ext || !modal) return;

    setIcon(modal.querySelector('.details-icon'), ext);
    modal.querySelector('#details-modal-title').textContent = sanitizeText(ext.name);
    modal.querySelector('.details-version').textContent = ext.version ? `v${ext.version}` : '';

    const details = modal.querySelector('[data-tab-content="details"]');
    details.replaceChildren();
    if (ext.description) details.append(buildDetailRow('Description', ext.description));
    details.append(
        buildDetailRow('Status', ext.enabled ? 'Enabled' : 'Disabled'),
        buildDetailRow('Version', ext.version),
        buildDetailRow('Type', capitalize(ext.type)),
        buildDetailRow('Install Type', capitalize(ext.installType))
    );
    if (ext.mayDisable === false) details.append(buildDetailRow('Managed', 'Cannot be disabled'));
    details.append(buildDetailRow('Extension ID', ext.id, true));
    if (ext.homepageUrl) details.append(buildDetailRow('Homepage', makeLink(ext.homepageUrl, ext.homepageUrl)));

    const footer = h('div', 'details-footer');
    footer.append(makeLink('#', 'Open in chrome://extensions →', () => openDetailsPage(ext.id)));
    details.append(footer);

    const permsEl = modal.querySelector('[data-tab-content="permissions"]');
    permsEl.replaceChildren();
    const db = await loadPermissionsDb();
    const perms = ext.permissions ?? [];
    const hosts = ext.hostPermissions ?? [];

    if (!perms.length && !hosts.length) {
        permsEl.append(h('p', 'permission-empty', 'This extension does not request any permissions.'));
    }
    if (perms.length) {
        permsEl.append(h('h3', 'permissions-heading', `Permissions (${perms.length})`));
        for (const p of perms) {
            const info = db.permissions?.[p];
            permsEl.append(buildPermissionCard(
                info?.name || p,
                info?.detailedDescription || info?.shortDescription || 'No details available for this permission.',
                info?.riskLevel));
        }
    }
    if (hosts.length) {
        permsEl.append(h('h3', 'permissions-heading', `Host Permissions (${hosts.length})`));
        for (const hp of hosts) permsEl.append(buildPermissionCard(hp, describeHostPattern(hp)));
    }

    switchDetailsTab('details');
    modal.showModal();
}

function setupDetailsModal() {
    const modal = el.detailsModal;
    if (!modal) return;
    modal.querySelector('.modal-close-button')?.addEventListener('click', () => modal.close());

    const tablist = modal.querySelector('.details-tabs');
    tablist?.addEventListener('click', e => {
        const tab = e.target.closest('.details-tab');
        if (tab) switchDetailsTab(tab.dataset.tab);
    });
    tablist?.addEventListener('keydown', e => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        const tabs = [...tablist.querySelectorAll('.details-tab')];
        const idx = tabs.indexOf(document.activeElement);
        if (idx < 0) return;
        e.preventDefault();
        const next = tabs[(idx + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
        next.focus();
        switchDetailsTab(next.dataset.tab);
    });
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
    const p = h('div', 'context-menu-placeholder', text);
    p.setAttribute('role', 'status');
    return p;
};

async function populateProfileSwitcherPopover() {
    const popover = el.profileSwitcherPopover;
    popover.replaceChildren();
    const [{ profiles }, ids] = await Promise.all([loadProfileStore(), getOrderedProfileIds()]);

    if (!ids.length) return popover.append(placeholder('No profiles yet.'));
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

export function updateBulkActionsUI() {
    const count = selectedExtensionIds.size;
    setHidden(el.bulkActionsContainer, count === 0);
    if (count > 0) {
        el.selectedCountSpan.textContent = `${count} selected`;
    } else if (el.bulkAssignDropdownMenu?.matches(':popover-open')) {
        el.bulkAssignDropdownMenu.hidePopover();
    }
}

export function updateSelectAllCheckboxState() {
    const box = el.selectAllCheckbox;
    if (!box) return;
    const cbs = el.extensionList?.querySelectorAll('.extension-select-checkbox') ?? [];
    const checked = [...cbs].filter(cb => cb.checked).length;
    box.disabled = cbs.length === 0;
    box.checked = cbs.length > 0 && checked === cbs.length;
    box.indeterminate = checked > 0 && checked < cbs.length;
}

export function handleSelectAllChange(event) {
    const checked = event.target.checked;
    el.extensionList?.querySelectorAll('.extension-item').forEach(item => {
        const { extensionId: id } = item.dataset;
        if (checked) selectedExtensionIds.add(id);
        else selectedExtensionIds.delete(id);
        item.classList.toggle('selected', checked);
        item.querySelector('.extension-select-checkbox').checked = checked;
    });
    updateBulkActionsUI();
    updateSelectAllCheckboxState();
}

export function clearSelection() {
    selectedExtensionIds.clear();
    el.extensionList?.querySelectorAll('.extension-item.selected').forEach(item => {
        item.classList.remove('selected');
        item.querySelector('.extension-select-checkbox').checked = false;
    });
    updateBulkActionsUI();
    updateSelectAllCheckboxState();
}

export async function performBulkAction(action) {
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

    const list = h('div', 'submenu');
    menu.append(list);
    if (!ids.length) return list.append(placeholder('No profiles yet.'));

    for (const id of ids) {
        if (profiles[id]) list.append(makeMenuItem({
            action: 'assign-profile', iconName: 'profiles', label: sanitizeText(profiles[id].name), value: id
        }));
    }
    list.append(makeMenuItem({ action: 'remove-profile', iconName: 'trash', label: 'Remove from all Profiles', danger: true }));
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

const updateClearSearchVisibility = () =>
    el.clearSearchButton?.classList.toggle('visible', Boolean(el.searchInput?.value.trim()));

export function clearAllFilters() {
    if (el.searchInput) el.searchInput.value = '';
    if (el.statusFilter) el.statusFilter.value = 'all';
    clearTimeout(searchDebounceTimer);
    updateClearSearchVisibility();
    clearSelection();
    renderExtensionList();
}

export function setupFiltersAndSearch() {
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

export function setupBulkActionListeners() {
    el.selectAllCheckbox?.addEventListener('change', handleSelectAllChange);
    el.bulkEnableButton?.addEventListener('click', () => performBulkAction('enable'));
    el.bulkDisableButton?.addEventListener('click', () => performBulkAction('disable'));
}

// ─── Keyboard shortcuts ──────────────────────────────────────────────────────

export function handleGlobalKeydown(event) {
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
            H: openHelpModal,
            R: refreshExtensionDataAndRender,
        };
        const run = actions[event.key.toUpperCase()];
        if (run) { event.preventDefault(); run(); }
    }
}

// ─── Init ────────────────────────────────────────────────────────────────────

function setFooterInfo() {
    const footer = $('footer-info');
    if (!footer) return;
    const year = new Date().getFullYear();
    let version = '';
    try { version = `Version ${chrome.runtime.getManifest()?.version ?? '?'} | `; } catch { /* manifest unavailable */ }
    footer.textContent = `${version}© ${year} modcore`;
}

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

export async function initializePopup() {
    try {
        await loadPinAndReorder();

        initDialogs();
        setupDetailsModal();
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
        setFooterInfo();
    } catch (e) {
        console.error('Initialization error:', e);
        Status.error('Failed to initialize popup. Please reload.', 10000);
        hideLoading();
    }
}

document.addEventListener('DOMContentLoaded', initializePopup);