// =========================================================================
// 1. MILITARY RANK HIERARCHY & SORTING ENGINE (TNI AU / TNI)
// =========================================================================
const RANK_HIERARCHY_RULES = [
    // Perwira Tinggi (Pati)
    { weight: 1, patterns: ['marsekal', 'jenderal', 'laksamana'] },
    { weight: 2, patterns: ['marsdya', 'marsekal madya', 'letjen', 'letnan jenderal', 'laksdya'] },
    { weight: 3, patterns: ['marsda', 'marsekal muda', 'mayjen', 'mayor jenderal', 'laksda'] },
    { weight: 4, patterns: ['marsma', 'marsekal pertama', 'brigjen', 'brigadir jenderal', 'laksma'] },
    // Perwira Menengah (Pamen) - check 'letkol' / 'letnan kolonel' before 'kolonel' / 'mayor'
    { weight: 6, patterns: ['letkol', 'letnan kolonel'] },
    { weight: 5, patterns: ['kolonel', 'kol'] },
    { weight: 7, patterns: ['mayor', 'may'] },
    // Perwira Pertama (Pama) - check 'peltu' / 'pelda' before 'letnan'
    { weight: 11, patterns: ['peltu', 'pembantu letnan satu'] },
    { weight: 12, patterns: ['pelda', 'pembantu letnan dua'] },
    { weight: 8, patterns: ['kapten', 'kapt'] },
    { weight: 9, patterns: ['lettu', 'letnan satu'] },
    { weight: 10, patterns: ['letda', 'letnan dua'] },
    // Bintara
    { weight: 13, patterns: ['serma', 'sersan mayor'] },
    { weight: 14, patterns: ['serka', 'sersan kepala'] },
    { weight: 15, patterns: ['sertu', 'sersan satu'] },
    { weight: 16, patterns: ['serda', 'sersan dua'] },
    // Tamtama
    { weight: 17, patterns: ['kopka', 'kopral kepala'] },
    { weight: 18, patterns: ['koptu', 'kopral satu'] },
    { weight: 19, patterns: ['kopda', 'kopral dua'] },
    { weight: 20, patterns: ['praka', 'prajurit kepala'] },
    { weight: 21, patterns: ['pratu', 'prajurit satu'] },
    { weight: 22, patterns: ['prada', 'prajurit dua'] }
];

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
            if (regex.test(normalized)) {
                return rule.weight;
            }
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

    // Stable sort: preserve original Excel / insertion order for identical ranks
    const orderA = typeof a.originalOrder === 'number' ? a.originalOrder : 0;
    const orderB = typeof b.originalOrder === 'number' ? b.originalOrder : 0;
    if (orderA !== orderB) return orderA - orderB;

    return String(a.name || '').localeCompare(String(b.name || ''), 'id', { sensitivity: 'base' });
}

function compareParticipantsForRanking(a, b) {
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

function sortByRank(list) {
    return [...list].sort(compareParticipantsByRank);
}

// =========================================================================
// 2. STATE, CLOUD EXCEL STORAGE & REALTIME SYNC ENGINE
// =========================================================================
const STORAGE_KEY = 'evalrank_pro_enterprise_v5';
const SYNC_CHANNEL_NAME = 'evalrank_realtime_sync_v1';

let appState = {
    participants: [], // { id, nrp, rank, name, position, batch, unit, originalOrder }
    batches: [],      // { id, name, units: [unit1, unit2] }
    exams: [],        // { id, title, questionCount, targetBatches, targetUnits, createdAt }
    activeExamId: null,
    grades: {}        // grades[examId][participantId] = { correctCount: number | null }
};
let participantWorkbookHandle = null;
let participantWorkbookWriteQueue = Promise.resolve();
let pendingParticipantSnapshot = null;
let lastSyncedParticipantSnapshot = null;
let participantWorkbookGeneration = 0;
let examRootDirectoryHandle = null;
let examGradesWriteQueue = Promise.resolve();
let examGradesSaveTimers = new Map();
let examFolderSyncInFlight = false;
let lastExamFolderSyncAt = 0;
const legacyParticipantIds = new Map();

let serverSessionInfo = null;
let syncPollTimer = null;
let syncInFlight = false;
let currentExamsEtag = '';
let currentParticipantsRevision = '';
let currentParticipantsEtag = '';
let lastSyncActivityAt = Date.now();
let lastSyncAttemptAt = 0;
let lastSuccessfulSyncAt = 0;
let syncBroadcastChannel = null;
let realtimeListenersBound = false;
const dirtyGradeEntries = new Map(); // Map<examId, Map<participantId, { record, dirtySeq }>>
let gradeDirtySeqCounter = 0;

function usesLocalWorkbookServer() {
    if (serverSessionInfo && serverSessionInfo.storageMode === 'local') return true;
    if (serverSessionInfo && (serverSessionInfo.storageMode === 'blob' || serverSessionInfo.storageMode === 'none')) return false;
    return location.protocol === 'http:' &&
        (location.hostname === '127.0.0.1' || location.hostname === 'localhost') &&
        location.port === '8765';
}

function usesCloudBlobServer() {
    return !usesLocalWorkbookServer() &&
        Boolean(serverSessionInfo && serverSessionInfo.storageMode === 'blob');
}

function usesSharedServer() {
    return usesLocalWorkbookServer() || usesCloudBlobServer();
}

function usesRealtimeSyncServer() {
    return usesCloudBlobServer() || (usesLocalWorkbookServer() && Boolean(serverSessionInfo?.realtimeSync));
}

function updateLanAccessBadge() {
    const btn = document.getElementById('lanAccessButton');
    const textEl = document.getElementById('lanAccessText');
    if (!btn || !textEl) return;
    const lanUrls = usesLocalWorkbookServer() && Array.isArray(serverSessionInfo?.lanUrls)
        ? serverSessionInfo.lanUrls
        : [];
    if (lanUrls.length === 0) {
        btn.classList.add('hidden');
        return;
    }
    const primaryUrl = lanUrls[0];
    textEl.textContent = primaryUrl.replace(/^https?:\/\//, '');
    btn.title = `Open on other devices (same Wi-Fi/LAN): ${lanUrls.join(', ')} (click to copy)`;
    btn.classList.remove('hidden');
}

async function copyLanAccessUrl() {
    const lanUrls = Array.isArray(serverSessionInfo?.lanUrls) ? serverSessionInfo.lanUrls : [];
    const targetUrl = lanUrls[0] || location.origin;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try {
            await navigator.clipboard.writeText(targetUrl);
            showToast(`LAN URL copied: ${targetUrl} — open on other devices in the same Wi-Fi.`, 'success');
            return;
        } catch {
            // Fall through to prompt fallback when clipboard permission is unavailable over HTTP
        }
    }
    window.prompt('Open this LAN URL on other devices in the same Wi-Fi:', targetUrl);
}

function setSyncUiStatus(state, customText = '') {
    const dot = document.getElementById('syncStatusDot');
    const text = document.getElementById('syncStatusText');
    const icon = document.getElementById('syncStatusIcon');
    const btn = document.getElementById('syncStatusButton');
    if (!dot || !text || !btn) return;

    const timeLabel = lastSuccessfulSyncAt
        ? new Date(lastSuccessfulSyncAt).toLocaleTimeString('en-US')
        : '';
    const isLocal = usesLocalWorkbookServer();
    const storageDesc = isLocal ? 'LAN Excel server' : 'Excel cloud storage';

    const styles = {
        synced: {
            dot: 'bg-emerald-500',
            text: customText || (isLocal ? 'LAN Sync' : 'Live Sync'),
            spin: false,
            title: timeLabel ? `Synced with ${storageDesc} at ${timeLabel}. Click to sync now.` : `Synced with ${storageDesc}. Click to sync now.`
        },
        syncing: {
            dot: 'bg-brand-500 animate-pulse',
            text: customText || 'Syncing...',
            spin: true,
            title: 'Checking for updates across devices...'
        },
        saving: {
            dot: 'bg-amber-500 animate-pulse',
            text: customText || 'Saving...',
            spin: true,
            title: `Saving changes to ${storageDesc}...`
        },
        local: {
            dot: 'bg-sky-500',
            text: customText || 'Local Server',
            spin: false,
            title: 'Connected to local EvalRankServer. Click to reload.'
        },
        offline: {
            dot: 'bg-amber-500',
            text: customText || 'Browser Only',
            spin: false,
            title: 'Data stored in this browser only. Configure BLOB_READ_WRITE_TOKEN for cross-device sync.'
        },
        error: {
            dot: 'bg-rose-500',
            text: customText || 'Sync Error',
            spin: false,
            title: customText || 'Failed to sync with server. Click to retry.'
        }
    };

    const cfg = styles[state] || styles.offline;
    dot.className = `w-2 h-2 rounded-full shrink-0 ${cfg.dot}`;
    text.textContent = cfg.text;
    btn.title = cfg.title;
    if (icon) {
        icon.classList.toggle('animate-spin', Boolean(cfg.spin));
    }
}

function markSyncActivity() {
    const prev = lastSyncActivityAt;
    lastSyncActivityAt = Date.now();
    if (usesRealtimeSyncServer() && (Date.now() - prev) > 30000) {
        scheduleNextSyncPoll();
    }
}

function getAdaptivePollDelayMs() {
    const idleMs = Date.now() - lastSyncActivityAt;
    if (usesLocalWorkbookServer()) {
        return idleMs < 60 * 1000 ? 2000 : 4000;
    }
    if (idleMs < 2 * 60 * 1000) return 3000;
    if (idleMs < 10 * 60 * 1000) return 10000;
    return 20000;
}

function scheduleNextSyncPoll() {
    if (syncPollTimer) {
        clearTimeout(syncPollTimer);
        syncPollTimer = null;
    }
    if (!usesRealtimeSyncServer() || document.hidden) return;
    syncPollTimer = setTimeout(() => {
        runCloudSync({ reason: 'poll' });
    }, getAdaptivePollDelayMs());
}

function broadcastSyncHint(payload = {}) {
    if (syncBroadcastChannel) {
        try {
            syncBroadcastChannel.postMessage({ ...payload, ts: Date.now() });
        } catch {
            // Ignore broadcast failures in restricted contexts
        }
    }
}

function setupRealtimeSyncListeners() {
    if (realtimeListenersBound) return;
    realtimeListenersBound = true;

    if (typeof BroadcastChannel === 'function') {
        try {
            syncBroadcastChannel = new BroadcastChannel(SYNC_CHANNEL_NAME);
            syncBroadcastChannel.onmessage = () => {
                if (usesRealtimeSyncServer()) {
                    markSyncActivity();
                    runCloudSync({ reason: 'broadcast', forceParticipants: true });
                } else if (usesLocalWorkbookServer()) {
                    loadExamsFromLocalServer(true);
                    loadParticipantsFromLocalServer(true);
                }
            };
        } catch {
            syncBroadcastChannel = null;
        }
    }

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            if (usesRealtimeSyncServer()) {
                flushAllPendingGradeSaves({ keepalive: true });
                if (syncPollTimer) {
                    clearTimeout(syncPollTimer);
                    syncPollTimer = null;
                }
            }
        } else if (document.visibilityState === 'visible') {
            if (usesRealtimeSyncServer()) {
                markSyncActivity();
                if (Date.now() - lastSyncAttemptAt >= 1000) {
                    runCloudSync({ reason: 'visible' });
                } else {
                    scheduleNextSyncPoll();
                }
            }
        }
    });

    window.addEventListener('pagehide', () => {
        if (usesRealtimeSyncServer()) {
            flushAllPendingGradeSaves({ keepalive: true });
        }
    });

    window.addEventListener('focus', () => {
        if (usesRealtimeSyncServer()) {
            markSyncActivity();
            if (Date.now() - lastSyncAttemptAt >= 1200) {
                runCloudSync({ reason: 'focus' });
            }
            return;
        }
        if (!usesLocalWorkbookServer()) return;
        if (Date.now() - lastExamFolderSyncAt < 2500) return;
        if (examGradesSaveTimers.size > 0) return;
        const activeEl = document.activeElement;
        if (activeEl && activeEl.classList && (activeEl.classList.contains('grade-input') || activeEl.tagName === 'INPUT')) return;
        const anyModalOpen = ['examModal', 'participantModal', 'importParticipantsModal', 'confirmModal'].some(id => {
            const modal = document.getElementById(id);
            return modal && !modal.classList.contains('hidden');
        });
        if (!anyModalOpen) loadExamsFromLocalServer(true);
    });
}

async function manualSyncNow() {
    if (usesRealtimeSyncServer()) {
        markSyncActivity();
        await runCloudSync({ reason: 'manual', forceParticipants: true, showSpin: true });
        showToast('Synced latest Excel and exam data.', 'success');
        return;
    }
    if (usesLocalWorkbookServer()) {
        await Promise.all([
            loadParticipantsFromLocalServer(),
            loadExamsFromLocalServer(false)
        ]);
        showToast('Reloaded data from local server.', 'success');
        return;
    }
    if (participantWorkbookHandle) {
        await refreshParticipantWorkbook();
        return;
    }
    showToast('Cloud Excel sync requires BLOB_READ_WRITE_TOKEN in Vercel.', 'warning');
}

async function authFetch(url, options = {}) {
    const res = await fetch(url, {
        credentials: 'same-origin',
        ...options
    });
    if (res.status === 401) {
        if (typeof window.handleUnauthorized === 'function') {
            window.handleUnauthorized('Session expired. Please sign in again.');
        }
        throw new Error('Authentication required.');
    }
    return res;
}

function createParticipantId(nrp, rowIndex) {
    const normalizedNrp = String(nrp || '').trim();
    return normalizedNrp
        ? `p_nrp_${encodeURIComponent(normalizedNrp).replace(/'/g, '%27')}`
        : `p_row_${rowIndex}`;
}

function initApp(sessionInfo) {
    serverSessionInfo = sessionInfo || window.__EVALRANK_SESSION_INFO__ || serverSessionInfo || {};
    dirtyGradeEntries.clear();
    if (syncPollTimer) {
        clearTimeout(syncPollTimer);
        syncPollTimer = null;
    }
    currentExamsEtag = '';
    currentParticipantsRevision = '';
    currentParticipantsEtag = '';

    const saved = localStorage.getItem(STORAGE_KEY);
    const isShared = usesSharedServer();
    const isLocalServer = usesLocalWorkbookServer();
    const isCloudBlob = usesCloudBlobServer();

    if (saved) {
        try {
            const parsed = JSON.parse(saved);
            if (!isShared) {
                (parsed.participants || []).forEach((participant, index) => {
                    const nrp = String(participant.nrp || '').trim();
                    const id = participant.id || participant.uid || createParticipantId(nrp, index);
                    if (nrp) legacyParticipantIds.set(nrp, id);
                });
            }
            appState = {
                ...appState,
                activeExamId: parsed.activeExamId || null,
                participants: (!isShared && Array.isArray(parsed.participants)) ? parsed.participants : [],
                batches: (!isShared && Array.isArray(parsed.batches)) ? normalizeBatchesClient(parsed.batches) : [],
                exams: (!isShared && Array.isArray(parsed.exams)) ? parsed.exams : [],
                grades: (!isShared && parsed.grades) ? parsed.grades : {}
            };
        } catch (e) {
            console.error('Failed to parse saved state:', e);
        }
    } else {
        appState = { participants: [], batches: [], exams: [], activeExamId: null, grades: {} };
    }

    appState.batches = Array.isArray(appState.batches) ? normalizeBatchesClient(appState.batches) : [];
    appState.exams = Array.isArray(appState.exams) ? appState.exams : [];
    appState.grades = appState.grades || {};

    if (!isShared) {
        const starterExam = appState.exams.find(exam =>
            exam.title === 'Preliminary Training GCI Batch 2 Assessment' &&
            !exam.folderName &&
            Object.keys(appState.grades[exam.id] || {}).length === 0
        );
        if (starterExam) {
            appState.exams = appState.exams.filter(exam => exam.id !== starterExam.id);
            delete appState.grades[starterExam.id];
        }
    }
    appState.activeExamId = appState.exams.some(exam => exam.id === appState.activeExamId)
        ? appState.activeExamId
        : (appState.exams[0]?.id || null);

    const cloudBanner = document.getElementById('cloudStorageWarningBanner');
    if (cloudBanner) {
        const showUnconfiguredBanner = !isLocalServer && !isCloudBlob &&
            (location.protocol === 'http:' || location.protocol === 'https:');
        cloudBanner.classList.toggle('hidden', !showUnconfiguredBanner);
    }

    saveState();
    setupDragAndDrop();
    setupModalListeners();
    setupRealtimeSyncListeners();
    updateLanAccessBadge();
    renderAll();
    switchTab(getTabFromLocation(), { replaceUrl: true });

    if (usesRealtimeSyncServer()) {
        setSyncUiStatus('syncing', 'Connecting...');
        Promise.all([
            loadParticipantsFromLocalServer(true),
            loadExamsFromLocalServer(false)
        ]).then(() => {
            lastSuccessfulSyncAt = Date.now();
            setSyncUiStatus('synced');
            scheduleNextSyncPoll();
        }).catch(() => {
            setSyncUiStatus('error');
            scheduleNextSyncPoll();
        });
    } else if (isLocalServer) {
        setSyncUiStatus('local');
        restoreParticipantWorkbook();
        loadExamsFromLocalServer();
    } else {
        setSyncUiStatus('offline');
        restoreParticipantWorkbook();
        restoreExamDirectory();
    }
}

function saveState() {
    try {
        const stateToStore = usesSharedServer()
            ? { activeExamId: appState.activeExamId }
            : { ...appState, participants: participantWorkbookHandle ? [] : appState.participants };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(stateToStore));
    } catch (e) {
        showToast('Unable to save changes to browser localStorage.', 'error');
    }
    const participantSnapshot = JSON.stringify(appState.participants);
    if (usesLocalWorkbookServer() && !usesRealtimeSyncServer() && lastSyncedParticipantSnapshot !== null) {
        queueLocalWorkbookSave(participantSnapshot);
    } else if (!usesSharedServer() && participantWorkbookHandle) {
        queueParticipantWorkbookSave(participantSnapshot);
    }
}

function normalizeStringListClient(rawList) {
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

function normalizeBatchesClient(rawBatches) {
    if (!Array.isArray(rawBatches)) return [];
    const usedNames = new Set();
    const usedUnits = new Set();
    const out = [];
    rawBatches.forEach((raw, idx) => {
        const name = String(raw?.name || '').trim().slice(0, 80);
        if (!name) return;
        const nameLower = name.toLowerCase();
        if (usedNames.has(nameLower)) return;
        usedNames.add(nameLower);

        const units = [];
        normalizeStringListClient(raw?.units).forEach(unit => {
            const unitLower = unit.toLowerCase();
            if (usedUnits.has(unitLower) || units.length >= 2) return;
            usedUnits.add(unitLower);
            units.push(unit);
        });
        out.push({
            id: String(raw?.id || `batch_${idx + 1}`),
            name,
            units
        });
    });
    return out;
}

function normalizeServerExamsPayload(result) {
    const examsRaw = Array.isArray(result.exams)
        ? result.exams
        : (result.exams ? [result.exams] : []);
    const normalizedBatches = Array.isArray(result.batches)
        ? normalizeBatchesClient(result.batches)
        : null;
    const normalizedExams = examsRaw.map(ex => {
        const scoringMode = ['direct', 'category', 'entryTest', 'englishTest', 'finalTest'].includes(ex.scoringMode)
            ? ex.scoringMode
            : 'questions';
        const isCategoryMode = isCategoryScoringMode(scoringMode);
        const categoryInputMode = isCategoryMode && ex.categoryInputMode === 'direct' ? 'direct' : 'questions';
        const requireAllCategoriesPass = scoringMode === 'entryTest' ||
            (isCategoryMode && scoringMode !== 'englishTest' && Boolean(ex.requireAllCategoriesPass));
        const rawCategories = isCategoryMode && Array.isArray(ex.categories) ? ex.categories : [];
        const categories = rawCategories.map((cat, idx) => {
            if (categoryInputMode === 'direct') {
                const hasExplicitCatPass = cat.passingScore !== null && cat.passingScore !== undefined && cat.passingScore !== '';
                const pVal = hasExplicitCatPass ? parseFloat(cat.passingScore) : NaN;
                const passingScore = hasExplicitCatPass && Number.isFinite(pVal)
                    ? Math.min(100, Math.max(0, formatCleanNumber(pVal)))
                    : (cat.passingScore === undefined && requireAllCategoriesPass ? 75 : null);
                return {
                    id: String(cat.id || `entry_category_${idx + 1}`),
                    name: String(cat.name || `Category ${idx + 1}`),
                    passingScore
                };
            }
            const tq = Math.max(1, parseInt(cat.totalQuestions, 10) || 10);
            const mc = Math.min(tq, Math.max(0, parseInt(cat.minCorrect, 10) || 0));
            return {
                id: String(cat.id || `entry_category_${idx + 1}`),
                name: String(cat.name || `Category ${idx + 1}`),
                totalQuestions: tq,
                minCorrect: mc
            };
        });
        const categoryQuestionCount = categoryInputMode === 'questions'
            ? categories.reduce((sum, category) => sum + Math.max(0, parseInt(category.totalQuestions, 10) || 0), 0)
            : null;
        const questionCount = scoringMode === 'direct' || (isCategoryMode && categoryInputMode === 'direct')
            ? null
            : (isCategoryMode
                ? categoryQuestionCount
                : Math.max(1, parseInt(ex.questionCount, 10) || 44));
        const rawMinCorrect = scoringMode === 'questions' && ex.minCorrect !== undefined && ex.minCorrect !== null
            ? parseInt(ex.minCorrect, 10)
            : NaN;
        const minCorrect = scoringMode === 'questions' && Number.isInteger(rawMinCorrect)
            ? Math.min(questionCount, Math.max(0, rawMinCorrect))
            : null;
        const overallPassingCorrect = isCategoryMode && categoryInputMode === 'questions'
            ? categories.reduce((sum, category) => sum + (parseInt(category.minCorrect, 10) || 0), 0)
            : null;
        const rawExplicitPassing = ex.passingScore === null || ex.passingScore === '' ? NaN : parseFloat(ex.passingScore);
        const hasExplicitPassing = !isNaN(rawExplicitPassing);
        const hasNullPassing = ex.passingScore === null || ex.passingScore === '';
        const computedCategoryDefaultPassing = categoryInputMode === 'direct'
            ? (categories.length > 0
                ? getAverageCategoryPassingScore(categories)
                : (requireAllCategoriesPass ? 75 : null))
            : (questionCount > 0 ? formatCleanNumber((overallPassingCorrect / questionCount) * 100) : 0);
        const computedPassingScore = scoringMode === 'englishTest' ? null : isCategoryMode
            ? (!requireAllCategoriesPass
                ? (hasNullPassing ? null : (hasExplicitPassing ? Math.min(100, Math.max(0, formatCleanNumber(rawExplicitPassing))) : computedCategoryDefaultPassing))
                : (hasNullPassing && overallPassingCorrect === 0 ? null : computedCategoryDefaultPassing))
            : (scoringMode === 'questions' && minCorrect !== null && questionCount > 0
                ? formatCleanNumber((minCorrect / questionCount) * 100)
                : (hasNullPassing ? null : getExamPassingScore(ex)));
        const normalized = {
            id: String(ex.id),
            title: String(ex.title || ex.folderName || 'Exam'),
            folderName: String(ex.folderName || createExamFolderName(String(ex.title || 'Exam'))),
            scoringMode,
            questionCount,
            ...(minCorrect !== null ? { minCorrect } : {}),
            passingScore: computedPassingScore,
            targetBatches: normalizeStringListClient(ex.targetBatches),
            targetUnits: normalizeStringListClient(ex.targetUnits),
            createdAt: ex.createdAt || new Date().toISOString()
        };
        if (isCategoryMode) {
            normalized.categories = categories;
            normalized.categoryInputMode = categoryInputMode;
            normalized.requireAllCategoriesPass = requireAllCategoriesPass;
            if (overallPassingCorrect !== null) {
                normalized.overallPassingCorrect = overallPassingCorrect;
            }
        }
        return normalized;
    });
    const normalizedGrades = {};
    const rawGrades = result.grades || {};
    normalizedExams.forEach(ex => {
        const g = rawGrades[ex.id];
        if (!isCategoryScoringMode(ex.scoringMode) || !g || typeof g !== 'object') {
            normalizedGrades[ex.id] = (g && typeof g === 'object') ? JSON.parse(JSON.stringify(g)) : {};
            return;
        }
        const isCatDirect = ex.categoryInputMode === 'direct';
        normalizedGrades[ex.id] = Object.fromEntries(Object.entries(g).map(([participantId, record]) => {
            const rawCounts = record?.categoryCorrectCounts || {};
            const categoryCorrectCounts = Object.fromEntries(ex.categories.map(category => {
                const rawValue = rawCounts[category.id];
                const parsed = rawValue === null || rawValue === undefined || rawValue === '' ? null : Number(rawValue);
                if (isCatDirect) {
                    return [category.id, parsed !== null && Number.isFinite(parsed)
                        ? formatCleanNumber(Math.max(0, parsed))
                        : null];
                }
                return [category.id, Number.isInteger(parsed)
                    ? Math.min(category.totalQuestions, Math.max(0, parsed))
                    : null];
            }));
            return [participantId, { categoryCorrectCounts }];
        }));
    });
    return { normalizedExams, normalizedGrades, normalizedBatches };
}

function applyRemoteExamsState(remoteExams, remoteGrades, silent = true, remoteBatches = undefined) {
    const { normalizedExams, normalizedGrades, normalizedBatches } = normalizeServerExamsPayload({
        batches: remoteBatches,
        exams: remoteExams,
        grades: remoteGrades
    });

    // Preserve any local unsaved/in-flight dirty grade edits so typing is never clobbered
    const examById = new Map(normalizedExams.map(ex => [ex.id, ex]));
    dirtyGradeEntries.forEach((pMap, examId) => {
        if (!examById.has(examId)) {
            dirtyGradeEntries.delete(examId);
            return;
        }
        if (!normalizedGrades[examId]) normalizedGrades[examId] = {};
        pMap.forEach((entry, pid) => {
            normalizedGrades[examId][pid] = { ...entry.record };
        });
    });

    const prevBatchesJson = JSON.stringify(appState.batches || []);
    let nextBatches = normalizedBatches !== null ? normalizedBatches : (appState.batches || []);
    if (Array.isArray(appState.participants) && appState.participants.length > 0) {
        nextBatches = buildSyncedBatchesFromParticipantsClient(nextBatches, appState.participants);
    }
    const nextBatchesJson = JSON.stringify(nextBatches);
    const prevExamsJson = JSON.stringify(appState.exams);
    const nextExamsJson = JSON.stringify(normalizedExams);
    const prevGradesJson = JSON.stringify(appState.grades);
    const nextGradesJson = JSON.stringify(normalizedGrades);
    const batchesChanged = prevBatchesJson !== nextBatchesJson;
    const examsChanged = prevExamsJson !== nextExamsJson;
    const gradesChanged = prevGradesJson !== nextGradesJson;

    if (silent && !batchesChanged && !examsChanged && !gradesChanged) {
        return false;
    }

    const hadActiveId = appState.activeExamId;
    appState.batches = nextBatches;
    appState.exams = normalizedExams;
    appState.grades = normalizedGrades;
    appState.activeExamId = normalizedExams.some(ex => ex.id === hadActiveId)
        ? hadActiveId
        : (normalizedExams[0]?.id || null);

    if (silent && hadActiveId && !normalizedExams.some(ex => ex.id === hadActiveId)) {
        showToast('Active exam was removed on another device.', 'info');
    }

    saveState();

    const activeEl = document.activeElement;
    const isTypingGradeInput = Boolean(
        activeEl &&
        activeEl.classList &&
        activeEl.classList.contains('grade-input') &&
        document.getElementById('gradingTableBody')?.contains(activeEl)
    );

    if (isTypingGradeInput && !examsChanged && currentActiveTab === 'grading') {
        const activeExam = getActiveExam();
        if (activeExam) {
            const activeInputId = activeEl.id;
            const examGrades = appState.grades[activeExam.id] || {};
            const mode = getExamScoringMode(activeExam);
            if (isCategoryScoringMode(mode)) {
                const cats = activeExam.categories || [];
                appState.participants.forEach(p => {
                    if (dirtyGradeEntries.get(activeExam.id)?.has(p.id)) return;
                    const counts = examGrades[p.id]?.categoryCorrectCounts || {};
                    let updatedRow = false;
                    cats.forEach(category => {
                        const inputId = `input-entry-${category.id}-${p.id}`;
                        if (inputId === activeInputId) return;
                        const inputEl = document.getElementById(inputId);
                        if (inputEl) {
                            const val = counts[category.id];
                            const nextVal = (val !== null && val !== undefined) ? String(val) : '';
                            if (inputEl.value !== nextVal) {
                                inputEl.value = nextVal;
                            }
                            updatedRow = true;
                        }
                    });
                    if (updatedRow) updateRowDisplayOnly(activeExam, p.id);
                });
            } else {
                const field = mode === 'direct' ? 'directScore' : 'correctCount';
                const prefix = mode === 'direct' ? 'input-direct-' : 'input-correct-';

                appState.participants.forEach(p => {
                    const inputId = `${prefix}${p.id}`;
                    if (inputId === activeInputId) return;
                    if (dirtyGradeEntries.get(activeExam.id)?.has(p.id)) return;
                    const inputEl = document.getElementById(inputId);
                    if (inputEl) {
                        const rec = examGrades[p.id];
                        const nextVal = (rec && rec[field] !== null && rec[field] !== undefined) ? String(rec[field]) : '';
                        if (inputEl.value !== nextVal) {
                            inputEl.value = nextVal;
                        }
                        updateRowDisplayOnly(activeExam, p.id);
                    }
                });
            }
            renderChromeAndMetrics();
            return true;
        }
    }

    let focusedId = null;
    let selStart = null;
    let selEnd = null;
    if (isTypingGradeInput) {
        focusedId = activeEl.id;
        try {
            selStart = activeEl.selectionStart;
            selEnd = activeEl.selectionEnd;
        } catch {
            // Number inputs may not support selectionStart in some browsers
        }
    }

    renderAll();

    if (focusedId) {
        const restoredEl = document.getElementById(focusedId);
        if (restoredEl) {
            restoredEl.focus();
            if (selStart !== null && selEnd !== null) {
                try { restoredEl.setSelectionRange(selStart, selEnd); } catch { }
            }
        }
    }
    return true;
}

async function runCloudSync({ reason = 'poll', forceParticipants = false, showSpin = false } = {}) {
    if (!usesRealtimeSyncServer() || syncInFlight) return;
    if (!document.getElementById('activeExamSelect')) return;

    syncInFlight = true;
    lastSyncAttemptAt = Date.now();
    if (showSpin) setSyncUiStatus('syncing');

    try {
        const params = new URLSearchParams();
        if (currentExamsEtag) params.set('etag', currentExamsEtag);
        if (currentParticipantsRevision) params.set('pRev', currentParticipantsRevision);

        const response = await authFetch(`/api/sync?${params.toString()}`, { cache: 'no-store' });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) {
            throw new Error(result.error || 'Sync failed.');
        }

        lastExamFolderSyncAt = Date.now();
        lastSuccessfulSyncAt = Date.now();

        if (result.changed) {
            markSyncActivity();
            if (result.examsEtag) currentExamsEtag = String(result.examsEtag);
            applyRemoteExamsState(result.exams, result.grades, true, result.batches);
            const nextPRev = result.participantsRevision !== undefined ? String(result.participantsRevision) : '';
            const needParticipants = forceParticipants || (nextPRev && nextPRev !== currentParticipantsRevision);
            if (nextPRev) currentParticipantsRevision = nextPRev;
            if (needParticipants) {
                await loadParticipantsFromLocalServer(true);
            }
        } else {
            if (result.examsEtag) currentExamsEtag = String(result.examsEtag);
            if (forceParticipants) {
                await loadParticipantsFromLocalServer(true);
            }
        }

        if (examGradesSaveTimers.size === 0) {
            setSyncUiStatus('synced');
        }
    } catch (error) {
        if (error.message !== 'Authentication required.') {
            console.warn(`Sync (${reason}) failed:`, error);
            setSyncUiStatus('error', error.message || 'Sync Error');
        }
    } finally {
        syncInFlight = false;
        scheduleNextSyncPoll();
    }
}

async function loadExamsFromLocalServer(silent = false) {
    if (!usesSharedServer() || examFolderSyncInFlight) return;
    examFolderSyncInFlight = true;
    try {
        const response = await authFetch('/api/exams', { cache: 'no-store' });
        const result = await response.json();
        if (!response.ok) {
            if (response.status === 404 && usesLocalWorkbookServer()) {
                throw new Error('Local server is outdated. Please double-click Buka EvalRank.bat to restart the server.');
            }
            throw new Error(result.error || 'Failed to read exams data.');
        }
        if (result.examsEtag) currentExamsEtag = String(result.examsEtag);
        if (result.participantsRevision !== undefined) {
            currentParticipantsRevision = String(result.participantsRevision);
        }
        lastExamFolderSyncAt = Date.now();
        lastSuccessfulSyncAt = Date.now();
        applyRemoteExamsState(result.exams, result.grades, silent, result.batches);
    } catch (error) {
        console.error('Unable to load exams from server:', error);
        if (!silent) showToast(`Failed to load exams: ${error.message}`, 'error');
        if (usesRealtimeSyncServer()) setSyncUiStatus('error', error.message);
    } finally {
        examFolderSyncInFlight = false;
    }
}

function flushExamGradesSave(examId, { keepalive = false } = {}) {
    if (examGradesSaveTimers.has(examId)) {
        clearTimeout(examGradesSaveTimers.get(examId));
        examGradesSaveTimers.delete(examId);
    }

    if (usesRealtimeSyncServer()) {
        const dirtyMap = dirtyGradeEntries.get(examId);
        if (!dirtyMap || dirtyMap.size === 0) return;

        const latestExam = appState.exams.find(e => e.id === examId);
        if (!latestExam) {
            dirtyGradeEntries.delete(examId);
            return;
        }

        const changes = {};
        const sentSeqs = new Map();
        dirtyMap.forEach((entry, pid) => {
            changes[pid] = { ...entry.record };
            sentSeqs.set(pid, entry.dirtySeq);
        });

        const payload = JSON.stringify({
            examId: latestExam.id,
            folderName: latestExam.folderName || createExamFolderName(latestExam.title),
            exam: latestExam,
            changes
        });

        if (keepalive && navigator.onLine !== false) {
            fetch('/api/exam-grades', {
                method: 'PATCH',
                credentials: 'same-origin',
                keepalive: true,
                headers: { 'Content-Type': 'application/json' },
                body: payload
            }).catch(() => undefined);
            return;
        }

        setSyncUiStatus('saving', 'Saving...');
        examGradesWriteQueue = examGradesWriteQueue
            .catch(() => undefined)
            .then(async () => {
                const response = await authFetch('/api/exam-grades', {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: payload
                });
                const result = await response.json().catch(() => ({}));
                if (!response.ok) {
                    if (response.status === 409 && result.code === 'EXAM_MODE_CHANGED') {
                        dirtyGradeEntries.delete(examId);
                        showToast(result.error || 'Exam scoring mode changed on another device.', 'warning');
                        await runCloudSync({ reason: 'conflict', showSpin: true });
                        return;
                    }
                    if (response.status === 404 && result.code === 'EXAM_NOT_FOUND') {
                        dirtyGradeEntries.delete(examId);
                        showToast(result.error || 'Exam was deleted on another device.', 'warning');
                        await runCloudSync({ reason: 'conflict', showSpin: true });
                        return;
                    }
                    throw new Error(result.error || 'Failed to save exam grades.');
                }

                const currentDirty = dirtyGradeEntries.get(examId);
                if (currentDirty) {
                    sentSeqs.forEach((seq, pid) => {
                        if (currentDirty.get(pid)?.dirtySeq === seq) {
                            currentDirty.delete(pid);
                        }
                    });
                    if (currentDirty.size === 0) {
                        dirtyGradeEntries.delete(examId);
                    }
                }

                if (result.examsEtag) currentExamsEtag = String(result.examsEtag);
                if (result.grades && typeof result.grades === 'object') {
                    const mergedExamGrades = { ...result.grades };
                    const remainingDirty = dirtyGradeEntries.get(examId);
                    if (remainingDirty) {
                        remainingDirty.forEach((entry, pid) => {
                            mergedExamGrades[pid] = { ...entry.record };
                        });
                    }
                    appState.grades[examId] = mergedExamGrades;
                }

                if (usesLocalWorkbookServer()) {
                    await exportResultsToExcel(examId, true);
                }

                lastExamFolderSyncAt = Date.now();
                lastSuccessfulSyncAt = Date.now();
                if (dirtyGradeEntries.size === 0 && examGradesSaveTimers.size === 0) {
                    setSyncUiStatus('synced');
                }
                broadcastSyncHint({ type: 'grades-updated', examId });
            })
            .catch(error => {
                if (error.message !== 'Authentication required.') {
                    console.error('Unable to save exam grades:', error);
                    setSyncUiStatus('error', error.message);
                    showToast(`Failed to save grades: ${error.message}`, 'error');
                }
            });
        return examGradesWriteQueue;
    }

    if (!usesLocalWorkbookServer()) return Promise.resolve();
    const latestExam = appState.exams.find(e => e.id === examId);
    if (!latestExam) return Promise.resolve();
    const folderName = latestExam.folderName || createExamFolderName(latestExam.title);
    const payload = JSON.stringify({
        folderName,
        exam: latestExam,
        grades: appState.grades[examId] || {}
    });
    examGradesWriteQueue = examGradesWriteQueue
        .catch(() => undefined)
        .then(async () => {
            const response = await authFetch('/api/exam-grades', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: payload
            });
            if (!response.ok) {
                if (response.status === 404) {
                    throw new Error('Local server needs restart. Please re-run Buka EvalRank.bat.');
                }
                const err = await response.json().catch(() => ({}));
                throw new Error(err.error || 'Failed to save exam grades.');
            }
            await exportResultsToExcel(examId, true);
            lastExamFolderSyncAt = Date.now();
            broadcastSyncHint({ type: 'grades-updated', examId });
        })
        .catch(error => {
            console.error('Unable to save exam grades to folder:', error);
            showToast(`Failed to save grades to exam folder: ${error.message}`, 'error');
        });
    return examGradesWriteQueue;
}

function flushAllPendingGradeSaves(options = {}) {
    Array.from(examGradesSaveTimers.keys()).forEach(examId => {
        flushExamGradesSave(examId, options);
    });
}

function queueExamGradesSave(exam) {
    if (!usesSharedServer() || !exam) return;
    const examId = exam.id;
    if (examGradesSaveTimers.has(examId)) {
        clearTimeout(examGradesSaveTimers.get(examId));
    }
    const delayMs = usesCloudBlobServer() ? 450 : 250;
    if (usesRealtimeSyncServer()) setSyncUiStatus('saving', 'Saving...');
    const timer = setTimeout(() => {
        flushExamGradesSave(examId, { keepalive: false });
    }, delayMs);
    examGradesSaveTimers.set(examId, timer);
}

function setParticipantWorkbookStatus(message, state = 'idle') {
    const status = document.getElementById('participantWorkbookStatus');
    if (!status) return;
    status.textContent = message;
    status.className = `text-xs mt-0.5 ${state === 'error' ? 'text-rose-700' : state === 'saving' ? 'text-amber-700' : state === 'connected' ? 'text-emerald-700' : 'text-slate-600'}`;
}

function sanitizeExamFolderSegmentClient(segment) {
    const safe = String(segment || '').replace(/[<>:"/\\|?*\x00-\x1F]/g, '').trim().replace(/[. ]+$/g, '');
    if (!safe || safe === '.' || safe === '..') return '';
    return safe;
}

function sanitizeExamFolderName(title) {
    const cleanParts = String(title || '').split(/[\\/]+/)
        .map(sanitizeExamFolderSegmentClient)
        .filter(Boolean);
    if (cleanParts.length === 0) return 'Exam';
    if (cleanParts.length > 2) return `${cleanParts[0]}/${cleanParts.slice(1).join(' ')}`;
    return cleanParts.join('/');
}

function createExamFolderName(title) {
    return sanitizeExamFolderName(title);
}

function getExamBatchFolderNameClient(exam) {
    const scope = getEffectiveExamBatchScopeClient(exam || {});
    if (scope.allBatches || scope.keys.size === 0) {
        const known = getAllKnownBatches();
        if (known.length === 1) return formatBatchFilterOptionLabel(known[0]);
        return '';
    }
    const labels = Array.from(scope.keys).map(k => {
        if (k === '__unassigned__') return 'Unassigned Batch';
        return formatBatchFilterOptionLabel(scope.labelsByKey.get(k) || k);
    }).filter(Boolean);
    if (labels.length === 0) return '';
    labels.sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }));
    return sanitizeExamFolderSegmentClient(labels.join(' & ')) || '';
}

function allocateUniqueExamFolderNameClient(title, excludeExamId = '', batchFolderName = '') {
    const leafInput = String(title || '').split(/[\\/]+/).pop() || 'Exam';
    const leafBase = sanitizeExamFolderSegmentClient(leafInput) || 'Exam';
    const cleanBatch = batchFolderName ? sanitizeExamFolderSegmentClient(batchFolderName) : '';
    const base = cleanBatch ? `${cleanBatch}/${leafBase}` : leafBase;
    const usedLower = new Set(
        (appState.exams || [])
            .filter(ex => !excludeExamId || ex.id !== excludeExamId)
            .map(ex => String(ex.folderName || '').trim().toLowerCase())
            .filter(Boolean)
    );
    if (!usedLower.has(base.toLowerCase())) return base;
    let suffix = 2;
    let cand = `${base}_${suffix}`;
    while (usedLower.has(cand.toLowerCase())) {
        suffix++;
        cand = `${base}_${suffix}`;
    }
    return cand;
}

async function ensureNestedExamDirectoryHandle(rootDir, folderPath, create = true) {
    let dir = rootDir;
    const segments = sanitizeExamFolderName(folderPath).split('/').filter(Boolean);
    for (const seg of segments) {
        dir = await dir.getDirectoryHandle(seg, { create });
    }
    return dir;
}

async function createExamFolder(examPayload) {
    const title = typeof examPayload === 'string' ? examPayload : examPayload.title;
    const batchFolder = typeof examPayload === 'object' ? getExamBatchFolderNameClient(examPayload) : '';
    const folderName = allocateUniqueExamFolderNameClient(title, examPayload?.id || '', batchFolder);
    if (usesSharedServer()) {
        const body = typeof examPayload === 'string'
            ? { folderName }
            : { ...examPayload, folderName };
        const response = await authFetch('/api/exam-folders', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Failed to create exam.');
        if (result.examsEtag) currentExamsEtag = String(result.examsEtag);
        markSyncActivity();
        broadcastSyncHint({ type: 'exam-created', id: result.id });
        return result.folderName;
    }
    try {
        const rootDir = await ensureExamRootDirectoryHandle();
        if (rootDir) {
            await ensureNestedExamDirectoryHandle(rootDir, folderName, true);
        }
    } catch (error) {
        console.warn('Skipping local directory sync in browser mode:', error);
    }
    return folderName;
}

async function ensureExamRootDirectoryHandle() {
    if (!window.showDirectoryPicker || !window.indexedDB) return null;
    if (!examRootDirectoryHandle) {
        examRootDirectoryHandle = await getStoredDirectoryHandle('exam-root-directory');
    }
    if (!examRootDirectoryHandle) return null;
    if (await examRootDirectoryHandle.queryPermission({ mode: 'readwrite' }) !== 'granted') {
        return null;
    }
    return examRootDirectoryHandle;
}

async function renameExamFolder(oldFolderName, updatedExam, examGrades) {
    const newTitle = typeof updatedExam === 'string' ? updatedExam : updatedExam.title;
    const examId = typeof updatedExam === 'object' ? (updatedExam?.id || '') : '';
    const prevExam = (appState.exams || []).find(ex => (examId && ex.id === examId) || ex.folderName === oldFolderName);
    const nextBatchFolder = typeof updatedExam === 'object' ? getExamBatchFolderNameClient(updatedExam) : '';
    const prevParts = String(prevExam?.folderName || oldFolderName || '').split('/');
    const prevBatchFolder = prevParts.length > 1 ? prevParts[0] : '';
    const titleUnchanged = prevExam && String(prevExam.title || '').trim().toLowerCase() === String(newTitle || '').trim().toLowerCase();
    const batchUnchanged = prevBatchFolder.toLowerCase() === nextBatchFolder.toLowerCase();
    const newFolderName = (titleUnchanged && batchUnchanged)
        ? (prevExam.folderName || oldFolderName)
        : allocateUniqueExamFolderNameClient(newTitle, examId, nextBatchFolder);
    if (usesSharedServer()) {
        const body = typeof updatedExam === 'string'
            ? { oldFolderName, newFolderName }
            : { oldFolderName, newFolderName, ...updatedExam, grades: examGrades || {} };
        const response = await authFetch('/api/exam-folders', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        const result = await response.json();
        if (!response.ok) {
            if (response.status === 404 && usesLocalWorkbookServer()) {
                throw new Error('Local server needs restart. Please re-run Buka EvalRank.bat.');
            }
            throw new Error(result.error || 'Failed to update exam.');
        }
        if (result.examsEtag) currentExamsEtag = String(result.examsEtag);
        markSyncActivity();
        broadcastSyncHint({ type: 'exam-updated', folderName: result.folderName });
        return {
            folderName: result.folderName,
            hasReport: Boolean(result.hasReport),
            exam: result.exam || null,
            grades: result.grades || null
        };
    }
    try {
        const rootDir = await ensureExamRootDirectoryHandle();
        if (rootDir) {
            await rootDir.getDirectoryHandle(newFolderName, { create: true });
        }
    } catch (error) {
        console.warn('Skipping local directory rename in browser mode:', error);
    }
    return { folderName: newFolderName, hasReport: false, exam: null, grades: null };
}

async function deleteExamFolder(folderName, examId = '') {
    if (!folderName && !examId) return;
    if (usesSharedServer()) {
        const params = new URLSearchParams();
        if (folderName) params.set('folderName', folderName);
        if (examId) params.set('id', examId);
        const response = await authFetch(`/api/exam-folders?${params}`, { method: 'DELETE' });
        const result = await response.json();
        if (!response.ok) {
            if (response.status === 404 && usesLocalWorkbookServer()) {
                throw new Error('Local server needs restart. Please re-run Buka EvalRank.bat.');
            }
            throw new Error(result.error || 'Failed to delete exam.');
        }
        if (result.examsEtag) currentExamsEtag = String(result.examsEtag);
        markSyncActivity();
        broadcastSyncHint({ type: 'exam-deleted', id: examId });
        return;
    }
    try {
        const rootDir = await ensureExamRootDirectoryHandle();
        if (rootDir) {
            await rootDir.removeEntry(folderName, { recursive: true });
        }
    } catch (err) {
        if (err.name !== 'NotFoundError') {
            console.warn('Skipping local directory delete in browser mode:', err);
        }
    }
}

function openWorkbookHandleDatabase() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open('evalrank-participant-workbook', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('handles');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

async function storeParticipantWorkbookHandle(handle) {
    return storeDirectoryHandle('participant-workbook', handle);
}

async function storeDirectoryHandle(key, handle) {
    const db = await openWorkbookHandleDatabase();
    try {
        await new Promise((resolve, reject) => {
            const transaction = db.transaction('handles', 'readwrite');
            transaction.objectStore('handles').put(handle, key);
            transaction.oncomplete = resolve;
            transaction.onerror = () => reject(transaction.error);
            transaction.onabort = () => reject(transaction.error);
        });
    } finally {
        db.close();
    }
}

async function getStoredParticipantWorkbookHandle() {
    return getStoredDirectoryHandle('participant-workbook');
}

async function getStoredDirectoryHandle(key) {
    const db = await openWorkbookHandleDatabase();
    try {
        return await new Promise((resolve, reject) => {
            const request = db.transaction('handles').objectStore('handles').get(key);
            request.onsuccess = () => resolve(request.result || null);
            request.onerror = () => reject(request.error);
        });
    } finally {
        db.close();
    }
}

async function restoreParticipantWorkbook() {
    if (usesLocalWorkbookServer()) {
        try {
            setParticipantWorkbookStatus('Loading the participant workbook...', 'saving');
            await loadParticipantsFromLocalServer();
        } catch (error) {
            console.error('Unable to load participants from local workbook server:', error);
            setParticipantWorkbookStatus(`Failed to read the participant workbook: ${error.message}`, 'error');
            showToast(`Failed to load participants from Excel: ${error.message}`, 'error');
        }
        return;
    }

    if (window.showOpenFilePicker && window.indexedDB) {
        try {
            const handle = await getStoredParticipantWorkbookHandle();
            if (handle && await handle.queryPermission({ mode: 'readwrite' }) === 'granted') {
                participantWorkbookHandle = handle;
                await loadParticipantWorkbook(handle, false);
                setParticipantWorkbookStatus(`Connected to ${handle.name}.`, 'connected');
                return;
            }
        } catch (error) {
            console.error('Unable to restore the participant workbook:', error);
        }
    }

    if (
        (location.protocol === 'http:' || location.protocol === 'https:') &&
        appState.participants.length === 0 &&
        localStorage.getItem('evalrank_seeded_xlsx_v1') !== '1'
    ) {
        await seedParticipantsFromStaticWorkbook();
    }
}

async function seedParticipantsFromStaticWorkbook() {
    try {
        const res = await authFetch('/api/protected?resource=data_peserta.xlsx', { cache: 'no-store' });
        if (!res.ok) return;
        const data = new Uint8Array(await res.arrayBuffer());
        applyParticipantWorkbookBytes(data);
        localStorage.setItem('evalrank_seeded_xlsx_v1', '1');
        saveState();
        renderAll();
    } catch (error) {
        if (error.message !== 'Authentication required.') {
            console.warn('No static data_peserta.xlsx seed loaded:', error);
        }
    }
}

async function restoreExamDirectory() {
    if (!window.showDirectoryPicker || !window.indexedDB) return;
    try {
        const handle = await getStoredDirectoryHandle('exam-root-directory');
        if (!handle || await handle.queryPermission({ mode: 'readwrite' }) !== 'granted') return;
        examRootDirectoryHandle = handle;
    } catch (error) {
        console.error('Unable to restore the exam folder location:', error);
    }
}

async function connectParticipantWorkbook() {
    if (usesSharedServer()) {
        await refreshParticipantWorkbook();
        return;
    }
    if (!window.showOpenFilePicker || !window.indexedDB) {
        showToast('Direct save requires the latest Chrome or Edge on localhost or HTTPS.', 'error');
        return;
    }
    try {
        const [handle] = await window.showOpenFilePicker({
            multiple: false,
            types: [{
                description: 'Excel Workbook (.xlsx)',
                accept: { 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'] }
            }]
        });
        if (await handle.requestPermission({ mode: 'readwrite' }) !== 'granted') {
            showToast('Read/write permission to the Excel file is required for sync.', 'error');
            return;
        }
        participantWorkbookGeneration++;
        pendingParticipantSnapshot = null;
        lastSyncedParticipantSnapshot = null;
        setParticipantWorkbookStatus(`Reading ${handle.name}...`, 'saving');
        await loadParticipantWorkbook(handle, false);
        await storeParticipantWorkbookHandle(handle);
        participantWorkbookHandle = handle;
        lastSyncedParticipantSnapshot = JSON.stringify(appState.participants);
        setParticipantWorkbookStatus(`Connected to ${handle.name}.`, 'connected');
        showToast(`Participant database connected to ${handle.name}.`, 'success');
    } catch (error) {
        if (error.name === 'AbortError') return;
        console.error('Unable to connect the participant workbook:', error);
        setParticipantWorkbookStatus(`Failed to read file: ${error.message}`, 'error');
        showToast(`Failed to connect Excel file: ${error.message}`, 'error');
    }
}

function applyParticipantWorkbookBytes(data) {
    const workbook = XLSX.read(data, { type: 'array', raw: false });
    const worksheet = workbook.Sheets[workbook.SheetNames[0]];
    const aoa = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: '', raw: true });
    const headerRowIdx = findParticipantHeaderRow(aoa);
    const columns = getParticipantColumnIndexes(aoa[headerRowIdx] || []);
    if (columns.name === -1) throw new Error('Participant name column not found in the first sheet.');

    const existingByNrp = new Map(legacyParticipantIds);
    appState.participants.forEach(participant => {
        const nrp = String(participant.nrp || '').trim();
        if (nrp) existingByNrp.set(nrp, participant.id);
    });
    const imported = [];
    const usedIds = new Set();
    for (let r = headerRowIdx + 1; r < aoa.length; r++) {
        const row = aoa[r];
        const name = String(row[columns.name] || '').trim();
        if (!name) continue;
        const nrpCell = columns.nrp < 0 ? null : worksheet[XLSX.utils.encode_cell({ r, c: columns.nrp })];
        const nrp = columns.nrp < 0 ? '' : extractExactNrpString(nrpCell, row[columns.nrp]);
        let id = createParticipantId(nrp, r);
        if (usedIds.has(id)) id = `${id}_${r}`;
        usedIds.add(id);
        migrateParticipantGrades(existingByNrp.get(nrp), id);
        imported.push({
            id,
            nrp,
            rank: columns.rank < 0 ? '' : String(row[columns.rank] || '').trim(),
            name,
            position: columns.position < 0 ? '' : String(row[columns.position] || '').trim(),
            batch: columns.batch < 0 ? '' : String(row[columns.batch] || '').trim(),
            unit: columns.unit < 0 ? '' : String(row[columns.unit] || '').trim(),
            originalOrder: r
        });
    }

    if (imported.length === 0) throw new Error('No valid participant rows found in the Excel file.');

    appState.participants = sortByRank(imported);
    syncClientMasterBatchesFromParticipants();
    legacyParticipantIds.clear();
    imported.forEach(participant => {
        const nrp = String(participant.nrp || '').trim();
        if (nrp) legacyParticipantIds.set(nrp, participant.id);
    });
}

async function loadParticipantWorkbook(handle, persistChanges) {
    const file = await handle.getFile();
    if (!/\.xlsx$/i.test(file.name)) throw new Error('Please select a .xlsx Excel file.');
    const data = new Uint8Array(await file.arrayBuffer());
    applyParticipantWorkbookBytes(data);
    if (persistChanges) {
        participantWorkbookHandle = handle;
        saveState();
        renderAll();
        await flushParticipantWorkbookSave();
    } else {
        lastSyncedParticipantSnapshot = JSON.stringify(appState.participants);
        saveState();
        renderAll();
    }
}

function applyServerParticipantsPayload(result, silent = false) {
    const participants = Array.isArray(result.participants) ? result.participants : null;
    if (!participants) throw new Error('Server returned an invalid participant data format.');

    const existingByNrp = new Map(appState.participants.map(participant => [
        String(participant.nrp || '').trim(),
        participant.id
    ]));
    const usedIds = new Set();
    const normalized = participants.map((participant, index) => {
        const nrp = String(participant.nrp || '').trim();
        let id = participant.id ? String(participant.id) : createParticipantId(nrp, index + 1);
        if (usedIds.has(id)) id = `${id}_${index + 1}`;
        usedIds.add(id);
        migrateParticipantGrades(existingByNrp.get(nrp), id);
        return {
            id,
            nrp,
            rank: String(participant.rank || ''),
            name: String(participant.name || ''),
            position: String(participant.position || ''),
            batch: String(participant.batch || ''),
            unit: String(participant.unit || ''),
            originalOrder: typeof participant.originalOrder === 'number' ? participant.originalOrder : index
        };
    });

    const sorted = sortByRank(normalized);
    const prevJson = JSON.stringify(appState.participants);
    const nextJson = JSON.stringify(sorted);

    if (result.etag) currentParticipantsEtag = String(result.etag);
    if (result.participantsRevision !== undefined) {
        currentParticipantsRevision = String(result.participantsRevision);
    }

    if (silent && prevJson === nextJson && !result.exams) {
        return;
    }

    appState.participants = sorted;
    lastSyncedParticipantSnapshot = nextJson;

    if (result.exams && result.grades) {
        if (result.examsEtag) currentExamsEtag = String(result.examsEtag);
        applyRemoteExamsState(result.exams, result.grades, silent, result.batches);
    } else {
        syncClientMasterBatchesFromParticipants();
        saveState();
        saveState();
        const activeEl = document.activeElement;
        const focusedId = activeEl && activeEl.classList?.contains('grade-input') ? activeEl.id : null;
        renderAll();
        if (focusedId) {
            const restored = document.getElementById(focusedId);
            if (restored) restored.focus();
        }
    }

    setParticipantWorkbookStatus(`Participant workbook connected (${sorted.length} participants)`, 'connected');
}

async function loadParticipantsFromLocalServer(silent = false) {
    const response = await authFetch('/api/participants', { cache: 'no-store' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Excel server failed to read the workbook.');
    applyServerParticipantsPayload(result, silent);
}

function migrateParticipantGrades(previousId, participantId) {
    if (!previousId || previousId === participantId) return;
    Object.values(appState.grades || {}).forEach(examGrades => {
        if (!examGrades || !Object.prototype.hasOwnProperty.call(examGrades, previousId)) return;
        if (!Object.prototype.hasOwnProperty.call(examGrades, participantId)) {
            examGrades[participantId] = examGrades[previousId];
        }
        delete examGrades[previousId];
    });
}

async function refreshParticipantWorkbook() {
    if (usesSharedServer()) {
        try {
            await loadParticipantsFromLocalServer(false);
            showToast('Participants reloaded from the workbook.', 'success');
        } catch (error) {
            console.error('Unable to reload participants from workbook server:', error);
            setParticipantWorkbookStatus(`Failed to read Excel: ${error.message}`, 'error');
            showToast(`Failed to read Excel file: ${error.message}`, 'error');
        }
        return;
    }
    if (!participantWorkbookHandle) {
        showToast('Please connect the participant workbook first.', 'warning');
        return;
    }
    try {
        await loadParticipantWorkbook(participantWorkbookHandle, false);
        setParticipantWorkbookStatus(`Reloaded from ${participantWorkbookHandle.name}.`, 'connected');
        showToast('Participants reloaded from Excel file.', 'success');
    } catch (error) {
        console.error('Unable to reload participants from Excel:', error);
        setParticipantWorkbookStatus(`Failed to read Excel: ${error.message}`, 'error');
        showToast(`Failed to read Excel file: ${error.message}`, 'error');
    }
}

function requireParticipantWorkbook() {
    // Both local server mode and browser/Vercel mode persist participant changes automatically.
    return true;
}

function findParticipantHeaderRow(aoa) {
    for (let r = 0; r < Math.min(15, aoa.length); r++) {
        const values = aoa[r].map(cell => String(cell || '').trim().toLowerCase());
        if (values.some(h => ['nama lengkap', 'full name', 'participant name', 'nama', 'name', 'nama peserta'].includes(h))) {
            return r;
        }
    }
    return 0;
}

function getParticipantColumnIndexes(headerRow) {
    const headers = headerRow.map(cell => String(cell || '').trim().toLowerCase());
    const find = (exact, partial) => {
        let index = headers.findIndex(h => exact.includes(h));
        if (index < 0) index = headers.findIndex(h => partial.some(term => h.includes(term)));
        return index;
    };
    return {
        name: find(['nama lengkap', 'full name', 'participant name', 'nama', 'name', 'nama peserta'], ['nama', 'name']),
        rank: find(['pangkat / golongan', 'pangkat', 'military rank', 'rank'], ['pangkat', 'golongan', 'military rank']),
        position: find(['jabatan', 'position', 'role'], ['jabatan', 'position']),
        nrp: find(['nip / nrp / nomor induk pegawai', 'nrp', 'nip', 'personnel id', 'service id', 'employee id'], ['nrp', 'nip', 'nomor induk pegawai', 'personnel id', 'service id']),
        batch: find(['batch', 'gelombang', 'angkatan', 'kloter'], ['batch', 'gelombang', 'angkatan', 'kloter']),
        unit: find(['satuan kerja / unit', 'satrad / unit', 'satrad', 'unit', 'satuan'], ['satuan kerja', 'satrad', 'unit', 'instansi']),
        number: find(['no', 'nomor', 'no.'], [])
    };
}

function participantWorkbookSnapshot() {
    return JSON.stringify(appState.participants);
}

function queueLocalWorkbookSave(snapshot) {
    if (snapshot === lastSyncedParticipantSnapshot || snapshot === pendingParticipantSnapshot) return;
    pendingParticipantSnapshot = snapshot;
    setParticipantWorkbookStatus('Saving changes to the participant workbook...', 'saving');
    participantWorkbookWriteQueue = participantWorkbookWriteQueue
        .catch(() => undefined)
        .then(async () => {
            if (snapshot !== participantWorkbookSnapshot()) return;
            const response = await authFetch('/api/participants', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: snapshot
            });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || 'Failed to save workbook.');
            if (snapshot === participantWorkbookSnapshot()) {
                lastSyncedParticipantSnapshot = snapshot;
                setParticipantWorkbookStatus(`Saved to the participant workbook (${result.count} participants).`, 'connected');
            }
        })
        .catch(error => {
            console.error('Unable to save participants to the local workbook server:', error);
            setParticipantWorkbookStatus(`Failed to save to Excel: ${error.message}`, 'error');
            showToast(`Participant changes could not be saved to Excel: ${error.message}`, 'error');
        })
        .finally(() => {
            if (pendingParticipantSnapshot === snapshot) pendingParticipantSnapshot = null;
        });
}

function queueParticipantWorkbookSave(snapshot) {
    if (snapshot === lastSyncedParticipantSnapshot || snapshot === pendingParticipantSnapshot) return;
    const handle = participantWorkbookHandle;
    const generation = participantWorkbookGeneration;
    pendingParticipantSnapshot = snapshot;
    setParticipantWorkbookStatus(`Saving changes to ${handle.name}...`, 'saving');
    participantWorkbookWriteQueue = participantWorkbookWriteQueue
        .catch(() => undefined)
        .then(async () => {
            if (generation !== participantWorkbookGeneration || handle !== participantWorkbookHandle ||
                snapshot !== participantWorkbookSnapshot()) return;
            await writeParticipantsToWorkbook(handle, JSON.parse(snapshot));
            if (generation === participantWorkbookGeneration && handle === participantWorkbookHandle &&
                snapshot === participantWorkbookSnapshot()) {
                lastSyncedParticipantSnapshot = snapshot;
                setParticipantWorkbookStatus(`Connected to ${handle.name}. Last saved ${new Date().toLocaleTimeString('en-US')}.`, 'connected');
            }
        })
        .catch(error => {
            console.error('Unable to save participant changes to Excel:', error);
            if (generation === participantWorkbookGeneration && handle === participantWorkbookHandle) {
                setParticipantWorkbookStatus(`Failed to save to Excel: ${error.message}`, 'error');
                showToast(`Participant changes could not be saved to Excel: ${error.message}`, 'error');
            }
        })
        .finally(() => {
            if (generation === participantWorkbookGeneration && pendingParticipantSnapshot === snapshot) {
                pendingParticipantSnapshot = null;
            }
        });
}

async function flushParticipantWorkbookSave() {
    await participantWorkbookWriteQueue;
    if (participantWorkbookSnapshot() !== lastSyncedParticipantSnapshot) {
        throw new Error('Excel file synchronization failed.');
    }
}

async function writeParticipantsToWorkbook(handle, participants) {
    if (!window.fflate) throw new Error('Excel sync library unavailable. Check your internet connection and reload.');
    const file = await handle.getFile();
    const bytes = new Uint8Array(await file.arrayBuffer());
    const workbook = XLSX.read(bytes, { type: 'array' });
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    const aoa = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: '', raw: true });
    const headerRowIdx = findParticipantHeaderRow(aoa);
    const columns = getParticipantColumnIndexes(aoa[headerRowIdx] || []);
    if (columns.name < 0) throw new Error('Participant name column not found in the first sheet.');
    let nextDynamicCol = Math.max(aoa[headerRowIdx].length, 5);
    const hasAnyPosition = participants.some(p => String(p.position || '').trim() !== '');
    if (columns.position < 0 && hasAnyPosition) columns.position = nextDynamicCol++;
    const hasAnyBatch = participants.some(p => String(p.batch || '').trim() !== '');
    if (columns.batch < 0 && hasAnyBatch) columns.batch = nextDynamicCol++;

    const files = fflate.unzipSync(bytes);
    const xmlParser = new DOMParser();
    const workbookXml = xmlParser.parseFromString(new TextDecoder().decode(files['xl/workbook.xml']), 'application/xml');
    const relsXml = xmlParser.parseFromString(new TextDecoder().decode(files['xl/_rels/workbook.xml.rels']), 'application/xml');
    const sheetNode = Array.from(workbookXml.getElementsByTagNameNS('*', 'sheet')).find(node => node.getAttribute('name') === sheetName);
    if (!sheetNode) throw new Error('Participant sheet not found in Excel file.');
    const relationshipId = Array.from(sheetNode.attributes).find(attribute => attribute.localName === 'id')?.value;
    const relationship = Array.from(relsXml.getElementsByTagNameNS('*', 'Relationship')).find(node => node.getAttribute('Id') === relationshipId);
    if (!relationship) throw new Error('Participant sheet reference not found in Excel file.');
    const target = relationship.getAttribute('Target');
    const sheetPathParts = target.startsWith('/') ? [] : ['xl'];
    target.split('/').forEach(part => {
        if (part === '..') sheetPathParts.pop();
        else if (part && part !== '.') sheetPathParts.push(part);
    });
    const sheetPath = sheetPathParts.join('/');
    if (!files[sheetPath]) throw new Error('Unable to read participant sheet contents.');

    const xmlDocument = xmlParser.parseFromString(new TextDecoder().decode(files[sheetPath]), 'application/xml');
    if (xmlDocument.getElementsByTagName('parsererror').length) throw new Error('Invalid participant sheet XML structure.');
    const namespace = xmlDocument.documentElement.namespaceURI;
    const sheetData = xmlDocument.getElementsByTagNameNS('*', 'sheetData')[0];
    if (!sheetData) throw new Error('Participant sheet data section not found.');
    const headerRowNumber = headerRowIdx + 1;
    const headerRow = Array.from(sheetData.children).find(row => Number(row.getAttribute('r')) === headerRowNumber);
    if (!headerRow) throw new Error('Participant header row not found.');
    if (columns.number < 0 && String(aoa[headerRowIdx][0] || '').trim().toLowerCase() === 'no') columns.number = 0;
    const mappedColumns = [columns.name, columns.nrp, columns.rank, columns.position, columns.batch, columns.unit, columns.number].filter(index => index >= 0);
    const mappedSet = new Set(mappedColumns);
    const maxColumn = Math.max(...mappedColumns);
    const nameColumnLetter = XLSX.utils.encode_col(columns.name);
    const oldParticipantRows = Array.from(sheetData.children).filter(row => {
        const rowNumber = Number(row.getAttribute('r'));
        if (rowNumber <= headerRowNumber) return false;
        return Boolean(worksheet[`${nameColumnLetter}${rowNumber}`]?.v);
    });
    const startRowNumber = oldParticipantRows.length
        ? Number(oldParticipantRows[0].getAttribute('r'))
        : headerRowNumber + 1;
    const rowTemplates = new Map(oldParticipantRows.map(row => [Number(row.getAttribute('r')), row]));

    if (columns.position >= 0 && (aoa[headerRowIdx][columns.position] === undefined || !String(aoa[headerRowIdx][columns.position] || '').trim())) {
        const headerCell = getOrCreateWorkbookCell(xmlDocument, headerRow, columns.position, namespace);
        setWorkbookCellValue(xmlDocument, headerCell, 'Jabatan', namespace, true);
    }
    if (columns.batch >= 0 && (aoa[headerRowIdx][columns.batch] === undefined || !String(aoa[headerRowIdx][columns.batch] || '').trim())) {
        const headerCell = getOrCreateWorkbookCell(xmlDocument, headerRow, columns.batch, namespace);
        setWorkbookCellValue(xmlDocument, headerCell, 'Batch', namespace, true);
    }

    oldParticipantRows.forEach(row => row.remove());
    participants.forEach((participant, index) => {
        const rowNumber = startRowNumber + index;
        const template = rowTemplates.get(rowNumber) || oldParticipantRows[oldParticipantRows.length - 1];
        const row = template ? template.cloneNode(true) : xmlDocument.createElementNS(namespace, 'row');
        row.setAttribute('r', String(rowNumber));
        const isClonedRow = !rowTemplates.has(rowNumber);
        Array.from(row.children).forEach(cell => {
            const columnLetter = cell.getAttribute('r').replace(/[0-9]/g, '');
            const column = XLSX.utils.decode_col(columnLetter);
            if (isClonedRow) cell.setAttribute('r', `${columnLetter}${rowNumber}`);
            if (isClonedRow && !mappedSet.has(column)) cell.remove();
        });
        const rowValues = [
            [columns.name, participant.name, true],
            [columns.nrp, participant.nrp, true],
            [columns.rank, participant.rank, true],
            [columns.position, participant.position, true],
            [columns.batch, participant.batch || '', true],
            [columns.unit, participant.unit, true],
            [columns.number, index + 1, false]
        ];
        rowValues.forEach(([column, value, isText]) => {
            if (column < 0) return;
            const cell = getOrCreateWorkbookCell(xmlDocument, row, column, namespace);
            setWorkbookCellValue(xmlDocument, cell, value, namespace, isText);
        });
        sheetData.appendChild(row);
    });

    const rows = Array.from(sheetData.children).sort((a, b) => Number(a.getAttribute('r')) - Number(b.getAttribute('r')));
    rows.forEach(row => sheetData.appendChild(row));
    const lastRow = Math.max(headerRowNumber, startRowNumber + participants.length - 1);
    const dimension = xmlDocument.getElementsByTagNameNS('*', 'dimension')[0];
    if (dimension) dimension.setAttribute('ref', `A1:${XLSX.utils.encode_col(maxColumn)}${lastRow}`);
    const filter = xmlDocument.getElementsByTagNameNS('*', 'autoFilter')[0];
    if (filter) filter.setAttribute('ref', `A${headerRowNumber}:${XLSX.utils.encode_col(maxColumn)}${lastRow}`);
    files[sheetPath] = new TextEncoder().encode(new XMLSerializer().serializeToString(xmlDocument));
    files['xl/workbook.xml'] = new TextEncoder().encode(new XMLSerializer().serializeToString(workbookXml));
    updateWorkbookSummaryRanges(files, sheetName, Math.max(lastRow, headerRowNumber + 1), XLSX.utils.encode_col(maxColumn), sheetPath);
    const updatedBytes = fflate.zipSync(files, { level: 6 });
    const writable = await handle.createWritable();
    try {
        await writable.write(updatedBytes);
        await writable.close();
    } catch (error) {
        await writable.abort();
        throw error;
    }
}

function getOrCreateWorkbookCell(xmlDocument, row, column, namespace) {
    const address = `${XLSX.utils.encode_col(column)}${row.getAttribute('r')}`;
    let cell = Array.from(row.children).find(child => child.localName === 'c' && child.getAttribute('r') === address);
    if (!cell) {
        cell = xmlDocument.createElementNS(namespace, 'c');
        cell.setAttribute('r', address);
        const existing = Array.from(row.children).find(child => child.localName === 'c' &&
            XLSX.utils.decode_col(child.getAttribute('r').replace(/[0-9]/g, '')) > column);
        row.insertBefore(cell, existing || null);
    }
    return cell;
}

function setWorkbookCellValue(xmlDocument, cell, value, namespace, asText) {
    Array.from(cell.children).forEach(child => child.remove());
    if (asText) {
        cell.setAttribute('t', 'inlineStr');
        const inline = xmlDocument.createElementNS(namespace, 'is');
        const text = xmlDocument.createElementNS(namespace, 't');
        text.textContent = String(value);
        if (/^\s|\s$/.test(String(value))) text.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:space', 'preserve');
        inline.appendChild(text);
        cell.appendChild(inline);
    } else {
        cell.removeAttribute('t');
        const numeric = xmlDocument.createElementNS(namespace, 'v');
        numeric.textContent = String(value);
        cell.appendChild(numeric);
    }
}

function updateWorkbookSummaryRanges(files, sheetName, lastRow, lastColumn, participantSheetPath) {
    const escapedName = sheetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rangePattern = new RegExp(`('${escapedName}'!\\$[A-Z]+\\$2:\\$[A-Z]+\\$)\\d+`, 'g');
    Object.keys(files).filter(path => /^xl\/worksheets\/sheet\d+\.xml$/.test(path) && path !== participantSheetPath).forEach(path => {
        const document = new DOMParser().parseFromString(new TextDecoder().decode(files[path]), 'application/xml');
        Array.from(document.getElementsByTagNameNS('*', 'f')).forEach(formula => {
            formula.textContent = formula.textContent.replace(rangePattern, `$1${lastRow}`);
        });
        files[path] = new TextEncoder().encode(new XMLSerializer().serializeToString(document));
    });
    const workbookXml = new DOMParser().parseFromString(new TextDecoder().decode(files['xl/workbook.xml']), 'application/xml');
    Array.from(workbookXml.getElementsByTagNameNS('*', 'definedName'))
        .filter(name => name.getAttribute('name').includes('FilterDatabase'))
        .forEach(name => {
            name.textContent = name.textContent.replace(/(!\$[A-Z]+\$\d+:\$)[A-Z]+\$\d+/, `$1${lastColumn}$${lastRow}`);
        });
    files['xl/workbook.xml'] = new TextEncoder().encode(new XMLSerializer().serializeToString(workbookXml));
}

function getUnitToBatchMap() {
    const map = new Map();
    (appState.batches || []).forEach(batch => {
        const batchName = String(batch?.name || '').trim();
        if (!batchName) return;
        (batch.units || []).forEach(unit => {
            const unitKey = String(unit || '').trim().toLowerCase();
            if (unitKey && !map.has(unitKey)) {
                map.set(unitKey, batchName);
            }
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

function getAllKnownUnits() {
    const seen = new Set();
    const out = [];
    const addUnit = (raw) => {
        const val = String(raw || '').trim();
        if (!val) return;
        const lower = val.toLowerCase();
        if (seen.has(lower)) return;
        seen.add(lower);
        out.push(val);
    };
    (appState.batches || []).forEach(b => (b.units || []).forEach(addUnit));
    (appState.participants || []).forEach(p => addUnit(p.unit));
    return out.sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
}

function getAllKnownBatches() {
    const seen = new Set();
    const out = [];
    const addBatch = (raw) => {
        const val = String(raw || '').trim();
        if (!val) return;
        const lower = val.toLowerCase();
        if (seen.has(lower)) return;
        seen.add(lower);
        out.push(val);
    };
    (appState.batches || []).forEach(b => addBatch(b.name));
    (appState.participants || []).forEach(p => addBatch(getParticipantBatch(p)));
    return out;
}

function buildSyncedBatchesFromParticipantsClient(existingBatches, participants) {
    const baseBatches = normalizeBatchesClient(existingBatches || []);
    const existingByLower = new Map(baseBatches.map(b => [b.name.toLowerCase(), b]));

    const activeBatchMeta = new Map(); // lower -> { name, unitList: [] }
    (participants || []).forEach(p => {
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
        while (usedIds.has(id)) id = `${baseId.slice(0, 72)}_${suffix++}`;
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

    return batches;
}

function syncClientMasterBatchesFromParticipants() {
    appState.batches = buildSyncedBatchesFromParticipantsClient(appState.batches, appState.participants);
}

function getUnitsForBatch(batchName, candidateParticipants = appState.participants, includeMasterUnits = true) {
    const seen = new Set();
    const out = [];
    const addUnit = (raw) => {
        const val = String(raw || '').trim();
        if (!val) return;
        const lower = val.toLowerCase();
        if (seen.has(lower)) return;
        seen.add(lower);
        out.push(val);
    };

    if (!batchName || batchName === 'all') {
        (candidateParticipants || []).forEach(p => addUnit(p.unit));
        return out.sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
    }

    if (batchName === '__unassigned__') {
        (candidateParticipants || []).forEach(p => {
            if (!getParticipantBatch(p)) addUnit(p.unit);
        });
        return out.sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
    }

    const targetLower = String(batchName).trim().toLowerCase();
    if (includeMasterUnits) {
        const matchedBatch = (appState.batches || []).find(
            b => String(b.name || '').trim().toLowerCase() === targetLower
        );
        if (matchedBatch) {
            (matchedBatch.units || []).forEach(addUnit);
        }
    }
    (candidateParticipants || []).forEach(p => {
        if (getParticipantBatch(p).toLowerCase() === targetLower) {
            addUnit(p.unit);
        }
    });
    return out.sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
}

function getEffectiveExamBatchScopeClient(exam) {
    const targetBatches = normalizeStringListClient(exam?.targetBatches);
    const targetUnits = normalizeStringListClient(exam?.targetUnits);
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
        const unitToBatch = getUnitToBatchMap();
        (appState.participants || []).forEach(p => {
            const uKey = String(p?.unit || '').trim().toLowerCase();
            const bVal = String(p?.batch || '').trim();
            if (uKey && bVal && !unitToBatch.has(uKey)) {
                unitToBatch.set(uKey, bVal);
            }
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

function findDuplicateExamTitleConflictClient(candidateExam, excludeExamId = '') {
    const candTitle = String(candidateExam?.title || '').trim();
    const candKey = candTitle.toLowerCase();
    if (!candKey) return null;

    const scopeA = getEffectiveExamBatchScopeClient(candidateExam);
    for (const ex of (appState.exams || [])) {
        if (excludeExamId && ex.id === excludeExamId) continue;
        const exKey = String(ex?.title || '').trim().toLowerCase();
        if (exKey !== candKey) continue;

        const scopeB = getEffectiveExamBatchScopeClient(ex);
        if (scopeA.allBatches || scopeB.allBatches) {
            return `Exam name "${candTitle}" already exists (conflicts with an exam scoped to all batches).`;
        }
        const overlap = Array.from(scopeA.keys).filter(k => scopeB.keys.has(k));
        if (overlap.length > 0) {
            const batchLabel = scopeA.labelsByKey.get(overlap[0]) || scopeB.labelsByKey.get(overlap[0]) || overlap[0];
            return `Exam name "${candTitle}" already exists in ${batchLabel}. Each batch cannot have duplicate exam names.`;
        }
    }
    return null;
}

function isParticipantInExamScope(exam, participant) {
    const targetBatches = normalizeStringListClient(exam?.targetBatches);
    const targetUnits = normalizeStringListClient(exam?.targetUnits);
    if (targetBatches.length === 0 && targetUnits.length === 0) return true;

    const pBatch = getParticipantBatch(participant).toLowerCase();
    const pUnit = String(participant?.unit || '').trim().toLowerCase();

    if (targetBatches.length > 0 && !targetBatches.some(b => b.toLowerCase() === pBatch)) {
        return false;
    }
    if (targetUnits.length > 0 && !targetUnits.some(u => u.toLowerCase() === pUnit)) {
        return false;
    }
    return true;
}

function getParticipantsForExam(exam) {
    if (!exam) return [];
    return appState.participants.filter(p => isParticipantInExamScope(exam, p));
}

function formatExamScopeLabel(exam) {
    const targetBatches = normalizeStringListClient(exam?.targetBatches);
    const targetUnits = normalizeStringListClient(exam?.targetUnits);
    if (targetBatches.length === 0 && targetUnits.length === 0) return '';
    const parts = [];
    if (targetBatches.length > 0) parts.push(targetBatches.join(', '));
    if (targetUnits.length > 0) parts.push(targetUnits.join(', '));
    return parts.join(' • ');
}

function getActiveExam() {
    return appState.exams.find(e => e.id === appState.activeExamId) || appState.exams[0];
}

// =========================================================================
// 3. SCORING & RANKING ENGINE (100-POINT SCALE)
// =========================================================================
function getExamScoringMode(exam) {
    if (exam?.scoringMode === 'direct') return 'direct';
    if (exam?.scoringMode === 'category') return 'category';
    if (exam?.scoringMode === 'entryTest') return 'entryTest';
    if (exam?.scoringMode === 'englishTest') return 'englishTest';
    if (exam?.scoringMode === 'finalTest') return 'finalTest';
    return 'questions';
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
    if (isCategoryScoringMode(getExamScoringMode(exam))) {
        if (getCategoryInputMode(exam) === 'direct') return 0;
        return (exam.categories || []).reduce((sum, category) => sum + (parseInt(category.totalQuestions, 10) || 0), 0);
    }
    return Math.max(1, parseInt(exam?.questionCount, 10) || 1);
}

function getExamMinimumTotalCorrect(exam) {
    if (!isCategoryScoringMode(getExamScoringMode(exam)) || getCategoryInputMode(exam) === 'direct') return 0;
    return (exam.categories || []).reduce(
        (sum, category) => sum + Math.max(0, parseInt(category.minCorrect, 10) || 0),
        0
    );
}

function isBatch1Label(batchName) {
    const normalized = String(batchName || '').trim().toLowerCase();
    return normalized === '1' || normalized === 'batch 1';
}

function isBatch1OnlyScope(targetBatches) {
    const batches = normalizeStringListClient(targetBatches);
    return batches.length > 0 && batches.every(isBatch1Label);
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
        const totalQuestions = getExamTotalQuestionCount(exam);
        const passingCorrect = getExamMinimumTotalCorrect(exam);
        return totalQuestions > 0
            ? formatCleanNumber((Math.min(totalQuestions, passingCorrect) / totalQuestions) * 100)
            : 0;
    }
    if (mode === 'questions' && exam?.minCorrect !== undefined && exam?.minCorrect !== null && exam?.minCorrect !== '') {
        const totalQ = Math.max(1, parseInt(exam?.questionCount, 10) || 44);
        const minC = getExamQuestionMinCorrect(exam);
        return formatCleanNumber((minC / totalQ) * 100);
    }
    if (exam?.passingScore === null) return null;
    const val = parseFloat(exam?.passingScore);
    return !isNaN(val) ? Math.min(100, Math.max(0, formatCleanNumber(val))) : 75;
}

function renderPassBadgeHtml(status) {
    if (status === 'Passed') {
        return '<span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200/80">Passed</span>';
    }
    if (status === 'Failed') {
        return '<span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-50 text-rose-700 border border-rose-200/80">Failed</span>';
    }
    if (status === 'Graded') {
        return '<span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-sky-50 text-sky-700 border border-sky-200/80">Graded</span>';
    }
    return '<span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-600 border border-slate-200">Pending</span>';
}

function formatCleanNumber(num) {
    return Number(num.toFixed(2));
}

function evaluateParticipantScore(exam, participantId) {
    const examGrades = appState.grades[exam.id] || {};
    const record = examGrades[participantId];
    const mode = getExamScoringMode(exam);
    const passingScore = getExamPassingScore(exam);
    const hasPassing = passingScore !== null && passingScore !== undefined && !isNaN(passingScore);

    if (mode === 'direct') {
        if (!record || record.directScore === null || record.directScore === undefined || record.directScore === '') {
            return {
                isGraded: false,
                mode: 'direct',
                correctCount: null,
                wrongCount: null,
                totalQuestions: null,
                directScore: null,
                passingScore,
                isPassed: null,
                status: 'Pending',
                finalScore: 0,
                detailText: 'Direct Score'
            };
        }
        const score = Math.max(0, parseFloat(record.directScore) || 0);
        const cleanScore = formatCleanNumber(score);
        const isPassed = hasPassing ? cleanScore >= passingScore : null;
        return {
            isGraded: true,
            mode: 'direct',
            correctCount: null,
            wrongCount: null,
            totalQuestions: null,
            directScore: cleanScore,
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
        categories.forEach(category => {
            const rawValue = rawCounts[category.id];
            const numVal = Number(rawValue);
            const isEntered = catInputMode === 'direct'
                ? (rawValue !== null && rawValue !== undefined && rawValue !== '' && !isNaN(numVal))
                : (rawValue !== null && rawValue !== undefined && rawValue !== '' && Number.isInteger(numVal));
            const maxBound = catInputMode === 'direct' ? Infinity : Math.max(1, parseInt(category.totalQuestions, 10) || 1);
            const value = isEntered
                ? formatCleanNumber(Math.min(maxBound, Math.max(0, numVal)))
                : null;
            categoryCorrectCounts[category.id] = value;
            if (value !== null) {
                totalVal += value;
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
                    .filter(category => {
                        const req = parseFloat(category.passingScore);
                        return categoryCorrectCounts[category.id] !== null && categoryCorrectCounts[category.id] < req;
                    })
                    .map(category => ({
                        name: category.name,
                        correct: categoryCorrectCounts[category.id],
                        minCorrect: parseFloat(category.passingScore)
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
                correctCount: null,
                wrongCount: null,
                totalQuestions: null,
                directScore: isGraded ? finalScore : null,
                categoryCorrectCounts,
                hasAnyScore,
                scoreNote: isGraded && typeof getCategoryScoreNote === 'function'
                ? getCategoryScoreNote(exam, categoryCorrectCounts, finalScore)
                : '',
                failedCategories,
                passingScore,
                isPassed,
                status: !isGraded ? 'Pending' : (isPassed === null ? 'Graded' : (isPassed ? 'Passed' : 'Failed')),
                finalScore,
                detailText: `${enteredCount} / ${categories.length} cat`
            };
        }

        const totalQ = getExamTotalQuestionCount(exam);
        const cleanCorrect = formatCleanNumber(totalVal);
        const wrongCount = formatCleanNumber(Math.max(0, totalQ - cleanCorrect));
        const finalScore = hasAnyScore && totalQ > 0
            ? formatCleanNumber((cleanCorrect / totalQ) * 100)
            : 0;
        const failedCategories = strictRule
            ? categories
                .filter(category => categoryCorrectCounts[category.id] !== null &&
                    categoryCorrectCounts[category.id] < category.minCorrect)
                .map(category => ({
                    name: category.name,
                    correct: categoryCorrectCounts[category.id],
                    minCorrect: category.minCorrect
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
            correctCount: cleanCorrect,
            wrongCount,
            totalQuestions: totalQ,
            directScore: null,
            categoryCorrectCounts,
            hasAnyScore,
            scoreNote: isGraded && typeof getCategoryScoreNote === 'function'
                ? getCategoryScoreNote(exam, categoryCorrectCounts, finalScore)
                : '',
            failedCategories,
            passingScore,
            isPassed,
            status: !isGraded ? 'Pending' : (isPassed === null ? 'Graded' : (isPassed ? 'Passed' : 'Failed')),
            finalScore,
            detailText: `${cleanCorrect} / ${totalQ}`
        };
    }

    const totalQ = Math.max(1, parseInt(exam.questionCount, 10) || 1);
    if (!record || record.correctCount === null || record.correctCount === undefined || record.correctCount === '') {
        return {
            isGraded: false,
            mode: 'questions',
            correctCount: 0,
            wrongCount: totalQ,
            totalQuestions: totalQ,
            directScore: null,
            passingScore,
            isPassed: null,
            status: 'Pending',
            finalScore: 0,
            detailText: '-'
        };
    }

    const correct = Math.min(totalQ, Math.max(0, parseFloat(record.correctCount) || 0));
    const wrong = formatCleanNumber(Math.max(0, totalQ - correct));
    const normalized = (correct / totalQ) * 100;
    const cleanFinal = formatCleanNumber(normalized);
    const hasMinCorrect = exam?.minCorrect !== undefined && exam?.minCorrect !== null && exam?.minCorrect !== '';
    const isPassed = hasMinCorrect
        ? correct >= getExamQuestionMinCorrect(exam)
        : (hasPassing ? cleanFinal >= passingScore : null);

    return {
        isGraded: true,
        mode: 'questions',
        correctCount: formatCleanNumber(correct),
        wrongCount: wrong,
        totalQuestions: totalQ,
        directScore: null,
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
        if (!a.isGraded && !b.isGraded) return compareParticipantsForRanking(a, b);
        if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore;
        return compareParticipantsForRanking(a, b);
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
    const list = getParticipantsForExam(exam).map(p => ({
        ...p,
        ...evaluateParticipantScore(exam, p.id)
    }));
    return sortAndAssignRanks(list);
}

function computeOverallRankedList(exams) {
    const examsWithPassing = exams.filter(exam => getExamPassingScore(exam) !== null);
    const globalAvgPassingScore = examsWithPassing.length > 0
        ? formatCleanNumber(examsWithPassing.reduce((sum, exam) => sum + getExamPassingScore(exam), 0) / examsWithPassing.length)
        : null;
    const list = appState.participants.map(p => {
        const applicableExams = exams.filter(exam => isParticipantInExamScope(exam, p));
        let gradedExamCount = 0;
        let scoreSum = 0;
        const perExamScores = {};

        exams.forEach(exam => {
            if (!isParticipantInExamScope(exam, p)) {
                perExamScores[exam.id] = null;
                return;
            }
            const res = evaluateParticipantScore(exam, p.id);
            perExamScores[exam.id] = res;
            if (res.isGraded) {
                gradedExamCount++;
                scoreSum += res.finalScore;
            }
        });

        const applicablePassing = applicableExams.filter(exam => getExamPassingScore(exam) !== null);
        const avgPassingScore = applicableExams.length > 0
            ? (applicablePassing.length > 0
                ? formatCleanNumber(applicablePassing.reduce((sum, exam) => sum + getExamPassingScore(exam), 0) / applicablePassing.length)
                : null)
            : globalAvgPassingScore;
        const isGraded = gradedExamCount > 0 && applicableExams.length > 0;
        const finalScore = isGraded ? formatCleanNumber(scoreSum / applicableExams.length) : 0;
        const isPassed = isGraded && avgPassingScore !== null ? finalScore >= avgPassingScore : null;

        return {
            ...p,
            isGraded,
            mode: 'overall',
            gradedExamCount,
            totalExams: applicableExams.length,
            applicableExamCount: applicableExams.length,
            perExamScores,
            passingScore: avgPassingScore,
            isPassed,
            status: !isGraded ? 'Pending' : (isPassed === null ? 'Graded' : (isPassed ? 'Passed' : 'Failed')),
            finalScore,
            detailText: `${gradedExamCount} / ${applicableExams.length}`
        };
    });
    return sortAndAssignRanks(list);
}

// =========================================================================
// 4. NAVIGATION, SIDEBAR & HEADER CHROME RENDERING
// =========================================================================
const VIEW_ROUTES = {
    grading: { path: '/score', file: 'score.html', title: 'Score Entry — Preliminary Assessment' },
    ranking: { path: '/analisis', file: 'analisis.html', title: 'Leaderboard & Analytics — Preliminary Assessment' },
    participants: { path: '/data_peserta', file: 'data_peserta.html', title: 'Participant Database — Preliminary Assessment' }
};
const viewHtmlCache = new Map();
let currentActiveTab = 'grading';
let activeRouteToken = 0;

function getTabFromLocation() {
    const cleanPath = decodeURIComponent(location.pathname || '/').replace(/\/+$/, '').toLowerCase() || '/';
    if (cleanPath === '/analisis' || cleanPath === '/analisis.html') return 'ranking';
    if (
        cleanPath === '/data_peserta' ||
        cleanPath === '/data_peserta.html' ||
        cleanPath === '/data perseta.html' ||
        cleanPath === '/peserta'
    ) {
        return 'participants';
    }
    if (cleanPath === '/score' || cleanPath === '/score.html') return 'grading';

    const hash = (location.hash || '').replace(/^#\/?/, '').toLowerCase();
    if (hash === 'analisis' || hash === 'ranking') return 'ranking';
    if (hash === 'data_peserta' || hash === 'participants' || hash === 'peserta') return 'participants';
    return 'grading';
}

function updateBrowserRoute(tabName, replace = false) {
    const route = VIEW_ROUTES[tabName] || VIEW_ROUTES.grading;
    document.title = route.title;
    if (location.protocol !== 'http:' && location.protocol !== 'https:') {
        location.hash = `#${route.path}`;
        return;
    }
    const targetUrl = route.path + (location.search || '');
    const currentUrl = location.pathname + (location.search || '');
    if (currentUrl === targetUrl) return;
    if (replace) {
        history.replaceState({ tab: tabName }, route.title, targetUrl);
    } else {
        history.pushState({ tab: tabName }, route.title, targetUrl);
    }
}

function updateNavButtonStyles(activeTab) {
    Object.keys(VIEW_ROUTES).forEach(p => {
        const btnEl = document.getElementById(`nav-btn-${p}`);
        if (btnEl) {
            const iconEl = btnEl.querySelector('svg, i');
            if (p === activeTab) {
                btnEl.classList.add('bg-brand-50', 'text-brand-700', 'font-semibold');
                btnEl.classList.remove('text-slate-600', 'font-medium', 'hover:bg-slate-100/80');
                if (iconEl) {
                    iconEl.classList.add('text-brand-600');
                    iconEl.classList.remove('text-slate-400');
                }
            } else {
                btnEl.classList.remove('bg-brand-50', 'text-brand-700', 'font-semibold');
                btnEl.classList.add('text-slate-600', 'font-medium', 'hover:bg-slate-100/80');
                if (iconEl) {
                    iconEl.classList.remove('text-brand-600');
                    iconEl.classList.add('text-slate-400');
                }
            }
        }

        const mobileBtn = document.getElementById(`mobile-nav-btn-${p}`);
        if (mobileBtn) {
            const mobileIcon = mobileBtn.querySelector('svg, i');
            const mobileBadge = document.getElementById('mobile-badge-participants');
            if (p === activeTab) {
                mobileBtn.classList.add('bg-brand-50', 'text-brand-700', 'font-semibold');
                mobileBtn.classList.remove('text-slate-500', 'font-medium', 'hover:bg-slate-100/80');
                if (mobileIcon) {
                    mobileIcon.classList.add('text-brand-600');
                    mobileIcon.classList.remove('text-slate-400');
                }
                if (p === 'participants' && mobileBadge) {
                    mobileBadge.classList.add('bg-brand-600', 'text-white');
                    mobileBadge.classList.remove('bg-slate-200', 'text-slate-700');
                }
            } else {
                mobileBtn.classList.remove('bg-brand-50', 'text-brand-700', 'font-semibold');
                mobileBtn.classList.add('text-slate-500', 'font-medium', 'hover:bg-slate-100/80');
                if (mobileIcon) {
                    mobileIcon.classList.remove('text-brand-600');
                    mobileIcon.classList.add('text-slate-400');
                }
                if (p === 'participants' && mobileBadge) {
                    mobileBadge.classList.remove('bg-brand-600', 'text-white');
                    mobileBadge.classList.add('bg-slate-200', 'text-slate-700');
                }
            }
        }
    });
}

async function ensureViewMounted(tabName) {
    const container = document.getElementById('viewContainer');
    if (!container) return null;

    let wrapper = document.getElementById(`view-${tabName}`);
    if (wrapper) return wrapper;

    const route = VIEW_ROUTES[tabName] || VIEW_ROUTES.grading;
    let html = viewHtmlCache.get(route.file);
    if (!html) {
        const res = await authFetch(`/api/protected?resource=${encodeURIComponent(route.file)}`, {
            cache: 'no-store'
        });
        if (!res.ok) {
            throw new Error(`Failed to load ${route.file} (${res.status}).`);
        }
        html = await res.text();
        viewHtmlCache.set(route.file, html);
    }

    wrapper = document.getElementById(`view-${tabName}`);
    if (wrapper) return wrapper;

    wrapper = document.createElement('div');
    wrapper.id = `view-${tabName}`;
    wrapper.className = 'view-pane hidden';
    wrapper.innerHTML = html;
    container.appendChild(wrapper);
    lucide.createIcons();
    return wrapper;
}

let activeMobileSheetMode = null;

function renderMobileWorkspaceSheetContent(mode) {
    const titleEl = document.getElementById('mobileWorkspaceSheetTitle');
    const bodyEl = document.getElementById('mobileWorkspaceSheetBody');
    if (!titleEl || !bodyEl) return;

    if (mode === 'exams') {
        titleEl.textContent = 'Active Exam & Management';
        const activeExam = getActiveExam();
        const hasExam = Boolean(activeExam);

        const examItemsHtml = appState.exams.length === 0
            ? `<div class="p-4 rounded-xl border border-dashed border-slate-200 text-center text-xs text-slate-500">No exams yet. Create one below.</div>`
            : appState.exams.map(e => {
                const isSelected = activeExam && e.id === activeExam.id;
                const rowCls = isSelected
                    ? 'border-brand-600 bg-brand-50 text-brand-800 shadow-2xs'
                    : 'border-slate-200 bg-slate-50/70 hover:bg-slate-100 text-slate-700';
                return `<button type="button" onclick="handleExamSwitch('${escapeHtml(e.id)}', true); closeMobileWorkspaceSheet();"
                    class="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl border text-left transition cursor-pointer ${rowCls}">
                    <span class="text-xs font-semibold truncate">${escapeHtml(formatExamOptionLabel(e))}</span>
                    ${isSelected ? '<i data-lucide="check-circle-2" class="w-4 h-4 text-brand-600 shrink-0"></i>' : ''}
                </button>`;
            }).join('');

        bodyEl.innerHTML = `
            <button type="button" onclick="closeMobileWorkspaceSheet(); openCreateExamModal();"
                class="w-full py-2.5 px-3 rounded-xl bg-brand-600 hover:bg-brand-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5 transition shadow-2xs cursor-pointer">
                <i data-lucide="plus" class="w-4 h-4"></i> Create New Exam
            </button>
            <div class="space-y-2 max-h-[42vh] overflow-y-auto pr-0.5">
                <div class="text-[10px] font-bold uppercase tracking-wider text-slate-400 px-1">Select Active Exam</div>
                ${examItemsHtml}
            </div>
            <div class="grid grid-cols-2 gap-2 pt-2 border-t border-slate-100">
                <button type="button" ${hasExam ? '' : 'disabled'} onclick="closeMobileWorkspaceSheet(); openEditExamModal();"
                    class="py-2 px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-45 text-xs font-semibold text-slate-700 flex items-center justify-center gap-1.5 transition cursor-pointer disabled:cursor-not-allowed">
                    <i data-lucide="settings-2" class="w-3.5 h-3.5 text-brand-600"></i> Configure Exam
                </button>
                <button type="button" ${hasExam ? '' : 'disabled'} onclick="closeMobileWorkspaceSheet(); confirmDeleteExam();"
                    class="py-2 px-3 rounded-xl border border-rose-200 bg-rose-50/60 hover:bg-rose-50 disabled:opacity-45 text-xs font-semibold text-rose-700 flex items-center justify-center gap-1.5 transition cursor-pointer disabled:cursor-not-allowed">
                    <i data-lucide="trash-2" class="w-3.5 h-3.5"></i> Delete Exam
                </button>
            </div>
        `;
    } else if (mode === 'account') {
        titleEl.textContent = 'Admin & Workspace';
        const adminName = document.getElementById('sidebarAdminName')?.textContent || 'Admin';
        bodyEl.innerHTML = `
            <div class="p-3.5 rounded-2xl border border-slate-200 bg-slate-50/80 flex items-center justify-between gap-3">
                <div class="flex items-center gap-3 min-w-0">
                    <div class="w-10 h-10 rounded-xl bg-slate-900 text-white flex items-center justify-center shrink-0">
                        <i data-lucide="shield-check" class="w-5 h-5"></i>
                    </div>
                    <div class="min-w-0">
                        <div class="text-sm font-bold text-slate-900 truncate">${escapeHtml(adminName)}</div>
                        <div class="text-[11px] text-emerald-600 font-semibold">Authenticated Session</div>
                    </div>
                </div>
                <span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">Active</span>
            </div>
            <div class="p-3 rounded-xl bg-slate-50 border border-slate-200/70 text-xs text-slate-600 leading-relaxed">
                <div class="font-bold text-slate-900">Preliminary Assessment</div>
                <div class="text-[11px] text-slate-500 mt-0.5">Score & Ranking Portal • Radar Unit Workspace</div>
            </div>
            <button type="button" onclick="closeMobileWorkspaceSheet(); logoutAdmin();"
                class="w-full py-2.5 px-3 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-bold flex items-center justify-center gap-1.5 transition cursor-pointer">
                <i data-lucide="log-out" class="w-4 h-4"></i> Logout
            </button>
        `;
    }
    lucide.createIcons({ root: bodyEl });
}

function openMobileWorkspaceSheet(mode = 'exams') {
    const sheet = document.getElementById('mobileWorkspaceSheet');
    if (!sheet) return;
    activeMobileSheetMode = mode;
    renderMobileWorkspaceSheetContent(mode);
    sheet.classList.remove('hidden');
    sheet.classList.add('flex');
    lucide.createIcons({ root: sheet });
}

function closeMobileWorkspaceSheet() {
    const sheet = document.getElementById('mobileWorkspaceSheet');
    activeMobileSheetMode = null;
    if (!sheet) return;
    sheet.classList.add('hidden');
    sheet.classList.remove('flex');
}

async function switchTab(tabName, options = {}) {
    const resolvedTab = VIEW_ROUTES[tabName] ? tabName : 'grading';
    const requestToken = ++activeRouteToken;

    try {
        const sessionRes = await authFetch('/api/session', { cache: 'no-store' });
        const sessionData = await sessionRes.json().catch(() => ({}));
        if (!sessionData.authenticated) {
            if (typeof window.handleUnauthorized === 'function') {
                window.handleUnauthorized('Session expired. Please sign in again.');
            }
            return;
        }
    } catch (error) {
        if (error.message === 'Authentication required.') return;
        showToast(error.message || 'Unable to verify session.', 'error');
        return;
    }
    if (requestToken !== activeRouteToken) return;

    currentActiveTab = resolvedTab;
    updateNavButtonStyles(resolvedTab);
    closeMobileWorkspaceSheet();

    if (options.updateUrl !== false) {
        updateBrowserRoute(resolvedTab, Boolean(options.replaceUrl));
    }

    try {
        await ensureViewMounted(resolvedTab);
    } catch (error) {
        if (error.message !== 'Authentication required.') {
            showToast(error.message || 'Unable to load view.', 'error');
        }
        return;
    }
    if (requestToken !== activeRouteToken) return;

    Object.keys(VIEW_ROUTES).forEach(tab => {
        const wrapper = document.getElementById(`view-${tab}`);
        if (wrapper) wrapper.classList.toggle('hidden', tab !== resolvedTab);
    });

    if (resolvedTab === 'grading' && pendingGradingFilterSyncExamId) {
        const syncExam = appState.exams.find(e => e.id === pendingGradingFilterSyncExamId) || getActiveExam();
        pendingGradingFilterSyncExamId = null;
        applyExamScopeToGradingFilters(syncExam);
    }

    populateSatradFilterDropdowns();
    populateRankingExamFilter();

    if (resolvedTab === 'grading') {
        renderChromeAndMetrics();
        renderGradingTable();
    } else if (resolvedTab === 'ranking') {
        renderRankingTab();
    } else if (resolvedTab === 'participants') {
        renderParticipantsTable();
    }
    lucide.createIcons();
}

function renderAll() {
    const activeEl = document.activeElement;
    const inlineField = activeEl?.dataset?.inlineField || null;
    const inlineRowId = inlineField ? activeEl.closest('tr[data-participant-row]')?.dataset?.participantRow || null : null;

    populateSatradFilterDropdowns();
    populateRankingExamFilter();
    renderChromeAndMetrics();
    renderGradingTable();
    renderRankingTab();
    renderParticipantsTable();
    lucide.createIcons();

    if (inlineRowId && inlineField) {
        const nextInput = document.querySelector(
            `tr[data-participant-row="${CSS.escape(inlineRowId)}"] input[data-inline-field="${CSS.escape(inlineField)}"]`
        );
        if (nextInput && document.activeElement !== nextInput) {
            nextInput.focus();
        }
    }
}

function formatExamOptionLabel(exam) {
    const mode = getExamScoringMode(exam);
    if (mode === 'englishTest') return `${exam.title} (English)`;
    if (isCategoryScoringMode(mode)) {
        return `${exam.title} ${isStrictCategoryPass(exam) ? '(Entry)' : '(Category)'}`;
    }
    if (mode === 'direct') return `${exam.title} (Direct Score)`;
    return `${exam.title}`;
}

function renderChromeAndMetrics() {
    const exam = getActiveExam();
    const select = document.getElementById('activeExamSelect');
    const gradingExamSelect = document.getElementById('gradingExamFilter');
    const hasExam = Boolean(exam);
    select.disabled = !hasExam;
    document.getElementById('configureExamBtn').disabled = !hasExam;
    document.getElementById('deleteExamBtn').disabled = !hasExam;

    if (gradingExamSelect && !hasExam) {
        setFilterSelectDisabledState(gradingExamSelect, true, 'No exams available');
        gradingExamSelect.innerHTML = '<option value="">No Exams</option>';
    }

    if (!exam) {
        select.innerHTML = '<option value="">No Exams</option>';
        document.getElementById('sidebar-badge-participants').textContent = appState.participants.length;
        const mobileBadge0 = document.getElementById('mobile-badge-participants');
        if (mobileBadge0) mobileBadge0.textContent = appState.participants.length;
        setGradingKpiMetrics({
            total: appState.participants.length,
            graded: '0',
            gradedHtml: '0% completed',
            pending: '0',
            mean: '0.00'
        });
        if (activeMobileSheetMode === 'exams') {
            renderMobileWorkspaceSheetContent('exams');
        }
        return;
    }

    // Exam Selector Dropdown
    select.innerHTML = appState.exams.map(e =>
        `<option value="${e.id}" ${e.id === exam.id ? 'selected' : ''}>${escapeHtml(formatExamOptionLabel(e))}</option>`
    ).join('');

    document.getElementById('sidebar-badge-participants').textContent = appState.participants.length;
    const mobileBadge = document.getElementById('mobile-badge-participants');
    if (mobileBadge) mobileBadge.textContent = appState.participants.length;

    if (activeMobileSheetMode === 'exams') {
        renderMobileWorkspaceSheetContent('exams');
    }

    // Score Entry KPI Strip (scoped dynamically to active Score filters)
    updateGradingKpiStrip(exam);
}

function getFilteredGradingParticipants(exam) {
    if (!exam) return [];
    const searchQuery = (document.getElementById('gradingSearchInput')?.value || '').toLowerCase().trim();
    const batchFilter = document.getElementById('gradingBatchFilter')?.value || 'all';
    const unitFilter = document.getElementById('gradingSatradFilter')?.value || 'all';
    const statusFilter = document.getElementById('gradingStatusFilter')?.value || 'all';

    return [...getParticipantsForExam(exam)].sort(compareParticipantsForRanking).filter(p => {
        const pBatch = getParticipantBatch(p);
        const matchText =
            (p.name || '').toLowerCase().includes(searchQuery) ||
            (p.nrp || '').toLowerCase().includes(searchQuery) ||
            (p.rank || '').toLowerCase().includes(searchQuery) ||
            (p.position || '').toLowerCase().includes(searchQuery) ||
            pBatch.toLowerCase().includes(searchQuery) ||
            (p.unit || '').toLowerCase().includes(searchQuery);
        if (!matchText) return false;

        if (batchFilter === '__unassigned__') {
            if (pBatch) return false;
        } else if (batchFilter && batchFilter !== 'all' && pBatch.toLowerCase() !== batchFilter.toLowerCase()) {
            return false;
        }

        if (unitFilter !== 'all' && (p.unit || '').trim() !== unitFilter) return false;

        const evalRes = evaluateParticipantScore(exam, p.id);
        if (statusFilter === 'passed') return evalRes.isGraded && evalRes.isPassed;
        if (statusFilter === 'failed') return evalRes.isGraded && !evalRes.isPassed;
        if (statusFilter === 'ungraded') return !evalRes.isGraded;
        return true;
    });
}

function updateGradingKpiStrip(exam, preFilteredParticipants = null) {
    if (!exam || appState.participants.length === 0) {
        setGradingKpiMetrics({
            total: 0,
            graded: 0,
            gradedHtml: '0% completed',
            pending: 0,
            mean: '0.00'
        });
        return;
    }

    const gradingBatchVal = document.getElementById('gradingBatchFilter')?.value || 'all';
    const gradingUnitVal = document.getElementById('gradingSatradFilter')?.value || 'all';
    const noGradingExamsForFilter = Boolean(
        document.getElementById('gradingBatchFilter') &&
        gradingBatchVal !== 'all' &&
        getExamsForBatchAndUnitFilter(gradingBatchVal, gradingUnitVal).length === 0
    );
    if (noGradingExamsForFilter) {
        setGradingKpiMetrics({
            total: 0,
            graded: 0,
            gradedHtml: '0% completed',
            pending: 0,
            mean: '0.00'
        });
        return;
    }

    const filtered = Array.isArray(preFilteredParticipants)
        ? preFilteredParticipants
        : getFilteredGradingParticipants(exam);
    const total = filtered.length;
    let graded = 0;
    let passed = 0;
    let failed = 0;
    let sum = 0;

    filtered.forEach(p => {
        const res = evaluateParticipantScore(exam, p.id);
        if (res.isGraded) {
            graded++;
            sum += res.finalScore;
            if (res.isPassed) passed++;
            else failed++;
        }
    });

    const pending = Math.max(0, total - graded);
    const mean = graded > 0 ? (sum / graded).toFixed(2) : '0.00';
    setGradingKpiMetrics({
        total,
        graded,
        gradedHtml: graded > 0
            ? `<span class="text-emerald-600 font-semibold">${passed} Passed</span> • <span class="text-rose-600 font-semibold">${failed} Failed</span>`
            : '0% completed',
        pending,
        mean
    });
}

function setGradingKpiMetrics({ total, graded, gradedHtml, pending, mean }) {
    const totalEl = document.getElementById('kpiGradingTotal');
    if (!totalEl) return;
    totalEl.textContent = total;
    document.getElementById('kpiGradingGraded').textContent = graded;
    document.getElementById('kpiGradingGradedPct').innerHTML = gradedHtml;
    document.getElementById('kpiGradingPending').textContent = pending;
    document.getElementById('kpiGradingMean').textContent = mean;
}

function formatBatchFilterOptionLabel(batchName) {
    const raw = String(batchName || '').trim();
    if (!raw) return '';
    const stripped = raw.replace(/^batch[\s_-]*/i, '').trim();
    return `Batch ${stripped || raw}`;
}

function populateBatchFilterSelect(batchElId, candidateParticipants = appState.participants, { includeAllOption = true } = {}) {
    const batchEl = document.getElementById(batchElId);
    if (!batchEl) return includeAllOption ? 'all' : '';

    const batches = [];
    const seenBatches = new Set();
    let hasUnassigned = false;

    (candidateParticipants || []).forEach(p => {
        const b = getParticipantBatch(p);
        if (!b) {
            hasUnassigned = true;
            return;
        }
        const key = b.toLowerCase();
        if (!seenBatches.has(key)) {
            seenBatches.add(key);
            batches.push(b);
        }
    });
    batches.sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }));

    const prevBatch = batchEl.value || (includeAllOption ? 'all' : '');
    const batchOptionsHtml =
        batches.map(b => `<option value="${escapeHtml(b)}">${escapeHtml(formatBatchFilterOptionLabel(b))}</option>`).join('') +
        (hasUnassigned ? '<option value="__unassigned__">Unassigned Batch</option>' : '');

    if (includeAllOption) {
        setFilterSelectDisabledState(batchEl, false);
        batchEl.innerHTML = '<option value="all">All Batches</option>' + batchOptionsHtml;
        if (prevBatch === 'all' || (prevBatch === '__unassigned__' && hasUnassigned) || batches.includes(prevBatch)) {
            batchEl.value = prevBatch;
        } else {
            batchEl.value = 'all';
        }
        return batchEl.value || 'all';
    }

    if (batches.length === 0 && !hasUnassigned) {
        batchEl.innerHTML = '<option value="">No Batches</option>';
        batchEl.value = '';
        setFilterSelectDisabledState(batchEl, true, 'No participant batches yet');
        return '';
    }

    setFilterSelectDisabledState(batchEl, false);
    batchEl.innerHTML = batchOptionsHtml;
    if ((prevBatch === '__unassigned__' && hasUnassigned) || batches.includes(prevBatch)) {
        batchEl.value = prevBatch;
    } else {
        batchEl.value = batches.length > 0 ? batches[batches.length - 1] : '__unassigned__';
    }
    return batchEl.value || '';
}

function setFilterSelectDisabledState(el, isDisabled, disabledTitle = 'Select a Batch first') {
    if (!el) return;
    const disabled = Boolean(isDisabled);
    el.disabled = disabled;
    el.title = disabled ? disabledTitle : '';
    el.classList.toggle('opacity-50', disabled);
    el.classList.toggle('cursor-not-allowed', disabled);
    el.classList.toggle('cursor-pointer', !disabled);
}

function populateUnitFilterSelect(unitElId, selectedBatch = 'all', candidateParticipants = appState.participants) {
    const unitEl = document.getElementById(unitElId);
    if (!unitEl) return 'all';

    const prevUnit = unitEl.value || 'all';
    const units = getUnitsForBatch(selectedBatch, candidateParticipants, false);
    unitEl.innerHTML = '<option value="all">All Units</option>' +
        units.map(u => `<option value="${escapeHtml(u)}">${escapeHtml(u)}</option>`).join('');
    if (!selectedBatch || selectedBatch === 'all') {
        unitEl.value = 'all';
        setFilterSelectDisabledState(unitEl, true, 'Select a Batch first');
        return 'all';
    }
    setFilterSelectDisabledState(unitEl, false);
    if (prevUnit === 'all' || units.includes(prevUnit)) {
        unitEl.value = prevUnit;
    } else {
        unitEl.value = 'all';
    }
    return unitEl.value || 'all';
}

function populateBatchAndUnitPair(batchElId, unitElId, candidateParticipants = appState.participants) {
    const selectedBatch = populateBatchFilterSelect(batchElId, candidateParticipants);
    populateUnitFilterSelect(unitElId, selectedBatch, candidateParticipants);
}

function getExamsForBatchAndUnitFilter(batchFilter = 'all', unitFilter = 'all') {
    const exams = appState.exams || [];
    if ((!batchFilter || batchFilter === 'all') && (!unitFilter || unitFilter === 'all')) {
        return exams;
    }

    const participants = appState.participants || [];
    const batchLower = String(batchFilter || '').trim().toLowerCase();
    const unitLower = String(unitFilter || '').trim().toLowerCase();

    const matchingParticipants = participants.filter(p => {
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

    return exams.filter(exam => {
        if (matchingParticipants.some(p => isParticipantInExamScope(exam, p))) {
            return true;
        }
        if (matchingParticipants.length === 0 && batchFilter && batchFilter !== 'all' && batchFilter !== '__unassigned__') {
            const targetBatches = normalizeStringListClient(exam?.targetBatches);
            const targetUnits = normalizeStringListClient(exam?.targetUnits);
            const batchMatch = targetBatches.length === 0 || targetBatches.some(b => b.toLowerCase() === batchLower);
            const unitMatch = !unitFilter || unitFilter === 'all' || targetUnits.length === 0 || targetUnits.some(u => u.toLowerCase() === unitLower);
            return batchMatch && unitMatch && (targetBatches.length > 0 || targetUnits.length > 0);
        }
        return false;
    });
}

let pendingRankingExamId = null;

function includeExamInRanking(exam) {
    return !isStrictCategoryPass(exam) ||
        document.getElementById('rankingIncludeEntryTest')?.checked === true;
}

function syncRankingCascadeFilters() {
    const examSelectEl = document.getElementById('rankingExamFilter');
    if (!examSelectEl) return;

    const batchEl = document.getElementById('rankingBatchFilter');
    let selectedBatch = populateBatchFilterSelect('rankingBatchFilter', appState.participants);
    const preferredExam = appState.exams.find(exam => exam.id === pendingRankingExamId);
    const preferredExamId = preferredExam && includeExamInRanking(preferredExam) ? preferredExam.id : null;
    if (preferredExamId && batchEl) {
        const matchesExam = batch => getExamsForBatchAndUnitFilter(batch).some(exam => exam.id === preferredExamId);
        if (selectedBatch === 'all' || !matchesExam(selectedBatch)) {
            const matchingBatch = Array.from(batchEl.options).find(option => option.value !== 'all' && matchesExam(option.value));
            batchEl.value = matchingBatch?.value || 'all';
            selectedBatch = batchEl.value;
        }
        const unitEl = document.getElementById('rankingSatradFilter');
        if (unitEl) unitEl.value = 'all';
    }
    const selectedUnit = populateUnitFilterSelect('rankingSatradFilter', selectedBatch, appState.participants);
    const eligibleExams = getExamsForBatchAndUnitFilter(selectedBatch, selectedUnit).filter(includeExamInRanking);

    const previousVal = preferredExamId || examSelectEl.value || 'all';
    const selectedExamExists = eligibleExams.some(exam => exam.id === previousVal);
    pendingRankingExamId = null;
    examSelectEl.innerHTML = '<option value="all">All Exams</option>' +
        eligibleExams.map(exam => `<option value="${escapeHtml(exam.id)}">${escapeHtml(formatExamOptionLabel(exam))}</option>`).join('');
    examSelectEl.value = selectedExamExists ? previousVal : 'all';
    const needsBatch = (!selectedBatch || selectedBatch === 'all') && !selectedExamExists;
    setFilterSelectDisabledState(examSelectEl, needsBatch || eligibleExams.length === 0,
        needsBatch ? 'Select a Batch first' : 'No exams for this batch');
}

let pendingGradingFilterSyncExamId = null;

function getLatestBatchOptionValue(batchEl) {
    if (!batchEl) return 'all';
    const realOptions = Array.from(batchEl.options)
        .filter(opt => opt.value && opt.value !== 'all' && opt.value !== '__unassigned__');
    if (realOptions.length > 0) {
        return realOptions[realOptions.length - 1].value;
    }
    const unassignedOpt = Array.from(batchEl.options).find(opt => opt.value === '__unassigned__');
    return unassignedOpt ? unassignedOpt.value : 'all';
}

function getExamTimestampMs(exam) {
    const parsed = exam?.createdAt ? Date.parse(exam.createdAt) : NaN;
    if (!Number.isNaN(parsed)) return parsed;
    const idMatch = String(exam?.id || '').match(/(\d{10,})/);
    return idMatch ? parseInt(idMatch[1], 10) : 0;
}

function pickLatestExam(examsList) {
    const list = Array.isArray(examsList) ? examsList : [];
    if (list.length === 0) return null;
    let best = list[list.length - 1];
    let bestTs = getExamTimestampMs(best);
    for (let i = list.length - 2; i >= 0; i--) {
        const ts = getExamTimestampMs(list[i]);
        if (ts > bestTs) {
            best = list[i];
            bestTs = ts;
        }
    }
    return best;
}

function applyExamScopeToGradingFilters(exam) {
    const batchEl = document.getElementById('gradingBatchFilter');
    const unitEl = document.getElementById('gradingSatradFilter');
    if (!batchEl || !unitEl) {
        pendingGradingFilterSyncExamId = exam?.id || null;
        return;
    }
    pendingGradingFilterSyncExamId = null;

    const currentBatch = populateBatchFilterSelect('gradingBatchFilter', appState.participants, { includeAllOption: false });
    const targetBatches = normalizeStringListClient(exam?.targetBatches);
    const targetUnits = normalizeStringListClient(exam?.targetUnits);
    const realOptions = Array.from(batchEl.options).filter(opt => opt.value && opt.value !== '__unassigned__');

    let desiredBatch = currentBatch;
    if (targetBatches.length > 0) {
        const targetLowerSet = new Set(targetBatches.map(b => b.toLowerCase()));
        if (!currentBatch || !targetLowerSet.has(currentBatch.toLowerCase())) {
            const matchingOpts = realOptions.filter(opt => targetLowerSet.has(opt.value.toLowerCase()));
            if (matchingOpts.length > 0) {
                desiredBatch = matchingOpts[matchingOpts.length - 1].value;
            }
        }
    } else if (targetUnits.length > 0 && exam) {
        const scopedBatches = Array.from(new Set(
            getParticipantsForExam(exam).map(p => getParticipantBatch(p)).filter(Boolean)
        ));
        const scopedLowerSet = new Set(scopedBatches.map(b => b.toLowerCase()));
        if (scopedLowerSet.size > 0 && (!currentBatch || !scopedLowerSet.has(currentBatch.toLowerCase()))) {
            const matchingOpts = realOptions.filter(opt => scopedLowerSet.has(opt.value.toLowerCase()));
            if (matchingOpts.length > 0) {
                desiredBatch = matchingOpts[matchingOpts.length - 1].value;
            }
        }
    } else if (!desiredBatch && realOptions.length > 0) {
        desiredBatch = realOptions[realOptions.length - 1].value;
    }

    if (desiredBatch) {
        batchEl.value = desiredBatch;
        batchEl.dataset.defaultApplied = '1';
    }

    populateUnitFilterSelect('gradingSatradFilter', desiredBatch || 'all', appState.participants);
    let desiredUnit = 'all';
    if (targetUnits.length === 1) {
        const match = Array.from(unitEl.options).find(opt =>
            opt.value !== 'all' && opt.value.toLowerCase() === targetUnits[0].toLowerCase()
        );
        if (match) desiredUnit = match.value;
    }
    unitEl.value = desiredUnit;
}

function syncGradingCascadeFilters({ switchActiveIfExcluded = false, resetUnitToAll = false, selectLatestExam = false } = {}) {
    const batchEl = document.getElementById('gradingBatchFilter');
    const unitEl = document.getElementById('gradingSatradFilter');
    let selectedBatch = populateBatchFilterSelect('gradingBatchFilter', appState.participants, { includeAllOption: false });
    let initializedLatestBatchNow = false;

    if (batchEl && batchEl.dataset.defaultApplied !== '1') {
        const latestBatch = getLatestBatchOptionValue(batchEl);
        if (latestBatch && latestBatch !== 'all') {
            batchEl.value = latestBatch;
            selectedBatch = latestBatch;
            batchEl.dataset.defaultApplied = '1';
            initializedLatestBatchNow = true;
        }
    }

    if ((resetUnitToAll || initializedLatestBatchNow) && unitEl) {
        unitEl.value = 'all';
    }
    let selectedUnit = populateUnitFilterSelect('gradingSatradFilter', selectedBatch || 'all', appState.participants);
    let eligibleExams = selectedBatch ? getExamsForBatchAndUnitFilter(selectedBatch, selectedUnit) : [];

    if ((selectLatestExam || initializedLatestBatchNow) && selectedBatch) {
        const latestExam = pickLatestExam(eligibleExams);
        if (latestExam && latestExam.id !== appState.activeExamId) {
            appState.activeExamId = latestExam.id;
            saveState();
        }
    } else {
        const activeExam = getActiveExam();
        if (activeExam && selectedBatch && !eligibleExams.some(e => e.id === activeExam.id)) {
            if (switchActiveIfExcluded) {
                const latestExam = pickLatestExam(eligibleExams);
                if (latestExam) {
                    appState.activeExamId = latestExam.id;
                    saveState();
                }
            } else {
                applyExamScopeToGradingFilters(activeExam);
                selectedBatch = batchEl?.value || '';
                selectedUnit = unitEl?.value || 'all';
                eligibleExams = selectedBatch ? getExamsForBatchAndUnitFilter(selectedBatch, selectedUnit) : [];
            }
        }
    }

    const gradingExamSelect = document.getElementById('gradingExamFilter');
    if (gradingExamSelect) {
        const hasExams = appState.exams.length > 0;
        if (!hasExams) {
            setFilterSelectDisabledState(gradingExamSelect, true, 'No exams available');
            gradingExamSelect.innerHTML = '<option value="">No Exams</option>';
        } else if (!selectedBatch) {
            setFilterSelectDisabledState(gradingExamSelect, true, 'No participant batches yet');
            gradingExamSelect.innerHTML = '<option value="">No Exams</option>';
        } else if (eligibleExams.length === 0) {
            setFilterSelectDisabledState(gradingExamSelect, true, 'No exams for this batch/unit');
            gradingExamSelect.innerHTML = '<option value="">No Exams</option>';
        } else {
            setFilterSelectDisabledState(gradingExamSelect, false);
            const currentActiveId = getActiveExam()?.id || '';
            const selectedId = eligibleExams.some(e => e.id === currentActiveId)
                ? currentActiveId
                : (pickLatestExam(eligibleExams)?.id || eligibleExams[0].id);
            gradingExamSelect.innerHTML = eligibleExams.map(e =>
                `<option value="${escapeHtml(e.id)}" ${e.id === selectedId ? 'selected' : ''}>${escapeHtml(formatExamOptionLabel(e))}</option>`
            ).join('');
            gradingExamSelect.value = selectedId;
        }
    }
    return { selectedBatch, selectedUnit, eligibleExams };
}

function populateSatradFilterDropdowns() {
    syncGradingCascadeFilters({ switchActiveIfExcluded: false });
    syncRankingCascadeFilters();
    populateBatchAndUnitPair('participantBatchFilter', 'participantUnitFilter', appState.participants);
    refreshKnownDatalists();
}

function handleGradingBatchFilterChange() {
    const batchEl = document.getElementById('gradingBatchFilter');
    if (batchEl) batchEl.dataset.defaultApplied = '1';
    syncGradingCascadeFilters({
        switchActiveIfExcluded: true,
        resetUnitToAll: true,
        selectLatestExam: true
    });
    renderChromeAndMetrics();
    renderGradingTable();
}

function handleGradingUnitFilterChange() {
    syncGradingCascadeFilters({ switchActiveIfExcluded: true });
    renderChromeAndMetrics();
    renderGradingTable();
}

function handleRankingBatchFilterChange() {
    syncRankingCascadeFilters();
    renderRankingTab();
}

function handleRankingUnitFilterChange() {
    syncRankingCascadeFilters();
    renderRankingTab();
}

function handleParticipantBatchFilterChange() {
    populateBatchAndUnitPair('participantBatchFilter', 'participantUnitFilter', appState.participants);
    renderParticipantsTable();
}

function refreshKnownDatalists() {
    const unitsList = document.getElementById('knownUnitsDatalist');
    if (unitsList) {
        unitsList.innerHTML = getAllKnownUnits()
            .map(u => `<option value="${escapeHtml(u)}"></option>`)
            .join('');
    }
    const batchesList = document.getElementById('knownBatchesDatalist');
    if (batchesList) {
        batchesList.innerHTML = getAllKnownBatches()
            .map(b => `<option value="${escapeHtml(b)}"></option>`)
            .join('');
    }
}

function populateRankingExamFilter() {
    syncRankingCascadeFilters();
}

// =========================================================================
// 5. VIEW 1: SCORE ENTRY TABLE (SORTED BY MILITARY RANK HIERARCHY)
// =========================================================================
function renderGradingTable() {
    const exam = getActiveExam();
    const thead = document.getElementById('gradingTableHead');
    const tbody = document.getElementById('gradingTableBody');
    const emptyState = document.getElementById('gradingEmptyState');
    if (!thead || !tbody || !emptyState) return;

    if (!exam) {
        updateGradingKpiStrip(null);
        thead.innerHTML = '';
        emptyState.classList.add('hidden');
        tbody.innerHTML = `<tr><td colspan="8" class="py-12 px-4 text-center">
            <p class="text-sm font-semibold text-slate-700">No Exams Yet</p>
            <p class="mt-1 mb-4 text-xs text-slate-500">Create a new exam or import an exam score sheet (.xlsx) to get started.</p>
            <div class="inline-flex flex-wrap items-center justify-center gap-2">
                <button onclick="openCreateExamModal()" class="px-4 py-2 rounded-lg bg-brand-600 text-white text-xs font-semibold hover:bg-brand-700 transition cursor-pointer">Create Exam</button>
                <button onclick="openImportScoresModal()" class="px-4 py-2 rounded-lg border border-slate-200 bg-white text-slate-700 text-xs font-semibold hover:bg-slate-50 transition cursor-pointer">Import Scores</button>
            </div>
        </td></tr>`;
        return;
    }

    if (appState.participants.length === 0) {
        updateGradingKpiStrip(exam);
        thead.innerHTML = '';
        tbody.innerHTML = '';
        emptyState.classList.remove('hidden');
        return;
    }
    emptyState.classList.add('hidden');

    const gradingBatch = document.getElementById('gradingBatchFilter')?.value || '';
    const gradingUnit = document.getElementById('gradingSatradFilter')?.value || 'all';
    const eligibleGradingExams = gradingBatch ? getExamsForBatchAndUnitFilter(gradingBatch, gradingUnit) : [];
    if (eligibleGradingExams.length === 0) {
        updateGradingKpiStrip(exam);
        thead.innerHTML = '';
        emptyState.classList.add('hidden');
        tbody.innerHTML = `<tr><td colspan="8" class="py-12 px-4 text-center">
            <p class="text-sm font-semibold text-slate-700">No Exams Match Selected Filter</p>
            <p class="mt-1 mb-4 text-xs text-slate-500">No exams target the selected batch and unit yet.</p>
            <button onclick="openCreateExamModal()" class="px-4 py-2 rounded-lg bg-brand-600 text-white text-xs font-semibold hover:bg-brand-700 transition cursor-pointer">Create Exam</button>
        </td></tr>`;
        return;
    }

    const filteredParticipants = getFilteredGradingParticipants(exam);
    updateGradingKpiStrip(exam, filteredParticipants);

    const mode = getExamScoringMode(exam);
    const isDirectMode = mode === 'direct';
    const isEntryTest = isCategoryScoringMode(mode);
    const isCatDirect = isEntryTest && getCategoryInputMode(exam) === 'direct';
    const categories = isEntryTest ? (exam.categories || []) : [];
    const gradingColSpan = isEntryTest ? 7 + categories.length : 8;

    thead.innerHTML = `<tr>
        <th class="py-3 px-2 w-8 text-center">#</th>
        <th class="py-3 px-2 min-w-[110px]">Personnel ID</th>
        <th class="py-3 px-2 min-w-[80px]">Military Rank</th>
        <th class="py-3 px-2 min-w-[140px]">Full Name</th>
        <th class="py-3 px-2 min-w-[85px]">Batch</th>
        <th class="py-3 px-2 min-w-[95px]">Unit</th>
        ${isEntryTest
            ? categories.map(category => `<th class="py-3 px-2 text-center min-w-[130px]">
                ${escapeHtml(formatCategoryName(category.name))}
                <span class="block text-[10px] font-medium normal-case">${isCatDirect
                    ? (Number.isFinite(category.passingScore) ? `Pass ${category.passingScore}` : '')
                    : (isStrictCategoryPass(exam) || category.minCorrect > 0
                        ? `Min ${category.minCorrect} / ${category.totalQuestions}`
                        : `${category.totalQuestions} Questions`)}</span>
            </th>`).join('')
            : `<th class="py-3 px-2 text-center min-w-[180px]">${isDirectMode ? 'Direct Score' : 'Correct Answers'}</th>`}
        <th class="py-3 px-2 text-right min-w-[125px]">${mode === 'englishTest' ? 'Total L & R' : 'Final Score'}</th>
    </tr>`;

    if (filteredParticipants.length === 0) {
        const emptyMsg = getParticipantsForExam(exam).length === 0
            ? 'No participants belong to this exam’s selected Batch/Unit scope.'
            : 'No participants match your search or filter criteria.';
        tbody.innerHTML = `<tr><td colspan="${gradingColSpan}" class="py-10 text-center text-slate-500 text-xs sm:text-sm">${emptyMsg}</td></tr>`;
        return;
    }

    const examGrades = appState.grades[exam.id] || {};

    tbody.innerHTML = filteredParticipants.map((p, idx) => {
        const record = examGrades[p.id] || {};
        const evalRes = evaluateParticipantScore(exam, p.id);
        const scoreIsVisible = evalRes.isGraded || (isEntryTest && evalRes.hasAnyScore);
        const scoreScale = mode === 'englishTest' ? 990 : 100;
        const barWidth = scoreIsVisible ? Math.min(100, Math.max(0, (evalRes.finalScore / scoreScale) * 100)) : 0;

        let inputCellHtml = '';
        if (isEntryTest) {
            inputCellHtml = '';
        } else if (isDirectMode) {
            const directVal = (record.directScore !== undefined && record.directScore !== null) ? record.directScore : '';
            inputCellHtml = `
                <div class="inline-flex items-center gap-1">
                    <button type="button" id="btn-dec-${p.id}" onclick="adjustDirectScore('${p.id}', -1)" title="Decrease by 1"
                        ${directVal === '' || Number(directVal) <= 0 ? 'disabled' : ''}
                        class="w-7 h-7 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 active:bg-slate-200 disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-slate-50 text-slate-700 font-bold flex items-center justify-center transition cursor-pointer">−</button>
                    <input type="number" step="any" min="0"
                        id="input-direct-${p.id}"
                        data-field="direct"
                        value="${directVal}"
                        oninput="updateDirectScore('${p.id}', this.value, this)"
                        onkeydown="handleGridKeydown(event, this)"
                        placeholder="-"
                        class="grade-input grade-input-direct w-20 h-7 text-center text-xs sm:text-sm font-mono font-bold rounded-lg border border-slate-200 bg-white focus:border-brand-600 focus:ring-2 focus:ring-brand-600/15 outline-none transition">
                    <button type="button" id="btn-inc-${p.id}" onclick="adjustDirectScore('${p.id}', 1)" title="Increase by 1"
                        class="w-7 h-7 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 active:bg-slate-200 disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-slate-50 text-slate-700 font-bold flex items-center justify-center transition cursor-pointer">+</button>
                </div>`;
        } else {
            const correctVal = (record.correctCount !== undefined && record.correctCount !== null) ? record.correctCount : '';
            inputCellHtml = `
                <div class="inline-flex items-center gap-1 whitespace-nowrap">
                    <button type="button" id="btn-dec-${p.id}" onclick="adjustCorrectCount('${p.id}', -1)" title="Decrease by 1"
                        ${correctVal === '' || Number(correctVal) <= 0 ? 'disabled' : ''}
                        class="w-7 h-7 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 active:bg-slate-200 disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-slate-50 text-slate-700 font-bold flex items-center justify-center transition cursor-pointer">−</button>
                    <input type="number" step="any" min="0" max="${exam.questionCount}"
                        id="input-correct-${p.id}"
                        data-field="correct"
                        value="${correctVal}"
                        oninput="updateCorrectScore('${p.id}', this.value, this)"
                        onkeydown="handleGridKeydown(event, this)"
                        placeholder="-"
                        class="grade-input grade-input-correct w-16 h-7 text-center text-xs sm:text-sm font-mono font-bold rounded-lg border border-slate-200 bg-white focus:border-brand-600 focus:ring-2 focus:ring-brand-600/15 outline-none transition">
                    <button type="button" id="btn-inc-${p.id}" onclick="adjustCorrectCount('${p.id}', 1)" title="Increase by 1"
                        ${correctVal !== '' && Number(correctVal) >= exam.questionCount ? 'disabled' : ''}
                        class="w-7 h-7 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 active:bg-slate-200 disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-slate-50 text-slate-700 font-bold flex items-center justify-center transition cursor-pointer">+</button>
                    <span class="text-[11px] font-mono text-slate-400">/ ${exam.questionCount}</span>
                </div>`;
        }

        const categoryInputCellsHtml = isEntryTest
            ? categories.map(category => {
                const correctValue = evalRes.categoryCorrectCounts[category.id];
                const stepAttr = isCatDirect ? 'any' : '1';
                const maxAttr = isCatDirect ? '' : `max="${category.totalQuestions}"`;
                return `<td class="py-3 px-2 text-center">
                    <input type="number" step="${stepAttr}" min="0" ${maxAttr}
                        id="input-entry-${escapeHtml(category.id)}-${p.id}"
                        data-field="entry-category-${escapeHtml(category.id)}"
                        data-category-id="${escapeHtml(category.id)}"
                        value="${correctValue === null || correctValue === undefined ? '' : correctValue}"
                        oninput="updateEntryTestCategoryScore('${p.id}', this.dataset.categoryId, this.value, this)"
                        onkeydown="handleGridKeydown(event, this)"
                        placeholder="-"
                        class="grade-input grade-input-entry-test w-16 h-7 text-center text-xs font-mono font-bold rounded-lg border border-slate-200 bg-white focus:border-brand-600 focus:ring-2 focus:ring-brand-600/15 outline-none transition">
                </td>`;
            }).join('')
            : `<td class="py-3 px-2 text-center">${inputCellHtml}</td>`;

        return `<tr class="hover:bg-slate-50/90 transition">
            <td class="py-3 px-2 text-center text-xs font-mono font-medium text-slate-400">${idx + 1}</td>
            <td class="py-3 px-2 font-mono tabular-nums text-xs font-medium text-slate-700 whitespace-nowrap">${escapeHtml(p.nrp || '-')}</td>
            <td class="py-3 px-2 text-xs whitespace-nowrap">
                ${p.rank ? `<span class="inline-flex items-center px-2 py-0.5 rounded-md bg-brand-50 text-brand-700 border border-brand-200/70 font-semibold">${escapeHtml(p.rank)}</span>` : '<span class="text-slate-400">-</span>'}
            </td>
            <td class="py-3 px-2 font-semibold text-slate-900 leading-snug">${escapeHtml(p.name)}</td>
            <td class="py-3 px-2 text-xs font-medium text-slate-600 whitespace-nowrap">
                ${(() => {
                const b = getParticipantBatch(p);
                return b ? `<span class="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200/70">${escapeHtml(b)}</span>` : '<span class="text-slate-400">-</span>';
            })()}
            </td>
            <td class="py-3 px-2 text-xs font-medium text-slate-600 whitespace-nowrap">
                ${p.unit ? `<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-200/80">${escapeHtml(p.unit)}</span>` : '<span class="text-slate-400">-</span>'}
            </td>
            ${categoryInputCellsHtml}
            <td class="py-3 px-2">
                <div class="flex flex-col w-full">
                    <div class="flex items-center justify-between gap-2 w-full">
                        <span id="pass-badge-${p.id}" class="shrink-0">${renderPassBadgeHtml(evalRes.status)}</span>
                        <span id="final-score-${p.id}" class="font-mono tabular-nums font-bold text-sm sm:text-base ${!scoreIsVisible ? 'text-slate-300' : (!evalRes.isGraded ? 'text-brand-600' : (evalRes.isPassed === true ? 'text-emerald-700' : (evalRes.isPassed === false ? 'text-rose-600' : 'text-brand-700')))}">
                            ${scoreIsVisible ? evalRes.finalScore : '—'}
                        </span>
                    </div>
                    <div id="score-note-${p.id}" class="mt-0.5 text-[10px] leading-tight text-slate-600">${escapeHtml(evalRes.scoreNote || '')}</div>
                    <div id="failed-categories-${p.id}" title="${escapeHtml(formatFailedCategoriesTitle(evalRes.failedCategories))}" class="mt-0.5 text-[10px] leading-tight text-rose-600 truncate max-w-[170px] ${evalRes.failedCategories?.length ? '' : 'hidden'}">${escapeHtml(formatFailedCategoriesShort(evalRes.failedCategories))}</div>
                    <div class="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden mt-1 border border-slate-200/50">
                        <div id="score-bar-${p.id}" class="h-full rounded-full transition-all duration-200 ${!scoreIsVisible ? 'bg-transparent' : (!evalRes.isGraded ? 'bg-brand-500' : (evalRes.isPassed === true ? 'bg-emerald-600' : (evalRes.isPassed === false ? 'bg-rose-500' : 'bg-brand-600')))}" style="width: ${barWidth}%"></div>
                    </div>
                </div>
            </td>
        </tr>`;
    }).join('');
}

function adjustCorrectCount(participantId, delta) {
    const exam = getActiveExam();
    const examGrades = appState.grades[exam.id] || {};
    const current = (examGrades[participantId] && examGrades[participantId].correctCount !== null && examGrades[participantId].correctCount !== undefined && examGrades[participantId].correctCount !== '')
        ? parseFloat(examGrades[participantId].correctCount)
        : 0;
    const nextVal = Math.min(exam.questionCount, Math.max(0, formatCleanNumber(current + delta)));
    const inputEl = document.getElementById(`input-correct-${participantId}`);
    if (inputEl) inputEl.value = nextVal;
    updateCorrectScore(participantId, nextVal, inputEl);
}

function adjustDirectScore(participantId, delta) {
    const exam = getActiveExam();
    const examGrades = appState.grades[exam.id] || {};
    const current = (examGrades[participantId] && examGrades[participantId].directScore !== null && examGrades[participantId].directScore !== undefined && examGrades[participantId].directScore !== '')
        ? parseFloat(examGrades[participantId].directScore)
        : 0;
    const nextVal = Math.max(0, formatCleanNumber(current + delta));
    const inputEl = document.getElementById(`input-direct-${participantId}`);
    if (inputEl) inputEl.value = nextVal;
    updateDirectScore(participantId, nextVal, inputEl);
}

function recordDirtyGradeEntry(examId, participantId, record) {
    if (!usesRealtimeSyncServer()) return;
    gradeDirtySeqCounter++;
    let examMap = dirtyGradeEntries.get(examId);
    if (!examMap) {
        examMap = new Map();
        dirtyGradeEntries.set(examId, examMap);
    }
    examMap.set(participantId, {
        record: { ...record },
        dirtySeq: gradeDirtySeqCounter
    });
    markSyncActivity();
}

function setExamGradeField(exam, participantId, field, rawValue, maxAllowed, inputEl, overflowMessage) {
    if (!appState.grades[exam.id]) appState.grades[exam.id] = {};
    if (!appState.grades[exam.id][participantId]) appState.grades[exam.id][participantId] = {};

    const strVal = String(rawValue ?? '').trim();
    if (strVal === '') {
        appState.grades[exam.id][participantId][field] = null;
        recordDirtyGradeEntry(exam.id, participantId, appState.grades[exam.id][participantId]);
        saveState();
        queueExamGradesSave(exam);
        updateRowDisplayOnly(exam, participantId);
        renderChromeAndMetrics();
        return null;
    }

    let parsedVal = parseFloat(strVal);
    if (!Number.isFinite(parsedVal)) {
        if (inputEl) inputEl.value = '';
        appState.grades[exam.id][participantId][field] = null;
        recordDirtyGradeEntry(exam.id, participantId, appState.grades[exam.id][participantId]);
        saveState();
        queueExamGradesSave(exam);
        updateRowDisplayOnly(exam, participantId);
        renderChromeAndMetrics();
        return null;
    }

    if (parsedVal < 0) {
        parsedVal = 0;
        if (inputEl) inputEl.value = 0;
    } else if (parsedVal > maxAllowed) {
        parsedVal = maxAllowed;
        if (inputEl) inputEl.value = maxAllowed;
        showToast(overflowMessage, 'warning');
    }

    appState.grades[exam.id][participantId][field] = parsedVal;
    recordDirtyGradeEntry(exam.id, participantId, appState.grades[exam.id][participantId]);
    saveState();
    queueExamGradesSave(exam);
    updateRowDisplayOnly(exam, participantId);
    renderChromeAndMetrics();
    return parsedVal;
}

function updateCorrectScore(participantId, rawValue, inputElParam) {
    const exam = getActiveExam();
    const inputEl = inputElParam || document.getElementById(`input-correct-${participantId}`);
    const maxAllowed = Math.max(1, parseInt(exam.questionCount, 10) || 1);
    setExamGradeField(
        exam,
        participantId,
        'correctCount',
        rawValue,
        maxAllowed,
        inputEl,
        `Correct answers cannot exceed ${maxAllowed} total questions.`
    );
}

function updateDirectScore(participantId, rawValue, inputElParam) {
    const exam = getActiveExam();
    const inputEl = inputElParam || document.getElementById(`input-direct-${participantId}`);
    setExamGradeField(
        exam,
        participantId,
        'directScore',
        rawValue,
        Infinity,
        inputEl
    );
}

function updateEntryTestCategoryScore(participantId, categoryId, rawValue, inputEl) {
    const exam = getActiveExam();
    const category = exam?.categories?.find(item => item.id === categoryId);
    if (!exam || !isCategoryScoringMode(getExamScoringMode(exam)) || !category) return;

    const isCatDirect = getCategoryInputMode(exam) === 'direct';
    const raw = String(rawValue ?? '').trim();
    let correctCount = null;
    if (raw !== '') {
        const parsed = Number(raw);
        if (isCatDirect) {
            if (!Number.isFinite(parsed)) return;
            correctCount = formatCleanNumber(Math.max(0, parsed));
            if (inputEl && parsed < 0) {
                inputEl.value = 0;
                showToast('Category score cannot be negative.', 'warning');
            }
        } else {
            if (!Number.isInteger(parsed)) {
                const existing = appState.grades[exam.id]?.[participantId]?.categoryCorrectCounts?.[categoryId];
                if (inputEl) inputEl.value = existing === null || existing === undefined ? '' : existing;
                showToast('Category correct answers must be a whole number.', 'warning');
                return;
            }
            correctCount = Math.min(category.totalQuestions, Math.max(0, parsed));
            if (inputEl && correctCount !== parsed) {
                inputEl.value = correctCount;
                showToast(`Correct answers must be between 0 and ${category.totalQuestions}.`, 'warning');
            }
        }
    }

    if (!appState.grades[exam.id]) appState.grades[exam.id] = {};
    if (!appState.grades[exam.id][participantId]) appState.grades[exam.id][participantId] = {};
    const record = appState.grades[exam.id][participantId];
    if (!record.categoryCorrectCounts) record.categoryCorrectCounts = {};
    record.categoryCorrectCounts[categoryId] = correctCount;

    recordDirtyGradeEntry(exam.id, participantId, record);
    saveState();
    queueExamGradesSave(exam);
    updateRowDisplayOnly(exam, participantId);
    renderChromeAndMetrics();
}

function formatFailedCategoriesShort(failedCategories) {
    const list = Array.isArray(failedCategories) ? failedCategories : [];
    if (list.length === 0) return '';
    return list.map(c => `${formatCategoryName(c.name)} (${c.correct}/${c.minCorrect})`).join(', ');
}

function formatFailedCategoriesTitle(failedCategories) {
    const short = formatFailedCategoriesShort(failedCategories);
    return short ? `Failed: ${short}` : '';
}

function updateRowDisplayOnly(exam, participantId) {
    const evalRes = evaluateParticipantScore(exam, participantId);
    const mode = getExamScoringMode(exam);

    const passBadgeEl = document.getElementById(`pass-badge-${participantId}`);
    if (passBadgeEl) {
        passBadgeEl.innerHTML = renderPassBadgeHtml(evalRes.status);
    }

    const scoreNoteEl = document.getElementById(`score-note-${participantId}`);
    if (scoreNoteEl) scoreNoteEl.textContent = evalRes.scoreNote || '';

    const failedCategoriesEl = document.getElementById(`failed-categories-${participantId}`);
    if (failedCategoriesEl) {
        const failedCategories = evalRes.failedCategories || [];
        failedCategoriesEl.textContent = formatFailedCategoriesShort(failedCategories);
        failedCategoriesEl.title = formatFailedCategoriesTitle(failedCategories);
        failedCategoriesEl.classList.toggle('hidden', failedCategories.length === 0);
    }

    const finalEl = document.getElementById(`final-score-${participantId}`);
    if (finalEl) {
        const scoreIsVisible = evalRes.isGraded || (isCategoryScoringMode(mode) && evalRes.hasAnyScore);
        finalEl.textContent = scoreIsVisible ? evalRes.finalScore : '—';
        finalEl.className = `font-mono tabular-nums font-bold text-sm sm:text-base ${!scoreIsVisible ? 'text-slate-300' : (!evalRes.isGraded ? 'text-brand-600' : (evalRes.isPassed === true ? 'text-emerald-700' : (evalRes.isPassed === false ? 'text-rose-600' : 'text-brand-700')))}`;
    }

    const barEl = document.getElementById(`score-bar-${participantId}`);
    if (barEl) {
        const scoreIsVisible = evalRes.isGraded || (isCategoryScoringMode(mode) && evalRes.hasAnyScore);
        const scoreScale = exam.scoringMode === 'englishTest' ? 990 : 100;
        const barWidth = scoreIsVisible ? Math.min(100, Math.max(0, (evalRes.finalScore / scoreScale) * 100)) : 0;
        barEl.style.width = `${barWidth}%`;
        barEl.className = `h-full rounded-full transition-all duration-200 ${!scoreIsVisible ? 'bg-transparent' : (!evalRes.isGraded ? 'bg-brand-500' : (evalRes.isPassed === true ? 'bg-emerald-600' : (evalRes.isPassed === false ? 'bg-rose-500' : 'bg-brand-600')))}`;
    }

    const maxLimit = mode === 'direct' ? Infinity : exam.questionCount;
    const currentVal = mode === 'direct' ? evalRes.directScore : evalRes.correctCount;

    const decBtn = document.getElementById(`btn-dec-${participantId}`);
    if (decBtn) {
        decBtn.disabled = !evalRes.isGraded || currentVal <= 0;
    }

    const incBtn = document.getElementById(`btn-inc-${participantId}`);
    if (incBtn) {
        incBtn.disabled = evalRes.isGraded && currentVal >= maxLimit;
    }
}

function handleGridKeydown(e, currentInput) {
    if (e.key === 'Enter') {
        e.preventDefault();
        const field = currentInput.dataset.field;
        const selector = field ? `input[data-field="${field}"]` : '.grade-input';
        const inputs = Array.from(document.querySelectorAll(selector));
        const idx = inputs.indexOf(currentInput);
        if (idx > -1 && idx + 1 < inputs.length) {
            inputs[idx + 1].focus();
            inputs[idx + 1].select();
        } else {
            currentInput.blur();
        }
    }
}

// =========================================================================
// 6. VIEW 2: LEADERBOARD & ANALYTICS
// =========================================================================
const RANKING_PER_PAGE = 10;
let rankingCurrentPage = 1;
let lastRankingFilterKey = '';

function setRankingPage(page) {
    rankingCurrentPage = Math.max(1, page);
    renderRankingTab();
}

function renderPaginationControls(paginationEl, pageInfoEl, pageControlsEl, currentPage, totalItems, perPage, onPageFnName) {
    if (!paginationEl || !pageInfoEl || !pageControlsEl) return;
    if (totalItems === 0) {
        paginationEl.classList.add('hidden');
        return;
    }
    const totalPages = Math.max(1, Math.ceil(totalItems / perPage));
    const safePage = Math.min(Math.max(1, currentPage), totalPages);
    const startIndex = (safePage - 1) * perPage;
    const endIndex = Math.min(startIndex + perPage, totalItems);

    paginationEl.classList.remove('hidden');
    pageInfoEl.textContent = `${startIndex + 1}–${endIndex} of ${totalItems}`;

    const pages = getPaginationPages(safePage, totalPages);
    pageControlsEl.innerHTML = `
        <button type="button" onclick="${onPageFnName}(${safePage - 1})"
            ${safePage <= 1 ? 'disabled' : ''}
            class="px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed text-xs font-semibold text-slate-700 transition cursor-pointer">Prev</button>
        ${pages.map(page => page === '...'
        ? '<span class="px-1.5 text-xs text-slate-400">...</span>'
        : `<button type="button" onclick="${onPageFnName}(${page})"
                class="min-w-[28px] h-7 px-2 rounded-lg text-xs font-mono font-semibold transition cursor-pointer ${page === safePage ? 'bg-brand-600 text-white border border-brand-600' : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-100'}">${page}</button>`
    ).join('')}
        <button type="button" onclick="${onPageFnName}(${safePage + 1})"
            ${safePage >= totalPages ? 'disabled' : ''}
            class="px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed text-xs font-semibold text-slate-700 transition cursor-pointer">Next</button>
    `;
}

function renderRankingTab() {
    if (!document.getElementById('rankingTableBody')) return;
    syncRankingCascadeFilters();
    const totalParticipants = appState.participants.length;
    const selectedExamFilter = document.getElementById('rankingExamFilter')?.value || 'all';
    const isOverallMode = selectedExamFilter === 'all';
    const rankingExams = appState.exams.filter(includeExamInRanking);
    const selectedExam = isOverallMode
        ? null
        : (rankingExams.find(exam => exam.id === selectedExamFilter) || null);
    const hasExams = rankingExams.length > 0;

    const avgEl = document.getElementById('statAvgScore');
    const passedCountEl = document.getElementById('statPassedCount');
    const passedRateEl = document.getElementById('statPassedRate');
    const failedCountEl = document.getElementById('statFailedCount');
    const failedRateEl = document.getElementById('statFailedRate');
    const paginationEl = document.getElementById('rankingPagination');

    const rankingThead = document.getElementById('rankingTableHead');
    const isDirectMode = !isOverallMode && selectedExam ? getExamScoringMode(selectedExam) === 'direct' : false;
    const isEntryTestMode = !isOverallMode && selectedExam ? isCategoryScoringMode(getExamScoringMode(selectedExam)) : false;
    const isEnglish = getExamScoringMode(selectedExam) === 'englishTest';
    const englishCategories = isEnglish ? (selectedExam.categories || []) : [];
    const middleColLabel = isOverallMode ? 'Exams Graded' : 'Correct';
    const colSpan = 8 + (isEnglish ? englishCategories.length : (isDirectMode ? 0 : 1));

    if (rankingThead) {
        rankingThead.innerHTML = `<tr>
            <th class="py-3 px-4 w-16 text-center">Rank</th>
            <th class="py-3 px-4 min-w-[145px]">Personnel ID</th>
            <th class="py-3 px-4 min-w-[100px]">Military Rank</th>
            <th class="py-3 px-4 min-w-[190px]">Full Name</th>
            <th class="py-3 px-4 min-w-[100px]">Batch</th>
            <th class="py-3 px-4 min-w-[140px]">Unit</th>
            ${isEnglish
                ? englishCategories.map(category => `<th class="py-3 px-4 text-center">${escapeHtml(formatCategoryName(category.name))}</th>`).join('')
                : (isDirectMode ? '' : `<th class="py-3 px-4 text-center">${middleColLabel}</th>`)}
            <th class="py-3 px-4 text-right">${isOverallMode ? 'Average' : (isEnglish ? 'Total L & R' : 'Final Score')}</th>
            <th class="py-3 px-4 text-center">Status</th>
        </tr>`;
    }

    if (!hasExams || (!isOverallMode && !selectedExam)) {
        avgEl.textContent = '0.00';
        passedCountEl.textContent = '0';
        passedRateEl.textContent = '0%';
        failedCountEl.textContent = '0';
        failedRateEl.textContent = '0%';
        document.getElementById('podiumContainer').classList.add('hidden');
        document.getElementById('podiumContainer').classList.remove('grid');
        if (paginationEl) paginationEl.classList.add('hidden');
        document.getElementById('rankingTableBody').innerHTML = `<tr><td colspan="${colSpan}" class="py-12 text-center">
            <p class="text-sm font-semibold text-slate-700 mb-3">No Exams Yet</p>
            <button onclick="openCreateExamModal()" class="px-4 py-2 rounded-lg bg-brand-600 text-white text-xs font-semibold hover:bg-brand-700 transition cursor-pointer">Create Exam</button>
        </td></tr>`;
        return;
    }

    const rankingQuery = (document.getElementById('rankingSearchInput')?.value || '').toLowerCase().trim();
    const rankingBatch = document.getElementById('rankingBatchFilter')?.value || 'all';
    const rankingUnit = document.getElementById('rankingSatradFilter')?.value || 'all';
    const filterKey = `${selectedExamFilter}|${rankingBatch}|${rankingUnit}|${rankingQuery}`;
    if (filterKey !== lastRankingFilterKey) {
        rankingCurrentPage = 1;
        lastRankingFilterKey = filterKey;
    }

    const fullRankedList = isOverallMode ? computeOverallRankedList(rankingExams) : computeRankedList(selectedExam);
    const filteredRanked = fullRankedList.filter(item => {
        const pBatch = getParticipantBatch(item);
        const matchText =
            (item.name || '').toLowerCase().includes(rankingQuery) ||
            (item.nrp || '').toLowerCase().includes(rankingQuery) ||
            (item.rank || '').toLowerCase().includes(rankingQuery) ||
            (item.position || '').toLowerCase().includes(rankingQuery) ||
            pBatch.toLowerCase().includes(rankingQuery) ||
            (item.unit || '').toLowerCase().includes(rankingQuery);
        if (!matchText) return false;
        if (rankingBatch === '__unassigned__') {
            if (pBatch) return false;
        } else if (rankingBatch !== 'all' && pBatch.toLowerCase() !== rankingBatch.toLowerCase()) {
            return false;
        }
        if (rankingUnit !== 'all' && (item.unit || '').trim() !== rankingUnit) return false;
        return true;
    });

    const gradedList = filteredRanked.filter(r => r.isGraded);
    const passFailList = gradedList.filter(r => r.isPassed !== null);

    const passedCount = passFailList.filter(r => r.isPassed === true).length;
    const failedCount = passFailList.filter(r => r.isPassed === false).length;
    const passPct = passFailList.length > 0 ? Math.round((passedCount / passFailList.length) * 100) : 0;
    const failPct = passFailList.length > 0 ? 100 - passPct : 0;
    passedCountEl.textContent = passedCount;
    passedRateEl.textContent = `${passPct}% of graded`;
    failedCountEl.textContent = failedCount;
    failedRateEl.textContent = `${failPct}% of graded`;


    if (gradedList.length === 0) {
        avgEl.textContent = '0.00';
    } else {
        const scores = gradedList.map(g => g.finalScore);
        const avg = scores.reduce((a, b) => a + b, 0) / scores.length;
        avgEl.textContent = avg.toFixed(2);
    }

    // Top 3 Podium Cards (1 representative per Rank 1, 2, 3 — highest military rank then smallest NRP on ties)
    const podiumContainer = document.getElementById('podiumContainer');
    const top3 = [1, 2, 3].map(r => gradedList.find(item => item.rankNumber === r)).filter(Boolean);
    if (top3.length > 0) {
        podiumContainer.classList.remove('hidden');
        podiumContainer.classList.add('grid');
        const podiumThemes = [
            {
                card: 'bg-gradient-to-br from-amber-50/90 via-white to-amber-50/40 border-amber-300/90',
                badge: 'bg-amber-500 text-white',
                label: '1',
                icon: 'trophy',
                scoreText: 'text-amber-700'
            },
            {
                card: 'bg-gradient-to-br from-slate-100/90 via-white to-slate-50 border-slate-300/90',
                badge: 'bg-slate-600 text-white',
                label: '2',
                icon: 'medal',
                scoreText: 'text-slate-800'
            },
            {
                card: 'bg-gradient-to-br from-orange-50/80 via-white to-amber-50/30 border-orange-200/90',
                badge: 'bg-orange-600 text-white',
                label: '3',
                icon: 'award',
                scoreText: 'text-orange-700'
            }
        ];

        podiumContainer.innerHTML = top3.map(item => {
            const theme = podiumThemes[(item.rankNumber || 1) - 1] || podiumThemes[0];
            const itemBatch = getParticipantBatch(item);
            const unitMeta = itemBatch ? `${itemBatch} • ${item.unit || '-'}` : (item.unit || '-');
            return `<div class="p-4 rounded-xl border ${theme.card} shadow-enterprise flex items-center justify-between gap-3">
                <div class="min-w-0">
                    <div class="flex items-center gap-1.5 mb-1.5">
                        <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold ${theme.badge}">
                            <i data-lucide="${theme.icon}" class="w-3 h-3"></i> ${item.rankNumber || theme.label}
                        </span>
                        ${item.rank ? `<span class="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-white/80 text-slate-700 border border-slate-200">${escapeHtml(item.rank)}</span>` : ''}
                    </div>
                    <h3 class="text-sm font-bold text-slate-900 truncate">${escapeHtml(item.name)}</h3>
                    <p class="text-[11px] font-mono text-slate-500 truncate mt-0.5">${escapeHtml(item.nrp || '-')} • <span class="font-sans font-semibold text-brand-700">${escapeHtml(unitMeta)}</span></p>
                </div>
                <div class="text-right shrink-0">
                    <div class="text-2xl font-extrabold font-mono tabular-nums ${theme.scoreText}">${item.finalScore}</div>
                    <div class="flex items-center justify-end gap-1.5 mt-0.5">
                        <span class="text-[11px] font-mono text-slate-500">${item.detailText}</span>
                        ${renderPassBadgeHtml(item.status)}
                    </div>
                </div>
            </div>`;
        }).join('');
    } else {
        podiumContainer.classList.add('hidden');
        podiumContainer.classList.remove('grid');
    }

    const tbody = document.getElementById('rankingTableBody');
    if (filteredRanked.length === 0) {
        if (paginationEl) paginationEl.classList.add('hidden');
        tbody.innerHTML = `<tr><td colspan="${colSpan}" class="py-10 text-center text-slate-500 text-xs sm:text-sm">No participants match this filter.</td></tr>`;
        return;
    }

    const totalPages = Math.max(1, Math.ceil(filteredRanked.length / RANKING_PER_PAGE));
    rankingCurrentPage = Math.min(Math.max(1, rankingCurrentPage), totalPages);
    const startIndex = (rankingCurrentPage - 1) * RANKING_PER_PAGE;
    const pageItems = filteredRanked.slice(startIndex, startIndex + RANKING_PER_PAGE);

    tbody.innerHTML = pageItems.map(item => {
        let rankBadge = `<span class="text-slate-400 font-mono font-semibold text-xs">—</span>`;
        if (item.rankNumber === 1) {
            rankBadge = `<span class="inline-flex items-center justify-center px-2.5 py-1 rounded-full bg-amber-100 text-amber-800 font-mono text-xs font-extrabold border border-amber-300">1</span>`;
        } else if (item.rankNumber === 2) {
            rankBadge = `<span class="inline-flex items-center justify-center px-2.5 py-1 rounded-full bg-slate-200 text-slate-800 font-mono text-xs font-extrabold border border-slate-300">2</span>`;
        } else if (item.rankNumber === 3) {
            rankBadge = `<span class="inline-flex items-center justify-center px-2.5 py-1 rounded-full bg-orange-100 text-orange-800 font-mono text-xs font-extrabold border border-orange-300">3</span>`;
        } else if (item.rankNumber !== null) {
            rankBadge = `<span class="inline-flex items-center justify-center px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 font-mono text-xs font-bold border border-slate-200">${item.rankNumber}</span>`;
        }

        return `<tr class="hover:bg-slate-50/90 transition ${!item.isGraded ? 'opacity-55' : ''}">
            <td class="py-3 px-4 text-center">${rankBadge}</td>
            <td class="py-3 px-4 font-mono tabular-nums text-xs font-medium text-slate-700 whitespace-nowrap">${escapeHtml(item.nrp || '-')}</td>
            <td class="py-3 px-4 text-xs whitespace-nowrap">
                ${item.rank ? `<span class="inline-flex items-center px-2 py-0.5 rounded-md bg-brand-50 text-brand-700 border border-brand-200/70 font-semibold">${escapeHtml(item.rank)}</span>` : '<span class="text-slate-400">-</span>'}
            </td>
            <td class="py-3 px-4 font-semibold text-slate-900 leading-snug">${escapeHtml(item.name)}</td>
            <td class="py-3 px-4 text-xs font-medium text-slate-600 whitespace-nowrap">
                ${(() => {
                const b = getParticipantBatch(item);
                return b ? `<span class="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200/70">${escapeHtml(b)}</span>` : '<span class="text-slate-400">-</span>';
            })()}
            </td>
            <td class="py-3 px-4 text-xs font-medium text-slate-600 whitespace-nowrap">
                ${item.unit ? `<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-200/80">${escapeHtml(item.unit)}</span>` : '<span class="text-slate-400">-</span>'}
            </td>
            ${isEnglish
                ? englishCategories.map(category => `<td class="py-3 px-4 text-center font-mono text-xs text-slate-600">${item.categoryCorrectCounts?.[category.id] ?? '&mdash;'}</td>`).join('')
                : (isDirectMode ? '' : `<td class="py-3 px-4 text-center font-mono text-xs font-medium text-slate-600">${item.detailText}</td>`)}
            <td class="py-3 px-4 text-right font-mono tabular-nums font-bold text-sm sm:text-base ${!item.isGraded ? (isEntryTestMode && item.hasAnyScore ? 'text-brand-600' : 'text-slate-400') : (item.isPassed === true ? 'text-emerald-700' : (item.isPassed === false ? 'text-rose-600' : 'text-brand-700'))}">
                ${item.isGraded || (isEntryTestMode && item.hasAnyScore) ? item.finalScore : '—'}
            </td>
            <td class="py-3 px-4 text-center">
                ${item.isGraded || (isEntryTestMode && item.hasAnyScore) ? renderPassBadgeHtml(item.status) : '<span class="text-xs font-mono text-slate-400">—</span>'}
                ${item.scoreNote ? `<div class="mt-1 text-[10px] text-slate-600">${escapeHtml(item.scoreNote)}</div>` : ''}
                ${isEntryTestMode && item.failedCategories?.length
                ? `<div class="mt-1 text-[10px] leading-tight text-rose-700 whitespace-normal">${item.failedCategories.map(category => `${escapeHtml(formatCategoryName(category.name))} (${category.correct}/${category.minCorrect})`).join(', ')}</div>`
                : ''}
            </td>
        </tr>`;
    }).join('');

    renderPaginationControls(
        paginationEl,
        document.getElementById('rankingPageInfo'),
        document.getElementById('rankingPageControls'),
        rankingCurrentPage,
        filteredRanked.length,
        RANKING_PER_PAGE,
        'setRankingPage'
    );

    lucide.createIcons();
}

// =========================================================================
// 7. VIEW 3: PARTICIPANT DATABASE (EXCEL-DRIVEN & RANK-SORTED)
// =========================================================================
const PARTICIPANTS_PER_PAGE = 10;
let participantsCurrentPage = 1;
let lastParticipantFilterKey = '';
const selectedParticipantIds = new Set();

function setParticipantsPage(page) {
    participantsCurrentPage = Math.max(1, page);
    renderParticipantsTable();
}

function getFilteredParticipantsForTable() {
    const query = (document.getElementById('participantSearchInput')?.value || '').toLowerCase().trim();
    const batchFilter = document.getElementById('participantBatchFilter')?.value || 'all';
    const unitFilter = document.getElementById('participantUnitFilter')?.value || 'all';
    const filtered = sortByRank(appState.participants).filter(p => {
        const pBatch = getParticipantBatch(p);
        const matchText =
            (p.name || '').toLowerCase().includes(query) ||
            (p.nrp || '').toLowerCase().includes(query) ||
            (p.rank || '').toLowerCase().includes(query) ||
            (p.position || '').toLowerCase().includes(query) ||
            pBatch.toLowerCase().includes(query) ||
            (p.unit || '').toLowerCase().includes(query);
        if (!matchText) return false;
        if (batchFilter === '__unassigned__') {
            if (pBatch) return false;
        } else if (batchFilter !== 'all' && pBatch.toLowerCase() !== batchFilter.toLowerCase()) {
            return false;
        }
        if (unitFilter !== 'all' && (p.unit || '').trim() !== unitFilter) return false;
        return true;
    });
    return { filtered, query, batchFilter, unitFilter };
}

function updateParticipantBulkBar(visibleItems = null) {
    const validIds = new Set(appState.participants.map(p => p.id));
    Array.from(selectedParticipantIds).forEach(id => {
        if (!validIds.has(id)) selectedParticipantIds.delete(id);
    });

    const bulkBar = document.getElementById('participantBulkBar');
    const countBadge = document.getElementById('participantSelectedCountBadge');
    const selectAllCb = document.getElementById('participantSelectAllCheckbox');

    if (countBadge) countBadge.textContent = selectedParticipantIds.size;
    if (bulkBar) {
        bulkBar.classList.toggle('hidden', selectedParticipantIds.size === 0);
    }
    if (selectAllCb) {
        const pageList = Array.isArray(visibleItems) ? visibleItems : [];
        const allChecked = pageList.length > 0 && pageList.every(p => selectedParticipantIds.has(p.id));
        const someChecked = pageList.some(p => selectedParticipantIds.has(p.id));
        selectAllCb.checked = allChecked;
        selectAllCb.indeterminate = !allChecked && someChecked;
    }
}

function toggleParticipantSelection(participantId, checked) {
    if (checked) selectedParticipantIds.add(participantId);
    else selectedParticipantIds.delete(participantId);
    updateParticipantBulkBar();
}

function toggleSelectAllVisibleParticipants(checked) {
    const { filtered } = getFilteredParticipantsForTable();
    const totalPages = Math.max(1, Math.ceil(filtered.length / PARTICIPANTS_PER_PAGE));
    const safePage = Math.min(Math.max(1, participantsCurrentPage), totalPages);
    const startIndex = (safePage - 1) * PARTICIPANTS_PER_PAGE;
    const pageItems = filtered.slice(startIndex, startIndex + PARTICIPANTS_PER_PAGE);

    pageItems.forEach(p => {
        if (checked) selectedParticipantIds.add(p.id);
        else selectedParticipantIds.delete(p.id);
    });
    renderParticipantsTable();
}

function clearParticipantSelection() {
    selectedParticipantIds.clear();
    renderParticipantsTable();
}

async function applyBulkEditParticipants() {
    const ids = Array.from(selectedParticipantIds);
    if (ids.length === 0) {
        showToast('Select at least one participant first.', 'warning');
        return;
    }

    const batchEl = document.getElementById('bulkEditBatchInput');
    const unitEl = document.getElementById('bulkEditUnitInput');
    const rankEl = document.getElementById('bulkEditRankInput');
    const batchVal = batchEl?.value.trim() || '';
    const unitVal = unitEl?.value.trim() || '';
    const rankVal = rankEl?.value.trim() || '';

    const updates = {};
    if (batchVal) updates.batch = batchVal;
    if (unitVal) updates.unit = unitVal;
    if (rankVal) updates.rank = rankVal;

    if (Object.keys(updates).length === 0) {
        showToast('Enter at least one field (Batch, Unit, or Rank) to apply.', 'warning');
        return;
    }

    const btn = document.getElementById('bulkApplyBtn');
    if (btn) btn.disabled = true;

    try {
        if (usesRealtimeSyncServer()) {
            setSyncUiStatus('saving', 'Updating...');
            markSyncActivity();
            const response = await authFetch('/api/participants', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'bulk_update', ids, updates })
            });
            const result = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(result.error || 'Failed to update selected participants.');
            applyServerParticipantsPayload(result, false);
            lastSuccessfulSyncAt = Date.now();
            setSyncUiStatus('synced');
            broadcastSyncHint({ type: 'participants-bulk-updated' });
        } else {
            const idSet = new Set(ids);
            appState.participants = sortByRank(appState.participants.map(p => {
                if (!idSet.has(p.id)) return p;
                return {
                    ...p,
                    ...(Object.prototype.hasOwnProperty.call(updates, 'batch') ? { batch: updates.batch } : {}),
                    ...(Object.prototype.hasOwnProperty.call(updates, 'unit') ? { unit: updates.unit } : {}),
                    ...(Object.prototype.hasOwnProperty.call(updates, 'rank') ? { rank: updates.rank } : {})
                };
            }));
            syncClientMasterBatchesFromParticipants();
            syncClientMasterBatchesFromParticipants();
            saveState();
            renderAll();
        }

        if (batchEl) batchEl.value = '';
        if (unitEl) unitEl.value = '';
        if (rankEl) rankEl.value = '';
        selectedParticipantIds.clear();
        renderParticipantsTable();
        showToast(`Updated ${ids.length} participant(s).`, 'success');
    } catch (error) {
        if (error.message !== 'Authentication required.') {
            setSyncUiStatus('error', error.message);
            showToast(error.message || 'Bulk update failed.', 'error');
        }
    } finally {
        if (btn) btn.disabled = false;
    }
}

function bulkDeleteParticipants() {
    const ids = Array.from(selectedParticipantIds);
    if (ids.length === 0) return;

    showConfirm(
        'Delete Selected Participants',
        `Delete ${ids.length} selected participant(s) and all their recorded exam scores? This cannot be undone.`,
        async () => {
            const btn = document.getElementById('bulkDeleteBtn');
            if (btn) btn.disabled = true;
            try {
                if (usesRealtimeSyncServer()) {
                    setSyncUiStatus('saving', 'Deleting...');
                    markSyncActivity();
                    const response = await authFetch('/api/participants', {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ action: 'bulk_delete', ids })
                    });
                    const result = await response.json().catch(() => ({}));
                    if (!response.ok) throw new Error(result.error || 'Failed to delete selected participants.');
                    ids.forEach(pid => dirtyGradeEntries.forEach(pMap => pMap.delete(pid)));
                    applyServerParticipantsPayload(result, false);
                    lastSuccessfulSyncAt = Date.now();
                    setSyncUiStatus('synced');
                    broadcastSyncHint({ type: 'participants-bulk-deleted' });
                } else {
                    const idSet = new Set(ids);
                    appState.participants = appState.participants.filter(p => !idSet.has(p.id));
                    Object.keys(appState.grades).forEach(examId => {
                        if (!appState.grades[examId]) return;
                        ids.forEach(pid => { delete appState.grades[examId][pid]; });
                    });
                    saveState();
                    renderAll();
                }
                selectedParticipantIds.clear();
                renderParticipantsTable();
                showToast(`Deleted ${ids.length} participant(s).`, 'success');
            } catch (error) {
                if (error.message !== 'Authentication required.') {
                    setSyncUiStatus('error', error.message);
                    showToast(error.message || 'Bulk delete failed.', 'error');
                }
            } finally {
                if (btn) btn.disabled = false;
            }
        }
    );
}

function getPaginationPages(currentPage, totalPages) {
    if (totalPages <= 7) {
        return Array.from({ length: totalPages }, (_, i) => i + 1);
    }
    const pages = [1];
    if (currentPage > 3) pages.push('...');
    const start = Math.max(2, currentPage - 1);
    const end = Math.min(totalPages - 1, currentPage + 1);
    for (let p = start; p <= end; p++) pages.push(p);
    if (currentPage < totalPages - 2) pages.push('...');
    pages.push(totalPages);
    return pages;
}

function renderParticipantsTable() {
    const tbody = document.getElementById('participantsTableBody');
    const countSpan = document.getElementById('participantListCount');
    if (!tbody || !countSpan) return;
    const paginationEl = document.getElementById('participantsPagination');
    const pageInfoEl = document.getElementById('participantsPageInfo');
    const pageControlsEl = document.getElementById('participantsPageControls');
    countSpan.textContent = appState.participants.length;

    const { filtered, query, batchFilter, unitFilter } = getFilteredParticipantsForTable();
    const filterKey = `${batchFilter}|${unitFilter}|${query}`;
    if (filterKey !== lastParticipantFilterKey) {
        participantsCurrentPage = 1;
        lastParticipantFilterKey = filterKey;
    }

    if (filtered.length === 0) {
        if (paginationEl) paginationEl.classList.add('hidden');
        updateParticipantBulkBar([]);
        const isWorkbookEmpty = appState.participants.length === 0 && !query && batchFilter === 'all' && unitFilter === 'all';
        tbody.innerHTML = isWorkbookEmpty
            ? `<tr><td colspan="8" class="py-10 px-4 text-center">
                <p class="text-sm font-semibold text-slate-700">No participants loaded</p>
                <p class="mt-1 text-xs text-slate-500">Select the participant workbook to display participants here.</p>
                <button onclick="connectParticipantWorkbook()" class="mt-3 px-4 py-2 rounded-lg bg-brand-600 text-white text-xs font-semibold hover:bg-brand-700 transition cursor-pointer">Select Participant Workbook</button>
            </td></tr>`
            : `<tr><td colspan="8" class="py-10 text-center text-slate-500 text-xs sm:text-sm">No participants match this search or filter.</td></tr>`;
        return;
    }

    const totalPages = Math.max(1, Math.ceil(filtered.length / PARTICIPANTS_PER_PAGE));
    participantsCurrentPage = Math.min(Math.max(1, participantsCurrentPage), totalPages);
    const startIndex = (participantsCurrentPage - 1) * PARTICIPANTS_PER_PAGE;
    const pageItems = filtered.slice(startIndex, startIndex + PARTICIPANTS_PER_PAGE);

    tbody.innerHTML = pageItems.map((p, idx) => {
        const isChecked = selectedParticipantIds.has(p.id);
        const resolvedBatch = getParticipantBatch(p);

        return `<tr data-participant-row="${escapeHtml(p.id)}" class="hover:bg-slate-50/90 transition ${isChecked ? 'bg-brand-50/30' : ''}">
            <td class="py-3 px-3 text-center">
                <input type="checkbox" ${isChecked ? 'checked' : ''} onchange="toggleParticipantSelection('${p.id}', this.checked)"
                    class="w-3.5 h-3.5 accent-brand-600 rounded cursor-pointer align-middle">
            </td>
            <td class="py-3 px-3 text-center text-xs font-mono font-medium text-slate-400">${startIndex + idx + 1}</td>
            <td class="py-3 px-3 font-mono tabular-nums text-xs font-medium text-slate-700 whitespace-nowrap">${escapeHtml(p.nrp || '-')}</td>
            <td class="py-3 px-3 text-xs whitespace-nowrap">
                ${p.rank ? `<span class="inline-flex items-center px-2 py-0.5 rounded-md bg-brand-50 text-brand-700 border border-brand-200/70 font-semibold">${escapeHtml(p.rank)}</span>` : '<span class="text-slate-400">-</span>'}
            </td>
            <td class="py-3 px-3 font-semibold text-slate-900 leading-snug">${escapeHtml(p.name)}</td>
            <td class="py-3 px-3 text-xs font-medium text-slate-600 whitespace-nowrap">
                ${resolvedBatch ? `<span class="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200/70">${escapeHtml(resolvedBatch)}</span>` : '<span class="text-slate-400">-</span>'}
            </td>
            <td class="py-3 px-3 text-xs font-medium text-slate-600 whitespace-nowrap">
                ${p.unit ? `<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-200/80">${escapeHtml(p.unit)}</span>` : '<span class="text-slate-400">-</span>'}
            </td>
            <td class="py-3 px-3 text-center">
                <div class="inline-flex items-center justify-center gap-1">
                    <button type="button" onclick="openEditParticipantModal('${p.id}')" title="Edit Participant" class="p-1.5 text-slate-400 hover:text-brand-600 hover:bg-brand-50 rounded-lg transition cursor-pointer">
                        <i data-lucide="pencil" class="w-4 h-4"></i>
                    </button>
                    <button type="button" onclick="deleteParticipant('${p.id}')" title="Delete Participant" class="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition cursor-pointer">
                        <i data-lucide="trash-2" class="w-4 h-4"></i>
                    </button>
                </div>
            </td>
        </tr>`;
    }).join('');

    updateParticipantBulkBar(pageItems);

    renderPaginationControls(
        paginationEl,
        pageInfoEl,
        pageControlsEl,
        participantsCurrentPage,
        filtered.length,
        PARTICIPANTS_PER_PAGE,
        'setParticipantsPage'
    );

    lucide.createIcons();
}

function exportParticipantRowsToWorkbook(rows, filename) {
    const ws = XLSX.utils.json_to_sheet(rows);
    const headers = Object.keys(rows[0] || {});
    const nrpColIdx = headers.findIndex(h => {
        const lower = h.toLowerCase();
        return lower === 'personnel id' || lower === 'nrp';
    });
    if (nrpColIdx !== -1) {
        for (let r = 1; r <= rows.length; r++) {
            const cellAddr = XLSX.utils.encode_cell({ r, c: nrpColIdx });
            if (ws[cellAddr]) {
                ws[cellAddr].t = 's';
                ws[cellAddr].z = '@';
                ws[cellAddr].v = String(ws[cellAddr].v ?? '');
            }
        }
    }
    const widthByHeader = {
        'no': 6,
        'nrp': 26,
        'name': 32,
        'pangkat': 20,
        'full name': 32,
        'military rank': 20,
        'personnel id': 26,
        'position': 24,
        'batch': 16,
        'unit': 24
    };
    ws['!cols'] = headers.map(h => ({ wch: widthByHeader[h.toLowerCase()] || 20 }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Participants');
    XLSX.writeFile(wb, filename);
}

function downloadParticipantTemplate() {
    const sorted = sortByRank(appState.participants || []);
    const templateData = sorted.length > 0
        ? sorted.map((p, index) => ({
            'No': index + 1,
            'Personnel ID': String(p.nrp || ''),
            'Full Name': p.name || '',
            'Military Rank': p.rank || '',
            'Position': p.position || '',
            'Batch': getParticipantBatch(p) || '',
            'Unit': p.unit || ''
        }))
        : [
            {
                'No': 1,
                'Personnel ID': '531850',
                'Full Name': 'John Anderson',
                'Military Rank': 'Lt. Col.',
                'Position': 'Squadron Commander',
                'Batch': '1',
                'Unit': 'Tegal'
            },
            {
                'No': 2,
                'Personnel ID': '',
                'Full Name': 'David Miller',
                'Military Rank': 'Pratu',
                'Position': 'Operator',
                'Batch': '1',
                'Unit': 'Ranai'
            }
        ];
    exportParticipantRowsToWorkbook(templateData, 'Participant_Import_Template.xlsx');
    showToast(
        sorted.length > 0
            ? `Downloaded participant template with ${sorted.length} registered participants.`
            : 'Sample Excel template downloaded.',
        'success'
    );
}

function exportParticipantsToExcel() {
    const sorted = sortByRank(appState.participants);
    if (sorted.length === 0) {
        showToast('No participants available to export.', 'warning');
        return;
    }
    const rows = sorted.map((p, index) => ({
        'No': index + 1,
        'Full Name': p.name || '',
        'Military Rank': p.rank || '',
        'Personnel ID': String(p.nrp || ''),
        'Batch': getParticipantBatch(p) || '',
        'Unit': p.unit || ''
    }));
    exportParticipantRowsToWorkbook(rows, 'participants_export.xlsx');
    showToast(`Exported ${rows.length} participants to participants_export.xlsx.`, 'success');
}

let selectedImportFile = null;

function openImportParticipantsModal() {
    if (!requireParticipantWorkbook()) return;
    selectedImportFile = null;
    const input = document.getElementById('excelFileInput');
    if (input) input.value = '';
    const label = document.getElementById('importSelectedFileName');
    if (label) label.textContent = 'Select or drop file (.xlsx, .xls, .csv)';
    const defaultMode = document.querySelector('input[name="importMode"][value="replace"]');
    if (defaultMode) defaultMode.checked = true;

    const modal = document.getElementById('importParticipantsModal');
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    lucide.createIcons({ root: modal });
}

function closeImportParticipantsModal() {
    const modal = document.getElementById('importParticipantsModal');
    modal.classList.add('hidden');
    modal.classList.remove('flex');
    selectedImportFile = null;
}

function setSelectedImportFile(file) {
    selectedImportFile = file || null;
    const label = document.getElementById('importSelectedFileName');
    if (label) {
        label.textContent = file ? `Selected file: ${file.name}` : 'Select or drop file (.xlsx, .xls, .csv)';
    }
}

function handleExcelUpload(event) {
    const file = event.target.files[0];
    if (file) setSelectedImportFile(file);
}

function submitImportParticipants(event) {
    event.preventDefault();
    if (!selectedImportFile) {
        showToast('Please select an Excel file first.', 'warning');
        return;
    }
    const file = selectedImportFile;
    const selectedMode = document.querySelector('input[name="importMode"]:checked')?.value || 'replace';
    closeImportParticipantsModal();
    processExcelFile(file, selectedMode);
}

async function downloadLiveParticipantWorkbook() {
    if (!usesSharedServer()) return;
    try {
        const res = await authFetch(`/api/protected?resource=data_peserta.xlsx&v=${Date.now()}`, { cache: 'no-store' });
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.error || 'Failed to download workbook.');
        }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'participants.xlsx';
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showToast('Downloaded the current participant workbook.', 'success');
    } catch (error) {
        if (error.message !== 'Authentication required.') {
            showToast(`Failed to download the participant workbook: ${error.message}`, 'error');
        }
    }
}

function bindFileDropzone(dropzoneId, onDropFile) {
    const dropzone = document.getElementById(dropzoneId);
    if (!dropzone || dropzone.dataset.bound === '1') return;
    dropzone.dataset.bound = '1';

    ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(evtName => {
        dropzone.addEventListener(evtName, e => {
            e.preventDefault();
            e.stopPropagation();
        });
    });

    dropzone.addEventListener('dragover', () => dropzone.classList.add('border-brand-500', 'bg-brand-50/40'));
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('border-brand-500', 'bg-brand-50/40'));
    dropzone.addEventListener('drop', e => {
        dropzone.classList.remove('border-brand-500', 'bg-brand-50/40');
        const file = e.dataTransfer.files[0];
        if (file) onDropFile(file);
    });
}

function setupDragAndDrop() {
    bindFileDropzone('excelDropzone', setSelectedImportFile);
    bindFileDropzone('scoreDropzone', setSelectedScoreImportFile);
}

function extractExactNrpString(cellObj, fallbackRawVal) {
    if (cellObj) {
        if (cellObj.t === 's' && cellObj.v !== undefined) {
            return String(cellObj.v).trim();
        }
        if (cellObj.t === 'n' && typeof cellObj.v === 'number') {
            if (cellObj.w && !/e\+/i.test(cellObj.w)) {
                return String(cellObj.w).trim();
            }
            return cellObj.v.toLocaleString('fullwide', { useGrouping: false }).trim();
        }
        if (cellObj.w) {
            return String(cellObj.w).trim();
        }
    }
    if (fallbackRawVal === null || fallbackRawVal === undefined) return '';
    if (typeof fallbackRawVal === 'number') {
        return fallbackRawVal.toLocaleString('fullwide', { useGrouping: false }).trim();
    }
    return String(fallbackRawVal).trim();
}

function processExcelFile(file, importModeOverride) {
    if (!requireParticipantWorkbook()) return;
    const mode = importModeOverride || document.querySelector('input[name="importMode"]:checked')?.value || 'replace';
    const reader = new FileReader();
    reader.onload = async function (e) {
        try {
            const data = new Uint8Array(e.target.result);
            const workbook = XLSX.read(data, { type: 'array', raw: false });
            const firstSheetName = workbook.SheetNames[0];
            const worksheet = workbook.Sheets[firstSheetName];

            const aoa = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: '', raw: true });
            if (!aoa || aoa.length === 0) {
                showToast('The uploaded spreadsheet is empty.', 'error');
                return;
            }

            // Locate header row (supports raw Satrad files, templates, and exported reports)
            let headerRowIdx = 0;
            for (let r = 0; r < Math.min(15, aoa.length); r++) {
                const rowStrings = aoa[r].map(cell => String(cell || '').trim().toLowerCase());
                const hasNameHeader = rowStrings.some(h =>
                    h === 'nama lengkap' || h === 'full name' || h === 'participant name' || h === 'nama' || h === 'name' || h === 'nama peserta'
                );
                const hasNrpOrUnit = rowStrings.some(h =>
                    h.includes('nrp') || h.includes('nip') || h.includes('personnel id') || h.includes('satuan kerja') || h.includes('satrad') || h.includes('unit') || h.includes('pangkat') || h.includes('rank') || h.includes('batch')
                );
                if (hasNameHeader && (hasNrpOrUnit || rowStrings.length >= 2)) {
                    headerRowIdx = r;
                    break;
                }
            }

            const headers = aoa[headerRowIdx].map(h => String(h || '').trim());
            const headersLower = headers.map(h => h.toLowerCase());

            let nameColIdx = headersLower.findIndex(h => h === 'nama lengkap' || h === 'full name' || h === 'participant name');
            if (nameColIdx === -1) nameColIdx = headersLower.findIndex(h => h === 'nama' || h === 'name' || h === 'nama peserta' || h.includes('nama lengkap') || h.includes('full name'));
            if (nameColIdx === -1) nameColIdx = headersLower.findIndex(h => h.includes('nama') || h.includes('name'));

            let rankColIdx = headersLower.findIndex(h => h === 'pangkat / golongan' || h === 'pangkat' || h === 'military rank' || h === 'rank');
            if (rankColIdx === -1) rankColIdx = headersLower.findIndex(h => h.includes('pangkat') || h.includes('golongan') || h.includes('military rank'));

            let posColIdx = headersLower.findIndex(h => h === 'jabatan' || h === 'position' || h === 'role');
            if (posColIdx === -1) posColIdx = headersLower.findIndex(h => h.includes('jabatan') || h.includes('position'));

            let nrpColIdx = headersLower.findIndex(h => h === 'nip / nrp / nomor induk pegawai' || h === 'nrp' || h === 'nip' || h === 'personnel id' || h === 'service id' || h === 'employee id');
            if (nrpColIdx === -1) nrpColIdx = headersLower.findIndex(h => h.includes('nrp') || h.includes('nip') || h.includes('nomor induk pegawai') || h.includes('personnel id') || h.includes('service id') || h === 'id');

            let batchColIdx = headersLower.findIndex(h => h === 'batch' || h === 'gelombang' || h === 'angkatan' || h === 'kloter');
            if (batchColIdx === -1) batchColIdx = headersLower.findIndex(h => h.includes('batch') || h.includes('gelombang') || h.includes('angkatan') || h.includes('kloter'));

            let unitColIdx = headersLower.findIndex(h => h === 'satuan kerja / unit' || h === 'satrad / unit' || h === 'satrad' || h === 'unit' || h === 'satuan');
            if (unitColIdx === -1) unitColIdx = headersLower.findIndex(h => h.includes('satuan kerja') || h.includes('satrad') || h.includes('unit') || h === 'instansi');

            const correctColIdx = headersLower.findIndex(h => h.startsWith('correct answers') || h.startsWith('jumlah benar') || h === 'benar');
            const wrongColIdx = headersLower.findIndex(h => h.startsWith('wrong answers') || h.startsWith('jumlah salah') || h === 'salah');
            const scoreColIdx = headersLower.findIndex(h => h.startsWith('final score') || h.startsWith('nilai akhir') || h === 'nilai' || h === 'score');

            if (nameColIdx === -1) {
                showToast('Could not detect a "Full Name" column in the spreadsheet.', 'error');
                return;
            }

            const imported = [];
            const importedGradesMap = {};
            const usedIds = new Set();

            for (let r = headerRowIdx + 1; r < aoa.length; r++) {
                const row = aoa[r];
                if (!row || row.length === 0) continue;

                const nameVal = String(row[nameColIdx] || '').trim();
                if (!nameVal || ['nama lengkap', 'full name', 'participant name'].includes(nameVal.toLowerCase())) continue;

                const rankVal = rankColIdx !== -1 ? String(row[rankColIdx] || '').trim() : '';
                const posVal = posColIdx !== -1 ? String(row[posColIdx] || '').trim() : '';

                let nrpVal = '';
                if (nrpColIdx !== -1) {
                    const cellAddr = XLSX.utils.encode_cell({ r, c: nrpColIdx });
                    const cellObj = worksheet[cellAddr];
                    nrpVal = extractExactNrpString(cellObj, row[nrpColIdx]);
                }

                const batchVal = batchColIdx !== -1 ? String(row[batchColIdx] || '').trim() : '';
                const unitVal = unitColIdx !== -1 ? String(row[unitColIdx] || '').trim() : '';

                let id = createParticipantId(nrpVal, r);
                if (usedIds.has(id)) id = `${id}_${r}`;
                usedIds.add(id);
                const existingParticipant = nrpVal
                    ? appState.participants.find(participant => String(participant.nrp || '').trim() === nrpVal)
                    : null;
                if (existingParticipant) migrateParticipantGrades(existingParticipant.id, id);
                imported.push({
                    id,
                    nrp: nrpVal,
                    rank: rankVal,
                    name: nameVal,
                    position: posVal,
                    batch: batchVal,
                    unit: unitVal,
                    originalOrder: r
                });

                const gradeImport = {};
                if (correctColIdx !== -1 && row[correctColIdx] !== '' && row[correctColIdx] !== null && row[correctColIdx] !== undefined) {
                    const parsedCorrect = parseFloat(row[correctColIdx]);
                    if (!isNaN(parsedCorrect) && parsedCorrect >= 0) {
                        gradeImport.correctCount = parsedCorrect;
                    }
                } else if (wrongColIdx !== -1 && row[wrongColIdx] !== '' && row[wrongColIdx] !== null && row[wrongColIdx] !== undefined) {
                    const parsedWrong = parseFloat(row[wrongColIdx]);
                    if (!isNaN(parsedWrong) && parsedWrong >= 0) {
                        gradeImport.wrongCount = parsedWrong;
                    }
                }
                if (scoreColIdx !== -1 && row[scoreColIdx] !== '' && row[scoreColIdx] !== null && row[scoreColIdx] !== undefined) {
                    const parsedScore = parseFloat(row[scoreColIdx]);
                    if (!isNaN(parsedScore) && parsedScore >= 0) {
                        gradeImport.directScore = parsedScore;
                    }
                }
                if (Object.keys(gradeImport).length > 0) {
                    importedGradesMap[id] = gradeImport;
                }
            }

            if (imported.length === 0) {
                showToast('No valid participant rows were found in the file.', 'error');
                return;
            }

            const exam = getActiveExam();
            let preparedExamGrades = null;
            let clampedImportCount = 0;

            if (Object.keys(importedGradesMap).length > 0 && exam) {
                preparedExamGrades = {};
                const examMode = getExamScoringMode(exam);
                const maxQ = Math.max(1, parseInt(exam.questionCount, 10) || 1);
                const importedIds = new Set(imported.map(p => p.id));

                Object.keys(importedGradesMap).forEach(id => {
                    if (!importedIds.has(id)) return;
                    const importedRec = importedGradesMap[id];
                    if (examMode === 'direct') {
                        if (importedRec.directScore !== undefined) {
                            let scoreVal = importedRec.directScore;
                            if (scoreVal > 100) {
                                scoreVal = 100;
                                clampedImportCount++;
                            }
                            preparedExamGrades[id] = {
                                directScore: Math.max(0, formatCleanNumber(scoreVal))
                            };
                        }
                    } else {
                        let val = importedRec.correctCount;
                        if (val === undefined && importedRec.wrongCount !== undefined) {
                            val = Math.max(0, maxQ - importedRec.wrongCount);
                        }
                        if (val !== undefined) {
                            if (val > maxQ) {
                                val = maxQ;
                                clampedImportCount++;
                            }
                            preparedExamGrades[id] = {
                                correctCount: Math.max(0, val)
                            };
                        }
                    }
                });
            }

            if (usesRealtimeSyncServer()) {
                setSyncUiStatus('saving', 'Importing...');
                markSyncActivity();
                try {
                    let response;
                    if (mode === 'replace') {
                        response = await authFetch('/api/participants', {
                            method: 'PUT',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                participants: imported,
                                examId: exam?.id || null,
                                examGrades: preparedExamGrades
                            })
                        });
                    } else {
                        response = await authFetch('/api/participants', {
                            method: 'PATCH',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                action: 'merge',
                                participants: imported,
                                examId: exam?.id || null,
                                examGrades: preparedExamGrades
                            })
                        });
                    }
                    const result = await response.json().catch(() => ({}));
                    if (!response.ok) throw new Error(result.error || 'Failed to sync imported participants.');
                    applyServerParticipantsPayload(result, false);
                    lastSuccessfulSyncAt = Date.now();
                    setSyncUiStatus('synced');
                    broadcastSyncHint({ type: 'participants-imported' });

                    if (clampedImportCount > 0 && exam) {
                        const examMode = getExamScoringMode(exam);
                        const maxQ = Math.max(1, parseInt(exam.questionCount, 10) || 1);
                        showToast(examMode === 'direct'
                            ? `${clampedImportCount} imported scores were capped at 100.`
                            : `${clampedImportCount} imported scores were capped at ${maxQ} total questions.`, 'warning');
                    }
                    if (mode === 'append' && result.skippedDuplicates > 0) {
                        showToast(`Merged ${result.addedCount} new participants (${result.skippedDuplicates} duplicate IDs skipped).`, 'success');
                    } else {
                        const countLabel = mode === 'append' ? (result.addedCount ?? imported.length) : imported.length;
                        showToast(`Imported ${countLabel} participants to shared Excel workbook.`, 'success');
                    }
                } catch (syncErr) {
                    if (syncErr.message !== 'Authentication required.') {
                        setSyncUiStatus('error', syncErr.message);
                        showToast(`Failed to import participants: ${syncErr.message}`, 'error');
                    }
                }
                return;
            }

            let addedCount = 0;
            let skippedDuplicates = 0;

            if (mode === 'replace') {
                appState.participants = sortByRank(imported);
                syncClientMasterBatchesFromParticipants();
                addedCount = imported.length;
            } else {
                const existingNrps = new Set(
                    appState.participants
                        .map(p => String(p.nrp || '').trim())
                        .filter(Boolean)
                );
                const baseOrder = appState.participants.length;
                const uniqueNew = [];

                imported.forEach((item, idx) => {
                    const cleanNrp = String(item.nrp || '').trim();
                    if (cleanNrp && existingNrps.has(cleanNrp)) {
                        skippedDuplicates++;
                    } else {
                        if (cleanNrp) existingNrps.add(cleanNrp);
                        uniqueNew.push({ ...item, originalOrder: baseOrder + idx });
                    }
                });

                appState.participants = sortByRank([...appState.participants, ...uniqueNew]);
                addedCount = uniqueNew.length;
            }

            if (preparedExamGrades && Object.keys(preparedExamGrades).length > 0 && exam) {
                if (!appState.grades[exam.id]) appState.grades[exam.id] = {};
                const activeIds = new Set(appState.participants.map(p => p.id));
                Object.keys(preparedExamGrades).forEach(id => {
                    if (!activeIds.has(id)) return;
                    appState.grades[exam.id][id] = {
                        ...(appState.grades[exam.id][id] || {}),
                        ...preparedExamGrades[id]
                    };
                });
                if (clampedImportCount > 0) {
                    const examMode = getExamScoringMode(exam);
                    const maxQ = Math.max(1, parseInt(exam.questionCount, 10) || 1);
                    showToast(examMode === 'direct'
                        ? `${clampedImportCount} imported scores were capped at 100.`
                        : `${clampedImportCount} imported scores were capped at ${maxQ} total questions.`, 'warning');
                }
                queueExamGradesSave(exam);
            }

            syncClientMasterBatchesFromParticipants();
            saveState();
            renderAll();

            if (mode === 'append' && skippedDuplicates > 0) {
                showToast(`Merged ${addedCount} new participants (${skippedDuplicates} duplicate IDs skipped).`, 'success');
            } else {
                showToast(`Imported ${addedCount} participants sorted by military rank.`, 'success');
            }
        } catch (err) {
            console.error(err);
            showToast('Failed to parse spreadsheet. Ensure it is a valid .xlsx, .xls, or .csv file.', 'error');
        }
    };
    reader.readAsArrayBuffer(file);
}

let selectedScoreImportFile = null;

function normalizeScoreHeaderKey(raw) {
    return String(raw ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
}

function parseStrictScoreNumber(rawVal) {
    if (rawVal === null || rawVal === undefined) return { isEmpty: true, value: null };
    if (typeof rawVal === 'number') {
        return Number.isFinite(rawVal)
            ? { isEmpty: false, value: rawVal }
            : { isEmpty: false, invalid: true };
    }
    const text = String(rawVal).trim();
    if (text === '' || text === '-') {
        return { isEmpty: true, value: null };
    }
    const normalized = /^-?\d+,\d+$/.test(text) ? text.replace(',', '.') : text;
    if (!/^-?\d+(?:\.\d+)?$/.test(normalized)) {
        return { isEmpty: false, invalid: true };
    }
    const num = Number(normalized);
    return Number.isFinite(num)
        ? { isEmpty: false, value: num }
        : { isEmpty: false, invalid: true };
}

function getEntryTestImportCategories(headers) {
    const categories = [];
    headers.forEach((header, columnIndex) => {
        const key = normalizeScoreHeaderKey(header);
        const qMatch = key.match(/^entry_category_(\d+)_total_(\d+)_min_(\d+)_name_(.+)$/);
        if (qMatch) {
            const order = Number(qMatch[1]);
            const totalQuestions = Number(qMatch[2]);
            const minCorrect = Number(qMatch[3]);
            const name = qMatch[4].split('_').filter(Boolean).map(part => part[0].toUpperCase() + part.slice(1)).join(' ');
            if (!Number.isInteger(order) || !Number.isInteger(totalQuestions) || totalQuestions < 1 ||
                !Number.isInteger(minCorrect) || minCorrect < 0 || minCorrect > totalQuestions || !name) {
                throw new Error(`Invalid Multi-Category question column: "${header}".`);
            }
            categories.push({
                inputMode: 'questions',
                order,
                columnIndex,
                id: `entry_category_${order}`,
                name,
                totalQuestions,
                minCorrect
            });
            return;
        }
        const dMatch = key.match(/^direct_category_(\d+)_passing_(none|\d+(?:_\d+)?)_name_(.+)$/);
        if (dMatch) {
            const order = Number(dMatch[1]);
            const passingScore = dMatch[2] === 'none' ? null : Number(dMatch[2].replace('_', '.'));
            const name = dMatch[3].split('_').filter(Boolean).map(part => part[0].toUpperCase() + part.slice(1)).join(' ');
            if (!Number.isInteger(order) || (passingScore !== null && (!Number.isFinite(passingScore) || passingScore < 0 || passingScore > 100)) || !name) {
                throw new Error(`Invalid Multi-Category direct score column: "${header}".`);
            }
            categories.push({
                inputMode: 'direct',
                order,
                columnIndex,
                id: `entry_category_${order}`,
                name,
                passingScore: passingScore === null ? null : formatCleanNumber(passingScore)
            });
        }
    });
    return categories.sort((a, b) => a.order - b.order);
}

const SCORE_NAME_HEADER_ALIASES = ['full_name', 'name', 'nama_lengkap', 'nama', 'participant_name', 'nama_peserta'];

function normalizeExactParticipantName(raw) {
    return String(raw ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function buildParticipantScoreLookup(participants) {
    const byNrp = new Map();
    const byName = new Map();
    (participants || []).forEach(participant => {
        const nrpKey = String(participant.nrp || '').trim();
        if (nrpKey) byNrp.set(nrpKey, participant);
        const nameKey = normalizeExactParticipantName(participant.name);
        if (nameKey) {
            if (!byName.has(nameKey)) byName.set(nameKey, []);
            byName.get(nameKey).push(participant);
        }
    });
    return { byNrp, byName };
}

function resolveParticipantForScoreRow(lookup, nrpVal, nameVal, rowNum) {
    const cleanNrp = String(nrpVal || '').trim();
    const cleanNameKey = normalizeExactParticipantName(nameVal);
    if (!cleanNrp && !cleanNameKey) {
        throw new Error(`Row ${rowNum}: Personnel ID and Full Name cannot both be empty. Provide at least one.`);
    }
    if (cleanNrp) {
        const participant = lookup.byNrp.get(cleanNrp) || null;
        if (!participant) return { participant: null, reason: `Personnel ID "${cleanNrp}" not found` };
        if (cleanNameKey && normalizeExactParticipantName(participant.name) !== cleanNameKey) {
            return { participant: null, reason: `Name "${nameVal}" does not match "${participant.name}"` };
        }
        return { participant, reason: '' };
    }
    const matches = lookup.byName.get(cleanNameKey) || [];
    if (matches.length === 1) return { participant: matches[0], reason: '' };
    if (matches.length > 1) {
        throw new Error(`Multiple participants share the name "${nameVal}" at row ${rowNum}. Provide a Personnel ID to disambiguate.`);
    }
    return { participant: null, reason: `Full Name "${nameVal}" not found` };
}

function getActiveExamImportCategories(headers, exam) {
    if (!exam || !isCategoryScoringMode(getExamScoringMode(exam))) return [];

    const aliases = {
        elektronika_rf: 'electronics_rf',
        linux_diagnostik: 'linux_diagnostics'
    };
    const categoryKey = name => {
        const key = normalizeScoreHeaderKey(name);
        return Object.hasOwn(aliases, key) ? aliases[key] : key;
    };
    const keys = headers.map(categoryKey);
    const inputMode = getCategoryInputMode(exam);
    const categories = (exam.categories || []).map((category, index) => {
        const key = categoryKey(formatCategoryName(category.name));
        const columnIndex = key ? keys.indexOf(key) : -1;
        const uniqueColumn = columnIndex !== -1 && keys.lastIndexOf(key) === columnIndex;
        return { ...category, inputMode, order: index + 1, columnIndex: uniqueColumn ? columnIndex : -1 };
    });
    const columns = new Set(categories.map(category => category.columnIndex));
    return !columns.has(-1) && columns.size === categories.length ? categories : [];
}

function parseEntryTestScoreImport(aoa, worksheet, participants, activeExam = null, options = {}) {
    let headerRowIdx = -1;
    let nrpIdx = -1;
    let nameIdx = -1;
    let categories = [];
    const nrpAliases = ['nrp', 'personnel_id', 'nip', 'service_id', 'employee_id', 'id'];
    for (let rowIndex = 0; rowIndex < Math.min(30, aoa.length); rowIndex++) {
        const row = aoa[rowIndex] || [];
        const keys = row.map(normalizeScoreHeaderKey);
        const candidateNrpIdx = nrpAliases.map(alias => keys.indexOf(alias)).find(index => index !== -1);
        const candidateNameIdx = SCORE_NAME_HEADER_ALIASES.map(alias => keys.indexOf(alias)).find(index => index !== -1);
        if (candidateNrpIdx === undefined && candidateNameIdx === undefined) continue;
        const templateCategories = getEntryTestImportCategories(row);
        const candidateCategories = templateCategories.length
            ? templateCategories
            : getActiveExamImportCategories(row, activeExam);
        if (candidateCategories.length) {
            headerRowIdx = rowIndex;
            nrpIdx = candidateNrpIdx === undefined ? -1 : candidateNrpIdx;
            nameIdx = candidateNameIdx === undefined ? -1 : candidateNameIdx;
            categories = candidateCategories;
            break;
        }
    }
    if (headerRowIdx === -1) {
        throw new Error('Multi-Category import requires a Personnel ID or Full Name column and all category columns on the first sheet. Use the downloaded template, or select the active exam as the import target to use its category names as headers.');
    }
    if (categories.length === 0 || categories.length > 500) {
        throw new Error('Multi-Category import must contain between 1 and 500 category columns.');
    }
    if (categories.some((category, index) => category.order !== index + 1)) {
        throw new Error('Multi-Category columns must be numbered consecutively starting at 1.');
    }
    const detectedInputMode = categories[0].inputMode === 'direct' ? 'direct' : 'questions';
    const scoringMode = activeExam && isCategoryScoringMode(getExamScoringMode(activeExam))
        ? getExamScoringMode(activeExam)
        : options.scoringMode;
    if (scoringMode === 'englishTest' && (detectedInputMode !== 'direct' || categories.length !== 2 ||
        !['Listening', 'Reading'].every(name => categories.some(category => category.name === name)))) {
        throw new Error('English import requires the Listening and Reading columns from the English template.');
    }
    if (categories.some(c => c.inputMode !== detectedInputMode)) {
        throw new Error('Cannot mix Question-Based and Direct Score category columns in one sheet.');
    }

    if (activeExam && isCategoryScoringMode(getExamScoringMode(activeExam))) {
        const activeCatMode = getCategoryInputMode(activeExam);
        const configured = activeExam.categories || [];
        const matches = activeCatMode === detectedInputMode &&
            configured.length === categories.length &&
            configured.every((category, index) => {
                if (normalizeScoreHeaderKey(formatCategoryName(category.name)) !== normalizeScoreHeaderKey(formatCategoryName(categories[index].name))) return false;
                if (detectedInputMode === 'direct') {
                    const p1 = category.passingScore ?? null;
                    return p1 === categories[index].passingScore;
                }
                return category.totalQuestions === categories[index].totalQuestions &&
                    category.minCorrect === categories[index].minCorrect;
            });
        if (!matches) {
            throw new Error('The imported category definitions do not match the active Multi-Category exam. Download its template and try again.');
        }
        categories = categories.map((category, index) => ({ ...category, id: configured[index].id, name: configured[index].name }));
    }

    const lookup = buildParticipantScoreLookup(participants);
    const importedGrades = {};
    const matchedParticipants = [];
    const unmatchedNrps = [];
    let matchedRowCount = 0;
    let clampedCount = 0;
    let hasNumericScore = false;
    for (let rowIndex = headerRowIdx + 1; rowIndex < aoa.length; rowIndex++) {
        const row = aoa[rowIndex];
        if (!row || row.every(cell => String(cell ?? '').trim() === '')) continue;
        const nrp = nrpIdx !== -1
            ? extractExactNrpString(worksheet[XLSX.utils.encode_cell({ r: rowIndex, c: nrpIdx })], row[nrpIdx])
            : '';
        const rowName = nameIdx !== -1 ? String(row[nameIdx] ?? '').trim() : '';
        if (['nrp', 'personnel id', 'personnel_id'].includes(nrp.toLowerCase()) ||
            ['full name', 'full_name', 'name'].includes(rowName.toLowerCase())) {
            continue;
        }
        const resolved = resolveParticipantForScoreRow(lookup, nrp, rowName, rowIndex + 1);
        if (!resolved.participant) {
            unmatchedNrps.push(resolved.reason || nrp || rowName);
            continue;
        }
        const participant = resolved.participant;
        matchedParticipants.push(participant);
        matchedRowCount++;
        const categoryCorrectCounts = {};
        categories.forEach(category => {
            const parsed = parseStrictScoreNumber(row[category.columnIndex]);
            if (parsed.invalid) throw new Error(`Invalid ${formatCategoryName(category.name)} score at row ${rowIndex + 1}.`);
            if (parsed.isEmpty) {
                categoryCorrectCounts[category.id] = null;
                return;
            }
            if (detectedInputMode === 'direct') {
                if (parsed.value < 0) {
                    throw new Error(`${formatCategoryName(category.name)} score at row ${rowIndex + 1} cannot be negative.`);
                }
                categoryCorrectCounts[category.id] = formatCleanNumber(parsed.value);
            } else {
                if (!Number.isInteger(parsed.value) || parsed.value < 0) {
                    throw new Error(`${formatCategoryName(category.name)} score at row ${rowIndex + 1} must be a non-negative whole number.`);
                }
                if (parsed.value > category.totalQuestions) clampedCount++;
                categoryCorrectCounts[category.id] = Math.min(category.totalQuestions, parsed.value);
            }
            hasNumericScore = true;
        });
        importedGrades[participant.id] = { categoryCorrectCounts };
    }
    if (matchedRowCount === 0) {
        throw new Error('No rows matched any registered participant (by Personnel ID or Full Name) in Participant Database.');
    }
    if (!hasNumericScore) {
        throw new Error('No numeric category scores found for matched participants.');
    }

    const strictRule = activeExam && isCategoryScoringMode(getExamScoringMode(activeExam))
        ? isStrictCategoryPass(activeExam)
        : scoringMode === 'entryTest';
    const matchedBatch1Only = matchedParticipants.length > 0 && matchedParticipants.every(p => isBatch1Label(getParticipantBatch(p)));

    if (detectedInputMode === 'direct') {
        const cleanCategories = categories.map(({ id, name, passingScore }) => ({ id, name, passingScore }));
        const avgPassing = getAverageCategoryPassingScore(cleanCategories);
        const hasExplicitImportPass = options.overallPassingScore !== null && options.overallPassingScore !== undefined && !isNaN(parseFloat(options.overallPassingScore));
        const explicitPass = !strictRule && hasExplicitImportPass
            ? Math.min(100, Math.max(0, formatCleanNumber(parseFloat(options.overallPassingScore))))
            : (options.overallPassingScore === null ? null : avgPassing);
        return {
            scoringMode,
            categoryInputMode: 'direct',
            requireAllCategoriesPass: strictRule,
            categories: cleanCategories,
            questionCount: null,
            overallPassingCorrect: undefined,
            passingScore: scoringMode === 'englishTest' ? null : (strictRule ? avgPassing : explicitPass),
            inferredBatch1Only: matchedBatch1Only,
            importedGrades,
            importedCount: Object.keys(importedGrades).length,
            unmatchedNrps,
            clampedCount
        };
    }

    const questionCount = categories.reduce((sum, category) => sum + category.totalQuestions, 0);
    const overallPassingCorrect = categories.reduce((sum, category) => sum + category.minCorrect, 0);
    const computedPass = questionCount > 0 ? formatCleanNumber((overallPassingCorrect / questionCount) * 100) : 0;
    const hasExplicitImportPass = options.overallPassingScore !== null && options.overallPassingScore !== undefined && !isNaN(parseFloat(options.overallPassingScore));
    const explicitPass = !strictRule && hasExplicitImportPass
        ? Math.min(100, Math.max(0, formatCleanNumber(parseFloat(options.overallPassingScore))))
        : (options.overallPassingScore === null ? null : computedPass);
    return {
        scoringMode,
        categoryInputMode: 'questions',
        requireAllCategoriesPass: strictRule,
        categories: categories.map(({ id, name, totalQuestions, minCorrect }) => ({ id, name, totalQuestions, minCorrect })),
        questionCount,
        overallPassingCorrect: strictRule ? overallPassingCorrect : (explicitPass !== null ? Math.round((explicitPass / 100) * questionCount) : undefined),
        passingScore: strictRule ? (overallPassingCorrect > 0 ? computedPass : null) : explicitPass,
        inferredBatch1Only: matchedBatch1Only,
        importedGrades,
        importedCount: Object.keys(importedGrades).length,
        unmatchedNrps,
        clampedCount
    };
}

function findScoreHeaderIndices(aoa, scoringMode) {
    const nrpAliases = ['nrp', 'personnel_id', 'nip', 'service_id', 'employee_id', 'nip_nrp_nomor_induk_pegawai', 'id'];
    const totalQAliases = ['total_question', 'total_questions', 'question_count', 'jumlah_soal', 'total_soal'];
    const passingAliases = ['passing_score', 'kkm', 'passing', 'passing_score_kkm', 'min_score'];
    const correctAliases = ['correct_answers', 'correct_answer', 'correct_count', 'correct', 'jumlah_benar', 'benar'];
    const directAliases = [
        'score', 'direct_score', 'direct_score_0_100', 'final_score', 'final_score_0_100',
        'score_0_100', 'exam_score', 'grade', 'marks', 'points', 'point',
        'skor', 'nilai', 'nilai_akhir', 'nilai_ujian'
    ];

    const matchIdx = (keys, aliases) => {
        for (const alias of aliases) {
            const idx = keys.indexOf(alias);
            if (idx !== -1) return idx;
        }
        return -1;
    };

    let best = null;
    let bestHits = -1;
    const scanLimit = Math.min(30, aoa.length);
    for (let r = 0; r < scanLimit; r++) {
        const rowKeys = (aoa[r] || []).map(normalizeScoreHeaderKey);
        const nrpIdx = matchIdx(rowKeys, nrpAliases);
        const nameIdx = matchIdx(rowKeys, SCORE_NAME_HEADER_ALIASES);
        const totalQIdx = matchIdx(rowKeys, totalQAliases);
        const passingIdx = matchIdx(rowKeys, passingAliases);
        const correctIdx = matchIdx(rowKeys, correctAliases);
        const scoreIdx = matchIdx(rowKeys, directAliases);

        const idHit = (nrpIdx !== -1 || nameIdx !== -1) ? 1 : 0;
        const hits = scoringMode === 'questions'
            ? idHit + [totalQIdx, passingIdx, correctIdx].filter(i => i !== -1).length
            : idHit + [scoreIdx, passingIdx].filter(i => i !== -1).length;

        if (hits > bestHits) {
            bestHits = hits;
            best = { headerRowIdx: r, nrpIdx, nameIdx, totalQIdx, passingIdx, correctIdx, scoreIdx };
        }
        if ((scoringMode === 'questions' && hits === 4) || (scoringMode === 'direct' && hits === 3)) {
            break;
        }
    }

    return best || { headerRowIdx: 0, nrpIdx: -1, nameIdx: -1, totalQIdx: -1, passingIdx: -1, correctIdx: -1, scoreIdx: -1 };
}

/**
 * Parses and validates a score-only Excel/CSV upload against registered participants by NRP.
 */
function parseScoreImportWorkbook(arrayBuffer, scoringMode, participants, activeExam = null, options = {}) {
    const mode = ['direct', 'category', 'entryTest', 'englishTest', 'finalTest'].includes(scoringMode) ? scoringMode : 'questions';
    const data = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
    const readOpts = { type: 'array', raw: false };
    const isBinaryOffice = (data[0] === 0x50 && data[1] === 0x4B) || (data[0] === 0xD0 && data[1] === 0xCF);
    if (!isBinaryOffice && typeof TextDecoder !== 'undefined') {
        const preview = new TextDecoder().decode(data.slice(0, 512)).split(/\r?\n/)[0] || '';
        if (preview.includes(';') && !preview.includes(',')) {
            readOpts.FS = ';';
        }
    }
    const workbook = XLSX.read(data, readOpts);
    const firstSheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[firstSheetName];
    const aoa = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: '', raw: true });

    if (!aoa || aoa.length === 0) {
        throw new Error('The uploaded spreadsheet is empty.');
    }
    if (isCategoryScoringMode(mode)) {
        return parseEntryTestScoreImport(aoa, worksheet, participants, activeExam, { ...options, scoringMode: mode });
    }

    const { headerRowIdx, nrpIdx, nameIdx, totalQIdx, passingIdx, correctIdx, scoreIdx } = findScoreHeaderIndices(aoa, mode);
    const activeBatch1Only = Boolean(activeExam && isBatch1OnlyScope(activeExam.targetBatches));
    const missingCols = [];
    if (nrpIdx === -1 && nameIdx === -1) missingCols.push('personnel_id or full_name');
    if (mode === 'questions') {
        if (totalQIdx === -1) missingCols.push('total_question');
        if (correctIdx === -1) missingCols.push('Correct Answers');
    } else {
        if (scoreIdx === -1) missingCols.push('score');
    }

    if (missingCols.length > 0) {
        const modeLabel = mode === 'questions' ? 'Question-Based' : 'Direct Score';
        const detectedHeaders = (aoa[headerRowIdx] || [])
            .map(h => String(h ?? '').trim())
            .filter(Boolean)
            .slice(0, 8);
        const foundInfo = detectedHeaders.length > 0
            ? ` Found on row ${headerRowIdx + 1}: [${detectedHeaders.join(', ')}].`
            : '';
        throw new Error(`Missing required column(s) for ${modeLabel} import: ${missingCols.join(', ')}.${foundInfo}`);
    }

    const lookup = buildParticipantScoreLookup(participants);

    const totalQuestionsSet = new Set();
    const passingScoresSet = new Set();
    const pendingEntries = [];
    const matchedParticipants = [];
    const unmatchedNrps = [];
    let matchedRowCount = 0;

    for (let r = headerRowIdx + 1; r < aoa.length; r++) {
        const row = aoa[r];
        if (!row || row.every(cell => String(cell ?? '').trim() === '')) continue;

        const excelRowNum = r + 1;
        const nrpVal = nrpIdx !== -1
            ? extractExactNrpString(worksheet[XLSX.utils.encode_cell({ r, c: nrpIdx })], row[nrpIdx])
            : '';
        const nameVal = nameIdx !== -1 ? String(row[nameIdx] ?? '').trim() : '';
        if (['nrp', 'personnel id', 'personnel_id'].includes(nrpVal.toLowerCase()) ||
            ['full name', 'full_name', 'name'].includes(nameVal.toLowerCase())) {
            continue;
        }
        if (!nrpVal && !nameVal) {
            throw new Error(`Row ${excelRowNum}: Personnel ID and Full Name cannot both be empty. Provide at least one.`);
        }

        if (mode === 'questions') {
            const parsedQ = parseStrictScoreNumber(row[totalQIdx]);
            if (parsedQ.invalid) {
                throw new Error(`Invalid total_question at row ${excelRowNum}.`);
            }
            if (parsedQ.isEmpty) {
                throw new Error(`Column "total_question" cannot be empty at row ${excelRowNum}.`);
            }
            if (!Number.isInteger(parsedQ.value) || parsedQ.value < 1 || parsedQ.value > 500) {
                throw new Error(`total_question at row ${excelRowNum} must be an integer between 1 and 500.`);
            }
            totalQuestionsSet.add(parsedQ.value);
        }

        if (passingIdx !== -1) {
            const parsedPass = parseStrictScoreNumber(row[passingIdx]);
            if (parsedPass.invalid) {
                throw new Error(`Invalid passing_score at row ${excelRowNum}.`);
            }
            if (!parsedPass.isEmpty) {
                if (parsedPass.value < 0 || parsedPass.value > 100) {
                    throw new Error(`passing_score at row ${excelRowNum} must be between 0 and 100.`);
                }
                passingScoresSet.add(formatCleanNumber(parsedPass.value));
            }
        }

        const valueIdx = mode === 'questions' ? correctIdx : scoreIdx;
        const valueColLabel = mode === 'questions' ? 'Correct Answers' : 'score';
        const parsedScore = parseStrictScoreNumber(row[valueIdx]);
        if (parsedScore.invalid) {
            throw new Error(`Invalid ${valueColLabel} at row ${excelRowNum}.`);
        }
        if (!parsedScore.isEmpty && parsedScore.value < 0) {
            throw new Error(`${valueColLabel} at row ${excelRowNum} cannot be negative.`);
        }

        const resolved = resolveParticipantForScoreRow(lookup, nrpVal, nameVal, excelRowNum);
        if (!resolved.participant) {
            unmatchedNrps.push(resolved.reason || nrpVal || nameVal);
            continue;
        }
        const participant = resolved.participant;
        matchedParticipants.push(participant);
        matchedRowCount++;
        if (!parsedScore.isEmpty) {
            pendingEntries.push({ participantId: participant.id, nrp: nrpVal || nameVal, value: parsedScore.value });
        }
    }

    if (mode === 'questions') {
        if (totalQuestionsSet.size === 0) {
            throw new Error('Column "total_question" has no valid value.');
        }
        if (totalQuestionsSet.size > 1) {
            throw new Error(`Inconsistent total_question values (${[...totalQuestionsSet].join(', ')}). All rows must use the same total_question.`);
        }
    }
    const matchedBatch1Only = matchedParticipants.length > 0 && matchedParticipants.every(p => isBatch1Label(getParticipantBatch(p)));
    const allowOptionalPassing = true;
    if (passingScoresSet.size === 0 && !allowOptionalPassing) {
        if (passingIdx === -1) {
            throw new Error(`Missing required column(s) for ${mode === 'questions' ? 'Question-Based' : 'Direct Score'} import: passing_score.`);
        }
        throw new Error('Column "passing_score" cannot be empty.');
    }
    if (passingScoresSet.size > 1) {
        throw new Error(`Inconsistent passing_score values (${[...passingScoresSet].join(', ')}). All rows must use the same passing_score.`);
    }
    if (matchedRowCount === 0) {
        throw new Error('No rows matched any registered participant (by Personnel ID or Full Name) in Participant Database.');
    }
    if (pendingEntries.length === 0) {
        const colName = mode === 'questions' ? 'Correct Answers' : 'score';
        throw new Error(`No numeric scores found in column "${colName}" for matched participants.`);
    }

    const questionCount = mode === 'questions' ? [...totalQuestionsSet][0] : null;
    const passingScore = passingScoresSet.size > 0 ? [...passingScoresSet][0] : null;
    const importedGrades = {};
    let clampedCount = 0;

    pendingEntries.forEach(({ participantId, value }) => {
        if (mode === 'questions') {
            let cleanCorrect = formatCleanNumber(value);
            if (cleanCorrect > questionCount) {
                cleanCorrect = questionCount;
                clampedCount++;
            }
            importedGrades[participantId] = { correctCount: cleanCorrect };
        } else {
            importedGrades[participantId] = { directScore: formatCleanNumber(value) };
        }
    });

    return {
        scoringMode: mode,
        questionCount,
        passingScore,
        inferredBatch1Only: matchedBatch1Only,
        importedGrades,
        importedCount: Object.keys(importedGrades).length,
        unmatchedNrps,
        clampedCount
    };
}

function updateImportScoreTargetUI(targetValue) {
    const titleGroup = document.getElementById('importScoreExamTitleGroup');
    if (titleGroup) {
        titleGroup.classList.toggle('hidden', targetValue !== 'new');
    }
    const selectedMode = document.querySelector('input[name="importScoreMode"]:checked')?.value;
    if (selectedMode) updateImportScoreModeUI(selectedMode);
}

function getImportCategoryPreset(activeExam = getActiveExam()) {
    const useActive = document.querySelector('input[name="importScoreTarget"]:checked')?.value === 'active';
    return useActive && activeExam && isCategoryScoringMode(getExamScoringMode(activeExam))
        ? getExamScoringMode(activeExam)
        : (document.getElementById('importCategoryPreset')?.value || 'entryTest');
}

function updateImportScoreModeUI(mode) {
    const container = document.getElementById('importScoresColumnsHint');
    if (!container) return;
    const activeExam = getActiveExam();
    const helpText = document.getElementById('importScoresHelpText');
    const catOptionsGroup = document.getElementById('importCategoryOptionsGroup');
    const isCatMode = isCategoryScoringMode(mode);
    const preset = getImportCategoryPreset(activeExam);
    const useActive = document.querySelector('input[name="importScoreTarget"]:checked')?.value === 'active';
    const presetInput = document.getElementById('importCategoryPreset');
    if (presetInput) {
        if (useActive) presetInput.value = preset;
        else if (!['entryTest', 'englishTest'].includes(presetInput.value)) presetInput.value = 'entryTest';
        presetInput.disabled = useActive;
    }
    const isEnglish = getImportCategoryPreset(activeExam) === 'englishTest';
    const isStrictImport = preset === 'entryTest' || (useActive && activeExam && isStrictCategoryPass(activeExam));
    document.querySelectorAll('input[name="importCategoryInputMode"]').forEach(input => {
        input.disabled = isEnglish && input.value !== 'direct';
        if (isEnglish && input.value === 'direct') input.checked = true;
    });
    if (catOptionsGroup) {
        catOptionsGroup.classList.toggle('hidden', !isCatMode);
    }
    const importPassingGroup = document.getElementById('importCategoryPassingGroup');
    if (importPassingGroup) {
        importPassingGroup.classList.toggle('hidden', !isCatMode || isStrictImport || isEnglish);
    }
    const catInputMode = isCatMode
        ? (document.querySelector('input[name="importCategoryInputMode"]:checked')?.value === 'direct' ? 'direct' : 'questions')
        : 'questions';

    if (helpText) {
        helpText.textContent = isCatMode
            ? 'Downloaded template already includes complete participant rows (No, personnel_id, military_rank, full_name, batch, unit). Provide at least one of personnel_id or full_name (name must match exactly).'
            : 'Downloaded template already includes complete participant rows (No, personnel_id, military_rank, full_name, batch, unit). Provide at least one of personnel_id or full_name (name must match exactly).';
    }
    const categories = isCatMode
        ? (useActive && activeExam && isCategoryScoringMode(getExamScoringMode(activeExam)) && getCategoryInputMode(activeExam) === catInputMode
            ? activeExam.categories || []
            : getDefaultCategoriesForMode(getImportCategoryPreset(activeExam), catInputMode))
        : [];
    const cols = mode === 'direct'
        ? ['personnel_id (optional)', 'full_name (optional)', 'passing_score', 'score']
        : (isCatMode
            ? ['personnel_id (optional)', 'full_name (optional)', ...categories.map(category => (
                catInputMode === 'direct'
                    ? `${formatCategoryName(category.name)}${Number.isFinite(category.passingScore) ? ` (passing ${category.passingScore})` : ''}`
                    : `${formatCategoryName(category.name)} (${category.totalQuestions} questions, min ${category.minCorrect})`
            ))]
            : ['personnel_id (optional)', 'full_name (optional)', 'total_question', 'passing_score', 'Correct Answers']);
    container.innerHTML = cols
        .map(col => `<span class="px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-700 font-semibold">${escapeHtml(col)}</span>`)
        .join('');
}

function setSelectedScoreImportFile(file) {
    selectedScoreImportFile = file || null;
    const label = document.getElementById('importScoreSelectedFileName');
    if (label) {
        label.textContent = file ? `Selected file: ${file.name}` : 'Select or drop file (.xlsx, .xls, .csv)';
    }
}

function handleScoreFileUpload(event) {
    const file = event.target.files[0];
    if (file) setSelectedScoreImportFile(file);
}

function openImportScoresModal() {
    if (appState.participants.length === 0) {
        showToast('Register or import participants first before importing scores.', 'warning');
        return;
    }
    bindFileDropzone('scoreDropzone', setSelectedScoreImportFile);
    selectedScoreImportFile = null;
    const fileInput = document.getElementById('scoreFileInput');
    if (fileInput) fileInput.value = '';
    setSelectedScoreImportFile(null);

    const activeExam = getActiveExam();
    const activeRadio = document.getElementById('importScoreTargetActiveRadio');
    const newRadio = document.getElementById('importScoreTargetNewRadio');
    const activeNameEl = document.getElementById('importScoreActiveExamName');
    const titleInput = document.getElementById('importScoreExamTitleInput');
    if (titleInput) titleInput.value = '';

    if (activeExam) {
        if (activeRadio) {
            activeRadio.disabled = false;
            activeRadio.checked = true;
        }
        if (activeNameEl) activeNameEl.textContent = activeExam.title;
        updateImportScoreTargetUI('active');
    } else {
        if (activeRadio) activeRadio.disabled = true;
        if (newRadio) newRadio.checked = true;
        if (activeNameEl) activeNameEl.textContent = 'No active exam';
        updateImportScoreTargetUI('new');
    }

    const rawDefaultMode = activeExam ? getExamScoringMode(activeExam) : 'questions';
    const defaultMode = isCategoryScoringMode(rawDefaultMode) ? 'category' : rawDefaultMode;
    const modeRadio = document.querySelector(`input[name="importScoreMode"][value="${defaultMode}"]`);
    if (modeRadio) modeRadio.checked = true;
    const defaultCatInput = activeExam && isCategoryScoringMode(rawDefaultMode) ? getCategoryInputMode(activeExam) : 'questions';
    const catInputRadio = document.querySelector(`input[name="importCategoryInputMode"][value="${defaultCatInput}"]`);
    if (catInputRadio) catInputRadio.checked = true;
    const preset = document.getElementById('importCategoryPreset');
    if (preset) preset.value = isCategoryScoringMode(rawDefaultMode) ? rawDefaultMode : 'entryTest';
    const importPassingInput = document.getElementById('importCategoryPassingInput');
    if (importPassingInput) {
        const activePass = activeExam && isCategoryScoringMode(rawDefaultMode) ? getExamPassingScore(activeExam) : null;
        importPassingInput.value = activeExam && isCategoryScoringMode(rawDefaultMode) && activePass !== null
            ? activePass
            : '';
    }
    updateImportScoreModeUI(defaultMode);

    const modal = document.getElementById('importScoresModal');
    if (!modal) return;
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    lucide.createIcons({ root: modal });
}

function closeImportScoresModal() {
    const modal = document.getElementById('importScoresModal');
    if (!modal) return;
    modal.classList.add('hidden');
    modal.classList.remove('flex');
    selectedScoreImportFile = null;
}

function downloadScoreImportTemplate() {
    const selectedMode = document.querySelector('input[name="importScoreMode"]:checked')?.value;
    const mode = selectedMode === 'category' ? getImportCategoryPreset() : (selectedMode === 'direct' ? 'direct' : 'questions');
    const isCatMode = isCategoryScoringMode(mode);
    const catInputMode = isCatMode
        ? (document.querySelector('input[name="importCategoryInputMode"]:checked')?.value === 'direct' ? 'direct' : 'questions')
        : 'questions';
    const activeExam = getActiveExam();
    const isNewExamTarget = Boolean(document.getElementById('importScoreTargetNewRadio')?.checked);
    const useActiveExam = Boolean(activeExam && !isNewExamTarget);
    const activeExamMode = activeExam ? getExamScoringMode(activeExam) : '';
    const activeSupportsImport = useActiveExam && !isCategoryScoringMode(activeExamMode);
    const totalQ = activeSupportsImport && activeExam.questionCount ? activeExam.questionCount : 44;

    const batchFilterVal = document.getElementById('gradingBatchFilter')?.value || 'all';
    const unitFilterVal = document.getElementById('gradingSatradFilter')?.value || 'all';
    const baseParticipants = useActiveExam ? getParticipantsForExam(activeExam) : (appState.participants || []);
    const filteredParticipants = baseParticipants.filter(p => {
        const pBatch = getParticipantBatch(p);
        if (batchFilterVal === '__unassigned__') {
            if (pBatch) return false;
        } else if (batchFilterVal && batchFilterVal !== 'all' && pBatch.toLowerCase() !== batchFilterVal.toLowerCase()) {
            return false;
        }
        if (unitFilterVal && unitFilterVal !== 'all' && String(p.unit || '').trim().toLowerCase() !== unitFilterVal.toLowerCase()) {
            return false;
        }
        return true;
    });
    const scopedParticipants = filteredParticipants.length > 0 ? filteredParticipants : baseParticipants;
    const participants = sortByRank(scopedParticipants);

    const activePassingVal = activeSupportsImport ? getExamPassingScore(activeExam) : null;
    const passing = activePassingVal !== null && activePassingVal !== undefined ? activePassingVal : '';
    const activeCategoriesMatch = Boolean(
        useActiveExam &&
        isCategoryScoringMode(activeExamMode) &&
        getCategoryInputMode(activeExam) === catInputMode
    );
    const entryCategories = isCatMode
        ? (activeCategoriesMatch
            ? (activeExam.categories || [])
            : getDefaultCategoriesForMode(getImportCategoryPreset(activeExam), catInputMode))
        : [];

    const existingExamGrades = useActiveExam ? (appState.grades?.[activeExam.id] || {}) : {};
    const canPrefillSingleScore = Boolean(useActiveExam && !isCatMode && activeExamMode === mode);
    const canPrefillCategoryScore = Boolean(useActiveExam && isCatMode && activeCategoriesMatch);

    const templateRowsInput = participants.length > 0
        ? participants.map(p => ({
            id: p.id,
            nrp: String(p.nrp || '').trim(),
            rank: String(p.rank || '').trim(),
            name: String(p.name || '').trim(),
            batch: getParticipantBatch(p) || '',
            unit: String(p.unit || '').trim()
        })).filter(entry => entry.nrp || entry.name)
        : [
            { id: '', nrp: '531850', rank: 'Lt. Col.', name: 'John Anderson', batch: '1', unit: 'Tegal' },
            { id: '', nrp: '', rank: 'Pratu', name: 'David Miller', batch: '1', unit: 'Ranai' }
        ];

    const rows = templateRowsInput.map((entry, idx) => {
        const rec = entry.id ? (existingExamGrades[entry.id] || null) : null;
        if (mode === 'questions') {
            const prefill = canPrefillSingleScore && rec && rec.correctCount !== null && rec.correctCount !== undefined
                ? rec.correctCount
                : (participants.length > 0 ? '' : (idx === 0 ? 40 : 32));
            return {
                No: idx + 1,
                personnel_id: entry.nrp,
                military_rank: entry.rank,
                full_name: entry.name,
                batch: entry.batch,
                unit: entry.unit,
                total_question: totalQ,
                passing_score: passing,
                'Correct Answers': prefill
            };
        }
        if (isCatMode) {
            return Object.fromEntries([
                ['No', idx + 1],
                ['personnel_id', entry.nrp],
                ['military_rank', entry.rank],
                ['full_name', entry.name],
                ['batch', entry.batch],
                ['unit', entry.unit],
                ...entryCategories.map((category, categoryIndex) => {
                    const nameSlug = normalizeScoreHeaderKey(formatCategoryName(category.name)) || `category_${categoryIndex + 1}`;
                    const catVal = canPrefillCategoryScore && rec?.categoryCorrectCounts
                        ? rec.categoryCorrectCounts[category.id]
                        : null;
                    const cellVal = (catVal !== null && catVal !== undefined) ? catVal : '';
                    if (catInputMode === 'direct') {
                        const passStr = String(category.passingScore ?? 'none').replace('.', '_');
                        return [`direct_category_${categoryIndex + 1}_passing_${passStr}_name_${nameSlug}`, cellVal];
                    }
                    const header = `entry_category_${categoryIndex + 1}_total_${category.totalQuestions}_min_${category.minCorrect}_name_${nameSlug}`;
                    return [header, cellVal];
                })
            ]);
        }
        const prefillDirect = canPrefillSingleScore && rec && rec.directScore !== null && rec.directScore !== undefined
            ? rec.directScore
            : (participants.length > 0 ? '' : (idx === 0 ? 88 : 70));
        return {
            No: idx + 1,
            personnel_id: entry.nrp,
            military_rank: entry.rank,
            full_name: entry.name,
            batch: entry.batch,
            unit: entry.unit,
            passing_score: passing,
            score: prefillDirect
        };
    });

    const ws = XLSX.utils.json_to_sheet(rows);
    const headers = Object.keys(rows[0] || {});
    const nrpColIdx = headers.indexOf('personnel_id');
    if (nrpColIdx !== -1) {
        for (let r = 1; r <= rows.length; r++) {
            const addr = XLSX.utils.encode_cell({ r, c: nrpColIdx });
            if (ws[addr]) {
                ws[addr].t = 's';
                ws[addr].z = '@';
                ws[addr].v = String(ws[addr].v ?? '');
            }
        }
    }
    const colWidths = {
        No: 6,
        personnel_id: 22,
        military_rank: 18,
        full_name: 30,
        batch: 14,
        unit: 20,
        total_question: 16,
        passing_score: 16,
        'Correct Answers': 18,
        score: 14
    };
    ws['!cols'] = headers.map(h => ({ wch: colWidths[h] || 24 }));

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Scores');
    const fileName = mode === 'questions'
        ? 'Question_Score_Import_Template.xlsx'
        : (isCatMode
            ? (catInputMode === 'direct' ? 'Direct_Category_Score_Import_Template.xlsx' : 'Category_Score_Import_Template.xlsx')
            : 'Direct_Score_Import_Template.xlsx');
    XLSX.writeFile(wb, fileName);
    showToast(`Downloaded ${fileName} (${rows.length} rows).`, 'success');
}

async function applyParsedExamScoresImport({ parsed, targetMode, examTitle }) {
    let targetExam = null;
    if (targetMode === 'new') {
        const createdAt = new Date().toISOString();
        const newId = 'exam_' + Date.now();
        const batchFilterVal = document.getElementById('gradingBatchFilter')?.value || '';
        const scopedToBatch1 = Boolean(parsed.inferredBatch1Only && (parsed.passingScore === null || isBatch1Label(batchFilterVal)));
        const draftExam = {
            id: newId,
            title: examTitle,
            scoringMode: parsed.scoringMode,
            questionCount: parsed.questionCount,
            passingScore: parsed.passingScore,
            targetBatches: scopedToBatch1 ? ['1'] : [],
            targetUnits: [],
            ...(isCategoryScoringMode(parsed.scoringMode)
                ? {
                    categories: parsed.categories,
                    categoryInputMode: parsed.categoryInputMode || 'questions',
                    requireAllCategoriesPass: Boolean(parsed.requireAllCategoriesPass),
                    ...(parsed.overallPassingCorrect !== undefined ? { overallPassingCorrect: parsed.overallPassingCorrect } : {})
                }
                : {}),
            createdAt
        };
        const dupMsg = findDuplicateExamTitleConflictClient(draftExam);
        if (dupMsg) {
            throw new Error(dupMsg);
        }
        const folderName = await createExamFolder(draftExam);
        if (!folderName) return null;
        targetExam = { ...draftExam, folderName };
        appState.exams.push(targetExam);
        appState.activeExamId = newId;
        pendingRankingExamId = newId;
        appState.grades[newId] = { ...parsed.importedGrades };
    } else {
        const activeExam = getActiveExam();
        if (!activeExam) {
            throw new Error('No active exam selected.');
        }
        const idx = appState.exams.findIndex(ex => ex.id === activeExam.id);
        const prevMode = getExamScoringMode(activeExam);
        const oldFolderName = activeExam.folderName || createExamFolderName(activeExam.title);
        const configChanged = prevMode !== parsed.scoringMode
            || (isCategoryScoringMode(parsed.scoringMode) && getCategoryInputMode(activeExam) !== (parsed.categoryInputMode || 'questions'))
            || (isCategoryScoringMode(parsed.scoringMode) && isStrictCategoryPass(activeExam) !== Boolean(parsed.requireAllCategoriesPass))
            || activeExam.questionCount !== parsed.questionCount
            || getExamPassingScore(activeExam) !== parsed.passingScore
            || (isCategoryScoringMode(parsed.scoringMode) &&
                JSON.stringify(activeExam.categories || []) !== JSON.stringify(parsed.categories || []));

        const existingGrades = { ...(appState.grades[activeExam.id] || {}) };
        const updatedDraft = {
            ...activeExam,
            scoringMode: parsed.scoringMode,
            questionCount: parsed.questionCount,
            passingScore: parsed.passingScore,
            ...(isCategoryScoringMode(parsed.scoringMode)
                ? {
                    categories: parsed.categories,
                    categoryInputMode: parsed.categoryInputMode || 'questions',
                    requireAllCategoriesPass: Boolean(parsed.requireAllCategoriesPass),
                    overallPassingCorrect: parsed.overallPassingCorrect
                }
                : {})
        };
        if (!isCategoryScoringMode(parsed.scoringMode)) {
            delete updatedDraft.categories;
            delete updatedDraft.categoryInputMode;
            delete updatedDraft.requireAllCategoriesPass;
            delete updatedDraft.overallPassingCorrect;
        }

        let baseGrades = existingGrades;
        if (configChanged) {
            const renameRes = await renameExamFolder(oldFolderName, updatedDraft, { ...existingGrades, ...parsed.importedGrades });
            targetExam = renameRes.exam
                ? { ...updatedDraft, ...renameRes.exam, folderName: renameRes.folderName }
                : { ...updatedDraft, folderName: renameRes.folderName };
            if (renameRes.grades && typeof renameRes.grades === 'object') {
                baseGrades = { ...renameRes.grades };
            }
        } else {
            targetExam = updatedDraft;
        }
        const mergedGrades = { ...baseGrades, ...parsed.importedGrades };
        if (idx > -1) appState.exams[idx] = targetExam;
        appState.grades[targetExam.id] = mergedGrades;
    }

    if (usesRealtimeSyncServer()) {
        Object.entries(parsed.importedGrades).forEach(([pid, rec]) => {
            recordDirtyGradeEntry(targetExam.id, pid, rec);
        });
        await flushExamGradesSave(targetExam.id);
    } else if (usesLocalWorkbookServer()) {
        await flushExamGradesSave(targetExam.id);
    }

    saveState();
    renderAll();
    return targetExam;
}

async function submitImportScores(event) {
    event.preventDefault();
    if (!selectedScoreImportFile) {
        showToast('Please select an Excel or CSV score file first.', 'warning');
        return;
    }

    const file = selectedScoreImportFile;
    const targetMode = document.querySelector('input[name="importScoreTarget"]:checked')?.value === 'new' ? 'new' : 'active';
    const selectedMode = document.querySelector('input[name="importScoreMode"]:checked')?.value;
    const scoringMode = selectedMode === 'category' ? getImportCategoryPreset() : (selectedMode === 'direct' ? 'direct' : 'questions');
    const rawImportPassingStr = (document.getElementById('importCategoryPassingInput')?.value || '').trim();
    const rawImportPassing = parseFloat(rawImportPassingStr);
    const overallPassingScore = rawImportPassingStr === ''
        ? null
        : (!isNaN(rawImportPassing) ? Math.min(100, Math.max(0, formatCleanNumber(rawImportPassing))) : 75);
    const rawTitle = document.getElementById('importScoreExamTitleInput')?.value.trim() || '';
    const fallbackTitle = file.name.replace(/\.[^.]+$/, '').trim() || 'Imported Exam';
    const examTitle = rawTitle || fallbackTitle;

    const submitBtn = document.getElementById('importScoresSubmitBtn');
    if (submitBtn) submitBtn.disabled = true;

    try {
        const buffer = await file.arrayBuffer();
        const activeTarget = targetMode === 'active' ? getActiveExam() : null;
        const parsed = parseScoreImportWorkbook(buffer, scoringMode, appState.participants, activeTarget, {
            overallPassingScore
        });
        const targetExam = await applyParsedExamScoresImport({ parsed, targetMode, examTitle });
        if (!targetExam) return;

        closeImportScoresModal();
        if (currentActiveTab !== 'grading') {
            await switchTab('grading');
        } else {
            updateBrowserRoute('grading', true);
        }

        if (parsed.clampedCount > 0) {
            showToast(
                parsed.scoringMode === 'questions'
                    ? `${parsed.clampedCount} imported score(s) exceeded ${parsed.questionCount} questions and were capped.`
                    : `${parsed.clampedCount} category score(s) exceeded their category question limit and were capped.`,
                'warning'
            );
        }
        const skippedNote = parsed.unmatchedNrps.length > 0
            ? ` (${parsed.unmatchedNrps.length} unmatched/mismatched row(s) skipped)`
            : '';
        showToast(`Imported ${parsed.importedCount} score(s) into "${targetExam.title}"${skippedNote}.`, 'success');
    } catch (error) {
        console.error('Score import failed:', error);
        showToast(error.message || 'Failed to import exam scores.', 'error');
    } finally {
        if (submitBtn) submitBtn.disabled = false;
    }
}

function deleteParticipant(participantId) {
    if (!requireParticipantWorkbook()) return;
    showConfirm(
        'Delete Participant',
        'This participant and their recorded scores across all exams will be removed. Continue?',
        async () => {
            if (usesRealtimeSyncServer()) {
                setSyncUiStatus('saving', 'Deleting...');
                markSyncActivity();
                try {
                    const response = await authFetch('/api/participants', {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ action: 'delete', id: participantId })
                    });
                    const result = await response.json().catch(() => ({}));
                    if (!response.ok) throw new Error(result.error || 'Failed to delete participant.');
                    dirtyGradeEntries.forEach(pMap => pMap.delete(participantId));
                    applyServerParticipantsPayload(result, false);
                    lastSuccessfulSyncAt = Date.now();
                    setSyncUiStatus('synced');
                    broadcastSyncHint({ type: 'participant-deleted', id: participantId });
                    showToast('Participant deleted from shared Excel workbook.', 'success');
                } catch (error) {
                    if (error.message !== 'Authentication required.') {
                        setSyncUiStatus('error', error.message);
                        showToast(`Failed to delete participant: ${error.message}`, 'error');
                    }
                }
                return;
            }
            appState.participants = appState.participants.filter(p => p.id !== participantId);
            Object.keys(appState.grades).forEach(examId => {
                if (appState.grades[examId]) delete appState.grades[examId][participantId];
            });
            syncClientMasterBatchesFromParticipants();
            saveState();
            renderAll();
            showToast('Participant deleted.', 'success');
        }
    );
}

function confirmClearParticipantsOnly() {
    if (!requireParticipantWorkbook()) return;
    if (appState.participants.length === 0) {
        showToast('Participant database is already empty.', 'info');
        return;
    }
    showConfirm(
        'Clear Participant Roster',
        'All registered participants and their scores will be cleared while keeping your exams intact. Continue?',
        async () => {
            if (usesRealtimeSyncServer()) {
                setSyncUiStatus('saving', 'Clearing...');
                markSyncActivity();
                try {
                    const response = await authFetch('/api/participants', {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ participants: [], clearAllGrades: true })
                    });
                    const result = await response.json().catch(() => ({}));
                    if (!response.ok) throw new Error(result.error || 'Failed to clear participants.');
                    dirtyGradeEntries.clear();
                    applyServerParticipantsPayload(result, false);
                    lastSuccessfulSyncAt = Date.now();
                    setSyncUiStatus('synced');
                    broadcastSyncHint({ type: 'participants-cleared' });
                    showToast('Participant roster cleared across devices.', 'success');
                } catch (error) {
                    if (error.message !== 'Authentication required.') {
                        setSyncUiStatus('error', error.message);
                        showToast(`Failed to clear participants: ${error.message}`, 'error');
                    }
                }
                return;
            }
            appState.participants = [];
            Object.keys(appState.grades).forEach(examId => {
                appState.grades[examId] = {};
            });
            syncClientMasterBatchesFromParticipants();
            saveState();
            renderAll();
            showToast('Participant roster cleared.', 'success');
        }
    );
}

// =========================================================================
// 8. EXCEL REPORT EXPORT (.XLSX WITH SEPARATED POSITION & TEXT-SAFE NRP)
// =========================================================================
function sanitizeExportSlug(raw, fallback = 'Report') {
    const cleaned = String(raw || '')
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
        .trim()
        .replace(/\s+/g, '_')
        .replace(/[. ]+$/g, '');
    return cleaned || fallback;
}

function getRankingExportFilters() {
    const batchFilter = document.getElementById('rankingBatchFilter')?.value || 'all';
    const unitFilter = document.getElementById('rankingSatradFilter')?.value || 'all';
    const searchQuery = (document.getElementById('rankingSearchInput')?.value || '').trim();
    return { batchFilter, unitFilter, searchQuery };
}

function filterRankedListForExport(list, { batchFilter = 'all', unitFilter = 'all', searchQuery = '' }) {
    const queryLower = (searchQuery || '').toLowerCase();
    return list.filter(item => {
        const pBatch = getParticipantBatch(item);
        if (batchFilter === '__unassigned__') {
            if (pBatch) return false;
        } else if (batchFilter !== 'all' && pBatch.toLowerCase() !== batchFilter.toLowerCase()) {
            return false;
        }
        if (unitFilter !== 'all' && (item.unit || '').trim() !== unitFilter) {
            return false;
        }
        if (queryLower) {
            const matchText =
                (item.name || '').toLowerCase().includes(queryLower) ||
                (item.nrp || '').toLowerCase().includes(queryLower) ||
                (item.rank || '').toLowerCase().includes(queryLower) ||
                (item.position || '').toLowerCase().includes(queryLower) ||
                pBatch.toLowerCase().includes(queryLower) ||
                (item.unit || '').toLowerCase().includes(queryLower);
            if (!matchText) return false;
        }
        return true;
    });
}

const REPORT_STYLE_DEFS = {
    default: { font: 'base', fill: 'none', border: 'none', h: 'left', v: 'center' },
    banner: { font: 'banner', fill: 'bannerNavy', border: 'banner', h: 'left', v: 'center', indent: 1 },
    summaryLabel: { font: 'label', fill: 'labelSlate', border: 'thinSlate', h: 'left', v: 'center', indent: 1 },
    summaryValue: { font: 'base', fill: 'white', border: 'thinSlate', h: 'left', v: 'center', wrap: true, indent: 1 },
    summaryValueAlt: { font: 'base', fill: 'zebra', border: 'thinSlate', h: 'left', v: 'center', wrap: true, indent: 1 },
    summaryValueMetric: { font: 'baseBold', fill: 'summaryMetric', border: 'thinSlate', h: 'left', v: 'center', numFmtId: 2, indent: 1 },
    summaryValueAccent: { font: 'accentBold', fill: 'accentBg', border: 'thinSlate', h: 'left', v: 'center', wrap: true, indent: 1 },
    summaryValuePass: { font: 'passBold', fill: 'passBg', border: 'thinSlate', h: 'left', v: 'center', indent: 1 },
    summaryValueFail: { font: 'failBold', fill: 'failBg', border: 'thinSlate', h: 'left', v: 'center', indent: 1 },
    tableHeaderCenter: { font: 'header', fill: 'headerNavy', border: 'header', h: 'center', v: 'center' },
    tableHeaderCenterWrap: { font: 'header', fill: 'headerNavy', border: 'header', h: 'center', v: 'center', wrap: true },
    tableHeaderLeft: { font: 'header', fill: 'headerNavy', border: 'header', h: 'left', v: 'center', indent: 1 },
    dataCenter: { font: 'base', fill: 'white', border: 'thinSlate', h: 'center', v: 'center' },
    dataCenterAlt: { font: 'base', fill: 'zebra', border: 'thinSlate', h: 'center', v: 'center' },
    dataLeft: { font: 'unit', fill: 'white', border: 'thinSlate', h: 'left', v: 'center', wrap: true, indent: 1 },
    dataLeftAlt: { font: 'unit', fill: 'zebra', border: 'thinSlate', h: 'left', v: 'center', wrap: true, indent: 1 },
    dataName: { font: 'baseBold', fill: 'white', border: 'thinSlate', h: 'left', v: 'center', wrap: true, indent: 1 },
    dataNameAlt: { font: 'baseBold', fill: 'zebra', border: 'thinSlate', h: 'left', v: 'center', wrap: true, indent: 1 },
    dataId: { font: 'unit', fill: 'white', border: 'thinSlate', h: 'center', v: 'center', numFmtId: 49 },
    dataIdAlt: { font: 'unit', fill: 'zebra', border: 'thinSlate', h: 'center', v: 'center', numFmtId: 49 },
    dataTextCenter: { font: 'base', fill: 'white', border: 'thinSlate', h: 'center', v: 'center', numFmtId: 49 },
    dataTextCenterAlt: { font: 'base', fill: 'zebra', border: 'thinSlate', h: 'center', v: 'center', numFmtId: 49 },
    dataMuted: { font: 'muted', fill: 'white', border: 'thinSlate', h: 'center', v: 'center' },
    dataMutedAlt: { font: 'muted', fill: 'zebra', border: 'thinSlate', h: 'center', v: 'center' },
    rankGold: { font: 'goldBold', fill: 'goldBg', border: 'rankGold', h: 'center', v: 'center' },
    rankSilver: { font: 'silverBold', fill: 'silverBg', border: 'thinSlate', h: 'center', v: 'center' },
    rankBronze: { font: 'bronzeBold', fill: 'bronzeBg', border: 'thinSlate', h: 'center', v: 'center' },
    rankRegular: { font: 'baseBold', fill: 'white', border: 'thinSlate', h: 'center', v: 'center' },
    rankRegularAlt: { font: 'baseBold', fill: 'zebra', border: 'thinSlate', h: 'center', v: 'center' },
    scorePass: { font: 'passBold', fill: 'passBg', border: 'thinSlate', h: 'center', v: 'center' },
    scoreFail: { font: 'failBold', fill: 'failBg', border: 'thinSlate', h: 'center', v: 'center' },
    subScorePass: { font: 'passBold', fill: 'subPassBg', border: 'thinSlate', h: 'center', v: 'center' },
    subScoreFail: { font: 'failBold', fill: 'subFailBg', border: 'thinSlate', h: 'center', v: 'center' },
    passingRef: { font: 'accentBold', fill: 'accentBg', border: 'thinSlate', h: 'center', v: 'center' },
    statusPassed: { font: 'passBold', fill: 'passBg', border: 'thinSlate', h: 'center', v: 'center' },
    statusFailed: { font: 'failBold', fill: 'failBg', border: 'thinSlate', h: 'center', v: 'center' },
    statusPending: { font: 'pendingBold', fill: 'pendingBg', border: 'thinSlate', h: 'center', v: 'center' }
};

function escapeXmlContent(value) {
    return String(value ?? '')
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function escapeXmlText(value) {
    return escapeXmlContent(value)
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function encodeExcelCol(colIdx) {
    let col = colIdx + 1;
    let label = '';
    while (col > 0) {
        const rem = (col - 1) % 26;
        label = String.fromCharCode(65 + rem) + label;
        col = Math.floor((col - 1) / 26);
    }
    return label;
}

/**
 * Generates OOXML xl/styles.xml XML and returns the style-name -> xf index map.
 */
function buildReportStylesRegistry() {
    const fontDefs = {
        base: '<font><sz val="10"/><color rgb="FF1E293B"/><name val="Calibri"/><family val="2"/></font>',
        baseBold: '<font><b/><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/><family val="2"/></font>',
        banner: '<font><b/><sz val="14"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font>',
        header: '<font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font>',
        label: '<font><b/><sz val="10"/><color rgb="FF1E293B"/><name val="Calibri"/><family val="2"/></font>',
        unit: '<font><sz val="10"/><color rgb="FF334155"/><name val="Calibri"/><family val="2"/></font>',
        muted: '<font><sz val="10"/><color rgb="FF94A3B8"/><name val="Calibri"/><family val="2"/></font>',
        passBold: '<font><b/><sz val="10"/><color rgb="FF166534"/><name val="Calibri"/><family val="2"/></font>',
        failBold: '<font><b/><sz val="10"/><color rgb="FF9F1239"/><name val="Calibri"/><family val="2"/></font>',
        accentBold: '<font><b/><sz val="10"/><color rgb="FF1D4ED8"/><name val="Calibri"/><family val="2"/></font>',
        pendingBold: '<font><b/><sz val="10"/><color rgb="FF64748B"/><name val="Calibri"/><family val="2"/></font>',
        goldBold: '<font><b/><sz val="10"/><color rgb="FF92400E"/><name val="Calibri"/><family val="2"/></font>',
        silverBold: '<font><b/><sz val="10"/><color rgb="FF334155"/><name val="Calibri"/><family val="2"/></font>',
        bronzeBold: '<font><b/><sz val="10"/><color rgb="FF9A3412"/><name val="Calibri"/><family val="2"/></font>'
    };
    const fillHexes = {
        none: null,
        white: 'FFFFFFFF',
        zebra: 'FFF8FAFC',
        bannerNavy: 'FF1B365D',
        headerNavy: 'FF1E3A5F',
        labelSlate: 'FFE2E8F0',
        summaryMetric: 'FFF1F5F9',
        passBg: 'FFDCFCE7',
        failBg: 'FFFFE4E6',
        subPassBg: 'FFF0FDF4',
        subFailBg: 'FFFFF1F2',
        accentBg: 'FFEFF6FF',
        pendingBg: 'FFF1F5F9',
        goldBg: 'FFFEF3C7',
        silverBg: 'FFE2E8F0',
        bronzeBg: 'FFFFEDD5'
    };
    const makeGridBorder = (rgb, bottomStyle = 'thin', bottomRgb = rgb) => (
        `<border>` +
        `<left style="thin"><color rgb="${rgb}"/></left>` +
        `<right style="thin"><color rgb="${rgb}"/></right>` +
        `<top style="thin"><color rgb="${rgb}"/></top>` +
        `<bottom style="${bottomStyle}"><color rgb="${bottomRgb}"/></bottom>` +
        `<diagonal/></border>`
    );
    const borderDefs = {
        none: '<border><left/><right/><top/><bottom/><diagonal/></border>',
        thinSlate: makeGridBorder('FFCBD5E1'),
        banner: makeGridBorder('FF0F172A', 'medium', 'FF0F172A'),
        header: makeGridBorder('FF334155', 'medium', 'FF0F172A'),
        rankGold: makeGridBorder('FFF59E0B')
    };

    const fonts = [fontDefs.base];
    const fontIdx = { base: 0 };
    Object.entries(fontDefs).forEach(([key, xml]) => {
        if (key !== 'base') {
            fontIdx[key] = fonts.length;
            fonts.push(xml);
        }
    });

    // OOXML requires fill 0 = none and fill 1 = gray125 before custom fills
    const fills = [
        '<fill><patternFill patternType="none"/></fill>',
        '<fill><patternFill patternType="gray125"/></fill>'
    ];
    const fillIdx = { none: 0 };
    Object.entries(fillHexes).forEach(([key, hex]) => {
        if (!hex) return;
        fillIdx[key] = fills.length;
        fills.push(`<fill><patternFill patternType="solid"><fgColor rgb="${hex}"/><bgColor indexed="64"/></patternFill></fill>`);
    });

    const borders = [borderDefs.none];
    const borderIdx = { none: 0 };
    Object.entries(borderDefs).forEach(([key, xml]) => {
        if (key !== 'none') {
            borderIdx[key] = borders.length;
            borders.push(xml);
        }
    });

    const xfs = [];
    const styleMap = {};
    Object.entries(REPORT_STYLE_DEFS).forEach(([name, def]) => {
        const numFmt = def.numFmtId || 0;
        const fId = fontIdx[def.font] ?? 0;
        const flId = fillIdx[def.fill] ?? 0;
        const bId = borderIdx[def.border] ?? 0;
        const alignAttrs = [];
        if (def.h) alignAttrs.push(`horizontal="${def.h}"`);
        if (def.v) alignAttrs.push(`vertical="${def.v}"`);
        if (def.wrap) alignAttrs.push('wrapText="1"');
        if (def.indent && (def.h === 'left' || def.h === 'right')) alignAttrs.push(`indent="${def.indent}"`);

        const xfAttrs = [
            `numFmtId="${numFmt}"`,
            `fontId="${fId}"`,
            `fillId="${flId}"`,
            `borderId="${bId}"`,
            'xfId="0"'
        ];
        if (numFmt) xfAttrs.push('applyNumberFormat="1"');
        if (fId) xfAttrs.push('applyFont="1"');
        if (flId) xfAttrs.push('applyFill="1"');
        if (bId) xfAttrs.push('applyBorder="1"');
        if (alignAttrs.length > 0) xfAttrs.push('applyAlignment="1"');

        styleMap[name] = xfs.length;
        xfs.push(alignAttrs.length > 0
            ? `<xf ${xfAttrs.join(' ')}><alignment ${alignAttrs.join(' ')}/></xf>`
            : `<xf ${xfAttrs.join(' ')}/>`
        );
    });

    const xml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        `<fonts count="${fonts.length}">${fonts.join('')}</fonts>` +
        `<fills count="${fills.length}">${fills.join('')}</fills>` +
        `<borders count="${borders.length}">${borders.join('')}</borders>` +
        `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
        `<cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs>` +
        `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
        `</styleSheet>`;

    return { xml, styleMap };
}

function serializeSheetCellXml(rowNum, colIdx, cellSpec, styleMap, internString) {
    const ref = `${encodeExcelCol(colIdx)}${rowNum}`;
    const styleIdx = styleMap[cellSpec?.style] ?? 0;
    const val = cellSpec?.value;
    const formula = cellSpec?.formula ? String(cellSpec.formula).replace(/^=/, '') : '';

    if (formula) {
        const formulaXml = `<f>${escapeXmlContent(formula)}</f>`;
        if (val === null || val === undefined || val === '') {
            return `<c r="${ref}" s="${styleIdx}">${formulaXml}</c>`;
        }
        const isNumeric = cellSpec?.type === 'number'
            || (cellSpec?.type !== 'string' && typeof val === 'number' && Number.isFinite(val));
        if (isNumeric) {
            return `<c r="${ref}" s="${styleIdx}">${formulaXml}<v>${val}</v></c>`;
        }
        return `<c r="${ref}" t="str" s="${styleIdx}">${formulaXml}<v>${escapeXmlContent(String(val))}</v></c>`;
    }

    if (val === null || val === undefined || val === '') {
        return `<c r="${ref}" s="${styleIdx}"/>`;
    }

    const isNumeric = cellSpec?.type === 'number'
        || (cellSpec?.type !== 'string' && typeof val === 'number' && Number.isFinite(val));
    if (isNumeric) {
        return `<c r="${ref}" s="${styleIdx}"><v>${val}</v></c>`;
    }

    const text = String(val);
    if (typeof internString === 'function') {
        return `<c r="${ref}" t="s" s="${styleIdx}"><v>${internString(text)}</v></c>`;
    }
    const spaceAttr = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : '';
    return `<c r="${ref}" t="inlineStr" s="${styleIdx}"><is><t${spaceAttr}>${escapeXmlContent(text)}</t></is></c>`;
}

function buildSharedStringsXml(strings, totalCount) {
    const itemsXml = strings.map(str => {
        const spaceAttr = /^\s|\s$/.test(str) ? ' xml:space="preserve"' : '';
        return `<si><t${spaceAttr}>${escapeXmlContent(str)}</t></si>`;
    }).join('');
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${totalCount}" uniqueCount="${strings.length}">` +
        `${itemsXml}</sst>`;
}

function allocateExcelSheetName(rawTitle, usedLowerNames) {
    const cleaned = String(rawTitle ?? '')
        .replace(/[:\\/?*\[\]]/g, ' ')
        .replace(/^'+|'+$/g, '')
        .replace(/\s+/g, ' ')
        .trim() || 'Sheet';
    let candidate = cleaned.slice(0, 31).replace(/'+$/g, '').trim() || 'Sheet';
    let suffixNum = 2;
    while (usedLowerNames.has(candidate.toLowerCase())) {
        const suffix = ` (${suffixNum++})`;
        const maxBase = Math.max(1, 31 - suffix.length);
        candidate = `${cleaned.slice(0, maxBase).trim()}${suffix}`;
    }
    usedLowerNames.add(candidate.toLowerCase());
    return candidate;
}

function computeSheetCoordinates(summaryCount, dataCount) {
    const headerRowNum = summaryCount + 3;
    const firstDataRow = headerRowNum + 1;
    const lastDataRow = headerRowNum + dataCount;
    return { headerRowNum, firstDataRow, lastDataRow };
}

function makeReportLeadingColumns() {
    return [
        { title: 'Rank', headerStyle: 'tableHeaderCenter', minWch: 24, maxWch: 26 },
        { title: 'Personnel ID', headerStyle: 'tableHeaderCenter', minWch: 20, maxWch: 25 },
        { title: 'Military Rank', headerStyle: 'tableHeaderCenter', minWch: 18, maxWch: 24 },
        { title: 'Full Name', headerStyle: 'tableHeaderLeft', minWch: 28, maxWch: 40 },
        { title: 'Batch', headerStyle: 'tableHeaderCenter', minWch: 16, maxWch: 24 },
        { title: 'Unit', headerStyle: 'tableHeaderLeft', minWch: 18, maxWch: 30 }
    ];
}

function prepareReportSheetLayout(spec) {
    const colCount = spec.tableColumns.length;
    const lastColLetter = encodeExcelCol(colCount - 1);
    const rows = [];
    const mergeRanges = [];

    // Row 1: Executive Title Banner (merged across full table width)
    const bannerCells = [{ value: spec.bannerTitle, style: 'banner', type: 'string' }];
    for (let c = 1; c < colCount; c++) {
        bannerCells.push({ value: '', style: 'banner' });
    }
    rows.push({ height: 30, cells: bannerCells });
    if (colCount > 1) {
        mergeRanges.push(`A1:${lastColLetter}1`);
    }

    // Rows 2..N: Executive Summary Key-Value Card (Col A label + Col B..D merged value for disk parser compatibility)
    const summaryMergeEndCol = Math.min(3, colCount - 1);
    const summaryMergeEndLetter = encodeExcelCol(summaryMergeEndCol);
    let neutralSummaryIdx = 0;
    spec.summaryEntries.forEach(([label, value, customStyle, valueType, formula]) => {
        const rowNum = rows.length + 1;
        let valStyle = customStyle;
        if (!valStyle) {
            valStyle = neutralSummaryIdx % 2 === 0 ? 'summaryValue' : 'summaryValueAlt';
            neutralSummaryIdx += 1;
        }
        const valueText = value === null || value === undefined ? '' : String(value);
        const estimatedLines = Math.max(1, Math.ceil(valueText.length / 66));
        const rowCells = [
            { value: label, style: 'summaryLabel', type: 'string' },
            { value, style: valStyle, type: valueType, ...(formula ? { formula } : {}) }
        ];
        for (let c = 2; c <= summaryMergeEndCol; c++) {
            rowCells.push({ value: '', style: valStyle });
        }
        rows.push({ height: Math.min(64, Math.max(20, estimatedLines * 15 + 5)), cells: rowCells });
        if (summaryMergeEndCol >= 2) {
            mergeRanges.push(`B${rowNum}:${summaryMergeEndLetter}${rowNum}`);
        }
    });

    // Dynamic column widths with extra clearance so AutoFilter dropdown arrows never overlap column titles
    const colWidths = spec.tableColumns.map((col, c) => {
        let maxLen = String(col.title || '').length + 6;
        spec.dataRows.forEach(rowCells => {
            const txt = String(rowCells[c]?.value ?? '');
            if (txt.length + 4 > maxLen) maxLen = txt.length + 4;
        });
        if (c === 0) {
            spec.summaryEntries.forEach(([lbl]) => {
                const len = String(lbl || '').length + 4;
                if (len > maxLen) maxLen = len;
            });
        }
        const minW = col.minWch || 14;
        const maxW = col.maxWch || 40;
        return Math.min(maxW, Math.max(minW, maxLen));
    });

    const columnGroups = spec.columnGroups || [];
    const groupRowNum = rows.length + 1;
    const headerRowNum = groupRowNum + 1;
    const groupCells = [];
    const groupedColumns = new Set();
    for (const { title, startColumn, endColumn } of columnGroups) {
        mergeRanges.push(`${encodeExcelCol(startColumn)}${groupRowNum}:${encodeExcelCol(endColumn)}${groupRowNum}`);
        for (let col = startColumn; col <= endColumn; col++) {
            groupedColumns.add(col);
            groupCells[col] = { value: col === startColumn ? title : '', style: 'tableHeaderCenter', type: 'string' };
        }
    }
    const headerCells = spec.tableColumns.map((col, c) => {
        const baseStyle = col.headerStyle || 'tableHeaderCenter';
        const needsWrap = String(col.title || '').length > colWidths[c] - 5;
        const cell = {
            value: col.title,
            style: needsWrap && baseStyle === 'tableHeaderCenter' ? 'tableHeaderCenterWrap' : baseStyle,
            type: 'string'
        };
        if (spec.mergeStandaloneHeaders && !groupedColumns.has(c)) {
            const letter = encodeExcelCol(c);
            groupCells[c] = cell;
            mergeRanges.push(`${letter}${groupRowNum}:${letter}${headerRowNum}`);
            return { value: '', style: cell.style };
        }
        return cell;
    });
    rows.push({ height: groupCells.length ? 22 : 10, cells: groupCells });
    rows.push({ height: 34, cells: headerCells });

    // Data Rows
    const startDataRowIdx = rows.length;
    spec.dataRows.forEach(rowCells => {
        const longestText = rowCells.reduce((maxLen, cell) => {
            if (cell?.style?.startsWith('dataName') || cell?.style?.startsWith('dataLeft')) {
                return Math.max(maxLen, String(cell?.value ?? '').length);
            }
            return maxLen;
        }, 0);
        const height = longestText > 34 ? 30 : 22;
        rows.push({ height, cells: rowCells });
    });

    return {
        rows,
        mergeRanges,
        colWidths,
        headerRowNum,
        startDataRowIdx,
        lastColLetter,
        hasDataRows: spec.dataRows.length > 0
    };
}

/**
 * Packages a single- or multi-sheet styled .xlsx report via fflate, falling back to SheetJS if fflate is unavailable.
 */
function buildStyledReportWorkbookBytes(specsInput, { snapshot = false } = {}) {
    const rawSpecs = (Array.isArray(specsInput) ? specsInput : [specsInput]).filter(Boolean);
    const usedSheetNames = new Set();
    const sheetSpecs = rawSpecs.map(rawSpec => {
        let spec = rawSpec;
        if (snapshot) {
            const visibleColumns = rawSpec.tableColumns.flatMap((column, index) =>
                ['Passing Score', 'Status'].includes(column.title) ? [] : [index]);
            spec = {
                ...rawSpec,
                tableColumns: visibleColumns.map(index => rawSpec.tableColumns[index]),
                dataRows: rawSpec.dataRows.map(row => visibleColumns.map(index => row[index]))
            };
        }
        return {
            spec,
            safeSheetName: allocateExcelSheetName(spec.sheetName || 'Report', usedSheetNames),
            layout: prepareReportSheetLayout(spec)
        };
    });
    if (snapshot) {
        for (const { layout } of sheetSpecs) {
            for (const row of layout.rows) {
                row.cells = row.cells.map(cell => cell?.formula ? { ...cell, formula: undefined } : cell);
            }
        }
    }

    const fflateApi = (typeof fflate !== 'undefined' && fflate && typeof fflate.zipSync === 'function')
        ? fflate
        : null;

    if (!fflateApi) {
        const wb = XLSX.utils.book_new();
        sheetSpecs.forEach(({ safeSheetName, spec, layout }) => {
            const aoa = layout.rows.map(row => row.cells.map(cell => (cell ? cell.value : '')));
            const ws = XLSX.utils.aoa_to_sheet(aoa);
            layout.rows.forEach((row, rIdx) => {
                row.cells.forEach((cell, cIdx) => {
                    if (!cell?.formula) return;
                    const addr = XLSX.utils.encode_cell({ r: rIdx, c: cIdx });
                    if (ws[addr]) ws[addr].f = cell.formula;
                });
            });
            for (let i = 0; i < spec.dataRows.length; i++) {
                const addr = XLSX.utils.encode_cell({ r: layout.startDataRowIdx + i, c: 1 });
                if (ws[addr]) {
                    ws[addr].t = 's';
                    ws[addr].z = '@';
                    ws[addr].v = String(spec.dataRows[i][1]?.value ?? '-');
                }
            }
            ws['!cols'] = layout.colWidths.map(wch => ({ wch }));
            if (typeof XLSX.utils.decode_range === 'function') {
                ws['!merges'] = layout.mergeRanges.map(ref => XLSX.utils.decode_range(ref));
            }
            XLSX.utils.book_append_sheet(wb, ws, safeSheetName);
        });
        return new Uint8Array(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
    }

    const { xml: stylesXml, styleMap } = buildReportStylesRegistry();
    const toUtf8 = str => (typeof TextEncoder !== 'undefined'
        ? new TextEncoder().encode(str)
        : fflateApi.strToU8(str));

    const sharedStrings = [];
    const sharedStringIndex = new Map();
    let sharedStringRefCount = 0;
    const internString = str => {
        sharedStringRefCount += 1;
        if (sharedStringIndex.has(str)) return sharedStringIndex.get(str);
        const idx = sharedStrings.length;
        sharedStrings.push(str);
        sharedStringIndex.set(str, idx);
        return idx;
    };

    const zipEntries = {
        'xl/styles.xml': toUtf8(stylesXml)
    };
    const contentTypeOverrides = [
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
        '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>'
    ];
    const sheetTagsXml = [];
    const workbookRelTagsXml = [];

    sheetSpecs.forEach((entry, idx) => {
        const sheetNum = idx + 1;
        const { layout, safeSheetName, spec } = entry;
        const colSpan = layout.colWidths.length;
        const colsXml = layout.colWidths
            .map((w, cIdx) => `<col min="${cIdx + 1}" max="${cIdx + 1}" width="${w}" customWidth="1"/>`)
            .join('');
        const rowsXml = layout.rows.map((row, rIdx) => {
            const rowNum = rIdx + 1;
            const spansAttr = row.cells.length > 0 ? ` spans="1:${colSpan}"` : '';
            const cellsXml = row.cells.map((cell, cIdx) => serializeSheetCellXml(rowNum, cIdx, cell, styleMap, internString)).join('');
            return `<row r="${rowNum}"${spansAttr} ht="${row.height}" customHeight="1">${cellsXml}</row>`;
        }).join('');

        const lastDataRowNum = layout.rows.length;
        const dimensionXml = `<dimension ref="A1:${layout.lastColLetter}${lastDataRowNum}"/>`;
        const autoFilterXml = layout.hasDataRows && !spec.mergeStandaloneHeaders
            ? `<autoFilter ref="A${layout.headerRowNum}:${layout.lastColLetter}${lastDataRowNum}"/>`
            : '';
        const mergesXml = layout.mergeRanges.length > 0
            ? `<mergeCells count="${layout.mergeRanges.length}">${layout.mergeRanges.map(ref => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>`
            : '';

        // Strict OOXML CT_Worksheet sequence without frozen panes so both summary card and data table scroll freely together
        const sheetXml =
            `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
            `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
            `<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>` +
            dimensionXml +
            `<sheetViews><sheetView${idx === 0 ? ' tabSelected="1"' : ''} workbookViewId="0"/></sheetViews>` +
            `<sheetFormatPr defaultRowHeight="20"/>` +
            `<cols>${colsXml}</cols>` +
            `<sheetData>${rowsXml}</sheetData>` +
            autoFilterXml +
            mergesXml +
            `<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>` +
            `<pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/>` +
            `</worksheet>`;

        zipEntries[`xl/worksheets/sheet${sheetNum}.xml`] = toUtf8(sheetXml);
        contentTypeOverrides.push(
            `<Override PartName="/xl/worksheets/sheet${sheetNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
        );
        sheetTagsXml.push(`<sheet name="${escapeXmlText(safeSheetName)}" sheetId="${sheetNum}" r:id="rId${sheetNum}"/>`);
        workbookRelTagsXml.push(
            `<Relationship Id="rId${sheetNum}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${sheetNum}.xml"/>`
        );
    });

    zipEntries['xl/sharedStrings.xml'] = toUtf8(buildSharedStringsXml(sharedStrings, sharedStringRefCount));

    const stylesRelId = `rId${sheetSpecs.length + 1}`;
    const sharedStringsRelId = `rId${sheetSpecs.length + 2}`;
    workbookRelTagsXml.push(
        `<Relationship Id="${stylesRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
        `<Relationship Id="${sharedStringsRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>`
    );

    const contentTypesXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        contentTypeOverrides.join('') +
        `</Types>`;

    const relsXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
        `</Relationships>`;

    const workbookXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        `<bookViews><workbookView xWindow="0" yWindow="0" windowWidth="24000" windowHeight="14000"/></bookViews>` +
        `<sheets>${sheetTagsXml.join('')}</sheets>` +
        `<calcPr calcId="191029" fullCalcOnLoad="1"/>` +
        `</workbook>`;

    const workbookRelsXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        workbookRelTagsXml.join('') +
        `</Relationships>`;

    zipEntries['[Content_Types].xml'] = toUtf8(contentTypesXml);
    zipEntries['_rels/.rels'] = toUtf8(relsXml);
    zipEntries['xl/workbook.xml'] = toUtf8(workbookXml);
    zipEntries['xl/_rels/workbook.xml.rels'] = toUtf8(workbookRelsXml);

    return fflateApi.zipSync(zipEntries);
}

function downloadWorkbookBytes(bytes, fileName) {
    const blob = bytes instanceof Blob
        ? bytes
        : new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function buildParticipantLeadingCells(item, rowIndex, rankFormula = null) {
    const isAlt = rowIndex % 2 === 1;
    const rankNum = item.rankNumber;
    let rankStyle = isAlt ? 'rankRegularAlt' : 'rankRegular';
    if (rankNum === null) {
        rankStyle = isAlt ? 'dataMutedAlt' : 'dataMuted';
    } else if (rankNum === 1) {
        rankStyle = 'rankGold';
    } else if (rankNum === 2) {
        rankStyle = 'rankSilver';
    } else if (rankNum === 3) {
        rankStyle = 'rankBronze';
    }

    const milRank = item.rank || '-';
    const batch = getParticipantBatch(item) || '-';
    const unit = item.unit || '-';
    return [
        { value: rankNum !== null ? rankNum : '-', style: rankStyle, ...(rankFormula ? { formula: rankFormula } : {}) },
        { value: String(item.nrp || '-'), style: isAlt ? 'dataIdAlt' : 'dataId', type: 'string' },
        { value: milRank, style: milRank === '-' ? (isAlt ? 'dataMutedAlt' : 'dataMuted') : (isAlt ? 'dataCenterAlt' : 'dataCenter'), type: 'string' },
        { value: item.name, style: isAlt ? 'dataNameAlt' : 'dataName', type: 'string' },
        { value: batch, style: batch === '-' ? (isAlt ? 'dataMutedAlt' : 'dataMuted') : (isAlt ? 'dataCenterAlt' : 'dataCenter'), type: 'string' },
        { value: unit, style: isAlt ? 'dataLeftAlt' : 'dataLeft', type: 'string' }
    ];
}

function buildStatusCellSpec(status, formula = null) {
    if (status === 'Passed') return { value: 'Passed', style: 'statusPassed', type: 'string', ...(formula ? { formula } : {}) };
    if (status === 'Failed') return { value: 'Failed', style: 'statusFailed', type: 'string', ...(formula ? { formula } : {}) };
    if (status === 'Graded') return { value: 'Graded', style: 'statusPending', type: 'string', ...(formula ? { formula } : {}) };
    return { value: status || 'Pending', style: 'statusPending', type: 'string', ...(formula ? { formula } : {}) };
}

function buildScoreCellSpec(isGraded, value, isPassed, isAlt, useSubStyle = false, formula = null) {
    if (!isGraded) {
        return { value: '-', style: isAlt ? 'dataMutedAlt' : 'dataMuted', type: 'string', ...(formula ? { formula } : {}) };
    }
    const style = isPassed !== false
        ? (useSubStyle ? 'subScorePass' : 'scorePass')
        : (useSubStyle ? 'subScoreFail' : 'scoreFail');
    return { value, style, type: 'number', ...(formula ? { formula } : {}) };
}

function buildSingleExamSheetSpec(exam, filters, sheetNameOverride = 'Leaderboard Report') {
    const rankedList = filterRankedListForExport(computeRankedList(exam), filters);
    if (rankedList.length === 0) return null;

    const gradedList = rankedList.filter(r => r.isGraded);
    const passFailList = gradedList.filter(r => r.isPassed !== null);
    const scores = gradedList.map(r => r.finalScore);
    const passedCount = passFailList.filter(r => r.isPassed === true).length;
    const failedCount = passFailList.filter(r => r.isPassed === false).length;
    const passingScore = getExamPassingScore(exam);
    const hasPassing = passingScore !== null && passingScore !== undefined && !isNaN(passingScore);
    const avgScore = gradedList.length > 0
        ? (scores.reduce((acc, s) => acc + s, 0) / gradedList.length).toFixed(2)
        : '0.00';
    const highestScore = gradedList.length > 0 ? Math.max(...scores).toFixed(2) : '0.00';

    const mode = getExamScoringMode(exam);
    const isDirectMode = mode === 'direct';
    const isEntryTest = isCategoryScoringMode(mode);
    const isCatDirect = isEntryTest && getCategoryInputMode(exam) === 'direct';
    const categories = isEntryTest ? (exam.categories || []) : [];

    // Keep core fields (Exam Title, Scoring Mode, Total Questions, Passing Score) within rows 2-5 for disk parser compatibility
    const modeLabel = isDirectMode
        ? 'Direct Score'
        : (isEntryTest
            ? (isCatDirect ? 'Multi-Category (Direct Score)' : 'Multi-Category (Question-Based)')
            : 'Questions (Correct / Wrong)');
    const summaryEntries = [
        ['Exam Title', exam.title],
        ['Scoring Mode', modeLabel]
    ];
    let totalQuestionsRowNum = null;
    if (!isDirectMode && !isCatDirect) {
        totalQuestionsRowNum = 2 + summaryEntries.length;
        summaryEntries.push(['Total Questions', exam.questionCount]);
    }
    const passingRowNum = 2 + summaryEntries.length;
    summaryEntries.push(['Passing Score', hasPassing ? passingScore : 'None (Optional)', 'summaryValueAccent']);
    if (isEntryTest && !isCatDirect) {
        summaryEntries.push(['Total Minimum Correct (sum of category minimums)', getExamMinimumTotalCorrect(exam)]);
    }
    if (mode === 'englishTest') {
        summaryEntries.push(['Scoring Guide', 'TOEIC L&R - CEFR']);
    } else if (isEntryTest) {
        summaryEntries.push(['Category Pass Rule', isStrictCategoryPass(exam) ? 'Configured Category Thresholds' : 'Overall Score Only']);
    }
    const scopeLabel = formatExamScopeLabel(exam);
    if (scopeLabel) {
        summaryEntries.push(['Exam Target Scope', scopeLabel]);
    }
    summaryEntries.push(['Batch Filter', filters.batchFilter === 'all' ? 'All Batches' : (filters.batchFilter === '__unassigned__' ? 'Unassigned Batch' : filters.batchFilter)]);
    summaryEntries.push(['Unit Filter', filters.unitFilter === 'all' ? 'All Units' : filters.unitFilter]);
    if (filters.searchQuery) {
        summaryEntries.push(['Search Filter', filters.searchQuery]);
    }

    const totalParticipantsIdx = summaryEntries.length;
    summaryEntries.push(['Total Participants', rankedList.length]);
    summaryEntries.push(['Evaluated Count', gradedList.length]);
    summaryEntries.push(['Passed Count', passedCount, 'summaryValuePass']);
    summaryEntries.push(['Failed Count', failedCount, 'summaryValueFail']);
    summaryEntries.push(['Class Average', Number(avgScore), 'summaryValueMetric']);
    summaryEntries.push(['Highest Score', Number(highestScore), 'summaryValueMetric']);
    summaryEntries.push(['Export Timestamp', new Date().toLocaleString('en-US')]);

    const leadingCount = makeReportLeadingColumns().length;
    const { firstDataRow, lastDataRow } = computeSheetCoordinates(summaryEntries.length, rankedList.length);
    const categoryCount = categories.length;
    const scoreCol = isDirectMode
        ? encodeExcelCol(leadingCount)
        : encodeExcelCol(leadingCount + (isEntryTest ? (isCatDirect ? categoryCount : categoryCount + 2) : 3));
    const passingCol = encodeExcelCol(XLSX.utils.decode_col(scoreCol) + 1);
    const statusCol = encodeExcelCol(XLSX.utils.decode_col(scoreCol) + 2);

    summaryEntries[totalParticipantsIdx][4] = `COUNTA(D${firstDataRow}:D${lastDataRow})`;
    summaryEntries[totalParticipantsIdx + 1][4] = `COUNT(${scoreCol}${firstDataRow}:${scoreCol}${lastDataRow})`;
    summaryEntries[totalParticipantsIdx + 2][4] = `COUNTIF(${statusCol}${firstDataRow}:${statusCol}${lastDataRow},"Passed")`;
    summaryEntries[totalParticipantsIdx + 3][4] = `COUNTIF(${statusCol}${firstDataRow}:${statusCol}${lastDataRow},"Failed")`;
    summaryEntries[totalParticipantsIdx + 4][4] = `IF(COUNT(${scoreCol}${firstDataRow}:${scoreCol}${lastDataRow})>0,ROUND(AVERAGE(${scoreCol}${firstDataRow}:${scoreCol}${lastDataRow}),2),0)`;
    summaryEntries[totalParticipantsIdx + 5][4] = `IF(COUNT(${scoreCol}${firstDataRow}:${scoreCol}${lastDataRow})>0,ROUND(MAX(${scoreCol}${firstDataRow}:${scoreCol}${lastDataRow}),2),0)`;

    const modeColumns = isDirectMode
        ? []
        : (isCatDirect
            ? categories.map(category => ({
                title: `${formatCategoryName(category.name)}${mode !== 'englishTest' && Number.isFinite(category.passingScore) ? ` (Pass ${category.passingScore})` : ''}`,
                headerStyle: 'tableHeaderCenter',
                minWch: 20,
                maxWch: 26
            }))
            : (isEntryTest
                ? [
                    ...categories.map(category => ({
                        title: `${formatCategoryName(category.name)} (${category.minCorrect}/${category.totalQuestions})`,
                        headerStyle: 'tableHeaderCenter',
                        minWch: 20,
                        maxWch: 26
                    })),
                    { title: 'Total Correct', headerStyle: 'tableHeaderCenter', minWch: 17, maxWch: 18 },
                    { title: 'Total Questions', headerStyle: 'tableHeaderCenter', minWch: 21, maxWch: 22 }
                ]
                : [
                    { title: 'Correct Answers', headerStyle: 'tableHeaderCenter', minWch: 21, maxWch: 22 },
                    { title: 'Wrong Answers', headerStyle: 'tableHeaderCenter', minWch: 20, maxWch: 21 },
                    { title: 'Total Questions', headerStyle: 'tableHeaderCenter', minWch: 21, maxWch: 22 }
                ]));
    const tailColumns = [
        { title: mode === 'englishTest' ? 'Total L & R' : 'Final Score', headerStyle: 'tableHeaderCenter', minWch: 25, maxWch: 26 },
        { title: 'Passing Score', headerStyle: 'tableHeaderCenter', minWch: 19, maxWch: 20 },
        { title: 'Status', headerStyle: 'tableHeaderCenter', minWch: 15, maxWch: 16 },
        ...(['entryTest', 'englishTest'].includes(mode) ? [{ title: 'Score Note', headerStyle: 'tableHeaderCenter', minWch: 25, maxWch: 65 }] : [])
    ];
    const tableColumns = [...makeReportLeadingColumns(), ...modeColumns, ...tailColumns];

    const dataRows = rankedList.map((item, rowIdx) => {
        const r = firstDataRow + rowIdx;
        const isAlt = rowIdx % 2 === 1;
        const centerStyle = isAlt ? 'dataCenterAlt' : 'dataCenter';
        const mutedStyle = isAlt ? 'dataMutedAlt' : 'dataMuted';
        const rankFormula = null;
        const categoryStartCol = encodeExcelCol(leadingCount);
        const categoryEndCol = encodeExcelCol(leadingCount + categoryCount - 1);
        const categoryRange = `${categoryStartCol}${r}:${categoryEndCol}${r}`;
        const strictPass = isStrictCategoryPass(exam);
        const categoryPassChecks = categories.flatMap((category, index) => {
            const threshold = isCatDirect ? category.passingScore : category.minCorrect;
            return Number.isFinite(threshold) ? [`${encodeExcelCol(leadingCount + index)}${r}>=${threshold}`] : [];
        });
        const entryTestTotalCorrectCol = encodeExcelCol(leadingCount + categoryCount);
        const entryTestTotalQCol = encodeExcelCol(leadingCount + categoryCount + 1);
        const qCorrectCol = encodeExcelCol(leadingCount);
        const qTotalQCol = encodeExcelCol(leadingCount + 2);
        const entryTestStatusFormula = categoryCount > 0
            ? (!hasPassing
                ? `IF(COUNT(${categoryRange})=${categoryCount},"Graded","Pending")`
                : (isCatDirect
                    ? (strictPass
                        ? `IF(COUNT(${categoryRange})=${categoryCount},IF(AND(${[`${scoreCol}${r}>=${passingCol}${r}`, ...categoryPassChecks].join(',')}),"Passed","Failed"),"Pending")`
                        : `IF(COUNT(${categoryRange})=${categoryCount},IF(${scoreCol}${r}>=${passingCol}${r},"Passed","Failed"),"Pending")`)
                    : (!strictPass
                        ? `IF(COUNT(${categoryRange})=${categoryCount},IF(${scoreCol}${r}>=${passingCol}${r},"Passed","Failed"),"Pending")`
                        : `IF(COUNT(${categoryRange})=${categoryCount},IF(AND(SUM(${categoryRange})>=${getExamMinimumTotalCorrect(exam)},${categoryPassChecks.join(',')}),"Passed","Failed"),"Pending")`))
            )
            : '"Pending"';
        const statusFormula = isEntryTest
            ? entryTestStatusFormula
            : (hasPassing
                ? `IF(ISNUMBER(${scoreCol}${r}),IF(${scoreCol}${r}>=${passingCol}${r},"Passed","Failed"),"Pending")`
                : `IF(ISNUMBER(${scoreCol}${r}),"Graded","Pending")`);
        const passingFormula = `$B$${passingRowNum}`;

        const questionCells = isDirectMode
            ? []
            : (isCatDirect
                ? categories.map(category => {
                    const value = item.categoryCorrectCounts?.[category.id];
                    return value === null || value === undefined
                        ? { value: '-', style: mutedStyle, type: 'string' }
                        : { value, style: centerStyle, type: 'number' };
                })
                : (isEntryTest
                    ? [
                        ...categories.map(category => {
                            const value = item.categoryCorrectCounts?.[category.id];
                            return value === null || value === undefined
                                ? { value: '-', style: mutedStyle, type: 'string' }
                                : { value, style: centerStyle, type: 'number' };
                        }),
                        {
                            value: item.correctCount,
                            style: item.categoryCorrectCounts && Object.values(item.categoryCorrectCounts).some(value => value !== null) ? centerStyle : mutedStyle,
                            type: 'number',
                            formula: categoryCount > 0 ? `IF(COUNT(${categoryRange})>0,SUM(${categoryRange}),"-")` : '"-"'
                        },
                        { value: exam.questionCount, style: centerStyle, type: 'number', formula: `$B$${totalQuestionsRowNum}` }
                    ]
                    : [
                        item.isGraded ? { value: item.correctCount, style: centerStyle, type: 'number' } : { value: '-', style: mutedStyle, type: 'string' },
                        item.isGraded
                            ? { value: item.wrongCount, style: centerStyle, type: 'number', formula: `IF(ISNUMBER(${qCorrectCol}${r}),${qTotalQCol}${r}-${qCorrectCol}${r},"-")` }
                            : { value: '-', style: mutedStyle, type: 'string', formula: `IF(ISNUMBER(${qCorrectCol}${r}),${qTotalQCol}${r}-${qCorrectCol}${r},"-")` },
                        { value: exam.questionCount, style: centerStyle, type: 'number', formula: `$B$${totalQuestionsRowNum}` }
                    ]));
        const scoreFormula = isDirectMode
            ? null
            : (isCatDirect
                ? (categoryCount > 0
                    ? `IF(COUNT(${categoryRange})=${categoryCount},ROUND(${mode === 'englishTest' ? 'SUM' : 'AVERAGE'}(${categoryRange}),2),"-")`
                    : '"-"')
                : (isEntryTest
                    ? (categoryCount > 0
                        ? `IF(COUNT(${categoryRange})=${categoryCount},ROUND((${entryTestTotalCorrectCol}${r}/${entryTestTotalQCol}${r})*100,2),"-")`
                        : '"-"')
                    : `IF(ISNUMBER(${qCorrectCol}${r}),ROUND((${qCorrectCol}${r}/${qTotalQCol}${r})*100,2),"-")`));

        return [
            ...buildParticipantLeadingCells(item, rowIdx, rankFormula),
            ...questionCells,
            buildScoreCellSpec(item.isGraded, item.finalScore, item.isPassed, isAlt, false, scoreFormula),
            hasPassing
                ? { value: passingScore, style: 'passingRef', type: 'number', formula: passingFormula }
                : { value: '-', style: isAlt ? 'dataMutedAlt' : 'dataMuted', type: 'string' },
            buildStatusCellSpec(item.status, statusFormula),
            ...(['entryTest', 'englishTest'].includes(mode) ? [{ value: item.scoreNote || '', style: centerStyle, type: 'string' }] : [])
        ];
    });

    return {
        sheetName: sheetNameOverride,
        bannerTitle: `${String(exam.title || 'Exam').toUpperCase()} — ASSESSMENT REPORT`,
        summaryEntries,
        tableColumns,
        ...(isEntryTest && modeColumns.length > 0 ? {
            columnGroups: [{
                title: mode === 'englishTest' ? 'TOEIC Like Test' : (mode === 'entryTest' ? 'Entry Test' : 'Multi-Category'),
                startColumn: leadingCount,
                endColumn: leadingCount + modeColumns.length
            }]
        } : {}),
        dataRows,
        sheetRef: {
            passingRowNum,
            firstDataRow,
            lastDataRow,
            scoreCol,
            statusCol
        }
    };
}

async function exportLeaderboardToExcel() {
    syncRankingCascadeFilters();
    const selectedExamFilter = document.getElementById('rankingExamFilter')?.value || 'all';
    if (selectedExamFilter === 'all') {
        await exportOverallResultsToExcel();
    } else {
        await exportResultsToExcel(selectedExamFilter, false);
    }
}

async function exportOverallResultsToExcel() {
    const rankingExams = appState.exams.filter(includeExamInRanking);
    if (rankingExams.length === 0) {
        showToast('No exams available to export.', 'warning');
        return;
    }
    const filters = getRankingExportFilters();
    const rankedList = filterRankedListForExport(computeOverallRankedList(rankingExams), filters);
    const gradedList = rankedList.filter(r => r.isGraded);
    if (rankedList.length === 0) {
        showToast('No participant data matches the selected filter.', 'warning');
        return;
    }

    const usedSheetNames = new Set(['overall leaderboard']);
    const perExamEntries = rankingExams
        .map(exam => {
            const tabName = allocateExcelSheetName(exam.title || 'Exam', usedSheetNames);
            const spec = buildSingleExamSheetSpec(exam, filters, tabName);
            return spec ? { exam, spec } : null;
        })
        .filter(Boolean);
    const perExamSheetSpecs = perExamEntries.map(entry => entry.spec);
    const examTabRefs = perExamEntries.map(({ exam, spec }) => ({
        exam,
        quoteName: `'${spec.sheetName.replace(/'/g, "''")}'`,
        ...spec.sheetRef
    }));

    const seenIds = new Set();
    const canLinkTabsById = examTabRefs.length === rankingExams.length && rankedList.every(p => {
        const key = String(p.nrp || '').trim();
        if (!key || key === '-' || seenIds.has(key)) return false;
        seenIds.add(key);
        return true;
    });

    const passFailList = gradedList.filter(r => r.isPassed !== null);
    const scores = gradedList.map(r => r.finalScore);
    const passedCount = passFailList.filter(r => r.isPassed === true).length;
    const failedCount = passFailList.filter(r => r.isPassed === false).length;
    const avgScore = gradedList.length > 0
        ? (scores.reduce((acc, s) => acc + s, 0) / gradedList.length).toFixed(2)
        : '0.00';
    const highestScore = gradedList.length > 0 ? Math.max(...scores).toFixed(2) : '0.00';
    const examsWithPass = rankingExams.filter(ex => getExamPassingScore(ex) !== null);
    const avgPassingScore = examsWithPass.length > 0
        ? Number((examsWithPass.reduce((sum, ex) => sum + getExamPassingScore(ex), 0) / examsWithPass.length).toFixed(2))
        : null;
    const examPassingSummary = rankingExams
        .map(ex => {
            const p = getExamPassingScore(ex);
            return `${ex.title}: ${p !== null ? p : 'None'}`;
        })
        .join(' | ');
    const passRefs = examTabRefs.filter(ref => getExamPassingScore(ref.exam) !== null);
    const avgPassingFormula = passRefs.length > 0 && passRefs.length <= 255
        ? `ROUND(AVERAGE(${passRefs.map(ref => `${ref.quoteName}!$B$${ref.passingRowNum}`).join(',')}),2)`
        : null;

    const summaryEntries = [
        ['Scope', `All Exams (${rankingExams.length})`],
        ['Batch Filter', filters.batchFilter === 'all' ? 'All Batches' : (filters.batchFilter === '__unassigned__' ? 'Unassigned Batch' : filters.batchFilter)],
        ['Unit Filter', filters.unitFilter === 'all' ? 'All Units' : filters.unitFilter]
    ];
    if (filters.searchQuery) {
        summaryEntries.push(['Search Filter', filters.searchQuery]);
    }
    summaryEntries.push(
        ['Average Passing Score', avgPassingScore !== null ? avgPassingScore : 'None (Optional)', 'summaryValueAccent', avgPassingScore !== null ? 'number' : 'string', avgPassingFormula],
        ['Exam Passing Scores', examPassingSummary, 'summaryValueAccent', 'string']
    );

    const totalParticipantsIdx = summaryEntries.length;
    summaryEntries.push(['Total Participants', rankedList.length]);
    summaryEntries.push(['Evaluated Count', gradedList.length]);
    summaryEntries.push(['Passed Count', passedCount, 'summaryValuePass']);
    summaryEntries.push(['Failed Count', failedCount, 'summaryValueFail']);
    summaryEntries.push(['Overall Average', Number(avgScore), 'summaryValueMetric']);
    summaryEntries.push(['Highest Average', Number(highestScore), 'summaryValueMetric']);
    summaryEntries.push(['Export Timestamp', new Date().toLocaleString('en-US')]);

    const examsCount = rankingExams.length;
    const tableColumns = makeReportLeadingColumns();
    const leadingCount = tableColumns.length;
    const columnGroups = [];
    const examColumns = rankingExams.map(exam => {
        const mode = getExamScoringMode(exam);
        const categories = isCategoryScoringMode(mode) ? (exam.categories || []) : [];
        const startColumn = tableColumns.length;
        for (const category of categories) {
            tableColumns.push({
                title: formatCategoryName(category.name), headerStyle: 'tableHeaderCenter', minWch: 14, maxWch: 26
            });
        }
        const totalColumn = tableColumns.length;
        tableColumns.push({
            title: categories.length ? (mode === 'englishTest' ? 'Total L & R' : 'Total') : exam.title,
            headerStyle: 'tableHeaderCenter', minWch: 14, maxWch: 34
        });
        if (categories.length) {
            columnGroups.push({
                title: mode === 'englishTest' ? 'TOEIC Like Test' : exam.title,
                startColumn,
                endColumn: totalColumn
            });
        }
        return { exam, categories, totalCol: encodeExcelCol(totalColumn) };
    });
    const avgScoreCol = encodeExcelCol(tableColumns.length);
    const passingCol = encodeExcelCol(tableColumns.length + 2);
    const statusCol = encodeExcelCol(tableColumns.length + 3);
    const { firstDataRow, lastDataRow } = computeSheetCoordinates(summaryEntries.length, rankedList.length);

    summaryEntries[totalParticipantsIdx][4] = `COUNTA(D${firstDataRow}:D${lastDataRow})`;
    summaryEntries[totalParticipantsIdx + 1][4] = `COUNT(${avgScoreCol}${firstDataRow}:${avgScoreCol}${lastDataRow})`;
    summaryEntries[totalParticipantsIdx + 2][4] = `COUNTIF(${statusCol}${firstDataRow}:${statusCol}${lastDataRow},"Passed")`;
    summaryEntries[totalParticipantsIdx + 3][4] = `COUNTIF(${statusCol}${firstDataRow}:${statusCol}${lastDataRow},"Failed")`;
    summaryEntries[totalParticipantsIdx + 4][4] = `IF(COUNT(${avgScoreCol}${firstDataRow}:${avgScoreCol}${lastDataRow})>0,ROUND(AVERAGE(${avgScoreCol}${firstDataRow}:${avgScoreCol}${lastDataRow}),2),0)`;
    summaryEntries[totalParticipantsIdx + 5][4] = `IF(COUNT(${avgScoreCol}${firstDataRow}:${avgScoreCol}${lastDataRow})>0,ROUND(MAX(${avgScoreCol}${firstDataRow}:${avgScoreCol}${lastDataRow}),2),0)`;

    tableColumns.push(
        { title: 'Average', headerStyle: 'tableHeaderCenter', minWch: 14, maxWch: 20 },
        { title: 'Exams Graded', headerStyle: 'tableHeaderCenter', minWch: 18, maxWch: 19 },
        { title: 'Passing Score', headerStyle: 'tableHeaderCenter', minWch: 19, maxWch: 20 },
        { title: 'Status', headerStyle: 'tableHeaderCenter', minWch: 15, maxWch: 16 }
    );

    const dataRows = rankedList.map((item, rowIdx) => {
        const r = firstDataRow + rowIdx;
        const isAlt = rowIdx % 2 === 1;
        const examTotals = examColumns.map(({ totalCol }) => `${totalCol}${r}`).join(',');
        const applicableCount = Math.max(0, item.applicableExamCount ?? examsCount);
        const rankFormula = null;
        const examsGradedFormula = `COUNT(${examTotals})&" / ${applicableCount}"`;
        const avgFormula = applicableCount > 0
            ? `IF(COUNT(${examTotals})>0,ROUND(SUM(${examTotals})/${applicableCount},2),"-")`
            : '"-"';
        const statusFormula = item.passingScore !== null && item.passingScore !== undefined
            ? `IF(ISNUMBER(${avgScoreCol}${r}),IF(${avgScoreCol}${r}>=${passingCol}${r},"Passed","Failed"),"Pending")`
            : `IF(ISNUMBER(${avgScoreCol}${r}),"Graded","Pending")`;

        const examScoreCells = examColumns.flatMap(({ exam, categories }) => {
            const res = item.perExamScores[exam.id];
            const exRef = examTabRefs.find(ref => ref.exam.id === exam.id);
            const linkToColumn = col => canLinkTabsById && exRef
                ? `IFERROR(INDEX(${exRef.quoteName}!$${col}$${exRef.firstDataRow}:$${col}$${exRef.lastDataRow},MATCH(B${r},${exRef.quoteName}!$B$${exRef.firstDataRow}:$B$${exRef.lastDataRow},0)),"-")`
                : null;
            const categoryCells = categories.map((category, categoryIndex) => {
                const value = res?.categoryCorrectCounts?.[category.id];
                return buildScoreCellSpec(Number.isFinite(value), value, null, isAlt, true,
                    linkToColumn(encodeExcelCol(leadingCount + categoryIndex)));
            });
            const totalCell = buildScoreCellSpec(
                Boolean(res?.isGraded),
                res ? res.finalScore : '-',
                res ? res.isPassed : null,
                isAlt,
                true,
                linkToColumn(exRef?.scoreCol)
            );
            return [...categoryCells, totalCell];
        });
        return [
            ...buildParticipantLeadingCells(item, rowIdx, rankFormula),
            ...examScoreCells,
            buildScoreCellSpec(item.isGraded, item.finalScore, item.isPassed, isAlt, false, avgFormula),
            { value: item.detailText, style: isAlt ? 'dataTextCenterAlt' : 'dataTextCenter', type: 'string', formula: examsGradedFormula },
            item.passingScore !== null && item.passingScore !== undefined
                ? { value: item.passingScore, style: 'passingRef', type: 'number', ...(avgPassingFormula ? { formula: avgPassingFormula } : {}) }
                : { value: '-', style: isAlt ? 'dataMutedAlt' : 'dataMuted', type: 'string' },
            buildStatusCellSpec(item.status, statusFormula)
        ];
    });

    const overallSheetSpec = {
        sheetName: 'Overall Leaderboard',
        bannerTitle: 'PRELIMINARY ASSESSMENT — OVERALL ASSESSMENT REPORT',
        summaryEntries,
        tableColumns,
        columnGroups,
        mergeStandaloneHeaders: true,
        dataRows
    };

    const slugParts = [];
    if (filters.batchFilter !== 'all') {
        slugParts.push(sanitizeExportSlug(filters.batchFilter === '__unassigned__' ? 'Unassigned' : filters.batchFilter, 'Batch'));
    }
    if (filters.unitFilter !== 'all') {
        slugParts.push(sanitizeExportSlug(filters.unitFilter, 'Unit'));
    }
    const fileName = slugParts.length === 0
        ? 'Overall_Assessment_Report.xlsx'
        : `Overall_Assessment_Report_${slugParts.join('_')}.xlsx`;

    const excelData = buildStyledReportWorkbookBytes([overallSheetSpec, ...perExamSheetSpecs], { snapshot: true });
    downloadWorkbookBytes(excelData, fileName);
    showToast(`Excel report ${fileName} downloaded.`, 'success');
}

async function exportResultsToExcel(targetExamId, silent = false) {
    const exam = targetExamId
        ? appState.exams.find(e => e.id === targetExamId)
        : getActiveExam();
    if (!exam) {
        if (!silent) showToast('Create or select an exam before exporting results.', 'warning');
        return;
    }

    const filters = silent ? { batchFilter: 'all', unitFilter: 'all', searchQuery: '' } : getRankingExportFilters();
    const isUnfiltered = filters.batchFilter === 'all' && filters.unitFilter === 'all' && !filters.searchQuery;
    const examSheetSpec = buildSingleExamSheetSpec(exam, filters, 'Leaderboard Report');

    if (!examSheetSpec) {
        if (!silent) showToast('No participant data matches the selected filter.', 'warning');
        return;
    }

    const examFolderName = exam.folderName || createExamFolderName(exam.title);
    const examFolderLeaf = examFolderName.split('/').pop() || examFolderName;
    const serverReportFileName = `hasil_ujian_${examFolderLeaf.replace(/\s+/g, '_')}.xlsx`;
    const examSlug = sanitizeExportSlug(exam.title, 'Exam');
    const slugParts = [];
    if (filters.batchFilter !== 'all') {
        slugParts.push(sanitizeExportSlug(filters.batchFilter === '__unassigned__' ? 'Unassigned' : filters.batchFilter, 'Batch'));
    }
    if (filters.unitFilter !== 'all') {
        slugParts.push(sanitizeExportSlug(filters.unitFilter, 'Unit'));
    }
    const downloadFileName = slugParts.length === 0
        ? `${examSlug}_Assessment_Report.xlsx`
        : `${examSlug}_${slugParts.join('_')}_Assessment_Report.xlsx`;

    const excelData = buildStyledReportWorkbookBytes(examSheetSpec, { snapshot: !silent });
    const excelBlob = new Blob([excelData], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });

    if (usesLocalWorkbookServer()) {
        if (isUnfiltered) {
            const params = new URLSearchParams({ folderName: examFolderName, fileName: serverReportFileName });
            try {
                const response = await authFetch(`/api/exam-results?${params}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
                    body: excelBlob
                });
                const result = await response.json();
                if (!response.ok) throw new Error(result.error || 'Failed to save Excel report.');
            } catch (error) {
                console.error('Unable to save the exam report using the local server:', error);
                if (!silent) showToast(`Failed to save Excel backup: ${error.message}`, 'error');
            }
        }
        if (!silent) {
            downloadWorkbookBytes(excelBlob, downloadFileName);
            showToast(`Excel report ${downloadFileName} downloaded.`, 'success');
        }
        return;
    }

    if (usesCloudBlobServer() && !silent) {
        downloadWorkbookBytes(excelBlob, downloadFileName);
        if (isUnfiltered) {
            const params = new URLSearchParams({ folderName: examFolderName, fileName: serverReportFileName });
            authFetch(`/api/exam-results?${params}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
                body: excelBlob
            }).catch(err => {
                console.warn('Background cloud report upload failed:', err);
            });
        }
        showToast(`Excel report ${downloadFileName} downloaded.`, 'success');
        return;
    }

    const rootDir = await ensureExamRootDirectoryHandle();
    if (rootDir && isUnfiltered) {
        try {
            const examDirectory = await ensureNestedExamDirectoryHandle(rootDir, examFolderName, true);
            const fileHandle = await examDirectory.getFileHandle(serverReportFileName, { create: true });
            const writable = await fileHandle.createWritable();
            await writable.write(excelBlob);
            await writable.close();
            if (!silent) {
                downloadWorkbookBytes(excelBlob, downloadFileName);
                showToast(`Excel report ${downloadFileName} downloaded & saved to folder.`, 'success');
            }
            return;
        } catch (error) {
            console.warn('Direct folder export unavailable, falling back to browser download:', error);
        }
    }

    if (!silent) {
        downloadWorkbookBytes(excelBlob, downloadFileName);
        showToast(`Excel report ${downloadFileName} downloaded.`, 'success');
    }
}

// =========================================================================
// 9. MODAL CONTROLLERS
// =========================================================================
function setupModalListeners() {
    const examForm = document.getElementById('examForm');
    if (examForm && examForm.dataset.bound !== '1') {
        examForm.dataset.bound = '1';
        examForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const editId = document.getElementById('editExamId').value;
            const title = document.getElementById('examTitleInput').value.trim();
            const scopeConfig = readExamTargetScopeFromForm();
            if (!scopeConfig) return;
            const { targetBatches, targetUnits } = scopeConfig;
            const isBatch1Exam = isBatch1OnlyScope(targetBatches);

            const selectedMode = document.querySelector('input[name="examScoringMode"]:checked')?.value;
            const scoringMode = selectedMode === 'category' ? getModalCategoryPreset() : (selectedMode === 'direct' ? 'direct' : 'questions');
            const isCatMode = isCategoryScoringMode(scoringMode);
            const categoryInputMode = isCatMode ? getSelectedModalCategoryInputMode() : 'questions';
            const requireAllCategoriesPass = isCatMode && getSelectedModalStrictPassRule();
            const entryTestConfig = isCatMode ? readEntryTestCategoriesFromForm(categoryInputMode, requireAllCategoriesPass, true) : null;
            if (isCatMode && !entryTestConfig) return;
            const questionCount = scoringMode === 'questions'
                ? Math.min(500, Math.max(1, parseInt(document.getElementById('examQuestionCountInput').value, 10) || 44))
                : (entryTestConfig && categoryInputMode !== 'direct' ? entryTestConfig.totalQuestionCount : null);
            let minCorrect = null;
            if (scoringMode === 'questions') {
                const rawMinStr = (document.getElementById('examMinCorrectInput').value || '').trim();
                if (rawMinStr === '') {
                    minCorrect = null;
                } else {
                    const rawMin = parseInt(rawMinStr, 10);
                    if (!Number.isInteger(rawMin) || rawMin < 0 || rawMin > questionCount) {
                        showToast(`Minimum correct must be between 0 and ${questionCount}.`, 'warning');
                        document.getElementById('examMinCorrectInput')?.focus();
                        return;
                    }
                    minCorrect = rawMin;
                }
            }
            const rawPassingStr = (document.getElementById('examPassingScoreInput').value || '').trim();
            const rawPassing = parseFloat(rawPassingStr);
            let passingScore;
            if (isCatMode && entryTestConfig) {
                passingScore = entryTestConfig.passingScore;
            } else if (scoringMode === 'questions') {
                passingScore = minCorrect === null
                    ? null
                    : (questionCount > 0 ? formatCleanNumber((minCorrect / questionCount) * 100) : 0);
            } else if (rawPassingStr === '') {
                passingScore = null;
            } else if (isNaN(rawPassing) || rawPassing < 0 || rawPassing > 100) {
                showToast('Passing score must be between 0 and 100.', 'warning');
                document.getElementById('examPassingScoreInput')?.focus();
                return;
            } else {
                passingScore = Math.min(100, Math.max(0, formatCleanNumber(rawPassing)));
            }
            const categories = entryTestConfig ? entryTestConfig.categories : undefined;
            const overallPassingCorrect = entryTestConfig && categoryInputMode !== 'direct' ? entryTestConfig.overallPassingCorrect : undefined;

            if (!title) return;

            const duplicateMsg = findDuplicateExamTitleConflictClient({
                id: editId || '',
                title,
                targetBatches,
                targetUnits
            }, editId || '');
            if (duplicateMsg) {
                showToast(duplicateMsg, 'error');
                document.getElementById('examTitleInput')?.focus();
                return;
            }

            if (editId) {
                const idx = appState.exams.findIndex(ex => ex.id === editId);
                if (idx > -1) {
                    const prevExam = appState.exams[idx];
                    const prevMode = getExamScoringMode(prevExam);
                    const prevQuestionCount = Math.max(1, getExamTotalQuestionCount(prevExam));
                    const oldFolderName = prevExam.folderName || createExamFolderName(prevExam.title);

                    const updatedGrades = JSON.parse(JSON.stringify(appState.grades[editId] || {}));
                    let adjustedCount = 0;
                    let convertedToDirectCount = 0;
                    let convertedToQuestionsCount = 0;
                    let resetForEntryTestCount = 0;

                    const hasExistingScores = Object.values(updatedGrades).some(record => {
                        if (!record) return false;
                        if (isCategoryScoringMode(prevMode)) {
                            return Object.values(record.categoryCorrectCounts || {}).some(value =>
                                value !== null && value !== undefined && value !== ''
                            );
                        }
                        const value = prevMode === 'direct' ? record.directScore : record.correctCount;
                        return value !== null && value !== undefined && value !== '';
                    });
                    const prevCatInputMode = getCategoryInputMode(prevExam);
                    const isSwitchingCategoryFormat = isCategoryScoringMode(prevMode) && isCatMode && prevCatInputMode !== categoryInputMode;
                    if (
                        (isCategoryScoringMode(prevMode) !== isCatMode || isSwitchingCategoryFormat) &&
                        hasExistingScores &&
                        !window.confirm('Changing between category-based formats or single-score modes will clear existing scores because they cannot be mapped to the new format. Continue?')
                    ) {
                        return;
                    }

                    Object.keys(updatedGrades).forEach(pid => {
                        const rec = updatedGrades[pid];
                        if (!rec) return;
                        if (isCatMode) {
                            const priorCounts = (isCategoryScoringMode(prevMode) && prevCatInputMode === categoryInputMode)
                                ? (rec.categoryCorrectCounts || {})
                                : {};
                            rec.categoryCorrectCounts = Object.fromEntries(categories.map(category => {
                                const rawValue = priorCounts[category.id];
                                if (rawValue === null || rawValue === undefined || rawValue === '') {
                                    return [category.id, null];
                                }
                                const parsed = Number(rawValue);
                                if (categoryInputMode === 'direct') {
                                    return [category.id, !isNaN(parsed)
                                        ? Math.max(0, formatCleanNumber(parsed))
                                        : null];
                                }
                                return [category.id, Number.isInteger(parsed)
                                    ? Math.min(category.totalQuestions, Math.max(0, parsed))
                                    : null];
                            }));
                            delete rec.correctCount;
                            delete rec.directScore;
                            if (!isCategoryScoringMode(prevMode) || isSwitchingCategoryFormat) resetForEntryTestCount++;
                            return;
                        }
                        if (isCategoryScoringMode(prevMode)) {
                            delete rec.categoryCorrectCounts;
                            if (scoringMode === 'direct') {
                                rec.directScore = null;
                            } else {
                                rec.correctCount = null;
                            }
                            resetForEntryTestCount++;
                            return;
                        }
                        if (scoringMode === 'direct') {
                            if (prevMode === 'questions') {
                                if (rec.correctCount !== null && rec.correctCount !== undefined && rec.correctCount !== '') {
                                    const correct = Math.min(prevQuestionCount, Math.max(0, parseFloat(rec.correctCount) || 0));
                                    rec.directScore = formatCleanNumber((correct / prevQuestionCount) * 100);
                                    delete rec.correctCount;
                                    convertedToDirectCount++;
                                } else {
                                    delete rec.correctCount;
                                    rec.directScore = null;
                                }
                            }
                        } else {
                            if (prevMode === 'direct') {
                                if (rec.directScore !== null && rec.directScore !== undefined && rec.directScore !== '') {
                                    const score = Math.min(100, Math.max(0, parseFloat(rec.directScore) || 0));
                                    rec.correctCount = Math.min(questionCount, Math.max(0, Math.round((score / 100) * questionCount)));
                                    delete rec.directScore;
                                    convertedToQuestionsCount++;
                                } else {
                                    delete rec.directScore;
                                    rec.correctCount = null;
                                }
                            } else if (rec.correctCount !== null && rec.correctCount !== undefined && rec.correctCount > questionCount) {
                                rec.correctCount = questionCount;
                                adjustedCount++;
                            }
                        }
                    });

                    const updatedExamDraft = {
                        ...prevExam,
                        title,
                        scoringMode,
                        categoryInputMode: isCatMode ? categoryInputMode : undefined,
                        requireAllCategoriesPass: isCatMode ? requireAllCategoriesPass : undefined,
                        questionCount,
                        minCorrect: scoringMode === 'questions' ? minCorrect : undefined,
                        passingScore,
                        targetBatches,
                        targetUnits,
                        categories,
                        overallPassingCorrect
                    };

                    let renameResult;
                    try {
                        await flushExamGradesSave(editId);
                        await examGradesWriteQueue;
                        if (dirtyGradeEntries.get(editId)?.size) {
                            throw new Error('Pending grade changes could not be saved. Please try again.');
                        }
                        renameResult = await renameExamFolder(oldFolderName, updatedExamDraft, updatedGrades);
                    } catch (error) {
                        console.error('Unable to update exam folder:', error);
                        showToast(`Failed to update exam: ${error.message}`, 'error');
                        return;
                    }

                    appState.exams[idx] = renameResult.exam
                        ? { ...updatedExamDraft, ...renameResult.exam, folderName: renameResult.folderName }
                        : { ...updatedExamDraft, folderName: renameResult.folderName };
                    appState.grades[editId] = renameResult.grades || updatedGrades;
                    dirtyGradeEntries.delete(editId);

                    if (renameResult.hasReport && usesLocalWorkbookServer()) {
                        await exportResultsToExcel(editId, true);
                    }

                    if (adjustedCount > 0) {
                        showToast(`Exam updated & ${adjustedCount} scores capped at ${questionCount} questions.`, 'warning');
                    } else if (resetForEntryTestCount > 0) {
                        showToast(`Reset scoring data for ${resetForEntryTestCount} participant(s) to match the new exam mode.`, 'warning');
                    } else if (convertedToDirectCount > 0) {
                        showToast(`Converted ${convertedToDirectCount} scores to 0–100 scale.`, 'success');
                    } else if (convertedToQuestionsCount > 0) {
                        showToast(`Converted ${convertedToQuestionsCount} scores to correct answers (out of ${questionCount} questions).`, 'success');
                    } else {
                        showToast('Exam configuration updated.', 'success');
                    }
                }
            } else {
                const createdAt = new Date().toISOString();
                const newId = 'exam_' + Date.now();
                const newExam = {
                    id: newId,
                    title,
                    scoringMode,
                    categoryInputMode: isCatMode ? categoryInputMode : undefined,
                    requireAllCategoriesPass: isCatMode ? requireAllCategoriesPass : undefined,
                    questionCount,
                    minCorrect: scoringMode === 'questions' ? minCorrect : undefined,
                    passingScore,
                    targetBatches,
                    targetUnits,
                    categories,
                    overallPassingCorrect,
                    createdAt
                };
                let folderName;
                try {
                    folderName = await createExamFolder(newExam);
                    if (!folderName) return;
                } catch (error) {
                    if (error.name === 'AbortError') return;
                    console.error('Unable to create the exam folder:', error);
                    showToast(`Exam was not created: ${error.message}`, 'error');
                    return;
                }
                appState.exams.push({
                    ...newExam,
                    folderName
                });
                appState.activeExamId = newId;
                pendingRankingExamId = newId;
                appState.grades[newId] = {};
                const examTypeLabel = scoringMode === 'direct'
                    ? 'Direct Score'
                    : (isCatMode
                        ? `${categories.length} ${categoryInputMode === 'direct' ? 'Direct' : 'Question-Based'} categories`
                        : `${questionCount} questions`);
                showToast(`Exam "${title}" created (${examTypeLabel}).`, 'success');
            }

            saveState();
            closeExamModal();
            applyExamScopeToGradingFilters(getActiveExam());

            if (!editId && currentActiveTab !== 'grading') {
                await switchTab('grading');
            } else {
                renderAll();
                if (!editId) {
                    updateBrowserRoute('grading', true);
                }
            }
            if (!editId && typeof window.scrollTo === 'function') {
                window.scrollTo({ top: 0, behavior: 'smooth' });
            }
        });
    }

    const participantForm = document.getElementById('participantForm');
    if (participantForm && participantForm.dataset.bound !== '1') {
        participantForm.dataset.bound = '1';
        participantForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!requireParticipantWorkbook()) return;
            const editId = document.getElementById('editParticipantId').value;
            const rank = document.getElementById('pRankInput').value.trim();
            const nrp = document.getElementById('pNrpInput').value.trim();
            const name = document.getElementById('pNameInput').value.trim();
            const existingP = editId ? appState.participants.find(item => item.id === editId) : null;
            const position = document.getElementById('pPositionInput')?.value.trim() ?? (existingP?.position || '');
            const batch = document.getElementById('pBatchInput')?.value.trim() || '';
            const unit = document.getElementById('pUnitInput').value.trim();

            const submitBtn = document.getElementById('participantSubmitBtn');
            if (submitBtn) submitBtn.disabled = true;
            try {
                const ok = await saveSingleParticipantUpsert({
                    previousId: editId || '',
                    rank,
                    nrp,
                    name,
                    position,
                    batch,
                    unit
                });
                if (ok) closeParticipantModal();
            } finally {
                if (submitBtn) submitBtn.disabled = false;
            }
        });
    }
}

async function saveSingleParticipantUpsert({ previousId = '', rank, nrp, name, position = '', batch = '', unit = '' }) {
    if (!requireParticipantWorkbook()) return false;
    if (!name || !rank) {
        showToast('Military Rank and Full Name are required.', 'warning');
        return false;
    }

    const cleanNrp = String(nrp || '').trim();
    const duplicate = cleanNrp
        ? appState.participants.find(p => String(p.nrp || '').trim() === cleanNrp && p.id !== previousId)
        : null;
    if (duplicate) {
        showToast(`Personnel ID ${cleanNrp} is already registered.`, 'warning');
        return false;
    }

    if (usesRealtimeSyncServer()) {
        setSyncUiStatus('saving', 'Saving...');
        markSyncActivity();
        try {
            const response = await authFetch('/api/participants', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'upsert',
                    previousId: previousId || undefined,
                    participant: { rank, nrp, name, position, batch, unit }
                })
            });
            const result = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(result.error || 'Failed to save participant.');
            applyServerParticipantsPayload(result, false);
            lastSuccessfulSyncAt = Date.now();
            setSyncUiStatus('synced');
            broadcastSyncHint({ type: 'participant-upserted' });
            showToast(previousId ? `Updated participant "${name}".` : `Participant "${name}" added.`, 'success');
            return true;
        } catch (error) {
            if (error.message !== 'Authentication required.') {
                setSyncUiStatus('error', error.message);
                showToast(error.message || 'Failed to save participant.', 'error');
            }
            return false;
        }
    }

    if (previousId) {
        const idx = appState.participants.findIndex(p => p.id === previousId);
        if (idx > -1) {
            const oldId = appState.participants[idx].id;
            const newId = cleanNrp
                ? createParticipantId(cleanNrp, (appState.participants[idx].originalOrder || 0) + 1)
                : oldId;
            migrateParticipantGrades(oldId, newId);
            appState.participants[idx] = {
                ...appState.participants[idx],
                id: newId,
                rank,
                nrp: cleanNrp,
                name,
                position,
                batch,
                unit
            };
        }
        appState.participants = sortByRank(appState.participants);
        showToast(`Updated participant "${name}".`, 'success');
    } else {
        appState.participants.push({
            id: createParticipantId(cleanNrp, appState.participants.length + 2),
            rank,
            nrp: cleanNrp,
            name,
            position,
            batch,
            unit,
            originalOrder: appState.participants.length
        });
        appState.participants = sortByRank(appState.participants);
        showToast(`Participant "${name}" added.`, 'success');
    }

    syncClientMasterBatchesFromParticipants();
    saveState();
    renderAll();
    return true;
}

let entryTestCategorySequence = 0;

function createEntryTestCategoryId() {
    entryTestCategorySequence++;
    return `entry_category_${Date.now()}_${entryTestCategorySequence}`;
}

function getModalCategoryPreset() {
    return document.getElementById('examCategoryPreset')?.value || 'entryTest';
}

function getSelectedModalCategoryInputMode() {
    if (getModalCategoryPreset() === 'englishTest') return 'direct';
    const selected = document.querySelector('input[name="categoryInputMode"]:checked')?.value;
    return selected === 'direct' ? 'direct' : 'questions';
}

function getSelectedModalStrictPassRule() {
    const preset = getModalCategoryPreset();
    return preset === 'entryTest' || (preset !== 'englishTest' && document.getElementById('examCategoryPreset')?.dataset.legacyStrict === 'true');
}

function renderEntryTestCategoryRow(category, index, catInputMode = getSelectedModalCategoryInputMode(), isStrict = getSelectedModalStrictPassRule()) {
    const categoryId = String(category.id || createEntryTestCategoryId());
    const categoryName = escapeHtml(formatCategoryName(category.name || `Category ${index + 1}`));
    const isDirect = catInputMode === 'direct';
    const strictRule = Boolean(isStrict);
    const isEnglish = getModalCategoryPreset() === 'englishTest';
    const totalQuestions = Math.max(1, parseInt(category.totalQuestions, 10) || 10);
    const minCorrect = Math.min(totalQuestions, Math.max(0, parseInt(category.minCorrect, 10) || 0));
    const parsedPass = parseFloat(category.passingScore);
    const passingScore = Number.isFinite(parsedPass) ? Math.min(100, Math.max(0, formatCleanNumber(parsedPass))) : '';
    const colsClass = isDirect
        ? (strictRule ? 'sm:grid-cols-2' : 'sm:grid-cols-1')
        : (strictRule ? 'sm:grid-cols-3' : 'sm:grid-cols-2');
    return `<div data-entry-test-category="${escapeHtml(categoryId)}" data-preserved-min-correct="${minCorrect}" data-preserved-passing="${passingScore}" class="rounded-lg border border-slate-200 bg-slate-50/60 p-3 space-y-2">
        <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-semibold text-slate-700">Category ${index + 1}</span>
            ${isEnglish ? '' : '<button type="button" onclick="removeEntryTestCategoryRow(this)" class="px-2 py-1 rounded-md text-[11px] font-semibold text-rose-600 hover:bg-rose-50 transition cursor-pointer">Remove</button>'}
        </div>
        <div class="grid grid-cols-1 ${colsClass} gap-2">
            <div>
                <label class="block text-[11px] font-semibold text-slate-600 mb-1">Category Name</label>
                <input type="text" data-entry-category-name ${isEnglish ? 'readonly' : ''} value="${categoryName}" maxlength="80"
                    class="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white focus:border-brand-600 outline-none text-xs transition">
            </div>
            ${isDirect
                ? (strictRule ? `<div>
                    <label class="block text-[11px] font-semibold text-slate-600 mb-1">Passing Score (optional)</label>
                    <input type="number" data-entry-category-passing min="0" max="100" step="any" value="${passingScore}" oninput="updateEntryTestCategoryTotals()"
                        class="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white focus:border-brand-600 outline-none text-xs font-mono transition">
                </div>` : '')
                : `<div>
                    <label class="block text-[11px] font-semibold text-slate-600 mb-1">Total Questions</label>
                    <input type="number" data-entry-category-questions min="1" max="500" step="1" value="${totalQuestions}" oninput="updateEntryTestCategoryQuestions(this)"
                        class="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white focus:border-brand-600 outline-none text-xs font-mono transition">
                </div>
                ${strictRule ? `<div>
                    <label class="block text-[11px] font-semibold text-slate-600 mb-1">Minimum Correct</label>
                    <input type="number" data-entry-category-min-correct min="0" max="${totalQuestions}" step="1" value="${minCorrect}" oninput="updateEntryTestCategoryTotals()"
                        class="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white focus:border-brand-600 outline-none text-xs font-mono transition">
                </div>` : ''}`}
        </div>
    </div>`;
}

function renderEntryTestCategories(categories, catInputMode = getSelectedModalCategoryInputMode(), isStrict = getSelectedModalStrictPassRule()) {
    const container = document.getElementById('entryTestCategoriesContainer');
    if (!container) return;
    container.innerHTML = (categories || [])
        .map((category, index) => renderEntryTestCategoryRow(category, index, catInputMode, isStrict))
        .join('');
    updateEntryTestCategoryTotals();
    lucide.createIcons({ root: container });
}

function addEntryTestCategoryRow() {
    if (getModalCategoryPreset() === 'englishTest') return;
    const container = document.getElementById('entryTestCategoriesContainer');
    if (!container) return;
    const catInputMode = getSelectedModalCategoryInputMode();
    const isStrict = getSelectedModalStrictPassRule();
    const index = container.querySelectorAll('[data-entry-test-category]').length;
    const newRowData = catInputMode === 'direct'
        ? { id: createEntryTestCategoryId(), name: `Category ${index + 1}`, passingScore: null }
        : { id: createEntryTestCategoryId(), name: `Category ${index + 1}`, totalQuestions: 10, minCorrect: 0 };
    container.insertAdjacentHTML('afterbegin', renderEntryTestCategoryRow(newRowData, index, catInputMode, isStrict));
    container.scrollTop = 0;
    const newestNameInput = container.querySelector('[data-entry-category-name]');
    if (newestNameInput) newestNameInput.focus();
    updateEntryTestCategoryTotals();
    lucide.createIcons({ root: container });
}

function removeEntryTestCategoryRow(button) {
    if (getModalCategoryPreset() === 'englishTest') return;
    const row = button.closest('[data-entry-test-category]');
    if (row) row.remove();
    updateEntryTestCategoryTotals();
}

function updateEntryTestCategoryQuestions(input) {
    const row = input.closest('[data-entry-test-category]');
    const minCorrectInput = row?.querySelector('[data-entry-category-min-correct]');
    const totalQuestions = parseInt(input.value, 10);
    if (minCorrectInput && Number.isInteger(totalQuestions) && totalQuestions >= 1) {
        minCorrectInput.max = totalQuestions;
        if (parseInt(minCorrectInput.value, 10) > totalQuestions) {
            minCorrectInput.value = totalQuestions;
        }
    }
    updateEntryTestCategoryTotals();
}

function updateEntryTestCategoryTotals() {
    const container = document.getElementById('entryTestCategoriesContainer');
    const totalLabel = document.getElementById('entryTestQuestionTotal');
    const minimumCorrectLabel = document.getElementById('entryTestMinimumCorrectTotal');
    if (!container || !totalLabel || !minimumCorrectLabel) return;
    const selectedMode = document.querySelector('input[name="examScoringMode"]:checked')?.value;
    if (!isCategoryScoringMode(selectedMode)) return;
    const catInputMode = getSelectedModalCategoryInputMode();
    const isStrict = getSelectedModalStrictPassRule();
    const passingInput = document.getElementById('examPassingScoreInput');
    const rawOverallPassStr = (passingInput?.value || '').trim();
    const rawOverallPass = parseFloat(rawOverallPassStr);
    const overallPassVal = rawOverallPassStr === ''
        ? null
        : (!isNaN(rawOverallPass) ? Math.min(100, Math.max(0, formatCleanNumber(rawOverallPass))) : 75);
    const rows = Array.from(container.querySelectorAll('[data-entry-test-category]'));

    if (catInputMode === 'direct') {
        totalLabel.textContent = `${rows.length} ${rows.length === 1 ? 'category' : 'categories'} • Direct Score`;
        if (isStrict) {
            const passingInputs = Array.from(container.querySelectorAll('[data-entry-category-passing]'));
            const avgPass = getAverageCategoryPassingScore(passingInputs.map(input => ({ passingScore: input.value })));
            if (passingInput) passingInput.value = avgPass ?? '';
            minimumCorrectLabel.textContent = `Overall avg passing score: ${avgPass ?? 'Optional (none)'}`;
        } else {
            minimumCorrectLabel.textContent = overallPassVal !== null
                ? `Overall passing score: ${overallPassVal}`
                : 'Overall passing score: Optional (none)';
        }
        return;
    }

    const totalQuestions = Array.from(container.querySelectorAll('[data-entry-category-questions]'))
        .reduce((sum, input) => sum + Math.max(0, parseInt(input.value, 10) || 0), 0);
    totalLabel.textContent = `${totalQuestions} total questions`;
    if (isStrict) {
        const minimumCorrect = Array.from(container.querySelectorAll('[data-entry-category-min-correct]'))
            .reduce((sum, input) => sum + Math.max(0, parseInt(input.value, 10) || 0), 0);
        const computedPass = totalQuestions > 0 ? formatCleanNumber((minimumCorrect / totalQuestions) * 100) : 0;
        if (passingInput) passingInput.value = computedPass;
        minimumCorrectLabel.textContent = `${minimumCorrect} min correct • Passing Score: ${computedPass}`;
    } else {
        minimumCorrectLabel.textContent = overallPassVal !== null
            ? `Overall passing score: ${overallPassVal}`
            : 'Overall passing score: Optional (none)';
    }
}

function readEntryTestCategoriesFromForm(catInputMode = getSelectedModalCategoryInputMode(), isStrict = getSelectedModalStrictPassRule(), allowOptionalPassing = true) {
    const container = document.getElementById('entryTestCategoriesContainer');
    const rows = Array.from(container?.querySelectorAll('[data-entry-test-category]') || []);
    if (rows.length === 0) {
        showToast('Add at least one category.', 'warning');
        return null;
    }

    const isDirect = catInputMode === 'direct';
    const strictRule = Boolean(isStrict);
    const rawOverallPassStr = (document.getElementById('examPassingScoreInput')?.value || '').trim();
    const rawOverallPass = parseFloat(rawOverallPassStr);
    if (!strictRule && rawOverallPassStr === '' && !allowOptionalPassing) {
        showToast('Passing score must be between 0 and 100.', 'warning');
        document.getElementById('examPassingScoreInput')?.focus();
        return null;
    }
    if (!strictRule && rawOverallPassStr !== '' && (isNaN(rawOverallPass) || rawOverallPass < 0 || rawOverallPass > 100)) {
        showToast('Passing score must be between 0 and 100.', 'warning');
        document.getElementById('examPassingScoreInput')?.focus();
        return null;
    }
    const explicitOverallPass = rawOverallPassStr === ''
        ? null
        : (!isNaN(rawOverallPass) ? Math.min(100, Math.max(0, formatCleanNumber(rawOverallPass))) : 75);

    let totalQuestionCount = 0;
    const names = new Set();
    const categories = [];
    for (const [index, row] of rows.entries()) {
        const name = row.querySelector('[data-entry-category-name]').value.trim();
        if (!name) {
            showToast(`Enter a name for category ${index + 1}.`, 'warning');
            return null;
        }
        const normalizedName = name.toLocaleLowerCase();
        if (names.has(normalizedName)) {
            showToast(`Category name "${name}" is duplicated.`, 'warning');
            return null;
        }
        names.add(normalizedName);

        if (isDirect) {
            let catPass = null;
            if (strictRule) {
                const rawPass = row.querySelector('[data-entry-category-passing]')?.value.trim() || '';
                const parsedPass = Number(rawPass);
                if (rawPass && (!Number.isFinite(parsedPass) || parsedPass < 0 || parsedPass > 100)) {
                    showToast(`Passing score for category "${name}" must be between 0 and 100.`, 'warning');
                    return null;
                }
                catPass = rawPass ? formatCleanNumber(parsedPass) : null;
            } else {
                const preservedPass = parseFloat(row.dataset.preservedPassing);
                if (!isNaN(preservedPass)) catPass = Math.min(100, Math.max(0, formatCleanNumber(preservedPass)));
            }
            categories.push({
                id: row.dataset.entryTestCategory,
                name,
                passingScore: catPass
            });
        } else {
            const totalQuestions = Number(row.querySelector('[data-entry-category-questions]')?.value);
            if (!Number.isInteger(totalQuestions) || totalQuestions < 1 || totalQuestions > 500) {
                showToast(`Category ${index + 1} must have 1–500 total questions.`, 'warning');
                return null;
            }
            let minCorrect = Math.min(totalQuestions, Math.max(0, parseInt(row.dataset.preservedMinCorrect, 10) || 0));
            if (strictRule) {
                minCorrect = Number(row.querySelector('[data-entry-category-min-correct]')?.value);
                if (!Number.isInteger(minCorrect) || minCorrect < 0 || minCorrect > totalQuestions) {
                    showToast(`Minimum correct for category "${name}" must be between 0 and ${totalQuestions}.`, 'warning');
                    return null;
                }
            }
            totalQuestionCount += totalQuestions;
            categories.push({
                id: row.dataset.entryTestCategory,
                name,
                totalQuestions,
                minCorrect
            });
        }
    }

    if (!isDirect && totalQuestionCount > 500) {
        showToast('Multi-Category questions cannot exceed 500 total questions.', 'warning');
        return null;
    }
    if (isDirect) {
        const avgPassing = getAverageCategoryPassingScore(categories);
        return {
            categories,
            totalQuestionCount: 0,
            overallPassingCorrect: 0,
            passingScore: getModalCategoryPreset() === 'englishTest' ? null : (strictRule ? avgPassing : explicitOverallPass)
        };
    }
    const overallPassingCorrect = strictRule
        ? categories.reduce((sum, category) => sum + category.minCorrect, 0)
        : (explicitOverallPass !== null ? Math.round((explicitOverallPass / 100) * totalQuestionCount) : null);
    const passingScore = strictRule
        ? (overallPassingCorrect > 0 ? formatCleanNumber((overallPassingCorrect / totalQuestionCount) * 100) : null)
        : explicitOverallPass;
    return { categories, totalQuestionCount, overallPassingCorrect, passingScore };
}

function updateExamMinCorrectPreview() {
    const qInput = document.getElementById('examQuestionCountInput');
    const minInput = document.getElementById('examMinCorrectInput');
    const hintEl = document.getElementById('examMinCorrectScoreHint');
    if (!qInput || !minInput || !hintEl) return;

    const totalQ = Math.min(500, Math.max(1, parseInt(qInput.value, 10) || 44));
    minInput.max = String(totalQ);
    const rawStr = (minInput.value || '').trim();
    if (rawStr === '') {
        hintEl.textContent = 'Optional (leave blank for no passing score)';
        return;
    }
    const rawMin = parseInt(rawStr, 10);
    if (Number.isInteger(rawMin)) {
        const clamped = Math.min(totalQ, Math.max(0, rawMin));
        const pct = totalQ > 0 ? formatCleanNumber((clamped / totalQ) * 100) : 0;
        hintEl.textContent = rawMin > totalQ
            ? `Max ${totalQ} questions (Passing Score: ${pct})`
            : `Passing Score: ${pct}`;
    } else {
        hintEl.textContent = `Enter 0–${totalQ} correct answers`;
    }
}

function getDefaultCategoriesForMode(preset, inputMode) {
    const names = preset === 'englishTest'
        ? ['Listening', 'Reading']
        : (preset === 'entryTest' ? ['Electronics & RF', 'Radar & Microwave', 'SSR', 'Linux & Diagnostics'] : ['Category 1']);
    return names.map(name => ({
        id: createEntryTestCategoryId(),
        name,
        ...(inputMode === 'direct' ? { passingScore: null } : { totalQuestions: 10, minCorrect: 0 })
    }));
}

function syncCategoryPresetUI() {
    const preset = getModalCategoryPreset();
    const isEnglish = preset === 'englishTest';
    const hint = document.getElementById('examCategoryPresetHint');
    const hints = {
        entryTest: 'Category pass rules apply automatically to configured thresholds.',
        englishTest: 'The CEFR level is based on the total Listening and Reading score.'
    };
    if (hint) hint.textContent = hints[preset] || '';
    document.querySelectorAll('input[name="categoryInputMode"]').forEach(input => {
        input.disabled = isEnglish && input.value !== 'direct';
        if (isEnglish && input.value === 'direct') input.checked = true;
    });
    document.getElementById('addEntryTestCategoryButton')?.classList.toggle('hidden', isEnglish);
}

function readPreservedModalCategoryRows() {
    const rows = Array.from(document.querySelectorAll('#entryTestCategoriesContainer [data-entry-test-category]'));
    return rows.map((row, idx) => {
        const qInput = row.querySelector('[data-entry-category-questions]');
        const minInput = row.querySelector('[data-entry-category-min-correct]');
        const passInput = row.querySelector('[data-entry-category-passing]');
        const totalQuestions = qInput ? Math.max(1, parseInt(qInput.value, 10) || 10) : 10;
        const minCorrect = minInput
            ? Math.min(totalQuestions, Math.max(0, parseInt(minInput.value, 10) || 0))
            : Math.min(totalQuestions, Math.max(0, parseInt(row.dataset.preservedMinCorrect, 10) || 0));
        const rawPass = passInput ? parseFloat(passInput.value) : parseFloat(row.dataset.preservedPassing);
        const passingScore = Number.isFinite(rawPass) ? Math.min(100, Math.max(0, formatCleanNumber(rawPass))) : null;
        return {
            id: row.dataset.entryTestCategory || createEntryTestCategoryId(),
            name: (row.querySelector('[data-entry-category-name]')?.value || '').trim() || `Category ${idx + 1}`,
            totalQuestions,
            minCorrect,
            passingScore
        };
    });
}

function syncExamBatch1OptionalPassingUI(autoAdjustValues = false) {
    const selectedMode = document.querySelector('input[name="examScoringMode"]:checked')?.value || 'questions';
    const isDirect = selectedMode === 'direct';
    const isCategoryMode = isCategoryScoringMode(selectedMode);
    const isQuestions = !isDirect && !isCategoryMode;

    const minCorrectInput = document.getElementById('examMinCorrectInput');
    const passingInput = document.getElementById('examPassingScoreInput');

    if (minCorrectInput) {
        minCorrectInput.required = false;
    }
    if (passingInput) {
        passingInput.required = false;
    }
    if (isQuestions) updateExamMinCorrectPreview();
    if (isCategoryMode) updateEntryTestCategoryTotals();
}

function syncModalPassingScoreField(mode) {
    const isDirect = mode === 'direct';
    const isCategoryMode = isCategoryScoringMode(mode);
    const isStrict = isCategoryMode && getSelectedModalStrictPassRule();
    const passingGroup = document.getElementById('examPassingScoreGroup');
    const passingInput = document.getElementById('examPassingScoreInput');
    const passingHint = document.getElementById('examPassingScoreHint');
    const showPassing = isDirect || (isCategoryMode && !isStrict && getModalCategoryPreset() !== 'englishTest');

    if (passingGroup) {
        passingGroup.classList.toggle('hidden', !showPassing);
        passingGroup.classList.toggle('sm:col-span-2', showPassing);
    }
    if (passingInput) {
        passingInput.readOnly = isStrict;
        passingInput.classList.toggle('bg-slate-100', isStrict);
        passingInput.classList.toggle('text-slate-600', isStrict);
        passingInput.classList.toggle('cursor-not-allowed', isStrict);
        passingInput.classList.toggle('bg-slate-50/50', !isStrict);
    }
    if (passingHint) {
        if (!isCategoryMode) {
            passingHint.classList.toggle('hidden', !isDirect);
            passingHint.textContent = isDirect
                ? 'Optional. Leave blank to enter scores without pass/fail.'
                : '';
        } else {
            passingHint.classList.remove('hidden');
            passingHint.textContent = isStrict
                ? 'Auto-calculated from the per-category minimum thresholds below.'
                : 'Optional overall Passing Score (0–100). Leave blank to grade scores without pass/fail.';
        }
    }
    syncExamBatch1OptionalPassingUI(false);
}

function handleCategoryPresetChange() {
    const preset = getModalCategoryPreset();
    syncCategoryPresetUI();
    const inputMode = getSelectedModalCategoryInputMode();
    document.getElementById('examPassingScoreInput').value = '';
    renderEntryTestCategories(getDefaultCategoriesForMode(preset, inputMode), inputMode, getSelectedModalStrictPassRule());
    syncModalPassingScoreField('category');
}

function handleCategoryInputModeChange(newInputMode) {
    const normalizedMode = newInputMode === 'direct' ? 'direct' : 'questions';
    const isStrict = getSelectedModalStrictPassRule();
    const preserved = readPreservedModalCategoryRows();
    renderEntryTestCategories(
        preserved.length > 0 ? preserved : getDefaultCategoriesForMode(getModalCategoryPreset(), normalizedMode),
        normalizedMode,
        isStrict
    );
    syncCategoryPresetUI();
    syncModalPassingScoreField('category');
}

function updateExamModalModeUI(mode) {
    const isDirect = mode === 'direct';
    const isCategoryMode = isCategoryScoringMode(mode);
    const isQuestions = !isDirect && !isCategoryMode;
    const questionGroup = document.getElementById('examQuestionCountGroup');
    const questionInput = document.getElementById('examQuestionCountInput');
    const minCorrectGroup = document.getElementById('examMinCorrectGroup');
    const minCorrectInput = document.getElementById('examMinCorrectInput');
    const entryTestGroup = document.getElementById('entryTestConfigGroup');

    if (questionGroup) questionGroup.classList.toggle('hidden', !isQuestions);
    if (questionInput) questionInput.required = isQuestions;
    if (minCorrectGroup) minCorrectGroup.classList.toggle('hidden', !isQuestions);
    syncModalPassingScoreField(mode);
    if (entryTestGroup) entryTestGroup.classList.toggle('hidden', !isCategoryMode);
    if (isCategoryMode) {
        const container = document.getElementById('entryTestCategoriesContainer');
        if (container && container.querySelectorAll('[data-entry-test-category]').length === 0) {
            renderEntryTestCategories(
                getDefaultCategoriesForMode(getModalCategoryPreset(), getSelectedModalCategoryInputMode()),
                getSelectedModalCategoryInputMode(),
                getSelectedModalStrictPassRule()
            );
        }
        syncCategoryPresetUI();
        updateEntryTestCategoryTotals();
    }
    if (isQuestions) updateExamMinCorrectPreview();
    syncExamBatch1OptionalPassingUI(false);
}

function getExamTargetSelectionsFromDom() {
    const batches = Array.from(document.querySelectorAll('#examTargetBatchGroupsContainer input[data-exam-batch]:checked'))
        .map(el => el.value);
    const units = Array.from(document.querySelectorAll('#examTargetBatchGroupsContainer input[data-exam-unit]:checked'))
        .map(el => el.value);
    return { batches, units };
}

function renderExamScopeSelectors(selectedBatches = [], selectedUnits = []) {
    const container = document.getElementById('examTargetBatchGroupsContainer');
    if (!container) return;

    const allBatches = getAllKnownBatches().slice().sort((a, b) =>
        b.localeCompare(a, 'id', { numeric: true, sensitivity: 'base' })
    );
    const allUnits = getAllKnownUnits();
    const unitToBatch = getUnitToBatchMap();
    const selectedBatchLowerSet = new Set(normalizeStringListClient(selectedBatches).map(b => b.toLowerCase()));
    const selectedUnitLowerSet = new Set(normalizeStringListClient(selectedUnits).map(u => u.toLowerCase()));

    if (allBatches.length === 0 && allUnits.length === 0) {
        container.innerHTML = '<span class="text-[11px] text-slate-400">No batches or units yet. Add participants first.</span>';
        updateExamTargetScopeSummary();
        return;
    }

    const cardsHtml = [];
    allBatches.forEach(batchName => {
        const batchUnits = getUnitsForBatch(batchName);
        const hasExplicitUnitInBatch = batchUnits.some(u => selectedUnitLowerSet.has(u.toLowerCase()));
        const batchExplicitlySelected = selectedBatchLowerSet.has(batchName.toLowerCase());
        const batchChecked = batchExplicitlySelected || hasExplicitUnitInBatch;
        const unitCheckedSet = new Set(selectedUnitLowerSet);
        if (batchExplicitlySelected && !hasExplicitUnitInBatch) {
            batchUnits.forEach(u => unitCheckedSet.add(u.toLowerCase()));
        }
        const checkedUnitCount = batchUnits.filter(u => unitCheckedSet.has(u.toLowerCase())).length;

        const unitsHtml = batchUnits.length > 0
            ? batchUnits.map(unit => {
                const uChecked = unitCheckedSet.has(unit.toLowerCase());
                return `<label class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-slate-200 bg-slate-50/70 hover:border-brand-400 cursor-pointer transition text-xs has-[:checked]:border-brand-600 has-[:checked]:bg-brand-50 has-[:checked]:text-brand-700">
                    <input type="checkbox" data-exam-unit="1" data-parent-batch="${escapeHtml(batchName)}" value="${escapeHtml(unit)}" ${uChecked ? 'checked' : ''} onchange="toggleExamTargetUnitCheckbox(this)" class="accent-brand-600 shrink-0">
                    <span class="font-semibold">${escapeHtml(unit)}</span>
                </label>`;
            }).join('')
            : '<span class="text-[11px] text-slate-400">No units in this batch</span>';

        cardsHtml.push(`<div data-batch-card="${escapeHtml(batchName)}" class="rounded-lg border ${batchChecked ? 'border-brand-300 bg-white' : 'border-slate-200 bg-white/80'} p-2.5 space-y-2 transition">
            <div class="flex items-center justify-between gap-2">
                <label class="inline-flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" data-exam-batch="1" value="${escapeHtml(batchName)}" ${batchChecked ? 'checked' : ''} onchange="toggleExamTargetBatchCheckbox(this)" class="accent-brand-600 shrink-0">
                    <span class="text-xs font-bold text-slate-800">${escapeHtml(formatBatchFilterOptionLabel(batchName))}</span>
                </label>
                <span data-batch-unit-count class="text-[10px] font-mono text-slate-400">${checkedUnitCount}/${batchUnits.length} unit</span>
            </div>
            <div class="flex flex-wrap gap-1.5 pl-5">${unitsHtml}</div>
        </div>`);
    });

    const unassignedUnits = allUnits.filter(u => !unitToBatch.has(u.toLowerCase()));
    if (unassignedUnits.length > 0) {
        const unitsHtml = unassignedUnits.map(unit => {
            const uChecked = selectedUnitLowerSet.has(unit.toLowerCase());
            return `<label class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-slate-200 bg-slate-50/70 hover:border-brand-400 cursor-pointer transition text-xs has-[:checked]:border-brand-600 has-[:checked]:bg-brand-50 has-[:checked]:text-brand-700">
                <input type="checkbox" data-exam-unit="1" data-parent-batch="" value="${escapeHtml(unit)}" ${uChecked ? 'checked' : ''} onchange="toggleExamTargetUnitCheckbox(this)" class="accent-brand-600 shrink-0">
                <span class="font-semibold">${escapeHtml(unit)}</span>
            </label>`;
        }).join('');
        cardsHtml.push(`<div class="rounded-lg border border-slate-200 bg-white/80 p-2.5 space-y-2">
            <div class="text-xs font-bold text-slate-600">Other Units</div>
            <div class="flex flex-wrap gap-1.5">${unitsHtml}</div>
        </div>`);
    }

    container.innerHTML = cardsHtml.join('');
    updateExamTargetScopeSummary();
}

function refreshExamBatchCardStates() {
    const cards = document.querySelectorAll('#examTargetBatchGroupsContainer [data-batch-card]');
    cards.forEach(card => {
        const batchCb = card.querySelector('input[data-exam-batch]');
        const unitCbs = Array.from(card.querySelectorAll('input[data-exam-unit]'));
        const checkedCount = unitCbs.filter(cb => cb.checked).length;
        if (batchCb && unitCbs.length > 0) {
            batchCb.checked = checkedCount > 0;
        }
        const isActive = Boolean(batchCb?.checked);
        card.classList.toggle('border-brand-300', isActive);
        card.classList.toggle('bg-white', isActive);
        card.classList.toggle('border-slate-200', !isActive);
        card.classList.toggle('bg-white/80', !isActive);
        const countEl = card.querySelector('[data-batch-unit-count]');
        if (countEl) {
            countEl.textContent = `${checkedCount}/${unitCbs.length} unit`;
        }
    });
}

function toggleExamTargetUnitCheckbox(checkbox) {
    refreshExamBatchCardStates();
    updateExamTargetScopeSummary();
    syncExamBatch1OptionalPassingUI(true);
}

function toggleExamTargetBatchCheckbox(checkbox) {
    const card = checkbox.closest('[data-batch-card]');
    if (card) {
        const unitCbs = card.querySelectorAll('input[data-exam-unit]');
        unitCbs.forEach(cb => {
            cb.checked = checkbox.checked;
        });
    }
    refreshExamBatchCardStates();
    updateExamTargetScopeSummary();
    syncExamBatch1OptionalPassingUI(true);
}

function toggleSelectAllExamScopes() {
    const allCbs = Array.from(document.querySelectorAll('#examTargetBatchGroupsContainer input[type="checkbox"]'));
    if (allCbs.length === 0) return;
    const allChecked = allCbs.every(cb => cb.checked);
    allCbs.forEach(cb => {
        cb.checked = !allChecked;
    });
    refreshExamBatchCardStates();
    updateExamTargetScopeSummary();
    syncExamBatch1OptionalPassingUI(true);
}

function updateExamTargetScopeSummary() {
    const toggleAllBtn = document.getElementById('examSelectAllScopeBtn');
    const allCbs = Array.from(document.querySelectorAll('#examTargetBatchGroupsContainer input[type="checkbox"]'));
    if (toggleAllBtn) {
        const allChecked = allCbs.length > 0 && allCbs.every(cb => cb.checked);
        toggleAllBtn.textContent = allChecked ? 'Clear All' : 'Select All';
        toggleAllBtn.classList.toggle('hidden', allCbs.length === 0);
    }
}

function readExamTargetScopeFromForm() {
    const knownBatches = getAllKnownBatches();
    const knownUnits = getAllKnownUnits();
    if (knownBatches.length === 0 && knownUnits.length === 0) {
        return { targetBatches: [], targetUnits: [] };
    }
    const { batches, units } = getExamTargetSelectionsFromDom();
    if (batches.length === 0 && units.length === 0) {
        showToast('Select at least 1 Batch or Unit for this exam.', 'warning');
        return null;
    }
    return { targetBatches: batches, targetUnits: units };
}

function openCreateExamModal() {
    document.getElementById('examModalTitle').textContent = 'Create New Exam';
    document.getElementById('editExamId').value = '';
    document.getElementById('examTitleInput').value = '';
    document.getElementById('examQuestionCountInput').value = 44;
    const minCorrectInput = document.getElementById('examMinCorrectInput');
    if (minCorrectInput) minCorrectInput.value = '';
    document.getElementById('examPassingScoreInput').value = '';
    const defaultModeRadio = document.querySelector('input[name="examScoringMode"][value="questions"]');
    if (defaultModeRadio) defaultModeRadio.checked = true;
    const defaultCatInputRadio = document.querySelector('input[name="categoryInputMode"][value="questions"]');
    if (defaultCatInputRadio) defaultCatInputRadio.checked = true;
    const preset = document.getElementById('examCategoryPreset');
    preset.value = 'entryTest';
    preset.dataset.legacyStrict = '';
    renderEntryTestCategories(getDefaultCategoriesForMode('entryTest', 'questions'), 'questions', true);
    updateExamModalModeUI('questions');

    const knownBatches = getAllKnownBatches();
    const activeGradingBatch = document.getElementById('gradingBatchFilter')?.value || '';
    const defaultBatch = activeGradingBatch && activeGradingBatch !== 'all' && activeGradingBatch !== '__unassigned__' && knownBatches.includes(activeGradingBatch)
        ? activeGradingBatch
        : (knownBatches[knownBatches.length - 1] || '');
    const defaultBatches = defaultBatch ? [defaultBatch] : [];
    const defaultUnits = defaultBatch ? getUnitsForBatch(defaultBatch) : getAllKnownUnits();
    renderExamScopeSelectors(defaultBatches, defaultUnits);
    syncExamBatch1OptionalPassingUI(false);

    const modal = document.getElementById('examModal');
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    lucide.createIcons({ root: modal });
    document.getElementById('examTitleInput').focus();
}

function openEditExamModal() {
    const exam = getActiveExam();
    if (!exam) return;
    const mode = getExamScoringMode(exam);
    document.getElementById('examModalTitle').textContent = 'Configure Exam';
    document.getElementById('editExamId').value = exam.id;
    document.getElementById('examTitleInput').value = exam.title;
    document.getElementById('examQuestionCountInput').value = exam.questionCount || 44;
    const minCorrectInput = document.getElementById('examMinCorrectInput');
    const examPassing = getExamPassingScore(exam);
    if (minCorrectInput) {
        const minC = mode === 'questions' ? getExamQuestionMinCorrect(exam) : null;
        minCorrectInput.value = mode === 'questions'
            ? (minC !== null ? minC : '')
            : (examPassing !== null ? Math.round((examPassing / 100) * (exam.questionCount || 44)) : '');
    }
    document.getElementById('examPassingScoreInput').value = examPassing !== null ? examPassing : '';
    const modeRadioValue = isCategoryScoringMode(mode) ? 'category' : mode;
    const modeRadio = document.querySelector(`input[name="examScoringMode"][value="${modeRadioValue}"]`);
    if (modeRadio) modeRadio.checked = true;
    const catInputMode = isCategoryScoringMode(mode) ? getCategoryInputMode(exam) : 'questions';
    const catInputRadio = document.querySelector(`input[name="categoryInputMode"][value="${catInputMode}"]`);
    if (catInputRadio) catInputRadio.checked = true;
    const isStrict = isCategoryScoringMode(mode) ? isStrictCategoryPass(exam) : false;
    const preset = document.getElementById('examCategoryPreset');
    preset.value = isCategoryScoringMode(mode) ? mode : 'entryTest';
    preset.dataset.legacyStrict = String(isStrict);
    renderEntryTestCategories(
        isCategoryScoringMode(mode) ? exam.categories : getDefaultCategoriesForMode(getModalCategoryPreset(), catInputMode),
        catInputMode,
        isStrict
    );
    updateExamModalModeUI(mode);

    let targetBatches = normalizeStringListClient(exam.targetBatches);
    let targetUnits = normalizeStringListClient(exam.targetUnits);
    if (targetBatches.length === 0 && targetUnits.length === 0) {
        const knownBatches = getAllKnownBatches();
        if (knownBatches.length === 1) {
            targetBatches = [knownBatches[0]];
            targetUnits = getUnitsForBatch(knownBatches[0]);
        }
    }
    renderExamScopeSelectors(targetBatches, targetUnits);
    syncExamBatch1OptionalPassingUI(false);

    const modal = document.getElementById('examModal');
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    lucide.createIcons({ root: modal });
}

function closeExamModal() {
    const modal = document.getElementById('examModal');
    modal.classList.add('hidden');
    modal.classList.remove('flex');
}

function handleExamSwitch(examId, syncScoreFilters = false) {
    const targetExam = appState.exams.find(exam => exam.id === examId);
    if (!targetExam) return;
    appState.activeExamId = examId;
    if (syncScoreFilters) {
        applyExamScopeToGradingFilters(targetExam);
    }
    saveState();
    renderAll();
}

function confirmDeleteExam() {
    const exam = getActiveExam();
    if (!exam) {
        showToast('No exam to delete.', 'warning');
        return;
    }
    showConfirm(
        'Delete Exam',
        `Delete "${exam.title}" including its exam folder and files? This cannot be undone.`,
        async () => {
            if (examGradesSaveTimers.has(exam.id)) {
                clearTimeout(examGradesSaveTimers.get(exam.id));
                examGradesSaveTimers.delete(exam.id);
            }
            dirtyGradeEntries.delete(exam.id);
            const folderName = exam.folderName || createExamFolderName(exam.title);
            try {
                await deleteExamFolder(folderName, exam.id);
            } catch (error) {
                console.error('Unable to delete exam folder:', error);
                showToast(`Failed to delete exam: ${error.message}`, 'error');
                return;
            }
            appState.exams = appState.exams.filter(e => e.id !== exam.id);
            delete appState.grades[exam.id];
            appState.activeExamId = appState.exams[0]?.id || null;
            syncClientMasterBatchesFromParticipants();
            saveState();
            renderAll();
            showToast(`Exam "${exam.title}" and its folder deleted.`, 'success');
        }
    );
}

function refreshParticipantModalUnitsDatalist() {
    const listEl = document.getElementById('participantModalUnitsDatalist');
    if (!listEl) return;
    const batchVal = (document.getElementById('pBatchInput')?.value || '').trim();
    const batchUnits = batchVal ? getUnitsForBatch(batchVal) : [];
    const allUnits = getAllKnownUnits();
    const orderedUnits = batchUnits.length > 0
        ? [...batchUnits, ...allUnits.filter(u => !batchUnits.some(bu => bu.toLowerCase() === u.toLowerCase()))]
        : allUnits;
    listEl.innerHTML = orderedUnits.map(u => `<option value="${escapeHtml(u)}"></option>`).join('');
}

function updateParticipantBatchAutoHint() {
    const hintEl = document.getElementById('pBatchAutoHint');
    const batchInput = document.getElementById('pBatchInput');
    const unitVal = (document.getElementById('pUnitInput')?.value || '').trim();
    const batchVal = (batchInput?.value || '').trim();
    const autoBatch = unitVal ? (getUnitToBatchMap().get(unitVal.toLowerCase()) || '') : '';
    const knownBatches = getAllKnownBatches();
    const batchExists = batchVal
        ? knownBatches.some(b => b.toLowerCase() === batchVal.toLowerCase())
        : false;

    if (batchInput) {
        batchInput.placeholder = autoBatch ? `Auto: ${autoBatch}` : 'e.g., Batch 1';
    }
    if (!hintEl) return;

    if (batchVal && !batchExists) {
        hintEl.textContent = `New master batch "${batchVal}" will be created automatically when saved.`;
        hintEl.classList.remove('hidden');
    } else if (!batchVal && autoBatch) {
        hintEl.textContent = `Auto-assigned to ${autoBatch} based on unit "${unitVal}".`;
        hintEl.classList.remove('hidden');
    } else if (batchVal && autoBatch && batchVal.toLowerCase() !== autoBatch.toLowerCase()) {
        hintEl.textContent = `Overriding unit "${unitVal}" default (${autoBatch}) with "${batchVal}".`;
        hintEl.classList.remove('hidden');
    } else {
        hintEl.textContent = '';
        hintEl.classList.add('hidden');
    }
}

function onParticipantModalBatchChange() {
    refreshParticipantModalUnitsDatalist();
    updateParticipantBatchAutoHint();
}

function onParticipantModalUnitChange() {
    updateParticipantBatchAutoHint();
}

function resetParticipantModalBatchToAuto() {
    const batchInput = document.getElementById('pBatchInput');
    if (batchInput) batchInput.value = '';
    refreshParticipantModalUnitsDatalist();
    updateParticipantBatchAutoHint();
}

function openParticipantModal() {
    if (!requireParticipantWorkbook()) return;
    refreshKnownDatalists();
    document.getElementById('participantModalTitle').textContent = 'Add Participant Manually';
    document.getElementById('participantSubmitBtn').textContent = 'Add Participant';
    document.getElementById('editParticipantId').value = '';
    document.getElementById('pRankInput').value = '';
    document.getElementById('pNrpInput').value = '';
    document.getElementById('pNameInput').value = '';
    if (document.getElementById('pPositionInput')) document.getElementById('pPositionInput').value = '';
    if (document.getElementById('pBatchInput')) document.getElementById('pBatchInput').value = '';
    document.getElementById('pUnitInput').value = '';
    refreshParticipantModalUnitsDatalist();
    updateParticipantBatchAutoHint();

    const modal = document.getElementById('participantModal');
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    document.getElementById('pRankInput').focus();
}

function openEditParticipantModal(participantId) {
    if (!requireParticipantWorkbook()) return;
    const p = appState.participants.find(item => item.id === participantId);
    if (!p) return;

    refreshKnownDatalists();
    document.getElementById('participantModalTitle').textContent = 'Edit Participant';
    document.getElementById('participantSubmitBtn').textContent = 'Save Changes';
    document.getElementById('editParticipantId').value = p.id;
    document.getElementById('pRankInput').value = p.rank || '';
    document.getElementById('pNrpInput').value = p.nrp || '';
    document.getElementById('pNameInput').value = p.name || '';
    if (document.getElementById('pPositionInput')) document.getElementById('pPositionInput').value = p.position || '';
    if (document.getElementById('pBatchInput')) document.getElementById('pBatchInput').value = p.batch || '';
    document.getElementById('pUnitInput').value = p.unit || '';
    refreshParticipantModalUnitsDatalist();
    updateParticipantBatchAutoHint();

    const modal = document.getElementById('participantModal');
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    document.getElementById('pNameInput').focus();
}

function closeParticipantModal() {
    const modal = document.getElementById('participantModal');
    modal.classList.add('hidden');
    modal.classList.remove('flex');
}

function confirmResetAllData() {
    showConfirm(
        'Reset Workspace Data',
        'This clears exams and scores saved in the browser. The linked Excel roster will stay unchanged and reload afterward. Continue?',
        () => {
            localStorage.removeItem(STORAGE_KEY);
            dirtyGradeEntries.clear();
            participantWorkbookGeneration++;
            pendingParticipantSnapshot = null;
            participantWorkbookHandle = null;
            appState = { participants: [], batches: [], exams: [], activeExamId: null, grades: {} };
            initApp(serverSessionInfo);
            showToast('Workspace reset to defaults.', 'success');
        }
    );
}

// =========================================================================
// 10. UI UTILITIES (TOASTS, CONFIRM DIALOG, HTML ESCAPING)
// =========================================================================
function showToast(message, type = 'info') {
    const container = document.getElementById('toastContainer');
    const colors = {
        success: 'bg-slate-900 text-white border-emerald-500',
        error: 'bg-rose-600 text-white border-rose-300',
        warning: 'bg-amber-600 text-white border-amber-300',
        info: 'bg-slate-900 text-white border-brand-500'
    };
    const icons = {
        success: 'check-circle-2',
        error: 'alert-circle',
        warning: 'alert-triangle',
        info: 'info'
    };

    const toast = document.createElement('div');
    toast.className = `pointer-events-auto flex items-center gap-2.5 px-4 py-3 rounded-xl shadow-modal border-l-4 text-xs font-medium transform transition-all duration-300 translate-y-2 opacity-0 ${colors[type] || colors.info}`;
    toast.innerHTML = `
        <i data-lucide="${icons[type] || 'info'}" class="w-4 h-4 shrink-0"></i>
        <span class="flex-1">${escapeHtml(message)}</span>
    `;

    container.appendChild(toast);
    lucide.createIcons({ root: toast });

    requestAnimationFrame(() => {
        toast.classList.remove('translate-y-2', 'opacity-0');
    });

    setTimeout(() => {
        toast.classList.add('opacity-0', 'translate-y-2');
        setTimeout(() => toast.remove(), 300);
    }, 3400);
}

function showConfirm(title, message, onConfirm) {
    const modal = document.getElementById('confirmModal');
    document.getElementById('confirmTitle').textContent = title;
    document.getElementById('confirmMessage').textContent = message;

    const okBtn = document.getElementById('confirmOkBtn');
    const cancelBtn = document.getElementById('confirmCancelBtn');

    const cleanup = () => {
        modal.classList.add('hidden');
        modal.classList.remove('flex');
        okBtn.onclick = null;
        cancelBtn.onclick = null;
    };

    okBtn.onclick = () => {
        cleanup();
        onConfirm();
    };
    cancelBtn.onclick = cleanup;

    modal.classList.remove('hidden');
    modal.classList.add('flex');
}

function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

window.addEventListener('popstate', () => {
    switchTab(getTabFromLocation(), { updateUrl: false });
});

window.addEventListener('hashchange', () => {
    if (location.protocol !== 'http:' && location.protocol !== 'https:') {
        switchTab(getTabFromLocation(), { updateUrl: false });
    }
});

window.initApp = initApp;
