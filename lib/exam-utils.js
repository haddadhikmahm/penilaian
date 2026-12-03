'use strict';

const { sortByRank, createParticipantId } = require('./excel');

function createHttpError(statusCode, message, code) {
    return Object.assign(new Error(message), { statusCode, code });
}

function sanitizeExamFolderName(title) {
    const safe = String(title || '')
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
        .trim()
        .replace(/[. ]+$/g, '');
    if (!safe || safe === '.' || safe === '..') return 'Exam';
    return safe;
}

function formatCleanNumber(num) {
    return Number(Number(num).toFixed(2));
}

function getNormalizedPassingScore(rawValue) {
    const parsed = parseFloat(rawValue);
    return Number.isFinite(parsed)
        ? Math.min(100, Math.max(0, formatCleanNumber(parsed)))
        : 75;
}

function normalizeEntryTestCategories(rawCategories) {
    if (!Array.isArray(rawCategories)) return [];
    const usedIds = new Set();
    let remainingQuestions = 500;

    return rawCategories.map((rawCategory, index) => {
        const requestedQuestions = parseInt(rawCategory?.totalQuestions, 10);
        if (!Number.isInteger(requestedQuestions) || requestedQuestions < 1 || remainingQuestions < 1) return null;

        const totalQuestions = Math.min(requestedQuestions, remainingQuestions);
        remainingQuestions -= totalQuestions;

        const rawId = String(rawCategory?.id || `category_${index + 1}`)
            .replace(/[^A-Za-z0-9_-]/g, '_')
            .slice(0, 80);
        let id = rawId || `category_${index + 1}`;
        let suffix = 2;
        while (usedIds.has(id)) {
            id = `${rawId || `category_${index + 1}`}_${suffix++}`;
        }
        usedIds.add(id);

        const rawMinimum = parseInt(rawCategory?.minCorrect, 10);
        const minCorrect = Number.isInteger(rawMinimum)
            ? Math.min(totalQuestions, Math.max(0, rawMinimum))
            : 0;
        const name = String(rawCategory?.name || '').trim().slice(0, 80) || `Category ${index + 1}`;
        return { id, name, totalQuestions, minCorrect };
    }).filter(Boolean);
}

function normalizeExamRecord(rawExam, fallbackTitle = 'Exam') {
    const title = String(rawExam?.title || fallbackTitle || 'Exam').trim() || 'Exam';
    const folderName = sanitizeExamFolderName(rawExam?.folderName || title);
    const scoringMode = rawExam?.scoringMode === 'direct'
        ? 'direct'
        : (rawExam?.scoringMode === 'entryTest' ? 'entryTest' : 'questions');
    const categories = scoringMode === 'entryTest'
        ? normalizeEntryTestCategories(rawExam?.categories)
        : [];
    const categoryQuestionCount = categories.reduce((sum, category) => sum + category.totalQuestions, 0);
    const questionCount = scoringMode === 'direct'
        ? null
        : (scoringMode === 'entryTest'
            ? categoryQuestionCount
            : Math.min(500, Math.max(1, parseInt(rawExam?.questionCount, 10) || 44)));
    const overallPassingCorrect = scoringMode === 'entryTest'
        ? categories.reduce((sum, category) => sum + category.minCorrect, 0)
        : null;
    const passingScore = scoringMode === 'entryTest'
        ? (categoryQuestionCount > 0
            ? getNormalizedPassingScore((overallPassingCorrect / categoryQuestionCount) * 100)
            : 0)
        : getNormalizedPassingScore(rawExam?.passingScore);
    const id = String(rawExam?.id || `exam_dir_${encodeURIComponent(folderName).replace(/'/g, '%27')}`);
    const createdAt = rawExam?.createdAt ? String(rawExam.createdAt) : new Date().toISOString();
    const normalized = {
        id,
        title,
        folderName,
        scoringMode,
        questionCount,
        passingScore,
        createdAt
    };
    if (scoringMode === 'entryTest') {
        normalized.categories = categories;
        normalized.overallPassingCorrect = overallPassingCorrect;
    }
    if (rawExam?.reportFileName) {
        normalized.reportFileName = String(rawExam.reportFileName);
    }
    return normalized;
}

