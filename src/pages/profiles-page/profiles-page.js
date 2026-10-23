/**
 * profiles-page.js – modcore Profile Management Page
 */

'use strict';

import {
    loadProfileStore, getOrderedProfileIds, getProfileById,
    createProfile, updateProfile, deleteProfiles, duplicateProfile, isProfileNameTaken,
    applyProfile,
    normalizeShortcut, getExistingShortcuts, validateShortcut,
    registerKeyboardShortcuts, cleanupOrphanedProfileEntries
} from '../../shared/profiles.js';

// ─── Constants & small helpers ───────────────────────────────────────────────

const ICON_BASE = '../../shared/assets/icons/svg/';
const DEFAULT_ICON_PLACEHOLDER = `${ICON_BASE}updatelogo.svg`;
const MAX_NAME_LENGTH = 50;
const SELF_EXT_ID = chrome.runtime.id;

const Status = { success() {}, error() {}, info() {}, ...(window.Status ?? {}) };
const $ = id => document.getElementById(id);
const sanitizeText = s => (s == null ? '' : String(s));
const show = (node, visible) => { if (node) node.hidden = !visible; };

function h(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

function icon(name) {
    const img = h('img');
    img.src = `${ICON_BASE}${name}.svg`;
    img.alt = '';
    img.setAttribute('aria-hidden', 'true');
    return img;
}

function debounce(fn, ms) {
    let timer;
    return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
}

const chromeCall = (fn, ...args) => new Promise((resolve, reject) =>
    fn(...args, r => chrome.runtime.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve(r)));

// ─── DOM cache ───────────────────────────────────────────────────────────────

const el = {
    loading:         $('loading-indicator'),
    mainView:        $('main-view'),
    live:            $('aria-live-region'),
    newName:         $('new-profile-name'),
    addBtn:          $('add-profile-btn'),
    fromStateBtn:    $('create-from-state-btn'),
    statTotal:       $('stat-total'),
    statShortcuts:   $('stat-with-shortcut'),
    toolbar:         $('profile-list-toolbar'),
    list:            $('profile-management-list'),
    noProfiles:      $('no-profiles-msg'),
    noSearch:        $('no-search-results-msg'),
    search:          $('profile-search-input'),
    clearSearch:     $('clear-search-btn'),
    clearSearchAlt:  $('clear-search-btn-alt'),
    selectAll:       $('select-all-profiles-checkbox'),
    bulkDelete:      $('modal-bulk-delete-profiles-btn'),
    // config view
    config:          $('profile-config-section'),
    cfgTitle:        $('profile-config-title'),
    cfgName:         $('profile-config-name-input'),
    cfgShortcut:     $('profile-config-shortcut-input'),
    cfgShortcutMsg:  $('profile-config-shortcut-message'),
    cfgSearch:       $('profile-config-search'),
    cfgExtList:      $('profile-config-extension-list'),
    cfgNoResults:    document.querySelector('.config-no-results'),
    cfgSummary:      $('config-summary-content'),
    cfgEmptyWarn:    $('config-empty-warning'),
    cfgDirty:        $('config-dirty-indicator'),
    saveBtn:         $('save-profile-config-btn'),
    backBtn:         $('back-to-profiles-btn'),
    recordBtn:       $('shortcut-record-btn'),
    clearShortcut:   $('shortcut-clear-btn'),
    selectAllExts:   $('config-select-all-btn'),
    selectNoneExts:  $('config-select-none-btn'),
};

// ─── State ───────────────────────────────────────────────────────────────────

const selectedIds   = new Set();
const extensionMap  = new Map();
const cfgChecked    = new Map();   // pending checkbox changes while configuring
let allExtensions   = [];
let cfgExtensions   = [];
let extensionFuse   = null;
let configuringId   = null;
let isDirty         = false;
let filterText      = '';
let recording       = false;
let focusedIndex    = -1;
let previousShortcutValue = '';

// ─── Accessibility helpers ───────────────────────────────────────────────────

function announce(message) {
    el.live.textContent = '';
    requestAnimationFrame(() => requestAnimationFrame(() => { el.live.textContent = message; }));
}

let busyCount = 0;
function setBusy(busy) {
    busyCount = Math.max(0, busyCount + (busy ? 1 : -1));
    const active = busyCount > 0;
    show(el.loading, active);
    el.list.setAttribute('aria-busy', String(active));
}

// ═════════════════════════════════════════════════════════════════════════════
// DIALOGS (confirm / prompt)
// ═════════════════════════════════════════════════════════════════════════════

const dialogs = {
    confirm: { modal: $('custom-confirm-modal'), msg: $('custom-confirm-message'), title: $('custom-confirm-title'), focus: $('custom-confirm-no') },
    prompt:  { modal: $('custom-prompt-modal'),  msg: $('custom-prompt-message'),  title: $('custom-prompt-title'),  focus: $('custom-prompt-input') },
};
const promptInput = $('custom-prompt-input');
let activeDialog = null;   // { type, resolve, returnFocus }

function trapFocus(modal, event) {
    if (event.key !== 'Tab') return;
    const items = modal.querySelectorAll('button:not(:disabled), input:not(:disabled), [href], [tabindex]:not([tabindex="-1"])');
    if (!items.length) return;
    const first = items[0], last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}

function closeDialog(value) {
    if (!activeDialog) return;
    const { type, resolve, returnFocus } = activeDialog;
    const { modal } = dialogs[type];
    activeDialog = null;

    modal.classList.remove('visible');
    modal.setAttribute('aria-hidden', 'true');
    setTimeout(() => { if (!modal.classList.contains('visible')) modal.hidden = true; }, 200);
    resolve(value);
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
}

function openDialog(type, message, title, defaultValue = '') {
    closeDialog(type === 'confirm' ? false : null); // never stack dialogs
    const d = dialogs[type];
    d.title.textContent = title;
    d.msg.textContent = message;
    if (type === 'prompt') promptInput.value = defaultValue;

    d.modal.hidden = false;
    d.modal.setAttribute('aria-hidden', 'false');
    requestAnimationFrame(() => { d.modal.classList.add('visible'); d.focus.focus(); if (type === 'prompt') promptInput.select(); });

    return new Promise(resolve => { activeDialog = { type, resolve, returnFocus: document.activeElement }; });
}

const showConfirm = (message, title = 'Confirm') => openDialog('confirm', message, title);
const showPrompt = (message, defaultValue = '', title = 'Input Required') => openDialog('prompt', message, title, defaultValue);

function initDialogs() {
    $('custom-confirm-yes').addEventListener('click', () => closeDialog(true));
    $('custom-confirm-no').addEventListener('click', () => closeDialog(false));
    $('custom-prompt-ok').addEventListener('click', () => closeDialog(promptInput.value));
    $('custom-prompt-cancel').addEventListener('click', () => closeDialog(null));

    for (const [type, { modal }] of Object.entries(dialogs)) {
        const cancelValue = type === 'confirm' ? false : null;
        modal.addEventListener('click', e => { if (e.target === modal) closeDialog(cancelValue); });
        modal.addEventListener('keydown', e => {
            trapFocus(modal, e);
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeDialog(cancelValue); }
        });
    }
    promptInput.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); closeDialog(promptInput.value); }
    });
}

