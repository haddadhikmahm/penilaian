'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { createHandler, setSecurityHeaders } = require('./api/router');
const localDiskStore = require('./lib/local-disk-store');

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const ENV_LOCAL_PATH = path.join(ROOT_DIR, '.env.local');
const SERVER_PORT = parseInt(process.env.EVALRANK_PORT || '8765', 10) || 8765;
const SERVER_VERSION = 8;

const SPA_ROUTES = new Set([
    '/',
    '/index.html',
    '/score',
    '/analisis',
    '/data_peserta',
    '/peserta',
    '/score.html',
    '/analisis.html',
    '/data_peserta.html',
    '/data%20perseta.html',
    '/data perseta.html'
]);

function loadDotEnvLocal(envPath = ENV_LOCAL_PATH) {
    if (!fs.existsSync(envPath)) return;
    const raw = fs.readFileSync(envPath, 'utf8');
    raw.split(/\r?\n/).forEach(line => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) return;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx <= 0) return;
        const key = trimmed.slice(0, eqIdx).trim();
        let val = trimmed.slice(eqIdx + 1).trim();
        if (
            (val.startsWith('"') && val.endsWith('"')) ||
            (val.startsWith("'") && val.endsWith("'"))
        ) {
            if (val.length >= 2) val = val.slice(1, -1);
        }
        if (key && !process.env[key]) {
            process.env[key] = val;
        }
    });
}

function getLanUrls(port = SERVER_PORT) {
    const urls = [];
    const ifaces = os.networkInterfaces();
    for (const ifaceList of Object.values(ifaces)) {
        if (!Array.isArray(ifaceList)) continue;
        for (const info of ifaceList) {
            if (
                info &&
                info.family === 'IPv4' &&
                !info.internal &&
                info.address &&
                !info.address.startsWith('169.254.')
            ) {
                urls.push(`http://${info.address}:${port}`);
            }
        }
    }
    return Array.from(new Set(urls));
}

function createLocalServer(options = {}) {
    const port = options.port || SERVER_PORT;
    const store = options.store || localDiskStore;
    const apiHandler = createHandler(store, {
        getLanUrls: () => getLanUrls(port)
    });

    return http.createServer(async (req, res) => {
        try {
            const urlObj = new URL(req.url, 'http://localhost');
            let pathname = urlObj.pathname;
            try {
                pathname = decodeURIComponent(pathname);
            } catch {
                // Keep raw pathname if percent-encoding is malformed
            }
            const method = String(req.method || 'GET').toUpperCase();

            if (method === 'GET' && pathname === '/api/health') {
                setSecurityHeaders(res);
                res.statusCode = 200;
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.end(JSON.stringify({
                    ok: true,
                    version: SERVER_VERSION,
                    storageMode: 'local',
                    lanUrls: getLanUrls(port)
                }));
                return;
            }

            if (pathname.startsWith('/api/')) {
                await apiHandler(req, res);
                return;
            }

            if (method === 'GET' && pathname === '/auth-client.js') {
                const jsPath = path.join(PUBLIC_DIR, 'auth-client.js');
                setSecurityHeaders(res);
                res.statusCode = 200;
                res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
                res.end(fs.readFileSync(jsPath));
                return;
            }

            if (method === 'GET' && pathname === '/leaderboard.js') {
                const jsPath = path.join(PUBLIC_DIR, 'leaderboard.js');
                setSecurityHeaders(res);
                res.statusCode = 200;
                res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
                res.end(fs.readFileSync(jsPath));
                return;
            }

            if (method === 'GET' && pathname === '/logo.png') {
                const pngPath = path.join(PUBLIC_DIR, 'logo.png');
                setSecurityHeaders(res);
                res.statusCode = 200;
                res.setHeader('Content-Type', 'image/png');
                res.end(fs.readFileSync(pngPath));
                return;
            }

            if (method === 'GET' && (pathname === '/leaderboard' || pathname === '/leaderboard.html' || pathname === '/ranking')) {
                const htmlPath = path.join(PUBLIC_DIR, 'leaderboard.html');
                setSecurityHeaders(res);
                res.statusCode = 200;
                res.setHeader('Content-Type', 'text/html; charset=utf-8');
                res.end(fs.readFileSync(htmlPath));
                return;
            }

            if (method === 'GET' && (SPA_ROUTES.has(pathname) || SPA_ROUTES.has(urlObj.pathname))) {
                const htmlPath = path.join(PUBLIC_DIR, 'index.html');
                setSecurityHeaders(res);
                res.statusCode = 200;
                res.setHeader('Content-Type', 'text/html; charset=utf-8');
                res.end(fs.readFileSync(htmlPath));
                return;
            }

            setSecurityHeaders(res);
            res.statusCode = 404;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.end(JSON.stringify({ error: 'Not found.' }));
        } catch (err) {
            console.error('Local server request error:', err);
            if (!res.headersSent) {
                setSecurityHeaders(res);
                res.statusCode = 500;
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
            }
            res.end(JSON.stringify({ error: err.message || 'Internal server error.' }));
        }
    });
}

if (require.main === module) {
    loadDotEnvLocal();
    const server = createLocalServer({ port: SERVER_PORT });
    server.listen(SERVER_PORT, '0.0.0.0', () => {
        const lanUrls = getLanUrls(SERVER_PORT);
        console.log('==========================================================');
        console.log(`EvalRank LAN Server (v${SERVER_VERSION}) is running!`);
        console.log(`  - PC ini       : http://127.0.0.1:${SERVER_PORT}/`);
        if (lanUrls.length > 0) {
            lanUrls.forEach(u => {
                console.log(`  - Device lain  : ${u}/`);
            });
        } else {
            console.log('  - Device lain  : (Tidak terdeteksi IP LAN aktif)');
        }
        console.log(`  - Excel Roster : ${path.join(ROOT_DIR, 'private', 'data_peserta.xlsx')}`);
        console.log(`  - Folder Ujian : ${path.join(ROOT_DIR, 'ujian')}`);
        console.log('==========================================================');
    });
}

module.exports = {
    loadDotEnvLocal,
    getLanUrls,
    createLocalServer,
    SERVER_VERSION
};
