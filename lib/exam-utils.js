'use strict';

const { sortByRank, createParticipantId } = require('./excel');

function createHttpError(statusCode, message, code) {
    return Object.assign(new Error(message), { statusCode, code });
}

function sanitizeExamFolderSegment(segment) {
    const safe = String(segment || '')
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
        .trim()
        .replace(/[. ]+$/g, '');
    if (!safe || safe === '.' || safe === '..') return '';
    return safe;
}

function sanitizeExamFolderName(title) {
    const rawParts = String(title || '').split(/[\\/]+/);
    const cleanParts = [];
    for (const part of rawParts) {
        const clean = sanitizeExamFolderSegment(part);
        if (clean) cleanParts.push(clean);
    }
    if (cleanParts.length === 0) return 'Exam';
    if (cleanParts.length > 2) {
        return `${cleanParts[0]}/${cleanParts.slice(1).join(' ')}`;
    }
    return cleanParts.join('/');
}

function formatBatchFolderSegment(batchName) {
    const raw = String(batchName || '').trim();
    if (!raw) return '';
    const stripped = raw.replace(/^batch[\s_-]*/i, '').trim();
    return sanitizeExamFolderSegment(`Batch ${stripped || raw}`) || 'Batch';
}

function getExamBatchFolderName(exam, batches) {
    const scope = getEffectiveExamBatchScope(exam, batches);
    if (scope.allBatches || scope.keys.size === 0) {
        if (Array.isArray(batches) && batches.length === 1 && batches[0]?.name) {
            return formatBatchFolderSegment(batches[0].name);
        }
        return '';
    }
    const labels = Array.from(scope.keys).map(k => {
        if (k === '__unassigned__') return 'Unassigned Batch';
        return formatBatchFolderSegment(scope.labelsByKey.get(k) || k);
    }).filter(Boolean);
    if (labels.length === 0) return '';
    labels.sort((a, b) => a.localeCompare(b, 'id', { numeric: true, sensitivity: 'base' }));
    return sanitizeExamFolderSegment(labels.join(' & ')) || '';
}

function formatCleanNumber(num) {
    return Number(Number(num).toFixed(2));
}

const CATEGORY_SCORING_MODES = new Set(['category', 'entryTest', 'englishTest', 'finalTest']);

function isCategoryScoringMode(mode) {
    return CATEGORY_SCORING_MODES.has(mode);
}

function normalizeScoringMode(rawMode) {
    if (rawMode === 'direct') return 'direct';
    if (CATEGORY_SCORING_MODES.has(rawMode)) return rawMode;
    return 'questions';
}

function getNormalizedPassingScore(rawValue, allowNull = false) {
    if (allowNull && (rawValue === null || rawValue === undefined || String(rawValue).trim() === '')) {
        return null;
    }
    const parsed = parseFloat(rawValue);
    return Number.isFinite(parsed)
        ? Math.min(100, Math.max(0, formatCleanNumber(parsed)))
        : 75;
}

function normalizeStringList(rawList) {
    const items = Array.isArray(rawList)
        ? rawList
        : (typeof rawList === 'string' && rawList.trim() ? [rawList] : null);
    if (!items) return [];
    const seen = new Set();
    const out = [];
    for (const item of items) {
        const val = String(item || '').trim().slice(0, 80);
        if (!val) continue;
        const lower = val.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        out.push(val);
    }
    return out;
}

function normalizeBatches(rawBatches) {
    if (!Array.isArray(rawBatches)) return [];
    const usedIds = new Set();
    const usedNames = new Set();
    const usedUnits = new Set();
    const out = [];

    rawBatches.forEach((rawBatch, index) => {
        const name = String(rawBatch?.name || '').trim().slice(0, 80);
        if (!name) return;
        const nameLower = name.toLowerCase();
        if (usedNames.has(nameLower)) return;
        usedNames.add(nameLower);

        const rawId = String(rawBatch?.id || `batch_${index + 1}`)
            .replace(/[^A-Za-z0-9_-]/g, '_')
            .slice(0, 80);
        let id = rawId || `batch_${index + 1}`;
        let suffix = 2;
        while (usedIds.has(id)) {
            id = `${rawId || `batch_${index + 1}`}_${suffix++}`;
        }
        usedIds.add(id);

        const units = [];
        for (const unit of normalizeStringList(rawBatch?.units)) {
            const unitLower = unit.toLowerCase();
            if (usedUnits.has(unitLower)) continue;
            usedUnits.add(unitLower);
            units.push(unit);
            if (units.length >= 2) break;
        }

        out.push({ id, name, units });
    });

    return out;
}

