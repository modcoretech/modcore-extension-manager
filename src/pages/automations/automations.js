import {
    RULES_STORAGE_KEY,
    RULE_STATS_KEY,
    URL_PROTOCOL,
    DAY_LABELS,
    stripProtocol,
    getConditions,
    isTimeCondition,
    describeCondition,
    timeConditionsSatisfiable,
} from '../../background/automations-manager.js';
import { loadProfileStore } from '../../shared/profiles.js';

const FALLBACK_ICON = '../../shared/assets/icons/svg/updatelogo.svg';

const ACTION_KINDS = {
    enable: { label: 'Enable extensions', targetType: 'extension' },
    disable: { label: 'Disable extensions', targetType: 'extension' },
    apply: { label: 'Apply a profile', targetType: 'profile' },
};

const CONDITION_TYPES = {
    time: 'Specific time',
    time_range: 'Time range',
    url: 'URL match',
};

const MATCH_TYPES = { contains: 'Contains', startsWith: 'Starts with', exact: 'Exactly matches' };

const state = {
    rules: [],
    extensions: [],
    profiles: [],
    stats: {},
    selected: new Set(),
    filters: { query: '', status: 'all', trigger: 'all', sort: 'default' },
    panel: null,
    baseline: '',
    saving: false,
};

const $ = (id) => document.getElementById(id);
const byName = (a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' });
const makeUid = () => Math.random().toString(36).slice(2, 8);

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

function icon(name) {
    const node = el('span', `icon icon-${name}`);
    node.setAttribute('aria-hidden', 'true');
    return node;
}

function iconButton(iconName, action, label, extraClass = '') {
    const btn = el('button', `btn-icon ${extraClass}`.trim());
    btn.type = 'button';
    btn.dataset.action = action;
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.append(icon(iconName));
    return btn;
}

function labeled(text, control, className = 'field') {
    const group = el('div', className);
    control.id ||= `f-${makeUid()}`;
    const label = el('label', 'label', text);
    label.htmlFor = control.id;
    group.append(label, control);
    return group;
}

function select(className, options, value) {
    const node = el('select', className);
    for (const [val, label] of Object.entries(options)) node.append(new Option(label, val, false, val === value));
    return node;
}

function timeInput(className, value) {
    const node = el('input', className);
    node.type = 'time';
    node.value = value || '';
    return node;
}

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
function timeAgo(timestamp) {
    const seconds = (timestamp - Date.now()) / 1000;
    for (const [unit, size] of [['day', 86400], ['hour', 3600], ['minute', 60]]) {
        if (Math.abs(seconds) >= size) return rtf.format(Math.round(seconds / size), unit);
    }
    return 'just now';
}

const normalizeUrl = (value) => {
    const cleaned = stripProtocol(String(value ?? '').trim());
    return cleaned ? URL_PROTOCOL + cleaned : '';
};

const extensionIcon = (ext) => ext.icons?.at(-1)?.url || FALLBACK_ICON;

async function loadData() {
    const [self, extensions, profileStore, local] = await Promise.all([
        chrome.management.getSelf(),
        chrome.management.getAll(),
        loadProfileStore(),
        chrome.storage.local.get([RULES_STORAGE_KEY, RULE_STATS_KEY]),
    ]);
    state.extensions = extensions.filter(e => e.type === 'extension' && e.id !== self.id).sort(byName);
    state.profiles = Object.values(profileStore.profiles).sort(byName);
    state.stats = local[RULE_STATS_KEY] ?? {};
    const rules = Array.isArray(local[RULES_STORAGE_KEY]) ? local[RULES_STORAGE_KEY] : [];
    state.rules = rules
        .filter(r => r && typeof r === 'object' && r.id)
        .map(r => ({ ...r, enabled: r.enabled !== false }));
    for (const id of [...state.selected]) {
        if (!state.rules.some(r => r.id === id)) state.selected.delete(id);
    }
}

async function saveRules(rules) {
    const res = await chrome.runtime.sendMessage({ type: 'SAVE_RULES', payload: rules });
    if (res?.status !== 'success') throw new Error(res?.message || 'Could not save rules.');
    state.rules = rules;
    renderList();
}

async function guarded(task, failureMessage) {
    try {
        await task();
    } catch (err) {
        console.error(failureMessage, err);
        Status.error(err?.message || failureMessage);
    }
}

function confirmDialog({ title = 'Please confirm', message, confirmLabel = 'Confirm', danger = true }) {
    return new Promise(resolve => {
        const dialog = $('confirm-dialog');
        $('confirm-title').textContent = title;
        $('confirm-message').textContent = message;
        const ok = $('confirm-ok');
        ok.textContent = confirmLabel;
        ok.className = `btn ${danger ? 'danger' : 'primary'}`;
        dialog.returnValue = '';
        dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
        dialog.showModal();
    });
}

function describeAction(action) {
    if (action.targetType === 'profile') {
        const profile = state.profiles.find(p => p.id === action.targetIds?.[0]);
        return {
            text: profile ? `Apply profile "${profile.name}"` : 'Apply a profile',
            title: profile ? '' : 'Choose a profile',
            icon: 'profiles',
            missing: !profile,
        };
    }
    const verb = action.type === 'enable' ? 'Enable' : 'Disable';
    const ids = action.targetIds ?? [];
    const names = ids.map(id => state.extensions.find(e => e.id === id)?.name);
    const missing = names.some(n => !n) || !ids.length;
    let text = `${verb} extensions`;
    if (ids.length === 1) text = `${verb} ${names[0] ?? 'missing extension'}`;
    else if (ids.length > 1) text = `${verb} ${ids.length} extensions`;
    return { text, title: names.map(n => n ?? 'Missing extension').join('\n'), icon: 'power', missing };
}

const conditionIcon = (c) => (c.type === 'url' ? 'link' : 'clock');

function chip(iconName, text, title) {
    const node = el('span', 'chip');
    node.append(icon(iconName), text);
    if (title) node.title = title;
    return node;
}

function conditionChips(conditions) {
    const nodes = [];
    conditions.forEach((c, i) => {
        if (i) nodes.push(el('span', 'chip-joiner', 'AND'));
        nodes.push(chip(conditionIcon(c), describeCondition(c)));
    });
    return nodes;
}

function actionChips(actions) {
    return actions.map(a => {
        const d = describeAction(a);
        return chip(d.icon, d.text, d.title);
    });
}

function ruleLine(label, nodes) {
    const line = el('div', 'rule-line');
    const chips = el('div', 'chips');
    chips.append(...nodes);
    line.append(el('span', 'rule-label', label), chips);
    return line;
}

const hasMissingTargets = (rule) => (rule.actions ?? []).some(a => describeAction(a).missing);

function ruleMeta(rule) {
    const stats = state.stats[rule.id];
    if (!stats?.runs) return 'Has not run yet';
    return `Ran ${stats.runs} time${stats.runs === 1 ? '' : 's'} · last ${timeAgo(stats.lastRun)}`;
}

function buildRuleCard(rule) {
    const selected = state.selected.has(rule.id);
    const card = el('li', `rule-card${rule.enabled ? '' : ' is-disabled'}${selected ? ' is-selected' : ''}`);
    card.dataset.ruleId = rule.id;

    const check = el('input', 'rule-check');
    check.type = 'checkbox';
    check.checked = selected;
    check.setAttribute('aria-label', `Select "${rule.name}"`);

    const head = el('div', 'rule-head');
    head.append(el('h3', 'rule-name', rule.name));
    if (!rule.enabled) head.append(el('span', 'badge off', 'Off'));
    if (hasMissingTargets(rule)) {
        const warn = el('span', 'badge warning', 'Missing target');
        warn.title = 'An extension or profile used by this rule no longer exists.';
        head.append(warn);
    }

    const main = el('div', 'rule-main');
    main.append(
        head,
        ruleLine('When', conditionChips(getConditions(rule.trigger))),
        ruleLine('Then', actionChips(rule.actions ?? [])),
        el('p', 'rule-meta', ruleMeta(rule)),
    );

    const toggle = el('label', 'switch');
    toggle.title = rule.enabled ? 'Disable rule' : 'Enable rule';
    const toggleInput = el('input', 'rule-toggle');
    toggleInput.type = 'checkbox';
    toggleInput.checked = rule.enabled;
    toggleInput.setAttribute('role', 'switch');
    toggleInput.setAttribute('aria-label', `Enable "${rule.name}"`);
    toggle.append(toggleInput, el('span', 'slider'));

    const controls = el('div', 'rule-controls');
    controls.append(
        toggle,
        iconButton('refresh', 'run', 'Run now'),
        iconButton('copy', 'duplicate', 'Duplicate'),
        iconButton('edit', 'edit', 'Edit'),
        iconButton('trash', 'delete', 'Delete', 'danger'),
    );

    card.append(check, main, controls);
    return card;
}

function ruleHasTrigger(rule, kind) {
    const conditions = getConditions(rule.trigger);
    return kind === 'time' ? conditions.some(isTimeCondition) : conditions.some(c => c.type === 'url');
}

function visibleRules() {
    const { query, status, trigger, sort } = state.filters;
    const q = query.toLowerCase();
    const list = state.rules.filter(rule =>
        (!q || rule.name?.toLowerCase().includes(q)) &&
        (status === 'all' || (status === 'enabled') === rule.enabled) &&
        (trigger === 'all' || ruleHasTrigger(rule, trigger))
    );
    if (sort === 'name') list.sort(byName);
    else if (sort === 'recent') list.sort((a, b) => (state.stats[b.id]?.lastRun ?? 0) - (state.stats[a.id]?.lastRun ?? 0));
    return list;
}

function renderList() {
    const total = state.rules.length;
    const rules = visibleRules();

    $('empty-state').hidden = total > 0;
    $('toolbar').hidden = total === 0;
    $('no-results').hidden = !(total > 0 && rules.length === 0);
    $('list-header').hidden = rules.length === 0;
    $('list-count').textContent = `${rules.length} of ${total} rule${total === 1 ? '' : 's'}`;

    const enabled = state.rules.filter(r => r.enabled).length;
    $('rules-summary').textContent = total
        ? `${enabled} of ${total} rule${total === 1 ? '' : 's'} active.`
        : 'Automatically enable, disable, or apply profiles based on time or the sites you visit.';
    const count = $('rules-count');
    count.hidden = total === 0;
    count.textContent = String(total);

    const fragment = document.createDocumentFragment();
    rules.forEach(rule => fragment.append(buildRuleCard(rule)));
    $('rules-list').replaceChildren(fragment);
    updateSelectionUI();
}

function updateSelectionUI() {
    const ids = [...$('rules-list').querySelectorAll('.rule-card')].map(c => c.dataset.ruleId);
    const selectedVisible = ids.filter(id => state.selected.has(id)).length;
    const all = $('select-all');
    all.checked = ids.length > 0 && selectedVisible === ids.length;
    all.indeterminate = selectedVisible > 0 && selectedVisible < ids.length;

    const count = state.selected.size;
    $('bulk-bar').hidden = count === 0 || state.panel !== 'rules';
    $('bulk-count').textContent = `${count} selected`;
}

function setSelected(ruleId, selected) {
    if (selected) state.selected.add(ruleId);
    else state.selected.delete(ruleId);
    $('rules-list').querySelector(`[data-rule-id="${CSS.escape(ruleId)}"]`)?.classList.toggle('is-selected', selected);
    updateSelectionUI();
}

function setRulesEnabled(ids, enabled) {
    const set = new Set(ids);
    return saveRules(state.rules.map(r => (set.has(r.id) ? { ...r, enabled } : r)));
}

async function runRule(rule) {
    await guarded(async () => {
        const res = await chrome.runtime.sendMessage({ type: 'RUN_RULE', payload: { id: rule.id } });
        if (res?.status === 'error') throw new Error(res.message);
        Status.success(`Ran "${rule.name}".`);
    }, 'Could not run the rule.');
}

function duplicateRule(rule) {
    const names = new Set(state.rules.map(r => r.name.toLowerCase()));
    let name = `${rule.name} (Copy)`;
    for (let n = 2; names.has(name.toLowerCase()); n++) name = `${rule.name} (Copy ${n})`;
    const copy = { ...structuredClone(rule), id: `rule_${crypto.randomUUID()}`, name, enabled: false };
    return guarded(async () => {
        await saveRules([...state.rules, copy]);
        Status.success('Rule duplicated and left disabled.');
    }, 'Could not duplicate the rule.');
}

async function deleteRules(ids, label) {
    const ok = await confirmDialog({
        title: 'Delete rules',
        message: `Delete ${label}? This cannot be undone.`,
        confirmLabel: 'Delete',
    });
    if (!ok) return;
    const set = new Set(ids);
    set.forEach(id => state.selected.delete(id));
    await guarded(async () => {
        await saveRules(state.rules.filter(r => !set.has(r.id)));
        Status.success(`Deleted ${set.size} rule${set.size === 1 ? '' : 's'}.`);
    }, 'Could not delete rules.');
}

function onListClick(e) {
    const card = e.target.closest('.rule-card');
    if (!card) return;
    const rule = state.rules.find(r => r.id === card.dataset.ruleId);
    if (!rule) return;

    if (e.target.classList.contains('rule-check')) {
        setSelected(rule.id, e.target.checked);
        return;
    }
    switch (e.target.closest('[data-action]')?.dataset.action) {
        case 'run': runRule(rule); break;
        case 'duplicate': duplicateRule(rule); break;
        case 'edit': openEditor(rule); break;
        case 'delete': deleteRules([rule.id], `"${rule.name}"`); break;
    }
}

function onListChange(e) {
    const toggle = e.target.closest('.rule-toggle');
    if (!toggle) return;
    const id = toggle.closest('.rule-card').dataset.ruleId;
    guarded(() => setRulesEnabled([id], toggle.checked), 'Could not update the rule.')
        .then(renderList);
}

function showPanel(name) {
    state.panel = name;
    $('panel-rules').hidden = name !== 'rules';
    $('panel-editor').hidden = name !== 'editor';
    document.querySelectorAll('.nav-item[data-nav]').forEach(btn => {
        const active = btn.dataset.nav === name;
        btn.classList.toggle('is-active', active);
        if (active) btn.setAttribute('aria-current', 'page');
        else btn.removeAttribute('aria-current');
    });
    updateSelectionUI();
}

/* Editor */

function daySelector(days) {
    const wrap = el('div', 'days');
    DAY_LABELS.forEach((label, value) => {
        const item = el('label', 'day');
        const input = el('input');
        input.type = 'checkbox';
        input.value = String(value);
        input.checked = days.includes(value);
        item.append(input, el('span', null, label));
        wrap.append(item);
    });
    const presets = el('div', 'day-presets');
    for (const [label, preset] of [['Weekdays', [1, 2, 3, 4, 5]], ['Weekends', [0, 6]], ['Every day', [0, 1, 2, 3, 4, 5, 6]]]) {
        const btn = el('button', 'link-btn', label);
        btn.type = 'button';
        btn.addEventListener('click', () => {
            wrap.querySelectorAll('input').forEach(i => { i.checked = preset.includes(Number(i.value)); });
            wrap.dispatchEvent(new Event('change', { bubbles: true }));
        });
        presets.append(btn);
    }
    wrap.append(presets);
    return wrap;
}

function buildConditionFields(cond) {
    const wrap = el('div', 'stack');

    if (cond.type === 'url') {
        const input = el('input', 'cond-url');
        input.type = 'text';
        input.placeholder = 'example.com';
        input.value = stripProtocol(cond.url);
        input.autocomplete = 'off';
        input.spellcheck = false;
        input.setAttribute('aria-label', 'URL or domain');
        input.addEventListener('paste', (e) => {
            const pasted = e.clipboardData?.getData('text') ?? '';
            if (!/^https?:\/\//i.test(pasted)) return;
            e.preventDefault();
            input.value = stripProtocol(pasted);
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        const box = el('div', 'url-input');
        box.append(el('span', 'prefix', URL_PROTOCOL), input);

        const urlGroup = el('div', 'field');
        urlGroup.style.flex = '2 1 220px';
        const urlLabel = el('span', 'label', 'URL');
        urlGroup.append(urlLabel, box);

        const row = el('div', 'row');
        row.append(urlGroup, labeled('Match', select('cond-match', MATCH_TYPES, cond.matchType || 'contains')));
        wrap.append(row);
        return wrap;
    }

    const row = el('div', 'row');
    if (cond.type === 'time') {
        row.append(labeled('Time', timeInput('cond-time', cond.time)));
    } else {
        row.append(
            labeled('Start', timeInput('cond-start', cond.startTime)),
            labeled('End', timeInput('cond-end', cond.endTime)),
        );
    }
    const days = el('div', 'field');
    days.append(el('span', 'label', 'Days'), daySelector(cond.days ?? [1, 2, 3, 4, 5]));
    wrap.append(row, days);
    if (cond.type === 'time_range') wrap.append(el('p', 'muted small cond-hint'));
    return wrap;
}

function readCondition(card, type = card.querySelector('.cond-type').value) {
    const q = (selector) => card.querySelector(selector)?.value ?? '';
    if (type === 'url') return { type, url: normalizeUrl(q('.cond-url')), matchType: q('.cond-match') || 'contains' };
    const days = [...card.querySelectorAll('.days input:checked')].map(i => Number(i.value));
    if (type === 'time') return { type, time: q('.cond-time'), days };
    return { type, startTime: q('.cond-start'), endTime: q('.cond-end'), days };
}

function buildConditionCard(cond) {
    const card = el('div', 'sub-card condition-card');
    card.dataset.type = cond.type;

    const head = el('div', 'sub-head');
    head.append(el('span', 'sub-badge'), iconButton('trash', 'remove', 'Remove condition', 'danger'));

    const fields = el('div', 'cond-fields');
    fields.append(buildConditionFields(cond));
    const typeSelect = select('cond-type', CONDITION_TYPES, cond.type);

    typeSelect.addEventListener('change', () => {
        const prev = readCondition(card, card.dataset.type);
        const type = typeSelect.value;
        card.dataset.type = type;
        fields.replaceChildren(buildConditionFields({
            ...prev,
            type,
            time: prev.time ?? prev.startTime,
            startTime: prev.startTime ?? prev.time,
        }));
    });

    card.append(head, labeled('Type', typeSelect), fields);
    return card;
}

function renderConditions(conditions) {
    $('conditions').replaceChildren(...conditions.map(buildConditionCard));
    renumber();
}

function renumber() {
    const cards = [...document.querySelectorAll('.condition-card')];
    cards.forEach((card, i) => {
        card.querySelector('.sub-badge').textContent = `Condition ${i + 1}`;
        card.previousElementSibling?.classList.contains('and-joiner') && card.previousElementSibling.remove();
        if (i > 0) card.before(el('div', 'and-joiner', 'AND'));
    });
    document.querySelectorAll('.action-card').forEach((card, i) => {
        card.querySelector('.sub-badge').textContent = `Action ${i + 1}`;
    });
}

function buildPicker(kind, selectedIds) {
    const isProfile = kind === 'apply';
    const known = isProfile ? state.profiles : state.extensions;
    const missing = selectedIds
        .filter(id => !known.some(item => item.id === id))
        .map(id => ({ id, name: `Unavailable (${id.slice(0, 8)}…)`, unavailable: true }));
    const items = [...known, ...missing];
    const group = `pick-${makeUid()}`;

    const root = el('div', 'picker');
    const bar = el('div', 'picker-bar');
    const search = el('input');
    search.type = 'search';
    search.placeholder = isProfile ? 'Search profiles…' : 'Search extensions…';
    search.setAttribute('aria-label', search.placeholder);
    const count = el('span', 'picker-count');
    bar.append(search);

    const list = el('div', 'picker-list');
    const rows = items.map(item => {
        const row = el('label', 'picker-item');
        const input = el('input');
        input.type = isProfile ? 'radio' : 'checkbox';
        input.name = group;
        input.value = item.id;
        input.checked = selectedIds.includes(item.id);
        row.append(input);
        if (!isProfile && !item.unavailable) {
            const img = el('img');
            img.alt = '';
            img.src = extensionIcon(item);
            img.addEventListener('error', () => { img.src = FALLBACK_ICON; }, { once: true });
            row.append(img);
        }
        row.append(el('span', null, item.name || 'Unnamed'));
        row.dataset.name = (item.name || '').toLowerCase();
        return row;
    });
    list.append(...rows);
    if (!items.length) list.append(el('p', 'picker-empty', isProfile ? 'No profiles yet.' : 'No other extensions found.'));

    const updateCount = () => {
        const n = list.querySelectorAll('input:checked').length;
        count.textContent = isProfile ? '' : `${n} selected`;
    };
    const setVisible = (checked) => {
        rows.filter(r => !r.hidden).forEach(r => { r.querySelector('input').checked = checked; });
        updateCount();
        list.dispatchEvent(new Event('change', { bubbles: true }));
    };

    if (!isProfile) {
        for (const [label, checked] of [['All', true], ['None', false]]) {
            const btn = el('button', 'link-btn', label);
            btn.type = 'button';
            btn.addEventListener('click', () => setVisible(checked));
            bar.append(btn);
        }
    }
    bar.append(count);

    search.addEventListener('input', () => {
        const q = search.value.trim().toLowerCase();
        rows.forEach(r => { r.hidden = !!q && !r.dataset.name.includes(q); });
    });
    search.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
    list.addEventListener('change', updateCount);
    updateCount();

    root.append(bar, list);
    return root;
}

const actionKind = (action) => (action.targetType === 'profile' ? 'apply' : action.type === 'disable' ? 'disable' : 'enable');

function buildActionCard(action) {
    const card = el('div', 'sub-card action-card');
    card.dataset.kind = actionKind(action);

    const head = el('div', 'sub-head');
    head.append(el('span', 'sub-badge'), iconButton('trash', 'remove', 'Remove action', 'danger'));

    const kindSelect = select('action-kind', Object.fromEntries(
        Object.entries(ACTION_KINDS).map(([k, v]) => [k, v.label])
    ), card.dataset.kind);

    const picker = el('div', 'field');
    const label = el('span', 'label', 'Targets');
    const mount = el('div', 'action-picker');
    mount.append(buildPicker(card.dataset.kind, action.targetIds ?? []));
    picker.append(label, mount);

    kindSelect.addEventListener('change', () => {
        const next = kindSelect.value;
        const sameType = ACTION_KINDS[next].targetType === ACTION_KINDS[card.dataset.kind].targetType;
        const keep = sameType ? readAction(card).targetIds : [];
        card.dataset.kind = next;
        mount.replaceChildren(buildPicker(next, keep));
    });

    card.append(head, labeled('Action', kindSelect), picker);
    return card;
}

function readAction(card) {
    const kind = card.querySelector('.action-kind').value;
    return {
        targetType: ACTION_KINDS[kind].targetType,
        type: kind,
        targetIds: [...card.querySelectorAll('.picker-list input:checked')].map(i => i.value),
    };
}

function renderActions(actions) {
    $('actions').replaceChildren(...actions.map(buildActionCard));
    renumber();
}

function readForm() {
    return {
        id: $('rule-id').value,
        name: $('rule-name').value.trim(),
        enabled: $('rule-enabled').checked,
        conditions: [...document.querySelectorAll('.condition-card')].map(c => readCondition(c)),
        actions: [...document.querySelectorAll('.action-card')].map(readAction),
    };
}

function renderSummary() {
    const draft = readForm();
    const block = (title, nodes, emptyText) => {
        const wrap = el('div', 'summary-block');
        const chips = el('div', 'chips');
        chips.append(...(nodes.length ? nodes : [el('span', 'muted small', emptyText)]));
        wrap.append(el('span', 'rule-label', title), chips);
        return wrap;
    };
    $('summary').replaceChildren(
        block('When', conditionChips(draft.conditions), 'Add a condition'),
        block('Then', actionChips(draft.actions), 'Add an action'),
    );
    $('rule-enabled-label').textContent = draft.enabled ? 'Enabled' : 'Disabled';

    document.querySelectorAll('.condition-card').forEach(card => {
        const hint = card.querySelector('.cond-hint');
        if (!hint) return;
        const { startTime, endTime } = readCondition(card);
        hint.textContent = startTime && endTime && startTime > endTime ? 'Runs overnight and ends the next morning.' : '';
    });
}

function clearErrors() {
    ['rule-name-error', 'conditions-error', 'actions-error'].forEach(id => { $(id).textContent = ''; });
    document.querySelectorAll('.invalid').forEach(n => n.classList.remove('invalid'));
}

function validate(draft) {
    clearErrors();
    const fail = (id, message, field) => {
        $(id).textContent = message;
        field?.classList.add('invalid');
        return false;
    };
    let valid = true;

    if (!draft.name) {
        valid = fail('rule-name-error', 'Rule name is required.', $('rule-name'));
    } else if (state.rules.some(r => r.id !== draft.id && r.name.toLowerCase() === draft.name.toLowerCase())) {
        valid = fail('rule-name-error', 'A rule with this name already exists.', $('rule-name'));
    }

    const conditionError = (() => {
        if (!draft.conditions.length) return 'Add at least one condition.';
        for (const c of draft.conditions) {
            if (c.type === 'time' && !c.time) return 'Choose a time for each specific-time condition.';
            if (c.type === 'time_range' && (!c.startTime || !c.endTime)) return 'Choose start and end times for each time range.';
            if (c.type === 'url' && !c.url) return 'Enter a domain or URL for each URL condition.';
            if (isTimeCondition(c) && !c.days.length) return 'Select at least one day for each time condition.';
        }
        const times = draft.conditions.filter(isTimeCondition);
        if (times.length > 1 && !timeConditionsSatisfiable(times)) {
            return 'These time conditions are never true at the same moment. Check that their times and days overlap.';
        }
        return '';
    })();
    if (conditionError) valid = fail('conditions-error', conditionError);

    if (!draft.actions.length) valid = fail('actions-error', 'Add at least one action.');
    else if (draft.actions.some(a => !a.targetIds.length)) valid = fail('actions-error', 'Each action needs at least one target.');

    return valid;
}

function urlsCouldMatch(a, b) {
    const pa = stripProtocol(a.url).toLowerCase();
    const pb = stripProtocol(b.url).toLowerCase();
    if (!pa || !pb) return false;
    const matches = (value, pattern, type) =>
        type === 'exact' ? value === pattern : type === 'startsWith' ? value.startsWith(pattern) : value.includes(pattern);
    const ta = a.matchType || 'contains';
    const tb = b.matchType || 'contains';
    if (ta === 'exact') return matches(pa, pb, tb);
    if (tb === 'exact') return matches(pb, pa, ta);
    if (ta === 'startsWith' && tb === 'startsWith') return pa.startsWith(pb) || pb.startsWith(pa);
    return true;
}

function triggersOverlap(a, b) {
    const ca = getConditions(a);
    const cb = getConditions(b);
    const timesA = ca.filter(isTimeCondition);
    const timesB = cb.filter(isTimeCondition);
    if (timesA.length && timesB.length && !timeConditionsSatisfiable([...timesA, ...timesB])) return false;
    const urlsA = ca.filter(c => c.type === 'url');
    const urlsB = cb.filter(c => c.type === 'url');
    if (urlsA.length && urlsB.length && !urlsA.some(x => urlsB.some(y => urlsCouldMatch(x, y)))) return false;
    return true;
}

function actionsConflict(a, b) {
    const ids = (x) => x.targetIds ?? [];
    const profileStates = (x) => state.profiles.find(p => p.id === ids(x)[0])?.extensionStates ?? {};
    const opposite = (x, y) => x.type !== y.type && ['enable', 'disable'].includes(x.type) && ['enable', 'disable'].includes(y.type);

    if (a.targetType === b.targetType) {
        return a.targetType === 'extension' && opposite(a, b) && ids(a).some(id => ids(b).includes(id));
    }
    const [profile, ext] = a.targetType === 'profile' ? [a, b] : [b, a];
    const states = profileStates(profile);
    return ids(ext).some(id => id in states && states[id] !== (ext.type === 'enable'));
}

function findConflicts(rule) {
    if (!rule.enabled) return [];
    return state.rules.filter(other =>
        other.enabled && other.id !== rule.id &&
        triggersOverlap(rule.trigger, other.trigger) &&
        rule.actions.some(a => (other.actions ?? []).some(b => actionsConflict(a, b)))
    );
}

async function onSubmit(e) {
    e.preventDefault();
    if (state.saving) return;
    const draft = readForm();
    if (!validate(draft)) {
        Status.error('Please fix the highlighted issues.');
        document.querySelector('#panel-editor .invalid')?.focus();
        return;
    }

    const rule = {
        id: draft.id || `rule_${crypto.randomUUID()}`,
        name: draft.name,
        trigger: { type: 'compound', operator: 'and', conditions: draft.conditions },
        actions: draft.actions,
        enabled: draft.enabled,
    };

    const conflicts = findConflicts(rule);
    if (conflicts.length) {
        const names = conflicts.map(r => `"${r.name}"`).join(', ');
        const proceed = await confirmDialog({
            title: 'Possible conflict',
            message: `This rule can run at the same time as ${names} and undo its changes. Save anyway?`,
            confirmLabel: 'Save anyway',
            danger: false,
        });
        if (!proceed) return;
    }

    state.saving = true;
    $('save-btn').disabled = true;
    await guarded(async () => {
        const exists = state.rules.some(r => r.id === rule.id);
        await saveRules(exists ? state.rules.map(r => (r.id === rule.id ? rule : r)) : [...state.rules, rule]);
        Status.success('Rule saved.');
        state.baseline = '';
        showPanel('rules');
    }, 'Could not save the rule.');
    state.saving = false;
    $('save-btn').disabled = false;
}

function openEditor(rule = null) {
    clearErrors();
    $('editor-heading').textContent = rule ? 'Edit rule' : 'New rule';
    $('rule-id').value = rule?.id ?? '';
    $('rule-name').value = rule?.name ?? '';
    $('rule-enabled').checked = rule ? rule.enabled : true;

    const conditions = rule ? getConditions(rule.trigger) : [];
    renderConditions(structuredClone(conditions.length ? conditions : [{ type: 'time' }]));
    const actions = rule?.actions?.length ? rule.actions : [{ targetType: 'extension', type: 'enable', targetIds: [] }];
    renderActions(structuredClone(actions));

    renderSummary();
    state.baseline = JSON.stringify(readForm());
    showPanel('editor');
    $('rule-name').focus();
}

const isDirty = () => state.panel === 'editor' && state.baseline && JSON.stringify(readForm()) !== state.baseline;

async function leaveEditor() {
    if (isDirty()) {
        const discard = await confirmDialog({
            title: 'Discard changes?',
            message: 'You have unsaved changes to this rule.',
            confirmLabel: 'Discard',
        });
        if (!discard) return false;
    }
    state.baseline = '';
    showPanel('rules');
    return true;
}

async function navigate(name) {
    if (name === state.panel) return;
    if (state.panel === 'editor' && !(await leaveEditor())) return;
    if (name === 'editor') openEditor();
    else showPanel('rules');
}

function isTyping() {
    const node = document.activeElement;
    return !!node && (['INPUT', 'TEXTAREA', 'SELECT'].includes(node.tagName) || node.isContentEditable);
}

function onKeydown(e) {
    const mod = e.ctrlKey || e.metaKey;
    if (e.key === '/' && !mod && !isTyping() && state.panel === 'rules') {
        e.preventDefault();
        $('rule-search').focus();
    } else if (mod && e.key.toLowerCase() === 'n' && !isTyping()) {
        e.preventDefault();
        navigate('editor');
    } else if (mod && e.key.toLowerCase() === 's' && state.panel === 'editor') {
        e.preventDefault();
        $('rule-form').requestSubmit();
    }
}

const DEFAULT_FILTERS = { status: 'all', trigger: 'all', sort: 'default' };

function syncFilterUI() {
    for (const key of Object.keys(DEFAULT_FILTERS)) {
        const input = document.querySelector(`input[name="filter-${key}"][value="${state.filters[key]}"]`);
        if (input) input.checked = true;
    }
    const active = Object.keys(DEFAULT_FILTERS).filter(k => state.filters[k] !== DEFAULT_FILTERS[k]).length;
    $('filter-count').hidden = active === 0;
    $('filter-count').textContent = String(active);
}

function resetFilters() {
    state.filters = { ...state.filters, ...DEFAULT_FILTERS, query: '' };
    $('rule-search').value = '';
    syncFilterUI();
    renderList();
}

function bindEvents() {
    document.querySelectorAll('.nav-item[data-nav]').forEach(btn =>
        btn.addEventListener('click', () => navigate(btn.dataset.nav)));
    $('new-rule-btn').addEventListener('click', () => navigate('editor'));
    $('empty-add-btn').addEventListener('click', () => navigate('editor'));
    $('back-btn').addEventListener('click', leaveEditor);
    $('cancel-btn').addEventListener('click', leaveEditor);

    let searchTimer;
    $('rule-search').addEventListener('input', (e) => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => { state.filters.query = e.target.value.trim(); renderList(); }, 150);
    });
    $('filter-btn').addEventListener('click', () => $('filter-sheet').showModal());
    $('filter-close').addEventListener('click', () => $('filter-sheet').close());
    $('filter-done').addEventListener('click', () => $('filter-sheet').close());
    $('filter-reset').addEventListener('click', () => {
        state.filters = { ...state.filters, ...DEFAULT_FILTERS };
        syncFilterUI();
        renderList();
    });
    $('filter-sheet').addEventListener('change', (e) => {
        const match = /^filter-(\w+)$/.exec(e.target.name ?? '');
        if (!match) return;
        state.filters[match[1]] = e.target.value;
        syncFilterUI();
        renderList();
    });
    $('clear-filters-btn').addEventListener('click', resetFilters);

    $('rules-list').addEventListener('click', onListClick);
    $('rules-list').addEventListener('change', onListChange);
    $('select-all').addEventListener('change', (e) => {
        $('rules-list').querySelectorAll('.rule-card').forEach(card => {
            card.querySelector('.rule-check').checked = e.target.checked;
            setSelected(card.dataset.ruleId, e.target.checked);
        });
    });

    const selectedIds = () => [...state.selected];
    $('bulk-enable').addEventListener('click', () => guarded(() => setRulesEnabled(selectedIds(), true), 'Could not update rules.'));
    $('bulk-disable').addEventListener('click', () => guarded(() => setRulesEnabled(selectedIds(), false), 'Could not update rules.'));
    $('bulk-delete').addEventListener('click', () => deleteRules(selectedIds(), `${state.selected.size} selected rule(s)`));
    $('bulk-clear').addEventListener('click', () => { state.selected.clear(); renderList(); });

    const form = $('rule-form');
    form.addEventListener('submit', onSubmit);
    form.addEventListener('input', renderSummary);
    form.addEventListener('change', renderSummary);
    $('add-condition').addEventListener('click', () => {
        const last = [...document.querySelectorAll('.condition-card')].at(-1);
        $('conditions').append(buildConditionCard({ type: last?.dataset.type ?? 'time' }));
        renumber();
        renderSummary();
    });
    $('add-action').addEventListener('click', () => {
        $('actions').append(buildActionCard({ targetType: 'extension', type: 'enable', targetIds: [] }));
        renumber();
        renderSummary();
    });
    form.addEventListener('click', (e) => {
        const remove = e.target.closest('[data-action="remove"]');
        if (!remove) return;
        const card = remove.closest('.sub-card');
        const group = card.classList.contains('condition-card') ? '.condition-card' : '.action-card';
        if (document.querySelectorAll(group).length <= 1) {
            Status.error(`A rule needs at least one ${group === '.condition-card' ? 'condition' : 'action'}.`);
            return;
        }
        card.remove();
        renumber();
        renderSummary();
    });

    document.addEventListener('keydown', onKeydown);
    window.addEventListener('beforeunload', (e) => { if (isDirty()) e.preventDefault(); });
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !(changes[RULES_STORAGE_KEY] || changes[RULE_STATS_KEY])) return;
        loadData().then(renderList).catch(console.error);
    });
}

async function init() {
    bindEvents();
    try {
        await loadData();
    } catch (err) {
        console.error('Failed to load automations:', err);
        Status.error('Could not load data. Please refresh.');
    }
    renderList();
    showPanel('rules');
}

init();