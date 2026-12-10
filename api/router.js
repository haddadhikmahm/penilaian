'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const blobStore = require('../lib/blob-store');

const SESSION_COOKIE_NAME = 'evalrank_session';
const RATE_COOKIE_NAME = 'evalrank_rl';
const SESSION_TTL_SEC = 8 * 60 * 60; // 8 hours
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_LOGIN_BODY_BYTES = 8192;
const MAX_DATA_BODY_BYTES = 4 * 1024 * 1024; // 4 MB
const MAX_BINARY_BODY_BYTES = 10 * 1024 * 1024; // 10 MB

const PRIVATE_DIR = path.resolve(__dirname, '..', 'private');
const PARTICIPANTS_SEED_PATH = path.resolve(PRIVATE_DIR, 'data_peserta.xlsx');
const ALLOWED_RESOURCES = Object.freeze({
    'shell': { file: 'workspace.html', type: 'text/html; charset=utf-8' },
    'score.html': { file: 'score.html', type: 'text/html; charset=utf-8' },
    'analisis.html': { file: 'analisis.html', type: 'text/html; charset=utf-8' },
    'data_peserta.html': { file: 'data_peserta.html', type: 'text/html; charset=utf-8' },
    'app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' },
    'data_peserta.xlsx': { file: 'data_peserta.xlsx', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }
});

// Server-only PBKDF2-SHA256 credential defaults (never sent to browser; override via Env Vars)
const DEFAULT_ADMIN_USERNAME = 'admin';
const DEFAULT_ADMIN_PASSWORD_HASH = 'pbkdf2_sha256$100000$RMGYT5te7+ayEb9xmOLCgQ==$E0cPMtQtypJyE5gxMhlJXye6G1U8mrkHJD9eoz94fPo=';
const DEFAULT_SESSION_SECRET = '929e6001b8507717a2573423b77228ee1a60c34e7d929d06415baa3043175d72';

// Warm-instance per-IP brute-force tracker (paired with HMAC-signed rate cookie)
const failedLoginStore = new Map();

function getAuthConfig() {
    const username = String(process.env.ADMIN_USERNAME || DEFAULT_ADMIN_USERNAME).trim();
    const envHash = String(process.env.ADMIN_PASSWORD_HASH || '').trim();
    const envPlain = String(process.env.ADMIN_PASSWORD || '');
    const passwordHash = envHash || (envPlain ? '' : DEFAULT_ADMIN_PASSWORD_HASH);
    const plainPassword = envPlain;
    const sessionSecret = String(process.env.SESSION_SECRET || DEFAULT_SESSION_SECRET).trim();
    const configured = Boolean(
        username &&
        sessionSecret.length >= 16 &&
        (passwordHash || plainPassword)
    );
    return { username, passwordHash, plainPassword, sessionSecret, configured };
}

function sha256Buffer(value) {
    return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest();
}

function constantTimeStringEqual(a, b) {
    return crypto.timingSafeEqual(sha256Buffer(a), sha256Buffer(b));
}

function verifyPassword(inputPassword, config) {
    if (typeof inputPassword !== 'string' || inputPassword.length === 0 || inputPassword.length > 256) {
        return false;
    }
    if (config.passwordHash) {
        const parts = config.passwordHash.split('$');
        if (parts[0] === 'pbkdf2_sha256' && parts.length === 4) {
            const iterations = parseInt(parts[1], 10);
            if (!Number.isFinite(iterations) || iterations < 10000 || iterations > 1000000) {
                return false;
            }
            const salt = Buffer.from(parts[2], 'base64');
            const expected = Buffer.from(parts[3], 'base64');
            if (salt.length < 8 || expected.length < 16) return false;
            const derived = crypto.pbkdf2Sync(inputPassword, salt, iterations, expected.length, 'sha256');
            return crypto.timingSafeEqual(derived, expected);
        }
        return false;
    }
    if (config.plainPassword) {
        return constantTimeStringEqual(inputPassword, config.plainPassword);
    }
    return false;
}

function signToken(payloadObj, secret) {
    const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
    return `${payloadB64}.${sig}`;
}

