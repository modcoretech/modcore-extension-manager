/**
 * profiles-page.js: modcore Profiles. A list on the left, the selected profile's editor on the right.
 */

import {
    loadProfileStore, getOrderedProfileIds,
    createProfile, updateProfile, deleteProfiles, duplicateProfile, isProfileNameTaken,
    applyProfile, normalizeShortcut, getExistingShortcuts, validateShortcut,
    registerKeyboardShortcuts, cleanupOrphanedProfileEntries,
} from '../../shared/profiles.js';

const SELF_ID = chrome.runtime.id;

const $ = id => document.getElementById(id);
const h = ModEl;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const chromeCall = (fn, ...args) => new Promise((resolve, reject) =>
    fn(...args, r => (chrome.runtime.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve(r))));

// ─── State ───────────────────────────────────────────────────────────────────

let profiles = {};          // id -> profile
let order = [];             // profile ids in display order
let extensions = [];        // manageable extensions, sorted by name
let extensionMap = new Map();
let fuse = null;

let selectedId = null;
let draft = null;           // { name, shortcut, states: Map<extId, boolean> } for the selected profile
let dirty = false;
let recording = false;
let profileFilter = '';
let extFilter = '';

const el = {
    layout: $('layout'), loading: $('loading-indicator'), summary: $('profiles-summary'),
    list: $('profile-list'), search: $('profile-search'), noResults: $('no-results'),
    editor: $('editor'), editorEmpty: $('editor-empty'),
    name: $('profile-name'), shortcut: $('profile-shortcut'), shortcutHint: $('shortcut-hint'), record: $('record-btn'),
    extList: $('ext-list'), extSearch: $('ext-search'), extCount: $('ext-count'), extEmpty: $('ext-empty'),
    savebar: $('savebar'), newBtn: $('new-profile-btn'), newMenu: $('new-menu'),
};

// ─── Dialogs ─────────────────────────────────────────────────────────────────

const promptDlg = $('prompt-dialog');
const promptInput = $('prompt-input');
const promptError = $('prompt-error');

function openDialog(dlg, read) {
    dlg.returnValue = '';
    return new Promise(resolve => {
        dlg.addEventListener('close', () => resolve(read(dlg.returnValue === 'ok')), { once: true });
        dlg.showModal();
    });
}

const showConfirm = (message, title, ok = 'Confirm') => ModConfirm(message, { title, ok });

/** Asks for a profile name; the dialog stays open until the name is valid. */
function askName(message, defaultValue) {
    $('prompt-message').textContent = message;
    promptInput.value = defaultValue;
    promptError.hidden = true;
    const result = openDialog(promptDlg, ok => (ok ? promptInput.value.trim() : null));
    promptInput.select();
    return result;
}

async function submitPrompt() {
    const error = await nameError(promptInput.value);
    promptError.hidden = !error;
    promptError.textContent = error ?? '';
    promptInput.setAttribute('aria-invalid', String(Boolean(error)));
    if (!error) promptDlg.close('ok');
}

async function nameError(value, excludeId = null) {
    const name = value.trim();
    if (!name) return 'Enter a name for the profile.';
    if (await isProfileNameTaken(name, excludeId)) return 'A profile with this name already exists.';
    return null;
}

// ─── Data ────────────────────────────────────────────────────────────────────

async function loadExtensions() {
    const all = (await chromeCall(chrome.management.getAll.bind(chrome.management))) ?? [];
    extensionMap = new Map(all.map(ext => [ext.id, ext]));
    extensions = all
        .filter(ext => ext.id !== SELF_ID && ext.mayDisable)
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    fuse = new Fuse(extensions, { keys: ['name', 'description', 'id'], threshold: 0.3, ignoreLocation: true });
    await cleanupOrphanedProfileEntries(new Set(extensionMap.keys()));
}

async function loadProfiles() {
    ({ profiles } = await loadProfileStore());
    const ids = await getOrderedProfileIds();
    order = ids.filter(id => profiles[id]);
}