// ═════════════════════════════════════════════════════════════════════════════
// EXTENSION DATA
// ═════════════════════════════════════════════════════════════════════════════

async function refreshExtensionData() {
    const all = (await chromeCall(chrome.management.getAll.bind(chrome.management))) || [];

    allExtensions = all.filter(ext => ext.id !== SELF_EXT_ID);
    extensionMap.clear();
    for (const ext of allExtensions) {
        ext._searchName = (ext.name ?? '').toLowerCase();
        ext._searchDesc = (ext.description ?? '').toLowerCase();
        ext._searchId   = (ext.id ?? '').toLowerCase();
        extensionMap.set(ext.id, ext);
    }

    await cleanupOrphanedProfileEntries(new Set(extensionMap.keys()));

    extensionFuse = new Fuse(allExtensions.filter(ext => ext.mayDisable), {
        keys: ['name', 'description', 'id'], threshold: 0.3, ignoreLocation: true
    });
}

// ═════════════════════════════════════════════════════════════════════════════
// PROFILE LIST VIEW
// ═════════════════════════════════════════════════════════════════════════════

function updateStats(profiles) {
    const list = Object.values(profiles);
    el.statTotal.textContent = String(list.length);
    el.statShortcuts.textContent = String(list.filter(p => p.shortcut).length);
}