function normalizeEntryTestCategories(rawCategories, categoryInputMode = 'questions', allowNullPassing = false) {
    if (!Array.isArray(rawCategories)) return [];
    const usedIds = new Set();
    const isDirectCat = categoryInputMode === 'direct';
    let remainingQuestions = 500;

    return rawCategories.map((rawCategory, index) => {
        const rawId = String(rawCategory?.id || `category_${index + 1}`)
            .replace(/[^A-Za-z0-9_-]/g, '_')
            .slice(0, 80);
        let id = rawId || `category_${index + 1}`;
        let suffix = 2;
        while (usedIds.has(id)) {
            id = `${rawId || `category_${index + 1}`}_${suffix++}`;
        }
        usedIds.add(id);

        const name = String(rawCategory?.name || '').trim().slice(0, 80) || `Category ${index + 1}`;

        if (isDirectCat) {
            const hasExplicit = rawCategory?.passingScore !== undefined;
            const passingScore = hasExplicit
                ? getNormalizedPassingScore(rawCategory.passingScore, allowNullPassing)
                : (allowNullPassing ? null : 75);
            return { id, name, passingScore };
        }

        const requestedQuestions = parseInt(rawCategory?.totalQuestions, 10);
        if (!Number.isInteger(requestedQuestions) || requestedQuestions < 1 || remainingQuestions < 1) return null;

        const totalQuestions = Math.min(requestedQuestions, remainingQuestions);
        remainingQuestions -= totalQuestions;

        const rawMinimum = parseInt(rawCategory?.minCorrect, 10);
        const minCorrect = Number.isInteger(rawMinimum)
            ? Math.min(totalQuestions, Math.max(0, rawMinimum))
            : 0;
        return { id, name, totalQuestions, minCorrect };
    }).filter(Boolean);
}

