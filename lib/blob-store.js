'use strict';

const fs = require('fs');
const path = require('path');
const {
    put,
    get,
    head,
    del,
    BlobAccessError,
    BlobPreconditionFailedError,
    BlobNotFoundError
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
    applyPatchExamGradesToState,
    applyUpdateBatchesToState
} = require('./exam-utils');

const PARTICIPANTS_BLOB_PATH = 'evalrank/data_peserta.xlsx';
const EXAMS_BLOB_PATH = 'evalrank/exams.json';
const EXAM_REPORTS_PREFIX = 'evalrank/ujian/';
const MAX_CONCURRENCY_RETRIES = 8;
const UNCOMPRESSED_NO_CACHE_HEADERS = {
    'accept-encoding': 'identity',
    'cache-control': 'no-cache, no-store',
    pragma: 'no-cache'
};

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

function blobReadAccessError(error) {
    if (!isAccessMismatchError(error)) return error;
    return createHttpError(503, 'Vercel Blob denied access. Check that this deployment is connected to the Blob store containing the exam data and has permission to read it.', 'BLOB_READ_ACCESS_DENIED');
}

function isPreconditionError(err) {
    if (!err) return false;
    if (err instanceof BlobPreconditionFailedError) return true;
    const msg = String(err.message || '').toLowerCase();
    return msg.includes('precondition failed') || msg.includes('etag mismatch');
}

function isNotFoundError(err) {
    if (!err) return false;
    if (BlobNotFoundError && err instanceof BlobNotFoundError) return true;
    const msg = String(err.message || '').toLowerCase();
    return msg.includes('does not exist') || msg.includes('not found') || msg.includes('404');
}

