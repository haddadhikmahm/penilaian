(function () {
    'use strict';

    let authBootstrapped = false;
    const POST_LOGIN_PATH_KEY = 'evalrank_post_login_path';
    const AUTH_MSG_KEY = 'evalrank_auth_msg';

    function setBootState(mode, errorMessage = '', configMessage = '') {
        const loader = document.getElementById('authBootLoader');
        const loginView = document.getElementById('authLoginView');
        const appRoot = document.getElementById('appProtectedRoot');
        const errorBox = document.getElementById('authErrorAlert');
        const configBox = document.getElementById('authConfigNotice');

        if (loader) loader.classList.toggle('hidden', mode !== 'loading');
        if (loginView) loginView.classList.toggle('hidden', mode !== 'login');
        if (appRoot) appRoot.classList.toggle('hidden', mode !== 'app');
        if (mode === 'login') {
            document.title = 'Admin Login — Preliminary Assessment';
        }

        if (errorBox) {
            errorBox.textContent = errorMessage;
            errorBox.classList.toggle('hidden', !errorMessage);
        }
        if (configBox) {
            configBox.textContent = configMessage;
            configBox.classList.toggle('hidden', !configMessage);
        }
        if (window.lucide) lucide.createIcons();
    }

    function normalizeLoginRootUrl() {
        const currentPath = (location.pathname || '/').replace(/\/+$/, '') || '/';
        if (currentPath !== '/' && currentPath !== '/score' && currentPath !== '/score.html') {
            sessionStorage.setItem(POST_LOGIN_PATH_KEY, currentPath);
        }
        if (location.pathname !== '/' || location.search) {
            history.replaceState(null, '', '/');
        }
    }

    async function mountAuthenticatedWorkspace(username, sessionInfo = null) {
        if (authBootstrapped) return;
        const appRoot = document.getElementById('appProtectedRoot');
        if (!appRoot) return;
        window.__EVALRANK_SESSION_INFO__ = sessionInfo || null;

        const shellRes = await fetch('/api/protected?resource=shell', {
            credentials: 'same-origin',
            cache: 'no-store'
        });
        if (shellRes.status === 401) {
            normalizeLoginRootUrl();
            setBootState('login', 'Session expired. Please sign in again.');
            return;
        }
        if (!shellRes.ok) {
            throw new Error('Failed to load protected workspace.');
        }

        const shellHtml = await shellRes.text();
        appRoot.innerHTML = shellHtml;
        const adminNameEl = document.getElementById('sidebarAdminName');
        if (adminNameEl && username) {
            adminNameEl.textContent = username;
        }

        await new Promise((resolve, reject) => {
            const oldScript = document.getElementById('evalrank-protected-app');
            if (oldScript) oldScript.remove();

            const script = document.createElement('script');
            script.id = 'evalrank-protected-app';
            script.src = `/api/protected?resource=app.js&v=${Date.now()}`;
            script.onload = resolve;
            script.onerror = () => reject(new Error('Failed to load protected application script.'));
            document.body.appendChild(script);
        });

        authBootstrapped = true;
        setBootState('app');

        const intendedPath = sessionStorage.getItem(POST_LOGIN_PATH_KEY);
        sessionStorage.removeItem(POST_LOGIN_PATH_KEY);
        if (intendedPath && intendedPath !== '/') {
            history.replaceState(null, '', intendedPath);
        }

        if (typeof window.initApp === 'function') {
            window.initApp(window.__EVALRANK_SESSION_INFO__);
        }
    }

    async function verifySessionAndBoot() {
        setBootState('loading');
        try {
            const res = await fetch('/api/session', {
                credentials: 'same-origin',
                cache: 'no-store'
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.authenticated) {
                await mountAuthenticatedWorkspace(data.user?.username || 'Admin', data);
                return;
            }
            const configNotice = data.configured === false
                ? 'Server authentication is not configured yet. Set ADMIN_USERNAME, ADMIN_PASSWORD_HASH (or ADMIN_PASSWORD), and SESSION_SECRET.'
                : '';
            const storedMsg = sessionStorage.getItem(AUTH_MSG_KEY) || '';
            sessionStorage.removeItem(AUTH_MSG_KEY);
            normalizeLoginRootUrl();
            setBootState('login', storedMsg, configNotice);
        } catch (error) {
            normalizeLoginRootUrl();
            setBootState('login', error.message || 'Unable to verify authentication session.');
        }
    }

    async function handleLoginSubmit(event) {
        event.preventDefault();
        const usernameInput = document.getElementById('loginUsername');
        const passwordInput = document.getElementById('loginPassword');
        const submitBtn = document.getElementById('loginSubmitBtn');

        const username = (usernameInput?.value || '').trim();
        const password = passwordInput?.value || '';
        if (!username || !password) return;

        if (submitBtn) submitBtn.disabled = true;
        setBootState('login', '');

        try {
            const res = await fetch('/api/login', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, password })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                if (passwordInput) passwordInput.value = '';
                const msg = data.error || 'Authentication failed.';
                setBootState('login', msg);
                return;
            }
            if (passwordInput) passwordInput.value = '';
            sessionStorage.removeItem(AUTH_MSG_KEY);
            setBootState('loading');
            await mountAuthenticatedWorkspace(data.user?.username || username, data);
        } catch (error) {
            setBootState('login', error.message || 'Login request failed.');
        } finally {
            if (submitBtn) submitBtn.disabled = false;
        }
    }

    window.logoutAdmin = async function () {
        try {
            await fetch('/api/logout', {
                method: 'POST',
                credentials: 'same-origin'
            });
        } catch (e) {
            // Ignore network errors on logout and clear UI unconditionally
        }
        sessionStorage.removeItem(POST_LOGIN_PATH_KEY);
        sessionStorage.removeItem(AUTH_MSG_KEY);
        authBootstrapped = false;
        const appRoot = document.getElementById('appProtectedRoot');
        if (appRoot) appRoot.innerHTML = '';
        window.location.replace('/');
    };

    window.handleUnauthorized = function (message) {
        authBootstrapped = false;
        const appRoot = document.getElementById('appProtectedRoot');
        if (appRoot) appRoot.innerHTML = '';
        if (message) sessionStorage.setItem(AUTH_MSG_KEY, message);
        if (location.pathname === '/' && !location.search) {
            setBootState('login', message || 'Session expired. Please sign in again.');
        } else {
            window.location.replace('/');
        }
    };

    window.togglePasswordVisibility = function () {
        const input = document.getElementById('loginPassword');
        const btn = document.getElementById('togglePasswordBtn');
        if (!input || !btn) return;
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        btn.innerHTML = show
            ? '<i data-lucide="eye-off" class="w-4 h-4"></i>'
            : '<i data-lucide="eye" class="w-4 h-4"></i>';
        if (window.lucide) lucide.createIcons();
    };

    window.addEventListener('DOMContentLoaded', () => {
        const form = document.getElementById('adminLoginForm');
        if (form) form.addEventListener('submit', handleLoginSubmit);
        if (window.lucide) lucide.createIcons();
        verifySessionAndBoot();
    });
})();