const currentStates = () => Object.fromEntries(extensions.map(ext => [ext.id, ext.enabled]));

// ─── Profile list ────────────────────────────────────────────────────────────

function renderSummary() {
    const total = order.length;
    const withShortcut = order.filter(id => profiles[id].shortcut).length;
    el.summary.textContent = total
        ? `${plural(total, 'profile')}, ${withShortcut} with a shortcut.`
        : 'Switch between sets of enabled extensions with one click.';
}

function renderList() {
    document.querySelector('.plist').hidden = order.length === 0;
    const term = profileFilter.trim().toLowerCase();
    const ids = order.filter(id => profiles[id].name.toLowerCase().includes(term));

    el.list.replaceChildren(...ids.map(id => {
        const p = profiles[id];
        const li = h('li');
        const btn = h('button', 'plist-item');
        btn.type = 'button';
        btn.dataset.id = id;
        btn.setAttribute('aria-current', String(id === selectedId));

        const meta = h('span', 'plist-meta');
        const count = Object.entries(p.extensionStates).filter(([extId, on]) => on && extensionMap.has(extId)).length;
        meta.append(plural(count, 'extension') + ' on');
        if (p.shortcut) meta.append(h('span', 'kbd', normalizeShortcut(p.shortcut) ?? p.shortcut));

        btn.append(h('span', 'plist-name', p.name), meta);
        li.append(btn);
        return li;
    }));

    el.noResults.hidden = !(term && !ids.length);
}

async function selectProfile(id, { force = false } = {}) {
    if (!force && id !== selectedId && dirty && !(await showConfirm('You have unsaved changes. Discard them?', 'Unsaved changes', 'Discard'))) return;

    selectedId = id;
    const p = id ? profiles[id] : null;

    el.editor.hidden = !p;
    el.editorEmpty.hidden = Boolean(p) || order.length > 0;
    if (!p) { draft = null; setDirty(false); renderList(); return; }

    draft = {
        name: p.name,
        shortcut: normalizeShortcut(p.shortcut) ?? '',
        states: new Map(extensions.map(ext => [ext.id, p.extensionStates[ext.id] ?? ext.enabled])),
    };
    el.name.value = draft.name;
    el.shortcut.value = draft.shortcut;
    setShortcutHint();
    el.extSearch.value = '';
    extFilter = '';
    stopRecording();
    renderExtensions();
    setDirty(false);
    renderList();
}

// ─── Extension checklist ─────────────────────────────────────────────────────

function renderExtensions() {
    const term = extFilter.trim();
    const shown = term ? fuse.search(term).map(r => r.item) : extensions;

    el.extList.replaceChildren(...shown.map(ext => {
        const row = h('div', 'ext-row');
        row.setAttribute('role', 'listitem');

        const choice = h('span', 'choice');
        const cb = h('input');
        cb.type = 'checkbox';
        cb.id = `ext-${ext.id}`;
        cb.dataset.id = ext.id;
        cb.checked = draft.states.get(ext.id);
        choice.append(cb);

        const icon = h('span');
        ModExtIcon(icon, ext.icons);

        const label = h('label', null, ext.name);
        label.htmlFor = cb.id;
        label.title = ext.name;

        row.append(choice, icon, label);
        return row;
    }));

    el.extEmpty.hidden = shown.length > 0 || !term;
    updateCount();
}

function updateCount() {
    const on = [...draft.states.values()].filter(Boolean).length;
    el.extCount.textContent = `${on} of ${extensions.length} turned on in this profile`;
}

function setAll(value) {
    const visible = [...el.extList.querySelectorAll('input[type="checkbox"]')];
    for (const cb of visible) { cb.checked = value; draft.states.set(cb.dataset.id, value); }
    updateCount();
    markDirty();
}

// ─── Editing state ───────────────────────────────────────────────────────────

function setDirty(value) {
    dirty = value;
    el.savebar.hidden = !value;
}
const markDirty = () => setDirty(true);

