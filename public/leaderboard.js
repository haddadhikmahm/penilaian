'use strict';

const TOEIC_CEFR_BANDS = [
    { level: 'C2 Proficient', min: 905, max: 990 },
    { level: 'C1 Advanced', min: 785, max: 900 },
    { level: 'B2 Upper-Intermediate', min: 605, max: 780 },
    { level: 'B1 Intermediate', min: 405, max: 600 },
    { level: 'A2 Elementary', min: 255, max: 400 },
    { level: 'A1 Beginner', min: 10, max: 250 }
];

function getToeicCefrLevel(totalScore) {
    const band = TOEIC_CEFR_BANDS.find(({ min, max }) => totalScore >= min && totalScore <= max);
    return band?.level || 'Outside CEFR ranges';
}

function formatCategoryName(name) {
    const normalized = name.trim().toLowerCase().replace(/\s*&\s*/g, ' ').replace(/\s+/g, ' ');
    if (normalized === 'elektronika rf' || normalized === 'electronics rf') return 'Electronics & RF';
    if (normalized === 'linux diagnostik' || normalized === 'linux diagnostics') return 'Linux & Diagnostics';
    return name;
}

function getCategoryScoreNote(exam, scores, finalScore) {
    const categories = exam.categories || [];
    if (exam.scoringMode === 'englishTest' && exam.categoryInputMode === 'direct') {
        const sections = ['Listening', 'Reading'].map(name => categories.find(category => category.name.toLowerCase() === name.toLowerCase()));
        if (sections.some(section => !section || !Number.isFinite(scores[section.id]))) return '';
        return getToeicCefrLevel(finalScore);
    }
    if (exam.scoringMode === 'entryTest') {
        const scored = categories.filter(category => Number.isFinite(scores[category.id]));
        if (!scored.length) return '';
        const highest = Math.max(...scored.map(category => scores[category.id]));
        const names = scored.filter(category => scores[category.id] === highest).map(category => formatCategoryName(category.name));
        return `Dominant category: ${names.join(', ')} (${highest})`;
    }
    return '';
}