function buildProfileRow(profile, index) {
    const { id } = profile;
    const name = sanitizeText(profile.name);
    const selected = selectedIds.has(id);

    const li = h('li', selected ? 'profile-list-item selected' : 'profile-list-item');
    li.dataset.profileid = id;
    li.dataset.index = index;
    li.tabIndex = -1;
    li.setAttribute('role', 'listitem');

    const cb = h('input', 'profile-select-checkbox');
    cb.type = 'checkbox';
    cb.checked = selected;
    cb.dataset.profileid = id;
    cb.setAttribute('aria-label', `Select profile ${name}`);

    const details = h('div', 'profile-item-details');
    details.title = name;
    details.append(h('span', 'profile-item-name', name));

    const meta = h('div', 'profile-item-meta');
    const managed = Object.keys(profile.extensionStates).filter(extId => extensionMap.has(extId)).length;
    if (managed === 0) {
        const warn = h('span', 'profile-empty-warning', 'Empty');
        warn.title = 'No extensions in this profile';
        meta.append(warn);
    }
    if (profile.shortcut) {
        const sc = h('span', 'profile-item-shortcut');
        sc.append(icon('keyboard'), ` ${sanitizeText(profile.shortcut)}`);
        sc.setAttribute('aria-label', `Shortcut: ${profile.shortcut}`);
        meta.append(sc);
    }
    details.append(meta);

    const actions = h('div', 'profile-item-actions');
    const buttons = [
        { action: 'apply',     cls: 'button-success', text: 'Apply',       title: `Apply profile "${name}"` },
        { action: 'configure', cls: 'icon-only',      icon: 'settings',    title: `Configure "${name}"` },
        { action: 'duplicate', cls: 'icon-only',      icon: 'copy',        title: `Duplicate "${name}"` },
        { action: 'delete',    cls: 'button-danger icon-only', icon: 'trash', title: `Delete "${name}"` },
    ];
    for (const b of buttons) {
        const btn = h('button', `button-small ${b.cls}`, b.text);
        btn.type = 'button';
        btn.title = b.title;
        btn.setAttribute('aria-label', b.title);
        btn.dataset.action = b.action;
        btn.dataset.profileid = id;
        if (b.icon) btn.prepend(icon(b.icon));
        actions.append(btn);
    }

    li.append(cb, details, actions);
    return li;
}

async function renderProfileList() {
    const [{ profiles }, orderedIds] = await Promise.all([loadProfileStore(), getOrderedProfileIds()]);
    const total = orderedIds.length;

    updateStats(profiles);
    for (const id of selectedIds) if (!profiles[id]) selectedIds.delete(id);

    let ids = orderedIds;
    if (filterText && total) {
        const fuse = new Fuse(orderedIds.map(id => profiles[id]), { keys: ['name'], threshold: 0.3, ignoreLocation: true });
        const hits = new Set(fuse.search(filterText, { limit: 100 }).map(r => r.item.id));
        ids = orderedIds.filter(id => hits.has(id));
    }

    show(el.toolbar, total > 0);
    show(el.noProfiles, total === 0);
    show(el.noSearch, total > 0 && ids.length === 0);
    show(el.list, ids.length > 0);
    focusedIndex = -1;

    if (!ids.length) {
        el.list.replaceChildren();
        updateBulkUI();
        if (total > 0) announce('No profiles match your search.');
        return;
    }

    const frag = document.createDocumentFragment();
    ids.forEach((id, i) => frag.append(buildProfileRow(profiles[id], i)));
    el.list.replaceChildren(frag);
    updateBulkUI();

    if (filterText && ids.length !== total) announce(`${ids.length} of ${total} profiles match your search.`);
}

