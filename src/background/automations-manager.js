/**
 * @file automations-manager.js
 * modcore Extension Manager - Automation rules background logic.
 */

'use strict';

export const RULES_STORAGE_KEY    = 'rules';
export const PROFILES_STORAGE_KEY = 'em_profiles';

let urlRulesCache = [];

/** Returns cached rules that have a URL condition (used by the tab watcher). */
export function getUrlRulesCache() {
    return urlRulesCache;
}

/** Extracts the URL condition from a rule (simple or compound). */
export function getUrlConditionFromRule(rule) {
    if (!rule?.trigger) return null;
    if (rule.trigger.type === 'url') return rule.trigger;
    if (rule.trigger.type === 'compound') {
        return (rule.trigger.conditions || []).find(c => c?.type === 'url') || null;
    }
    return null;
}

/** Case-insensitive, protocol-agnostic URL matcher. */
export function matchUrl(tabUrl, pattern, matchType = 'contains') {
    if (!tabUrl || !pattern) return false;
    const url = String(tabUrl).toLowerCase().replace(/^https?:\/\//i, '');
    const pat = String(pattern).toLowerCase().replace(/^https?:\/\//i, '');
    if (!pat) return false;

    switch (matchType) {
        case 'exact':      return url === pat;
        case 'startsWith': return url.startsWith(pat);
        case 'contains':
        default:           return url.includes(pat);
    }
}

/* ------------------------------------------------------------------ */
/* Trigger evaluation                                                  */
/* ------------------------------------------------------------------ */

async function evaluateTrigger(trigger, context = {}) {
    if (!trigger) return false;
    if (trigger.type === 'compound') {
        if (!trigger.conditions || trigger.conditions.length === 0) return false;
        const results = await Promise.all(
            trigger.conditions.map(c => evaluateSingleCondition(c, context))
        );
        return trigger.operator === 'and' ? results.every(Boolean) : results.some(Boolean);
    }
    return evaluateSingleCondition(trigger, context);
}

async function evaluateSingleCondition(condition, context = {}) {
    if (!condition) return false;

    switch (condition.type) {
        case 'time': {
            const now = new Date();
            const [h, m] = (condition.time || '00:00').split(':').map(Number);
            const days = condition.days || [];
            return days.includes(now.getDay()) &&
                   now.getHours() === h &&
                   now.getMinutes() === m;
        }
        case 'time_range': {
            const now = new Date();
            const [sh, sm] = (condition.startTime || '00:00').split(':').map(Number);
            const [eh, em] = (condition.endTime || '23:59').split(':').map(Number);
            const days = condition.days || [];
            const nowMin   = now.getHours() * 60 + now.getMinutes();
            const startMin = sh * 60 + sm;
            const endMin   = eh * 60 + em;

            if (startMin <= endMin) {
                return days.includes(now.getDay()) && nowMin >= startMin && nowMin <= endMin;
            }
            // Overnight range (e.g. 22:00 → 02:00):
            //  • evening part (> startMin) → today must be selected
            //  • morning part (< endMin)   → yesterday must be selected
            const todayOk     = days.includes(now.getDay());
            const yesterdayOk = days.includes((now.getDay() + 6) % 7);
            return (nowMin >= startMin && todayOk) || (nowMin <= endMin && yesterdayOk);
        }
        case 'url': {
            // Tab watcher supplies tabUrl so we don't rely on the focused tab.
            if (context.tabUrl) {
                return matchUrl(context.tabUrl, condition.url, condition.matchType);
            }
            try {
                const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
                const activeTab = tabs[0];
                if (!activeTab?.url) return false;
                return matchUrl(activeTab.url, condition.url, condition.matchType);
            } catch {
                return false;
            }
        }
        default:
            return false;
    }
}

/* ------------------------------------------------------------------ */
/* Time scheduling                                                     */
/* ------------------------------------------------------------------ */

const MINUTES_PER_DAY = 24 * 60;

function conditionIsTrueAt(condition, day, minute) {
    if (condition.type === 'time') {
        if (!condition.days?.includes(day)) return false;
        const [h, m] = (condition.time || '00:00').split(':').map(Number);
        return minute === h * 60 + m;
    }
    if (condition.type === 'time_range') {
        const [sh, sm] = (condition.startTime || '00:00').split(':').map(Number);
        const [eh, em] = (condition.endTime || '23:59').split(':').map(Number);
        const startMin = sh * 60 + sm;
        const endMin   = eh * 60 + em;

        if (startMin <= endMin) {
            return condition.days?.includes(day) && minute >= startMin && minute <= endMin;
        }
        const prevDay = (day + 6) % 7;
        if (minute >= startMin) return !!condition.days?.includes(day);
        if (minute <= endMin)   return !!condition.days?.includes(prevDay);
        return false;
    }
    return false;
}

function isTriggerTrueAt(timeConditions, day, minute) {
    return timeConditions.every(c => conditionIsTrueAt(c, day, minute));
}

function getFeasibleIntervalsForDay(condition, day) {
    if (condition.type === 'time') {
        if (!condition.days?.includes(day)) return [];
        const [h, m] = (condition.time || '00:00').split(':').map(Number);
        return [[h * 60 + m, h * 60 + m]];
    }
    if (condition.type === 'time_range') {
        const [sh, sm] = (condition.startTime || '00:00').split(':').map(Number);
        const [eh, em] = (condition.endTime || '23:59').split(':').map(Number);
        const startMin = sh * 60 + sm;
        const endMin   = eh * 60 + em;

        if (startMin <= endMin) {
            return condition.days?.includes(day) ? [[startMin, endMin]] : [];
        }
        const prevDay = (day + 6) % 7;
        const out = [];
        if (condition.days?.includes(day))     out.push([startMin, MINUTES_PER_DAY - 1]);
        if (condition.days?.includes(prevDay)) out.push([0, endMin]);
        return out;
    }
    return [];
}

function intersectIntervalLists(lists) {
    if (lists.length === 0) return [];
    let result = lists[0];
    for (let i = 1; i < lists.length; i++) {
        const next = [];
        for (const [s1, e1] of result) {
            for (const [s2, e2] of lists[i]) {
                const s = Math.max(s1, s2);
                const e = Math.min(e1, e2);
                if (s <= e) next.push([s, e]);
            }
        }
        result = next;
        if (result.length === 0) return [];
    }
    return result;
}

/** Next minute where the compound time trigger switches false → true. */
function findNextTransition(timeConditions, now) {
    const startDay = now.getDay();
    const startMin = now.getHours() * 60 + now.getMinutes();

    let day      = startDay;
    let minute   = startMin;
    let offset   = 0;
    let prevState = isTriggerTrueAt(timeConditions, day, minute);

    for (let i = 0; i < 8 * MINUTES_PER_DAY; i++) {
        minute++;
        if (minute >= MINUTES_PER_DAY) {
            minute = 0;
            day = (day + 1) % 7;
            offset++;
        }
        const state = isTriggerTrueAt(timeConditions, day, minute);
        if (!prevState && state) {
            const fireDate = new Date(now);
            fireDate.setDate(fireDate.getDate() + offset);
            fireDate.setHours(Math.floor(minute / 60), minute % 60, 0, 0);
            return fireDate;
        }
        prevState = state;
    }
    return null;
}

/** Fallback for 24/7-style rules where no false → true transition exists. */
function findNextIntervalStart(timeConditions, now) {
    const startDay = now.getDay();
    const startMin = now.getHours() * 60 + now.getMinutes();

    for (let offset = 0; offset < 8; offset++) {
        const day = (startDay + offset) % 7;
        const lists = timeConditions.map(c => getFeasibleIntervalsForDay(c, day));
        if (lists.some(l => l.length === 0)) continue;

        const intersected = intersectIntervalLists(lists);
        for (const [start] of intersected) {
            if (offset === 0 && start <= startMin) continue;
            const fireDate = new Date(now);
            fireDate.setDate(fireDate.getDate() + offset);
            fireDate.setHours(Math.floor(start / 60), start % 60, 0, 0);
            return fireDate;
        }
    }
    return null;
}

function computeNextFireTime(timeConditions, now) {
    return findNextTransition(timeConditions, now)
        || findNextIntervalStart(timeConditions, now);
}

function getTimeConditions(rule) {
    const trigger = rule?.trigger;
    if (!trigger) return [];
    if (trigger.type === 'compound') {
        return (trigger.conditions || []).filter(
            c => c?.type === 'time' || c?.type === 'time_range'
        );
    }
    if (trigger.type === 'time' || trigger.type === 'time_range') return [trigger];
    return [];
}

function scheduleNextTimeRule(rule) {
    if (!rule?.enabled) return;
    const timeConditions = getTimeConditions(rule);
    if (timeConditions.length === 0) return;

    const nextFire = computeNextFireTime(timeConditions, new Date());
    if (nextFire) {
        chrome.alarms.create(`rule_${rule.id}`, { when: nextFire.getTime() });
    }
}

/* ------------------------------------------------------------------ */
/* Cache + alarm orchestration                                         */
/* ------------------------------------------------------------------ */

export async function updateAlarmsAndCache() {
    try {
        const stored = await chrome.storage.local.get(RULES_STORAGE_KEY);
        const rawRules = Array.isArray(stored[RULES_STORAGE_KEY])
            ? stored[RULES_STORAGE_KEY]
            : [];

        // Migrate legacy rules that lack a boolean `enabled` field.
        let needsMigration = false;
        const rules = rawRules
            .filter(r => r && typeof r === 'object')
            .map(r => {
                if (typeof r.enabled !== 'boolean') {
                    needsMigration = true;
                    return { ...r, enabled: true };
                }
                return r;
            });
        if (needsMigration) {
            await chrome.storage.local.set({ [RULES_STORAGE_KEY]: rules });
        }

        urlRulesCache = rules.filter(r =>
            r?.enabled && !!getUrlConditionFromRule(r)
        );

        const allAlarms = await chrome.alarms.getAll();
        await Promise.all(
            allAlarms
                .filter(a => a.name.startsWith('rule_'))
                .map(a => chrome.alarms.clear(a.name))
        );

        const timeRules = rules.filter(r => r?.enabled && getTimeConditions(r).length > 0);
        for (const rule of timeRules) scheduleNextTimeRule(rule);

        console.log(
            `[modcore Automations] Alarms updated. ${urlRulesCache.length} URL rule(s), ` +
            `${timeRules.length} time rule(s).`
        );
    } catch (err) {
        console.error('[modcore Automations] Error in updateAlarmsAndCache:', err);
    }
}

/* ------------------------------------------------------------------ */
/* Action execution                                                    */
/* ------------------------------------------------------------------ */

async function executeSingleAction(action, selfId) {
    if (!action?.targetIds?.length) return;
    try {
        if (action.targetType === 'extension') {
            const enable = action.type === 'enable';
            const targets = enable
                ? action.targetIds
                : action.targetIds.filter(id => id !== selfId);
            if (targets.length > 0) {
                await Promise.allSettled(
                    targets.map(id => chrome.management.setEnabled(id, enable))
                );
            }
        } else if (action.targetType === 'profile') {
            const profileId = action.targetIds?.[0];
            if (!profileId) return;
            const stored = await chrome.storage.local.get(PROFILES_STORAGE_KEY);
            const raw = stored[PROFILES_STORAGE_KEY];
            let profile = null;
            if (raw) {
                if (raw.profiles && typeof raw.profiles === 'object') {
                    profile = raw.profiles[profileId];
                }
                if (!profile) profile = raw[profileId];
            }
            if (profile?.extensionStates && typeof profile.extensionStates === 'object') {
                await Promise.allSettled(
                    Object.entries(profile.extensionStates).map(([id, state]) => {
                        if (!state && id === selfId) return Promise.resolve();
                        return chrome.management.setEnabled(id, !!state);
                    })
                );
            }
        }
    } catch (err) {
        console.error('[modcore Automations] Action execution error:', err);
    }
}

export async function executeRuleAction(rule, context = {}) {
    if (!rule) return;

    const needsRecheck = rule.trigger?.type === 'compound' || rule.trigger?.conditions;
    if (needsRecheck) {
        const shouldRun = await evaluateTrigger(rule.trigger, context);
        if (!shouldRun) {
            console.log(`[modcore Automations] Rule "${rule.name}" skipped: compound conditions not met.`);
            return;
        }
    }

    console.log(`[modcore Automations] Executing rule: "${rule.name}"`);
    const selfId = chrome.runtime.id;
    const actions = Array.isArray(rule.actions) ? rule.actions : [];
    for (const action of actions) {
        if (!action) continue;
        await executeSingleAction(action, selfId);
    }
}

export async function handleRuleAlarm(alarmName) {
    if (!alarmName?.startsWith('rule_')) return;
    try {
        const stored = await chrome.storage.local.get(RULES_STORAGE_KEY);
        const rules = stored[RULES_STORAGE_KEY] ?? [];
        const rule = rules.find(r => r && `rule_${r.id}` === alarmName);

        if (rule?.enabled) {
            await executeRuleAction(rule);
            scheduleNextTimeRule(rule);
        }
    } catch (err) {
        console.error('[modcore Automations] Error in handleRuleAlarm:', err);
    }
}