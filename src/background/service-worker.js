import {
    registerActionMenus,
    isActionMenuItem,
    handleActionMenuClick,
    updateActionCrxMenu,
    triggerCRXDownload,
    registerCrxListeners,
    ACTION_MENU_CRX_DOWNLOAD,
    ACTION_MENU_CRX_DOCS,
    CRX_DOCS_URL,
} from './actions-menu.js';
import {
    getUrlRulesCache,
    updateAlarmsAndCache,
    executeRuleAction,
    handleRuleAlarm,
    runRuleNow,
} from './automations-manager.js';
import { RULES_STORAGE_KEY, getUrlCondition, matchUrl } from './automations-manager.js';
import {
    initTimelineManager,
    onTimelineInstalled,
    onTimelineStartup,
} from './timeline-manager.js';

const WEBSTORE_PATTERNS = [
    'https://chrome.google.com/webstore/detail/*',
    'https://chromewebstore.google.com/detail/*',
];
const STATIC_CRX_CONTEXTS = ['page', 'frame', 'link', 'selection'];

const MENU_CRX_FEATURES = 'crxFeatures';
const MENU_CRX_DOWNLOAD = 'crxDownload';
const MENU_CRX_DOCS = 'crxDocs';
const MENU_DONATE = 'donate';

const UNINSTALL_URL = 'https://sites.google.com/view/modcore-apps/modcore-apps/modcore-extension-manager/ui/uninstall';
const DONATE_URL = 'https://www.patreon.com/cw/modcore';

initTimelineManager();
registerCrxListeners();

function registerContextMenus() {
    chrome.contextMenus.removeAll(() => {
        if (chrome.runtime.lastError) {
            console.warn('removeAll menus:', chrome.runtime.lastError.message);
        }

        const crxItem = (id, title, parentId) => chrome.contextMenus.create({
            id,
            title,
            parentId,
            contexts: STATIC_CRX_CONTEXTS,
            documentUrlPatterns: WEBSTORE_PATTERNS,
        });

        crxItem(MENU_CRX_FEATURES, 'CRX Features');
        crxItem(MENU_CRX_DOWNLOAD, 'Get CRX File', MENU_CRX_FEATURES);
        crxItem(MENU_CRX_DOCS, 'modcore Source', MENU_CRX_FEATURES);

        registerActionMenus();

        chrome.contextMenus.create({
            id: MENU_DONATE,
            title: 'Support modcore on Patreon',
            contexts: ['action'],
        });

        updateActionCrxMenu();
    });
}

chrome.runtime.onInstalled.addListener(async (details) => {
    if (details.reason === 'install') {
        await chrome.storage.local.set({ [RULES_STORAGE_KEY]: [] });
    }
    await updateAlarmsAndCache();
    await onTimelineInstalled(details);
    registerContextMenus();
    chrome.runtime.setUninstallURL(UNINSTALL_URL);
});

chrome.runtime.onStartup.addListener(async () => {
    await updateAlarmsAndCache();
    await onTimelineStartup();
    updateActionCrxMenu();
});

const RULE_MESSAGES = {
    SAVE_RULES: async (rules) => {
        if (!Array.isArray(rules)) throw new Error('Invalid rules payload.');
        await chrome.storage.local.set({ [RULES_STORAGE_KEY]: rules });
        await updateAlarmsAndCache();
        return { status: 'success' };
    },
    RUN_RULE: async ({ id } = {}) => ({ status: 'success', ran: await runRuleNow(id) }),
};

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    const handler = sender.id === chrome.runtime.id && RULE_MESSAGES[request?.type];
    if (!handler) return false;
    handler(request.payload).then(
        sendResponse,
        (err) => sendResponse({ status: 'error', message: err?.message || String(err) })
    );
    return true;
});

chrome.alarms.onAlarm.addListener(handleRuleAlarm);

chrome.tabs.onActivated.addListener(updateActionCrxMenu);

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
    if (changeInfo.url) updateActionCrxMenu();
    if (changeInfo.status !== 'complete' || !tab.url) return;

    for (const rule of getUrlRulesCache()) {
        const condition = getUrlCondition(rule);
        if (condition && matchUrl(tab.url, condition.url, condition.matchType)) {
            executeRuleAction(rule, { tabUrl: tab.url });
        }
    }
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
    const id = info.menuItemId;
    if (id === MENU_CRX_DOWNLOAD || id === ACTION_MENU_CRX_DOWNLOAD) {
        triggerCRXDownload(tab);
    } else if (id === MENU_CRX_DOCS || id === ACTION_MENU_CRX_DOCS) {
        chrome.tabs.create({ url: CRX_DOCS_URL });
    } else if (isActionMenuItem(id)) {
        handleActionMenuClick(id);
    } else if (id === MENU_DONATE) {
        chrome.tabs.create({ url: DONATE_URL });
    }
});