/** Re-render and re-register shortcuts after any data change. */
const refreshAfterChange = () => Promise.all([renderProfileList(), registerKeyboardShortcuts()]);

function focusRow(id) {
    el.list.querySelector(`li[data-profileid="${CSS.escape(id)}"] .profile-select-checkbox`)?.focus();
}

function updateBulkUI() {
    const count = selectedIds.size;
    const total = el.list.querySelectorAll('.profile-select-checkbox').length;

    el.bulkDelete.classList.toggle('visible', count > 0);
    el.bulkDelete.disabled = count === 0;
    el.bulkDelete.replaceChildren(icon('trash'), count ? ` Delete (${count})` : ' Delete Selected');
    el.bulkDelete.setAttribute('aria-label', count ? `Delete ${count} selected profiles` : 'Delete selected profiles');

    el.selectAll.checked = total > 0 && count === total;
    el.selectAll.indeterminate = count > 0 && count < total;
    el.selectAll.disabled = total === 0;
}

function setRowSelected(id, selected, li) {
    if (selected) selectedIds.add(id); else selectedIds.delete(id);
    li?.classList.toggle('selected', selected);
}

function handleSelectAll(event) {
    const checked = event.target.checked;
    el.list.querySelectorAll('.profile-select-checkbox').forEach(cb => {
        cb.checked = checked;
        setRowSelected(cb.dataset.profileid, checked, cb.closest('li'));
    });
    updateBulkUI();
    announce(checked ? 'All profiles selected' : 'All profiles deselected');
}

const rowActions = {
    apply:     id => applyProfileAndRefresh(id),
    configure: id => openConfigView(id),
    duplicate: id => duplicateExisting(id),
    delete:    id => deleteWithConfirm([id]),
};

function handleListClick(event) {
    const li = event.target.closest('li[data-profileid]');
    if (li) focusedIndex = Number(li.dataset.index);

    if (event.target.matches('.profile-select-checkbox')) {
        setRowSelected(event.target.dataset.profileid, event.target.checked, li);
        updateBulkUI();
        return;
    }
    const btn = event.target.closest('button[data-action]');
    if (btn) rowActions[btn.dataset.action]?.(btn.dataset.profileid);
}

// ═════════════════════════════════════════════════════════════════════════════
// PROFILE CRUD
// ═════════════════════════════════════════════════════════════════════════════

async function validateName(raw, excludeId = null) {
    const name = sanitizeText(raw).trim();
    const fail = msg => { Status.error(msg); return null; };
    if (!name) return fail('Profile name cannot be empty.');
    if (name.length > MAX_NAME_LENGTH) return fail(`Profile name must be ${MAX_NAME_LENGTH} characters or fewer.`);
    if (await isProfileNameTaken(name, excludeId)) return fail(`Profile "${name}" already exists.`);
    return name;
}

async function createAndShow(name, extensionStates, successMessage) {
    const id = await createProfile(name, extensionStates);
    if (!id) { Status.error('Could not create profile.'); return null; }

    filterText = '';
    el.search.value = '';
    await refreshAfterChange();
    Status.success(successMessage);
    announce(successMessage);
    focusRow(id);
    return id;
}

async function addProfile(rawName) {
    const name = await validateName(rawName);
    return name ? Boolean(await createAndShow(name, {}, `Profile "${name}" added.`)) : false;
}

async function createFromCurrentState() {
    const input = await showPrompt('Enter a name for the new profile:', 'Current State Profile', 'Create Profile from Current State');
    if (input === null) return;
    const name = await validateName(input);
    if (!name) return;

    const states = {};
    for (const ext of allExtensions) if (ext.mayDisable) states[ext.id] = ext.enabled;
    await createAndShow(name, states, `Profile "${name}" created from current state.`);
}