(function () {
    if (!document.getElementById('publicTableTitle')) return;

    const RANKING_PER_PAGE = 25;
    const POLL_INTERVAL_MS = 5000;

    const RANK_HIERARCHY_RULES = [
        { weight: 1, patterns: ['marsekal', 'jenderal', 'laksamana'] },
        { weight: 2, patterns: ['marsdya', 'marsekal madya', 'letjen', 'letnan jenderal', 'laksdya'] },
        { weight: 3, patterns: ['marsda', 'marsekal muda', 'mayjen', 'mayor jenderal', 'laksda'] },
        { weight: 4, patterns: ['marsma', 'marsekal pertama', 'brigjen', 'brigadir jenderal', 'laksma'] },
        { weight: 6, patterns: ['letkol', 'letnan kolonel'] },
        { weight: 5, patterns: ['kolonel', 'kol'] },
        { weight: 7, patterns: ['mayor', 'may'] },
        { weight: 11, patterns: ['peltu', 'pembantu letnan satu'] },
        { weight: 12, patterns: ['pelda', 'pembantu letnan dua'] },
        { weight: 8, patterns: ['kapten', 'kapt'] },
        { weight: 9, patterns: ['lettu', 'letnan satu'] },
        { weight: 10, patterns: ['letda', 'letnan dua'] },
        { weight: 13, patterns: ['serma', 'sersan mayor'] },
        { weight: 14, patterns: ['serka', 'sersan kepala'] },
        { weight: 15, patterns: ['sertu', 'sersan satu'] },
        { weight: 16, patterns: ['serda', 'sersan dua'] },
        { weight: 17, patterns: ['kopka', 'kopral kepala'] },
        { weight: 18, patterns: ['koptu', 'kopral satu'] },
        { weight: 19, patterns: ['kopda', 'kopral dua'] },
        { weight: 20, patterns: ['praka', 'prajurit kepala'] },
        { weight: 21, patterns: ['pratu', 'prajurit satu'] },
        { weight: 22, patterns: ['prada', 'prajurit dua'] }
    ];

    const state = {
        participants: [],
        batches: [],
        exams: [],
        grades: {},
        selectedExamId: 'all',
        currentPage: 1,
        lastFilterKey: '',
        lastRenderedItems: [],
        examsEtag: '',
        participantsRevision: '',
        loading: true,
        mobileFilterTab: 'exam',
        filterSnapshot: {
            batches: [],
            hasUnassigned: false,
            units: [],
            eligibleExams: [],
            selectedBatch: 'all',
            selectedUnit: 'all'
        }
    };

    function escapeHtml(text) {
        if (text === null || text === undefined) return '';
        return String(text)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    function formatCleanNumber(num) {
        return Number(Number(num).toFixed(2));
    }

    function getInitials(name) {
        const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
        if (parts.length === 0) return '?';
        if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
        return (parts[0][0] + parts[1][0]).toUpperCase();
    }

    function normalizeStringList(rawList) {
        const items = Array.isArray(rawList)
            ? rawList
            : (typeof rawList === 'string' && rawList.trim() ? [rawList] : null);
        if (!items) return [];
        const seen = new Set();
        const out = [];
        items.forEach(item => {
            const val = String(item || '').trim().slice(0, 80);
            if (!val) return;
            const lower = val.toLowerCase();
            if (seen.has(lower)) return;
            seen.add(lower);
            out.push(val);
        });
        return out;
    }

    function getRankWeight(rankStr) {
        if (!rankStr) return 99;
        const normalized = String(rankStr)
            .toLowerCase()
            .replace(/[.,/()-]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        if (!normalized) return 99;
        for (const rule of RANK_HIERARCHY_RULES) {
            for (const pat of rule.patterns) {
                const regex = new RegExp(`(?:^|\\s)${pat}(?:\\s|$)`, 'i');
                if (regex.test(normalized)) return rule.weight;
            }
        }
        return 99;
    }

    function compareNrpAscending(nrpA, nrpB) {
        const a = String(nrpA || '').trim();
        const b = String(nrpB || '').trim();
        if (a && !b) return -1;
        if (!a && b) return 1;
        if (!a && !b) return 0;
        const aDigits = /^\d+$/.test(a);
        const bDigits = /^\d+$/.test(b);
        if (aDigits && bDigits) {
            const aNorm = a.replace(/^0+/, '') || '0';
            const bNorm = b.replace(/^0+/, '') || '0';
            if (aNorm.length !== bNorm.length) return aNorm.length - bNorm.length;
            if (aNorm !== bNorm) return aNorm < bNorm ? -1 : 1;
            if (a.length !== b.length) return a.length - b.length;
        }
        return a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });
    }

    function compareParticipantsByRank(a, b) {
        const weightA = getRankWeight(a.rank);
        const weightB = getRankWeight(b.rank);
        if (weightA !== weightB) return weightA - weightB;
        const nrpCmp = compareNrpAscending(a.nrp, b.nrp);
        if (nrpCmp !== 0) return nrpCmp;
        const orderA = typeof a.originalOrder === 'number' ? a.originalOrder : 0;
        const orderB = typeof b.originalOrder === 'number' ? b.originalOrder : 0;
        if (orderA !== orderB) return orderA - orderB;
        return String(a.name || '').localeCompare(String(b.name || ''), 'id', { sensitivity: 'base' });
    }

    function formatBatchLabel(batchName) {
        const raw = String(batchName || '').trim();
        if (!raw) return '';
        const stripped = raw.replace(/^batch[\s_-]*/i, '').trim();
        return `Batch ${stripped || raw}`;
    }

    function getUnitToBatchMap() {
        const map = new Map();
        (state.batches || []).forEach(batch => {
            const batchName = String(batch?.name || '').trim();
            if (!batchName) return;
            (batch.units || []).forEach(unit => {
                const unitKey = String(unit || '').trim().toLowerCase();
                if (unitKey && !map.has(unitKey)) map.set(unitKey, batchName);
            });
        });
        return map;
    }

    function getParticipantBatch(participant) {
        const explicit = String(participant?.batch || '').trim();
        if (explicit) return explicit;
        const unitKey = String(participant?.unit || '').trim().toLowerCase();
        if (!unitKey) return '';
        return getUnitToBatchMap().get(unitKey) || '';
    }

    function getExamScoringMode(exam) {
        if (exam?.scoringMode === 'direct') return 'direct';
        if (exam?.scoringMode === 'category') return 'category';
        if (exam?.scoringMode === 'entryTest') return 'entryTest';
        if (exam?.scoringMode === 'englishTest') return 'englishTest';
        if (exam?.scoringMode === 'finalTest') return 'finalTest';
        return 'questions';
    }

    function formatExamPresetSuffix(exam) {
        const mode = getExamScoringMode(exam);
        if (mode === 'englishTest') return ' (English)';
        if (!isCategoryScoringMode(mode)) return '';
        return isStrictCategoryPass(exam) ? ' (Entry)' : ' (Category)';
    }

    function isCategoryScoringMode(mode) {
        return mode === 'category' || mode === 'entryTest' || mode === 'englishTest' || mode === 'finalTest';
    }

    function getCategoryInputMode(exam) {
        return exam?.categoryInputMode === 'direct' ? 'direct' : 'questions';
    }

    function isStrictCategoryPass(exam) {
        if (exam?.scoringMode === 'entryTest') return true;
        if (exam?.scoringMode === 'englishTest') return false;
        const mode = getExamScoringMode(exam);
        if (!isCategoryScoringMode(mode)) return false;
        if (exam?.requireAllCategoriesPass !== undefined && exam?.requireAllCategoriesPass !== null) {
            return Boolean(exam.requireAllCategoriesPass);
        }
        return mode === 'entryTest';
    }

    function getExamTotalQuestionCount(exam) {
        const mode = getExamScoringMode(exam);
        if (mode === 'direct') return 0;
        if (isCategoryScoringMode(mode)) {
            if (getCategoryInputMode(exam) === 'direct') return 0;
            return (exam?.categories || []).reduce(
                (sum, c) => sum + Math.max(0, parseInt(c.totalQuestions, 10) || 0),
                0
            );
        }
        return Math.max(1, parseInt(exam?.questionCount, 10) || 44);
    }

    function getExamMinimumTotalCorrect(exam) {
        const mode = getExamScoringMode(exam);
        if (!isCategoryScoringMode(mode) || getCategoryInputMode(exam) === 'direct') return 0;
        return (exam?.categories || []).reduce(
            (sum, c) => sum + Math.max(0, parseInt(c.minCorrect, 10) || 0),
            0
        );
    }

    function getExamQuestionMinCorrect(exam) {
        if (getExamScoringMode(exam) !== 'questions') return 0;
        const totalQ = Math.max(1, parseInt(exam?.questionCount, 10) || 44);
        if (exam?.minCorrect !== undefined && exam?.minCorrect !== null && exam?.minCorrect !== '') {
            const parsed = parseInt(exam.minCorrect, 10);
            if (Number.isInteger(parsed)) return Math.min(totalQ, Math.max(0, parsed));
        }
        if (exam?.passingScore === null) return null;
        const val = parseFloat(exam?.passingScore);
        const passing = !isNaN(val) ? Math.min(100, Math.max(0, val)) : 75;
        return Math.min(totalQ, Math.max(0, Math.round((passing / 100) * totalQ)));
    }

    function getAverageCategoryPassingScore(categories) {
        const scores = categories.map(category => parseFloat(category.passingScore)).filter(Number.isFinite);
        return scores.length ? formatCleanNumber(scores.reduce((sum, score) => sum + score, 0) / scores.length) : null;
    }

    function getExamPassingScore(exam) {
        if (exam?.scoringMode === 'englishTest') return null;
        const mode = getExamScoringMode(exam);
        if (isCategoryScoringMode(mode)) {
            if (!isStrictCategoryPass(exam)) {
                if (exam?.passingScore === null) return null;
                const explicitVal = parseFloat(exam?.passingScore);
                if (!isNaN(explicitVal)) {
                    return Math.min(100, Math.max(0, formatCleanNumber(explicitVal)));
                }
            }
            if (exam?.passingScore === null && isStrictCategoryPass(exam)) {
                const cats = exam?.categories || [];
                const anyThreshold = getCategoryInputMode(exam) === 'direct'
                    ? cats.some(c => c.passingScore !== null && c.passingScore !== undefined && c.passingScore !== '')
                    : cats.some(c => parseInt(c.minCorrect, 10) > 0);
                if (!anyThreshold) return null;
            }
            if (getCategoryInputMode(exam) === 'direct') {
                const cats = exam?.categories || [];
                return getAverageCategoryPassingScore(cats);
            }
            const totalQ = getExamTotalQuestionCount(exam);
            const minC = getExamMinimumTotalCorrect(exam);
            return totalQ > 0 ? formatCleanNumber((Math.min(totalQ, minC) / totalQ) * 100) : 0;
        }
        if (mode === 'questions' && exam?.minCorrect !== undefined && exam?.minCorrect !== null && exam?.minCorrect !== '') {
            const totalQ = Math.max(1, parseInt(exam?.questionCount, 10) || 44);
            return formatCleanNumber((getExamQuestionMinCorrect(exam) / totalQ) * 100);
        }
        if (exam?.passingScore === null) return null;
        const val = parseFloat(exam?.passingScore);
        return !isNaN(val) ? Math.min(100, Math.max(0, formatCleanNumber(val))) : 75;
    }

    function isParticipantInExamScope(exam, participant) {
        const targetBatches = normalizeStringList(exam?.targetBatches);
        const targetUnits = normalizeStringList(exam?.targetUnits);
        if (targetBatches.length === 0 && targetUnits.length === 0) return true;
        const pBatch = getParticipantBatch(participant).toLowerCase();
        const pUnit = String(participant?.unit || '').trim().toLowerCase();
        if (targetBatches.length > 0 && !targetBatches.some(b => b.toLowerCase() === pBatch)) return false;
        if (targetUnits.length > 0 && !targetUnits.some(u => u.toLowerCase() === pUnit)) return false;
        return true;
    }

    function evaluateParticipantScore(exam, participantId) {
        const examGrades = state.grades[exam.id] || {};
        const record = examGrades[participantId];
        const mode = getExamScoringMode(exam);
        const passingScore = getExamPassingScore(exam);
        const hasPassing = passingScore !== null && passingScore !== undefined && !isNaN(passingScore);

        if (mode === 'direct') {
            if (!record || record.directScore === null || record.directScore === undefined || record.directScore === '') {
                return { isGraded: false, passingScore, isPassed: null, status: 'Pending', finalScore: 0, detailText: '-' };
            }
            const cleanScore = formatCleanNumber(Math.max(0, parseFloat(record.directScore) || 0));
            const isPassed = hasPassing ? cleanScore >= passingScore : null;
            return {
                isGraded: true,
                passingScore,
                isPassed,
                status: isPassed === null ? 'Graded' : (isPassed ? 'Passed' : 'Failed'),
                finalScore: cleanScore,
                detailText: 'Direct Score'
            };
        }

        if (isCategoryScoringMode(mode)) {
            const categories = exam.categories || [];
            const catInputMode = getCategoryInputMode(exam);
            const strictRule = isStrictCategoryPass(exam);
            const rawCounts = record?.categoryCorrectCounts || {};
            const categoryCorrectCounts = {};
            let totalVal = 0;
            let enteredCount = 0;
            let hasAnyScore = false;
            let isGraded = categories.length > 0;

            categories.forEach(cat => {
                const rawVal = rawCounts[cat.id];
                const numVal = Number(rawVal);
                const isEntered = catInputMode === 'direct'
                    ? (rawVal !== null && rawVal !== undefined && rawVal !== '' && !isNaN(numVal))
                    : (rawVal !== null && rawVal !== undefined && rawVal !== '' && Number.isInteger(numVal));
                const maxBound = catInputMode === 'direct' ? Infinity : Math.max(1, parseInt(cat.totalQuestions, 10) || 1);
                const val = isEntered
                    ? formatCleanNumber(Math.min(maxBound, Math.max(0, numVal)))
                    : null;
                categoryCorrectCounts[cat.id] = val;
                if (val !== null) {
                    totalVal += val;
                    enteredCount++;
                    hasAnyScore = true;
                } else {
                    isGraded = false;
                }
            });

            if (catInputMode === 'direct') {
                const finalScore = hasAnyScore && categories.length > 0
                    ? formatCleanNumber(mode === 'englishTest' ? totalVal : totalVal / categories.length)
                    : 0;
                const failedCategories = strictRule
                    ? categories
                        .filter(c => {
                            const req = parseFloat(c.passingScore);
                            return categoryCorrectCounts[c.id] !== null && categoryCorrectCounts[c.id] < req;
                        })
                        .map(c => ({
                            name: c.name,
                            correct: categoryCorrectCounts[c.id],
                            minCorrect: parseFloat(c.passingScore)
                        }))
                    : [];
                const isPassed = isGraded
                    ? (strictRule
                        ? (hasPassing ? finalScore >= passingScore && failedCategories.length === 0 : null)
                        : (hasPassing ? finalScore >= passingScore : null))
                    : null;
                return {
                    isGraded,
                    mode,
                    categoryInputMode: 'direct',
                    hasAnyScore,
                    scoreNote: isGraded ? getCategoryScoreNote(exam, categoryCorrectCounts, finalScore) : '',
                    failedCategories,
                    passingScore,
                    categoryCorrectCounts,
                    isPassed,
                    status: !isGraded ? 'Pending' : (isPassed === null ? 'Graded' : (isPassed ? 'Passed' : 'Failed')),
                    finalScore,
                    detailText: isGraded || hasAnyScore ? `${enteredCount} / ${categories.length} cat` : '-'
                };
            }

            const totalQ = getExamTotalQuestionCount(exam);
            const cleanCorrect = formatCleanNumber(totalVal);
            const finalScore = hasAnyScore && totalQ > 0 ? formatCleanNumber((cleanCorrect / totalQ) * 100) : 0;
            const failedCategories = strictRule
                ? categories
                    .filter(c => categoryCorrectCounts[c.id] !== null && categoryCorrectCounts[c.id] < c.minCorrect)
                    .map(c => ({
                        name: c.name,
                        correct: categoryCorrectCounts[c.id],
                        minCorrect: c.minCorrect
                    }))
                : [];
            const isPassed = isGraded
                ? (strictRule
                    ? ((!hasPassing || cleanCorrect >= getExamMinimumTotalCorrect(exam)) && failedCategories.length === 0)
                    : (hasPassing ? finalScore >= passingScore : null))
                : null;
            return {
                isGraded,
                mode,
                categoryInputMode: 'questions',
                hasAnyScore,
                scoreNote: isGraded ? getCategoryScoreNote(exam, categoryCorrectCounts, finalScore) : '',
                failedCategories,
                passingScore,
                categoryCorrectCounts,
                isPassed,
                status: !isGraded ? 'Pending' : (isPassed === null ? 'Graded' : (isPassed ? 'Passed' : 'Failed')),
                finalScore,
                detailText: isGraded || hasAnyScore ? `${cleanCorrect} / ${totalQ}` : '-'
            };
        }

        const totalQ = Math.max(1, parseInt(exam.questionCount, 10) || 1);
        if (!record || record.correctCount === null || record.correctCount === undefined || record.correctCount === '') {
            return { isGraded: false, passingScore, isPassed: null, status: 'Pending', finalScore: 0, detailText: '-' };
        }
        const correct = Math.min(totalQ, Math.max(0, parseFloat(record.correctCount) || 0));
        const cleanFinal = formatCleanNumber((correct / totalQ) * 100);
        const hasMinCorrect = exam?.minCorrect !== undefined && exam?.minCorrect !== null && exam?.minCorrect !== '';
        const isPassed = hasMinCorrect
            ? correct >= getExamQuestionMinCorrect(exam)
            : (hasPassing ? cleanFinal >= passingScore : null);
        return {
            isGraded: true,
            passingScore,
            isPassed,
            status: isPassed === null ? 'Graded' : (isPassed ? 'Passed' : 'Failed'),
            finalScore: cleanFinal,
            detailText: `${formatCleanNumber(correct)} / ${totalQ}`
        };
    }

    function sortAndAssignRanks(list) {
        list.sort((a, b) => {
            if (a.isGraded && !b.isGraded) return -1;
            if (!a.isGraded && b.isGraded) return 1;
            if (!a.isGraded && !b.isGraded) return compareParticipantsByRank(a, b);
            if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore;
            return compareParticipantsByRank(a, b);
        });
        let currentRank = 0;
        let lastScore = null;
        list.forEach(item => {
            if (!item.isGraded) {
                item.rankNumber = null;
            } else {
                if (lastScore === null || item.finalScore < lastScore) {
                    currentRank += 1;
                    lastScore = item.finalScore;
                }
                item.rankNumber = currentRank;
            }
        });
        return list;
    }

    function computeRankedList(exam) {
        const list = state.participants
            .filter(p => isParticipantInExamScope(exam, p))
            .map(p => ({ ...p, ...evaluateParticipantScore(exam, p.id) }));
        return sortAndAssignRanks(list);
    }

    function computeOverallRankedList() {
        const exams = state.exams || [];
        const examsWithPassing = exams.filter(ex => getExamPassingScore(ex) !== null);
        const globalAvgPassing = examsWithPassing.length > 0
            ? formatCleanNumber(examsWithPassing.reduce((sum, ex) => sum + getExamPassingScore(ex), 0) / examsWithPassing.length)
            : null;
        const list = state.participants.map(p => {
            const applicable = exams.filter(ex => isParticipantInExamScope(ex, p));
            let gradedCount = 0;
            let sum = 0;
            const perExamResults = [];
            applicable.forEach(ex => {
                const res = evaluateParticipantScore(ex, p.id);
                perExamResults.push({ exam: ex, res });
                if (res.isGraded) {
                    gradedCount++;
                    sum += res.finalScore;
                }
            });
            const applicablePassing = applicable.filter(ex => getExamPassingScore(ex) !== null);
            const avgPassing = applicable.length > 0
                ? (applicablePassing.length > 0
                    ? formatCleanNumber(applicablePassing.reduce((s, ex) => s + getExamPassingScore(ex), 0) / applicablePassing.length)
                    : null)
                : globalAvgPassing;
            const isGraded = gradedCount > 0 && applicable.length > 0;
            const finalScore = isGraded ? formatCleanNumber(sum / applicable.length) : 0;
            const isPassed = isGraded && avgPassing !== null ? finalScore >= avgPassing : null;
            return {
                ...p,
                isGraded,
                perExamResults,
                passingScore: avgPassing,
                isPassed,
                status: !isGraded ? 'Pending' : (isPassed === null ? 'Graded' : (isPassed ? 'Passed' : 'Failed')),
                finalScore,
                detailText: `${gradedCount} / ${applicable.length}`
            };
        });
        return sortAndAssignRanks(list);
    }

    function renderLaurelBadgeSvg(rankNumber, sizeClass = 'w-9 h-9') {
        const isGold = rankNumber === 1;
        const isSilver = rankNumber === 2;
        const isBronze = rankNumber === 3;
        const color = isGold
            ? '#fbbf24'
            : (isSilver ? '#e2e8f0' : (isBronze ? '#fb923c' : '#94a3b8'));
        const textCls = isGold
            ? 'text-amber-300'
            : (isSilver ? 'text-slate-200' : (isBronze ? 'text-orange-300' : 'text-slate-300'));
        const numText = rankNumber !== null && rankNumber !== undefined ? String(rankNumber) : '—';

        return `<div class="relative inline-flex items-center justify-center ${sizeClass} shrink-0">
            <svg viewBox="0 0 40 40" class="w-full h-full drop-shadow-[0_0_8px_rgba(56,189,248,0.2)]" fill="none" aria-hidden="true">
                <path d="M12 31C7.5 27.5 6 21.5 8 15.5C9 12.5 11.5 10 14 8.5" stroke="${color}" stroke-width="2" stroke-linecap="round"/>
                <path d="M28 31C32.5 27.5 34 21.5 32 15.5C31 12.5 28.5 10 26 8.5" stroke="${color}" stroke-width="2" stroke-linecap="round"/>
                <path d="M9.5 23.5L6.5 22M8.5 18.5L5.8 16.5M10.5 13.5L8.5 11M30.5 23.5L33.5 22M31.5 18.5L34.2 16.5M29.5 13.5L31.5 11" stroke="${color}" stroke-width="1.6" stroke-linecap="round"/>
                ${isGold ? `<path d="M20 4.5L21 6.7L23.4 7L21.6 8.6L22.1 11L20 9.8L17.9 11L18.4 8.6L16.6 7L19 6.7L20 4.5Z" fill="${color}"/>` : ''}
            </svg>
            <span class="absolute font-mono font-extrabold text-xs ${textCls}">${escapeHtml(numText)}</span>
        </div>`;
    }

    function renderPassBadgeHtml(status) {
        if (status === 'Passed') {
            return '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-phosphor-500/15 text-phosphor-400 border border-phosphor-400/35">Passed</span>';
        }
        if (status === 'Failed') {
            return '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/15 text-rose-300 border border-rose-400/35">Failed</span>';
        }
        if (status === 'Graded') {
            return '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-radar-500/15 text-radar-300 border border-radar-400/35">Graded</span>';
        }
        return '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-white/10 text-slate-300 border border-white/15">Pending</span>';
    }

    function setSelectDisabled(el, disabled, title = '') {
        if (!el) return;
        el.disabled = Boolean(disabled);
        el.title = disabled ? title : '';
        el.classList.toggle('opacity-45', Boolean(disabled));
        el.classList.toggle('cursor-not-allowed', Boolean(disabled));
        el.classList.toggle('cursor-pointer', !disabled);
    }

    function getExamsForBatchAndUnit(batchFilter, unitFilter) {
        const exams = state.exams || [];
        if ((!batchFilter || batchFilter === 'all') && (!unitFilter || unitFilter === 'all')) {
            return exams;
        }
        const batchLower = String(batchFilter || '').trim().toLowerCase();
        const unitLower = String(unitFilter || '').trim().toLowerCase();
        const matching = state.participants.filter(p => {
            const pBatch = getParticipantBatch(p);
            if (batchFilter === '__unassigned__') {
                if (pBatch) return false;
            } else if (batchFilter && batchFilter !== 'all') {
                if (pBatch.toLowerCase() !== batchLower) return false;
            }
            if (unitFilter && unitFilter !== 'all') {
                if (String(p.unit || '').trim().toLowerCase() !== unitLower) return false;
            }
            return true;
        });
        return exams.filter(exam => matching.some(p => isParticipantInExamScope(exam, p)));
    }

    function syncFilterControls() {
        const batchEl = document.getElementById('rankingBatchFilter');
        const unitEl = document.getElementById('rankingUnitFilter');
        const examEl = document.getElementById('rankingExamFilter');

        const batches = [];
        const seenBatches = new Set();
        let hasUnassigned = false;
        state.participants.forEach(p => {
            const b = getParticipantBatch(p);
            if (!b) { hasUnassigned = true; return; }
            const k = b.toLowerCase();
            if (!seenBatches.has(k)) { seenBatches.add(k); batches.push(b); }
        });
        batches.sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }));

        const prevBatch = batchEl?.value || 'all';
        if (batchEl) {
            batchEl.innerHTML = '<option value="all">All Batches</option>' +
                batches.map(b => `<option value="${escapeHtml(b)}">${escapeHtml(formatBatchLabel(b))}</option>`).join('') +
                (hasUnassigned ? '<option value="__unassigned__">Unassigned Batch</option>' : '');
            batchEl.value = (prevBatch === 'all' || (prevBatch === '__unassigned__' && hasUnassigned) || batches.includes(prevBatch))
                ? prevBatch
                : 'all';
        }
        const selectedBatch = batchEl?.value || 'all';

        const unitSeen = new Set();
        const units = [];
        state.participants.forEach(p => {
            const pBatch = getParticipantBatch(p);
            if (selectedBatch === '__unassigned__' && pBatch) return;
            if (selectedBatch !== 'all' && selectedBatch !== '__unassigned__' && pBatch.toLowerCase() !== selectedBatch.toLowerCase()) return;
            const u = String(p.unit || '').trim();
            if (!u) return;
            const k = u.toLowerCase();
            if (!unitSeen.has(k)) { unitSeen.add(k); units.push(u); }
        });
        units.sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));

        const prevUnit = unitEl?.value || 'all';
        if (unitEl) {
            unitEl.innerHTML = '<option value="all">All Units</option>' +
                units.map(u => `<option value="${escapeHtml(u)}">${escapeHtml(u)}</option>`).join('');
            if (selectedBatch === 'all') {
                unitEl.value = 'all';
                setSelectDisabled(unitEl, true, 'Select a Batch first');
            } else {
                setSelectDisabled(unitEl, false);
                unitEl.value = (prevUnit === 'all' || units.includes(prevUnit)) ? prevUnit : 'all';
            }
        }
        const selectedUnit = unitEl?.value || 'all';

        const eligibleExams = getExamsForBatchAndUnit(selectedBatch, selectedUnit);
        if (examEl) {
            examEl.innerHTML = '<option value="all">Overall</option>' +
                eligibleExams.map(e => {
                    const suffix = formatExamPresetSuffix(e);
                    return `<option value="${escapeHtml(e.id)}">${escapeHtml(e.title)}${suffix}</option>`;
                }).join('');
            if (state.selectedExamId !== 'all' && !eligibleExams.some(e => e.id === state.selectedExamId)) {
                state.selectedExamId = 'all';
            }
            examEl.value = state.selectedExamId;
        }

        state.filterSnapshot = { batches, hasUnassigned, units, eligibleExams, selectedBatch, selectedUnit };
        renderMobileBottomBar();
        const sheet = document.getElementById('mobileFilterSheet');
        if (sheet && !sheet.classList.contains('hidden')) {
            renderMobileFilterSheet();
        }
        return { selectedBatch, selectedUnit, eligibleExams };
    }

    function setMobileBarButtonActive(btnId, active) {
        const btn = document.getElementById(btnId);
        if (!btn) return;
        btn.classList.toggle('bg-radar-500/15', active);
        btn.classList.toggle('border-radar-400/45', active);
        btn.classList.toggle('text-radar-300', active);
        btn.classList.toggle('border-transparent', !active);
        btn.classList.toggle('text-slate-300', !active);
    }

    function renderMobileBottomBar() {
        const snap = state.filterSnapshot || {};
        const selectedBatch = snap.selectedBatch || 'all';
        const selectedUnit = snap.selectedUnit || 'all';
        const eligibleExams = snap.eligibleExams || [];
        const query = (document.getElementById('rankingSearchInput')?.value || '').trim();

        const selectedExam = state.selectedExamId === 'all'
            ? null
            : eligibleExams.find(e => e.id === state.selectedExamId);
        const examSub = selectedExam ? selectedExam.title : 'All';
        const batchSub = selectedBatch === 'all'
            ? 'All'
            : (selectedBatch === '__unassigned__' ? 'No Batch' : formatBatchLabel(selectedBatch));
        const unitSub = selectedUnit === 'all' ? 'All' : selectedUnit;
        const searchSub = query ? `"${query}"` : 'Personnel';

        const examSubEl = document.getElementById('mobileBarExamSub');
        const batchSubEl = document.getElementById('mobileBarBatchSub');
        const unitSubEl = document.getElementById('mobileBarUnitSub');
        const searchSubEl = document.getElementById('mobileBarSearchSub');
        if (examSubEl) examSubEl.textContent = examSub;
        if (batchSubEl) batchSubEl.textContent = batchSub;
        if (unitSubEl) unitSubEl.textContent = unitSub;
        if (searchSubEl) searchSubEl.textContent = searchSub;

        setMobileBarButtonActive('mobileBarBtnExam', Boolean(selectedExam));
        setMobileBarButtonActive('mobileBarBtnBatch', selectedBatch !== 'all');
        setMobileBarButtonActive('mobileBarBtnUnit', selectedUnit !== 'all');
        setMobileBarButtonActive('mobileBarBtnSearch', Boolean(query));
    }

    function renderMobileFilterSheet() {
        const titleEl = document.getElementById('mobileFilterSheetTitle');
        const body = document.getElementById('mobileFilterSheetBody');
        if (!body) return;

        const titles = {
            exam: 'Select Exam',
            batch: 'Select Batch',
            unit: 'Select Unit',
            search: 'Search Personnel'
        };
        if (titleEl) {
            titleEl.textContent = titles[state.mobileFilterTab] || 'Select Filter';
        }

        const snap = state.filterSnapshot || {};
        const selectedBatch = snap.selectedBatch || 'all';
        const selectedUnit = snap.selectedUnit || 'all';
        const eligibleExams = snap.eligibleExams || [];
        const batches = snap.batches || [];
        const units = snap.units || [];

        const optionBtn = (type, value, title, sub, selected) => {
            const cls = selected
                ? 'bg-radar-500/20 border-radar-400 text-white shadow-[0_0_14px_rgba(56,189,248,0.18)]'
                : 'bg-airspace-950/70 border-radar-400/15 text-slate-200 hover:bg-radar-500/10';
            const check = selected
                ? '<span class="w-2.5 h-2.5 rounded-full bg-phosphor-400 shadow-[0_0_8px_#34d399] shrink-0"></span>'
                : '<span class="w-2.5 h-2.5 rounded-full border border-slate-500 shrink-0"></span>';
            return `<button type="button" onclick="window.__selectMobileFilter('${type}', '${escapeHtml(value)}')"
                class="w-full flex items-center justify-between gap-3 px-3.5 py-3 rounded-xl border text-left transition cursor-pointer ${cls}">
                <div class="min-w-0">
                    <div class="text-xs font-bold truncate">${escapeHtml(title)}</div>
                    ${sub ? `<div class="text-[10px] font-mono text-slate-400 mt-0.5 truncate">${escapeHtml(sub)}</div>` : ''}
                </div>
                ${check}
            </button>`;
        };

        if (state.mobileFilterTab === 'exam') {
            body.innerHTML = [
                optionBtn('exam', 'all', 'Overall', 'Combined average across all exams', state.selectedExamId === 'all'),
                ...eligibleExams.map(e => {
                    const m = getExamScoringMode(e);
                    const isCat = isCategoryScoringMode(m);
                    const isStrict = isStrictCategoryPass(e);
                    const suffix = formatExamPresetSuffix(e);
                    const sub = isCat
                        ? `${m === 'englishTest' ? 'TOEIC L&R' : (isStrict ? 'Entry Rule' : 'Overall Rule')} • ${getCategoryInputMode(e) === 'direct' ? 'Direct Score' : `${getExamTotalQuestionCount(e)} Questions`}`
                        : (m === 'direct' ? 'Direct Score' : `${e.questionCount || 0} Questions`);
                    return optionBtn('exam', e.id, `${e.title}${suffix}`, sub, state.selectedExamId === e.id);
                })
            ].join('');
        } else if (state.mobileFilterTab === 'batch') {
            const list = [
                optionBtn('batch', 'all', 'All Batches', 'Show all batches', selectedBatch === 'all'),
                ...batches.map(b => optionBtn('batch', b, formatBatchLabel(b), `Filter ${formatBatchLabel(b)} personnel`, selectedBatch === b))
            ];
            if (snap.hasUnassigned) {
                list.push(optionBtn('batch', '__unassigned__', 'Unassigned Batch', 'Personnel without a batch', selectedBatch === '__unassigned__'));
            }
            body.innerHTML = list.join('');
        } else if (state.mobileFilterTab === 'unit') {
            if (selectedBatch === 'all') {
                body.innerHTML = `
                    <div class="p-4 rounded-xl bg-amber-400/10 border border-amber-400/30 text-xs text-amber-200 leading-relaxed text-center">
                        Please select a <strong>Batch</strong> first using the <strong>Batch</strong> button below to filter by unit.
                    </div>
                `;
            } else {
                body.innerHTML = [
                    optionBtn('unit', 'all', 'All Units', `All units in ${formatBatchLabel(selectedBatch)}`, selectedUnit === 'all'),
                    ...units.map(u => optionBtn('unit', u, u, formatBatchLabel(selectedBatch), selectedUnit === u))
                ].join('');
            }
        } else if (state.mobileFilterTab === 'search') {
            const currentVal = document.getElementById('rankingSearchInput')?.value || '';
            body.innerHTML = `
                <div class="space-y-3">
                    <div class="relative">
                        <i data-lucide="search" class="w-4 h-4 text-radar-400 absolute left-3.5 top-1/2 -translate-y-1/2"></i>
                        <input type="text" id="mobileSearchInput" value="${escapeHtml(currentVal)}"
                            oninput="window.__syncMobileSearch(this.value)"
                            placeholder="Type Name, Personnel ID, Rank, Batch, or Unit..."
                            class="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-radar-400/30 bg-airspace-950 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-radar-400 focus:ring-2 focus:ring-radar-500/20">
                    </div>
                    <div class="flex items-center gap-2">
                        <button type="button" onclick="window.__syncMobileSearch(''); document.getElementById('mobileSearchInput')?.focus();"
                            class="flex-1 py-2.5 rounded-xl border border-white/15 bg-white/5 hover:bg-white/10 text-xs font-semibold text-slate-300 cursor-pointer">
                            Clear Text
                        </button>
                        <button type="button" onclick="window.__closeMobileFilterSheet()"
                            class="flex-1 py-2.5 rounded-xl bg-gradient-to-r from-radar-600 to-cyan-500 text-white text-xs font-bold uppercase tracking-wider cursor-pointer shadow-lg shadow-radar-500/20">
                            Apply
                        </button>
                    </div>
                </div>
            `;
            lucide.createIcons({ root: body });
            setTimeout(() => document.getElementById('mobileSearchInput')?.focus(), 60);
        }
    }

    function renderOlympicPodium(gradedList) {
        const podiumSection = document.getElementById('podiumSection');
        const podiumContainer = document.getElementById('podiumContainer');
        if (!podiumSection || !podiumContainer) return;

        if (!gradedList || gradedList.length === 0) {
            podiumSection.classList.add('hidden');
            return;
        }
        podiumSection.classList.remove('hidden');

        // Olympic layout order: 2nd (left), 1st (center tall), 3rd (right)
        // Pick 1 representative per rank tier (highest military rank, then smallest NRP on ties)
        const slots = [
            { item: gradedList.find(item => item.rankNumber === 2) || null, place: 2 },
            { item: gradedList.find(item => item.rankNumber === 1) || null, place: 1 },
            { item: gradedList.find(item => item.rankNumber === 3) || null, place: 3 }
        ];

        const themes = {
            1: {
                wrap: 'order-2 relative overflow-hidden hud-corners champion-sheen animate-podium-1 bg-gradient-to-b from-amber-500/25 via-airspace-850/95 to-airspace-950 border-amber-400/55 shadow-[0_0_28px_rgba(251,191,36,0.18)] min-h-[192px] sm:min-h-[218px]',
                avatar: 'w-12 h-12 sm:w-14 sm:h-14 bg-gradient-to-br from-amber-300 to-amber-500 text-airspace-950 ring-2 ring-amber-300/70 text-sm sm:text-base',
                score: 'text-amber-300 text-lg sm:text-2xl',
                medalSize: 'w-10 h-10 sm:w-12 sm:h-12'
            },
            2: {
                wrap: 'order-1 relative overflow-hidden hud-corners animate-podium-2 bg-gradient-to-b from-radar-500/20 via-airspace-850/95 to-airspace-950 border-radar-400/35 min-h-[164px] sm:min-h-[188px]',
                avatar: 'w-10 h-10 sm:w-12 sm:h-12 bg-gradient-to-br from-slate-200 to-slate-400 text-airspace-950 ring-2 ring-radar-300/45 text-xs sm:text-sm',
                score: 'text-radar-300 text-base sm:text-xl',
                medalSize: 'w-9 h-9 sm:w-10 sm:h-10'
            },
            3: {
                wrap: 'order-3 relative overflow-hidden hud-corners animate-podium-3 bg-gradient-to-b from-orange-500/20 via-airspace-850/95 to-airspace-950 border-orange-400/35 min-h-[156px] sm:min-h-[178px]',
                avatar: 'w-10 h-10 sm:w-12 sm:h-12 bg-gradient-to-br from-orange-300 to-orange-500 text-airspace-950 ring-2 ring-orange-300/45 text-xs sm:text-sm',
                score: 'text-orange-300 text-base sm:text-xl',
                medalSize: 'w-9 h-9 sm:w-10 sm:h-10'
            }
        };

        podiumContainer.innerHTML = slots.map(({ item, place }) => {
            const t = themes[place];
            if (!item) {
                return `<div class="${t.wrap} rounded-2xl border p-2.5 sm:p-4 flex flex-col items-center justify-center text-center opacity-35">
                    ${renderLaurelBadgeSvg(place, t.medalSize)}
                    <span class="text-[11px] font-mono text-slate-400 mt-2">—</span>
                </div>`;
            }
            const b = getParticipantBatch(item);
            const sub = [item.rank, item.unit, b ? formatBatchLabel(b) : ''].filter(Boolean).join(' • ');
            return `<button type="button" onclick="window.__openParticipantDetail('${escapeHtml(item.id)}')"
                class="${t.wrap} rounded-2xl border p-2.5 sm:p-4 flex flex-col items-center justify-between text-center hover:brightness-110 active:scale-[0.99] transition cursor-pointer w-full min-w-0">
                ${renderLaurelBadgeSvg(item.rankNumber || place, t.medalSize)}
                <div class="${t.avatar} rounded-full flex items-center justify-center font-extrabold shadow-inner my-1.5 sm:my-2 shrink-0">
                    ${escapeHtml(getInitials(item.name))}
                </div>
                <div class="w-full min-w-0">
                    <div class="text-[11px] sm:text-sm font-bold text-white truncate">${escapeHtml(item.name)}</div>
                    <div class="hidden sm:block text-[10px] font-mono text-slate-400 truncate mt-0.5">${escapeHtml(sub || '-')}</div>
                    <div class="${t.score} font-extrabold font-mono tabular-nums mt-1">${item.finalScore}</div>
                </div>
            </button>`;
        }).join('');
    }

    function renderMobileRows(pageItems, isEntryTestMode = false) {
        const mobileEl = document.getElementById('rankingMobileList');
        if (!mobileEl) return;

        mobileEl.innerHTML = pageItems.map((item, idx) => {
            const pBatch = getParticipantBatch(item);
            const metaParts = [item.rank, pBatch ? formatBatchLabel(pBatch) : '', item.unit].filter(Boolean);
            const ringCls = item.rankNumber === 1
                ? 'bg-amber-400/20 text-amber-300 border-amber-400/55 shadow-[0_0_12px_rgba(251,191,36,0.2)]'
                : (item.rankNumber === 2
                    ? 'bg-radar-400/20 text-radar-300 border-radar-300/45'
                    : (item.rankNumber === 3
                        ? 'bg-orange-400/20 text-orange-300 border-orange-400/45'
                        : 'bg-airspace-950/70 text-slate-200 border-radar-400/25'));
            const showPartial = Boolean(isEntryTestMode && item.hasAnyScore);
            const scoreColor = !item.isGraded
                ? (showPartial ? 'text-radar-300' : 'text-slate-400')
                : (item.isPassed === true ? 'text-phosphor-400' : (item.isPassed === false ? 'text-rose-400' : 'text-radar-300'));
            const delayMs = Math.min(idx * 24, 300);
            const failedCatHtml = isEntryTestMode && Array.isArray(item.failedCategories) && item.failedCategories.length > 0
                ? `<div class="text-[10px] font-mono text-rose-300/90 mt-1 leading-snug">${item.failedCategories.map(c => `${escapeHtml(formatCategoryName(c.name))} (${c.correct}/${c.minCorrect})`).join(', ')}</div>`
                : '';

            return `<button type="button" onclick="window.__openParticipantDetail('${escapeHtml(item.id)}')"
                style="animation-delay:${delayMs}ms"
                class="animate-row w-full text-left px-3.5 py-3 flex items-center justify-between gap-3 hover:bg-radar-500/10 active:bg-radar-500/15 transition cursor-pointer ${!item.isGraded && !showPartial ? 'opacity-60' : ''}">
                <div class="flex items-center gap-3 min-w-0">
                    <div class="w-10 h-10 rounded-full border ${ringCls} flex items-center justify-center text-xs font-extrabold shrink-0">
                        ${escapeHtml(getInitials(item.name))}
                    </div>
                    <div class="min-w-0">
                        <div class="text-xs font-bold text-white truncate">${escapeHtml(item.name)}</div>
                        <div class="text-[11px] font-mono text-slate-400 truncate mt-0.5">${escapeHtml(metaParts.join(' • ') || item.nrp || '-')}</div>
                        <div class="flex items-center gap-2 mt-1">
                            <span class="text-[11px] font-mono font-bold ${scoreColor}">${item.isGraded || showPartial ? item.finalScore : '—'}</span>
                            <span class="text-[10px] font-mono text-slate-500">${escapeHtml(item.detailText)}</span>
                            ${renderPassBadgeHtml(item.status)}
                        </div>
                        ${item.scoreNote ? `<div class="mt-1 text-[10px] text-slate-300">${escapeHtml(item.scoreNote)}</div>` : ''}${failedCatHtml}
                    </div>
                </div>
                <div class="shrink-0">
                    ${renderLaurelBadgeSvg(item.rankNumber, 'w-9 h-9')}
                </div>
            </button>`;
        }).join('');
    }

    function renderPagination(totalItems, totalPages) {
        const paginationEl = document.getElementById('rankingPagination');
        const pageInfoEl = document.getElementById('rankingPageInfo');
        const pageControlsEl = document.getElementById('rankingPageControls');
        if (!paginationEl || !pageInfoEl || !pageControlsEl) return;

        if (totalItems <= RANKING_PER_PAGE) {
            paginationEl.classList.add('hidden');
            return;
        }
        paginationEl.classList.remove('hidden');
        const start = (state.currentPage - 1) * RANKING_PER_PAGE + 1;
        const end = Math.min(totalItems, state.currentPage * RANKING_PER_PAGE);
        pageInfoEl.textContent = `Showing ${start}–${end} of ${totalItems}`;

        const btns = [];
        btns.push(`<button type="button" onclick="window.__setPublicPage(${state.currentPage - 1})" ${state.currentPage <= 1 ? 'disabled' : ''} class="px-2.5 py-1 rounded-md border border-radar-400/20 bg-airspace-950/70 text-xs font-semibold text-slate-300 disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed">Prev</button>`);
        for (let p = 1; p <= totalPages; p++) {
            if (p === 1 || p === totalPages || Math.abs(p - state.currentPage) <= 1) {
                const activeCls = p === state.currentPage
                    ? 'bg-radar-600 text-white border-radar-400'
                    : 'bg-airspace-950/70 text-slate-300 border-radar-400/20 hover:bg-radar-500/15';
                btns.push(`<button type="button" onclick="window.__setPublicPage(${p})" class="px-2.5 py-1 rounded-md border text-xs font-mono font-semibold ${activeCls} cursor-pointer">${p}</button>`);
            } else if (Math.abs(p - state.currentPage) === 2) {
                btns.push('<span class="px-1 text-xs text-slate-500">...</span>');
            }
        }
        btns.push(`<button type="button" onclick="window.__setPublicPage(${state.currentPage + 1})" ${state.currentPage >= totalPages ? 'disabled' : ''} class="px-2.5 py-1 rounded-md border border-radar-400/20 bg-airspace-950/70 text-xs font-semibold text-slate-300 disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed">Next</button>`);
        pageControlsEl.innerHTML = btns.join('');
    }

    function openParticipantDetail(participantId) {
        const item = state.lastRenderedItems.find(x => x.id === participantId);
        if (!item) return;
        const modal = document.getElementById('participantDetailModal');
        const body = document.getElementById('participantDetailBody');
        if (!modal || !body) return;

        const pBatch = getParticipantBatch(item);
        const subMeta = [item.rank, item.nrp, pBatch ? formatBatchLabel(pBatch) : '', item.unit].filter(Boolean).join(' • ');
        const isOverall = state.selectedExamId === 'all';
        const selectedExam = isOverall ? null : (state.exams.find(e => e.id === state.selectedExamId) || null);
        const selectedExamMode = selectedExam ? getExamScoringMode(selectedExam) : '';
        const isCategoryExam = Boolean(!isOverall && selectedExam && isCategoryScoringMode(selectedExamMode));
        const showPartial = Boolean(isCategoryExam && item.hasAnyScore);
        const scoreColor = !item.isGraded
            ? (showPartial ? 'text-radar-300' : 'text-slate-400')
            : (item.isPassed === true ? 'text-phosphor-400' : (item.isPassed === false ? 'text-rose-400' : 'text-radar-300'));

        let breakdownHtml = '';
        if (isOverall && Array.isArray(item.perExamResults) && item.perExamResults.length > 0) {
            breakdownHtml = `<div class="mt-4 pt-4 border-t border-radar-400/15 text-left space-y-2 max-h-48 overflow-y-auto pr-1">
                <div class="text-[10px] font-mono font-bold uppercase tracking-wider text-radar-300/80">Exam Breakdown</div>
                ${item.perExamResults.map(({ exam, res }) => {
                    const cls = !res.isGraded ? 'text-slate-400' : (res.isPassed === true ? 'text-phosphor-400' : (res.isPassed === false ? 'text-rose-400' : 'text-radar-300'));
                    return `<div class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-airspace-950/70 border border-radar-400/15 text-xs">
                        <span class="font-semibold text-slate-200 truncate">${escapeHtml(exam.title)}</span>
                        <div class="flex items-center gap-2 shrink-0">
                            <span class="font-mono font-bold ${cls}">${res.isGraded ? res.finalScore : '—'}</span>
                            ${renderPassBadgeHtml(res.status)}
                        </div>
                    </div>`;
                }).join('')}
            </div>`;
        } else if (isCategoryExam && Array.isArray(selectedExam.categories) && selectedExam.categories.length > 0) {
            const counts = item.categoryCorrectCounts || {};
            const isCatDirect = getCategoryInputMode(selectedExam) === 'direct';
            const isStrict = isStrictCategoryPass(selectedExam);
            breakdownHtml = `<div class="mt-4 pt-4 border-t border-radar-400/15 text-left space-y-2 max-h-48 overflow-y-auto pr-1">
                <div class="text-[10px] font-mono font-bold uppercase tracking-wider text-radar-300/80">Category Breakdown</div>
                ${selectedExam.categories.map(cat => {
                    const val = counts[cat.id];
                    const hasVal = val !== null && val !== undefined;
                    const threshold = isCatDirect
                        ? parseFloat(cat.passingScore)
                        : cat.minCorrect;
                    const catPassed = hasVal && val >= threshold;
                    const catStatus = !hasVal ? 'Pending' : (!Number.isFinite(threshold) ? 'Graded' : (catPassed ? 'Passed' : 'Failed'));
                    const cls = !hasVal || !Number.isFinite(threshold) ? 'text-slate-400' : (catPassed ? 'text-phosphor-400' : 'text-rose-400');
                    const minHint = isCatDirect ? (Number.isFinite(threshold) ? `Passing: ${threshold}` : '') : `Min: ${cat.minCorrect}/${cat.totalQuestions}`;
                    const valLabel = hasVal ? (isCatDirect ? String(val) : `${val}/${cat.totalQuestions}`) : '—';
                    return `<div class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-airspace-950/70 border border-radar-400/15 text-xs">
                        <div class="min-w-0">
                            <div class="font-semibold text-slate-200 truncate">${escapeHtml(formatCategoryName(cat.name))}</div>
                            <div class="text-[10px] font-mono text-slate-400">${minHint}</div>
                        </div>
                        <div class="flex items-center gap-2 shrink-0">
                            <span class="font-mono font-bold ${cls}">${valLabel}</span>
                            ${isStrict ? renderPassBadgeHtml(catStatus) : ''}
                        </div>
                    </div>`;
                }).join('')}
            </div>`;
        }

        body.innerHTML = `
            <div class="text-[10px] font-mono font-bold uppercase tracking-[0.18em] text-radar-300/85 mb-1">
                INDONESIAN AIR FORCE RADAR UNIT • PERSONNEL TELEMETRY
            </div>
            <div class="font-display text-sm font-bold uppercase tracking-widest text-amber-300 mb-3">
                ${item.rankNumber ? `Rank ${item.rankNumber}` : 'Not Graded'}
            </div>
            <div class="w-16 h-16 mx-auto rounded-full bg-gradient-to-br from-radar-500 to-cyan-400 text-airspace-950 flex items-center justify-center text-xl font-extrabold ring-4 ring-radar-400/30 shadow-[0_0_24px_rgba(56,189,248,0.3)] mb-3">
                ${escapeHtml(getInitials(item.name))}
            </div>
            <div class="flex justify-center mb-2">
                ${renderLaurelBadgeSvg(item.rankNumber, 'w-12 h-12')}
            </div>
            <h3 class="text-base font-extrabold text-white leading-snug">${escapeHtml(item.name)}</h3>
            <p class="text-xs font-mono text-slate-300/80 mt-1">${escapeHtml(subMeta || '-')}</p>
            <div class="mt-4 p-3.5 rounded-2xl bg-airspace-950/75 border border-radar-400/20 flex items-center justify-around">
                <div>
                    <div class="text-[10px] font-mono uppercase tracking-wider text-slate-400">Score</div>
                    <div class="text-2xl font-extrabold font-mono ${scoreColor}">${item.isGraded || showPartial ? item.finalScore : '—'}</div>
                </div>
                <div class="h-8 w-px bg-radar-400/20"></div>
                <div>
                    <div class="text-[10px] font-mono uppercase tracking-wider text-slate-400">Passing / Status</div>
                    <div class="flex items-center gap-1.5 mt-1">
                        <span class="font-mono text-xs font-bold text-slate-200">${item.passingScore !== null && item.passingScore !== undefined ? item.passingScore : '—'}</span>
                        ${renderPassBadgeHtml(item.status)}
                    </div>
                </div>
            </div>
            ${breakdownHtml}
            <button type="button" onclick="window.__closeParticipantDetail()" class="mt-5 w-full py-2.5 rounded-xl bg-gradient-to-r from-radar-600 to-cyan-500 hover:brightness-110 text-white text-xs font-bold tracking-wider uppercase transition cursor-pointer shadow-lg shadow-radar-500/20">
                Close
            </button>
        `;

        modal.classList.remove('hidden');
        modal.classList.add('flex');
        lucide.createIcons({ root: modal });
    }

    function renderPublicLeaderboard() {
        const { selectedBatch, selectedUnit } = syncFilterControls();
        const isOverallMode = state.selectedExamId === 'all';
        const selectedExam = isOverallMode ? null : (state.exams.find(e => e.id === state.selectedExamId) || null);
        const isDirectMode = Boolean(!isOverallMode && selectedExam && getExamScoringMode(selectedExam) === 'direct');
        const isCategoryMode = Boolean(!isOverallMode && selectedExam && isCategoryScoringMode(getExamScoringMode(selectedExam)));
        const isEnglish = getExamScoringMode(selectedExam) === 'englishTest';
        const englishCategories = isEnglish ? (selectedExam.categories || []) : [];
        const colSpan = isEnglish ? 8 + englishCategories.length : (isDirectMode ? 9 : 10);

        const tableTitle = document.getElementById('publicTableTitle');
        if (tableTitle) tableTitle.textContent = isOverallMode ? 'Overall Leaderboard' : `Leaderboard — ${selectedExam?.title || ''}`;

        const thead = document.getElementById('rankingTableHead');
        if (thead) {
            const middleCol = isOverallMode ? 'Exams Graded' : 'Correct';
            thead.innerHTML = `<tr>
                <th class="py-3 px-4 w-16 text-center">Rank</th>
                <th class="py-3 px-4 min-w-[140px]">Personnel ID</th>
                <th class="py-3 px-4 min-w-[100px]">Military Rank</th>
                <th class="py-3 px-4 min-w-[180px]">Full Name</th>
                <th class="py-3 px-4 min-w-[100px]">Batch</th>
                <th class="py-3 px-4 min-w-[130px]">Unit</th>
                ${isEnglish
                    ? englishCategories.map(category => `<th class="py-3 px-4 text-center">${escapeHtml(category.name)}</th>`).join('')
                    : `<th class="py-3 px-2 text-left min-w-[110px] whitespace-nowrap">Passing Score</th>${isDirectMode ? '' : `<th class="py-3 px-4 text-center">${middleCol}</th>`}` }
                <th class="py-3 px-4 text-right">${isOverallMode ? 'Average' : (isEnglish ? 'Total L & R' : 'Final Score')}</th>
                <th class="py-3 px-4 text-center">Status</th>
            </tr>`;
        }

        const avgEl = document.getElementById('statAvgScore');
        const avgPassingEl = document.getElementById('statAvgPassingNote');
        const passedEl = document.getElementById('statPassedCount');
        const passedRateEl = document.getElementById('statPassedRate');
        const failedEl = document.getElementById('statFailedCount');
        const failedRateEl = document.getElementById('statFailedRate');
        const tbody = document.getElementById('rankingTableBody');
        const mobileList = document.getElementById('rankingMobileList');
        const countBadge = document.getElementById('publicRowCountBadge');

        if (state.loading) {
            tbody.innerHTML = `<tr><td colspan="${colSpan}" class="py-12 text-center text-xs sm:text-sm text-slate-400">Loading ranking data...</td></tr>`;
            if (mobileList) mobileList.innerHTML = '<div class="py-10 text-center text-xs text-slate-400">Loading ranking data...</div>';
            return;
        }

        if (state.exams.length === 0 || (!isOverallMode && !selectedExam)) {
            state.lastRenderedItems = [];
            avgEl.textContent = '0.00';
            avgPassingEl.textContent = 'Passing: -';
            passedEl.textContent = '0';
            passedRateEl.textContent = '0%';
            failedEl.textContent = '0';
            failedRateEl.textContent = '0%';
            renderOlympicPodium([]);
            if (countBadge) countBadge.textContent = '0 personnel';
            tbody.innerHTML = `<tr><td colspan="${colSpan}" class="py-12 text-center text-xs sm:text-sm text-slate-400">No exam data available.</td></tr>`;
            if (mobileList) mobileList.innerHTML = '<div class="py-10 text-center text-xs text-slate-400">No exam data available.</div>';
            return;
        }

        const query = (document.getElementById('rankingSearchInput')?.value || '').toLowerCase().trim();
        const filterKey = `${state.selectedExamId}|${selectedBatch}|${selectedUnit}|${query}`;
        if (filterKey !== state.lastFilterKey) {
            state.currentPage = 1;
            state.lastFilterKey = filterKey;
        }

        const fullList = isOverallMode ? computeOverallRankedList() : computeRankedList(selectedExam);
        const filtered = fullList.filter(item => {
            const pBatch = getParticipantBatch(item);
            const matchText = !query ||
                (item.name || '').toLowerCase().includes(query) ||
                (item.nrp || '').toLowerCase().includes(query) ||
                (item.rank || '').toLowerCase().includes(query) ||
                pBatch.toLowerCase().includes(query) ||
                (item.unit || '').toLowerCase().includes(query);
            if (!matchText) return false;
            if (selectedBatch === '__unassigned__') {
                if (pBatch) return false;
            } else if (selectedBatch !== 'all' && pBatch.toLowerCase() !== selectedBatch.toLowerCase()) {
                return false;
            }
            if (selectedUnit !== 'all' && (item.unit || '').trim() !== selectedUnit) return false;
            return true;
        });

        state.lastRenderedItems = filtered;
        if (countBadge) countBadge.textContent = `${filtered.length} personnel`;

        const gradedList = filtered.filter(r => r.isGraded);
        const passFailList = gradedList.filter(r => r.isPassed !== null);
        const passedCount = passFailList.filter(r => r.isPassed === true).length;
        const failedCount = passFailList.filter(r => r.isPassed === false).length;
        const passPct = passFailList.length > 0 ? Math.round((passedCount / passFailList.length) * 100) : 0;
        const failPct = passFailList.length > 0 ? 100 - passPct : 0;

        passedEl.textContent = passedCount;
        passedRateEl.textContent = `${passPct}% passed`;
        failedEl.textContent = failedCount;
        failedRateEl.textContent = `${failPct}% failed`;

        if (isOverallMode) {
            const examsWithPass = state.exams.filter(ex => getExamPassingScore(ex) !== null);
            if (examsWithPass.length > 0) {
                const avgKkm = formatCleanNumber(examsWithPass.reduce((s, ex) => s + getExamPassingScore(ex), 0) / examsWithPass.length);
                avgPassingEl.textContent = `Avg Passing: ${avgKkm}`;
            } else {
                avgPassingEl.textContent = 'No Passing Score';
            }
        } else {
            const examPass = getExamPassingScore(selectedExam);
            avgPassingEl.textContent = examPass !== null ? `Passing: ${examPass}` : 'No Passing Score';
        }

        if (gradedList.length === 0) {
            avgEl.textContent = '0.00';
        } else {
            const avg = gradedList.reduce((s, g) => s + g.finalScore, 0) / gradedList.length;
            avgEl.textContent = avg.toFixed(2);
        }

        renderOlympicPodium(gradedList);

        if (filtered.length === 0) {
            document.getElementById('rankingPagination')?.classList.add('hidden');
            tbody.innerHTML = `<tr><td colspan="${colSpan}" class="py-10 text-center text-slate-400 text-xs sm:text-sm">No personnel match the active filters.</td></tr>`;
            if (mobileList) mobileList.innerHTML = '<div class="py-10 text-center text-xs text-slate-400">No personnel match the active filters.</div>';
            lucide.createIcons();
            return;
        }

        const totalPages = Math.max(1, Math.ceil(filtered.length / RANKING_PER_PAGE));
        state.currentPage = Math.min(Math.max(1, state.currentPage), totalPages);
        const startIdx = (state.currentPage - 1) * RANKING_PER_PAGE;
        const pageItems = filtered.slice(startIdx, startIdx + RANKING_PER_PAGE);

        renderMobileRows(pageItems, isCategoryMode);

        tbody.innerHTML = pageItems.map((item, idx) => {
            const pBatch = getParticipantBatch(item);
            const delayMs = Math.min(idx * 20, 280);
            const showPartial = Boolean(isCategoryMode && item.hasAnyScore);
            const failedCatHtml = isCategoryMode && Array.isArray(item.failedCategories) && item.failedCategories.length > 0
                ? `<div class="mt-1 text-[10px] font-mono leading-tight text-rose-300/90 whitespace-normal">${item.failedCategories.map(c => `${escapeHtml(formatCategoryName(c.name))} (${c.correct}/${c.minCorrect})`).join(', ')}</div>`
                : '';
            return `<tr onclick="window.__openParticipantDetail('${escapeHtml(item.id)}')" style="animation-delay:${delayMs}ms" class="animate-row hover:bg-radar-500/10 transition cursor-pointer ${!item.isGraded && !showPartial ? 'opacity-55' : ''}">
                <td class="py-2.5 px-4 text-center">${renderLaurelBadgeSvg(item.rankNumber, 'w-8 h-8')}</td>
                <td class="py-3 px-4 font-mono tabular-nums text-xs font-medium text-slate-300 whitespace-nowrap">${escapeHtml(item.nrp || '-')}</td>
                <td class="py-3 px-4 text-xs whitespace-nowrap">${item.rank ? `<span class="inline-flex items-center px-2 py-0.5 rounded-md bg-radar-500/15 text-radar-300 border border-radar-400/30 font-semibold">${escapeHtml(item.rank)}</span>` : '<span class="text-slate-500">-</span>'}</td>
                <td class="py-3 px-4 font-semibold text-white leading-snug">${escapeHtml(item.name)}</td>
                <td class="py-3 px-4 text-xs font-medium whitespace-nowrap">${pBatch ? `<span class="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-semibold bg-amber-400/10 text-amber-200 border border-amber-400/25">${escapeHtml(formatBatchLabel(pBatch))}</span>` : '<span class="text-slate-500">-</span>'}</td>
                <td class="py-3 px-4 text-xs font-medium whitespace-nowrap">${item.unit ? `<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-airspace-950/75 text-radar-300 border border-radar-400/25">${escapeHtml(item.unit)}</span>` : '<span class="text-slate-500">-</span>'}</td>
                ${isEnglish
                    ? englishCategories.map(category => `<td class="py-3 px-4 text-center font-mono text-xs text-slate-300">${item.categoryCorrectCounts?.[category.id] ?? '&mdash;'}</td>`).join('')
                    : `<td class="py-3 px-2 font-mono text-xs font-semibold text-slate-300 text-left">${item.passingScore ?? '&mdash;'}</td>${isDirectMode ? '' : `<td class="py-3 px-4 font-mono text-xs font-semibold text-slate-300 text-center">${item.detailText}</td>`}` }
                <td class="py-3 px-4 text-right font-mono tabular-nums font-bold ${!item.isGraded ? (showPartial ? 'text-radar-300' : 'text-slate-500') : (item.isPassed === true ? 'text-phosphor-400' : (item.isPassed === false ? 'text-rose-400' : 'text-radar-300'))}">${item.isGraded || showPartial ? item.finalScore : '—'}</td>
                <td class="py-3 px-4 text-center">${renderPassBadgeHtml(item.status)}${item.scoreNote ? `<div class="mt-1 text-[10px] text-slate-300">${escapeHtml(item.scoreNote)}</div>` : ''}${failedCatHtml}</td>
            </tr>`;
        }).join('');

        renderPagination(filtered.length, totalPages);
        lucide.createIcons();
    }

    async function refreshPublicLeaderboard(forceFull = false) {
        try {
            const params = new URLSearchParams();
            if (!forceFull && state.examsEtag) params.set('etag', state.examsEtag);
            if (!forceFull && state.participantsRevision) params.set('pRev', state.participantsRevision);
            const url = params.toString() ? `/api/public-leaderboard?${params}` : '/api/public-leaderboard';
            const res = await fetch(url, { cache: 'no-store' });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || 'Failed to load leaderboard.');

            state.loading = false;
            if (data.changed === false) {
                return;
            }

            state.batches = Array.isArray(data.batches) ? data.batches : [];
            state.exams = Array.isArray(data.exams) ? data.exams : [];
            state.grades = data.grades && typeof data.grades === 'object' ? data.grades : {};
            state.participants = Array.isArray(data.participants) ? data.participants : [];
            state.examsEtag = String(data.examsEtag || '');
            state.participantsRevision = String(data.participantsRevision || '');

            renderPublicLeaderboard();
        } catch (err) {
            state.loading = false;
            renderPublicLeaderboard();
        }
    }

    window.refreshPublicLeaderboard = refreshPublicLeaderboard;
    window.renderPublicLeaderboard = renderPublicLeaderboard;
    window.handlePublicBatchChange = function () {
        renderPublicLeaderboard();
    };
    window.handlePublicUnitChange = function () {
        renderPublicLeaderboard();
    };
    window.handlePublicExamSelectChange = function (examId) {
        state.selectedExamId = examId || 'all';
        renderPublicLeaderboard();
    };
    window.__setPublicPage = function (page) {
        state.currentPage = Math.max(1, page);
        renderPublicLeaderboard();
    };
    window.__openParticipantDetail = openParticipantDetail;
    window.__closeParticipantDetail = function () {
        const modal = document.getElementById('participantDetailModal');
        if (!modal) return;
        modal.classList.add('hidden');
        modal.classList.remove('flex');
    };
    window.__openMobileFilterSheet = function (tab = 'exam') {
        state.mobileFilterTab = tab || 'exam';
        const sheet = document.getElementById('mobileFilterSheet');
        if (!sheet) return;
        sheet.classList.remove('hidden');
        sheet.classList.add('flex');
        renderMobileFilterSheet();
        lucide.createIcons({ root: sheet });
    };
    window.__closeMobileFilterSheet = function () {
        const sheet = document.getElementById('mobileFilterSheet');
        if (!sheet) return;
        sheet.classList.add('hidden');
        sheet.classList.remove('flex');
    };
    window.__selectMobileFilter = function (type, value) {
        const batchEl = document.getElementById('rankingBatchFilter');
        const unitEl = document.getElementById('rankingUnitFilter');
        if (type === 'exam') {
            state.selectedExamId = value || 'all';
            renderPublicLeaderboard();
            window.__closeMobileFilterSheet();
        } else if (type === 'batch') {
            if (batchEl) batchEl.value = value || 'all';
            renderPublicLeaderboard();
            window.__closeMobileFilterSheet();
        } else if (type === 'unit') {
            if (unitEl) unitEl.value = value || 'all';
            renderPublicLeaderboard();
            window.__closeMobileFilterSheet();
        }
    };
    window.__syncMobileSearch = function (val) {
        const desktopSearch = document.getElementById('rankingSearchInput');
        if (desktopSearch) desktopSearch.value = val;
        renderPublicLeaderboard();
    };
    window.__resetMobileFilters = function () {
        const desktopSearch = document.getElementById('rankingSearchInput');
        const batchEl = document.getElementById('rankingBatchFilter');
        const unitEl = document.getElementById('rankingUnitFilter');
        if (desktopSearch) desktopSearch.value = '';
        if (batchEl) batchEl.value = 'all';
        if (unitEl) unitEl.value = 'all';
        state.selectedExamId = 'all';
        renderPublicLeaderboard();
        const mobileSearch = document.getElementById('mobileSearchInput');
        if (mobileSearch) mobileSearch.value = '';
    };

    document.addEventListener('DOMContentLoaded', () => {
        lucide.createIcons();
        refreshPublicLeaderboard(true);
        setInterval(() => {
            if (document.visibilityState === 'visible') {
                refreshPublicLeaderboard(false);
            }
        }, POLL_INTERVAL_MS);
    });
})();