function normalizeGradeValue(rawRecord, exam) {
    if (!rawRecord || typeof rawRecord !== 'object') return null;
    const mode = exam?.scoringMode === 'direct'
        ? 'direct'
        : (exam?.scoringMode === 'entryTest' ? 'entryTest' : 'questions');
    if (mode === 'direct') {
        const val = rawRecord.directScore;
        if (val === null || val === undefined || val === '') {
            return { directScore: null };
        }
        const parsed = parseFloat(val);
        if (!Number.isFinite(parsed)) return { directScore: null };
        return { directScore: Math.min(100, Math.max(0, formatCleanNumber(parsed))) };
    }
    if (mode === 'entryTest') {
        const rawCounts = rawRecord.categoryCorrectCounts && typeof rawRecord.categoryCorrectCounts === 'object'
            ? rawRecord.categoryCorrectCounts
            : {};
        const categoryCorrectCounts = {};
        (exam.categories || []).forEach(category => {
            const rawValue = rawCounts[category.id];
            const parsed = rawValue === null || rawValue === undefined || rawValue === ''
                ? null
                : Number(rawValue);
            categoryCorrectCounts[category.id] = Number.isInteger(parsed)
                ? Math.min(category.totalQuestions, Math.max(0, parsed))
                : null;
        });
        return { categoryCorrectCounts };
    }
    const val = rawRecord.correctCount;
    if (val === null || val === undefined || val === '') {
        return { correctCount: null };
    }
    const maxQ = Math.max(1, parseInt(exam?.questionCount, 10) || 44);
    const parsed = parseFloat(val);
    if (!Number.isFinite(parsed)) return { correctCount: null };
    return { correctCount: Math.min(maxQ, Math.max(0, formatCleanNumber(parsed))) };
}

function normalizeExamsState(raw) {
    const state = raw && typeof raw === 'object' ? raw : {};
    const exams = Array.isArray(state.exams)
        ? state.exams.map(ex => normalizeExamRecord(ex))
        : [];
    const examById = new Map(exams.map(ex => [ex.id, ex]));
    const rawGrades = state.grades && typeof state.grades === 'object' ? state.grades : {};
    const grades = {};

    for (const exam of exams) {
        const gMap = rawGrades[exam.id];
        const cleanMap = {};
        if (gMap && typeof gMap === 'object') {
            for (const [pid, rec] of Object.entries(gMap)) {
                const cleanRec = normalizeGradeValue(rec, exam);
                if (cleanRec) cleanMap[pid] = cleanRec;
            }
        }
        grades[exam.id] = cleanMap;
    }

    for (const key of Object.keys(grades)) {
        if (!examById.has(key)) delete grades[key];
    }

    return {
        version: Math.max(1, parseInt(state.version, 10) || 1),
        participantsRevision: Math.max(1, parseInt(state.participantsRevision, 10) || 1),
        updatedAt: state.updatedAt ? String(state.updatedAt) : new Date().toISOString(),
        exams,
        grades
    };
}

