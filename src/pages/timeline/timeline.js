(() => {
    'use strict';

    const SEARCH_DEBOUNCE_MS = 200;
    const SAVE_DEBOUNCE_MS = 400;
    const REFRESH_DEBOUNCE_MS = 150;
    const DETAIL_RECENT_ROWS = 6;
    const HISTORY_KEY = 'timeline_activity';
    const DAY_MS = 864e5;

    const TYPE_LABELS = {
        installed: 'Installed',
        uninstalled: 'Uninstalled',
        updated: 'Updated',
        permissions_updated: 'Permissions updated',
        enabled: 'Enabled',
        disabled: 'Disabled',
    };
    const EVENT_TYPES = Object.keys(TYPE_LABELS);

    const CAUSE_LABELS = {
        user: 'You',
        automation: 'Automation',
        profile: 'Profile',
        system: 'System',
        unknown: 'Unknown (older records)',
    };
    const CAUSE_SOURCES = Object.keys(CAUSE_LABELS);
    const CAUSE_ICONS = { automation: 'rules', profile: 'profiles', system: 'settings', user: 'current', unknown: 'current' };
    const SESSION_MODES = ['desc', 'asc'];

    const SETTING_FIELDS = [
        { key: 'trackingEnabled', id: 'tracking-enabled-toggle', prop: 'checked' },
        { key: 'sortOrder', id: 'sort-order-select', prop: 'value' },
        { key: 'logsPerPage', id: 'logs-per-page-input', prop: 'value', int: true },
        { key: 'recordLimit', id: 'record-limit-input', prop: 'value', int: true },
        { key: 'pruneDays', id: 'prune-days-input', prop: 'value', int: true },
    ];

    const DEFAULT_SETTINGS = {
        trackingEnabled: false,
        sortOrder: 'desc',
        logsPerPage: 50,
        pruneDays: 90,
        recordLimit: 1000,
    };

    const $ = (id) => document.getElementById(id);

    const el = ModEl;

    const debounce = (fn, wait) => {
        let timer;
        return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), wait); };
    };

    const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;
    const typeLabel = (t) => TYPE_LABELS[t] ?? t;

    const fmtTime = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
    const fmtFull = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'medium' });
    const fmtDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
    const fmtDay = new Intl.DateTimeFormat(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    const collator = new Intl.Collator(undefined, { sensitivity: 'base' });

    const startOfDay = (ts) => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); };

    const notify = window.Status;

    const send = async (type, payload) => {
        const res = await chrome.runtime.sendMessage({ type, payload });
        if (res?.status === 'error') throw new Error(res.message);
        return res;
    };

    const appendHighlighted = (node, text, term) => {
        if (!term) { node.append(text); return; }
        const lower = text.toLowerCase();
        let i = 0;
        let j;
        while ((j = lower.indexOf(term, i)) !== -1) {
            if (j > i) node.append(text.slice(i, j));
            node.append(el('mark', null, text.slice(j, j + term.length)));
            i = j + term.length;
        }
        if (i < text.length) node.append(text.slice(i));
    };

    let records = [];
    let filtered = [];
    let entries = [];
    let installed = new Map();
    let settings = { ...DEFAULT_SETTINGS };
    let loadFailed = false;

    const newFilters = () => ({
        search: '',
        types: new Set(EVENT_TYPES),
        causes: new Set(CAUSE_SOURCES),
        start: null,
        end: null,
    });
    let filters = newFilters();

    let page = 1;
    let pages = 1;

    const byId = new Map();
    const haystacks = new WeakMap();
    const expandedSessions = new Set();
    let detailRecord = null;

    const dom = {
        navButtons: document.querySelectorAll('.nav-item[data-panel-target]'),
        panels: document.querySelectorAll('main > section'),
        search: $('search-input'),
        filterCount: $('filter-count'),
        typeFilters: $('event-type-filters'),
        causeFilters: $('cause-filters'),
        startDate: $('start-date-input'),
        endDate: $('end-date-input'),
        notice: $('tracking-off-notice'),
        list: $('history-list'),
        empty: $('empty-state'),
        emptyTitle: $('empty-title'),
        emptyHint: $('empty-hint'),
        emptyClear: $('empty-clear-btn'),
        pagination: $('pagination-controls'),
        prev: $('prev-page-btn'),
        next: $('next-page-btn'),
        pageInfo: $('page-info'),
        saved: $('settings-saved-indicator'),
        pruneDays: $('prune-days-input'),
        sidePanel: $('side-panel'),
        sidePanelTitle: $('side-panel-title'),
        filtersView: $('filters-view'),
        detailsView: $('details-view'),
        detailBody: $('detail-content'),
    };
    const actionButtons = ['prune-now-btn', 'prune-inactive-btn', 'clear-all-btn', 'reset-defaults-btn'].map($);

    /* Causes */

    const causeSource = (r) => r.cause?.source ?? 'unknown';

    const causeText = (cause) => {
        if (!cause) return '';
        const name = cause.name ? ` "${cause.name}"` : '';
        switch (cause.source) {
            case 'automation': return `Automation${name}`;
            case 'profile': return `Profile${name}`;
            case 'system': return 'System';
            default: return 'You';
        }
    };

    const causeLine = (r) => {
        if (!r.cause) return '';
        const parts = [`Cause: ${causeText(r.cause)}`];
        if (r.cause.trigger) parts.push(`Trigger: ${r.cause.trigger}`);
        return parts.join(', ');
    };

    const sessionTitle = (cause) => {
        const name = cause.name || 'Unnamed';
        if (cause.source === 'automation') return `Automation triggered: ${name}`;
        if (cause.source === 'profile') return `Profile applied: ${name}`;
        return 'Grouped changes';
    };

    /* Data loading */

    const loadInstalled = async () => {
        try {
            const exts = await chrome.management.getAll();
            installed = new Map(exts.map(e => [e.id, { enabled: e.enabled, icons: e.icons }]));
        } catch (e) {
            console.warn('Failed to load installed extensions:', e);
        }
    };

    const cleanRecords = (list) => (Array.isArray(list) ? list : [])
        .filter(r => r && typeof r.timestamp === 'number'
            && typeof r.extensionId === 'string'
            && EVENT_TYPES.includes(r.eventType))
        .map(r => r.id ? r : { ...r, id: `${r.timestamp}-${r.extensionId}-${r.eventType}` });

    const loadSettings = async () => {
        try {
            settings = { ...DEFAULT_SETTINGS, ...(await send('GET_HISTORY_SETTINGS')).settings };
        } catch (e) {
            console.error('Error loading settings:', e);
            notify.error('Failed to load settings.');
        }
        syncSettingsToUI();
    };

    const loadHistory = async () => {
        try {
            records = cleanRecords((await send('GET_EXTENSION_HISTORY')).history);
            loadFailed = false;
        } catch (e) {
            console.error('Error loading history:', e);
            notify.error('Failed to load history.');
            records = [];
            loadFailed = true;
        }
    };

    /* Filtering, sessions, pagination */

    const haystack = (r) => {
        let h = haystacks.get(r);
        if (h === undefined) {
            h = [r.extensionName, r.extensionId, r.details, typeLabel(r.eventType), causeLine(r)]
                .filter(Boolean).join('\n').toLowerCase();
            haystacks.set(r, h);
        }
        return h;
    };

    const matches = (r) => {
        if (!filters.types.has(r.eventType) || !filters.causes.has(causeSource(r))) return false;
        if (filters.start !== null && r.timestamp < filters.start) return false;
        if (filters.end !== null && r.timestamp > filters.end) return false;
        return !filters.search || haystack(r).includes(filters.search);
    };

    const nameOf = (r) => r.extensionName || 'Unknown';
    const COMPARATORS = {
        desc: (a, b) => b.timestamp - a.timestamp,
        asc: (a, b) => a.timestamp - b.timestamp,
        group: (a, b) => collator.compare(nameOf(a), nameOf(b))
            || (a.extensionId < b.extensionId ? -1 : a.extensionId > b.extensionId ? 1 : 0)
            || b.timestamp - a.timestamp,
        type: (a, b) => EVENT_TYPES.indexOf(a.eventType) - EVENT_TYPES.indexOf(b.eventType)
            || b.timestamp - a.timestamp,
    };

    /** Collapses records sharing a session id into one entry (only in time-ordered views). */
    const buildEntries = (list) => {
        if (!SESSION_MODES.includes(settings.sortOrder)) {
            return list.map(record => ({ record, timestamp: record.timestamp }));
        }
        const sessions = new Map();
        for (const r of list) {
            const sid = r.cause?.sessionId;
            if (!sid) continue;
            if (!sessions.has(sid)) sessions.set(sid, []);
            sessions.get(sid).push(r);
        }
        const result = [];
        const emitted = new Set();
        for (const r of list) {
            const sid = r.cause?.sessionId;
            const group = sid && sessions.get(sid);
            if (!group || group.length < 2) {
                result.push({ record: r, timestamp: r.timestamp });
            } else if (!emitted.has(sid)) {
                emitted.add(sid);
                result.push({ sessionId: sid, records: group, cause: r.cause, timestamp: r.timestamp });
            }
        }
        return result;
    };

    const activeFilterCount = () =>
        (filters.types.size !== EVENT_TYPES.length ? 1 : 0)
        + (filters.causes.size !== CAUSE_SOURCES.length ? 1 : 0)
        + (filters.start !== null || filters.end !== null ? 1 : 0);

    const applyFilters = (keepPage = false) => {
        filtered = records.filter(matches).sort(COMPARATORS[settings.sortOrder] ?? COMPARATORS.desc);
        entries = buildEntries(filtered);
        pages = Math.max(1, Math.ceil(entries.length / settings.logsPerPage));
        page = keepPage ? Math.min(page, pages) : 1;

        const n = activeFilterCount();
        dom.filterCount.hidden = n === 0;
        dom.filterCount.textContent = n;
        dom.filterCount.title = `${plural(n, 'filter')} active`;

        render();
    };

    const goToPage = (next) => {
        if (next < 1 || next > pages) return;
        page = next;
        render();
        window.scrollTo({ top: 0 });
    };

    /* List rendering */

    const buildIcon = (record, size = '') => {
        const box = el('span', size);
        ModExtIcon(box, installed.get(record.extensionId)?.icons);
        return box;
    };

    const buildItem = (r) => {
        const li = el('li');
        const btn = el('button', 'history-item');
        btn.type = 'button';
        btn.dataset.recordId = r.id;
        byId.set(r.id, r);

        const title = el('span', 'history-item-title');
        appendHighlighted(title, nameOf(r), filters.search);
        title.append(el('span', 'history-item-version', `v${r.extensionVersion || 'N/A'}`));

        const line = el('span', 'history-item-line');
        const summary = typeLabel(r.eventType) + (r.details ? `: ${r.details}` : '');
        const cause = causeLine(r);
        appendHighlighted(line, cause ? `${summary}, ${cause}` : summary, filters.search);

        const main = el('span', 'history-item-main');
        main.append(title, line);

        const time = el('time', 'history-item-time', fmtTime.format(r.timestamp));
        time.dateTime = new Date(r.timestamp).toISOString();
        time.title = fmtFull.format(r.timestamp);

        btn.append(buildIcon(r), main, time);
        li.append(btn);
        return li;
    };

    const sessionSummary = (recordsInSession) => {
        const extensions = new Set(recordsInSession.map(r => r.extensionId)).size;
        const counts = new Map();
        for (const r of recordsInSession) counts.set(r.eventType, (counts.get(r.eventType) ?? 0) + 1);
        const breakdown = EVENT_TYPES
            .filter(t => counts.has(t))
            .map(t => `${counts.get(t)} ${typeLabel(t).toLowerCase()}`)
            .join(', ');
        return `${plural(extensions, 'extension')} changed: ${breakdown}`;
    };

    const buildSession = (entry) => {
        const open = expandedSessions.has(entry.sessionId);
        const li = el('li');
        const wrap = el('div', 'session');

        const header = el('button', 'session-header');
        header.type = 'button';
        header.dataset.sessionId = entry.sessionId;
        header.setAttribute('aria-expanded', String(open));

        const badge = el('span', 'session-icon');
        badge.append(ModIcon(CAUSE_ICONS[entry.cause.source] ?? 'current'));

        const main = el('span', 'history-item-main');
        const title = el('span', 'history-item-title');
        appendHighlighted(title, sessionTitle(entry.cause), filters.search);
        main.append(title, el('span', 'history-item-line', sessionSummary(entry.records)));
        if (entry.cause.trigger) main.append(el('span', 'history-item-line', `Trigger: ${entry.cause.trigger}`));

        const time = el('time', 'history-item-time', fmtTime.format(entry.timestamp));
        time.dateTime = new Date(entry.timestamp).toISOString();
        time.title = fmtFull.format(entry.timestamp);

        const chevron = ModIcon('arrow-down', 'sm');
        chevron.classList.add('session-chevron');
        header.append(badge, main, time, chevron);

        const items = el('ul', 'session-items');
        items.hidden = !open;
        [...entry.records].sort(COMPARATORS.group).forEach(r => items.append(buildItem(r)));

        wrap.append(header, items);
        li.append(wrap);
        return li;
    };

    const buildEntry = (entry) => (entry.sessionId ? buildSession(entry) : buildItem(entry.record));

    const showEmptyState = () => {
        const filteredOut = records.length > 0;
        dom.empty.hidden = false;
        dom.emptyClear.hidden = !filteredOut;
        if (loadFailed) {
            dom.emptyTitle.textContent = 'Couldn\u2019t load history';
            dom.emptyHint.textContent = 'Reload this page to try again.';
        } else if (filteredOut) {
            dom.emptyTitle.textContent = 'No matching events';
            dom.emptyHint.textContent = 'Try different search terms or filters.';
        } else {
            dom.emptyTitle.textContent = 'No activity recorded yet';
            dom.emptyHint.textContent = settings.trackingEnabled
                ? 'Installs, updates, enables, disables, and permission changes will appear here.'
                : 'Timeline is turned off. Turn it on in Settings to start recording.';
        }
    };

    const render = () => {
        dom.list.replaceChildren();
        byId.clear();
        dom.notice.hidden = settings.trackingEnabled;

        if (entries.length === 0) {
            showEmptyState();
            dom.pagination.hidden = true;
            return;
        }
        dom.empty.hidden = true;

        const mode = settings.sortOrder;
        const today = startOfDay(Date.now());
        const y = new Date(today);
        y.setDate(y.getDate() - 1);
        const yesterday = y.getTime();

        const keyOf = mode === 'group' ? (e) => e.record.extensionId
            : mode === 'type' ? (e) => e.record.eventType
                : (e) => startOfDay(e.timestamp);
        const labelOf = mode === 'group' ? (e) => nameOf(e.record)
            : mode === 'type' ? (e) => typeLabel(e.record.eventType)
                : (e) => {
                    const s = startOfDay(e.timestamp);
                    return s === today ? 'Today' : s === yesterday ? 'Yesterday' : fmtDay.format(e.timestamp);
                };

        const start = (page - 1) * settings.logsPerPage;
        const frag = document.createDocumentFragment();
        let lastKey;
        let items;

        for (const entry of entries.slice(start, start + settings.logsPerPage)) {
            const key = keyOf(entry);
            if (key !== lastKey) {
                const section = el('section', 'history-group');
                section.append(el('h3', 'history-group-title', labelOf(entry)));
                items = el('ul', 'history-items');
                section.append(items);
                frag.append(section);
                lastKey = key;
            }
            items.append(buildEntry(entry));
        }
        dom.list.append(frag);

        dom.pagination.hidden = pages <= 1;
        dom.prev.disabled = page === 1;
        dom.next.disabled = page === pages;
        dom.pageInfo.textContent = `Page ${page} of ${pages}`;
    };

    /* Side panel */

    const openSidePanel = (view) => {
        const showFilters = view === 'filters';
        dom.filtersView.hidden = !showFilters;
        dom.detailsView.hidden = showFilters;
        dom.sidePanelTitle.textContent = showFilters ? 'Filters' : 'Event details';
        if (!dom.sidePanel.open) dom.sidePanel.showModal();
    };

    const closeSidePanel = () => {
        if (dom.sidePanel.open) dom.sidePanel.close();
    };

    /* Detail view */

    const detailRow = (label, value) => {
        const row = el('div', 'kv-row');
        row.append(el('span', 'kv-label', label));
        const val = el('span', 'kv-value');
        if (value instanceof Node) val.append(value);
        else val.textContent = value;
        row.append(val);
        return row;
    };

    const causeRows = (r) => {
        const cause = r.cause;
        if (!cause) return [detailRow('Source', 'Not recorded (older event)')];
        return [
            detailRow('Source', CAUSE_LABELS[cause.source] ?? cause.source),
            cause.name ? detailRow('Name', cause.name) : null,
            cause.trigger ? detailRow('Trigger', cause.trigger) : null,
            cause.detail ? detailRow('Action', cause.detail) : null,
        ];
    };

    const openDetail = (r) => {
        detailRecord = r;
        const ext = installed.get(r.extensionId);

        const mine = records.filter(x => x.extensionId === r.extensionId);
        let first = Infinity;
        let last = -Infinity;
        for (const x of mine) { first = Math.min(first, x.timestamp); last = Math.max(last, x.timestamp); }
        const recent = mine.slice().sort(COMPARATORS.desc).slice(0, DETAIL_RECENT_ROWS);

        const statusText = ext ? (ext.enabled ? 'Enabled' : 'Disabled') : 'Uninstalled';

        const frag = document.createDocumentFragment();

        const header = el('div', 'detail-header');
        const identity = el('div', 'detail-identity');
        const meta = el('div', 'detail-meta');
        meta.append(
            el('span', 'history-item-version', `v${r.extensionVersion || 'N/A'}`),
            el('span', ext?.enabled ? 'badge badge-accent' : 'badge', statusText),
        );
        identity.append(el('h4', null, nameOf(r)), meta);
        header.append(buildIcon(r, 'ext-icon-lg'), identity);
        frag.append(header);

        const rows = el('div', 'kv');
        rows.append(...[
            detailRow('Type', typeLabel(r.eventType)),
            detailRow('When', fmtFull.format(r.timestamp)),
            r.details ? detailRow('Details', r.details) : null,
            ...causeRows(r),
            detailRow('Extension ID', el('code', null, r.extensionId)),
            detailRow('Total events', String(mine.length)),
            detailRow('First seen', fmtDate.format(first)),
            detailRow('Last seen', fmtDate.format(last)),
        ].filter(Boolean));
        frag.append(rows);

        if (recent.length) {
            const section = el('section', 'detail-section');
            section.append(el('h5', 'detail-section-title', 'Recent activity'));
            const ul = el('ul', 'detail-recent');
            for (const x of recent) {
                const li = el('li');
                li.append(el('span', null, typeLabel(x.eventType)));
                if (x.details) li.append(el('span', 'detail-recent-sub', x.details));
                const cause = causeLine(x);
                if (cause) li.append(el('span', 'detail-recent-sub', cause));

                const time = el('time', null, fmtFull.format(x.timestamp));
                time.dateTime = new Date(x.timestamp).toISOString();
                li.append(time);
                ul.append(li);
            }
            section.append(ul);
            frag.append(section);
        }

        dom.detailBody.replaceChildren(frag);
        openSidePanel('details');
    };

    const filterToDetailExtension = () => {
        if (!detailRecord) return;
        dom.search.value = detailRecord.extensionId;
        filters.search = detailRecord.extensionId.toLowerCase();
        closeSidePanel();
        applyFilters();
    };

    const copyDetailId = async () => {
        if (!detailRecord) return;
        try {
            await navigator.clipboard.writeText(detailRecord.extensionId);
            notify.success('Extension ID copied.');
        } catch {
            notify.error('Couldn\u2019t copy to the clipboard.');
        }
    };

    /* Filters */

    const buildCheckboxes = (container, values, labelFor) => {
        const frag = document.createDocumentFragment();
        for (const value of values) {
            const label = el('label', 'choice');
            const input = el('input');
            input.type = 'checkbox';
            input.value = value;
            input.checked = true;
            label.append(input, el('span', null, labelFor(value)));
            frag.append(label);
        }
        container.replaceChildren(frag);
    };

    const setChecked = (container, values) => {
        for (const input of container.querySelectorAll('input')) input.checked = values.has(input.value);
    };

    const readChecked = (container) =>
        new Set([...container.querySelectorAll('input:checked')].map(i => i.value));

    const readTypeFilters = () => { filters.types = readChecked(dom.typeFilters); applyFilters(); };
    const readCauseFilters = () => { filters.causes = readChecked(dom.causeFilters); applyFilters(); };

    const readDateFilters = () => {
        const s = dom.startDate.value;
        const e = dom.endDate.value;
        filters.start = s ? new Date(`${s}T00:00:00`).getTime() : null;
        filters.end = e ? new Date(`${e}T23:59:59.999`).getTime() : null;
        dom.endDate.min = s;
        dom.startDate.max = e;
        applyFilters();
    };

    const resetFilters = () => {
        filters = newFilters();
        dom.search.value = '';
        dom.startDate.value = dom.endDate.value = '';
        dom.startDate.max = dom.endDate.min = '';
        setChecked(dom.typeFilters, filters.types);
        setChecked(dom.causeFilters, filters.causes);
        applyFilters();
    };

    /* Settings */

    const syncSettingsToUI = () => {
        for (const f of SETTING_FIELDS) $(f.id)[f.prop] = settings[f.key];
    };

    const readSettingsFromUI = () => {
        for (const f of SETTING_FIELDS) {
            const input = $(f.id);
            let v = input[f.prop];
            if (f.int) {
                v = parseInt(v, 10);
                if (!Number.isFinite(v)) v = settings[f.key];
                v = Math.min(+input.max, Math.max(+input.min, v));
                input.value = v;
            }
            settings[f.key] = v;
        }
    };

    const flashSaved = () => {
        dom.saved.textContent = 'Saved';
        clearTimeout(flashSaved.timer);
        flashSaved.timer = setTimeout(() => { dom.saved.textContent = ''; }, 2000);
    };

    const saveSettings = async () => {
        try {
            await send('UPDATE_HISTORY_SETTINGS', settings);
            flashSaved();
            applyFilters();
        } catch (e) {
            console.error('Error saving settings:', e);
            notify.error('Failed to save settings.');
        }
    };

    const debouncedSave = debounce(saveSettings, SAVE_DEBOUNCE_MS);

    const onSettingChange = () => {
        readSettingsFromUI();
        dom.notice.hidden = settings.trackingEnabled;
        debouncedSave();
    };

    const resetDefaults = async () => {
        if (!(await askConfirm('Reset all Timeline settings to their defaults?', 'Reset'))) return;
        settings = { ...DEFAULT_SETTINGS };
        syncSettingsToUI();
        await saveSettings();
    };

    /* Data actions */

    const askConfirm = (message, ok = 'Delete') => ModConfirm(message, { ok });

    const runAction = async (action, successMessage) => {
        actionButtons.forEach(b => { b.disabled = true; });
        try {
            const res = await action();
            await Promise.all([loadHistory(), loadInstalled()]);
            applyFilters(true);
            notify.success(successMessage(res));
        } catch (e) {
            console.error('Action failed:', e);
            notify.error(e.message || 'Something went wrong.');
        } finally {
            actionButtons.forEach(b => { b.disabled = false; });
        }
    };

    const removedMessage = (res) => `Removed ${plural(res.removed ?? 0, 'record')}.`;

    const pruneNow = async () => {
        const input = dom.pruneDays;
        const days = parseInt(input.value, 10);
        if (!input.checkValidity() || !Number.isFinite(days)) { input.reportValidity(); return; }

        const cutoff = Date.now() - days * DAY_MS;
        const count = records.filter(r => r.timestamp < cutoff).length;
        if (!count) { notify.info(`No records older than ${plural(days, 'day')}.`); return; }
        if (!(await askConfirm(`Delete ${plural(count, 'record')} older than ${plural(days, 'day')}? This can\u2019t be undone.`))) return;

        runAction(() => send('PRUNE_HISTORY_BY_DAYS', { daysToKeep: days }), removedMessage);
    };

    const pruneInactive = async () => {
        if (installed.size === 0) { notify.error('Couldn\u2019t read the installed extensions list.'); return; }
        const count = records.filter(r => !installed.has(r.extensionId)).length;
        if (!count) { notify.info('No history for uninstalled extensions.'); return; }
        if (!(await askConfirm(`Delete ${plural(count, 'record')} for extensions that are no longer installed? This can\u2019t be undone.`))) return;

        runAction(() => send('PRUNE_INACTIVE_EXTENSIONS'), removedMessage);
    };

    const clearAll = async () => {
        if (!records.length) { notify.info('There\u2019s no history to clear.'); return; }
        if (!(await askConfirm(`Delete all ${plural(records.length, 'record')}? This can\u2019t be undone.`, 'Clear all'))) return;

        runAction(() => send('CLEAR_EXTENSION_HISTORY'), removedMessage);
    };

    /* Navigation & global handlers */

    const switchPanel = (targetId) => {
        dom.navButtons.forEach(btn => {
            const active = btn.dataset.panelTarget === targetId;
            if (active) btn.setAttribute('aria-current', 'page');
            else btn.removeAttribute('aria-current');
        });
        dom.panels.forEach(panel => { panel.hidden = panel.id !== targetId; });
        closeSidePanel();
    };

    const onGlobalKeydown = (e) => {
        if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
        const t = e.target;
        if (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName)) return;
        if (document.querySelector('dialog[open]') || $('panel-history').hidden) return;
        e.preventDefault();
        dom.search.focus();
    };

    const refreshLive = debounce(async () => {
        await loadInstalled();
        applyFilters(true);
    }, REFRESH_DEBOUNCE_MS);

    const onStorageChanged = (changes, area) => {
        if (area !== 'local' || !changes[HISTORY_KEY]) return;
        records = cleanRecords(changes[HISTORY_KEY].newValue);
        loadFailed = false;
        refreshLive();
    };

    const onListClick = (e) => {
        const header = e.target.closest('.session-header');
        if (header) {
            const open = header.getAttribute('aria-expanded') !== 'true';
            header.setAttribute('aria-expanded', String(open));
            header.nextElementSibling.hidden = !open;
            if (open) expandedSessions.add(header.dataset.sessionId);
            else expandedSessions.delete(header.dataset.sessionId);
            return;
        }
        const item = e.target.closest('.history-item');
        const record = item && byId.get(item.dataset.recordId);
        if (record) openDetail(record);
    };

    const setupEventListeners = () => {
        dom.navButtons.forEach(btn => btn.addEventListener('click', () => switchPanel(btn.dataset.panelTarget)));

        dom.search.addEventListener('input', debounce(() => {
            filters.search = dom.search.value.trim().toLowerCase();
            applyFilters();
        }, SEARCH_DEBOUNCE_MS));

        $('filter-toggle-btn').addEventListener('click', () => openSidePanel('filters'));
        document.querySelectorAll('[data-close-panel]').forEach(btn => btn.addEventListener('click', closeSidePanel));

        dom.typeFilters.addEventListener('change', readTypeFilters);
        dom.causeFilters.addEventListener('change', readCauseFilters);
        $('select-all-filters-btn').addEventListener('click', () => { setChecked(dom.typeFilters, new Set(EVENT_TYPES)); readTypeFilters(); });
        $('select-none-filters-btn').addEventListener('click', () => { setChecked(dom.typeFilters, new Set()); readTypeFilters(); });
        dom.startDate.addEventListener('change', readDateFilters);
        dom.endDate.addEventListener('change', readDateFilters);
        $('reset-filters-btn').addEventListener('click', resetFilters);
        dom.emptyClear.addEventListener('click', resetFilters);

        dom.list.addEventListener('click', onListClick);
        dom.prev.addEventListener('click', () => goToPage(page - 1));
        dom.next.addEventListener('click', () => goToPage(page + 1));

        for (const f of SETTING_FIELDS) $(f.id).addEventListener('change', onSettingChange);
        $('enable-tracking-btn').addEventListener('click', () => {
            $('tracking-enabled-toggle').checked = true;
            onSettingChange();
        });

        $('prune-now-btn').addEventListener('click', pruneNow);
        $('prune-inactive-btn').addEventListener('click', pruneInactive);
        $('clear-all-btn').addEventListener('click', clearAll);
        $('reset-defaults-btn').addEventListener('click', resetDefaults);

        $('detail-filter-btn').addEventListener('click', filterToDetailExtension);
        $('copy-detail-id-btn').addEventListener('click', copyDetailId);

        document.addEventListener('keydown', onGlobalKeydown);
        chrome.storage.onChanged.addListener(onStorageChanged);
    };

    const init = async () => {
        buildCheckboxes(dom.typeFilters, EVENT_TYPES, typeLabel);
        buildCheckboxes(dom.causeFilters, CAUSE_SOURCES, (s) => CAUSE_LABELS[s]);
        setupEventListeners();

        await Promise.all([loadSettings(), loadInstalled(), loadHistory()]);
        applyFilters();
    };

    init();
})();