async function duplicateExisting(sourceId) {
    const id = await duplicateProfile(sourceId);
    if (!id) return Status.error('Source profile not found.');

    await refreshAfterChange();
    const copy = await getProfileById(id);
    const message = `Profile duplicated as "${sanitizeText(copy?.name)}".`;
    Status.success(message);
    announce(message);
    focusRow(id);
}

async function deleteWithConfirm(ids) {
    if (!ids.length) return;
    const { profiles } = await loadProfileStore();
    const names = ids.map(id => profiles[id] && `"${sanitizeText(profiles[id].name)}"`).filter(Boolean).join(', ');

    const ok = await showConfirm(`Delete ${ids.length} profile(s)?\n\n${names}\n\nThis cannot be undone.`, 'Delete Profiles');
    if (!ok) return Status.info('Deletion cancelled.');

    const deleted = await deleteProfiles(ids);
    if (!deleted) return Status.error('Could not delete profiles.');

    ids.forEach(id => selectedIds.delete(id));
    await renderProfileList();
    const message = `${deleted} profile${deleted === 1 ? '' : 's'} deleted.`;
    Status.success(message);
    announce(message);

    const next = el.list.querySelector('.profile-select-checkbox');
    (next ?? el.newName).focus();
}

async function applyProfileAndRefresh(profileId) {
    setBusy(true);
    try {
        await applyProfile(profileId, extensionMap);
        await refreshExtensionData();
        await renderProfileList();
    } finally {
        setBusy(false);
    }
}

// ═════════════════════════════════════════════════════════════════════════════
// CONFIG VIEW
// ═════════════════════════════════════════════════════════════════════════════

function setDirty(dirty) {
    isDirty = dirty;
    show(el.cfgDirty, dirty);
    el.saveBtn.classList.toggle('button-primary-dirty', dirty);
}
const markDirty = () => { if (!isDirty) setDirty(true); };

function showShortcutMessage(msg, type) {
    const m = el.cfgShortcutMsg;
    m.className = `feedback-message ${type === 'success' ? 'success-message' : type === 'error' ? 'error-message' : 'info-message'}`;
    m.textContent = sanitizeText(msg);
    m.hidden = false;
}
function hideShortcutMessage() {
    el.cfgShortcutMsg.textContent = '';
    el.cfgShortcutMsg.hidden = true;
}

async function openConfigView(profileId) {
    const profile = await getProfileById(profileId);
    if (!profile) return renderProfileList();

    configuringId = profileId;
    setDirty(false);
    cfgChecked.clear();

    show(el.mainView, false);
    show(el.config, true);

    el.cfgTitle.textContent = `Configure: ${sanitizeText(profile.name)}`;
    el.cfgName.value = profile.name;
    el.cfgShortcut.value = normalizeShortcut(profile.shortcut) ?? '';
    el.cfgSearch.value = '';
    hideShortcutMessage();

    cfgExtensions = allExtensions
        .filter(ext => ext.mayDisable)
        .sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' }));

    renderConfigList(profile.extensionStates);
    renderSummary(profile.extensionStates);
    el.cfgName.focus();
}

async function closeConfigView() {
    if (isDirty && !(await showConfirm('You have unsaved changes. Discard them and go back?', 'Unsaved Changes'))) return;

    configuringId = null;
    setDirty(false);
    stopRecording();
    show(el.config, false);
    show(el.mainView, true);
    await renderProfileList();
    el.newName.focus();
}

function renderSummary(states = {}) {
    const ids = Object.keys(states).filter(id => extensionMap.has(id));
    const enabled = ids.filter(id => states[id]).length;

    const stat = (n, label) => {
        const div = h('div', 'summary-stat');
        div.append(h('span', 'summary-number', String(n)), h('span', 'summary-label', label));
        return div;
    };
    el.cfgSummary.replaceChildren(stat(enabled, 'Enabled'), stat(ids.length - enabled, 'Disabled'), stat(ids.length, 'Total'));
    show(el.cfgEmptyWarn, ids.length === 0);
}