function detectAccessFromUrl(url) {
    try {
        const { hostname } = new URL(url);
        if (hostname.endsWith('.private.blob.vercel-storage.com')) return 'private';
        if (hostname.endsWith('.blob.vercel-storage.com')) return 'public';
        return null;
    } catch {
        return null;
    }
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

function withConflictStatus(err) {
    if (err && isPreconditionError(err)) {
        if (!err.statusCode) err.statusCode = 409;
        if (!err.code) err.code = 'CONCURRENCY_CONFLICT';
    }
    return err;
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

async function readBlobHeadSafe(blobPath) {
    if (typeof head !== 'function') return null;
    try {
        const meta = await head(blobPath);
        if (meta && meta.url && !String(process.env.BLOB_ACCESS || '').trim()) {
            const urlAccess = detectAccessFromUrl(meta.url);
            if (urlAccess) detectedAccessMode = urlAccess;
        }
        return meta || null;
    } catch (err) {
        if (isNotFoundError(err)) return null;
        throw err;
    }
}

async function fetchBlobObject(blobPath, { meta = null, ifNoneMatch = '', cacheBust = false } = {}) {
    const read = (access, url = blobPath, useCache = false) => {
        let target = url;
        if (cacheBust && access === 'public' && meta?.url) {
            try {
                const bustUrl = new URL(meta.url);
                bustUrl.searchParams.set('_cb', `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
                target = bustUrl.toString();
            } catch {
                target = blobPath;
            }
        }
        return get(target, {
            access,
            useCache,
            headers: UNCOMPRESSED_NO_CACHE_HEADERS,
            ...(ifNoneMatch ? { ifNoneMatch } : {})
        });
    };

    let accessError;
    try {
        const result = await withBlobAccess(access => read(access));
        if (result) return result;
    } catch (error) {
        if (!isAccessMismatchError(error)) throw error;
        accessError = error;
    }

    // Use the URL returned by the authenticated metadata API before treating a read as missing.
    const metadata = meta || await readBlobHeadSafe(blobPath).catch(error => {
        throw blobReadAccessError(error);
    });
    if (!metadata) {
        if (accessError) throw blobReadAccessError(accessError);
        return null;
    }
    const access = detectAccessFromUrl(metadata.url);
    if (!access) {
        if (accessError) throw blobReadAccessError(accessError);
        throw createHttpError(503, 'The saved Blob URL could not be resolved.', 'BLOB_READ_FAILED');
    }

    let result;
    try {
        result = await read(access, metadata.url);
    } catch (error) {
        if (!isAccessMismatchError(error) || access !== 'private') throw blobReadAccessError(error);
    }
    if (!result && access === 'private') {
        result = await read(access, metadata.url, true).catch(retryError => {
            throw blobReadAccessError(retryError);
        });
    }
    const responseEtag = result?.blob?.etag || (result?.statusCode === 304 ? ifNoneMatch : '');
    if (!responseEtag || normalizeEtagForCompare(responseEtag) !== normalizeEtagForCompare(metadata.etag)) {
        if (meta) return null; // The mutation caller retries with fresh metadata.
        throw createHttpError(503, 'Cloud storage could not deliver the latest data. Please retry.', 'BLOB_READ_FAILED');
    }
    return result;
}

async function seedMissingBlob(blobPath, { contentType, getInitialBufferFn, parseBufferFn }) {
    const initialBuf = getInitialBufferFn();
    try {
        const putRes = await withBlobAccess(access =>
            put(blobPath, initialBuf, {
                access,
                allowOverwrite: false,
                contentType,
                cacheControlMaxAge: 60
            })
        );
        return {
            created: true,
            data: parseBufferFn(initialBuf),
            buffer: initialBuf,
            etag: putRes.etag
        };
    } catch (err) {
        if (!isAlreadyExistsError(err)) throw err;
        return { created: false };
    }
}

async function readOrSeedBlob({ blobPath, contentType, getInitialBufferFn, parseBufferFn, ifNoneMatch = '' }) {
    const res = await fetchBlobObject(blobPath, { ifNoneMatch });

    if (res && res.statusCode === 304) {
        return {
            notModified: true,
            etag: stripWeakEtagPrefix(res.blob?.etag) || stripWeakEtagPrefix(ifNoneMatch)
        };
    }

    if (!res) {
        const seeded = await seedMissingBlob(blobPath, {
            contentType,
            getInitialBufferFn,
            parseBufferFn
        });
        if (seeded.created) {
            return {
                notModified: false,
                data: seeded.data,
                buffer: seeded.buffer,
                etag: seeded.etag
            };
        }
        const retryRes = await fetchBlobObject(blobPath);
        if (!retryRes || retryRes.statusCode !== 200) {
            throw createHttpError(503, 'Cloud blob initialization conflicted. Please retry.');
        }
        const buf = await streamToBuffer(retryRes.stream);
        return {
            notModified: false,
            data: parseBufferFn(buf),
            buffer: buf,
            etag: stripWeakEtagPrefix(retryRes.blob?.etag)
        };
    }

    const buf = await streamToBuffer(res.stream);
    return {
        notModified: false,
        data: parseBufferFn(buf),
        buffer: buf,
        etag: stripWeakEtagPrefix(res.blob?.etag)
    };
}

/**
 * Fetches blob contents and pairs them with the authoritative Control-Plane ETag
 * from head(), preventing CDN compression (weak W/ ETags) or stale edge caches
 * from causing false ETag mismatches on conditional ifMatch writes.
 */
async function readBlobWithCanonicalEtag({ blobPath, contentType, getInitialBufferFn, parseBufferFn, attempt = 0 }) {
    if (typeof head !== 'function') {
        const out = await readOrSeedBlob({
            blobPath,
            contentType,
            getInitialBufferFn,
            parseBufferFn
        });
        return {
            retry: false,
            data: out.data,
            buffer: out.buffer,
            etag: out.etag
        };
    }

    const meta = await readBlobHeadSafe(blobPath).catch(error => {
        throw blobReadAccessError(error);
    });
    if (!meta) {
        const seeded = await seedMissingBlob(blobPath, {
            contentType,
            getInitialBufferFn,
            parseBufferFn
        });
        if (!seeded.created) {
            return { retry: true };
        }
        return {
            retry: false,
            data: seeded.data,
            buffer: seeded.buffer,
            etag: seeded.etag
        };
    }

    const res = await fetchBlobObject(blobPath, { meta, cacheBust: attempt > 0 });
    if (!res || res.statusCode !== 200) {
        return { retry: true };
    }

    const headNorm = normalizeEtagForCompare(meta.etag);
    const getNorm = normalizeEtagForCompare(res.blob?.etag);
    if (headNorm && getNorm && headNorm !== getNorm) {
        return { retry: true };
    }

    const buffer = await streamToBuffer(res.stream);
    return {
        retry: false,
        data: parseBufferFn(buffer),
        buffer,
        etag: meta.etag || stripWeakEtagPrefix(res.blob?.etag)
    };
}

function getInitialExamsStateBuffer() {
    const initial = normalizeExamsState({
        version: 1,
        participantsRevision: 1,
        updatedAt: new Date().toISOString(),
        exams: [],
        grades: {}
    });
    return Buffer.from(JSON.stringify(initial), 'utf8');
}

function parseExamsStateBuffer(buf) {
    return normalizeExamsState(JSON.parse(buf.toString('utf8') || '{}'));
}

function createParticipantsSeedLoader(seedFilePath) {
    return () => {
        if (!seedFilePath || !fs.existsSync(seedFilePath)) {
            throw createHttpError(404, 'Participant workbook seed file is missing.');
        }
        return fs.readFileSync(seedFilePath);
    };
}

async function readExamsState({ ifNoneMatch } = {}) {
    const out = await readOrSeedBlob({
        blobPath: EXAMS_BLOB_PATH,
        contentType: 'application/json; charset=utf-8',
        getInitialBufferFn: getInitialExamsStateBuffer,
        parseBufferFn: parseExamsStateBuffer,
        ifNoneMatch
    });
    if (out.notModified) {
        return { notModified: true, etag: out.etag };
    }
    return { notModified: false, state: out.data, etag: out.etag };
}

async function mutateExamsState(mutatorFn) {
    let lastError = null;
    for (let attempt = 0; attempt < MAX_CONCURRENCY_RETRIES; attempt++) {
        const current = await readBlobWithCanonicalEtag({
            blobPath: EXAMS_BLOB_PATH,
            contentType: 'application/json; charset=utf-8',
            getInitialBufferFn: getInitialExamsStateBuffer,
            parseBufferFn: parseExamsStateBuffer,
            attempt
        });
        if (current.retry) {
            lastError = lastError || createHttpError(409, 'Cloud exam state changed during read. Please retry.', 'CONCURRENCY_CONFLICT');
            if (attempt < MAX_CONCURRENCY_RETRIES - 1) {
                await sleepJitter(attempt);
                continue;
            }
            throw withConflictStatus(lastError);
        }

        const currentState = current.data;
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
                throw withConflictStatus(err);
            }
            await sleepJitter(attempt);
        }
    }
    throw lastError || new Error('Failed to update exams state.');
}

async function readParticipantsWorkbookBuffer(seedFilePath, { ifNoneMatch } = {}) {
    const out = await readOrSeedBlob({
        blobPath: PARTICIPANTS_BLOB_PATH,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        getInitialBufferFn: createParticipantsSeedLoader(seedFilePath),
        parseBufferFn: buf => buf,
        ifNoneMatch
    });
    if (out.notModified) {
        return { notModified: true, etag: out.etag };
    }
    return { notModified: false, buffer: out.buffer, etag: out.etag };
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
        const currentWb = await readBlobWithCanonicalEtag({
            blobPath: PARTICIPANTS_BLOB_PATH,
            contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            getInitialBufferFn: createParticipantsSeedLoader(seedFilePath),
            parseBufferFn: buf => parseParticipantsFromWorkbookBuffer(buf),
            attempt
        });
        if (currentWb.retry) {
            lastError = lastError || createHttpError(409, 'Participant workbook changed during read. Please retry.', 'CONCURRENCY_CONFLICT');
            if (attempt < MAX_CONCURRENCY_RETRIES - 1) {
                await sleepJitter(attempt);
                continue;
            }
            throw withConflictStatus(lastError);
        }

        const currentParticipants = currentWb.data;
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
                throw withConflictStatus(err);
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
    updateBatches,
    saveExamReportWorkbook
};