function normalizeExamRecord(rawExam, fallbackTitle = 'Exam') {
    const title = String(rawExam?.title || fallbackTitle || 'Exam').trim() || 'Exam';
    const folderName = sanitizeExamFolderName(rawExam?.folderName || title);
    const scoringMode = normalizeScoringMode(rawExam?.scoringMode);
    const isCatMode = isCategoryScoringMode(scoringMode);
    const categoryInputMode = isCatMode && rawExam?.categoryInputMode === 'direct' ? 'direct' : 'questions';
    const requireAllCategoriesPass = isCatMode
        ? (rawExam?.requireAllCategoriesPass !== undefined && rawExam?.requireAllCategoriesPass !== null
            ? Boolean(rawExam.requireAllCategoriesPass)
            : scoringMode === 'entryTest')
        : false;
    const hasExplicitPassingProp = Boolean(rawExam && Object.prototype.hasOwnProperty.call(rawExam, 'passingScore'));
    const hasNullPassing = hasExplicitPassingProp && (rawExam.passingScore === null || rawExam.passingScore === '');
    const categories = isCatMode
        ? normalizeEntryTestCategories(rawExam?.categories, categoryInputMode, !requireAllCategoriesPass && hasNullPassing)
        : [];
    const categoryQuestionCount = categoryInputMode === 'questions'
        ? categories.reduce((sum, category) => sum + (parseInt(category.totalQuestions, 10) || 0), 0)
        : 0;
    const questionCount = scoringMode === 'direct' || (isCatMode && categoryInputMode === 'direct')
        ? null
        : (isCatMode
            ? categoryQuestionCount
            : Math.min(500, Math.max(1, parseInt(rawExam?.questionCount, 10) || 44)));
    const rawMinCorrect = scoringMode === 'questions' && rawExam?.minCorrect !== undefined && rawExam?.minCorrect !== null
        ? parseInt(rawExam.minCorrect, 10)
        : NaN;
    const minCorrect = scoringMode === 'questions' && Number.isInteger(rawMinCorrect)
        ? Math.min(questionCount, Math.max(0, rawMinCorrect))
        : null;
    const overallPassingCorrect = isCatMode && categoryInputMode === 'questions'
        ? categories.reduce((sum, category) => sum + (parseInt(category.minCorrect, 10) || 0), 0)
        : null;

    let passingScore;
    if (isCatMode) {
        const defaultCatPassing = categoryInputMode === 'direct'
            ? (categories.length > 0
                ? formatCleanNumber(categories.reduce((sum, c) => sum + (typeof c.passingScore === 'number' ? c.passingScore : 75), 0) / categories.length)
                : 75)
            : (categoryQuestionCount > 0 ? getNormalizedPassingScore((overallPassingCorrect / categoryQuestionCount) * 100) : 0);
        if (!requireAllCategoriesPass) {
            passingScore = hasExplicitPassingProp
                ? getNormalizedPassingScore(rawExam.passingScore, true)
                : defaultCatPassing;
        } else {
            passingScore = (hasNullPassing && overallPassingCorrect === 0) ? null : defaultCatPassing;
        }
    } else if (scoringMode === 'questions' && minCorrect !== null && questionCount > 0) {
        passingScore = getNormalizedPassingScore((minCorrect / questionCount) * 100);
    } else {
        passingScore = hasExplicitPassingProp
            ? getNormalizedPassingScore(rawExam.passingScore, true)
            : 75;
    }

    const id = String(rawExam?.id || `exam_dir_${encodeURIComponent(folderName).replace(/'/g, '%27')}`);
    const createdAt = rawExam?.createdAt ? String(rawExam.createdAt) : new Date().toISOString();
    const targetBatches = normalizeStringList(rawExam?.targetBatches);
    const targetUnits = normalizeStringList(rawExam?.targetUnits);
    const normalized = {
        id,
        title,
        folderName,
        scoringMode,
        questionCount,
        ...(minCorrect !== null ? { minCorrect } : {}),
        passingScore,
        targetBatches,
        targetUnits,
        createdAt
    };
    if (isCatMode) {
        normalized.categories = categories;
        normalized.categoryInputMode = categoryInputMode;
        normalized.requireAllCategoriesPass = requireAllCategoriesPass;
        if (overallPassingCorrect !== null) {
            normalized.overallPassingCorrect = overallPassingCorrect;
        }
    }
    if (rawExam?.reportFileName) {
        normalized.reportFileName = String(rawExam.reportFileName);
    }
    return normalized;
}