function convertGradesForExamUpdate(prevExam, nextExam, currentGradesMap) {
    const prevMode = prevExam?.scoringMode === 'direct'
        ? 'direct'
        : (prevExam?.scoringMode === 'entryTest' ? 'entryTest' : 'questions');
    const nextMode = nextExam.scoringMode === 'direct'
        ? 'direct'
        : (nextExam.scoringMode === 'entryTest' ? 'entryTest' : 'questions');
    const prevQ = Math.max(1, parseInt(prevExam?.questionCount, 10) || 44);
    const nextQ = Math.max(1, parseInt(nextExam.questionCount, 10) || 44);
    const converted = {};

    for (const [pid, rec] of Object.entries(currentGradesMap || {})) {
        if (!rec || typeof rec !== 'object') continue;
        if (nextMode === 'entryTest') {
            converted[pid] = prevMode === 'entryTest'
                ? normalizeGradeValue(rec, nextExam)
                : { categoryCorrectCounts: Object.fromEntries((nextExam.categories || []).map(category => [category.id, null])) };
            continue;
        }
        if (prevMode === 'entryTest') {
            converted[pid] = nextMode === 'direct'
                ? { directScore: null }
                : { correctCount: null };
            continue;
        }
        if (nextMode === 'direct') {
            if (prevMode === 'questions') {
                if (rec.correctCount !== null && rec.correctCount !== undefined && rec.correctCount !== '') {
                    const correct = Math.min(prevQ, Math.max(0, parseFloat(rec.correctCount) || 0));
                    converted[pid] = { directScore: formatCleanNumber((correct / prevQ) * 100) };
                } else {
                    converted[pid] = { directScore: null };
                }
            } else {
                converted[pid] = normalizeGradeValue(rec, nextExam);
            }
        } else {
            if (prevMode === 'direct') {
                if (rec.directScore !== null && rec.directScore !== undefined && rec.directScore !== '') {
                    const score = Math.min(100, Math.max(0, parseFloat(rec.directScore) || 0));
                    converted[pid] = { correctCount: Math.min(nextQ, Math.max(0, Math.round((score / 100) * nextQ))) };
                } else {
                    converted[pid] = { correctCount: null };
                }
            } else if (rec.correctCount !== null && rec.correctCount !== undefined && rec.correctCount !== '') {
                const c = Math.min(nextQ, Math.max(0, parseFloat(rec.correctCount) || 0));
                converted[pid] = { correctCount: formatCleanNumber(c) };
            } else {
                converted[pid] = { correctCount: null };
            }
        }
    }

    return converted;
}

function normalizeParticipantInput(raw, fallbackOrder = 0) {
    return {
        id: String(raw?.id || '').trim(),
        nrp: String(raw?.nrp || '').trim(),
        rank: String(raw?.rank || '').trim(),
        name: String(raw?.name || '').trim(),
        position: String(raw?.position || '').trim(),
        unit: String(raw?.unit || '').trim(),
        originalOrder: typeof raw?.originalOrder === 'number' ? raw.originalOrder : fallbackOrder
    };
}

function buildReplaceParticipantsMutation(currentParticipants, rawParticipants, options = {}) {
    if (!Array.isArray(rawParticipants)) {
        throw createHttpError(400, 'Participant data must be a JSON array.');
    }
    const existingByNrp = new Map(
        currentParticipants
            .map(p => [String(p.nrp || '').trim(), p.id])
            .filter(([nrp]) => Boolean(nrp))
    );
    const usedIds = new Set();
    const gradeMigrations = [];
    const nextParticipants = [];

    rawParticipants.forEach((raw, index) => {
        const norm = normalizeParticipantInput(raw, index);
        if (!norm.name) return;
        let id = createParticipantId(norm.nrp, index + 1);
        if (usedIds.has(id)) id = `${id}_${index + 1}`;
        usedIds.add(id);

        const prevId = norm.nrp ? existingByNrp.get(norm.nrp) : null;
        if (prevId && prevId !== id) {
            gradeMigrations.push({ fromId: prevId, toId: id });
        }

        nextParticipants.push({
            ...norm,
            id,
            originalOrder: index
        });
    });

    return {
        participants: sortByRank(nextParticipants),
        gradeMigrations,
        clearAllGrades: Boolean(options.clearAllGrades),
        importedExamId: options.examId || null,
        importedExamGrades: options.examGrades || null,
        result: { count: nextParticipants.length }
    };
}

