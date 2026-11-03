/**
 * PWA module — service worker registration, offline badge & install prompt.
 *
 * - Registers ./sw.js (once the page has fully loaded) so every app asset
 *   gets pre-cached and the app keeps working with no network.
 * - Shows/hides the navbar "Offline" badge from navigator online/offline
 *   events (live data already falls back to localStorage caches).
 * - Captures the browser's beforeinstallprompt and surfaces it as the
 *   navbar "Install" button (hidden until the browser offers the prompt).
 */
export const PwaModule = (() => {

    let deferredInstallPrompt = null;

    function init() {
        setupServiceWorker();
        setupOfflineBadge();
        setupInstallButton();
    }

    /* ── Service worker registration ────────────────────────── */
    function setupServiceWorker() {
        if (!('serviceWorker' in navigator)) return;

        // If the page is still loading, wait for "load" so SW registration
        // never competes with the app's own first-load requests.
        const register = () => navigator.serviceWorker
            .register('./sw.js')
            .then((reg) => {
                // A new worker is installing (i.e. we shipped an update) —
                // let it take over, then tell the user a refresh is available.
                reg.addEventListener('updatefound', () => {
                    const w = reg.installing;
                    if (!w) return;
                    w.addEventListener('statechange', () => {
                        if (w.state !== 'installed') return;
                        if (navigator.serviceWorker.controller) {
                            window.showToast?.('FlowDesk updated — reload to apply ✓', 'info');
                        }
                    });
                });
            })
            .catch(() => { /* offline/dev without SW support: app still works */ });

        if (document.readyState === 'complete') register();
        else window.addEventListener('load', register);
    }

    /* ── Offline badge (navbar, beside the live clock) ──────── */
    function setupOfflineBadge() {
        const badge = document.getElementById('netBadge');
        if (!badge) return;

        const sync = () => {
            const offline = !navigator.onLine;
            badge.classList.toggle('show', offline);
            badge.setAttribute('aria-hidden', String(!offline));
        };

        window.addEventListener('online', () => {
            sync();
            // brief "back online" toast on the reconnect itself
            window.showToast?.('Back online ✓', 'success');
        });
        window.addEventListener('offline', sync);
        sync(); // apply the current state on load
    }

    /* ── Install button (navbar) ────────────────────────────── */
    function setupInstallButton() {
        const btn = document.getElementById('installBtn');
        if (!btn) return;

        // The install prompt only fires once per visit, on browsers that
        // support it and have a valid manifest + service worker.
        window.addEventListener('beforeinstallprompt', (e) => {
            e.preventDefault();                    // stop the mini-infobar
            deferredInstallPrompt = e;             // keep it for our own button
            btn.style.display = '';                // reveal the Install button

            if (!localStorage.getItem('flowdesk_install_hint')) {
                window.showToast?.('FlowDesk can be installed — works offline ✓', 'info');
                localStorage.setItem('flowdesk_install_hint', '1');
            }
        });

        btn.addEventListener('click', () => window.installFlowDesk?.());

        // Already installed / prompt resolved — hide the button.
        window.addEventListener('appinstalled', () => {
            deferredInstallPrompt = null;
            btn.style.display = 'none';
            localStorage.removeItem('flowdesk_install_hint');
            window.showToast?.('FlowDesk installed! Find it in your apps.', 'success');
        });

        // If running standalone (already launched from the installed app),
        // there's nothing to install — the button stays hidden anyway since
        // beforeinstallprompt won't fire.
        if (window.matchMedia('(display-mode: standalone)').matches) {
            btn.style.display = 'none';
        }

        // Window bridge (same NO-BREAK strategy as the other modules):
        // the inline onclick in index.html calls this handler.
        window.installFlowDesk = async () => {
            if (!deferredInstallPrompt) return;
            deferredInstallPrompt.prompt();
            const { outcome } = await deferredInstallPrompt.userChoice;
            if (outcome === 'accepted') window.showToast?.('Installing FlowDesk…', 'success');
            deferredInstallPrompt = null;
            btn.style.display = 'none';
        };
    }

    return { init };
})();
