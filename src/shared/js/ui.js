/* modUI behavior: icon helpers, dialogs, tabs, toasts. Icons are the SVG files in assets/icons/svg, styled in css/modui.css. */
/** Element factory: ModEl('div', 'class names', 'text'). */
window.ModEl = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
};

window.ModIcon = (name, size) => {
    const span = document.createElement('span');
    span.className = size ? `icon icon-${size} i-${name}` : `icon i-${name}`;
    span.setAttribute('aria-hidden', 'true');
    return span;
};

/* Fills a box with an extension's icon, or the default icon when it has none. */
window.ModExtIcon = (box, icons) => {
    box.classList.add('ext-icon');
    const fallback = () => box.replaceChildren(window.ModIcon('updatelogo', 'sm'));

    if (!icons?.length) return fallback();
    const best = icons.reduce((a, b) => (b.size > a.size ? b : a));

    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.src = best.url;
    img.addEventListener('error', fallback, { once: true });
    box.replaceChildren(img);
};

/* modUI behavior: dialogs, tabs, toasts. Everything is delegated, so it also works on markup added later. */
(() => {
    /* Dialogs: focus the dialog itself so no button shows a focus ring on open. */
    const showModal = HTMLDialogElement.prototype.showModal;
    HTMLDialogElement.prototype.showModal = function () {
        showModal.call(this);
        this.tabIndex = -1;
        this.focus();
    };

    document.addEventListener('click', event => {
        const opener = event.target.closest('[data-modal-open]');
        if (opener) {
            document.getElementById(opener.dataset.modalOpen)?.showModal();
            return;
        }
        if (event.target.closest('[data-modal-close]')) {
            event.target.closest('dialog')?.close();
            return;
        }
        // A click on the backdrop lands on the dialog element itself.
        const dialog = event.target;
        if (dialog instanceof HTMLDialogElement && dialog.classList.contains('modal')) {
            const r = dialog.getBoundingClientRect();
            const inside = event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom;
            if (!inside) dialog.close();
        }
    });

    /* Tabs */
    const selectTab = (tab, focus) => {
        const root = tab.closest('[data-tabs]');
        for (const t of root.querySelectorAll('[role="tab"]')) {
            const on = t === tab;
            t.setAttribute('aria-selected', String(on));
            t.tabIndex = on ? 0 : -1;
            const panel = document.getElementById(t.getAttribute('aria-controls'));
            if (panel) panel.hidden = !on;
        }
        if (focus) tab.focus();
    };

    document.addEventListener('click', event => {
        const tab = event.target.closest('[data-tabs] [role="tab"]');
        if (tab) selectTab(tab, false);
    });

    document.addEventListener('keydown', event => {
        const tab = event.target.closest?.('[data-tabs] [role="tab"]');
        if (!tab) return;
        const tabs = [...tab.closest('[role="tablist"]').querySelectorAll('[role="tab"]')];
        const i = tabs.indexOf(tab);
        const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        selectTab(tabs[(next + tabs.length) % tabs.length], true);
    });

    /* Toasts */
    const MAX_TOASTS = 3;
    let region = null;

    window.DSToast = (message, { variant = '', duration = 3000 } = {}) => {
        if (!region) {
            region = document.createElement('div');
            region.className = 'toast-region';
            document.body.append(region);
        }
        // Repeating message: refresh the existing toast instead of stacking.
        for (const old of region.children) {
            if (old.dataset.message === message && old.dataset.variant === variant) {
                clearTimeout(old._timer);
                old._timer = setTimeout(() => old.remove(), duration);
                return old;
            }
        }
        while (region.children.length >= MAX_TOASTS) region.firstChild.remove();

        const toast = document.createElement('div');
        toast.className = variant ? `toast toast-${variant}` : 'toast';
        toast.setAttribute('role', variant === 'danger' ? 'alert' : 'status');
        toast.dataset.message = message;
        toast.dataset.variant = variant;

        const text = document.createElement('span');
        text.textContent = message;

        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'toast-close';
        close.setAttribute('aria-label', 'Dismiss');
        close.append(window.ModIcon('close', 'sm'));
        close.addEventListener('click', () => toast.remove());

        toast.append(text, close);
        region.append(toast);
        if (duration > 0) toast._timer = setTimeout(() => toast.remove(), duration);
        return toast;
    };


    /* Confirm dialog: resolves true when the person confirms. */
    window.ModConfirm = (message, { title = 'Please confirm', ok = 'Confirm' } = {}) => new Promise(resolve => {
        const el = window.ModEl;
        const dialog = el('dialog', 'modal');
        dialog.setAttribute('aria-label', title);

        const cancel = el('button', 'btn btn-secondary', 'Cancel');
        const confirm = el('button', 'btn btn-primary', ok);
        cancel.type = confirm.type = 'button';
        cancel.addEventListener('click', () => dialog.close());
        confirm.addEventListener('click', () => dialog.close('ok'));

        const actions = el('div', 'modal-actions');
        actions.append(cancel, confirm);
        const text = el('p', 'card-text', message);
        text.style.whiteSpace = 'pre-line';
        dialog.append(el('h3', 'card-title', title), text, actions);

        dialog.addEventListener('close', () => { resolve(dialog.returnValue === 'ok'); dialog.remove(); });
        document.body.append(dialog);
        dialog.showModal();
    });
})();