function setShortcutHint(message = '', isError = false) {
    el.shortcutHint.textContent = message || 'Works inside modcore Extension Manager. Use Ctrl or Alt with Shift and a letter or number.';
    el.shortcutHint.className = isError ? 'field-error' : 'hint';
}

async function save() {
    if (!selectedId || !draft) return false;

    const error = await nameError(el.name.value, selectedId);
    el.name.setAttribute('aria-invalid', String(Boolean(error)));
    if (error) { Status.error(error); el.name.focus(); return false; }

    let shortcut = null;
    if (draft.shortcut) {
        const result = validateShortcut(draft.shortcut, await getExistingShortcuts(selectedId));
        if (!result.isValid) { setShortcutHint(result.message, true); return false; }
        shortcut = result.normalizedShortcut;
    }

    const saved = profiles[selectedId].extensionStates;
    const extensionStates = { ...saved, ...Object.fromEntries(draft.states) };
    const ok = await updateProfile(selectedId, { name: el.name.value.trim(), extensionStates, shortcut });
    if (!ok) { Status.error('Could not save the profile.'); return false; }

    await loadProfiles();
    await selectProfile(selectedId, { force: true });
    renderSummary();
    Status.success('Profile saved.');
    return true;
}

async function apply() {
    if (!selectedId) return;
    if (dirty && !(await save())) return;
    await loadExtensions();
    await applyProfile(selectedId, extensionMap);
    await loadExtensions();
    await selectProfile(selectedId, { force: true });
}

async function remove() {
    const p = profiles[selectedId];
    if (!p || !(await showConfirm(`Delete "${p.name}"? This cannot be undone.`, 'Delete profile', 'Delete'))) return;
    await deleteProfiles([selectedId]);
    await loadProfiles();
    renderSummary();
    await selectProfile(order[0] ?? null, { force: true });
    Status.success('Profile deleted.');
}

async function duplicate() {
    if (dirty && !(await save())) return;
    const id = await duplicateProfile(selectedId);
    if (!id) return Status.error('Could not duplicate the profile.');
    await loadProfiles();
    renderSummary();
    await selectProfile(id, { force: true });
    Status.success('Profile duplicated.');
}

async function createNew(kind) {
    if (dirty && !(await showConfirm('You have unsaved changes. Discard them?', 'Unsaved changes', 'Discard'))) return;
    const name = await askName(
        kind === 'current' ? 'The new profile copies which extensions are on right now.' : 'The new profile starts with no changes.',
        kind === 'current' ? 'Current state' : '');
    if (!name) return;

    const id = await createProfile(name, kind === 'current' ? currentStates() : {});
    if (!id) return Status.error('Could not create the profile.');
    await loadProfiles();
    renderSummary();
    await selectProfile(id, { force: true });
    el.name.focus();
    Status.success(`Created "${name}".`);
}

// ─── Shortcut recording ──────────────────────────────────────────────────────

function stopRecording() {
    recording = false;
    el.shortcut.classList.remove('recording');
    el.shortcut.placeholder = 'Not set';
    el.record.textContent = 'Record';
    el.record.setAttribute('aria-pressed', 'false');
}

function startRecording() {
    recording = true;
    el.shortcut.classList.add('recording');
    el.shortcut.placeholder = 'Press keys';
    el.shortcut.value = '';
    el.record.textContent = 'Cancel';
    el.record.setAttribute('aria-pressed', 'true');
    setShortcutHint('Press a combination like Ctrl+Shift+P. Press Esc to cancel.');
    el.shortcut.focus();
}

function cancelRecording() {
    el.shortcut.value = draft?.shortcut ?? '';
    stopRecording();
    setShortcutHint();
}

