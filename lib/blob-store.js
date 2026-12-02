'use strict';

const fs = require('fs');
const path = require('path');
const {
    put,
    get,
    del,
    BlobAccessError,
    BlobPreconditionFailedError
} = require('@vercel/blob');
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
    applyPatchExamGradesToState
} = require('./exam-utils');

const PARTICIPANTS_BLOB_PATH = 'evalrank/data_peserta.xlsx';
const EXAMS_BLOB_PATH = 'evalrank/exams.json';
const EXAM_REPORTS_PREFIX = 'evalrank/ujian/';
const MAX_CONCURRENCY_RETRIES = 8;

let detectedAccessMode = null;

function isBlobConfigured() {
    const rwToken = String(process.env.BLOB_READ_WRITE_TOKEN || '').trim();
    if (rwToken) return true;
    const oidcToken = String(process.env.VERCEL_OIDC_TOKEN || '').trim();
    const storeId = String(process.env.BLOB_STORE_ID || '').trim();
    return Boolean(oidcToken && storeId);
}

function getPreferredAccessMode() {
    const envAccess = String(process.env.BLOB_ACCESS || '').trim().toLowerCase();
    if (envAccess === 'private' || envAccess === 'public') {
        return envAccess;
    }
    return detectedAccessMode || 'private';
}

function isAccessMismatchError(err) {
    if (!err) return false;
    if (err instanceof BlobAccessError) return true;
    const msg = String(err.message || '').toLowerCase();
    return (
        msg.includes('access denied') ||
        msg.includes('403') ||
        msg.includes('forbidden') ||
        msg.includes('public store') ||
        msg.includes('private store') ||
        msg.includes('cannot use private') ||
        msg.includes('cannot use public')
    );
}

function isAlreadyExistsError(err) {
    const msg = String(err?.message || '').toLowerCase();
    return msg.includes('already exists') || msg.includes('overwrite');
}

function isPreconditionError(err) {
    if (!err) return false;
    if (err instanceof BlobPreconditionFailedError) return true;
    const msg = String(err.message || '').toLowerCase();
    return msg.includes('precondition failed') || msg.includes('etag mismatch');
}

async function withBlobAccess(operationFn) {
    const envAccess = String(process.env.BLOB_ACCESS || '').trim().toLowerCase();
    const primaryAccess = getPreferredAccessMode();
    try {
        const result = await operationFn(primaryAccess);
        if (envAccess !== 'private' && envAccess !== 'public') {
            detectedAccessMode = primaryAccess;
        }
        return result;
    } catch (err) {
        if ((envAccess === 'private' || envAccess === 'public') || !isAccessMismatchError(err)) {
            throw err;
        }
        const fallbackAccess = primaryAccess === 'private' ? 'public' : 'private';
        const result = await operationFn(fallbackAccess);
        detectedAccessMode = fallbackAccess;
        return result;
    }
}

async function streamToBuffer(stream) {
    if (!stream) return Buffer.alloc(0);
    if (typeof stream.getReader === 'function') {
        const reader = stream.getReader();
        const chunks = [];
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) chunks.push(Buffer.from(value));
        }
        return Buffer.concat(chunks);
    }
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}

function sleepJitter(attempt) {
    const baseDelayMs = Math.min(500, 50 * (2 ** attempt));
    const delayMs = Math.floor(baseDelayMs * (0.75 + Math.random() * 0.5));
    return new Promise(resolve => setTimeout(resolve, delayMs));
}

async function readExamsState({ ifNoneMatch } = {}) {
    const res = await withBlobAccess(access =>
        get(EXAMS_BLOB_PATH, {
            access,
            useCache: false,
            ...(ifNoneMatch ? { ifNoneMatch } : {})
        })
    );

    if (res && res.statusCode === 304) {
        return { notModified: true, etag: res.blob?.etag || ifNoneMatch };
    }

    if (!res) {
        const initial = normalizeExamsState({
            version: 1,
            participantsRevision: 1,
            updatedAt: new Date().toISOString(),
            exams: [],
            grades: {}
        });
        try {
            const putRes = await withBlobAccess(access =>
                put(EXAMS_BLOB_PATH, JSON.stringify(initial), {
                    access,
                    allowOverwrite: false,
                    contentType: 'application/json; charset=utf-8',
                    cacheControlMaxAge: 60
                })
            );
            return { notModified: false, state: initial, etag: putRes.etag };
        } catch (err) {
            if (!isAlreadyExistsError(err)) throw err;
            const retryRes = await withBlobAccess(access =>
                get(EXAMS_BLOB_PATH, { access, useCache: false })
            );
            if (!retryRes || retryRes.statusCode !== 200) throw err;
            const buf = await streamToBuffer(retryRes.stream);
            const parsed = normalizeExamsState(JSON.parse(buf.toString('utf8') || '{}'));
            return { notModified: false, state: parsed, etag: retryRes.blob.etag };
        }
    }

    const buf = await streamToBuffer(res.stream);
    const parsed = normalizeExamsState(JSON.parse(buf.toString('utf8') || '{}'));
    return { notModified: false, state: parsed, etag: res.blob.etag };
}

