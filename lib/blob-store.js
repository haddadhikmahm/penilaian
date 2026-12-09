'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
    sortByRank,
    parseParticipantsFromWorkbookBuffer,
    writeParticipantsToWorkbookBuffer
} = require('./excel');
const {
    createHttpError,
    sanitizeExamFolderName,
    normalizeExamsState,
    buildReplaceParticipantsMutation,
    buildPatchParticipantsMutation,
    applyParticipantsSideEffectsToExams,
    applyCreateExamToState,
    applyUpdateExamToState,
    applyDeleteExamToState,
    applyPatchExamGradesToState,
    applyUpdateBatchesToState
} = require('./exam-utils');

const PARTICIPANTS_KEY = 'evalrank:data_peserta_xlsx';
const EXAMS_KEY = 'evalrank:exams_json';
const EXAM_REPORTS_PREFIX = 'evalrank:ujian:';
const MAX_CONCURRENCY_RETRIES = 8;

function getUpstashConfig() {
    const url = String(process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
    const token = String(process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
    return { url, token };
}

function isBlobConfigured() {
    const { url, token } = getUpstashConfig();
    return Boolean(url && token);
}

function computeEtag(rawString) {
    const hash = crypto.createHash('sha1').update(String(rawString || '')).digest('hex');
    return `"${hash}"`;
}

function stripWeakEtagPrefix(etag) {
    const raw = String(etag || '').trim();
    if (!raw) return '';
    return raw.replace(/^w\//i, '').trim();
}

function normalizeEtagForCompare(etag) {
    const strong = stripWeakEtagPrefix(etag);
    if (strong.startsWith('"') && strong.endsWith('"') && strong.length >= 2) {
        return strong.slice(1, -1);
    }
    return strong;
}

function sleepJitter(attempt) {
    const baseDelayMs = Math.min(500, 50 * (2 ** attempt));
    const delayMs = Math.floor(baseDelayMs * (0.75 + Math.random() * 0.5));
    return new Promise(resolve => setTimeout(resolve, delayMs));
}

async function upstashCommand(commandArgs) {
    const { url, token } = getUpstashConfig();
    if (!url || !token) {
        throw createHttpError(
            503,
            'Upstash Redis is not configured. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.',
            'REDIS_NOT_CONFIGURED'
        );
    }

    let response;
    try {
        response = await fetch(url, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(commandArgs),
            cache: 'no-store'
        });
    } catch (networkErr) {
        throw createHttpError(
            503,
            `Failed to connect to Upstash Redis: ${networkErr.message || 'Network error'}`,
            'REDIS_CONNECTION_FAILED'
        );
    }

    let payload = null;
    try {
        payload = await response.json();
    } catch {
        payload = null;
    }

    if (!response.ok || (payload && payload.error)) {
        const detail = payload?.error || `HTTP ${response.status}`;
        if (response.status === 401 || response.status === 403) {
            throw createHttpError(
                503,
                'Upstash Redis denied access. Check UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.',
                'REDIS_ACCESS_DENIED'
            );
        }
        throw createHttpError(503, `Upstash Redis error: ${detail}`, 'REDIS_COMMAND_FAILED');
    }

    return payload ? payload.result : null;
}

async function redisGetRecord(key) {
    const raw = await upstashCommand(['GET', key]);
    if (raw === null || raw === undefined) return null;
    const str = String(raw);
    return {
        raw: str,
        etag: computeEtag(str)
    };
}

async function redisSetRecord(key, rawString, { expectedEtag = '', onlyIfAbsent = false } = {}) {
    const nextStr = String(rawString);
    const nextEtag = computeEtag(nextStr);

    if (onlyIfAbsent) {
        const res = await upstashCommand(['SET', key, nextStr, 'NX']);
        if (res !== 'OK') {
            return { ok: false, reason: 'ALREADY_EXISTS' };
        }
        return { ok: true, etag: nextEtag };
    }

    if (expectedEtag) {
        const current = await redisGetRecord(key);
        const currentNorm = normalizeEtagForCompare(current?.etag || '');
        const expectedNorm = normalizeEtagForCompare(expectedEtag);
        if (currentNorm !== expectedNorm) {
            const conflictErr = createHttpError(409, 'Cloud state changed during write. Please retry.', 'CONCURRENCY_CONFLICT');
            throw conflictErr;
        }
    }

    await upstashCommand(['SET', key, nextStr]);
    return { ok: true, etag: nextEtag };
}

function getInitialExamsStateString() {
    const initial = normalizeExamsState({
        version: 1,
        participantsRevision: 1,
        updatedAt: new Date().toISOString(),
        exams: [],
        grades: {}
    });
    return JSON.stringify(initial);
}

function parseExamsStateString(rawStr) {
    return normalizeExamsState(JSON.parse(rawStr || '{}'));
}

function createParticipantsSeedLoader(seedFilePath) {
    return () => {
        if (!seedFilePath || !fs.existsSync(seedFilePath)) {
            throw createHttpError(404, 'Participant workbook seed file is missing.');
        }
        return fs.readFileSync(seedFilePath);
    };
}

async function readOrSeedJsonState({ ifNoneMatch = '' } = {}) {
    let record = await redisGetRecord(EXAMS_KEY);

    if (!record) {
        const initialStr = getInitialExamsStateString();
        const seeded = await redisSetRecord(EXAMS_KEY, initialStr, { onlyIfAbsent: true });
        if (seeded.ok) {
            record = { raw: initialStr, etag: seeded.etag };
        } else {
            record = await redisGetRecord(EXAMS_KEY);
        }
    }

    if (!record) {
        throw createHttpError(503, 'Cloud exam state initialization failed. Please retry.');
    }

    if (ifNoneMatch && normalizeEtagForCompare(ifNoneMatch) === normalizeEtagForCompare(record.etag)) {
        return {
            notModified: true,
            etag: stripWeakEtagPrefix(record.etag)
        };
    }

    return {
        notModified: false,
        state: parseExamsStateString(record.raw),
        etag: stripWeakEtagPrefix(record.etag)
    };
}

async function readExamsState({ ifNoneMatch } = {}) {
    return readOrSeedJsonState({ ifNoneMatch });
}

async function mutateExamsState(mutatorFn) {
    let lastError = null;
    for (let attempt = 0; attempt < MAX_CONCURRENCY_RETRIES; attempt++) {
        const current = await readOrSeedJsonState();
        const currentState = current.state;
        const cloned = JSON.parse(JSON.stringify(currentState));
        const outcome = await mutatorFn(cloned);

        if (outcome && outcome.noWrite) {
            return {
                state: currentState,
                etag: current.etag,
                result: outcome.result,
                outcome
            };
        }

        const nextState = normalizeExamsState(outcome?.state || cloned);
        nextState.version = currentState.version + 1;
        nextState.updatedAt = new Date().toISOString();
        const nextStr = JSON.stringify(nextState);

        try {
            const saved = await redisSetRecord(EXAMS_KEY, nextStr, { expectedEtag: current.etag });
            return {
                state: nextState,
                etag: saved.etag,
                result: outcome?.result,
                outcome
            };
        } catch (err) {
            lastError = err;
            if (err?.statusCode !== 409 || attempt === MAX_CONCURRENCY_RETRIES - 1) {
                throw err;
            }
            await sleepJitter(attempt);
        }
    }
    throw lastError || new Error('Failed to update exams state.');
}

async function readParticipantsWorkbookBuffer(seedFilePath, { ifNoneMatch } = {}) {
    let record = await redisGetRecord(PARTICIPANTS_KEY);

    if (!record) {
        const loadSeed = createParticipantsSeedLoader(seedFilePath);
        const seedBuf = loadSeed();
        const seedBase64 = seedBuf.toString('base64');
        const seeded = await redisSetRecord(PARTICIPANTS_KEY, seedBase64, { onlyIfAbsent: true });
        if (seeded.ok) {
            record = { raw: seedBase64, etag: seeded.etag };
        } else {
            record = await redisGetRecord(PARTICIPANTS_KEY);
        }
    }

    if (!record) {
        throw createHttpError(503, 'Participant workbook initialization failed. Please retry.');
    }

    if (ifNoneMatch && normalizeEtagForCompare(ifNoneMatch) === normalizeEtagForCompare(record.etag)) {
        return {
            notModified: true,
            etag: stripWeakEtagPrefix(record.etag)
        };
    }

    const buffer = Buffer.from(record.raw, 'base64');
    return {
        notModified: false,
        buffer,
        etag: stripWeakEtagPrefix(record.etag)
    };
}

async function readParticipantsData(seedFilePath) {
    const wb = await readParticipantsWorkbookBuffer(seedFilePath);
    const participants = parseParticipantsFromWorkbookBuffer(wb.buffer);
    const examsInfo = await readExamsState();
    return {
        participants,
        etag: wb.etag,
        participantsRevision: examsInfo.state.participantsRevision
    };
}

async function mutateParticipantsWorkbook({ seedFilePath, mutatorFn }) {
    let lastError = null;
    let finalParticipants = null;
    let finalEtag = null;
    let finalOutcome = null;

    for (let attempt = 0; attempt < MAX_CONCURRENCY_RETRIES; attempt++) {
        const currentWb = await readParticipantsWorkbookBuffer(seedFilePath);
        const currentParticipants = parseParticipantsFromWorkbookBuffer(currentWb.buffer);
        const outcome = await mutatorFn(currentParticipants);

        if (outcome && outcome.noWrite) {
            const examsInfo = await readExamsState();
            return {
                participants: currentParticipants,
                etag: currentWb.etag,
                examsState: examsInfo.state,
                examsEtag: examsInfo.etag,
                result: outcome.result
            };
        }

        const nextParticipants = sortByRank(outcome.participants || []);
        const nextBuffer = writeParticipantsToWorkbookBuffer(currentWb.buffer, nextParticipants);
        const nextBase64 = nextBuffer.toString('base64');

        try {
            const saved = await redisSetRecord(PARTICIPANTS_KEY, nextBase64, { expectedEtag: currentWb.etag });
            finalParticipants = nextParticipants;
            finalEtag = saved.etag;
            finalOutcome = outcome;
            break;
        } catch (err) {
            lastError = err;
            if (err?.statusCode !== 409 || attempt === MAX_CONCURRENCY_RETRIES - 1) {
                throw err;
            }
            await sleepJitter(attempt);
        }
    }

    if (!finalParticipants) {
        throw lastError || new Error('Failed to update participant Excel workbook.');
    }

    const examsMutation = await mutateExamsState(state =>
        applyParticipantsSideEffectsToExams(state, finalOutcome)
    );

    return {
        participants: finalParticipants,
        etag: finalEtag,
        examsState: examsMutation.state,
        examsEtag: examsMutation.etag,
        result: finalOutcome?.result
    };
}

async function replaceParticipants(seedFilePath, rawParticipants, options = {}) {
    return mutateParticipantsWorkbook({
        seedFilePath,
        mutatorFn: current => buildReplaceParticipantsMutation(current, rawParticipants, options)
    });
}

async function patchParticipants(seedFilePath, body) {
    return mutateParticipantsWorkbook({
        seedFilePath,
        mutatorFn: current => buildPatchParticipantsMutation(current, body)
    });
}

async function createExam(payload) {
    const mutation = await mutateExamsState(state => applyCreateExamToState(state, payload));
    return { ...mutation.result, examsEtag: mutation.etag, state: mutation.state };
}

async function updateExam(payload) {
    const mutation = await mutateExamsState(state => applyUpdateExamToState(state, payload));
    return { ...mutation.result, examsEtag: mutation.etag, state: mutation.state };
}

async function deleteExam({ folderName, id }) {
    const mutation = await mutateExamsState(state => applyDeleteExamToState(state, { folderName, id }));
    const removedExam = mutation.outcome?.removedExam;
    if (removedExam?.reportFileName) {
        try {
            await upstashCommand(['DEL', `${EXAM_REPORTS_PREFIX}${removedExam.folderName}:${removedExam.reportFileName}`]);
        } catch {
            // Ignore missing report entry during exam cleanup
        }
    }
    return { ...mutation.result, examsEtag: mutation.etag, state: mutation.state };
}

async function patchExamGrades(payload) {
    const mutation = await mutateExamsState(state => applyPatchExamGradesToState(state, payload));
    return { ...mutation.result, examsEtag: mutation.etag, state: mutation.state };
}

async function updateBatches(payload) {
    const mutation = await mutateExamsState(state => applyUpdateBatchesToState(state, payload));
    return { ...mutation.result, examsEtag: mutation.etag, state: mutation.state };
}

async function saveExamReportWorkbook(folderName, fileName, buffer) {
    const safeFolder = sanitizeExamFolderName(folderName);
    const safeFileName = path.basename(String(fileName || ''));
    if (!/^hasil_ujian_[^<>:"/\\|?*\x00-\x1F]+\.xlsx$/.test(safeFileName)) {
        throw createHttpError(400, 'Invalid Excel report filename.');
    }
    const reportKey = `${EXAM_REPORTS_PREFIX}${safeFolder}:${safeFileName}`;
    await redisSetRecord(reportKey, Buffer.from(buffer).toString('base64'));

    await mutateExamsState(state => {
        const exam = state.exams.find(ex => ex.folderName.toLowerCase() === safeFolder.toLowerCase());
        if (!exam || exam.reportFileName === safeFileName) {
            return { noWrite: true, result: { ok: true } };
        }
        exam.reportFileName = safeFileName;
        return { state };
    });
    return { saved: true, fileName: safeFileName, folderName: safeFolder };
}

module.exports = {
    storageMode: 'blob',
    realtimeSync: true,
    isBlobConfigured,
    isConfigured: isBlobConfigured,
    sanitizeExamFolderName,
    readExamsState,
    readParticipantsWorkbookBuffer,
    readParticipantsData,
    replaceParticipants,
    patchParticipants,
    createExam,
    updateExam,
    deleteExam,
    patchExamGrades,
    updateBatches,
    saveExamReportWorkbook
};