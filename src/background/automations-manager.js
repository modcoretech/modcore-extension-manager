import { setEnabledWithCause, newSessionId } from './timeline-manager.js';
import { getProfileById } from '../shared/profiles.js';

export const RULES_STORAGE_KEY = 'rules';
export const RULE_STATS_KEY = 'rule_stats';
export const URL_PROTOCOL = 'https://';
export const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export const stripProtocol = (url) => String(url ?? '').replace(/^https?:\/\//i, '');

export const isTimeCondition = (c) => c?.type === 'time' || c?.type === 'time_range';

export function getConditions(trigger) {
    if (!trigger) return [];
    const list = trigger.type === 'compound' ? trigger.conditions : [trigger];
    return Array.isArray(list) ? list.filter(Boolean) : [];
}

export const getTimeConditions = (rule) => getConditions(rule?.trigger).filter(isTimeCondition);

export const getUrlCondition = (rule) =>
    getConditions(rule?.trigger).find(c => c.type === 'url') ?? null;

/** Case-insensitive, protocol-agnostic URL matcher. */
export function matchUrl(tabUrl, pattern, matchType = 'contains') {
    const url = stripProtocol(tabUrl).toLowerCase();
    const pat = stripProtocol(pattern).toLowerCase();
    if (!url || !pat) return false;
    if (matchType === 'exact') return url === pat;
    if (matchType === 'startsWith') return url.startsWith(pat);
    return url.includes(pat);
}

const toMinutes = (value, fallback) => {
    const [h, m] = (value || fallback).split(':').map(Number);
    return h * 60 + m;
};

/** Whether a time condition is true at `minute` (0-1439) of weekday `day` (0 = Sunday). Handles overnight ranges. */
export function conditionActiveAt(condition, day, minute) {
    const days = condition.days || [];
    if (condition.type === 'time') {
        return days.includes(day) && minute === toMinutes(condition.time, '00:00');
    }
    if (condition.type === 'time_range') {
        const start = toMinutes(condition.startTime, '00:00');
        const end = toMinutes(condition.endTime, '23:59');
        if (start <= end) return days.includes(day) && minute >= start && minute <= end;
        if (minute >= start) return days.includes(day);
        if (minute <= end) return days.includes((day + 6) % 7);
    }
    return false;
}

export function timeConditionsSatisfiable(conditions) {
    if (!conditions.length) return true;
    for (let day = 0; day < 7; day++) {
        for (let minute = 0; minute < 1440; minute++) {
            if (conditions.every(c => conditionActiveAt(c, day, minute))) return true;
        }
    }
    return false;
}

export function summarizeDays(days) {
    const sorted = [...new Set(Array.isArray(days) ? days : [])].sort((a, b) => a - b);
    if (!sorted.length) return 'no days';
    if (sorted.length === 7) return 'every day';
    if (sorted.length === 5 && sorted.every(d => d >= 1 && d <= 5)) return 'weekdays';
    if (sorted.length === 2 && sorted[0] === 0 && sorted[1] === 6) return 'weekends';
    return sorted.map(d => DAY_LABELS[d] ?? '?').join(', ');
}

export function describeCondition(condition) {
    switch (condition?.type) {
        case 'time':
            return `Time (${condition.time || '--:--'}, ${summarizeDays(condition.days)})`;
        case 'time_range':
            return `Time range (${condition.startTime || '--:--'}–${condition.endTime || '--:--'}, ${summarizeDays(condition.days)})`;
        case 'url': {
            const pattern = stripProtocol(condition.url) || '…';
            if (condition.matchType === 'exact') return `URL match (exactly ${pattern})`;
            if (condition.matchType === 'startsWith') return `URL match (starts with ${pattern})`;
            return `URL match (${pattern})`;
        }
        default:
            return 'Unknown condition';
    }
}

export const describeTrigger = (trigger) =>
    getConditions(trigger).map(describeCondition).join(' AND ');

const ALARM_PREFIX = 'rule_';
const MINUTES_PER_DAY = 1440;
const SEARCH_WINDOW_MINUTES = 8 * MINUTES_PER_DAY;
const LOG = '[modcore Automations]';

let urlRulesCache = [];
let statsQueue = Promise.resolve();

export const getUrlRulesCache = () => urlRulesCache;

const minuteOf = (date) => date.getHours() * 60 + date.getMinutes();

async function readRules() {
    const stored = (await chrome.storage.local.get(RULES_STORAGE_KEY))[RULES_STORAGE_KEY];
    return Array.isArray(stored) ? stored.filter(r => r && typeof r === 'object') : [];
}

async function conditionHolds(condition, context) {
    if (condition.type === 'url') {
        let url = context.tabUrl;
        if (!url) {
            try {
                const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
                url = tab?.url;
            } catch {
                return false;
            }
        }
        return matchUrl(url, condition.url, condition.matchType);
    }
    const at = context.at ?? new Date();
    return conditionActiveAt(condition, at.getDay(), minuteOf(at));
}

async function triggerHolds(rule, context) {
    const conditions = getConditions(rule.trigger);
    if (!conditions.length) return false;
    const results = await Promise.all(conditions.map(c => conditionHolds(c, context)));
    return rule.trigger.operator === 'or' ? results.some(Boolean) : results.every(Boolean);
}

function nextFireTime(conditions, now) {
    const activeAt = (day, minute) => conditions.every(c => conditionActiveAt(c, day, minute));
    let day = now.getDay();
    let minute = minuteOf(now);
    let dayOffset = 0;
    let previous = activeAt(day, minute);

    for (let i = 0; i < SEARCH_WINDOW_MINUTES; i++) {
        if (++minute >= MINUTES_PER_DAY) {
            minute = 0;
            day = (day + 1) % 7;
            dayOffset++;
        }
        const current = activeAt(day, minute);
        if (!previous && current) {
            const fire = new Date(now);
            fire.setDate(fire.getDate() + dayOffset);
            fire.setHours(Math.floor(minute / 60), minute % 60, 0, 0);
            return fire;
        }
        previous = current;
    }
    return null;
}

function scheduleNextTimeRule(rule) {
    if (!rule?.enabled) return;
    const conditions = getTimeConditions(rule);
    if (!conditions.length) return;
    const fire = nextFireTime(conditions, new Date());
    if (fire) chrome.alarms.create(ALARM_PREFIX + rule.id, { when: fire.getTime() });
}

export async function updateAlarmsAndCache() {
    try {
        const stored = await readRules();
        const rules = stored.map(r => (typeof r.enabled === 'boolean' ? r : { ...r, enabled: true }));
        if (rules.some((r, i) => r !== stored[i])) {
            await chrome.storage.local.set({ [RULES_STORAGE_KEY]: rules });
        }

        urlRulesCache = rules.filter(r => r.enabled && getUrlCondition(r));

        const alarms = await chrome.alarms.getAll();
        await Promise.all(
            alarms.filter(a => a.name.startsWith(ALARM_PREFIX)).map(a => chrome.alarms.clear(a.name))
        );

        const timeRules = rules.filter(r => r.enabled && getTimeConditions(r).length);
        timeRules.forEach(scheduleNextTimeRule);

        await pruneStats(new Set(rules.map(r => r.id)));
        console.log(`${LOG} ${urlRulesCache.length} URL rule(s), ${timeRules.length} time rule(s).`);
    } catch (err) {
        console.error(`${LOG} updateAlarmsAndCache failed:`, err);
    }
}

function updateStats(mutate) {
    statsQueue = statsQueue.then(async () => {
        const stats = (await chrome.storage.local.get(RULE_STATS_KEY))[RULE_STATS_KEY] ?? {};
        mutate(stats);
        await chrome.storage.local.set({ [RULE_STATS_KEY]: stats });
    }).catch(err => console.warn(`${LOG} stats update failed:`, err));
    return statsQueue;
}

const pruneStats = (validIds) => updateStats(stats => {
    for (const id of Object.keys(stats)) if (!validIds.has(id)) delete stats[id];
});

const recordRun = (ruleId) => updateStats(stats => {
    stats[ruleId] = { runs: (stats[ruleId]?.runs ?? 0) + 1, lastRun: Date.now() };
});

async function executeAction(action, baseCause) {
    if (!action?.targetIds?.length) return;
    const selfId = chrome.runtime.id;
    try {
        if (action.targetType === 'extension') {
            const enable = action.type === 'enable';
            await Promise.allSettled(
                action.targetIds
                    .filter(id => id !== selfId)
                    .map(id => setEnabledWithCause(id, enable, baseCause))
            );
        } else if (action.targetType === 'profile') {
            const profile = await getProfileById(action.targetIds[0]);
            if (!profile) return;
            const cause = { ...baseCause, detail: `Applied profile "${profile.name}"` };
            await Promise.allSettled(
                Object.entries(profile.extensionStates)
                    .filter(([id]) => id !== selfId)
                    .map(([id, state]) => setEnabledWithCause(id, Boolean(state), cause))
            );
        }
    } catch (err) {
        console.error(`${LOG} Action failed:`, err);
    }
}

/** Runs a rule's actions if its trigger holds (or unconditionally with `context.force`). */
export async function executeRuleAction(rule, context = {}) {
    if (!rule) return false;
    if (!context.force && !(await triggerHolds(rule, context))) return false;

    console.log(`${LOG} Executing rule: "${rule.name}"`);
    const cause = {
        source: 'automation',
        name: rule.name,
        trigger: context.force ? 'Run manually' : describeTrigger(rule.trigger),
        sessionId: newSessionId(),
    };
    for (const action of Array.isArray(rule.actions) ? rule.actions : []) {
        await executeAction(action, cause);
    }
    await recordRun(rule.id);
    return true;
}

export async function runRuleNow(ruleId) {
    const rule = (await readRules()).find(r => r.id === ruleId);
    if (!rule) throw new Error('Rule not found.');
    return executeRuleAction(rule, { force: true });
}

export async function handleRuleAlarm(alarm) {
    if (!alarm?.name?.startsWith(ALARM_PREFIX)) return;
    try {
        const rule = (await readRules()).find(r => ALARM_PREFIX + r.id === alarm.name);
        if (!rule?.enabled) return;
        await executeRuleAction(rule, { at: new Date(alarm.scheduledTime) });
        scheduleNextTimeRule(rule);
    } catch (err) {
        console.error(`${LOG} handleRuleAlarm failed:`, err);
    }
}