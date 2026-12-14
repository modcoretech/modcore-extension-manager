// report.js – modcore Extension Manager: feedback dialog (Alt + Shift + E)
// Needs css/modui.css and js/ui.js on the page.

'use strict';

(function () {
  let dialog = null;
  const _consoleLogs = [];
  let _consoleCaptureInstalled = false;

  const MAX_LOGS = 50;
  const MAX_LOG_ENTRY_LENGTH = 500;

  const REPO_OWNER = 'modcoretech';
  const REPO_NAME = 'modcore-extension-manager';
  const ISSUE_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}/issues/new`;
  const DISCUSS_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}/discussions/new`;

  const CATEGORIES = {
    BUG: {
      name: 'Bug Report',
      prefix: '[BUG]',
      label: 'bug',
      instructions: 'Select optional attachments below to include context before creating your bug report on GitHub.'
    },
    FEATURE: {
      name: 'Feature Suggestion',
      prefix: '[FEATURE]',
      label: 'enhancement',
      instructions: 'Select optional attachments below to include context before suggesting your feature on GitHub.'
    },
    GENERAL: {
      name: 'General Feedback',
      prefix: '[FEEDBACK]',
      label: 'feedback',
      instructions: 'Select optional attachments below to include context before starting a discussion on GitHub.',
      discuss: true
    }
  };

  // --- Stringification & Console Capture ---

  function safeStringify(arg) {
    if (arg === null) return 'null';
    if (arg === undefined) return 'undefined';
    if (typeof arg === 'string') return arg.slice(0, MAX_LOG_ENTRY_LENGTH);
    if (typeof arg === 'number' || typeof arg === 'boolean' || typeof arg === 'bigint') return String(arg);
    if (typeof arg === 'function') return '[Function]';
    if (arg instanceof Error) return (arg.stack || arg.message || String(arg)).slice(0, MAX_LOG_ENTRY_LENGTH);
    if (arg instanceof Date) return arg.toISOString();
    if (typeof arg === 'object') {
      try {
        const seen = new WeakSet();
        const str = JSON.stringify(arg, (k, v) => {
          if (typeof v === 'object' && v !== null) {
            if (seen.has(v)) return '[Circular]';
            seen.add(v);
          }
          if (typeof v === 'string' && v.length > 150) return `${v.slice(0, 150)}...`;
          return v;
        });
        return str.slice(0, MAX_LOG_ENTRY_LENGTH);
      } catch {
        return '[Object]';
      }
    }
    return String(arg);
  }

  function captureEntry(type, args, meta = {}) {
    if (_consoleLogs.length >= MAX_LOGS) _consoleLogs.shift();
    
    // Fast shallow snapshot to avoid mutation issues before reporting
    const snapshots = Array.from(args).map(arg => {
      if (arg === null || arg === undefined || typeof arg !== 'object') return arg;
      if (arg instanceof Error) return { name: arg.name, message: arg.message, stack: arg.stack };
      try {
        return Array.isArray(arg) ? arg.slice(0, 10) : { ...arg };
      } catch {
        return String(arg);
      }
    });

    _consoleLogs.push({
      type,
      args: snapshots,
      ts: new Date().toISOString().slice(11, 23),
      ...meta
    });
  }

  function ensureConsoleCapture() {
    if (_consoleCaptureInstalled) return;
    _consoleCaptureInstalled = true;

    const methods = ['log', 'info', 'debug', 'warn', 'error', 'trace'];
    methods.forEach(method => {
      if (typeof console[method] !== 'function') return;
      const original = console[method].bind(console);
      console[method] = (...args) => {
        captureEntry(method, args);
        original(...args);
      };
    });

    window.addEventListener('error', e => {
      const msg = e.error instanceof Error ? (e.error.stack || e.error.message) : e.message;
      captureEntry('error', [msg], { source: e.filename, line: e.lineno, col: e.colno });
    });

    window.addEventListener('unhandledrejection', e => {
      const msg = e.reason instanceof Error ? (e.reason.stack || e.reason.message) : e.reason;
      captureEntry('unhandledrejection', [msg]);
    });
  }

  function escMD(str) {
    return String(str)
      .replace(/\\/g, '\\\\')
      .replace(/\|/g, '\\|')
      .replace(/[\n\r]+/g, ' ')
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
      .trim();
  }

  // --- Data Gathering Helpers ---

  function getVersion() {
    try {
      return (typeof chrome !== 'undefined' && chrome.runtime?.getManifest?.()?.version) || 'N/A';
    } catch {
      return 'N/A';
    }
  }

  function getTechInfo() {
    const ua = navigator.userAgent;
    let browserName = 'Unknown', browserVer = 'N/A', engine = 'Unknown';
    let os = 'Unknown';

    const m = ua.match(/Edg\/([\d.]+)/) ||
              ua.match(/(?:Chrome|CriOS)\/([\d.]+)/) ||
              ua.match(/Firefox\/([\d.]+)/) ||
              ua.match(/Version\/([\d.]+).*Safari/);
    if (m) {
      if (ua.includes('Edg')) browserName = 'Edge';
      else if (ua.includes('Chrome') || ua.includes('CriOS')) browserName = 'Chrome';
      else if (ua.includes('Firefox')) browserName = 'Firefox';
      else if (ua.includes('Safari')) browserName = 'Safari';
      browserVer = m[1];
    }

    if (ua.includes('Firefox')) engine = 'Gecko';
    else if (ua.includes('Safari') && !ua.includes('Chrome')) engine = 'WebKit';
    else if (ua.includes('Chrome') || ua.includes('CriOS') || ua.includes('Edg')) engine = 'Blink';

    if (ua.includes('Windows')) os = 'Windows';
    else if (ua.includes('Mac')) os = 'macOS';
    else if (ua.includes('Linux')) os = 'Linux';
    else if (ua.includes('Android')) os = 'Android';
    else if (ua.includes('iPhone') || ua.includes('iPad')) os = 'iOS';

    return [
      '### Technical Environment',
      '| Detail | Value |',
      '| :--- | :--- |',
      `| **Extension Version** | \`${getVersion()}\` |`,
      `| **Browser** | \`${browserName} ${browserVer} (${engine})\` |`,
      `| **Operating System** | \`${os}\` |`,
      `| **Screen Resolution** | \`${screen.width}x${screen.height}\` |`
    ].join('\n');
  }

  async function getExtensions() {
    if (typeof chrome === 'undefined' || !chrome.management?.getAll) {
      return '_chrome.management API unavailable in current script context._';
    }
    try {
      const exts = await chrome.management.getAll();
      const selfId = chrome.runtime?.id;
      const list = exts.filter(e => e.id !== selfId).sort((a, b) => a.name.localeCompare(b.name));
      
      if (!list.length) return '_No other extensions installed._';

      const MAX = 30;
      const rows = list.slice(0, MAX).map(e => {
        const name = escMD(e.name.slice(0, 40));
        const ver = escMD((e.version ?? 'N/A').slice(0, 10));
        const state = e.enabled ? 'Enabled' : 'Disabled';
        const type = e.type ?? 'extension';
        return `| ${name} | ${ver} | ${state} | ${type} |`;
      });

      const note = list.length > MAX ? `\n_...and ${list.length - MAX} more (truncated)._` : '';
      return [
        `### Installed Extensions (${Math.min(list.length, MAX)} shown)`,
        '| Name | Version | State | Type |',
        '| :--- | :--- | :--- | :--- |',
        ...rows,
        note
      ].join('\n');
    } catch (err) {
      return `_Could not retrieve extensions list: ${String(err).slice(0, 100)}_`;
    }
  }

  function getConsoleLogs(max = MAX_LOGS) {
    if (!_consoleLogs.length) return '_No console activity captured._';
    const entries = _consoleLogs.slice(-max);
    const lines = entries.map(e => {
      const formattedMsg = e.args.map(safeStringify).join(' ');
      let line = `[${e.ts}] [${e.type.toUpperCase()}] ${formattedMsg}`;
      if (e.source) {
        line += ` (at ${e.source}:${e.line ?? '?'}:${e.col ?? '?'})`;
      }
      return line;
    });

    return [
      `### Console Logs (last ${entries.length} entries)`,
      '```',
      ...lines,
      '```'
    ].join('\n');
  }

  // --- UI ---

  const h = ModEl;

  function option(type, name, value, label, hint, checked) {
    const wrap = h('div', 'field');
    const choice = h('label', 'choice');
    const input = h('input');
    input.type = type;
    input.name = name;
    input.value = value;
    input.checked = checked;
    choice.append(input, h('span', null, label));
    wrap.append(choice);
    if (hint) wrap.append(h('span', 'hint report-hint', hint));
    return { wrap, input };
  }

  function buildDialog() {
    const dlg = h('dialog', 'modal report-modal');
    dlg.setAttribute('aria-labelledby', 'report-title');

    const title = h('h3', 'card-title', 'Send feedback');
    title.id = 'report-title';
    const close = h('button', 'btn btn-ghost btn-icon btn-sm');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close');
    close.append(window.ModIcon('close'));
    close.addEventListener('click', () => dlg.close());
    const head = h('div', 'modal-head');
    head.append(title, close);

    const note = h('p', 'card-text');
    const categories = h('fieldset', 'report-group');
    categories.append(h('legend', 'label', 'Category'));
    let category = 'BUG';
    const showNote = () => { note.textContent = CATEGORIES[category].instructions; };
    for (const [key, cat] of Object.entries(CATEGORIES)) {
      const { wrap, input } = option('radio', 'report-category', key, cat.name, '', key === category);
      input.addEventListener('change', () => { category = key; showNote(); });
      categories.append(wrap);
    }
    showNote();

    const attachments = h('fieldset', 'report-group');
    attachments.append(h('legend', 'label', 'Attachments'));
    const tech = option('checkbox', 'tech', 'tech', 'Technical details', 'Browser, operating system and screen size.', true);
    const exts = option('checkbox', 'exts', 'exts', 'Installed extensions', 'Helps find conflicts with other extensions.', false);
    const logs = option('checkbox', 'logs', 'logs', 'Recent console logs',
      `Up to ${MAX_LOGS} captured logs and errors (${_consoleLogs.length} so far).`, false);
    attachments.append(tech.wrap, exts.wrap, logs.wrap);

    const privacy = h('div', 'alert');
    const privacyText = h('div', 'alert-text', 'Continuing opens GitHub with your selected details filled in. You can review everything before you submit.');
    privacy.append(window.ModIcon('info'), privacyText);

    const cancel = h('button', 'btn btn-secondary', 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', () => dlg.close());
    const submit = h('button', 'btn btn-primary', 'Continue on GitHub');
    submit.type = 'button';
    const actions = h('div', 'modal-actions');
    actions.append(cancel, submit);

    const body = h('div', 'report-body');
    body.append(note, categories, attachments, privacy);
    dlg.append(head, body, actions);

    submit.addEventListener('click', async () => {
      submit.disabled = true;
      submit.dataset.loading = 'true';

      const cat = CATEGORIES[category];
      const target = cat.discuss ? DISCUSS_URL : ISSUE_URL;

      const sections = [];
      if (tech.input.checked) sections.push(getTechInfo());
      if (exts.input.checked) sections.push(await getExtensions());
      if (logs.input.checked) sections.push(getConsoleLogs());

      let text = '<!-- Please describe your issue or feedback above -->\n\n';
      if (sections.length) {
        text += `\n<details><summary><strong>Attached Diagnostic Data</strong></summary>\n\n${sections.join('\n\n---\n\n')}\n\n*Technical details voluntarily attached by user.*</details>`;
      }

      const params = new URLSearchParams({ title: `${cat.prefix} `, body: text });
      if (cat.discuss) params.set('category', 'general');
      else params.set('labels', cat.label);

      try { await chrome.tabs.create({ url: `${target}?${params}` }); }
      catch { window.open(`${target}?${params}`, '_blank', 'noopener,noreferrer'); }
      dlg.close();
    });

    dlg.addEventListener('close', () => { dlg.remove(); if (dialog === dlg) dialog = null; });
    return dlg;
  }

  function open() {
    if (dialog) return;
    dialog = buildDialog();
    document.body.append(dialog);
    dialog.showModal();
  }

  // Alt + Shift + E (Option + Shift + E)
  document.addEventListener('keydown', e => {
    if (e.defaultPrevented || !e.altKey || !e.shiftKey || e.code !== 'KeyE') return;
    const a = document.activeElement;
    const typing = a && (a.isContentEditable || ['TEXTAREA', 'SELECT'].includes(a.tagName) ||
      (a.tagName === 'INPUT' && !['checkbox', 'radio'].includes(a.type)));
    if (typing) return;
    e.preventDefault();
    open();
  });

  ensureConsoleCapture();
  window.ModcoreReport = { open };
})();
