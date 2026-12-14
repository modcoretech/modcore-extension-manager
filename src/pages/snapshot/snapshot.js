document.addEventListener('DOMContentLoaded', () => {

    // =====================================================================
    // CONSTANTS
    // =====================================================================
    const SNAPSHOT_VERSION = '4.0';
    const FILENAME_PREFIX = 'modcore_snapshot';

    // Internal mapping of user-facing categories to chrome.storage.local keys.
    const DATA_CATEGORIES = {
        profiles: {
            name: 'Profiles',
            desc: 'Your saved profiles and their settings.',
            icon: 'profiles',
            keys: ['em_profiles'],
        },
        automations: {
            name: 'Automations',
            desc: 'Your automation rules and triggers.',
            icon: 'rules',
            keys: ['rules'],
        },
        timeline: {
            name: 'Timeline',
            desc: 'Your activity history and timeline preferences.',
            icon: 'clock',
            keys: ['timeline_activity', 'timeline_ext_state_cache', 'timeline_settings'],
        },
        other: {
            name: 'Other data',
            desc: 'Additional app state and preferences.',
            icon: 'dots-circle1',
            keys: ['action_previous_state'],
        },
    };
    const CATEGORY_IDS = Object.keys(DATA_CATEGORIES);

    const notify = { success: msg => Status.success(msg), error: msg => Status.error(msg) };

    // =====================================================================
    // DOM
    // =====================================================================
    const actionBackup  = document.getElementById('action-backup');
    const actionRestore = document.getElementById('action-restore');
    const dataGrid      = document.getElementById('data-grid');

    const backupDialog  = document.getElementById('backup-dialog');
    const backupOptions = document.getElementById('backup-options');
    const backupError   = document.getElementById('backup-error');
    const backupCreate  = document.getElementById('backup-create');
    const backupChecks  = {}; // filled during render

    const restoreDialog     = document.getElementById('restore-dialog');
    const restoreUploadZone = document.getElementById('restore-upload-zone');
    const restoreFileInput  = document.getElementById('restore-file-input');
    const restoreReview     = document.getElementById('restore-review');
    const restoreFileName   = document.getElementById('restore-file-name');
    const restoreFileRemove = document.getElementById('restore-file-remove');
    const restoreOptions    = document.getElementById('restore-options');
    const restoreSummaryLbl = document.getElementById('restore-summary-label');
    const restoreConfirm    = document.getElementById('restore-confirm');
    const restoreError      = document.getElementById('restore-error');
    const restoreChecks     = {}; // filled during render


    const loadingOverlay = document.getElementById('loading-overlay');
    const loadingText    = document.getElementById('loading-text');

    // =====================================================================
    // STATE
    // =====================================================================
    let currentBackup = null;

    backupDialog.addEventListener('close', () => resetBackupDialog());
    restoreDialog.addEventListener('close', () => resetRestoreDialog());

    // =====================================================================
    // LOADING
    // =====================================================================
    function showLoading(message = 'Working') {
        loadingText.textContent = message;
        loadingOverlay.hidden = false;
    }
    function hideLoading() {
        loadingOverlay.hidden = true;
    }

    // =====================================================================
    // FORMATTING
    // =====================================================================
    const pad = (n) => String(n).padStart(2, '0');
    function formatTimestamp(date) {
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
    }

    // =====================================================================
    // STORAGE HELPERS
    // =====================================================================
    function ensureChromeStorage() {
        if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
            throw new Error('Extension storage is not available in this context.');
        }
    }

    async function readCategories(categoryIds) {
        ensureChromeStorage();
        const result = {};
        for (const id of categoryIds) {
            const cat = DATA_CATEGORIES[id];
            if (!cat) continue;
            try {
                result[id] = await chrome.storage.local.get(cat.keys);
            } catch (err) {
                console.warn(`Could not read "${id}":`, err);
                result[id] = {};
            }
        }
        return result;
    }

    async function restoreCategory(id, data) {
        const cat = DATA_CATEGORIES[id];
        if (!cat) return;
        ensureChromeStorage();

        const dataObj = (data && typeof data === 'object' && !Array.isArray(data)) ? data : {};
        const keysToSet = {};
        const keysToRemove = [];

        for (const key of cat.keys) {
            if (Object.prototype.hasOwnProperty.call(dataObj, key)) {
                keysToSet[key] = dataObj[key];
            } else {
                keysToRemove.push(key);
            }
        }

        if (keysToRemove.length) await chrome.storage.local.remove(keysToRemove);
        if (Object.keys(keysToSet).length) await chrome.storage.local.set(keysToSet);
    }

    async function clearCategory(id) {
        const cat = DATA_CATEGORIES[id];
        if (!cat) return;
        ensureChromeStorage();
        await chrome.storage.local.remove(cat.keys);
    }

    // =====================================================================
    // OPTION ELEMENT BUILDER
    // =====================================================================
    function buildOption(id, { checked = false, disabled = false, statusText = '' } = {}) {
        const cat = DATA_CATEGORIES[id];
        if (!cat) return null;

        const label = document.createElement('label');
        label.className = 'choice option';

        const input = document.createElement('input');
        input.type = 'checkbox';
        input.value = id;
        input.checked = checked;
        input.disabled = disabled;

        const text = document.createElement('span');
        text.className = 'option-text';
        text.append(Object.assign(document.createElement('span'), { textContent: cat.name }));

        const note = statusText || cat.desc;
        if (note) text.append(Object.assign(document.createElement('span'), { className: 'option-desc', textContent: note }));

        label.append(input, ModIcon(cat.icon), text);

        return { label, input };
    }

    // =====================================================================
    // BACKUP DIALOG
    // =====================================================================
    function renderBackupOptions() {
        backupOptions.textContent = '';
        for (const key of Object.keys(backupChecks)) delete backupChecks[key];

        for (const id of CATEGORY_IDS) {
            const built = buildOption(id, { checked: true });
            if (!built) continue;

            built.input.addEventListener('change', () => {
                const anyChecked = CATEGORY_IDS.some((k) => backupChecks[k] && backupChecks[k].checked);
                if (anyChecked) {
                    backupError.hidden = true;
                    backupError.textContent = '';
                }
            });

            backupOptions.appendChild(built.label);
            backupChecks[id] = built.input;
        }
    }

    function resetBackupDialog() {
        for (const id of CATEGORY_IDS) {
            if (backupChecks[id]) backupChecks[id].checked = true;
        }
        backupError.hidden = true;
        backupError.textContent = '';
    }

    actionBackup.addEventListener('click', () => {
        resetBackupDialog();
        backupDialog.showModal();
    });

    backupCreate.addEventListener('click', async () => {
        backupError.hidden = true;
        backupError.textContent = '';

        const selected = CATEGORY_IDS.filter((id) => backupChecks[id] && backupChecks[id].checked);
        if (!selected.length) {
            backupError.textContent = 'Pick at least one item to include in your backup.';
            backupError.hidden = false;
            return;
        }

        showLoading('Creating backup');
        try {
            const data = await readCategories(selected);
            const timestamp = new Date();

            const payload = {
                snapshot_version: SNAPSHOT_VERSION,
                timestamp: timestamp.toISOString(),
                categories: selected,
                data,
            };

            const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `${FILENAME_PREFIX}_${formatTimestamp(timestamp)}.json`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);

            notify.success('Backup saved.');
            backupDialog.close();
        } catch (err) {
            console.error('Backup error:', err);
            backupError.textContent = `Could not create backup: ${err.message || err}`;
            backupError.hidden = false;
            notify.error('Backup failed.');
        } finally {
            hideLoading();
        }
    });

    // =====================================================================
    // RESTORE DIALOG
    // =====================================================================
    function resetRestoreDialog() {
        currentBackup = null;
        restoreFileInput.value = '';
        restoreReview.hidden = true;
        restoreUploadZone.hidden = false;
        restoreConfirm.disabled = true;
        restoreError.hidden = true;
        restoreError.textContent = '';
        restoreOptions.textContent = '';
        for (const key of Object.keys(restoreChecks)) delete restoreChecks[key];
    }

    actionRestore.addEventListener('click', () => {
        resetRestoreDialog();
        restoreDialog.showModal();
    });

    // Drag & drop on upload zone
    restoreUploadZone.addEventListener('dragover', (e) => {
        e.preventDefault();
        restoreUploadZone.classList.add('dragover');
    });
    restoreUploadZone.addEventListener('dragleave', (e) => {
        if (!restoreUploadZone.contains(e.relatedTarget)) {
            restoreUploadZone.classList.remove('dragover');
        }
    });
    restoreUploadZone.addEventListener('drop', (e) => {
        e.preventDefault();
        restoreUploadZone.classList.remove('dragover');
        const file = e.dataTransfer.files[0];
        if (file) handleRestoreFile(file);
    });

    restoreFileInput.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (file) handleRestoreFile(file);
    });

    restoreFileRemove.addEventListener('click', () => {
        resetRestoreDialog();
    });

    function validateBackup(raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new Error('This file is not a modcore Snapshot backup.');
        }
        if (typeof raw.timestamp !== 'string' || Number.isNaN(Date.parse(raw.timestamp))) {
            throw new Error('This backup is missing a valid creation date.');
        }
        if (!raw.data || typeof raw.data !== 'object' || Array.isArray(raw.data)) {
            throw new Error('This backup does not contain any restorable data.');
        }

        let categories = Array.isArray(raw.categories) ? raw.categories.slice() : Object.keys(raw.data);
        categories = categories.filter((id) => CATEGORY_IDS.includes(id));

        if (!categories.length) {
            throw new Error('This backup does not contain any recognized data.');
        }

        return {
            snapshot_version: raw.snapshot_version || raw.version || 'unknown',
            timestamp: raw.timestamp,
            categories,
            data: raw.data,
        };
    }

    function renderRestoreOptions() {
        restoreOptions.textContent = '';
        for (const key of Object.keys(restoreChecks)) delete restoreChecks[key];

        const usable = [];
        for (const id of currentBackup.categories) {
            const catData = currentBackup.data[id];
            const isEmpty = !catData || typeof catData !== 'object' || Object.keys(catData).length === 0;
            if (isEmpty) continue;
            usable.push(id);
        }

        if (!usable.length) {
            throw new Error('This backup does not contain any data to restore.');
        }

        for (const id of usable) {
            const built = buildOption(id, { checked: true, statusText: 'Ready to restore' });
            if (!built) continue;

            built.input.addEventListener('change', () => {
                const anyChecked = Object.values(restoreChecks).some((cb) => cb && cb.checked);
                restoreConfirm.disabled = !anyChecked;
                if (anyChecked) {
                    restoreError.hidden = true;
                    restoreError.textContent = '';
                }
            });

            restoreOptions.appendChild(built.label);
            restoreChecks[id] = built.input;
        }

        const n = usable.length;
        restoreSummaryLbl.textContent = n === 1
            ? 'This backup contains 1 category:'
            : `This backup contains ${n} categories:`;

        restoreConfirm.disabled = false;
    }

    async function handleRestoreFile(file) {
        restoreError.hidden = true;
        restoreError.textContent = '';

        showLoading('Reading backup file');
        try {
            const text = await file.text();
            const raw = JSON.parse(text);
            currentBackup = validateBackup(raw);

            restoreFileName.textContent = file.name;
            renderRestoreOptions();

            restoreUploadZone.hidden = true;
            restoreReview.hidden = false;
            notify.success('Backup loaded.');
        } catch (err) {
            console.error('File read error:', err);
            restoreError.textContent = err.message || 'Could not read this file.';
            restoreError.hidden = false;
            notify.error('Could not read that file.');
            restoreFileInput.value = '';
            currentBackup = null;
        } finally {
            hideLoading();
        }
    }

    restoreConfirm.addEventListener('click', async () => {
        restoreError.hidden = true;
        restoreError.textContent = '';

        if (!currentBackup || !currentBackup.data) {
            restoreError.textContent = 'No backup data is currently loaded.';
            restoreError.hidden = false;
            return;
        }

        const selected = CATEGORY_IDS.filter((id) => {
            const cb = restoreChecks[id];
            return cb && cb.checked && !cb.disabled;
        });
        if (!selected.length) {
            restoreError.textContent = 'Pick at least one item to restore.';
            restoreError.hidden = false;
            return;
        }

        showLoading('Restoring data');
        let successCount = 0;
        try {
            for (const id of selected) {
                try {
                    await restoreCategory(id, currentBackup.data[id]);
                    successCount++;
                } catch (err) {
                    console.error(`Could not restore "${id}":`, err);
                    notify.error(`Could not restore ${DATA_CATEGORIES[id].name}.`);
                }
            }
            if (successCount > 0) {
                notify.success(
                    successCount === 1
                        ? 'Restore complete.'
                        : `Restored ${successCount} categories.`
                );
            }
            restoreDialog.close();
        } catch (err) {
            console.error('Restore error:', err);
            restoreError.textContent = `Could not restore backup: ${err.message}`;
            restoreError.hidden = false;
            notify.error('Restore failed.');
        } finally {
            hideLoading();
        }
    });

    // =====================================================================
    // DATA GRID
    // =====================================================================
    function buildDataGrid() {
        if (!dataGrid) return;
        dataGrid.textContent = '';

        for (const id of CATEGORY_IDS) {
            const cat = DATA_CATEGORIES[id];

            const row = document.createElement('article');
            row.className = 'data-row';

            const body = document.createElement('div');
            body.className = 'data-row-text';
            const title = document.createElement('h3');
            title.className = 'action-title';
            title.textContent = cat.name;
            const desc = document.createElement('p');
            desc.className = 'action-text';
            desc.textContent = cat.desc;
            body.append(title, desc);

            const clearBtn = document.createElement('button');
            clearBtn.type = 'button';
            clearBtn.className = 'btn btn-ghost btn-icon';
            clearBtn.setAttribute('aria-label', `Clear ${cat.name}`);
            clearBtn.append(ModIcon('trash'));
            clearBtn.addEventListener('click', () => handleClearCategory(id));

            row.append(ModIcon(cat.icon), body, clearBtn);
            dataGrid.appendChild(row);
        }
    }

    async function handleClearCategory(id) {
        const cat = DATA_CATEGORIES[id];
        if (!cat) return;

        const confirmed = await ModConfirm(
            `This will permanently delete "${cat.name}" from this device. This cannot be undone.`
        );
        if (!confirmed) return;

        showLoading('Clearing data');
        try {
            await clearCategory(id);
            notify.success(`${cat.name} cleared.`);
        } catch (err) {
            console.error('Clear error:', err);
            notify.error(`Could not clear ${cat.name}.`);
        } finally {
            hideLoading();
        }
    }

    // =====================================================================
    // INIT
    // =====================================================================
    renderBackupOptions();
    buildDataGrid();
    document.getElementById('footer-info').textContent = `Version ${chrome.runtime.getManifest().version}, \u00A9 ${new Date().getFullYear()} modcore`;
});