function buildPatchParticipantsMutation(currentParticipants, body) {
    const action = String(body?.action || '').trim();
    if (action === 'upsert') {
        const rawP = body?.participant;
        const previousId = body?.previousId ? String(body.previousId).trim() : '';
        const norm = normalizeParticipantInput(rawP);
        if (!norm.name || !norm.nrp || !norm.rank) {
            throw createHttpError(400, 'Military Rank, Personnel ID, and Full Name are required.');
        }

        const duplicate = currentParticipants.find(p =>
            String(p.nrp || '').trim() === norm.nrp &&
            p.id !== (previousId || norm.id)
        );
        if (duplicate) {
            throw createHttpError(409, `Personnel ID ${norm.nrp} is already registered.`);
        }

        const targetIdx = previousId
            ? currentParticipants.findIndex(p => p.id === previousId)
            : currentParticipants.findIndex(p => p.id === norm.id);

        if (previousId && targetIdx === -1) {
            throw createHttpError(404, 'Participant was deleted or modified on another device.');
        }

        const nextList = [...currentParticipants];
        const gradeMigrations = [];
        if (targetIdx > -1) {
            const existing = nextList[targetIdx];
            const newId = createParticipantId(norm.nrp, existing.originalOrder + 1);
            if (existing.id !== newId) {
                gradeMigrations.push({ fromId: existing.id, toId: newId });
            }
            nextList[targetIdx] = {
                ...existing,
                id: newId,
                nrp: norm.nrp,
                rank: norm.rank,
                name: norm.name,
                position: norm.position,
                unit: norm.unit
            };
        } else {
            const newId = createParticipantId(norm.nrp, nextList.length + 1);
            nextList.push({
                id: newId,
                nrp: norm.nrp,
                rank: norm.rank,
                name: norm.name,
                position: norm.position,
                unit: norm.unit,
                originalOrder: nextList.length
            });
        }

        return {
            participants: sortByRank(nextList),
            gradeMigrations,
            result: { action: 'upsert', nrp: norm.nrp }
        };
    }

    if (action === 'delete') {
        const targetId = String(body?.id || '').trim();
        if (!targetId) throw createHttpError(400, 'Participant ID is required.');
        const nextList = currentParticipants.filter(p => p.id !== targetId);
        return {
            participants: sortByRank(nextList),
            deletedIds: [targetId],
            result: { action: 'delete', deletedId: targetId }
        };
    }

    if (action === 'merge') {
        const incoming = Array.isArray(body?.participants) ? body.participants : null;
        if (!incoming) throw createHttpError(400, 'Participant array is required for merge.');
        const existingNrps = new Set(
            currentParticipants.map(p => String(p.nrp || '').trim()).filter(Boolean)
        );
        const usedIds = new Set(currentParticipants.map(p => p.id));
        const nextList = [...currentParticipants];
        let addedCount = 0;
        let skippedDuplicates = 0;

        incoming.forEach((raw, idx) => {
            const norm = normalizeParticipantInput(raw, currentParticipants.length + idx);
            if (!norm.name) return;
            if (norm.nrp && existingNrps.has(norm.nrp)) {
                skippedDuplicates++;
                return;
            }
            if (norm.nrp) existingNrps.add(norm.nrp);
            let id = createParticipantId(norm.nrp, nextList.length + 1);
            if (usedIds.has(id)) id = `${id}_${nextList.length + 1}`;
            usedIds.add(id);
            nextList.push({
                ...norm,
                id,
                originalOrder: nextList.length
            });
            addedCount++;
        });

        return {
            participants: sortByRank(nextList),
            importedExamId: body?.examId || null,
            importedExamGrades: body?.examGrades || null,
            result: { action: 'merge', addedCount, skippedDuplicates }
        };
    }

    throw createHttpError(400, 'Unsupported participant patch action.');
}

