/**
 * profiles.js – modcore Profile Data Layer (shared)
 *
 * All previously exported names and signatures are unchanged.
 * Additions: createProfile, updateProfile, deleteProfile, deleteProfiles,
 * duplicateProfile, setProfileOrder, isProfileNameTaken.
 */

'use strict';

const PROFILES_STORAGE_KEY = 'em_profiles';
const MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift'];

export const currentShortcuts = new Map();

// Resolved lazily so modcore-status.js can load after this module.
const fallbackStatus = {
    error:   msg => console.error('[modcore]', msg),
    success: msg => console.log('[modcore]', msg),
    info:    msg => console.info('[modcore]', msg)
};
const status = () => ({ ...fallbackStatus, ...(globalThis.Status ?? {}) });

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const byName = (a, b) => (a || '').localeCompare(b || '', undefined, { sensitivity: 'base' });

/** chrome.management.setEnabled that works with callbacks and promises. */
const setEnabled = (id, enabled) => new Promise((resolve, reject) =>
    chrome.management.setEnabled(id, enabled, () =>
        chrome.runtime.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve()));

// ─── Storage lock (serialises read-modify-write cycles) ─────────────────────

let lockChain = Promise.resolve();

function runInStorageLock(task) {
    const run = lockChain.then(task);
    // Keep the chain alive after a failure; callers still get a safe result.
    lockChain = run.catch(() => {});
    return run.catch(err => {
        console.error('[modcore] Storage task failed:', err);
    });
}

// ─── Core data layer ────────────────────────────────────────────────────────

function sanitizeProfile(id, p) {
    p.id = String(id);
    p.name = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : 'Unnamed';
    p.extensionStates = isPlainObject(p.extensionStates) ? p.extensionStates : {};
    p.shortcut = typeof p.shortcut === 'string' && p.shortcut.trim() ? p.shortcut.trim() : null;
    return p;
}

export async function loadProfileStore() {
    try {
        const raw = (await chrome.storage.local.get(PROFILES_STORAGE_KEY))[PROFILES_STORAGE_KEY];
        if (!isPlainObject(raw)) return { profiles: {}, order: [] };

        const profiles = isPlainObject(raw.profiles) ? raw.profiles : {};
        for (const [id, p] of Object.entries(profiles)) {
            if (isPlainObject(p)) sanitizeProfile(id, p);
            else delete profiles[id];
        }

        const order = Array.isArray(raw.order) ? raw.order : [];
        const validOrder = [...new Set(order)].filter(id => typeof id === 'string' && Object.hasOwn(profiles, id));
        return { profiles, order: validOrder };
    } catch (e) {
        console.error('loadProfileStore error:', e);
        return { profiles: {}, order: [] };
    }
}

export async function saveProfileStore(store) {
    try {
        if (!isPlainObject(store)) throw new Error('Invalid store object');
        await chrome.storage.local.set({
            [PROFILES_STORAGE_KEY]: {
                profiles: store.profiles || {},
                order: Array.isArray(store.order) ? store.order : []
            }
        });
    } catch (e) {
        console.error('saveProfileStore error:', e);
        status().error('Could not save profiles.');
        throw e;
    }
}

export const generateProfileId = () => `profile_${crypto.randomUUID()}`;

export async function getOrderedProfileIds() {
    const { profiles, order } = await loadProfileStore();
    const seen = new Set(order);
    const rest = Object.keys(profiles)
        .filter(id => !seen.has(id))
        .sort((a, b) => byName(profiles[a].name, profiles[b].name));
    return [...order, ...rest];
}

export async function getProfileById(profileId) {
    const { profiles } = await loadProfileStore();
    return profiles[profileId] || null;
}

export async function cleanupOrphanedProfileEntries(validExtensionIds) {
    if (!validExtensionIds?.size) return;
    return runInStorageLock(async () => {
        const store = await loadProfileStore();
        let changed = false;
        for (const profile of Object.values(store.profiles)) {
            for (const extId of Object.keys(profile.extensionStates)) {
                if (!validExtensionIds.has(extId)) {
                    delete profile.extensionStates[extId];
                    changed = true;
                }
            }
        }
        if (changed) await saveProfileStore(store);
    });
}

// ─── Profile CRUD (new) ─────────────────────────────────────────────────────

export function createProfile(name, extensionStates = {}, shortcut = null) {
    return runInStorageLock(async () => {
        const store = await loadProfileStore();
        const id = generateProfileId();
        store.profiles[id] = sanitizeProfile(id, { name, extensionStates: { ...extensionStates }, shortcut });
        store.order.push(id);
        await saveProfileStore(store);
        return id;
    });
}

