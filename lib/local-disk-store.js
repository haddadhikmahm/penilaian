'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const fflate = require('fflate');
const { DOMParser } = require('@xmldom/xmldom');
const {
    sortByRank,
    parseParticipantsFromWorkbookBuffer,
    writeParticipantsToWorkbookBuffer
} = require('./excel');
const {
    createHttpError,
    sanitizeExamFolderName,
    getNormalizedPassingScore,
    normalizeExamRecord,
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

const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_WORKBOOK_PATH = path.resolve(PROJECT_ROOT, 'private', 'data_peserta.xlsx');
const DEFAULT_EXAM_ROOT = path.resolve(PROJECT_ROOT, 'ujian');

function createLocalDiskStore(options = {}) {
    const workbookPath = path.resolve(options.workbookPath || DEFAULT_WORKBOOK_PATH);
    const examRoot = path.resolve(options.examRoot || DEFAULT_EXAM_ROOT);
    const batchesPath = path.join(examRoot, 'batches.json');

    let diskQueue = Promise.resolve();
    let participantsRevision = 1;
    let lastWorkbookSig = '';
    let stateVersion = 1;

    function withDiskLock(fn) {
        const next = diskQueue.then(fn, fn);
        diskQueue = next.catch(() => undefined);
        return next;
    }

    function getExamDirectoryInfo(folderName) {
        const safe = sanitizeExamFolderName(folderName);
        if (!safe) throw createHttpError(400, 'Invalid exam folder name.');
        const segments = safe.split('/').filter(Boolean);
        if (segments.length === 0 || segments.length > 2) {
            throw createHttpError(400, 'Invalid exam folder name.');
        }
        const rootFull = path.resolve(examRoot) + path.sep;
        const targetFull = path.resolve(examRoot, ...segments);
        if (!targetFull.startsWith(rootFull)) {
            throw createHttpError(400, 'Invalid exam folder path.');
        }
        return { name: safe, leafName: segments[segments.length - 1], path: targetFull };
    }

    function cleanupEmptyBatchParent(examDirPath) {
        try {
            const parentDir = path.dirname(examDirPath);
            if (path.resolve(parentDir) !== path.resolve(examRoot) && fs.existsSync(parentDir)) {
                const remaining = fs.readdirSync(parentDir);
                if (remaining.length === 0) fs.rmdirSync(parentDir);
            }
        } catch {}
    }

    function scanExamDirectories() {
        const results = [];
        if (!fs.existsSync(examRoot)) return results;
        const topEntries = fs.readdirSync(examRoot, { withFileTypes: true })
            .filter(d => d.isDirectory())
            .sort((a, b) => a.name.localeCompare(b.name));

        for (const topDir of topEntries) {
            const topPath = path.join(examRoot, topDir.name);
            const hasMeta = fs.existsSync(path.join(topPath, 'exam.json'));
            let hasReport = false;
            try {
                hasReport = fs.readdirSync(topPath).some(f => /^hasil_ujian_.*\.xlsx$/i.test(f));
            } catch {}

            if (hasMeta || hasReport) {
                const st = fs.statSync(topPath);
                results.push({
                    folderName: topDir.name,
                    leafName: topDir.name,
                    path: topPath,
                    birthtimeMs: st.birthtimeMs || st.ctimeMs || 0
                });
                continue;
            }

            let subEntries = [];
            try {
                subEntries = fs.readdirSync(topPath, { withFileTypes: true }).filter(d => d.isDirectory());
            } catch {}
            for (const subDir of subEntries) {
                const subPath = path.join(topPath, subDir.name);
                const st = fs.statSync(subPath);
                results.push({
                    folderName: `${topDir.name}/${subDir.name}`,
                    leafName: subDir.name,
                    path: subPath,
                    birthtimeMs: st.birthtimeMs || st.ctimeMs || 0
                });
            }
        }
        results.sort((a, b) => (a.birthtimeMs - b.birthtimeMs) || a.folderName.localeCompare(b.folderName));
        return results;
    }

    function getWorkbookStatSig() {
        try {
            const st = fs.statSync(workbookPath);
            return `${Math.floor(st.mtimeMs)}:${st.size}`;
        } catch {
            return 'missing';
        }
    }

    function syncParticipantsRevisionFromDisk() {
        const sig = getWorkbookStatSig();
        if (!lastWorkbookSig) {
            lastWorkbookSig = sig;
        } else if (sig !== lastWorkbookSig) {
            lastWorkbookSig = sig;
            participantsRevision++;
        }
        return { sig, participantsRevision };
    }

    async function writeBufferAtomic(targetPath, buffer) {
        const dir = path.dirname(targetPath);
        fs.mkdirSync(dir, { recursive: true });
        const tmpPath = path.join(dir, `${path.basename(targetPath)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
        fs.writeFileSync(tmpPath, buffer);
        for (let attempt = 0; attempt < 4; attempt++) {
            try {
                fs.renameSync(tmpPath, targetPath);
                return;
            } catch (err) {
                if ((err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') && attempt < 3) {
                    await new Promise(resolve => setTimeout(resolve, 60 * (attempt + 1)));
                    continue;
                }
                try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
                if (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') {
                    throw createHttpError(409, 'The Excel file is currently in use by another program (such as Microsoft Excel). Please close the file and try again.');
                }
                throw err;
            }
        }
    }

    function readSummaryFromReportXlsx(xlsxPath) {
        try {
            const files = fflate.unzipSync(new Uint8Array(fs.readFileSync(xlsxPath)));
            const sharedStrings = [];
            if (files['xl/sharedStrings.xml']) {
                const sharedDoc = new DOMParser().parseFromString(Buffer.from(files['xl/sharedStrings.xml']).toString('utf8'), 'application/xml');
                const sis = sharedDoc.getElementsByTagNameNS('*', 'si');
                for (let i = 0; i < sis.length; i++) {
                    const ts = sis[i].getElementsByTagNameNS('*', 't');
                    let str = '';
                    for (let j = 0; j < ts.length; j++) str += ts[j].textContent || '';
                    sharedStrings.push(str);
                }
            }
            if (!files['xl/worksheets/sheet1.xml']) return null;
            const sheetDoc = new DOMParser().parseFromString(Buffer.from(files['xl/worksheets/sheet1.xml']).toString('utf8'), 'application/xml');
            const rows = sheetDoc.getElementsByTagNameNS('*', 'row');
            const summary = {};
            for (let i = 0; i < Math.min(8, rows.length); i++) {
                const row = rows[i];
                const cells = row.getElementsByTagNameNS('*', 'c');
                const map = {};
                for (let c = 0; c < cells.length; c++) {
                    const cell = cells[c];
                    const ref = cell.getAttribute('r') || '';
                    const col = ref.replace(/[0-9]/g, '');
                    const t = cell.getAttribute('t') || '';
                    let val = '';
                    if (t === 'inlineStr') {
                        const ts = cell.getElementsByTagNameNS('*', 't');
                        for (let k = 0; k < ts.length; k++) val += ts[k].textContent || '';
                    } else {
                        const vs = cell.getElementsByTagNameNS('*', 'v');
                        const raw = vs.length ? (vs[0].textContent || '') : '';
                        val = t === 's' ? (sharedStrings[parseInt(raw, 10)] || '') : raw;
                    }
                    map[col] = String(val).trim();
                }
                if (map.A && map.B !== undefined) {
                    summary[map.A] = map.B;
                }
            }
            return summary;
        } catch {
            return null;
        }
    }

    function readBatchesFromDisk() {
        if (!fs.existsSync(batchesPath)) {
            return { batches: [], sig: 'none' };
        }
        try {
            const st = fs.statSync(batchesPath);
            const rawText = fs.readFileSync(batchesPath, 'utf8').replace(/^\uFEFF/, '');
            const parsed = JSON.parse(rawText || '{}');
            const batches = Array.isArray(parsed?.batches) ? parsed.batches : [];
            return {
                batches,
                sig: `${Math.floor(st.mtimeMs)}:${st.size}`
            };
        } catch (err) {
            console.error('Invalid batches.json:', err.message);
            return { batches: [], sig: 'err' };
        }
    }

    async function writeBatchesFile(batches) {
        fs.mkdirSync(examRoot, { recursive: true });
        await writeBufferAtomic(batchesPath, Buffer.from(JSON.stringify({ batches: batches || [] }, null, 2), 'utf8'));
    }

    function scanExamsSnapshot() {
        const { sig: wbSig, participantsRevision: pRev } = syncParticipantsRevisionFromDisk();
        const batchesInfo = readBatchesFromDisk();
        const exams = [];
        const grades = {};
        const fingerprintParts = [`wb:${wbSig}`, `pRev:${pRev}`, `batches:${batchesInfo.sig}`];

        if (fs.existsSync(examRoot)) {
            const entries = scanExamDirectories();

            for (const dir of entries) {
                const folderName = dir.folderName;
                const leafName = dir.leafName;
                const defaultId = `exam_dir_${encodeURIComponent(folderName).replace(/'/g, '%27')}`;
                const metaPath = path.join(dir.path, 'exam.json');
                let examObj = {
                    id: defaultId,
                    title: leafName,
                    folderName,
                    scoringMode: 'questions',
                    questionCount: 44,
                    passingScore: 75,
                    createdAt: new Date(dir.birthtimeMs || Date.now()).toISOString()
                };
                let examGrades = {};
                let reportFileName = '';

                try {
                    const reportFiles = fs.readdirSync(dir.path).filter(f => /^hasil_ujian_.*\.xlsx$/i.test(f));
                    if (reportFiles.length > 0) reportFileName = reportFiles[0];
                } catch {}

                if (fs.existsSync(metaPath)) {
                    try {
                        const metaStat = fs.statSync(metaPath);
                        fingerprintParts.push(`ex:${folderName}:${Math.floor(metaStat.mtimeMs)}:${metaStat.size}`);
                        const rawText = fs.readFileSync(metaPath, 'utf8').replace(/^\uFEFF/, '');
                        const meta = JSON.parse(rawText || '{}');
                        examObj = normalizeExamRecord({
                            ...examObj,
                            ...meta,
                            folderName,
                            ...(reportFileName ? { reportFileName } : {})
                        }, folderName);
                        if (meta.grades && typeof meta.grades === 'object') {
                            examGrades = meta.grades;
                        }
                    } catch (err) {
                        console.error(`Invalid exam.json in ${folderName}:`, err.message);
                    }
                } else {
                    fingerprintParts.push(`exdir:${folderName}`);
                    if (reportFileName) {
                        const summary = readSummaryFromReportXlsx(path.join(dir.path, reportFileName));
                        if (summary) {
                            if (summary['Exam Title']) examObj.title = summary['Exam Title'];
                            if (summary['Scoring Mode'] && /Direct|Langsung/i.test(summary['Scoring Mode'])) {
                                examObj.scoringMode = 'direct';
                                examObj.questionCount = null;
                            } else if (summary['Total Questions']) {
                                const q = parseInt(summary['Total Questions'], 10);
                                if (q > 0) {
                                    examObj.scoringMode = 'questions';
                                    examObj.questionCount = q;
                                }
                            }
                            if (summary['Passing Score'] !== undefined) {
                                examObj.passingScore = getNormalizedPassingScore(summary['Passing Score']);
                            } else if (summary['Passing Score (KKM)'] !== undefined) {
                                examObj.passingScore = getNormalizedPassingScore(summary['Passing Score (KKM)']);
                            }
                        }
                        examObj.reportFileName = reportFileName;
                    }
                    examObj = normalizeExamRecord(examObj, folderName);
                }

                exams.push(examObj);
                grades[examObj.id] = examGrades;
            }
        }

        const etag = `"local_${crypto.createHash('sha1').update(fingerprintParts.join('|')).digest('hex').slice(0, 16)}"`;
        const state = normalizeExamsState({
            version: stateVersion,
            participantsRevision: pRev,
            updatedAt: new Date().toISOString(),
            batches: batchesInfo.batches,
            exams,
            grades
        });
        return { state, etag };
    }

    async function writeExamMetaFile(folderPath, examObj, gradesObj) {
        const metaPath = path.join(folderPath, 'exam.json');
        const payload = {
            id: examObj.id,
            title: examObj.title,
            scoringMode: examObj.scoringMode,
            ...(examObj.categoryInputMode ? { categoryInputMode: examObj.categoryInputMode } : {}),
            ...(examObj.requireAllCategoriesPass !== undefined ? { requireAllCategoriesPass: examObj.requireAllCategoriesPass } : {}),
            questionCount: examObj.questionCount,
            ...(examObj.minCorrect !== undefined && examObj.minCorrect !== null ? { minCorrect: examObj.minCorrect } : {}),
            passingScore: examObj.passingScore,
            ...(examObj.categories ? { categories: examObj.categories } : {}),
            ...(examObj.overallPassingCorrect !== undefined && examObj.overallPassingCorrect !== null ? { overallPassingCorrect: examObj.overallPassingCorrect } : {}),
            targetBatches: examObj.targetBatches || [],
            targetUnits: examObj.targetUnits || [],
            createdAt: examObj.createdAt,
            grades: gradesObj || {}
        };
        await writeBufferAtomic(metaPath, Buffer.from(JSON.stringify(payload, null, 2), 'utf8'));
    }

    async function readExamsState({ ifNoneMatch } = {}) {
        const snap = scanExamsSnapshot();
        if (ifNoneMatch && ifNoneMatch === snap.etag) {
            return { notModified: true, etag: snap.etag };
        }
        return { notModified: false, state: snap.state, etag: snap.etag };
    }

    async function readParticipantsWorkbookBuffer(seedFilePath, { ifNoneMatch } = {}) {
        const target = fs.existsSync(workbookPath) ? workbookPath : seedFilePath;
        if (!target || !fs.existsSync(target)) {
            throw createHttpError(404, `Workbook not found: ${workbookPath}`);
        }
        const st = fs.statSync(target);
        const etag = `"wb_${Math.floor(st.mtimeMs)}_${st.size}"`;
        if (ifNoneMatch && ifNoneMatch === etag) {
            return { notModified: true, etag };
        }
        const buffer = fs.readFileSync(target);
        return { notModified: false, buffer, etag };
    }

    async function readParticipantsData(seedFilePath) {
        const wb = await readParticipantsWorkbookBuffer(seedFilePath);
        const participants = parseParticipantsFromWorkbookBuffer(wb.buffer);
        const { participantsRevision: pRev } = syncParticipantsRevisionFromDisk();
        return {
            participants,
            etag: wb.etag,
            participantsRevision: pRev
        };
    }

    async function mutateParticipantsOnDisk(seedFilePath, mutatorFn) {
        return withDiskLock(async () => {
            const currentWb = await readParticipantsWorkbookBuffer(seedFilePath);
            const currentParticipants = parseParticipantsFromWorkbookBuffer(currentWb.buffer);
            const outcome = await mutatorFn(currentParticipants);
            const nextParticipants = sortByRank(outcome.participants || []);
            const nextBuffer = writeParticipantsToWorkbookBuffer(currentWb.buffer, nextParticipants);

            await writeBufferAtomic(workbookPath, nextBuffer);
            lastWorkbookSig = getWorkbookStatSig();
            participantsRevision++;

            const currentSnap = scanExamsSnapshot();
            const nextState = JSON.parse(JSON.stringify(currentSnap.state));
            applyParticipantsSideEffectsToExams(nextState, outcome);
            nextState.participantsRevision = participantsRevision;

            const hasGradeChanges =
                (outcome.gradeMigrations && outcome.gradeMigrations.length > 0) ||
                (outcome.deletedIds && outcome.deletedIds.length > 0) ||
                Boolean(outcome.clearAllGrades) ||
                Boolean(outcome.importedExamGrades && outcome.importedExamId);

            if (outcome.batchesChanged) {
                await writeBatchesFile(nextState.batches);
                stateVersion++;
            }

            if (hasGradeChanges) {
                for (const ex of nextState.exams) {
                    const info = getExamDirectoryInfo(ex.folderName);
                    if (fs.existsSync(info.path)) {
                        await writeExamMetaFile(info.path, ex, nextState.grades[ex.id] || {});
                    }
                }
                stateVersion++;
            }

            const finalSnap = scanExamsSnapshot();
            const wbStat = fs.statSync(workbookPath);
            return {
                participants: nextParticipants,
                etag: `"wb_${Math.floor(wbStat.mtimeMs)}_${wbStat.size}"`,
                examsState: finalSnap.state,
                examsEtag: finalSnap.etag,
                result: outcome.result
            };
        });
    }

    async function replaceParticipants(seedFilePath, rawParticipants, options = {}) {
        return mutateParticipantsOnDisk(seedFilePath, current =>
            buildReplaceParticipantsMutation(current, rawParticipants, options)
        );
    }

    async function patchParticipants(seedFilePath, body) {
        return mutateParticipantsOnDisk(seedFilePath, current =>
            buildPatchParticipantsMutation(current, body)
        );
    }

    async function createExam(payload) {
        return withDiskLock(async () => {
            const snap = scanExamsSnapshot();
            const state = JSON.parse(JSON.stringify(snap.state));
            const outcome = applyCreateExamToState(state, payload);
            if (!outcome.noWrite) {
                const draft = outcome.result.exam;
                const info = getExamDirectoryInfo(draft.folderName);
                fs.mkdirSync(info.path, { recursive: true });
                await writeExamMetaFile(info.path, draft, {});
                stateVersion++;
            }
            const nextSnap = scanExamsSnapshot();
            return { ...outcome.result, examsEtag: nextSnap.etag, state: nextSnap.state };
        });
    }

    async function updateExam(payload) {
        return withDiskLock(async () => {
            const snap = scanExamsSnapshot();
            const state = JSON.parse(JSON.stringify(snap.state));
            const outcome = applyUpdateExamToState(state, payload);
            const prevExam = outcome.prevExam;
            const nextExam = outcome.result.exam;
            const oldInfo = getExamDirectoryInfo(prevExam.folderName);
            const newInfo = getExamDirectoryInfo(nextExam.folderName);

            fs.mkdirSync(examRoot, { recursive: true });
            if (oldInfo.path !== newInfo.path) {
                fs.mkdirSync(path.dirname(newInfo.path), { recursive: true });
                if (fs.existsSync(oldInfo.path)) {
                    if (fs.existsSync(newInfo.path)) {
                        throw createHttpError(409, `Exam folder '${newInfo.name}' already exists.`);
                    }
                    fs.renameSync(oldInfo.path, newInfo.path);
                    cleanupEmptyBatchParent(oldInfo.path);
                } else {
                    fs.mkdirSync(newInfo.path, { recursive: true });
                }
                const oldReportName = `hasil_ujian_${oldInfo.leafName.replace(/\s+/g, '_')}.xlsx`;
                const newReportName = `hasil_ujian_${newInfo.leafName.replace(/\s+/g, '_')}.xlsx`;
                const oldReportPath = path.join(newInfo.path, oldReportName);
                const newReportPath = path.join(newInfo.path, newReportName);
                if (oldReportName !== newReportName && fs.existsSync(oldReportPath)) {
                    if (fs.existsSync(newReportPath)) fs.unlinkSync(newReportPath);
                    fs.renameSync(oldReportPath, newReportPath);
                }
            } else if (!fs.existsSync(newInfo.path)) {
                fs.mkdirSync(newInfo.path, { recursive: true });
            }

            await writeExamMetaFile(newInfo.path, nextExam, outcome.result.grades);
            stateVersion++;
            const hasReport = fs.readdirSync(newInfo.path).some(f => /^hasil_ujian_.*\.xlsx$/i.test(f));
            const nextSnap = scanExamsSnapshot();
            return {
                ...outcome.result,
                hasReport,
                examsEtag: nextSnap.etag,
                state: nextSnap.state
            };
        });
    }

    async function deleteExam({ folderName, id }) {
        return withDiskLock(async () => {
            const snap = scanExamsSnapshot();
            const state = JSON.parse(JSON.stringify(snap.state));
            const outcome = applyDeleteExamToState(state, { folderName, id });
            const targetFolder = outcome.removedExam?.folderName || folderName;
            if (targetFolder) {
                const info = getExamDirectoryInfo(targetFolder);
                if (fs.existsSync(info.path)) {
                    fs.rmSync(info.path, { recursive: true, force: true });
                    cleanupEmptyBatchParent(info.path);
                }
                stateVersion++;
            }
            const nextSnap = scanExamsSnapshot();
            return { ...outcome.result, examsEtag: nextSnap.etag, state: nextSnap.state };
        });
    }

    async function patchExamGrades(payload) {
        return withDiskLock(async () => {
            const snap = scanExamsSnapshot();
            const state = JSON.parse(JSON.stringify(snap.state));
            const outcome = applyPatchExamGradesToState(state, payload);
            const targetExam = outcome.targetExam;
            const info = getExamDirectoryInfo(targetExam.folderName);
            fs.mkdirSync(info.path, { recursive: true });
            await writeExamMetaFile(info.path, targetExam, outcome.result.grades);
            stateVersion++;
            const nextSnap = scanExamsSnapshot();
            return { ...outcome.result, examsEtag: nextSnap.etag, state: nextSnap.state };
        });
    }

    async function updateBatches(payload) {
        return withDiskLock(async () => {
            const snap = scanExamsSnapshot();
            const state = JSON.parse(JSON.stringify(snap.state));
            const outcome = applyUpdateBatchesToState(state, payload);
            await writeBatchesFile(outcome.result.batches);
            stateVersion++;
            const nextSnap = scanExamsSnapshot();
            return { ...outcome.result, examsEtag: nextSnap.etag, state: nextSnap.state };
        });
    }

    async function saveExamReportWorkbook(folderName, fileName, buffer) {
        return withDiskLock(async () => {
            const info = getExamDirectoryInfo(folderName);
            const safeFileName = path.basename(String(fileName || ''));
            if (!/^hasil_ujian_[^<>:"/\\|?*\x00-\x1F]+\.xlsx$/.test(safeFileName)) {
                throw createHttpError(400, 'Invalid Excel report filename.');
            }
            fs.mkdirSync(info.path, { recursive: true });
            await writeBufferAtomic(path.join(info.path, safeFileName), buffer);
            return { saved: true, fileName: safeFileName, folderName: info.name };
        });
    }

    return {
        storageMode: 'local',
        realtimeSync: true,
        isConfigured: () => true,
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
}

module.exports = createLocalDiskStore();
module.exports.createLocalDiskStore = createLocalDiskStore;