function normalizeGradeValue(rawRecord, exam) {
    if (!rawRecord || typeof rawRecord !== 'object') return null;
    const mode = normalizeScoringMode(exam?.scoringMode);
    if (mode === 'direct') {
        const val = rawRecord.directScore;
        if (val === null || val === undefined || val === '') {
            return { directScore: null };
        }
        const parsed = parseFloat(val);
        if (!Number.isFinite(parsed)) return { directScore: null };
        return { directScore: Math.min(100, Math.max(0, formatCleanNumber(parsed))) };
    }
    if (isCategoryScoringMode(mode)) {
        const isDirectCat = exam?.categoryInputMode === 'direct';
        const rawCounts = rawRecord.categoryCorrectCounts && typeof rawRecord.categoryCorrectCounts === 'object'
            ? rawRecord.categoryCorrectCounts
            : {};
        const categoryCorrectCounts = {};
        (exam.categories || []).forEach(category => {
            const rawValue = rawCounts[category.id];
            const parsed = rawValue === null || rawValue === undefined || rawValue === ''
                ? null
                : Number(rawValue);
            if (isDirectCat) {
                categoryCorrectCounts[category.id] = parsed !== null && Number.isFinite(parsed)
                    ? Math.min(100, Math.max(0, formatCleanNumber(parsed)))
                    : null;
            } else {
                categoryCorrectCounts[category.id] = Number.isInteger(parsed)
                    ? Math.min(category.totalQuestions, Math.max(0, parsed))
                    : null;
            }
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
        batches: normalizeBatches(state.batches),
        exams,
        grades
    };
}

function convertGradesForExamUpdate(prevExam, nextExam, currentGradesMap) {
    const prevMode = normalizeScoringMode(prevExam?.scoringMode);
    const nextMode = normalizeScoringMode(nextExam.scoringMode);
    const prevIsCat = isCategoryScoringMode(prevMode);
    const nextIsCat = isCategoryScoringMode(nextMode);
    const sameCatInputFormat = prevIsCat && nextIsCat &&
        (prevExam?.categoryInputMode === 'direct' ? 'direct' : 'questions') ===
        (nextExam?.categoryInputMode === 'direct' ? 'direct' : 'questions');
    const prevQ = Math.max(1, parseInt(prevExam?.questionCount, 10) || 44);
    const nextQ = Math.max(1, parseInt(nextExam.questionCount, 10) || 44);
    const converted = {};

    for (const [pid, rec] of Object.entries(currentGradesMap || {})) {
        if (!rec || typeof rec !== 'object') continue;
        if (nextIsCat) {
            converted[pid] = sameCatInputFormat
                ? normalizeGradeValue(rec, nextExam)
                : { categoryCorrectCounts: Object.fromEntries((nextExam.categories || []).map(category => [category.id, null])) };
            continue;
        }
        if (prevIsCat) {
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
        batch: String(raw?.batch || '').trim(),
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
        if (!norm.name || !norm.rank) {
            throw createHttpError(400, 'Military Rank and Full Name are required.');
        }

        const duplicate = norm.nrp
            ? currentParticipants.find(p =>
                String(p.nrp || '').trim() === norm.nrp &&
                p.id !== (previousId || norm.id)
            )
            : null;
        if (duplicate) {
            throw createHttpError(409, `Personnel ID ${norm.nrp} is already registered.`);
        }

        const targetIdx = previousId
            ? currentParticipants.findIndex(p => p.id === previousId)
            : (norm.nrp
                ? currentParticipants.findIndex(p => p.id === createParticipantId(norm.nrp, 1))
                : currentParticipants.findIndex(p => p.id === norm.id));

        if (previousId && targetIdx === -1) {
            throw createHttpError(404, 'Participant was deleted or modified on another device.');
        }

        const nextList = [...currentParticipants];
        const gradeMigrations = [];
        if (targetIdx > -1) {
            const existing = nextList[targetIdx];
            const newId = norm.nrp
                ? createParticipantId(norm.nrp, existing.originalOrder + 1)
                : existing.id;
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
                batch: norm.batch,
                unit: norm.unit
            };
        } else {
            const newId = createParticipantId(norm.nrp, nextList.length + 2);
            nextList.push({
                id: newId,
                nrp: norm.nrp,
                rank: norm.rank,
                name: norm.name,
                position: norm.position,
                batch: norm.batch,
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

    if (action === 'bulk_update') {
        const rawIds = Array.isArray(body?.ids) ? body.ids : [];
        const idSet = new Set(rawIds.map(id => String(id || '').trim()).filter(Boolean));
        if (idSet.size === 0) {
            throw createHttpError(400, 'At least one participant ID is required for bulk update.');
        }
        const updates = body?.updates && typeof body.updates === 'object' ? body.updates : {};
        const hasBatch = Object.prototype.hasOwnProperty.call(updates, 'batch');
        const hasUnit = Object.prototype.hasOwnProperty.call(updates, 'unit');
        const hasRank = Object.prototype.hasOwnProperty.call(updates, 'rank');
        const hasPosition = Object.prototype.hasOwnProperty.call(updates, 'position');
        if (!hasBatch && !hasUnit && !hasRank && !hasPosition) {
            throw createHttpError(400, 'No participant fields specified to update.');
        }

        let updatedCount = 0;
        const nextList = currentParticipants.map(p => {
            if (!idSet.has(p.id)) return p;
            updatedCount++;
            return {
                ...p,
                ...(hasBatch ? { batch: String(updates.batch ?? '').trim() } : {}),
                ...(hasUnit ? { unit: String(updates.unit ?? '').trim() } : {}),
                ...(hasRank && String(updates.rank ?? '').trim() ? { rank: String(updates.rank ?? '').trim() } : {}),
                ...(hasPosition ? { position: String(updates.position ?? '').trim() } : {})
            };
        });

        return {
            participants: sortByRank(nextList),
            result: { action: 'bulk_update', updatedCount }
        };
    }

    if (action === 'bulk_delete') {
        const rawIds = Array.isArray(body?.ids) ? body.ids : [];
        const idSet = new Set(rawIds.map(id => String(id || '').trim()).filter(Boolean));
        if (idSet.size === 0) {
            throw createHttpError(400, 'At least one participant ID is required for bulk delete.');
        }
        const deletedIds = currentParticipants.filter(p => idSet.has(p.id)).map(p => p.id);
        const nextList = currentParticipants.filter(p => !idSet.has(p.id));
        return {
            participants: sortByRank(nextList),
            deletedIds,
            result: { action: 'bulk_delete', deletedCount: deletedIds.length }
        };
    }

    throw createHttpError(400, 'Unsupported participant patch action.');
}

function syncBatchesFromParticipants(existingBatches, participants) {
    const baseBatches = normalizeBatches(existingBatches);
    const prevJson = JSON.stringify(baseBatches);
    const existingByLower = new Map(baseBatches.map(b => [b.name.toLowerCase(), b]));

    const activeBatchMeta = new Map();
    (Array.isArray(participants) ? participants : []).forEach(p => {
        const bName = String(p?.batch || '').trim().slice(0, 80);
        if (!bName) return;
        const bKey = bName.toLowerCase();
        if (!activeBatchMeta.has(bKey)) {
            activeBatchMeta.set(bKey, { name: bName, unitList: [] });
        }
        const uName = String(p?.unit || '').trim().slice(0, 80);
        if (uName) {
            const entry = activeBatchMeta.get(bKey);
            if (!entry.unitList.some(u => u.toLowerCase() === uName.toLowerCase())) {
                entry.unitList.push(uName);
            }
        }
    });

    const orderedKeys = [];
    const seenKeys = new Set();
    baseBatches.forEach(b => {
        const key = b.name.toLowerCase();
        if (activeBatchMeta.has(key) && !seenKeys.has(key)) {
            seenKeys.add(key);
            orderedKeys.push(key);
        }
    });
    activeBatchMeta.forEach((_, key) => {
        if (!seenKeys.has(key)) {
            seenKeys.add(key);
            orderedKeys.push(key);
        }
    });

    const usedIds = new Set();
    const usedUnits = new Set();
    const batches = [];

    orderedKeys.forEach((bKey, idx) => {
        const meta = activeBatchMeta.get(bKey);
        const prev = existingByLower.get(bKey);
        const baseId = prev?.id
            ? String(prev.id).trim().slice(0, 80)
            : (meta.name.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '').toLowerCase() || `batch_${idx + 1}`);
        let id = baseId || `batch_${idx + 1}`;
        let suffix = 2;
        while (usedIds.has(id)) {
            id = `${baseId.slice(0, 72)}_${suffix++}`;
        }
        usedIds.add(id);

        const activeUnitLowerSet = new Set(meta.unitList.map(u => u.toLowerCase()));
        const units = [];
        if (prev && Array.isArray(prev.units)) {
            prev.units.forEach(u => {
                const uKey = String(u || '').trim().toLowerCase();
                if (!uKey || !activeUnitLowerSet.has(uKey) || usedUnits.has(uKey) || units.length >= 2) return;
                usedUnits.add(uKey);
                units.push(String(u).trim());
            });
        }
        meta.unitList.forEach(u => {
            const uKey = u.toLowerCase();
            if (usedUnits.has(uKey) || units.length >= 2) return;
            usedUnits.add(uKey);
            units.push(u);
        });

        batches.push({
            id,
            name: meta.name,
            units
        });
    });

    return {
        batches,
        changed: JSON.stringify(batches) !== prevJson
    };
}

function applyParticipantsSideEffectsToExams(state, outcome) {
    state.participantsRevision = (parseInt(state.participantsRevision, 10) || 1) + 1;

    if (Array.isArray(outcome?.participants)) {
        const synced = syncBatchesFromParticipants(state.batches, outcome.participants);
        if (synced.changed) {
            state.batches = synced.batches;
            outcome.batchesChanged = true;
        }
    }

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

function getEffectiveExamBatchScope(exam, batches) {
    const targetBatches = normalizeStringList(exam?.targetBatches);
    const targetUnits = normalizeStringList(exam?.targetUnits);
    if (targetBatches.length > 0) {
        const keys = new Set();
        const labelsByKey = new Map();
        targetBatches.forEach(b => {
            const key = b.toLowerCase();
            keys.add(key);
            if (!labelsByKey.has(key)) labelsByKey.set(key, b);
        });
        return { allBatches: false, keys, labelsByKey };
    }
    if (targetUnits.length > 0) {
        const unitToBatch = new Map();
        (Array.isArray(batches) ? batches : []).forEach(batch => {
            const bName = String(batch?.name || '').trim();
            if (!bName) return;
            (Array.isArray(batch?.units) ? batch.units : []).forEach(u => {
                const uKey = String(u || '').trim().toLowerCase();
                if (uKey && !unitToBatch.has(uKey)) unitToBatch.set(uKey, bName);
            });
        });
        const keys = new Set();
        const labelsByKey = new Map();
        targetUnits.forEach(u => {
            const mapped = unitToBatch.get(u.toLowerCase());
            if (mapped) {
                const key = mapped.toLowerCase();
                keys.add(key);
                if (!labelsByKey.has(key)) labelsByKey.set(key, mapped);
            } else {
                keys.add('__unassigned__');
                if (!labelsByKey.has('__unassigned__')) labelsByKey.set('__unassigned__', 'Unassigned Batch');
            }
        });
        return { allBatches: false, keys, labelsByKey };
    }
    return { allBatches: true, keys: new Set(), labelsByKey: new Map() };
}

function findDuplicateExamTitleConflict(existingExams, candidateExam, batches, excludeExamId = '') {
    const candTitle = String(candidateExam?.title || '').trim();
    const candTitleKey = candTitle.toLowerCase();
    if (!candTitleKey) return null;

    const scopeA = getEffectiveExamBatchScope(candidateExam, batches);
    for (const ex of (Array.isArray(existingExams) ? existingExams : [])) {
        if (excludeExamId && ex.id === excludeExamId) continue;
        const exTitleKey = String(ex?.title || '').trim().toLowerCase();
        if (exTitleKey !== candTitleKey) continue;

        const scopeB = getEffectiveExamBatchScope(ex, batches);
        if (scopeA.allBatches || scopeB.allBatches) {
            return {
                conflictExam: ex,
                message: `Exam name "${candTitle}" already exists (conflicts across all batches).`
            };
        }
        const overlap = Array.from(scopeA.keys).filter(k => scopeB.keys.has(k));
        if (overlap.length > 0) {
            const batchLabel = scopeA.labelsByKey.get(overlap[0]) || scopeB.labelsByKey.get(overlap[0]) || overlap[0];
            return {
                conflictExam: ex,
                message: `Exam name "${candTitle}" already exists in ${batchLabel}.`
            };
        }
    }
    return null;
}

function allocateUniqueExamFolderName(existingExams, title, excludeExamId = '', batchFolderName = '') {
    const leafInput = String(title || '').split(/[\\/]+/).pop() || 'Exam';
    const leafBase = sanitizeExamFolderSegment(leafInput) || 'Exam';
    const cleanBatch = batchFolderName ? sanitizeExamFolderSegment(batchFolderName) : '';
    const prefix = cleanBatch ? `${cleanBatch}/` : '';
    const base = `${prefix}${leafBase}`;
    const usedLower = new Set();
    (Array.isArray(existingExams) ? existingExams : []).forEach(ex => {
        if (excludeExamId && ex.id === excludeExamId) return;
        const fn = String(ex?.folderName || '').trim().toLowerCase();
        if (fn) usedLower.add(fn);
    });
    if (!usedLower.has(base.toLowerCase())) return base;
    let suffix = 2;
    let candidate = `${base}_${suffix}`;
    while (usedLower.has(candidate.toLowerCase())) {
        suffix++;
        candidate = `${base}_${suffix}`;
    }
    return candidate;
}

function applyCreateExamToState(state, payload) {
    const initialTitle = String(payload?.title || payload?.folderName || 'Exam').trim() || 'Exam';
    const prelimDraft = normalizeExamRecord({ ...payload, title: initialTitle }, sanitizeExamFolderName(initialTitle));

    const existingById = state.exams.find(ex => ex.id === prelimDraft.id);
    if (existingById) {
        return { noWrite: true, result: { folderName: existingById.folderName, id: existingById.id, exam: existingById } };
    }

    const titleConflict = findDuplicateExamTitleConflict(state.exams, prelimDraft, state.batches);
    if (titleConflict) {
        throw createHttpError(409, titleConflict.message, 'DUPLICATE_EXAM_TITLE');
    }

    const batchFolder = getExamBatchFolderName(prelimDraft, state.batches);
    const folderName = allocateUniqueExamFolderName(state.exams, initialTitle, '', batchFolder);
    const draft = normalizeExamRecord({ ...payload, title: initialTitle, folderName }, folderName);

    state.exams.push(draft);
    state.grades[draft.id] = {};
    return {
        state,
        result: { folderName: draft.folderName, id: draft.id, exam: draft }
    };
}

function applyUpdateExamToState(state, payload) {
    const oldFolderName = sanitizeExamFolderName(payload?.oldFolderName || '');
    const examId = payload?.id ? String(payload.id) : '';

    let idx = examId ? state.exams.findIndex(ex => ex.id === examId) : -1;
    if (idx === -1 && oldFolderName) {
        idx = state.exams.findIndex(ex => ex.folderName.toLowerCase() === oldFolderName.toLowerCase());
    }
    if (idx === -1) {
        throw createHttpError(404, 'Exam no longer exists (it may have been deleted on another device).', 'EXAM_NOT_FOUND');
    }

    const prevExam = state.exams[idx];
    const nextTitle = String(payload?.title || prevExam.title || 'Exam').trim() || 'Exam';
    const hasMinCorrectProp = Boolean(payload && Object.prototype.hasOwnProperty.call(payload, 'minCorrect'));
    const nextCandidate = normalizeExamRecord({
        ...prevExam,
        ...payload,
        ...(!hasMinCorrectProp ? { minCorrect: undefined } : {}),
        title: nextTitle,
        id: prevExam.id,
        folderName: prevExam.folderName
    }, prevExam.folderName);

    const titleConflict = findDuplicateExamTitleConflict(state.exams, nextCandidate, state.batches, prevExam.id);
    if (titleConflict) {
        throw createHttpError(409, titleConflict.message, 'DUPLICATE_EXAM_TITLE');
    }

    const nextBatchFolder = getExamBatchFolderName(nextCandidate, state.batches);
    const prevParts = String(prevExam.folderName || '').split('/');
    const prevBatchFolder = prevParts.length > 1 ? prevParts[0] : '';
    const titleUnchanged = String(prevExam.title || '').trim().toLowerCase() === nextTitle.toLowerCase();
    const batchFolderUnchanged = prevBatchFolder.toLowerCase() === nextBatchFolder.toLowerCase();
    const newFolderName = (titleUnchanged && batchFolderUnchanged && prevExam.folderName)
        ? prevExam.folderName
        : allocateUniqueExamFolderName(state.exams, nextTitle, prevExam.id, nextBatchFolder);

    const nextExam = normalizeExamRecord({
        ...prevExam,
        ...payload,
        ...(!hasMinCorrectProp ? { minCorrect: undefined } : {}),
        title: nextTitle,
        id: prevExam.id,
        folderName: newFolderName
    }, newFolderName);

    const prevMode = normalizeScoringMode(prevExam.scoringMode);
    const nextMode = normalizeScoringMode(nextExam.scoringMode);
    const prevIsCat = isCategoryScoringMode(prevMode);
    const nextIsCat = isCategoryScoringMode(nextMode);
    const catInputModeChanged = prevIsCat && nextIsCat &&
        (prevExam.categoryInputMode === 'direct' ? 'direct' : 'questions') !==
        (nextExam.categoryInputMode === 'direct' ? 'direct' : 'questions');
    const categoriesChanged = nextIsCat &&
        JSON.stringify(prevExam.categories || []) !== JSON.stringify(nextExam.categories || []);
    const modeOrQuestionsChanged = prevIsCat !== nextIsCat ||
        (!nextIsCat && prevMode !== nextMode) ||
        catInputModeChanged ||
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
    const clientModeRaw = payload?.exam?.scoringMode ? normalizeScoringMode(payload.exam.scoringMode) : null;
    const clientMode = clientModeRaw ? (isCategoryScoringMode(clientModeRaw) ? 'category' : clientModeRaw) : null;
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
    const targetModeNorm = normalizeScoringMode(targetExam.scoringMode);
    const targetModeGroup = isCategoryScoringMode(targetModeNorm) ? 'category' : targetModeNorm;
    if (clientMode && clientMode !== targetModeGroup) {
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
            } else if (isCategoryScoringMode(targetModeNorm)) {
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

function applyUpdateBatchesToState(state, payload) {
    const rawBatches = Array.isArray(payload?.batches) ? payload.batches : null;
    if (!rawBatches) {
        throw createHttpError(400, 'Batches payload must be an array.');
    }

    const seenNames = new Set();
    const seenUnits = new Set();
    for (let i = 0; i < rawBatches.length; i++) {
        const raw = rawBatches[i];
        const name = String(raw?.name || '').trim().slice(0, 80);
        if (!name) {
            throw createHttpError(400, `Batch #${i + 1} requires a name.`);
        }
        const nameLower = name.toLowerCase();
        if (seenNames.has(nameLower)) {
            throw createHttpError(400, `Duplicate batch name "${name}".`);
        }
        seenNames.add(nameLower);

        const units = normalizeStringList(raw?.units);
        if (units.length === 0) {
            throw createHttpError(400, `Batch "${name}" must have at least 1 unit (up to 2 units).`);
        }
        if (units.length > 2) {
            throw createHttpError(400, `Batch "${name}" can have at most 2 units.`);
        }
        for (const unit of units) {
            const unitLower = unit.toLowerCase();
            if (seenUnits.has(unitLower)) {
                throw createHttpError(400, `Unit "${unit}" is assigned to more than one batch.`);
            }
            seenUnits.add(unitLower);
        }
    }

    state.batches = normalizeBatches(rawBatches);
    return {
        state,
        result: {
            saved: true,
            batches: state.batches
        }
    };
}

module.exports = {
    createHttpError,
    sanitizeExamFolderName,
    formatCleanNumber,
    isCategoryScoringMode,
    normalizeScoringMode,
    getNormalizedPassingScore,
    normalizeStringList,
    normalizeBatches,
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
    applyPatchExamGradesToState,
    applyUpdateBatchesToState,
    syncBatchesFromParticipants,
    findDuplicateExamTitleConflict,
    allocateUniqueExamFolderName,
    getExamBatchFolderName
};