export function updateProfile(profileId, patch = {}) {
    return runInStorageLock(async () => {
        const store = await loadProfileStore();
        const profile = store.profiles[profileId];
        if (!profile) return false;
        const { name, extensionStates, shortcut } = patch;
        if (name !== undefined) profile.name = name;
        if (extensionStates !== undefined) profile.extensionStates = { ...extensionStates };
        if (shortcut !== undefined) profile.shortcut = shortcut ? normalizeShortcut(shortcut) : null;
        sanitizeProfile(profileId, profile);
        await saveProfileStore(store);
        await registerKeyboardShortcuts();
        return true;
    });
}

/** Deletes several profiles in one write. Resolves to the number actually deleted. */
export function deleteProfiles(profileIds) {
    const ids = new Set(profileIds);
    return runInStorageLock(async () => {
        const store = await loadProfileStore();
        let deleted = 0;
        for (const id of ids) {
            if (store.profiles[id]) { delete store.profiles[id]; deleted++; }
        }
        if (!deleted) return 0;
        store.order = store.order.filter(id => !ids.has(id));
        await saveProfileStore(store);
        await registerKeyboardShortcuts();
        return deleted;
    });
}

export async function deleteProfile(profileId) {
    return (await deleteProfiles([profileId])) > 0;
}

/** Case-insensitive name check, optionally ignoring one profile (for renames). */
export async function isProfileNameTaken(name, excludeProfileId = null) {
    const wanted = String(name ?? '').trim().toLowerCase();
    const { profiles } = await loadProfileStore();
    return Object.values(profiles).some(p => p.id !== excludeProfileId && p.name.toLowerCase() === wanted);
}

export function duplicateProfile(profileId) {
    return runInStorageLock(async () => {
        const store = await loadProfileStore();
        const src = store.profiles[profileId];
        if (!src) return null;
        const id = generateProfileId();
        // Shortcuts must stay unique, so the copy starts without one.
        const taken = new Set(Object.values(store.profiles).map(p => p.name.toLowerCase()));
        let name = `${src.name} (Copy)`, n = 1;
        while (taken.has(name.toLowerCase())) name = `${src.name} (Copy ${++n})`;
        store.profiles[id] = sanitizeProfile(id, {
            name, extensionStates: { ...src.extensionStates }, shortcut: null
        });
        const at = store.order.indexOf(profileId);
        store.order.splice(at >= 0 ? at + 1 : store.order.length, 0, id);
        await saveProfileStore(store);
        return id;
    });
}

export function setProfileOrder(ids) {
    return runInStorageLock(async () => {
        const store = await loadProfileStore();
        store.order = [...new Set(ids)].filter(id => Object.hasOwn(store.profiles, id));
        await saveProfileStore(store);
    });
}

// ─── Profile application ────────────────────────────────────────────────────

export async function applyProfile(profileId, extensionMap) {
    try {
        if (typeof extensionMap?.get !== 'function') throw new Error('Invalid extensionMap');

        const { profiles } = await loadProfileStore();
        const profile = profiles[profileId];
        if (!profile) {
            status().error('Profile not found or is empty.');
            return { ok: false };
        }

        const entries = Object.entries(profile.extensionStates);
        if (!entries.length) {
            status().info(`Profile "${profile.name}" has no extensions configured.`);
            return { ok: true, changed: 0, errors: 0, noChange: 0, skipped: 0 };
        }

        const selfId = chrome.runtime.id;
        const counts = { changed: 0, errors: 0, noChange: 0, skipped: 0 };

        await Promise.all(entries.map(async ([extId, shouldEnable]) => {
            const cur = extensionMap.get(extId);
            if (extId === selfId || !cur || !cur.mayDisable) { counts.skipped++; return; }
            if (cur.enabled === Boolean(shouldEnable)) { counts.noChange++; return; }
            try {
                await setEnabled(extId, Boolean(shouldEnable));
                cur.enabled = Boolean(shouldEnable);
                counts.changed++;
            } catch (err) {
                counts.errors++;
                console.error('Apply profile error:', extId, err.message);
            }
        }));

        const { changed, errors, noChange, skipped } = counts;
        const skipNote = skipped ? `, ${skipped} skipped` : '';
        if (errors) status().error(`"${profile.name}" applied with ${errors} error(s)${skipNote}.`, 5000);
        else if (changed) status().success(`"${profile.name}" applied – ${changed} changed, ${noChange} unchanged${skipNote}.`);
        else if (skipped) status().info(`"${profile.name}" had no changes needed. ${skipped} non-manageable extension(s) skipped.`);
        else status().info(`All extensions in "${profile.name}" were already in the desired state.`);

        return { ok: true, ...counts };
    } catch (e) {
        console.error('applyProfile error:', e);
        status().error('Failed to apply profile.');
        return { ok: false };
    }
}