function applyParticipantsSideEffectsToExams(state, outcome) {
    state.participantsRevision = (parseInt(state.participantsRevision, 10) || 1) + 1;

    const migrations = Array.isArray(outcome?.gradeMigrations) ? outcome.gradeMigrations : [];
    for (const { fromId, toId } of migrations) {
        if (!fromId || !toId || fromId === toId) continue;
        for (const examGrades of Object.values(state.grades)) {
            if (!examGrades || !Object.prototype.hasOwnProperty.call(examGrades, fromId)) continue;
            if (!Object.prototype.hasOwnProperty.call(examGrades, toId)) {
                examGrades[toId] = examGrades[fromId];
            }
            delete examGrades[fromId];
        }
    }

    const deletedIds = Array.isArray(outcome?.deletedIds) ? outcome.deletedIds : [];
    for (const delId of deletedIds) {
        for (const examGrades of Object.values(state.grades)) {
            if (examGrades && Object.prototype.hasOwnProperty.call(examGrades, delId)) {
                delete examGrades[delId];
            }
        }
    }

    if (outcome?.clearAllGrades) {
        for (const examId of Object.keys(state.grades)) {
            state.grades[examId] = {};
        }
    }

    if (outcome?.importedExamGrades && outcome?.importedExamId) {
        const targetExam = state.exams.find(ex => ex.id === outcome.importedExamId);
        if (targetExam) {
            if (!state.grades[targetExam.id]) state.grades[targetExam.id] = {};
            for (const [pid, rec] of Object.entries(outcome.importedExamGrades)) {
                const cleanRec = normalizeGradeValue(rec, targetExam);
                if (cleanRec) state.grades[targetExam.id][pid] = cleanRec;
            }
        }
    }

    return { state };
}

function applyCreateExamToState(state, payload) {
    const folderName = sanitizeExamFolderName(payload?.folderName || payload?.title || 'Exam');
    const draft = normalizeExamRecord({ ...payload, folderName }, folderName);

    const existingById = state.exams.find(ex => ex.id === draft.id);
    if (existingById) {
        return { noWrite: true, result: { folderName: existingById.folderName, id: existingById.id, exam: existingById } };
    }
    const duplicateFolder = state.exams.find(
        ex => ex.folderName.toLowerCase() === draft.folderName.toLowerCase()
    );
    if (duplicateFolder) {
        throw createHttpError(409, `Exam folder '${draft.folderName}' already exists.`);
    }
    state.exams.push(draft);
    state.grades[draft.id] = {};
    return {
        state,
        result: { folderName: draft.folderName, id: draft.id, exam: draft }
    };
}

function applyUpdateExamToState(state, payload) {
    const oldFolderName = sanitizeExamFolderName(payload?.oldFolderName || '');
    const newFolderName = sanitizeExamFolderName(payload?.newFolderName || payload?.title || oldFolderName);
    const examId = payload?.id ? String(payload.id) : '';

    let idx = examId ? state.exams.findIndex(ex => ex.id === examId) : -1;
    if (idx === -1 && oldFolderName) {
        idx = state.exams.findIndex(ex => ex.folderName.toLowerCase() === oldFolderName.toLowerCase());
    }
    if (idx === -1) {
        throw createHttpError(404, 'Exam no longer exists (it may have been deleted on another device).', 'EXAM_NOT_FOUND');
    }

    const prevExam = state.exams[idx];
    const duplicateFolder = state.exams.find(
        (ex, i) => i !== idx && ex.folderName.toLowerCase() === newFolderName.toLowerCase()
    );
    if (duplicateFolder) {
        throw createHttpError(409, `Exam folder '${newFolderName}' already exists.`);
    }

    const nextExam = normalizeExamRecord({
        ...prevExam,
        ...payload,
        id: prevExam.id,
        folderName: newFolderName
    }, newFolderName);

    const prevMode = prevExam.scoringMode === 'direct'
        ? 'direct'
        : (prevExam.scoringMode === 'entryTest' ? 'entryTest' : 'questions');
    const nextMode = nextExam.scoringMode === 'direct'
        ? 'direct'
        : (nextExam.scoringMode === 'entryTest' ? 'entryTest' : 'questions');
    const categoriesChanged = nextMode === 'entryTest' &&
        JSON.stringify(prevExam.categories || []) !== JSON.stringify(nextExam.categories || []);
    const modeOrQuestionsChanged = prevMode !== nextMode ||
        prevExam.questionCount !== nextExam.questionCount ||
        categoriesChanged;

    const currentServerGrades = state.grades[prevExam.id] || {};
    if (modeOrQuestionsChanged) {
        state.grades[prevExam.id] = convertGradesForExamUpdate(prevExam, nextExam, currentServerGrades);
    }

    state.exams[idx] = nextExam;

    return {
        state,
        prevExam,
        result: {
            folderName: nextExam.folderName,
            hasReport: Boolean(nextExam.reportFileName),
            exam: nextExam,
            grades: state.grades[prevExam.id] || {}
        }
    };
}