async function mutateExamsState(mutatorFn) {
    let lastError = null;
    for (let attempt = 0; attempt < MAX_CONCURRENCY_RETRIES; attempt++) {
        const current = await readExamsState();
        const cloned = JSON.parse(JSON.stringify(current.state));
        const outcome = await mutatorFn(cloned);
        if (outcome && outcome.noWrite) {
            return {
                state: current.state,
                etag: current.etag,
                result: outcome.result,
                outcome
            };
        }

        const nextState = normalizeExamsState(outcome?.state || cloned);
        nextState.version = current.state.version + 1;
        nextState.updatedAt = new Date().toISOString();

        try {
            const putRes = await withBlobAccess(access =>
                put(EXAMS_BLOB_PATH, JSON.stringify(nextState), {
                    access,
                    allowOverwrite: true,
                    contentType: 'application/json; charset=utf-8',
                    cacheControlMaxAge: 60,
                    ifMatch: current.etag
                })
            );
            return {
                state: nextState,
                etag: putRes.etag,
                result: outcome?.result,
                outcome
            };
        } catch (err) {
            lastError = err;
            if (!isPreconditionError(err) || attempt === MAX_CONCURRENCY_RETRIES - 1) {
                throw err;
            }
            await sleepJitter(attempt);
        }
    }
    throw lastError || new Error('Failed to update exams state.');
}

async function readParticipantsWorkbookBuffer(seedFilePath, { ifNoneMatch } = {}) {
    const res = await withBlobAccess(access =>
        get(PARTICIPANTS_BLOB_PATH, {
            access,
            useCache: false,
            ...(ifNoneMatch ? { ifNoneMatch } : {})
        })
    );

    if (res && res.statusCode === 304) {
        return { notModified: true, etag: res.blob?.etag || ifNoneMatch };
    }

    if (!res) {
        if (!seedFilePath || !fs.existsSync(seedFilePath)) {
            throw createHttpError(404, 'Participant workbook seed file is missing.');
        }
        const seedBuffer = fs.readFileSync(seedFilePath);
        try {
            const putRes = await withBlobAccess(access =>
                put(PARTICIPANTS_BLOB_PATH, seedBuffer, {
                    access,
                    allowOverwrite: false,
                    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                    cacheControlMaxAge: 60
                })
            );
            return { notModified: false, buffer: seedBuffer, etag: putRes.etag };
        } catch (err) {
            if (!isAlreadyExistsError(err)) throw err;
            const retryRes = await withBlobAccess(access =>
                get(PARTICIPANTS_BLOB_PATH, { access, useCache: false })
            );
            if (!retryRes || retryRes.statusCode !== 200) throw err;
            const buf = await streamToBuffer(retryRes.stream);
            return { notModified: false, buffer: buf, etag: retryRes.blob.etag };
        }
    }

    const buffer = await streamToBuffer(res.stream);
    return { notModified: false, buffer, etag: res.blob.etag };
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

        try {
            const putRes = await withBlobAccess(access =>
                put(PARTICIPANTS_BLOB_PATH, nextBuffer, {
                    access,
                    allowOverwrite: true,
                    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                    cacheControlMaxAge: 60,
                    ifMatch: currentWb.etag
                })
            );
            finalParticipants = nextParticipants;
            finalEtag = putRes.etag;
            finalOutcome = outcome;
            break;
        } catch (err) {
            lastError = err;
            if (!isPreconditionError(err) || attempt === MAX_CONCURRENCY_RETRIES - 1) {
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
            await del(`${EXAM_REPORTS_PREFIX}${removedExam.folderName}/${removedExam.reportFileName}`);
        } catch {
            // Ignore missing report blob during exam cleanup
        }
    }
    return { ...mutation.result, examsEtag: mutation.etag, state: mutation.state };
}

async function patchExamGrades(payload) {
    const mutation = await mutateExamsState(state => applyPatchExamGradesToState(state, payload));
    return { ...mutation.result, examsEtag: mutation.etag, state: mutation.state };
}

async function saveExamReportWorkbook(folderName, fileName, buffer) {
    const safeFolder = sanitizeExamFolderName(folderName);
    const safeFileName = path.basename(String(fileName || ''));
    if (!/^hasil_ujian_[^<>:"/\\|?*\x00-\x1F]+\.xlsx$/.test(safeFileName)) {
        throw createHttpError(400, 'Invalid Excel report filename.');
    }
    const blobPath = `${EXAM_REPORTS_PREFIX}${safeFolder}/${safeFileName}`;
    await withBlobAccess(access =>
        put(blobPath, buffer, {
            access,
            allowOverwrite: true,
            contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            cacheControlMaxAge: 60
        })
    );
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
    saveExamReportWorkbook
};