function buildConfigRow(ext, checked, term) {
    const item = h('div', 'profile-config-extension-item');
    item.dataset.extensionId = ext.id;
    item.setAttribute('role', 'listitem');

    const cb = h('input', 'profile-config-ext-checkbox');
    cb.type = 'checkbox';
    cb.id = `profile-cfg-ext-${ext.id}`;
    cb.dataset.extensionId = ext.id;
    cb.checked = checked;

    const img = h('img', 'extension-icon-small');
    img.alt = '';
    img.loading = 'lazy';
    img.src = ext.icons?.find(i => i.size >= 16)?.url || DEFAULT_ICON_PLACEHOLDER;
    img.onerror = () => { img.onerror = null; img.src = DEFAULT_ICON_PLACEHOLDER; };

    const name = ext.name || '';
    const label = h('label');
    label.htmlFor = cb.id;
    label.title = name;
    const at = term ? name.toLowerCase().indexOf(term) : -1;
    if (at >= 0) label.append(name.slice(0, at), h('mark', null, name.slice(at, at + term.length)), name.slice(at + term.length));
    else label.textContent = name;

    item.append(cb, img, label);
    return item;
}

/** `states` is the saved profile state; pending UI changes in cfgChecked win over it. */
function renderConfigList(states) {
    const term = el.cfgSearch.value.toLowerCase().trim();
    const exts = !term ? cfgExtensions
        : extensionFuse ? extensionFuse.search(term, { limit: 200 }).map(r => r.item)
        : cfgExtensions.filter(e => e._searchName.includes(term) || e._searchDesc.includes(term) || e._searchId.includes(term));

    const frag = document.createDocumentFragment();
    for (const ext of exts) frag.append(buildConfigRow(ext, resolveChecked(ext, states), term));
    el.cfgExtList.replaceChildren(frag);
    show(el.cfgNoResults, exts.length === 0);
}

const resolveChecked = (ext, states) => cfgChecked.get(ext.id) ?? states?.[ext.id] ?? ext.enabled;

// The saved states are re-read only when needed, then cached for the open config view.
let cfgSavedStates = {};
async function rerenderConfigList() {
    cfgSavedStates = (await getProfileById(configuringId))?.extensionStates ?? {};
    renderConfigList(cfgSavedStates);
}

async function saveConfig() {
    if (!configuringId) return;
    const profile = await getProfileById(configuringId);
    if (!profile) return;

    const name = await validateName(el.cfgName.value, configuringId);
    if (!name) return;

    const rawShortcut = el.cfgShortcut.value.trim();
    let shortcut = null;
    if (rawShortcut) {
        const result = validateShortcut(rawShortcut, await getExistingShortcuts(configuringId));
        if (!result.isValid) return showShortcutMessage(result.message, 'error');
        shortcut = result.normalizedShortcut;
    }

    // Merge so entries for extensions not shown here are preserved.
    const extensionStates = { ...profile.extensionStates };
    for (const ext of cfgExtensions) extensionStates[ext.id] = resolveChecked(ext, profile.extensionStates);

    if (!(await updateProfile(configuringId, { name, extensionStates, shortcut }))) {
        return Status.error('Could not save profile.');
    }

    cfgChecked.clear();
    setDirty(false);
    el.cfgTitle.textContent = `Configure: ${name}`;
    el.cfgName.value = name;
    el.cfgShortcut.value = shortcut ?? '';
    renderSummary(extensionStates);
    Status.success(`Saved "${name}".`);
    announce(`Profile ${name} saved.`);
}

// ─── Shortcut recording ──────────────────────────────────────────────────────

function setRecording(on) {
    recording = on;
    el.cfgShortcut.classList.toggle('recording', on);
    el.cfgShortcut.placeholder = on ? 'Press keys…' : 'Click Record to capture';
    el.recordBtn.classList.toggle('recording', on);
    el.recordBtn.setAttribute('aria-pressed', String(on));
    el.recordBtn.replaceChildren(icon('keyboard'), on ? ' Stop' : ' Record');
}
const stopRecording = () => setRecording(false);