function verifySignedToken(token, secret) {
    if (!token || typeof token !== 'string' || !secret) return null;
    const dotIdx = token.indexOf('.');
    if (dotIdx <= 0 || dotIdx !== token.lastIndexOf('.')) return null;

    const payloadB64 = token.slice(0, dotIdx);
    const sigB64 = token.slice(dotIdx + 1);
    if (!payloadB64 || !sigB64) return null;

    const expectedSig = crypto.createHmac('sha256', secret).update(payloadB64).digest();
    let actualSig;
    try {
        actualSig = Buffer.from(sigB64, 'base64url');
    } catch {
        return null;
    }
    if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
        return null;
    }

    try {
        const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
        const nowSec = Math.floor(Date.now() / 1000);
        if (!payload || typeof payload.exp !== 'number' || nowSec >= payload.exp) {
            return null;
        }
        return payload;
    } catch {
        return null;
    }
}

function parseCookies(req) {
    const header = req.headers.cookie || '';
    const cookies = Object.create(null);
    header.split(';').forEach(pair => {
        const idx = pair.indexOf('=');
        if (idx <= 0) return;
        const name = pair.slice(0, idx).trim();
        const val = pair.slice(idx + 1).trim();
        if (name) {
            try {
                cookies[name] = decodeURIComponent(val);
            } catch {
                cookies[name] = val;
            }
        }
    });
    return cookies;
}

function isSecureRequest(req) {
    const xfProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
    return xfProto.includes('https') || Boolean(process.env.VERCEL);
}