async function onRecordKey(event) {
    if (!recording) return;
    event.preventDefault();

    if (event.key === 'Escape') return cancelRecording();
    if (['Control', 'Alt', 'Shift', 'Meta', 'Tab', 'CapsLock', 'OS'].includes(event.key)) return;

    if (!event.ctrlKey && !event.altKey) return setShortcutHint('The shortcut must include Ctrl or Alt.', true);
    if (!event.shiftKey) return setShortcutHint('The shortcut must include Shift.', true);

    // event.code stays correct with Shift held (event.key would be "!" for Shift+1).
    const m = /^(?:Key([A-Z])|Digit(\d))$/.exec(event.code);
    if (!m) return setShortcutHint('Only single letters and numbers are allowed.', true);

    const combo = ['Ctrl', 'Alt', 'Shift'].filter(mod => event[`${mod.toLowerCase()}Key`]).concat(m[1] ?? m[2]).join('+');
    const result = validateShortcut(combo, await getExistingShortcuts(selectedId));
    stopRecording();
    if (!result.isValid) {
        el.shortcut.value = draft.shortcut;
        return setShortcutHint(result.message, true);
    }
    draft.shortcut = combo;
    el.shortcut.value = combo;
    setShortcutHint();
    markDirty();
}

// ─── Wiring ──────────────────────────────────────────────────────────────────

function openNewMenu() {
    const r = el.newBtn.getBoundingClientRect();
    el.newMenu.style.left = `${Math.max(8, r.right - 200)}px`;
    el.newMenu.style.top = `${r.bottom + 6}px`;
    el.newMenu.showPopover();
}

function setup() {
    el.newBtn.addEventListener('click', openNewMenu);
    el.newMenu.addEventListener('click', e => {
        const item = e.target.closest('[data-new]');
        if (!item) return;
        el.newMenu.hidePopover();
        createNew(item.dataset.new);
    });
    $('empty-create-btn').addEventListener('click', () => createNew('current'));

    el.list.addEventListener('click', e => {
        const btn = e.target.closest('.plist-item');
        if (btn) selectProfile(btn.dataset.id);
    });
    el.search.addEventListener('input', () => { profileFilter = el.search.value; renderList(); });

    el.name.addEventListener('input', () => { draft.name = el.name.value; el.name.removeAttribute('aria-invalid'); markDirty(); });
    el.record.addEventListener('click', () => (recording ? cancelRecording() : startRecording()));
    $('clear-shortcut-btn').addEventListener('click', () => {
        if (!draft.shortcut && !recording) return;
        stopRecording();
        draft.shortcut = '';
        el.shortcut.value = '';
        setShortcutHint();
        markDirty();
    });
    el.shortcut.addEventListener('keydown', onRecordKey);
    el.shortcut.addEventListener('blur', () => { if (recording) cancelRecording(); });

    el.extList.addEventListener('change', e => {
        const cb = e.target.closest('input[type="checkbox"]');
        if (!cb) return;
        draft.states.set(cb.dataset.id, cb.checked);
        updateCount();
        markDirty();
    });
    let timer;
    el.extSearch.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(() => { extFilter = el.extSearch.value; renderExtensions(); }, 120);
    });
    $('select-all-btn').addEventListener('click', () => setAll(true));
    $('select-none-btn').addEventListener('click', () => setAll(false));

    $('apply-btn').addEventListener('click', apply);
    $('duplicate-btn').addEventListener('click', duplicate);
    $('delete-btn').addEventListener('click', remove);
    $('save-btn').addEventListener('click', save);
    $('discard-btn').addEventListener('click', () => selectProfile(selectedId, { force: true }));

    $('prompt-ok').addEventListener('click', submitPrompt);
    $('prompt-cancel').addEventListener('click', () => promptDlg.close());
    promptInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submitPrompt(); } });

    document.addEventListener('keydown', e => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && selectedId) { e.preventDefault(); if (dirty) save(); }
    });
    window.addEventListener('beforeunload', e => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });
}

async function init() {
    el.loading.hidden = false;
    setup();
    try {
        await loadExtensions();
    } catch (e) {
        console.error('Failed to load extensions:', e);
        Status.error('The extension management API is unavailable. Some features may not work.');
    }
    await loadProfiles();
    await registerKeyboardShortcuts();

    el.loading.hidden = true;
    el.layout.hidden = false;
    renderSummary();
    await selectProfile(order[0] ?? null, { force: true });
}

init();