function startRecording() {
    previousShortcutValue = el.cfgShortcut.value;
    el.cfgShortcut.value = '';
    setRecording(true);
    el.cfgShortcut.focus();
    showShortcutMessage('Press a combination like Ctrl+Shift+P. Press Esc to cancel.', 'info');
}

function cancelRecording() {
    el.cfgShortcut.value = previousShortcutValue;
    stopRecording();
    hideShortcutMessage();
}

async function handleRecordKeydown(event) {
    if (!recording) return;
    event.preventDefault();

    if (event.key === 'Escape') { cancelRecording(); return; }
    if (['Control', 'Alt', 'Shift', 'Meta', 'Tab', 'CapsLock', 'OS'].includes(event.key)) return;

    const error = !event.ctrlKey && !event.altKey ? 'Shortcut must include Ctrl or Alt.'
        : !event.shiftKey ? 'Shortcut must include Shift.'
        : null;
    if (error) return showShortcutMessage(error, 'error');

    // event.code stays correct with Shift held (event.key would be "!" for Shift+1).
    const m = /^(?:Key([A-Z])|Digit(\d))$/.exec(event.code);
    if (!m) return showShortcutMessage('Only single letters and numbers are allowed.', 'error');

    const combo = ['Ctrl', 'Alt', 'Shift'].filter(mod => event[`${mod.toLowerCase()}Key`]).concat(m[1] ?? m[2]).join('+');
    el.cfgShortcut.value = combo;
    stopRecording();

    const result = validateShortcut(combo, await getExistingShortcuts(configuringId));
    showShortcutMessage(result.message, result.isValid ? 'success' : 'error');
    if (result.isValid) markDirty();
}

// ═════════════════════════════════════════════════════════════════════════════
// KEYBOARD NAVIGATION
// ═════════════════════════════════════════════════════════════════════════════

function handleListKeydown(event) {
    const items = [...el.list.querySelectorAll('li[data-profileid]')];
    const active = document.activeElement;
    const inList = Boolean(active?.closest('#profile-management-list'));
    const fromOutside = active === el.search || active === el.selectAll;
    if (!items.length || (!inList && !fromOutside)) return;

    const focusAt = idx => {
        focusedIndex = Math.max(0, Math.min(idx, items.length - 1));
        (items[focusedIndex].querySelector('.profile-select-checkbox') ?? items[focusedIndex]).focus();
    };

    if (!inList) {
        if (event.key === 'ArrowDown') { event.preventDefault(); focusAt(0); }
        return;
    }

    const current = items.findIndex(li => li.contains(active));
    if (current >= 0) focusedIndex = current;
    const onCheckbox = active.classList.contains('profile-select-checkbox');

    switch (event.key) {
        case 'ArrowDown': event.preventDefault(); focusAt(focusedIndex + 1); break;
        case 'ArrowUp':   event.preventDefault(); focusAt(focusedIndex - 1); break;
        case 'Home':      event.preventDefault(); focusAt(0); break;
        case 'End':       event.preventDefault(); focusAt(items.length - 1); break;
        case 'Enter': {
            if (onCheckbox) return;
            const id = active.closest('li')?.dataset.profileid;
            if (id) { event.preventDefault(); openConfigView(id); }
            break;
        }
        case 'Delete': {
            const id = onCheckbox ? active.dataset.profileid : null;
            if (id && selectedIds.has(id)) { event.preventDefault(); deleteWithConfirm([id]); }
            break;
        }
    }
}