function formatCookie(name, value, maxAgeSec, secure) {
    const parts = [
        `${name}=${encodeURIComponent(value)}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Strict',
        `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`
    ];
    if (secure) parts.push('Secure');
    return parts.join('; ');
}

function getClientIp(req) {
    const xff = String(req.headers['x-forwarded-for'] || '');
    if (xff) {
        const first = xff.split(',')[0].trim();
        if (first) return first;
    }
    return req.socket?.remoteAddress || 'unknown';
}

function checkOriginMatchesHost(req) {
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
    if (!host) return false;
    const origin = req.headers.origin;
    if (origin) {
        try {
            return new URL(origin).host.toLowerCase() === host;
        } catch {
            return false;
        }
    }
    const referer = req.headers.referer;
    if (referer) {
        try {
            return new URL(referer).host.toLowerCase() === host;
        } catch {
            return false;
        }
    }
    return true;
}

function setSecurityHeaders(res) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
}

function sendJson(res, statusCode, payload, cookies = []) {
    setSecurityHeaders(res);
    if (cookies.length > 0) {
        res.setHeader('Set-Cookie', cookies);
    }
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(payload));
}

function readRawBody(req, maxBytes) {
    if (Buffer.isBuffer(req.body)) {
        if (req.body.length > maxBytes) {
            return Promise.reject(Object.assign(new Error('Request payload too large.'), { statusCode: 413 }));
        }
        return Promise.resolve(req.body);
    }
    if (typeof req.body === 'string') {
        const buf = Buffer.from(req.body, 'utf8');
        if (buf.length > maxBytes) {
            return Promise.reject(Object.assign(new Error('Request payload too large.'), { statusCode: 413 }));
        }
        return Promise.resolve(buf);
    }
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', chunk => {
            size += chunk.length;
            if (size > maxBytes) {
                reject(Object.assign(new Error('Request payload too large.'), { statusCode: 413 }));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', err => reject(err));
    });
}

async function readJsonBody(req, maxBytes = MAX_LOGIN_BODY_BYTES) {
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
        const serializedBytes = Buffer.byteLength(JSON.stringify(req.body), 'utf8');
        if (serializedBytes > maxBytes) {
            throw Object.assign(new Error('Request payload too large.'), { statusCode: 413 });
        }
        return req.body;
    }
    const rawBuf = await readRawBody(req, maxBytes);
    try {
        const raw = rawBuf.toString('utf8');
        return raw ? JSON.parse(raw) : {};
    } catch {
        throw Object.assign(new Error('Invalid JSON payload.'), { statusCode: 400 });
    }
}

function getRateLimitState(req, cookies, secret) {
    const ip = getClientIp(req);
    const now = Date.now();
    let mem = failedLoginStore.get(ip);
    if (mem && now - mem.firstFailAt > LOCK_WINDOW_MS) {
        failedLoginStore.delete(ip);
        mem = null;
    }

    let cookieData = null;
    if (cookies[RATE_COOKIE_NAME]) {
        const parsed = verifySignedToken(cookies[RATE_COOKIE_NAME], secret);
        if (parsed && parsed.ip === ip && typeof parsed.fails === 'number') {
            cookieData = parsed;
        }
    }

    const fails = Math.max(mem ? mem.fails : 0, cookieData ? cookieData.fails : 0);
    const lockUntil = Math.max(mem ? mem.lockUntil : 0, cookieData ? (cookieData.lockUntil || 0) : 0);
    return { ip, fails, lockUntil, firstFailAt: mem ? mem.firstFailAt : now };
}

function authenticateSession(req, config) {
    if (!config.configured) return null;
    const cookies = parseCookies(req);
    const payload = verifySignedToken(cookies[SESSION_COOKIE_NAME], config.sessionSecret);
    if (!payload || payload.r !== 'admin') return null;
    if (!constantTimeStringEqual(payload.u, config.username)) return null;
    return { username: config.username, role: 'admin' };
}

function createHandler(store = blobStore, routerOptions = {}) {
    return async function handler(req, res) {
        const urlObj = new URL(req.url, 'http://localhost');
        const routeParam = urlObj.searchParams.get('route');
        const rawPathname = routeParam
            ? `/api/${String(routeParam).replace(/^\/+/, '')}`
            : urlObj.pathname;
        const pathname = rawPathname.length > 1 ? rawPathname.replace(/\/+$/, '') : rawPathname;
        const method = String(req.method || 'GET').toUpperCase();
        const config = getAuthConfig();
        const secure = isSecureRequest(req);
        const storeConfigured = typeof store.isConfigured === 'function' ? store.isConfigured() : true;
        const storageMode = storeConfigured ? (store.storageMode || 'blob') : 'none';
        const realtimeSync = storeConfigured ? Boolean(store.realtimeSync) : false;
        const getLanUrls = () => (typeof routerOptions.getLanUrls === 'function' ? routerOptions.getLanUrls() : []);

        if (pathname === '/api/session' && method === 'GET') {
            const user = authenticateSession(req, config);
            return sendJson(res, 200, {
                authenticated: Boolean(user),
                configured: config.configured,
                storageMode,
                storageConfigured: storeConfigured,
                realtimeSync,
                ...(user && storageMode === 'local' ? { lanUrls: getLanUrls() } : {}),
                user
            });
        }

        if (pathname === '/api/public-leaderboard' && method === 'GET') {
            if (!storeConfigured) {
                return sendJson(res, 503, {
                    error: 'Storage is not configured.',
                    code: 'BLOB_NOT_CONFIGURED'
                });
            }
            try {
                const clientEtag = String(urlObj.searchParams.get('etag') || '').trim();
                const clientPRev = String(urlObj.searchParams.get('pRev') || '').trim();
                const [examsResult, participantsData] = await Promise.all([
                    store.readExamsState({}),
                    store.readParticipantsData(PARTICIPANTS_SEED_PATH)
                ]);
                const publicExamsEtag = `public-v2:${examsResult.etag}`;
                const pRevStr = String(examsResult.state.participantsRevision ?? participantsData.participantsRevision ?? '');
                if (clientEtag === publicExamsEtag && (!clientPRev || clientPRev === pRevStr)) {
                    return sendJson(res, 200, {
                        changed: false,
                        examsEtag: publicExamsEtag,
                        participantsRevision: examsResult.state.participantsRevision
                    });
                }
                const publicExams = (examsResult.state.exams || [])
                    .filter(exam => exam.scoringMode !== 'entryTest' &&
                        !(['category', 'finalTest'].includes(exam.scoringMode) && exam.requireAllCategoriesPass))
                    .map(({ folderName, reportFileName, ...exam }) => exam);
                const allGrades = examsResult.state.grades || {};
                const publicGrades = Object.fromEntries(publicExams.map(exam => [exam.id, allGrades[exam.id] || {}]));
                const publicParticipants = (participantsData.participants || []).map(p => ({
                    id: p.id,
                    nrp: p.nrp,
                    rank: p.rank,
                    name: p.name,
                    batch: p.batch || '',
                    unit: p.unit || '',
                    originalOrder: p.originalOrder
                }));
                return sendJson(res, 200, {
                    changed: true,
                    batches: examsResult.state.batches || [],
                    exams: publicExams,
                    grades: publicGrades,
                    participants: publicParticipants,
                    examsEtag: publicExamsEtag,
                    participantsRevision: examsResult.state.participantsRevision
                });
            } catch (err) {
                console.error('Public leaderboard request error:', err);
                return sendJson(res, err.statusCode || 500, { error: err.message || 'Failed to load public leaderboard.' });
            }
        }

        if (pathname === '/api/login' && method === 'POST') {
            if (!config.configured) {
                return sendJson(res, 503, {
                    error: 'Server authentication is not configured. Set ADMIN_USERNAME, ADMIN_PASSWORD_HASH (or ADMIN_PASSWORD), and SESSION_SECRET.'
                });
            }
            if (!checkOriginMatchesHost(req)) {
                return sendJson(res, 403, { error: 'Forbidden cross-origin request.' });
            }

            const cookies = parseCookies(req);
            const rate = getRateLimitState(req, cookies, config.sessionSecret);
            const now = Date.now();
            if (rate.lockUntil > now) {
                const retrySec = Math.max(1, Math.ceil((rate.lockUntil - now) / 1000));
                res.setHeader('Retry-After', String(retrySec));
                return sendJson(res, 429, {
                    error: `Too many failed login attempts. Try again in ${Math.ceil(retrySec / 60)} minute(s).`
                });
            }

            let body;
            try {
                body = await readJsonBody(req, MAX_LOGIN_BODY_BYTES);
            } catch (err) {
                return sendJson(res, err.statusCode || 400, { error: err.message });
            }

            const inputUser = String(body.username || '').trim();
            const inputPass = typeof body.password === 'string' ? body.password : '';
            const validUser = constantTimeStringEqual(inputUser, config.username);
            const validPass = verifyPassword(inputPass, config);

            if (!validUser || !validPass) {
                const nextFails = rate.fails + 1;
                const nextLockUntil = nextFails >= MAX_FAILED_ATTEMPTS ? now + LOCK_WINDOW_MS : 0;
                failedLoginStore.set(rate.ip, {
                    fails: nextFails,
                    firstFailAt: rate.firstFailAt,
                    lockUntil: nextLockUntil
                });
                const rlToken = signToken({
                    ip: rate.ip,
                    fails: nextFails,
                    lockUntil: nextLockUntil,
                    exp: Math.floor((now + LOCK_WINDOW_MS) / 1000)
                }, config.sessionSecret);
                const rlCookie = formatCookie(RATE_COOKIE_NAME, rlToken, LOCK_WINDOW_MS / 1000, secure);

                await new Promise(resolve => setTimeout(resolve, 300));
                const remaining = Math.max(0, MAX_FAILED_ATTEMPTS - nextFails);
                const message = nextLockUntil
                    ? 'Too many failed attempts. Login temporarily locked for 15 minutes.'
                    : `Invalid username or password.${remaining > 0 ? ` (${remaining} attempt(s) left)` : ''}`;
                return sendJson(res, nextLockUntil ? 429 : 401, { error: message }, [rlCookie]);
            }

            failedLoginStore.delete(rate.ip);
            const nowSec = Math.floor(now / 1000);
            const sessionToken = signToken({
                u: config.username,
                r: 'admin',
                iat: nowSec,
                exp: nowSec + SESSION_TTL_SEC,
                jti: crypto.randomBytes(16).toString('hex')
            }, config.sessionSecret);

            return sendJson(res, 200, {
                authenticated: true,
                storageMode,
                storageConfigured: storeConfigured,
                realtimeSync,
                ...(storageMode === 'local' ? { lanUrls: getLanUrls() } : {}),
                user: { username: config.username, role: 'admin' }
            }, [
                formatCookie(SESSION_COOKIE_NAME, sessionToken, SESSION_TTL_SEC, secure),
                formatCookie(RATE_COOKIE_NAME, '', 0, secure)
            ]);
        }

        if (pathname === '/api/logout' && method === 'POST') {
            if (!checkOriginMatchesHost(req)) {
                return sendJson(res, 403, { error: 'Forbidden cross-origin request.' });
            }
            return sendJson(res, 200, { ok: true }, [
                formatCookie(SESSION_COOKIE_NAME, '', 0, secure)
            ]);
        }

        if (pathname === '/api/protected' && method === 'GET') {
            const user = authenticateSession(req, config);
            if (!user) {
                return sendJson(res, 401, { error: 'Authentication required.' });
            }
            const resourceKey = String(urlObj.searchParams.get('resource') || '');
            const entry = Object.prototype.hasOwnProperty.call(ALLOWED_RESOURCES, resourceKey)
                ? ALLOWED_RESOURCES[resourceKey]
                : null;
            if (!entry) {
                return sendJson(res, 404, { error: 'Resource not found.' });
            }

            const filePath = path.resolve(PRIVATE_DIR, entry.file);
            if (!filePath.startsWith(PRIVATE_DIR + path.sep) || !fs.existsSync(filePath)) {
                return sendJson(res, 404, { error: 'Resource missing.' });
            }

            if (resourceKey === 'data_peserta.xlsx' && storeConfigured) {
                try {
                    const liveWorkbook = await store.readParticipantsWorkbookBuffer(filePath);
                    setSecurityHeaders(res);
                    res.statusCode = 200;
                    res.setHeader('Content-Type', entry.type);
                    res.setHeader('Content-Disposition', 'attachment; filename="data_peserta.xlsx"');
                    res.end(liveWorkbook.buffer);
                    return;
                } catch (err) {
                    console.error('Failed to serve live workbook:', err);
                    return sendJson(res, err.statusCode || 500, { error: err.message || 'Failed to read Excel workbook.' });
                }
            }

            setSecurityHeaders(res);
            res.statusCode = 200;
            res.setHeader('Content-Type', entry.type);
            res.end(fs.readFileSync(filePath));
            return;
        }

        const user = authenticateSession(req, config);
        if (!user) {
            return sendJson(res, 401, { error: 'Authentication required.' });
        }

        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && !checkOriginMatchesHost(req)) {
            return sendJson(res, 403, { error: 'Forbidden cross-origin request.' });
        }

        if (!storeConfigured) {
            return sendJson(res, 503, {
                error: 'Cloud Excel storage is not configured. Create a Vercel Blob Store and set BLOB_READ_WRITE_TOKEN.',
                code: 'BLOB_NOT_CONFIGURED'
            });
        }

        try {
            if (pathname === '/api/sync' && method === 'GET') {
                const clientEtag = String(urlObj.searchParams.get('etag') || '').trim();
                const clientPRev = String(urlObj.searchParams.get('pRev') || '').trim();
                const result = await store.readExamsState({
                    ifNoneMatch: clientEtag || undefined
                });
                if (result.notModified) {
                    return sendJson(res, 200, {
                        changed: false,
                        examsEtag: result.etag || clientEtag
                    });
                }
                const pRevStr = String(result.state.participantsRevision);
                return sendJson(res, 200, {
                    changed: true,
                    batches: result.state.batches,
                    exams: result.state.exams,
                    grades: result.state.grades,
                    examsEtag: result.etag,
                    version: result.state.version,
                    participantsRevision: result.state.participantsRevision,
                    participantsChanged: Boolean(clientPRev && clientPRev !== pRevStr)
                });
            }

            if (pathname === '/api/exams' && method === 'GET') {
                const result = await store.readExamsState();
                return sendJson(res, 200, {
                    batches: result.state.batches,
                    exams: result.state.exams,
                    grades: result.state.grades,
                    examsEtag: result.etag,
                    version: result.state.version,
                    participantsRevision: result.state.participantsRevision
                });
            }

            if (pathname === '/api/participants' && method === 'GET') {
                const data = await store.readParticipantsData(PARTICIPANTS_SEED_PATH);
                return sendJson(res, 200, data);
            }

            if (pathname === '/api/participants' && method === 'PUT') {
                const body = await readJsonBody(req, MAX_DATA_BODY_BYTES);
                const isArray = Array.isArray(body);
                const rawParticipants = isArray ? body : body?.participants;
                const out = await store.replaceParticipants(PARTICIPANTS_SEED_PATH, rawParticipants, {
                    clearAllGrades: !isArray && Boolean(body?.clearAllGrades),
                    examId: !isArray ? body?.examId : null,
                    examGrades: !isArray ? body?.examGrades : null
                });
                return sendJson(res, 200, {
                    saved: true,
                    count: out.participants.length,
                    participants: out.participants,
                    etag: out.etag,
                    participantsRevision: out.examsState.participantsRevision,
                    batches: out.examsState.batches,
                    exams: out.examsState.exams,
                    grades: out.examsState.grades,
                    examsEtag: out.examsEtag
                });
            }

            if (pathname === '/api/participants' && method === 'PATCH') {
                const body = await readJsonBody(req, MAX_DATA_BODY_BYTES);
                const out = await store.patchParticipants(PARTICIPANTS_SEED_PATH, body);
                return sendJson(res, 200, {
                    saved: true,
                    ...(out.result || {}),
                    count: out.participants.length,
                    participants: out.participants,
                    etag: out.etag,
                    participantsRevision: out.examsState.participantsRevision,
                    batches: out.examsState.batches,
                    exams: out.examsState.exams,
                    grades: out.examsState.grades,
                    examsEtag: out.examsEtag
                });
            }

            if (pathname === '/api/exam-folders' && method === 'POST') {
                const body = await readJsonBody(req, MAX_DATA_BODY_BYTES);
                const out = await store.createExam(body);
                return sendJson(res, 200, {
                    folderName: out.folderName,
                    id: out.id,
                    exam: out.exam,
                    examsEtag: out.examsEtag
                });
            }

            if (pathname === '/api/exam-folders' && method === 'PUT') {
                const body = await readJsonBody(req, MAX_DATA_BODY_BYTES);
                const out = await store.updateExam(body);
                return sendJson(res, 200, {
                    folderName: out.folderName,
                    hasReport: out.hasReport,
                    exam: out.exam,
                    grades: out.grades,
                    examsEtag: out.examsEtag
                });
            }

            if (pathname === '/api/exam-folders' && method === 'DELETE') {
                const folderName = urlObj.searchParams.get('folderName') || '';
                const id = urlObj.searchParams.get('id') || '';
                const out = await store.deleteExam({ folderName, id });
                return sendJson(res, 200, {
                    deleted: true,
                    folderName: out.folderName,
                    id: out.id,
                    examsEtag: out.examsEtag
                });
            }

            if (pathname === '/api/exam-grades' && (method === 'PATCH' || method === 'PUT')) {
                const body = await readJsonBody(req, MAX_DATA_BODY_BYTES);
                const out = await store.patchExamGrades(body);
                return sendJson(res, 200, {
                    saved: true,
                    examId: out.examId,
                    grades: out.grades,
                    examsEtag: out.examsEtag
                });
            }

            if (pathname === '/api/batches' && (method === 'PUT' || method === 'POST')) {
                const body = await readJsonBody(req, MAX_DATA_BODY_BYTES);
                const out = await store.updateBatches(body);
                return sendJson(res, 200, {
                    saved: true,
                    batches: out.batches,
                    examsEtag: out.examsEtag
                });
            }

            if (pathname === '/api/exam-results' && method === 'POST') {
                const folderName = urlObj.searchParams.get('folderName') || '';
                const fileName = urlObj.searchParams.get('fileName') || '';
                const rawBuffer = await readRawBody(req, MAX_BINARY_BODY_BYTES);
                const out = await store.saveExamReportWorkbook(folderName, fileName, rawBuffer);
                return sendJson(res, 200, out);
            }

            return sendJson(res, 404, { error: 'Endpoint not found.' });
        } catch (err) {
            const statusCode = err.statusCode || 500;
            if (statusCode >= 500) {
                console.error(`API error on ${method} ${pathname}:`, err);
            }
            return sendJson(res, statusCode, {
                error: err.message || 'Server request failed.',
                ...(err.code ? { code: err.code } : {})
            });
        }
    };
}

const defaultHandler = createHandler(blobStore);
module.exports = defaultHandler;
module.exports.createHandler = createHandler;
module.exports.setSecurityHeaders = setSecurityHeaders;
