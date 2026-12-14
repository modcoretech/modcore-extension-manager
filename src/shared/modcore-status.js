/**
 * modcore-status.js
 *
 * Status.success(msg) / Status.info(msg) / Status.error(msg)   transient toast
 * Status.bar(msg)                                              persistent error banner
 * Status.dismissBar()
 *
 * Needs js/ui.js (DSToast, ModIcon) on the page.
 */
(function (global) {
    'use strict';

    let bar = null;

    function toast(message, variant, duration) {
        return global.DSToast(String(message), { variant, duration });
    }

    function hideBar() {
        bar?.remove();
        bar = null;
    }

    function showBar(message) {
        hideBar();
        bar = document.createElement('div');
        bar.className = 'alert alert-danger status-bar';
        bar.setAttribute('role', 'alert');

        const text = document.createElement('div');
        text.className = 'alert-text status-bar-text';
        text.textContent = String(message);

        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'btn btn-ghost btn-icon btn-sm';
        close.setAttribute('aria-label', 'Dismiss error');
        close.append(global.ModIcon('close', 'sm'));
        close.addEventListener('click', hideBar);

        bar.append(global.ModIcon('error'), text, close);
        document.body.prepend(bar);
    }

    document.addEventListener('keydown', e => { if (e.key === 'Escape' && bar) hideBar(); });

    global.Status = {
        info: (message, duration = 3000) => toast(message, '', duration),
        success: (message, duration = 3000) => toast(message, '', duration),
        error: (message, duration = 5000) => toast(message, 'danger', duration),
        bar: showBar,
        dismissBar: hideBar,
    };
})(window);