function handleGlobalKeydown(event) {
    if (activeDialog) return;
    const active = document.activeElement;
    const isInput = active && ['INPUT', 'SELECT', 'TEXTAREA'].includes(active.tagName);
    const configOpen = !el.config.hidden;

    if (configOpen) {
        if (isInput) return;
        if (event.key === 'Escape') { event.preventDefault(); closeConfigView(); }
        else if (event.key === '/' || (event.ctrlKey && event.key.toLowerCase() === 'f')) {
            event.preventDefault();
            el.cfgSearch.focus();
            el.cfgSearch.select();
        }
        return;
    }

    if (isInput || !event.ctrlKey || !event.shiftKey) return;
    const key = event.key.toUpperCase();
    if (key === 'N') { event.preventDefault(); el.newName.focus(); el.newName.select(); }
    else if (key === 'A') { event.preventDefault(); el.selectAll.click(); }
}

// ═════════════════════════════════════════════════════════════════════════════
// WIRING & INIT
// ═════════════════════════════════════════════════════════════════════════════

function setupListeners() {
    // Create
    el.addBtn.addEventListener('click', async () => {
        if (el.newName.value.trim() && await addProfile(el.newName.value)) el.newName.value = '';
        el.newName.focus();
    });
    el.newName.addEventListener('keydown', e => { if (e.key === 'Enter') el.addBtn.click(); });
    el.fromStateBtn.addEventListener('click', createFromCurrentState);

    // List
    el.list.addEventListener('click', handleListClick);
    el.selectAll.addEventListener('change', handleSelectAll);
    el.bulkDelete.addEventListener('click', () => deleteWithConfirm([...selectedIds]));

    el.search.addEventListener('input', debounce(e => { filterText = e.target.value.trim(); renderProfileList(); }, 150));
    const clearSearch = () => {
        filterText = '';
        el.search.value = '';
        renderProfileList();
        el.search.focus();
    };
    // Use mousedown + preventDefault so clicking the button never blurs the input
    // before the click event fires (which previously hid the button mid-click).
    const clearSearchPress = e => {
        if (e.button !== 0 && e.pointerType !== 'touch') return;
        e.preventDefault();
        clearSearch();
    };
    el.clearSearch.addEventListener('mousedown', clearSearchPress);
    el.clearSearch.addEventListener('touchstart', clearSearchPress, { passive: false });
    el.clearSearch.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); clearSearch(); }
    });
    el.clearSearchAlt.addEventListener('click', clearSearch);

    // Config view
    el.saveBtn.addEventListener('click', saveConfig);
    el.backBtn.addEventListener('click', closeConfigView);
    el.cfgName.addEventListener('input', markDirty);
    el.cfgSearch.addEventListener('input', debounce(rerenderConfigList, 150)); // searching is not an edit

    el.cfgExtList.addEventListener('change', e => {
        if (!e.target.classList.contains('profile-config-ext-checkbox')) return;
        cfgChecked.set(e.target.dataset.extensionId, e.target.checked);
        markDirty();
    });
    const setAllVisible = checked => {
        for (const ext of cfgExtensions) cfgChecked.set(ext.id, checked);
        rerenderConfigList();
        markDirty();
    };
    el.selectAllExts.addEventListener('click', () => setAllVisible(true));
    el.selectNoneExts.addEventListener('click', () => setAllVisible(false));

    // Shortcut recording
    el.recordBtn.addEventListener('click', () => (recording ? cancelRecording() : startRecording()));
    el.clearShortcut.addEventListener('click', () => { el.cfgShortcut.value = ''; hideShortcutMessage(); markDirty(); });
    el.cfgShortcut.addEventListener('keydown', handleRecordKeydown);
    el.cfgShortcut.addEventListener('blur', () => { if (recording) cancelRecording(); });

    document.addEventListener('keydown', handleGlobalKeydown);
    document.addEventListener('keydown', handleListKeydown);
    window.addEventListener('beforeunload', e => { if (isDirty) { e.preventDefault(); e.returnValue = ''; } });
}

async function init() {
    initDialogs();
    setupListeners();
    setRecording(false);

    try {
        await refreshExtensionData();
    } catch (e) {
        console.error('Failed to load extensions:', e);
        Status.error('Extension management API unavailable. Some features may not work.');
    }

    await renderProfileList();
    await registerKeyboardShortcuts();
    el.newName.focus();
}

init();