function applyDeleteExamToState(state, { folderName, id }) {
    const safeFolder = folderName ? sanitizeExamFolderName(folderName) : '';
    const targetId = id ? String(id) : '';
    const idx = state.exams.findIndex(ex =>
        (targetId && ex.id === targetId) ||
        (safeFolder && ex.folderName.toLowerCase() === safeFolder.toLowerCase())
    );
    if (idx === -1) {
        return { noWrite: true, removedExam: null, result: { deleted: true, folderName: safeFolder } };
    }
    const removedExam = state.exams[idx];
    state.exams.splice(idx, 1);
    delete state.grades[removedExam.id];
    return {
        state,
        removedExam,
        result: { deleted: true, folderName: removedExam.folderName, id: removedExam.id }
    };
}

function applyPatchExamGradesToState(state, payload) {
    const examId = String(payload?.examId || payload?.exam?.id || '').trim();
    const folderName = payload?.folderName ? sanitizeExamFolderName(payload.folderName) : '';
    const clientMode = payload?.exam?.scoringMode
        ? (['direct', 'entryTest'].includes(payload.exam.scoringMode) ? payload.exam.scoringMode : 'questions')
        : null;
    const changes = payload?.changes && typeof payload.changes === 'object' ? payload.changes : null;
    const fullGrades = payload?.grades && typeof payload.grades === 'object' ? payload.grades : null;

    if (!examId && !folderName) {
        throw createHttpError(400, 'Exam identifier is required.');
    }

    const targetExam = state.exams.find(ex =>
        (examId && ex.id === examId) ||
        (folderName && ex.folderName.toLowerCase() === folderName.toLowerCase())
    );
    if (!targetExam) {
        throw createHttpError(404, 'Exam was deleted on another device.', 'EXAM_NOT_FOUND');
    }
    if (clientMode && clientMode !== targetExam.scoringMode) {
        throw createHttpError(
            409,
            'Exam scoring mode was changed on another device. Syncing latest settings.',
            'EXAM_MODE_CHANGED'
        );
    }

    if (!state.grades[targetExam.id]) state.grades[targetExam.id] = {};
    const targetGrades = state.grades[targetExam.id];

    const sourceMap = changes || fullGrades || {};
    for (const [pid, rec] of Object.entries(sourceMap)) {
        if (!pid) continue;
        if (rec === null) {
            if (targetExam.scoringMode === 'direct') {
                targetGrades[pid] = { directScore: null };
            } else if (targetExam.scoringMode === 'entryTest') {
                targetGrades[pid] = {
                    categoryCorrectCounts: Object.fromEntries((targetExam.categories || []).map(category => [category.id, null]))
                };
            } else {
                targetGrades[pid] = { correctCount: null };
            }
        } else {
            const clean = normalizeGradeValue(rec, targetExam);
            if (clean) targetGrades[pid] = clean;
        }
    }

    return {
        state,
        targetExam,
        result: {
            saved: true,
            examId: targetExam.id,
            grades: targetGrades
        }
    };
}

module.exports = {
    createHttpError,
    sanitizeExamFolderName,
    formatCleanNumber,
    getNormalizedPassingScore,
    normalizeExamRecord,
    normalizeGradeValue,
    normalizeExamsState,
    convertGradesForExamUpdate,
    normalizeParticipantInput,
    buildReplaceParticipantsMutation,
    buildPatchParticipantsMutation,
    applyParticipantsSideEffectsToExams,
    applyCreateExamToState,
    applyUpdateExamToState,
    applyDeleteExamToState,
    applyPatchExamGradesToState
};