// ─── Shortcuts ──────────────────────────────────────────────────────────────

export function normalizeShortcut(shortcut) {
    if (!shortcut || typeof shortcut !== 'string') return null;
    const mods = new Set();
    let key = '';
    for (const raw of shortcut.split('+')) {
        const part = raw.trim();
        if (!part) continue;
        const formatted = part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
        if (MODIFIER_ORDER.includes(formatted)) mods.add(formatted);
        else key = part.toUpperCase();
    }
    if (!key || !mods.size) return null;
    return [...MODIFIER_ORDER.filter(m => mods.has(m)), key].join('+');
}

export async function getExistingShortcuts(excludeProfileId = null) {
    const { profiles } = await loadProfileStore();
    const existing = new Map();
    for (const [id, p] of Object.entries(profiles)) {
        const normalized = id !== excludeProfileId && normalizeShortcut(p.shortcut);
        if (normalized) existing.set(normalized, `Profile: "${p.name}"`);
    }
    return existing;
}

export function validateShortcut(shortcut, existingShortcuts) {
    const fail = message => ({ isValid: false, message, normalizedShortcut: null });
    const normalized = normalizeShortcut(shortcut);
    if (!normalized) return fail('Invalid format. Use Ctrl+Shift+<Key> or Alt+Shift+<Key>.');

    const mods = normalized.split('+').slice(0, -1);
    if (!mods.some(m => m === 'Ctrl' || m === 'Alt')) return fail("Must include 'Ctrl' or 'Alt' modifier.");
    if (!mods.includes('Shift')) return fail("Must include 'Shift' modifier.");
    if (existingShortcuts?.has(normalized)) return fail(`Shortcut already used by ${existingShortcuts.get(normalized)}.`);

    return { isValid: true, message: 'Shortcut is valid.', normalizedShortcut: normalized };
}

export async function registerKeyboardShortcuts() {
    const { profiles } = await loadProfileStore();
    currentShortcuts.clear();
    for (const [id, p] of Object.entries(profiles)) {
        const normalized = normalizeShortcut(p.shortcut);
        if (normalized) currentShortcuts.set(normalized, id);
    }
}

// ─── Bulk modifications ─────────────────────────────────────────────────────

export function assignExtensionsToProfile(extensionIds, profileId, enabled = true) {
    if (!extensionIds?.size || !profileId) return;
    return runInStorageLock(async () => {
        const store = await loadProfileStore();
        const profile = store.profiles[profileId];
        if (!profile) { status().error('Profile not found.'); return; }

        let changed = false;
        for (const extId of extensionIds) {
            if (profile.extensionStates[extId] !== enabled) {
                profile.extensionStates[extId] = enabled;
                changed = true;
            }
        }
        if (changed) {
            await saveProfileStore(store);
            status().success(`${extensionIds.size} extension(s) ${enabled ? 'added to' : 'updated in'} "${profile.name}".`);
        } else {
            status().info(`All selected extensions were already in "${profile.name}".`);
        }
    });
}

export function removeExtensionsFromAllProfiles(extensionIds) {
    if (!extensionIds?.size) return;
    return runInStorageLock(async () => {
        const store = await loadProfileStore();
        let changed = false;
        for (const profile of Object.values(store.profiles)) {
            for (const extId of Object.keys(profile.extensionStates)) {
                if (extensionIds.has(extId)) {
                    delete profile.extensionStates[extId];
                    changed = true;
                }
            }
        }
        if (changed) {
            await saveProfileStore(store);
            status().success(`${extensionIds.size} extension(s) removed from all profiles.`);
        } else {
            status().info('Selected extensions were not in any profiles.');
        }
    });
}

export const addExtensionToProfile = (extensionId, profileId, isEnabled = true) =>
    extensionId ? assignExtensionsToProfile(new Set([extensionId]), profileId, isEnabled) : undefined;

export const removeExtensionFromAllProfiles = extensionId =>
    extensionId ? removeExtensionsFromAllProfiles(new Set([extensionId])) : undefined;