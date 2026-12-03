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

function sortByRank(list) {
    return [...list].sort(compareParticipantsByRank);
}

// =========================================================================
// 2. STATE, CLOUD EXCEL STORAGE & REALTIME SYNC ENGINE
// =========================================================================
const STORAGE_KEY = 'evalrank_pro_enterprise_v5';
const SYNC_CHANNEL_NAME = 'evalrank_realtime_sync_v1';

let appState = {
    participants: [], // { id, nrp, rank, name, position, unit, originalOrder }
    exams: [],        // { id, title, questionCount, createdAt }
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
        ? new Date(lastSuccessfulSyncAt).toLocaleTimeString()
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
                exams: (!isShared && Array.isArray(parsed.exams)) ? parsed.exams : [],
                grades: (!isShared && parsed.grades) ? parsed.grades : {}
            };
        } catch (e) {
            console.error('Failed to parse saved state:', e);
        }
    } else {
        appState = { participants: [], exams: [], activeExamId: null, grades: {} };
    }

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

function normalizeServerExamsPayload(result) {
    const examsRaw = Array.isArray(result.exams)
        ? result.exams
        : (result.exams ? [result.exams] : []);
    const normalizedExams = examsRaw.map(ex => {
        const scoringMode = ex.scoringMode === 'direct'
            ? 'direct'
            : (ex.scoringMode === 'entryTest' ? 'entryTest' : 'questions');
        const categories = scoringMode === 'entryTest' && Array.isArray(ex.categories) ? ex.categories : [];
        const categoryQuestionCount = categories.reduce(
            (sum, category) => sum + Math.max(0, parseInt(category.totalQuestions, 10) || 0),
            0
        );
        const questionCount = scoringMode === 'direct'
            ? null
            : (scoringMode === 'entryTest'
                ? categoryQuestionCount
                : Math.max(1, parseInt(ex.questionCount, 10) || 44));
        const overallPassingCorrect = scoringMode === 'entryTest'
            ? categories.reduce((sum, category) => sum + (parseInt(category.minCorrect, 10) || 0), 0)
            : null;
        const normalized = {
            id: String(ex.id),
            title: String(ex.title || ex.folderName || 'Exam'),
            folderName: String(ex.folderName || createExamFolderName(String(ex.title || 'Exam'))),
            scoringMode,
            questionCount,
            passingScore: scoringMode === 'entryTest' && questionCount > 0
                ? formatCleanNumber((overallPassingCorrect / questionCount) * 100)
                : getExamPassingScore(ex),
            createdAt: ex.createdAt || new Date().toISOString()
        };
        if (scoringMode === 'entryTest') {
            normalized.categories = categories;
            normalized.overallPassingCorrect = overallPassingCorrect;
        }
        return normalized;
    });
    const normalizedGrades = {};
    const rawGrades = result.grades || {};
    normalizedExams.forEach(ex => {
        const g = rawGrades[ex.id];
        if (ex.scoringMode !== 'entryTest' || !g || typeof g !== 'object') {
            normalizedGrades[ex.id] = (g && typeof g === 'object') ? JSON.parse(JSON.stringify(g)) : {};
            return;
        }
        normalizedGrades[ex.id] = Object.fromEntries(Object.entries(g).map(([participantId, record]) => {
            const rawCounts = record?.categoryCorrectCounts || {};
            const categoryCorrectCounts = Object.fromEntries(ex.categories.map(category => {
                const rawValue = rawCounts[category.id];
                const parsed = rawValue === null || rawValue === undefined || rawValue === '' ? null : Number(rawValue);
                return [category.id, Number.isInteger(parsed)
                    ? Math.min(category.totalQuestions, Math.max(0, parsed))
                    : null];
            }));
            return [participantId, { categoryCorrectCounts }];
        }));
    });
    return { normalizedExams, normalizedGrades };
}

function applyRemoteExamsState(remoteExams, remoteGrades, silent = true) {
    const { normalizedExams, normalizedGrades } = normalizeServerExamsPayload({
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

    const prevExamsJson = JSON.stringify(appState.exams);
    const nextExamsJson = JSON.stringify(normalizedExams);
    const prevGradesJson = JSON.stringify(appState.grades);
    const nextGradesJson = JSON.stringify(normalizedGrades);
    const examsChanged = prevExamsJson !== nextExamsJson;
    const gradesChanged = prevGradesJson !== nextGradesJson;

    if (silent && !examsChanged && !gradesChanged) {
        return false;
    }

    const hadActiveId = appState.activeExamId;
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
                try { restoredEl.setSelectionRange(selStart, selEnd); } catch {}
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
            applyRemoteExamsState(result.exams, result.grades, true);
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
        applyRemoteExamsState(result.exams, result.grades, silent);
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

function sanitizeExamFolderName(title) {
    return title.replace(/[<>:"/\\|?*\x00-\x1F]/g, '').trim().replace(/[. ]+$/g, '') || 'Exam';
}

function createExamFolderName(title) {
    return sanitizeExamFolderName(title);
}

async function createExamFolder(examPayload) {
    const title = typeof examPayload === 'string' ? examPayload : examPayload.title;
    const folderName = createExamFolderName(title);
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
            await rootDir.getDirectoryHandle(folderName, { create: true });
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
    const newFolderName = createExamFolderName(newTitle);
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
            setParticipantWorkbookStatus('Loading data from data_peserta.xlsx...', 'saving');
            await loadParticipantsFromLocalServer();
        } catch (error) {
            console.error('Unable to load participants from local workbook server:', error);
            setParticipantWorkbookStatus(`Failed to read data_peserta.xlsx: ${error.message}`, 'error');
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
            unit: columns.unit < 0 ? '' : String(row[columns.unit] || '').trim(),
            originalOrder: r
        });
    }

    if (imported.length === 0) throw new Error('No valid participant rows found in the Excel file.');

    appState.participants = sortByRank(imported);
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
        applyRemoteExamsState(result.exams, result.grades, silent);
    } else {
        saveState();
        const activeEl = document.activeElement;
        const focusedId = activeEl && activeEl.classList?.contains('grade-input') ? activeEl.id : null;
        renderAll();
        if (focusedId) {
            const restored = document.getElementById(focusedId);
            if (restored) restored.focus();
        }
    }

    setParticipantWorkbookStatus(`Connected: data_peserta.xlsx (${sorted.length} participants)`, 'connected');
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
            showToast('Participants reloaded from data_peserta.xlsx.', 'success');
        } catch (error) {
            console.error('Unable to reload participants from workbook server:', error);
            setParticipantWorkbookStatus(`Failed to read Excel: ${error.message}`, 'error');
            showToast(`Failed to read Excel file: ${error.message}`, 'error');
        }
        return;
    }
    if (!participantWorkbookHandle) {
        showToast('Please connect data_peserta.xlsx first.', 'warning');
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
    setParticipantWorkbookStatus('Saving changes to data_peserta.xlsx...', 'saving');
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
                setParticipantWorkbookStatus(`Saved to data_peserta.xlsx (${result.count} participants).`, 'connected');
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
                setParticipantWorkbookStatus(`Connected to ${handle.name}. Last saved ${new Date().toLocaleTimeString()}.`, 'connected');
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
    if (columns.position < 0) columns.position = Math.max(aoa[headerRowIdx].length, 1);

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
    const mappedColumns = [columns.name, columns.nrp, columns.rank, columns.position, columns.unit, columns.number].filter(index => index >= 0);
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

    if (aoa[headerRowIdx][columns.position] === undefined || !String(aoa[headerRowIdx][columns.position] || '').trim()) {
        const headerCell = getOrCreateWorkbookCell(xmlDocument, headerRow, columns.position, namespace);
        setWorkbookCellValue(xmlDocument, headerCell, 'Jabatan', namespace, true);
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

function getActiveExam() {
    return appState.exams.find(e => e.id === appState.activeExamId) || appState.exams[0];
}

// =========================================================================
// 3. SCORING & RANKING ENGINE (100-POINT SCALE)
// =========================================================================
function getExamScoringMode(exam) {
    if (exam?.scoringMode === 'direct') return 'direct';
    if (exam?.scoringMode === 'entryTest') return 'entryTest';
    return 'questions';
}

function getExamTotalQuestionCount(exam) {
    if (getExamScoringMode(exam) === 'entryTest') {
        return (exam.categories || []).reduce((sum, category) => sum + (parseInt(category.totalQuestions, 10) || 0), 0);
    }
    return Math.max(1, parseInt(exam?.questionCount, 10) || 1);
}

function getExamMinimumTotalCorrect(exam) {
    if (getExamScoringMode(exam) !== 'entryTest') return 0;
    return (exam.categories || []).reduce(
        (sum, category) => sum + Math.max(0, parseInt(category.minCorrect, 10) || 0),
        0
    );
}

function getExamPassingScore(exam) {
    if (getExamScoringMode(exam) === 'entryTest') {
        const totalQuestions = getExamTotalQuestionCount(exam);
        const passingCorrect = getExamMinimumTotalCorrect(exam);
        return totalQuestions > 0
            ? formatCleanNumber((Math.min(totalQuestions, passingCorrect) / totalQuestions) * 100)
            : 0;
    }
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
        const score = Math.min(100, Math.max(0, parseFloat(record.directScore) || 0));
        const cleanScore = formatCleanNumber(score);
        const isPassed = cleanScore >= passingScore;
        return {
            isGraded: true,
            mode: 'direct',
            correctCount: null,
            wrongCount: null,
            totalQuestions: null,
            directScore: cleanScore,
            passingScore,
            isPassed,
            status: isPassed ? 'Passed' : 'Failed',
            finalScore: cleanScore,
            detailText: '0–100 Scale'
        };
    }

    if (mode === 'entryTest') {
        const categories = exam.categories || [];
        const totalQ = getExamTotalQuestionCount(exam);
        const rawCounts = record?.categoryCorrectCounts || {};
        const categoryCorrectCounts = {};
        let totalCorrect = 0;
        let hasAnyScore = false;
        let isGraded = categories.length > 0;
        categories.forEach(category => {
            const rawValue = rawCounts[category.id];
            const isEntered = rawValue !== null && rawValue !== undefined && rawValue !== '' && Number.isInteger(Number(rawValue));
            const value = isEntered
                ? Math.min(category.totalQuestions, Math.max(0, Number(rawValue)))
                : null;
            categoryCorrectCounts[category.id] = value;
            if (value !== null) {
                totalCorrect += value;
                hasAnyScore = true;
            } else {
                isGraded = false;
            }
        });
        const cleanCorrect = formatCleanNumber(totalCorrect);
        const wrongCount = formatCleanNumber(Math.max(0, totalQ - cleanCorrect));
        const finalScore = hasAnyScore && totalQ > 0
            ? formatCleanNumber((cleanCorrect / totalQ) * 100)
            : 0;
        const failedCategories = categories
            .filter(category => categoryCorrectCounts[category.id] !== null &&
                categoryCorrectCounts[category.id] < category.minCorrect)
            .map(category => ({
                name: category.name,
                correct: categoryCorrectCounts[category.id],
                minCorrect: category.minCorrect
            }));
        const isPassed = isGraded &&
            cleanCorrect >= getExamMinimumTotalCorrect(exam) &&
            failedCategories.length === 0;

        return {
            isGraded,
            mode: 'entryTest',
            correctCount: cleanCorrect,
            wrongCount,
            totalQuestions: totalQ,
            directScore: null,
            categoryCorrectCounts,
            hasAnyScore,
            failedCategories,
            passingScore,
            isPassed: isGraded ? isPassed : null,
            status: isGraded ? (isPassed ? 'Passed' : 'Failed') : 'Pending',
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
    const isPassed = cleanFinal >= passingScore;

    return {
        isGraded: true,
        mode: 'questions',
        correctCount: formatCleanNumber(correct),
        wrongCount: wrong,
        totalQuestions: totalQ,
        directScore: null,
        passingScore,
        isPassed,
        status: isPassed ? 'Passed' : 'Failed',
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
    list.forEach((item, index) => {
        if (!item.isGraded) {
            item.rankNumber = null;
        } else {
            if (lastScore === null || item.finalScore < lastScore) {
                currentRank = index + 1;
                lastScore = item.finalScore;
            }
            item.rankNumber = currentRank;
        }
    });

    return list;
}

function computeRankedList(exam) {
    const list = appState.participants.map(p => ({
        ...p,
        ...evaluateParticipantScore(exam, p.id)
    }));
    return sortAndAssignRanks(list);
}

function computeOverallRankedList() {
    const exams = appState.exams || [];
    const avgPassingScore = exams.length > 0
        ? formatCleanNumber(exams.reduce((sum, exam) => sum + getExamPassingScore(exam), 0) / exams.length)
        : 75;
    const list = appState.participants.map(p => {
        let gradedExamCount = 0;
        let scoreSum = 0;
        const perExamScores = {};

        exams.forEach(exam => {
            const res = evaluateParticipantScore(exam, p.id);
            perExamScores[exam.id] = res;
            if (res.isGraded) {
                gradedExamCount++;
                scoreSum += res.finalScore;
            }
        });

        const isGraded = gradedExamCount > 0;
        const finalScore = isGraded ? formatCleanNumber(scoreSum / exams.length) : 0;
        const isPassed = isGraded ? finalScore >= avgPassingScore : null;

        return {
            ...p,
            isGraded,
            mode: 'overall',
            gradedExamCount,
            totalExams: exams.length,
            perExamScores,
            passingScore: avgPassingScore,
            isPassed,
            status: isGraded ? (isPassed ? 'Passed' : 'Failed') : 'Pending',
            finalScore,
            detailText: `${gradedExamCount} / ${exams.length}`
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
        if (!btnEl) return;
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

function openMobileSidebar() {
    document.getElementById('appSidebar').classList.remove('-translate-x-full');
    document.getElementById('sidebarBackdrop').classList.remove('hidden');
}

function closeMobileSidebar() {
    document.getElementById('appSidebar').classList.add('-translate-x-full');
    document.getElementById('sidebarBackdrop').classList.add('hidden');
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
    closeMobileSidebar();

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

    populateSatradFilterDropdowns();
    populateRankingExamFilter();

    if (resolvedTab === 'grading') {
        renderChromeAndMetrics();
        renderGradingTable();
    } else if (resolvedTab === 'ranking') {
        renderRankingTab();
    } else if (resolvedTab === 'participants') {
        const masterBtn = document.getElementById('downloadLiveWorkbookBtn');
        if (masterBtn) masterBtn.classList.toggle('hidden', !usesSharedServer());
        renderParticipantsTable();
    }
    lucide.createIcons();
}

function renderAll() {
    renderChromeAndMetrics();
    populateSatradFilterDropdowns();
    populateRankingExamFilter();
    renderGradingTable();
    renderRankingTab();
    renderParticipantsTable();
    lucide.createIcons();
}

function renderChromeAndMetrics() {
    const exam = getActiveExam();
    const select = document.getElementById('activeExamSelect');
    const gradingExamSelect = document.getElementById('gradingExamFilter');
    const hasExam = Boolean(exam);
    select.disabled = !hasExam;
    document.getElementById('configureExamBtn').disabled = !hasExam;
    document.getElementById('deleteExamBtn').disabled = !hasExam;

    if (gradingExamSelect) {
        gradingExamSelect.disabled = !hasExam;
        gradingExamSelect.innerHTML = hasExam
            ? appState.exams.map(e => {
                const mode = getExamScoringMode(e);
                const badge = mode === 'direct'
                    ? 'Direct Score'
                    : (mode === 'entryTest'
                        ? `${(e.categories || []).length} Categories, ${getExamTotalQuestionCount(e)} Qs`
                        : `${e.questionCount} Qs`);
                return `<option value="${escapeHtml(e.id)}" ${e.id === exam.id ? 'selected' : ''}>${escapeHtml(e.title)} (${badge})</option>`;
            }).join('')
            : '<option value="">No Exams</option>';
    }

    if (!exam) {
        select.innerHTML = '<option value="">No Exams</option>';
        document.getElementById('headerExamTitle').textContent = 'No Exams';
        document.getElementById('headerQuestionBadge').textContent = 'Create an exam to start';
        document.getElementById('headerFormulaHint').textContent = 'No active exam';
        document.getElementById('headerProgressBar').style.width = '0%';
        document.getElementById('headerProgressText').textContent = '0/0 Graded';
        document.getElementById('sidebar-badge-graded').textContent = '0/0';
        document.getElementById('sidebar-badge-participants').textContent = appState.participants.length;
        setGradingKpiMetrics({
            total: appState.participants.length,
            graded: '0',
            gradedHtml: '0% completed',
            pending: '0',
            mean: '0.00'
        });
        return;
    }

    // Exam Selector Dropdown
    select.innerHTML = appState.exams.map(e => {
        const mode = getExamScoringMode(e);
        const badge = mode === 'direct'
            ? 'Direct Score'
            : (mode === 'entryTest'
                ? `${(e.categories || []).length} Categories, ${getExamTotalQuestionCount(e)} Qs`
                : `${e.questionCount} Qs`);
        return `<option value="${e.id}" ${e.id === exam.id ? 'selected' : ''}>${escapeHtml(e.title)} (${badge})</option>`;
    }).join('');

    // Top Workspace Header
    const mode = getExamScoringMode(exam);
    const passingScore = getExamPassingScore(exam);
    document.getElementById('headerExamTitle').textContent = exam.title;
    if (mode === 'direct') {
        document.getElementById('headerQuestionBadge').textContent = 'Direct Score';
        document.getElementById('headerFormulaHint').textContent = `Mode: Direct Score (0–100) • Passing Score: ${passingScore}`;
    } else if (mode === 'entryTest') {
        document.getElementById('headerQuestionBadge').textContent = 'Entry Test';
        document.getElementById('headerFormulaHint').textContent =
            `${getExamTotalQuestionCount(exam)} questions across ${(exam.categories || []).length} categories • minimum ${getExamMinimumTotalCorrect(exam)} correct in total; every category must pass`;
    } else {
        document.getElementById('headerQuestionBadge').textContent = `${exam.questionCount} Questions`;
        document.getElementById('headerFormulaHint').textContent = `Scale: (Correct ÷ ${exam.questionCount}) × 100 • Passing Score: ${passingScore}`;
    }

    // Live Progress & KPI Strip Metrics
    const totalParticipants = appState.participants.length;
    let gradedCount = 0;
    let passedCount = 0;
    let failedCount = 0;
    let scoreSum = 0;

    appState.participants.forEach(p => {
        const res = evaluateParticipantScore(exam, p.id);
        if (res.isGraded) {
            gradedCount++;
            scoreSum += res.finalScore;
            if (res.isPassed) passedCount++;
            else failedCount++;
        }
    });

    const pendingCount = Math.max(0, totalParticipants - gradedCount);
    const pct = totalParticipants > 0 ? Math.round((gradedCount / totalParticipants) * 100) : 0;
    const meanScore = gradedCount > 0 ? (scoreSum / gradedCount).toFixed(2) : '0.00';

    document.getElementById('headerProgressBar').style.width = `${pct}%`;
    document.getElementById('headerProgressText').textContent = `${gradedCount}/${totalParticipants} Graded`;
    document.getElementById('sidebar-badge-graded').textContent = `${gradedCount}/${totalParticipants}`;
    document.getElementById('sidebar-badge-participants').textContent = totalParticipants;

    // Score Entry KPI Strip
    setGradingKpiMetrics({
        total: totalParticipants,
        graded: gradedCount,
        gradedHtml: gradedCount > 0
            ? `<span class="text-emerald-600 font-semibold">${passedCount} Passed</span> • <span class="text-rose-600 font-semibold">${failedCount} Failed</span>`
            : '0% completed',
        pending: pendingCount,
        mean: meanScore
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

function populateSatradFilterDropdowns() {
    const uniqueUnits = Array.from(new Set(
        appState.participants
            .map(p => (p.unit || '').trim())
            .filter(Boolean)
    )).sort((a, b) => a.localeCompare(b));

    const filterIds = ['gradingSatradFilter', 'rankingSatradFilter'];
    filterIds.forEach(elId => {
        const selectEl = document.getElementById(elId);
        if (!selectEl) return;
        const previousVal = selectEl.value;
        selectEl.innerHTML = `<option value="all">All Units (${uniqueUnits.length})</option>` +
            uniqueUnits.map(u => `<option value="${escapeHtml(u)}">${escapeHtml(u)}</option>`).join('');
        if (previousVal === 'all' || uniqueUnits.includes(previousVal)) {
            selectEl.value = previousVal;
        } else {
            selectEl.value = 'all';
        }
    });
}

function populateRankingExamFilter() {
    const selectEl = document.getElementById('rankingExamFilter');
    if (!selectEl) return;
    const previousVal = selectEl.value || 'all';
    selectEl.innerHTML = `<option value="all">All Exams (${appState.exams.length})</option>` +
        appState.exams.map(e => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.title)}</option>`).join('');
    if (previousVal === 'all' || appState.exams.some(e => e.id === previousVal)) {
        selectEl.value = previousVal;
    } else {
        selectEl.value = 'all';
    }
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
        thead.innerHTML = '';
        emptyState.classList.add('hidden');
        tbody.innerHTML = `<tr><td colspan="7" class="py-12 px-4 text-center">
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
        thead.innerHTML = '';
        tbody.innerHTML = '';
        emptyState.classList.remove('hidden');
        return;
    }
    emptyState.classList.add('hidden');

    const searchQuery = (document.getElementById('gradingSearchInput').value || '').toLowerCase().trim();
    const unitFilter = document.getElementById('gradingSatradFilter').value;
    const statusFilter = document.getElementById('gradingStatusFilter').value;

    const filteredParticipants = sortByRank(appState.participants).filter(p => {
        const matchText =
            (p.name || '').toLowerCase().includes(searchQuery) ||
            (p.nrp || '').toLowerCase().includes(searchQuery) ||
            (p.rank || '').toLowerCase().includes(searchQuery) ||
            (p.position || '').toLowerCase().includes(searchQuery) ||
            (p.unit || '').toLowerCase().includes(searchQuery);
        if (!matchText) return false;

        if (unitFilter !== 'all' && (p.unit || '').trim() !== unitFilter) return false;

        const evalRes = evaluateParticipantScore(exam, p.id);
        if (statusFilter === 'passed') return evalRes.isGraded && evalRes.isPassed;
        if (statusFilter === 'failed') return evalRes.isGraded && !evalRes.isPassed;
        if (statusFilter === 'ungraded') return !evalRes.isGraded;
        return true;
    });

    const mode = getExamScoringMode(exam);
    const isDirectMode = mode === 'direct';
    const isEntryTest = mode === 'entryTest';
    const categories = isEntryTest ? (exam.categories || []) : [];
    const gradingColSpan = isEntryTest ? 6 + categories.length : 7;

    thead.innerHTML = `<tr>
        <th class="py-3 px-2 w-8 text-center">#</th>
        <th class="py-3 px-2 min-w-[110px]">Personnel ID</th>
        <th class="py-3 px-2 min-w-[80px]">Military Rank</th>
        <th class="py-3 px-2 min-w-[140px]">Full Name</th>
        <th class="py-3 px-2 min-w-[95px]">Unit</th>
        ${isEntryTest
            ? categories.map(category => `<th class="py-3 px-2 text-center min-w-[130px]">
                ${escapeHtml(category.name)}
                <span class="block text-[10px] font-medium normal-case">Min ${category.minCorrect} / ${category.totalQuestions}</span>
            </th>`).join('')
            : `<th class="py-3 px-2 text-center min-w-[180px]">${isDirectMode ? 'Direct Score (0–100)' : 'Correct Answers'}</th>`}
        <th class="py-3 px-2 text-right min-w-[125px]">Final Score (0–100)</th>
    </tr>`;

    if (filteredParticipants.length === 0) {
        tbody.innerHTML = `<tr><td colspan="${gradingColSpan}" class="py-10 text-center text-slate-500 text-xs sm:text-sm">No participants match your search or filter criteria.</td></tr>`;
        return;
    }

    const examGrades = appState.grades[exam.id] || {};

    tbody.innerHTML = filteredParticipants.map((p, idx) => {
        const record = examGrades[p.id] || {};
        const evalRes = evaluateParticipantScore(exam, p.id);
        const scoreIsVisible = evalRes.isGraded || (isEntryTest && evalRes.hasAnyScore);
        const barWidth = scoreIsVisible ? Math.min(100, Math.max(0, evalRes.finalScore)) : 0;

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
                    <input type="number" step="any" min="0" max="100"
                        id="input-direct-${p.id}"
                        data-field="direct"
                        value="${directVal}"
                        oninput="updateDirectScore('${p.id}', this.value, this)"
                        onkeydown="handleGridKeydown(event, this)"
                        placeholder="-"
                        class="grade-input grade-input-direct w-20 h-7 text-center text-xs sm:text-sm font-mono font-bold rounded-lg border border-slate-200 bg-white focus:border-brand-600 focus:ring-2 focus:ring-brand-600/15 outline-none transition">
                    <button type="button" id="btn-inc-${p.id}" onclick="adjustDirectScore('${p.id}', 1)" title="Increase by 1"
                        ${directVal !== '' && Number(directVal) >= 100 ? 'disabled' : ''}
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
                return `<td class="py-3 px-2 text-center">
                    <input type="number" step="1" min="0" max="${category.totalQuestions}"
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
                ${p.unit ? `<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-200/80">${escapeHtml(p.unit)}</span>` : '<span class="text-slate-400">-</span>'}
            </td>
            ${categoryInputCellsHtml}
            <td class="py-3 px-2">
                <div class="flex flex-col w-full">
                    <div class="flex items-center justify-between gap-2 w-full">
                        <span id="pass-badge-${p.id}" class="shrink-0">${renderPassBadgeHtml(evalRes.status)}</span>
                        <span id="final-score-${p.id}" class="font-mono tabular-nums font-bold text-sm sm:text-base ${!scoreIsVisible ? 'text-slate-300' : (!evalRes.isGraded ? 'text-brand-600' : (evalRes.isPassed ? 'text-emerald-700' : 'text-rose-600'))}">
                            ${scoreIsVisible ? evalRes.finalScore : '—'}
                        </span>
                    </div>
                    <div id="failed-categories-${p.id}" class="mt-1 text-[10px] leading-tight text-rose-700 whitespace-normal break-words max-w-[220px] ${evalRes.failedCategories?.length ? '' : 'hidden'}">
                        ${evalRes.failedCategories?.length
                            ? `Failed categories: ${evalRes.failedCategories.map(category => `${escapeHtml(category.name)} (${category.correct}/${category.minCorrect})`).join(', ')}`
                            : ''}
                    </div>
                    <div class="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden mt-1 border border-slate-200/50">
                        <div id="score-bar-${p.id}" class="h-full rounded-full transition-all duration-200 ${!scoreIsVisible ? 'bg-transparent' : (!evalRes.isGraded ? 'bg-brand-500' : (evalRes.isPassed ? 'bg-emerald-600' : 'bg-rose-500'))}" style="width: ${barWidth}%"></div>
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
    const nextVal = Math.min(100, Math.max(0, formatCleanNumber(current + delta)));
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
    if (isNaN(parsedVal)) {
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
        100,
        inputEl,
        'Maximum direct score is 100.'
    );
}

function updateEntryTestCategoryScore(participantId, categoryId, rawValue, inputEl) {
    const exam = getActiveExam();
    const category = exam?.categories?.find(item => item.id === categoryId);
    if (!exam || getExamScoringMode(exam) !== 'entryTest' || !category) return;

    const raw = String(rawValue ?? '').trim();
    let correctCount = null;
    if (raw !== '') {
        const parsed = Number(raw);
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

function updateRowDisplayOnly(exam, participantId) {
    const evalRes = evaluateParticipantScore(exam, participantId);
    const mode = getExamScoringMode(exam);

    const passBadgeEl = document.getElementById(`pass-badge-${participantId}`);
    if (passBadgeEl) {
        passBadgeEl.innerHTML = renderPassBadgeHtml(evalRes.status);
    }

    const failedCategoriesEl = document.getElementById(`failed-categories-${participantId}`);
    if (failedCategoriesEl) {
        const failedCategories = evalRes.failedCategories || [];
        failedCategoriesEl.textContent = failedCategories.length
            ? `Failed categories: ${failedCategories.map(category => `${category.name} (${category.correct}/${category.minCorrect})`).join(', ')}`
            : '';
        failedCategoriesEl.classList.toggle('hidden', failedCategories.length === 0);
    }

    const finalEl = document.getElementById(`final-score-${participantId}`);
    if (finalEl) {
        const scoreIsVisible = evalRes.isGraded || (mode === 'entryTest' && evalRes.hasAnyScore);
        finalEl.textContent = scoreIsVisible ? evalRes.finalScore : '—';
        finalEl.className = `font-mono tabular-nums font-bold text-sm sm:text-base ${!scoreIsVisible ? 'text-slate-300' : (!evalRes.isGraded ? 'text-brand-600' : (evalRes.isPassed ? 'text-emerald-700' : 'text-rose-600'))}`;
    }

    const barEl = document.getElementById(`score-bar-${participantId}`);
    if (barEl) {
        const scoreIsVisible = evalRes.isGraded || (mode === 'entryTest' && evalRes.hasAnyScore);
        const barWidth = scoreIsVisible ? Math.min(100, Math.max(0, evalRes.finalScore)) : 0;
        barEl.style.width = `${barWidth}%`;
        barEl.className = `h-full rounded-full transition-all duration-200 ${!scoreIsVisible ? 'bg-transparent' : (!evalRes.isGraded ? 'bg-brand-500' : (evalRes.isPassed ? 'bg-emerald-600' : 'bg-rose-500'))}`;
    }

    const maxLimit = mode === 'direct' ? 100 : exam.questionCount;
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
    const totalParticipants = appState.participants.length;
    const selectedExamFilter = document.getElementById('rankingExamFilter')?.value || 'all';
    const isOverallMode = selectedExamFilter === 'all';
    const selectedExam = isOverallMode
        ? null
        : (appState.exams.find(e => e.id === selectedExamFilter) || null);
    const hasExams = appState.exams.length > 0;

    const avgEl = document.getElementById('statAvgScore');
    const avgPassingNoteEl = document.getElementById('statAvgPassingNote');
    const passedCountEl = document.getElementById('statPassedCount');
    const passedRateEl = document.getElementById('statPassedRate');
    const failedCountEl = document.getElementById('statFailedCount');
    const failedRateEl = document.getElementById('statFailedRate');
    const paginationEl = document.getElementById('rankingPagination');

    const rankingThead = document.getElementById('rankingTableHead');
    const isDirectMode = !isOverallMode && selectedExam ? getExamScoringMode(selectedExam) === 'direct' : false;
    const isEntryTestMode = !isOverallMode && selectedExam ? getExamScoringMode(selectedExam) === 'entryTest' : false;
    const middleColLabel = isOverallMode ? 'Exams Graded' : 'Correct';
    const colSpan = isDirectMode ? 8 : 9;

    if (rankingThead) {
        rankingThead.innerHTML = `<tr>
            <th class="py-3 px-4 w-16 text-center">Rank #</th>
            <th class="py-3 px-4 min-w-[145px]">Personnel ID</th>
            <th class="py-3 px-4 min-w-[100px]">Military Rank</th>
            <th class="py-3 px-4 min-w-[190px]">Full Name</th>
            <th class="py-3 px-4 min-w-[140px]">Unit</th>
            <th class="py-3 px-2 text-left min-w-[120px] whitespace-nowrap">Passing Score</th>
            ${isDirectMode ? '' : `<th class="py-3 px-4 text-center">${middleColLabel}</th>`}
            <th class="py-3 px-4 text-right">${isOverallMode ? 'Average' : 'Final Score'}</th>
            <th class="py-3 px-4 text-center">Status</th>
        </tr>`;
    }

    if (!hasExams || (!isOverallMode && !selectedExam)) {
        avgEl.textContent = '0.00';
        avgPassingNoteEl.textContent = 'Passing Score: -';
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

    const fullRankedList = isOverallMode ? computeOverallRankedList() : computeRankedList(selectedExam);
    const gradedList = fullRankedList.filter(r => r.isGraded);

    const passedCount = gradedList.filter(r => r.isPassed).length;
    const failedCount = gradedList.length - passedCount;
    const passPct = gradedList.length > 0 ? Math.round((passedCount / gradedList.length) * 100) : 0;
    const failPct = gradedList.length > 0 ? 100 - passPct : 0;
    passedCountEl.textContent = passedCount;
    passedRateEl.textContent = `${passPct}% of graded`;
    failedCountEl.textContent = failedCount;
    failedRateEl.textContent = `${failPct}% of graded`;

    if (isOverallMode) {
        const avgKkm = appState.exams.length > 0
            ? formatCleanNumber(appState.exams.reduce((sum, ex) => sum + getExamPassingScore(ex), 0) / appState.exams.length)
            : 75;
        avgPassingNoteEl.textContent = `Avg Passing Score: ${avgKkm}`;
    } else {
        avgPassingNoteEl.textContent = `Passing Score: ${getExamPassingScore(selectedExam)}`;
    }

    if (gradedList.length === 0) {
        avgEl.textContent = '0.00';
    } else {
        const scores = gradedList.map(g => g.finalScore);
        const avg = scores.reduce((a, b) => a + b, 0) / scores.length;
        avgEl.textContent = avg.toFixed(2);
    }

    // Top 3 Podium Cards
    const podiumContainer = document.getElementById('podiumContainer');
    if (gradedList.length > 0) {
        podiumContainer.classList.remove('hidden');
        podiumContainer.classList.add('grid');
        const top3 = gradedList.slice(0, 3);
        const podiumThemes = [
            {
                card: 'bg-gradient-to-br from-amber-50/90 via-white to-amber-50/40 border-amber-300/90',
                badge: 'bg-amber-500 text-white',
                label: '#1',
                icon: 'trophy',
                scoreText: 'text-amber-700'
            },
            {
                card: 'bg-gradient-to-br from-slate-100/90 via-white to-slate-50 border-slate-300/90',
                badge: 'bg-slate-600 text-white',
                label: '#2',
                icon: 'medal',
                scoreText: 'text-slate-800'
            },
            {
                card: 'bg-gradient-to-br from-orange-50/80 via-white to-amber-50/30 border-orange-200/90',
                badge: 'bg-orange-600 text-white',
                label: '#3',
                icon: 'award',
                scoreText: 'text-orange-700'
            }
        ];

        podiumContainer.innerHTML = top3.map((item, i) => {
            const theme = podiumThemes[i];
            return `<div class="p-4 rounded-xl border ${theme.card} shadow-enterprise flex items-center justify-between gap-3">
                <div class="min-w-0">
                    <div class="flex items-center gap-1.5 mb-1.5">
                        <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold ${theme.badge}">
                            <i data-lucide="${theme.icon}" class="w-3 h-3"></i> ${theme.label}
                        </span>
                        ${item.rank ? `<span class="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-white/80 text-slate-700 border border-slate-200">${escapeHtml(item.rank)}</span>` : ''}
                    </div>
                    <h3 class="text-sm font-bold text-slate-900 truncate">${escapeHtml(item.name)}</h3>
                    <p class="text-[11px] font-mono text-slate-500 truncate mt-0.5">${escapeHtml(item.nrp || '-')} • <span class="font-sans font-semibold text-brand-700">${escapeHtml(item.unit || '-')}</span></p>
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

    // Filter Leaderboard Table
    const rankingQuery = (document.getElementById('rankingSearchInput')?.value || '').toLowerCase().trim();
    const rankingUnit = document.getElementById('rankingSatradFilter')?.value || 'all';
    const filterKey = `${selectedExamFilter}|${rankingUnit}|${rankingQuery}`;
    if (filterKey !== lastRankingFilterKey) {
        rankingCurrentPage = 1;
        lastRankingFilterKey = filterKey;
    }

    const filteredRanked = fullRankedList.filter(item => {
        const matchText =
            (item.name || '').toLowerCase().includes(rankingQuery) ||
            (item.nrp || '').toLowerCase().includes(rankingQuery) ||
            (item.rank || '').toLowerCase().includes(rankingQuery) ||
            (item.position || '').toLowerCase().includes(rankingQuery) ||
            (item.unit || '').toLowerCase().includes(rankingQuery);
        if (!matchText) return false;
        if (rankingUnit !== 'all' && (item.unit || '').trim() !== rankingUnit) return false;
        return true;
    });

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
            rankBadge = `<span class="inline-flex items-center justify-center px-2.5 py-1 rounded-full bg-amber-100 text-amber-800 font-mono text-xs font-extrabold border border-amber-300">#1</span>`;
        } else if (item.rankNumber === 2) {
            rankBadge = `<span class="inline-flex items-center justify-center px-2.5 py-1 rounded-full bg-slate-200 text-slate-800 font-mono text-xs font-extrabold border border-slate-300">#2</span>`;
        } else if (item.rankNumber === 3) {
            rankBadge = `<span class="inline-flex items-center justify-center px-2.5 py-1 rounded-full bg-orange-100 text-orange-800 font-mono text-xs font-extrabold border border-orange-300">#3</span>`;
        } else if (item.rankNumber !== null) {
            rankBadge = `<span class="inline-flex items-center justify-center px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 font-mono text-xs font-bold border border-slate-200">#${item.rankNumber}</span>`;
        }

        return `<tr class="hover:bg-slate-50/90 transition ${!item.isGraded ? 'opacity-55' : ''}">
            <td class="py-3 px-4 text-center">${rankBadge}</td>
            <td class="py-3 px-4 font-mono tabular-nums text-xs font-medium text-slate-700 whitespace-nowrap">${escapeHtml(item.nrp || '-')}</td>
            <td class="py-3 px-4 text-xs whitespace-nowrap">
                ${item.rank ? `<span class="inline-flex items-center px-2 py-0.5 rounded-md bg-brand-50 text-brand-700 border border-brand-200/70 font-semibold">${escapeHtml(item.rank)}</span>` : '<span class="text-slate-400">-</span>'}
            </td>
            <td class="py-3 px-4 font-semibold text-slate-900 leading-snug">${escapeHtml(item.name)}</td>
            <td class="py-3 px-4 text-xs font-medium text-slate-600 whitespace-nowrap">
                ${item.unit ? `<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-200/80">${escapeHtml(item.unit)}</span>` : '<span class="text-slate-400">-</span>'}
            </td>
            <td class="py-3 px-2 text-left font-mono tabular-nums text-xs font-semibold text-slate-600 whitespace-nowrap">${item.passingScore}</td>
            ${isDirectMode ? '' : `<td class="py-3 px-4 text-center font-mono text-xs font-medium text-slate-600">${item.detailText}</td>`}
            <td class="py-3 px-4 text-right font-mono tabular-nums font-bold text-sm sm:text-base ${!item.isGraded ? (isEntryTestMode && item.hasAnyScore ? 'text-brand-600' : 'text-slate-400') : (item.isPassed ? 'text-emerald-700' : 'text-rose-600')}">
                ${item.isGraded || (isEntryTestMode && item.hasAnyScore) ? item.finalScore : '—'}
            </td>
            <td class="py-3 px-4 text-center">
                ${item.isGraded || (isEntryTestMode && item.hasAnyScore) ? renderPassBadgeHtml(item.status) : '<span class="text-xs font-mono text-slate-400">—</span>'}
                ${isEntryTestMode && item.failedCategories?.length
                    ? `<div class="mt-1 text-[10px] leading-tight text-rose-700 whitespace-normal">${item.failedCategories.map(category => `${escapeHtml(category.name)} (${category.correct}/${category.minCorrect})`).join(', ')}</div>`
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
let lastParticipantSearchQuery = '';

function setParticipantsPage(page) {
    participantsCurrentPage = Math.max(1, page);
    renderParticipantsTable();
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

    const query = (document.getElementById('participantSearchInput').value || '').toLowerCase().trim();
    if (query !== lastParticipantSearchQuery) {
        participantsCurrentPage = 1;
        lastParticipantSearchQuery = query;
    }

    const filtered = sortByRank(appState.participants).filter(p =>
        (p.name || '').toLowerCase().includes(query) ||
        (p.nrp || '').toLowerCase().includes(query) ||
        (p.rank || '').toLowerCase().includes(query) ||
        (p.position || '').toLowerCase().includes(query) ||
        (p.unit || '').toLowerCase().includes(query)
    );

    if (filtered.length === 0) {
        if (paginationEl) paginationEl.classList.add('hidden');
        const isWorkbookEmpty = appState.participants.length === 0 && !query;
        tbody.innerHTML = isWorkbookEmpty
            ? `<tr><td colspan="6" class="py-10 px-4 text-center">
                <p class="text-sm font-semibold text-slate-700">No participants loaded</p>
                <p class="mt-1 text-xs text-slate-500">Select data_peserta.xlsx to display participants here.</p>
                <button onclick="connectParticipantWorkbook()" class="mt-3 px-4 py-2 rounded-lg bg-brand-600 text-white text-xs font-semibold hover:bg-brand-700 transition cursor-pointer">Select data_peserta.xlsx</button>
            </td></tr>`
            : `<tr><td colspan="6" class="py-10 text-center text-slate-500 text-xs sm:text-sm">No participants match this search.</td></tr>`;
        return;
    }

    const totalPages = Math.max(1, Math.ceil(filtered.length / PARTICIPANTS_PER_PAGE));
    participantsCurrentPage = Math.min(Math.max(1, participantsCurrentPage), totalPages);
    const startIndex = (participantsCurrentPage - 1) * PARTICIPANTS_PER_PAGE;
    const pageItems = filtered.slice(startIndex, startIndex + PARTICIPANTS_PER_PAGE);

    tbody.innerHTML = pageItems.map((p, idx) => `
        <tr class="hover:bg-slate-50/90 transition">
            <td class="py-3 px-4 text-center text-xs font-mono font-medium text-slate-400">${startIndex + idx + 1}</td>
            <td class="py-3 px-4 font-mono tabular-nums text-xs font-medium text-slate-700 whitespace-nowrap">${escapeHtml(p.nrp || '-')}</td>
            <td class="py-3 px-4 text-xs whitespace-nowrap">
                ${p.rank ? `<span class="inline-flex items-center px-2 py-0.5 rounded-md bg-brand-50 text-brand-700 border border-brand-200/70 font-semibold">${escapeHtml(p.rank)}</span>` : '<span class="text-slate-400">-</span>'}
            </td>
            <td class="py-3 px-4 font-semibold text-slate-900 leading-snug">${escapeHtml(p.name)}</td>
            <td class="py-3 px-4 text-xs font-medium text-slate-600 whitespace-nowrap">
                ${p.unit ? `<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-200/80">${escapeHtml(p.unit)}</span>` : '<span class="text-slate-400">-</span>'}
            </td>
            <td class="py-3 px-4 text-center">
                <div class="inline-flex items-center justify-center gap-1">
                    <button onclick="openEditParticipantModal('${p.id}')" title="Edit Participant" class="p-1.5 text-slate-400 hover:text-brand-600 hover:bg-brand-50 rounded-lg transition cursor-pointer">
                        <i data-lucide="pencil" class="w-4 h-4"></i>
                    </button>
                    <button onclick="deleteParticipant('${p.id}')" title="Delete Participant" class="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition cursor-pointer">
                        <i data-lucide="trash-2" class="w-4 h-4"></i>
                    </button>
                </div>
            </td>
        </tr>
    `).join('');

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
    for (let r = 1; r <= rows.length; r++) {
        const cellAddr = `E${r + 1}`;
        if (ws[cellAddr]) {
            ws[cellAddr].t = 's';
            ws[cellAddr].z = '@';
            ws[cellAddr].v = String(ws[cellAddr].v ?? '');
        }
    }
    ws['!cols'] = [{ wch: 6 }, { wch: 32 }, { wch: 20 }, { wch: 36 }, { wch: 30 }, { wch: 24 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Participants');
    XLSX.writeFile(wb, filename);
}

function downloadParticipantTemplate() {
    const templateData = [
        {
            'No': 1,
            'Full Name': 'John Anderson',
            'Military Rank': 'Lt. Col.',
            'Position': 'Radar Unit Commander',
            'Personnel ID': '531850',
            'Unit': 'Radar Unit 201'
        },
        {
            'No': 2,
            'Full Name': 'David Miller',
            'Military Rank': 'Pvt.',
            'Position': 'Operations Specialist',
            'Personnel ID': '3125104030562829',
            'Unit': 'Radar Unit 403'
        }
    ];
    exportParticipantRowsToWorkbook(templateData, 'Participant_Import_Template.xlsx');
    showToast('Sample Excel template downloaded.', 'success');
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
        'Position': p.position || '',
        'Personnel ID': String(p.nrp || ''),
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
        link.download = 'data_peserta.xlsx';
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showToast('Downloaded live data_peserta.xlsx.', 'success');
    } catch (error) {
        if (error.message !== 'Authentication required.') {
            showToast(`Failed to download data_peserta.xlsx: ${error.message}`, 'error');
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
                    h.includes('nrp') || h.includes('nip') || h.includes('satuan kerja') || h.includes('satrad') || h.includes('unit') || h.includes('pangkat')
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

                const unitVal = unitColIdx !== -1 ? String(row[unitColIdx] || '').trim() : '';

                let id = createParticipantId(nrpVal, r);
                if (usedIds.has(id)) id = `${id}_${r}`;
                usedIds.add(id);
                const existingParticipant = appState.participants.find(participant =>
                    String(participant.nrp || '').trim() === nrpVal
                );
                migrateParticipantGrades(existingParticipant?.id, id);
                imported.push({
                    id,
                    nrp: nrpVal,
                    rank: rankVal,
                    name: nameVal,
                    position: posVal,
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
        const match = key.match(/^entry_category_(\d+)_total_(\d+)_min_(\d+)_name_(.+)$/);
        if (!match) return;
        const order = Number(match[1]);
        const totalQuestions = Number(match[2]);
        const minCorrect = Number(match[3]);
        const name = match[4].split('_').filter(Boolean).map(part => part[0].toUpperCase() + part.slice(1)).join(' ');
        if (!Number.isInteger(order) || !Number.isInteger(totalQuestions) || totalQuestions < 1 ||
            !Number.isInteger(minCorrect) || minCorrect < 0 || minCorrect > totalQuestions || !name) {
            throw new Error(`Invalid Entry Test category column: "${header}".`);
        }
        categories.push({
            order,
            columnIndex,
            id: `entry_category_${order}`,
            name,
            totalQuestions,
            minCorrect
        });
    });
    return categories.sort((a, b) => a.order - b.order);
}

function parseEntryTestScoreImport(aoa, worksheet, participants, activeExam = null) {
    let headerRowIdx = -1;
    let nrpIdx = -1;
    let categories = [];
    const nrpAliases = ['nrp', 'personnel_id', 'nip', 'service_id', 'employee_id', 'id'];
    for (let rowIndex = 0; rowIndex < Math.min(30, aoa.length); rowIndex++) {
        const row = aoa[rowIndex] || [];
        const keys = row.map(normalizeScoreHeaderKey);
        const candidateNrpIdx = nrpAliases.map(alias => keys.indexOf(alias)).find(index => index !== -1);
        if (candidateNrpIdx === undefined) continue;
        const candidateCategories = getEntryTestImportCategories(row);
        if (candidateCategories.length) {
            headerRowIdx = rowIndex;
            nrpIdx = candidateNrpIdx;
            categories = candidateCategories;
            break;
        }
    }
    if (headerRowIdx === -1) {
        throw new Error('Entry Test import requires an NRP column and category columns from the Entry Test template.');
    }
    if (categories.length === 0 || categories.length > 500) {
        throw new Error('Entry Test import must contain between 1 and 500 category columns.');
    }
    if (categories.some((category, index) => category.order !== index + 1)) {
        throw new Error('Entry Test category columns must be numbered consecutively starting at 1.');
    }
    if (activeExam && getExamScoringMode(activeExam) === 'entryTest') {
        const configured = activeExam.categories || [];
        const matches = configured.length === categories.length && configured.every((category, index) =>
            category.totalQuestions === categories[index].totalQuestions &&
            category.minCorrect === categories[index].minCorrect &&
            normalizeScoreHeaderKey(category.name) === normalizeScoreHeaderKey(categories[index].name)
        );
        if (!matches) {
            throw new Error('The imported category definitions do not match the active Entry Test. Download its template and try again.');
        }
        categories = categories.map((category, index) => ({ ...category, id: configured[index].id, name: configured[index].name }));
    }

    const participantByNrp = new Map();
    (participants || []).forEach(participant => {
        const key = String(participant.nrp || '').trim();
        if (key) participantByNrp.set(key, participant);
    });
    const importedGrades = {};
    const unmatchedNrps = [];
    let matchedRowCount = 0;
    let clampedCount = 0;
    let hasNumericScore = false;
    for (let rowIndex = headerRowIdx + 1; rowIndex < aoa.length; rowIndex++) {
        const row = aoa[rowIndex];
        if (!row || row.every(cell => String(cell ?? '').trim() === '')) continue;
        const nrpAddress = XLSX.utils.encode_cell({ r: rowIndex, c: nrpIdx });
        const nrp = extractExactNrpString(worksheet[nrpAddress], row[nrpIdx]);
        if (!nrp || ['nrp', 'personnel id'].includes(nrp.toLowerCase())) continue;
        const participant = participantByNrp.get(nrp);
        if (!participant) {
            unmatchedNrps.push(nrp);
            continue;
        }
        matchedRowCount++;
        const categoryCorrectCounts = {};
        categories.forEach(category => {
            const parsed = parseStrictScoreNumber(row[category.columnIndex]);
            if (parsed.invalid) throw new Error(`Invalid ${category.name} score at row ${rowIndex + 1}.`);
            if (parsed.isEmpty) {
                categoryCorrectCounts[category.id] = null;
                return;
            }
            if (!Number.isInteger(parsed.value) || parsed.value < 0) {
                throw new Error(`${category.name} score at row ${rowIndex + 1} must be a non-negative whole number.`);
            }
            if (parsed.value > category.totalQuestions) clampedCount++;
            categoryCorrectCounts[category.id] = Math.min(category.totalQuestions, parsed.value);
            hasNumericScore = true;
        });
        importedGrades[participant.id] = { categoryCorrectCounts };
    }
    if (matchedRowCount === 0) {
        throw new Error('No rows matched any registered Personnel ID (NRP) in Participant Database.');
    }
    if (!hasNumericScore) {
        throw new Error('No numeric category scores found for matched participants.');
    }
    const questionCount = categories.reduce((sum, category) => sum + category.totalQuestions, 0);
    const overallPassingCorrect = categories.reduce((sum, category) => sum + category.minCorrect, 0);
    return {
        scoringMode: 'entryTest',
        categories: categories.map(({ id, name, totalQuestions, minCorrect }) => ({ id, name, totalQuestions, minCorrect })),
        questionCount,
        overallPassingCorrect,
        passingScore: questionCount > 0 ? formatCleanNumber((overallPassingCorrect / questionCount) * 100) : 0,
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
        const totalQIdx = matchIdx(rowKeys, totalQAliases);
        const passingIdx = matchIdx(rowKeys, passingAliases);
        const correctIdx = matchIdx(rowKeys, correctAliases);
        const scoreIdx = matchIdx(rowKeys, directAliases);

        const hits = scoringMode === 'questions'
            ? [nrpIdx, totalQIdx, passingIdx, correctIdx].filter(i => i !== -1).length
            : [nrpIdx, scoreIdx, passingIdx].filter(i => i !== -1).length;

        if (hits > bestHits) {
            bestHits = hits;
            best = { headerRowIdx: r, nrpIdx, totalQIdx, passingIdx, correctIdx, scoreIdx };
        }
        if ((scoringMode === 'questions' && hits === 4) || (scoringMode === 'direct' && hits === 3)) {
            break;
        }
    }

    return best || { headerRowIdx: 0, nrpIdx: -1, totalQIdx: -1, passingIdx: -1, correctIdx: -1, scoreIdx: -1 };
}

/**
 * Parses and validates a score-only Excel/CSV upload against registered participants by NRP.
 */
function parseScoreImportWorkbook(arrayBuffer, scoringMode, participants, activeExam = null) {
    const mode = ['direct', 'entryTest'].includes(scoringMode) ? scoringMode : 'questions';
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
    if (mode === 'entryTest') {
        return parseEntryTestScoreImport(aoa, worksheet, participants, activeExam);
    }

    const { headerRowIdx, nrpIdx, totalQIdx, passingIdx, correctIdx, scoreIdx } = findScoreHeaderIndices(aoa, mode);
    const missingCols = [];
    if (nrpIdx === -1) missingCols.push('nrp');
    if (mode === 'questions') {
        if (totalQIdx === -1) missingCols.push('total_question');
        if (passingIdx === -1) missingCols.push('passing_score');
        if (correctIdx === -1) missingCols.push('Correct Answers');
    } else {
        if (passingIdx === -1) missingCols.push('passing_score');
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

    const participantByNrp = new Map();
    (participants || []).forEach(p => {
        const key = String(p.nrp || '').trim();
        if (key) participantByNrp.set(key, p);
    });

    const totalQuestionsSet = new Set();
    const passingScoresSet = new Set();
    const pendingEntries = [];
    const unmatchedNrps = [];
    let matchedRowCount = 0;

    for (let r = headerRowIdx + 1; r < aoa.length; r++) {
        const row = aoa[r];
        if (!row || row.every(cell => String(cell ?? '').trim() === '')) continue;

        const nrpCellAddr = XLSX.utils.encode_cell({ r, c: nrpIdx });
        const nrpVal = extractExactNrpString(worksheet[nrpCellAddr], row[nrpIdx]);
        if (!nrpVal || ['nrp', 'personnel id'].includes(nrpVal.toLowerCase())) continue;

        const excelRowNum = r + 1;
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

        const parsedPass = parseStrictScoreNumber(row[passingIdx]);
        if (parsedPass.invalid) {
            throw new Error(`Invalid passing_score at row ${excelRowNum}.`);
        }
        if (parsedPass.isEmpty) {
            throw new Error(`Column "passing_score" cannot be empty at row ${excelRowNum}.`);
        }
        if (parsedPass.value < 0 || parsedPass.value > 100) {
            throw new Error(`passing_score at row ${excelRowNum} must be between 0 and 100.`);
        }
        passingScoresSet.add(formatCleanNumber(parsedPass.value));

        const valueIdx = mode === 'questions' ? correctIdx : scoreIdx;
        const valueColLabel = mode === 'questions' ? 'Correct Answers' : 'score';
        const parsedScore = parseStrictScoreNumber(row[valueIdx]);
        if (parsedScore.invalid) {
            throw new Error(`Invalid ${valueColLabel} at row ${excelRowNum}.`);
        }
        if (!parsedScore.isEmpty && parsedScore.value < 0) {
            throw new Error(`${valueColLabel} at row ${excelRowNum} cannot be negative.`);
        }

        const participant = participantByNrp.get(nrpVal);
        if (!participant) {
            unmatchedNrps.push(nrpVal);
            continue;
        }
        matchedRowCount++;
        if (!parsedScore.isEmpty) {
            pendingEntries.push({ participantId: participant.id, nrp: nrpVal, value: parsedScore.value });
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
    if (passingScoresSet.size === 0) {
        throw new Error('Column "passing_score" cannot be empty.');
    }
    if (passingScoresSet.size > 1) {
        throw new Error(`Inconsistent passing_score values (${[...passingScoresSet].join(', ')}). All rows must use the same passing_score.`);
    }
    if (matchedRowCount === 0) {
        throw new Error('No rows matched any registered Personnel ID (NRP) in Participant Database.');
    }
    if (pendingEntries.length === 0) {
        const colName = mode === 'questions' ? 'Correct Answers' : 'score';
        throw new Error(`No numeric scores found in column "${colName}" for matched participants.`);
    }

    const questionCount = mode === 'questions' ? [...totalQuestionsSet][0] : null;
    const passingScore = [...passingScoresSet][0];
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
            let cleanDirect = formatCleanNumber(value);
            if (cleanDirect > 100) {
                cleanDirect = 100;
                clampedCount++;
            }
            importedGrades[participantId] = { directScore: cleanDirect };
        }
    });

    return {
        scoringMode: mode,
        questionCount,
        passingScore,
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
}

function updateImportScoreModeUI(mode) {
    const container = document.getElementById('importScoresColumnsHint');
    if (!container) return;
    const activeExam = getActiveExam();
    const helpText = document.getElementById('importScoresHelpText');
    if (helpText) {
        helpText.textContent = mode === 'entryTest'
            ? 'Use the downloaded template to preserve each category and its minimum correct threshold. Scores are matched by NRP.'
            : 'Matches registered participants by NRP without modifying the Participant Database.';
    }
    const categories = mode === 'entryTest'
        ? (activeExam && getExamScoringMode(activeExam) === 'entryTest'
            ? activeExam.categories || []
            : [{ name: 'Category 1', totalQuestions: 10, minCorrect: 5 }, { name: 'Category 2', totalQuestions: 10, minCorrect: 5 }])
        : [];
    const cols = mode === 'direct'
        ? ['nrp', 'passing_score', 'score']
        : (mode === 'entryTest'
            ? ['nrp', ...categories.map((category, index) =>
                `${category.name} (${category.totalQuestions} questions, minimum ${category.minCorrect})`)]
            : ['nrp', 'total_question', 'passing_score', 'Correct Answers']);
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

    const defaultMode = activeExam ? getExamScoringMode(activeExam) : 'questions';
    const modeRadio = document.querySelector(`input[name="importScoreMode"][value="${defaultMode}"]`);
    if (modeRadio) modeRadio.checked = true;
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
    const mode = ['direct', 'entryTest'].includes(selectedMode) ? selectedMode : 'questions';
    const activeExam = getActiveExam();
    const activeSupportsImport = activeExam && getExamScoringMode(activeExam) !== 'entryTest';
    const totalQ = activeSupportsImport && activeExam.questionCount ? activeExam.questionCount : 44;
    const passing = activeSupportsImport ? getExamPassingScore(activeExam) : 75;
    const entryCategories = mode === 'entryTest'
        ? (activeExam && getExamScoringMode(activeExam) === 'entryTest'
            ? (activeExam.categories || [])
            : [{ id: 'entry_category_1', name: 'Category 1', totalQuestions: 10, minCorrect: 5 }, { id: 'entry_category_2', name: 'Category 2', totalQuestions: 10, minCorrect: 5 }])
        : [];
    const participants = sortByRank(appState.participants);
    const nrpList = participants.length > 0
        ? participants.map(p => String(p.nrp || '').trim()).filter(Boolean)
        : ['531850', '3125104030562829'];

    const rows = nrpList.map((nrp, idx) => (
        mode === 'questions'
            ? {
                nrp,
                total_question: totalQ,
                passing_score: passing,
                'Correct Answers': participants.length > 0 ? '' : (idx === 0 ? 40 : 32)
            }
            : mode === 'entryTest'
                ? Object.fromEntries([
                    ['nrp', nrp],
                    ...entryCategories.map((category, categoryIndex) => {
                        const nameSlug = normalizeScoreHeaderKey(category.name) || `category_${categoryIndex + 1}`;
                        const header = `entry_category_${categoryIndex + 1}_total_${category.totalQuestions}_min_${category.minCorrect}_name_${nameSlug}`;
                        return [header, ''];
                    })
                ])
                : {
                nrp,
                passing_score: passing,
                score: participants.length > 0 ? '' : (idx === 0 ? 88 : 70)
            }
    ));

    const ws = XLSX.utils.json_to_sheet(rows);
    for (let r = 1; r <= rows.length; r++) {
        const addr = `A${r + 1}`;
        if (ws[addr]) {
            ws[addr].t = 's';
            ws[addr].z = '@';
            ws[addr].v = String(ws[addr].v ?? '');
        }
    }
    ws['!cols'] = mode === 'questions'
        ? [{ wch: 24 }, { wch: 16 }, { wch: 16 }, { wch: 18 }]
        : (mode === 'entryTest'
            ? [{ wch: 24 }, ...entryCategories.map(() => ({ wch: 20 }))]
            : [{ wch: 24 }, { wch: 16 }, { wch: 14 }]);

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Scores');
    const fileName = mode === 'questions'
        ? 'Question_Score_Import_Template.xlsx'
        : (mode === 'entryTest' ? 'Entry_Test_Score_Import_Template.xlsx' : 'Direct_Score_Import_Template.xlsx');
    XLSX.writeFile(wb, fileName);
    showToast(`Downloaded ${fileName}.`, 'success');
}

async function applyParsedExamScoresImport({ parsed, targetMode, examTitle }) {
    let targetExam = null;
    if (targetMode === 'new') {
        const createdAt = new Date().toISOString();
        const newId = 'exam_' + Date.now();
        const draftExam = {
            id: newId,
            title: examTitle,
            scoringMode: parsed.scoringMode,
            questionCount: parsed.questionCount,
            passingScore: parsed.passingScore,
            ...(parsed.scoringMode === 'entryTest'
                ? { categories: parsed.categories, overallPassingCorrect: parsed.overallPassingCorrect }
                : {}),
            createdAt
        };
        const folderName = await createExamFolder(draftExam);
        if (!folderName) return null;
        targetExam = { ...draftExam, folderName };
        appState.exams.push(targetExam);
        appState.activeExamId = newId;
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
            || activeExam.questionCount !== parsed.questionCount
            || getExamPassingScore(activeExam) !== parsed.passingScore
            || (parsed.scoringMode === 'entryTest' &&
                JSON.stringify(activeExam.categories || []) !== JSON.stringify(parsed.categories || []));

        const existingGrades = { ...(appState.grades[activeExam.id] || {}) };
        const updatedDraft = {
            ...activeExam,
            scoringMode: parsed.scoringMode,
            questionCount: parsed.questionCount,
            passingScore: parsed.passingScore,
            ...(parsed.scoringMode === 'entryTest'
                ? { categories: parsed.categories, overallPassingCorrect: parsed.overallPassingCorrect }
                : {})
        };
        if (parsed.scoringMode !== 'entryTest') {
            delete updatedDraft.categories;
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
    const scoringMode = ['direct', 'entryTest'].includes(selectedMode) ? selectedMode : 'questions';
    const rawTitle = document.getElementById('importScoreExamTitleInput')?.value.trim() || '';
    const fallbackTitle = file.name.replace(/\.[^.]+$/, '').trim() || 'Imported Exam';
    const examTitle = rawTitle || fallbackTitle;

    const submitBtn = document.getElementById('importScoresSubmitBtn');
    if (submitBtn) submitBtn.disabled = true;

    try {
        const buffer = await file.arrayBuffer();
        const activeTarget = targetMode === 'active' ? getActiveExam() : null;
        const parsed = parseScoreImportWorkbook(buffer, scoringMode, appState.participants, activeTarget);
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
                    : (parsed.scoringMode === 'entryTest'
                        ? `${parsed.clampedCount} category score(s) exceeded their category question limit and were capped.`
                        : `${parsed.clampedCount} imported score(s) exceeded 100 and were capped.`),
                'warning'
            );
        }
        const skippedNote = parsed.unmatchedNrps.length > 0
            ? ` (${parsed.unmatchedNrps.length} unknown NRP row(s) skipped)`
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
    const unitFilter = document.getElementById('rankingSatradFilter')?.value || 'all';
    const searchQuery = (document.getElementById('rankingSearchInput')?.value || '').trim();
    return { unitFilter, searchQuery };
}

function filterRankedListForExport(list, { unitFilter, searchQuery }) {
    const queryLower = (searchQuery || '').toLowerCase();
    return list.filter(item => {
        if (unitFilter !== 'all' && (item.unit || '').trim() !== unitFilter) {
            return false;
        }
        if (queryLower) {
            const matchText =
                (item.name || '').toLowerCase().includes(queryLower) ||
                (item.nrp || '').toLowerCase().includes(queryLower) ||
                (item.rank || '').toLowerCase().includes(queryLower) ||
                (item.position || '').toLowerCase().includes(queryLower) ||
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
        { title: 'Rank #', headerStyle: 'tableHeaderCenter', minWch: 24, maxWch: 26 },
        { title: 'Personnel ID', headerStyle: 'tableHeaderCenter', minWch: 20, maxWch: 25 },
        { title: 'Military Rank', headerStyle: 'tableHeaderCenter', minWch: 18, maxWch: 24 },
        { title: 'Full Name', headerStyle: 'tableHeaderLeft', minWch: 28, maxWch: 40 },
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

    // Visual spacer row
    rows.push({ height: 10, cells: [] });

    // Table Header Row (avoid wrapText when column already clears AutoFilter icon to prevent Protected View repaint flicker)
    const headerRowNum = rows.length + 1;
    const headerCells = spec.tableColumns.map((col, c) => {
        const baseStyle = col.headerStyle || 'tableHeaderCenter';
        const needsWrap = String(col.title || '').length > colWidths[c] - 5;
        return {
            value: col.title,
            style: needsWrap && baseStyle === 'tableHeaderCenter' ? 'tableHeaderCenterWrap' : baseStyle,
            type: 'string'
        };
    });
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
function buildStyledReportWorkbookBytes(specsInput) {
    const rawSpecs = (Array.isArray(specsInput) ? specsInput : [specsInput]).filter(Boolean);
    const usedSheetNames = new Set();
    const sheetSpecs = rawSpecs.map(spec => ({
        spec,
        safeSheetName: allocateExcelSheetName(spec.sheetName || 'Report', usedSheetNames),
        layout: prepareReportSheetLayout(spec)
    }));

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
        const { layout, safeSheetName } = entry;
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
        const autoFilterXml = layout.hasDataRows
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
    const unit = item.unit || '-';
    return [
        { value: rankNum !== null ? rankNum : '-', style: rankStyle, ...(rankFormula ? { formula: rankFormula } : {}) },
        { value: String(item.nrp || '-'), style: isAlt ? 'dataIdAlt' : 'dataId', type: 'string' },
        { value: milRank, style: milRank === '-' ? (isAlt ? 'dataMutedAlt' : 'dataMuted') : (isAlt ? 'dataCenterAlt' : 'dataCenter'), type: 'string' },
        { value: item.name, style: isAlt ? 'dataNameAlt' : 'dataName', type: 'string' },
        { value: unit, style: isAlt ? 'dataLeftAlt' : 'dataLeft', type: 'string' }
    ];
}

function buildStatusCellSpec(status, formula = null) {
    if (status === 'Passed') return { value: 'Passed', style: 'statusPassed', type: 'string', ...(formula ? { formula } : {}) };
    if (status === 'Failed') return { value: 'Failed', style: 'statusFailed', type: 'string', ...(formula ? { formula } : {}) };
    return { value: status || 'Pending', style: 'statusPending', type: 'string', ...(formula ? { formula } : {}) };
}

function buildScoreCellSpec(isGraded, value, isPassed, isAlt, useSubStyle = false, formula = null) {
    if (!isGraded) {
        return { value: '-', style: isAlt ? 'dataMutedAlt' : 'dataMuted', type: 'string', ...(formula ? { formula } : {}) };
    }
    const style = isPassed
        ? (useSubStyle ? 'subScorePass' : 'scorePass')
        : (useSubStyle ? 'subScoreFail' : 'scoreFail');
    return { value, style, type: 'number', ...(formula ? { formula } : {}) };
}

function buildSingleExamSheetSpec(exam, filters, sheetNameOverride = 'Leaderboard Report') {
    const rankedList = filterRankedListForExport(computeRankedList(exam), filters);
    if (rankedList.length === 0) return null;

    const gradedList = rankedList.filter(r => r.isGraded);
    const scores = gradedList.map(r => r.finalScore);
    const passedCount = gradedList.filter(r => r.isPassed).length;
    const failedCount = gradedList.length - passedCount;
    const passingScore = getExamPassingScore(exam);
    const avgScore = gradedList.length > 0
        ? (scores.reduce((acc, s) => acc + s, 0) / gradedList.length).toFixed(2)
        : '0.00';
    const highestScore = gradedList.length > 0 ? Math.max(...scores).toFixed(2) : '0.00';

    const mode = getExamScoringMode(exam);
    const isDirectMode = mode === 'direct';
    const isEntryTest = mode === 'entryTest';
    const categories = isEntryTest ? (exam.categories || []) : [];

    // Keep core fields (Exam Title, Scoring Mode, Total Questions, Passing Score) within rows 2-5 for disk parser compatibility
    const summaryEntries = [
        ['Exam Title', exam.title],
        ['Scoring Mode', isDirectMode ? 'Direct Score (0-100)' : (isEntryTest ? 'Entry Test (Category Correct Counts)' : 'Questions (Correct / Wrong)')]
    ];
    let totalQuestionsRowNum = null;
    if (!isDirectMode) {
        totalQuestionsRowNum = 2 + summaryEntries.length;
        summaryEntries.push(['Total Questions', exam.questionCount]);
    }
    const passingRowNum = 2 + summaryEntries.length;
    summaryEntries.push(['Passing Score', passingScore, 'summaryValueAccent']);
    if (isEntryTest) {
        summaryEntries.push(['Total Minimum Correct (sum of category minimums)', getExamMinimumTotalCorrect(exam)]);
    }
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

    const { firstDataRow, lastDataRow } = computeSheetCoordinates(summaryEntries.length, rankedList.length);
    const categoryCount = categories.length;
    const scoreCol = isDirectMode ? 'F' : encodeExcelCol(5 + (isEntryTest ? categoryCount + 2 : 3));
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
        : (isEntryTest
            ? [
                ...categories.map(category => ({
                    title: `${category.name} (${category.minCorrect}/${category.totalQuestions})`,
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
        ]);
    const tailColumns = [
        { title: 'Final Score (0-100)', headerStyle: 'tableHeaderCenter', minWch: 25, maxWch: 26 },
        { title: 'Passing Score', headerStyle: 'tableHeaderCenter', minWch: 19, maxWch: 20 },
        { title: 'Status', headerStyle: 'tableHeaderCenter', minWch: 15, maxWch: 16 }
    ];
    const tableColumns = [...makeReportLeadingColumns(), ...modeColumns, ...tailColumns];

    const dataRows = rankedList.map((item, rowIdx) => {
        const r = firstDataRow + rowIdx;
        const isAlt = rowIdx % 2 === 1;
        const centerStyle = isAlt ? 'dataCenterAlt' : 'dataCenter';
        const mutedStyle = isAlt ? 'dataMutedAlt' : 'dataMuted';
        const rankFormula = `IF(ISNUMBER(${scoreCol}${r}),COUNTIF($${scoreCol}$${firstDataRow}:$${scoreCol}$${lastDataRow},">"&${scoreCol}${r})+1,"-")`;
        const categoryStartCol = 'F';
        const categoryEndCol = encodeExcelCol(4 + categoryCount);
        const categoryRange = `${categoryStartCol}${r}:${categoryEndCol}${r}`;
        const categoryPassChecks = categories.map((category, index) =>
            `${encodeExcelCol(5 + index)}${r}>=${category.minCorrect}`
        );
        const entryTestStatusFormula = categoryCount > 0
            ? `IF(COUNT(${categoryRange})=${categoryCount},IF(AND(SUM(${categoryRange})>=${getExamMinimumTotalCorrect(exam)},${categoryPassChecks.join(',')}),"Passed","Failed"),"Pending")`
            : '"Pending"';
        const statusFormula = isEntryTest
            ? entryTestStatusFormula
            : `IF(ISNUMBER(${scoreCol}${r}),IF(${scoreCol}${r}>=${passingCol}${r},"Passed","Failed"),"Pending")`;
        const passingFormula = `$B$${passingRowNum}`;

        const questionCells = isDirectMode
            ? []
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
                    ? { value: item.wrongCount, style: centerStyle, type: 'number', formula: `IF(ISNUMBER(F${r}),H${r}-F${r},"-")` }
                    : { value: '-', style: mutedStyle, type: 'string', formula: `IF(ISNUMBER(F${r}),H${r}-F${r},"-")` },
                { value: exam.questionCount, style: centerStyle, type: 'number', formula: `$B$${totalQuestionsRowNum}` }
            ]);
        const scoreFormula = isDirectMode
            ? null
            : (isEntryTest
                ? (categoryCount > 0
                    ? `IF(COUNT(${categoryRange})=${categoryCount},ROUND((${encodeExcelCol(5 + categoryCount)}${r}/${encodeExcelCol(6 + categoryCount)}${r})*100,2),"-")`
                    : '"-"')
                : `IF(ISNUMBER(F${r}),ROUND((F${r}/H${r})*100,2),"-")`);

        return [
            ...buildParticipantLeadingCells(item, rowIdx, rankFormula),
            ...questionCells,
            buildScoreCellSpec(item.isGraded, item.finalScore, item.isPassed, isAlt, false, scoreFormula),
            { value: passingScore, style: 'passingRef', type: 'number', formula: passingFormula },
            buildStatusCellSpec(item.status, statusFormula)
        ];
    });

    return {
        sheetName: sheetNameOverride,
        bannerTitle: `${String(exam.title || 'Exam').toUpperCase()} — ASSESSMENT REPORT`,
        summaryEntries,
        tableColumns,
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
    const selectedExamFilter = document.getElementById('rankingExamFilter')?.value || 'all';
    if (selectedExamFilter === 'all') {
        await exportOverallResultsToExcel();
    } else {
        await exportResultsToExcel(selectedExamFilter, false);
    }
}

async function exportOverallResultsToExcel() {
    if (appState.exams.length === 0) {
        showToast('No exams available to export.', 'warning');
        return;
    }
    const filters = getRankingExportFilters();
    const rankedList = filterRankedListForExport(computeOverallRankedList(), filters);
    const gradedList = rankedList.filter(r => r.isGraded);
    if (rankedList.length === 0) {
        showToast('No participant data matches the selected filter.', 'warning');
        return;
    }

    const usedSheetNames = new Set(['overall leaderboard']);
    const perExamEntries = appState.exams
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
    const canLinkTabsById = examTabRefs.length === appState.exams.length && rankedList.every(p => {
        const key = String(p.nrp || '').trim();
        if (!key || key === '-' || seenIds.has(key)) return false;
        seenIds.add(key);
        return true;
    });

    const scores = gradedList.map(r => r.finalScore);
    const passedCount = gradedList.filter(r => r.isPassed).length;
    const failedCount = gradedList.length - passedCount;
    const avgScore = gradedList.length > 0
        ? (scores.reduce((acc, s) => acc + s, 0) / gradedList.length).toFixed(2)
        : '0.00';
    const highestScore = gradedList.length > 0 ? Math.max(...scores).toFixed(2) : '0.00';
    const avgPassingScore = formatCleanNumber(
        appState.exams.reduce((sum, ex) => sum + getExamPassingScore(ex), 0) / appState.exams.length
    );
    const examPassingSummary = appState.exams
        .map(ex => `${ex.title}: ${getExamPassingScore(ex)}`)
        .join(' | ');
    const avgPassingFormula = examTabRefs.length > 0 && examTabRefs.length <= 255
        ? `ROUND(AVERAGE(${examTabRefs.map(ref => `${ref.quoteName}!$B$${ref.passingRowNum}`).join(',')}),2)`
        : null;

    const summaryEntries = [
        ['Scope', `All Exams (${appState.exams.length})`],
        ['Unit Filter', filters.unitFilter === 'all' ? 'All Units' : filters.unitFilter]
    ];
    if (filters.searchQuery) {
        summaryEntries.push(['Search Filter', filters.searchQuery]);
    }
    summaryEntries.push(
        ['Average Passing Score', avgPassingScore, 'summaryValueAccent', 'number', avgPassingFormula],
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

    const examsCount = appState.exams.length;
    const firstExamCol = encodeExcelCol(5);
    const lastExamCol = encodeExcelCol(4 + examsCount);
    const avgScoreCol = encodeExcelCol(6 + examsCount);
    const passingCol = encodeExcelCol(7 + examsCount);
    const statusCol = encodeExcelCol(8 + examsCount);
    const { firstDataRow, lastDataRow } = computeSheetCoordinates(summaryEntries.length, rankedList.length);

    summaryEntries[totalParticipantsIdx][4] = `COUNTA(D${firstDataRow}:D${lastDataRow})`;
    summaryEntries[totalParticipantsIdx + 1][4] = `COUNT(${avgScoreCol}${firstDataRow}:${avgScoreCol}${lastDataRow})`;
    summaryEntries[totalParticipantsIdx + 2][4] = `COUNTIF(${statusCol}${firstDataRow}:${statusCol}${lastDataRow},"Passed")`;
    summaryEntries[totalParticipantsIdx + 3][4] = `COUNTIF(${statusCol}${firstDataRow}:${statusCol}${lastDataRow},"Failed")`;
    summaryEntries[totalParticipantsIdx + 4][4] = `IF(COUNT(${avgScoreCol}${firstDataRow}:${avgScoreCol}${lastDataRow})>0,ROUND(AVERAGE(${avgScoreCol}${firstDataRow}:${avgScoreCol}${lastDataRow}),2),0)`;
    summaryEntries[totalParticipantsIdx + 5][4] = `IF(COUNT(${avgScoreCol}${firstDataRow}:${avgScoreCol}${lastDataRow})>0,ROUND(MAX(${avgScoreCol}${firstDataRow}:${avgScoreCol}${lastDataRow}),2),0)`;

    const tableColumns = [
        ...makeReportLeadingColumns(),
        ...appState.exams.map(e => ({
            title: `${e.title} (Passing: ${getExamPassingScore(e)})`,
            headerStyle: 'tableHeaderCenter',
            minWch: 22,
            maxWch: 34
        })),
        { title: 'Exams Graded', headerStyle: 'tableHeaderCenter', minWch: 18, maxWch: 19 },
        { title: 'Average Score (0-100)', headerStyle: 'tableHeaderCenter', minWch: 27, maxWch: 28 },
        { title: 'Passing Score', headerStyle: 'tableHeaderCenter', minWch: 19, maxWch: 20 },
        { title: 'Status', headerStyle: 'tableHeaderCenter', minWch: 15, maxWch: 16 }
    ];

    const dataRows = rankedList.map((item, rowIdx) => {
        const r = firstDataRow + rowIdx;
        const isAlt = rowIdx % 2 === 1;
        const examRange = `${firstExamCol}${r}:${lastExamCol}${r}`;
        const rankFormula = `IF(ISNUMBER(${avgScoreCol}${r}),COUNTIF($${avgScoreCol}$${firstDataRow}:$${avgScoreCol}$${lastDataRow},">"&${avgScoreCol}${r})+1,"-")`;
        const examsGradedFormula = `COUNT(${examRange})&" / ${examsCount}"`;
        const avgFormula = `IF(COUNT(${examRange})>0,ROUND(SUM(${examRange})/${examsCount},2),"-")`;
        const statusFormula = `IF(ISNUMBER(${avgScoreCol}${r}),IF(${avgScoreCol}${r}>=${passingCol}${r},"Passed","Failed"),"Pending")`;

        const examScoreCells = appState.exams.map((e, exIdx) => {
            const res = item.perExamScores[e.id];
            const exRef = examTabRefs[exIdx];
            const examScoreFormula = canLinkTabsById && exRef
                ? `IFERROR(INDEX(${exRef.quoteName}!$${exRef.scoreCol}$${exRef.firstDataRow}:$${exRef.scoreCol}$${exRef.lastDataRow},MATCH(B${r},${exRef.quoteName}!$B$${exRef.firstDataRow}:$B$${exRef.lastDataRow},0)),"-")`
                : null;
            return buildScoreCellSpec(
                Boolean(res && res.isGraded),
                res ? res.finalScore : '-',
                Boolean(res && res.isPassed),
                isAlt,
                true,
                examScoreFormula
            );
        });
        return [
            ...buildParticipantLeadingCells(item, rowIdx, rankFormula),
            ...examScoreCells,
            { value: item.detailText, style: isAlt ? 'dataTextCenterAlt' : 'dataTextCenter', type: 'string', formula: examsGradedFormula },
            buildScoreCellSpec(item.isGraded, item.finalScore, item.isPassed, isAlt, false, avgFormula),
            { value: item.passingScore, style: 'passingRef', type: 'number', ...(avgPassingFormula ? { formula: avgPassingFormula } : {}) },
            buildStatusCellSpec(item.status, statusFormula)
        ];
    });

    const overallSheetSpec = {
        sheetName: 'Overall Leaderboard',
        bannerTitle: 'PRELIMINARY ASSESSMENT — OVERALL ASSESSMENT REPORT',
        summaryEntries,
        tableColumns,
        dataRows
    };

    const fileName = filters.unitFilter === 'all'
        ? 'Overall_Assessment_Report.xlsx'
        : `Overall_Assessment_Report_${sanitizeExportSlug(filters.unitFilter, 'Unit')}.xlsx`;

    const excelData = buildStyledReportWorkbookBytes([overallSheetSpec, ...perExamSheetSpecs]);
    downloadWorkbookBytes(excelData, fileName);
    showToast(`Excel report ${fileName} downloaded.`, 'success');
}

async function exportResultsToExcel(targetExamId, silent = false) {
    const exam = targetExamId
        ? (appState.exams.find(e => e.id === targetExamId) || getActiveExam())
        : getActiveExam();
    if (!exam) {
        if (!silent) showToast('Create or select an exam before exporting results.', 'warning');
        return;
    }

    const filters = silent ? { unitFilter: 'all', searchQuery: '' } : getRankingExportFilters();
    const isUnfiltered = filters.unitFilter === 'all' && !filters.searchQuery;
    const examSheetSpec = buildSingleExamSheetSpec(exam, filters, 'Leaderboard Report');

    if (!examSheetSpec) {
        if (!silent) showToast('No participant data matches the selected filter.', 'warning');
        return;
    }

    const examFolderName = exam.folderName || createExamFolderName(exam.title);
    const serverReportFileName = `hasil_ujian_${examFolderName.replace(/\s+/g, '_')}.xlsx`;
    const examSlug = sanitizeExportSlug(exam.title, 'Exam');
    const downloadFileName = filters.unitFilter === 'all'
        ? `${examSlug}_Assessment_Report.xlsx`
        : `${examSlug}_${sanitizeExportSlug(filters.unitFilter, 'Unit')}_Assessment_Report.xlsx`;

    const excelData = buildStyledReportWorkbookBytes(examSheetSpec);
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
            const examDirectory = await rootDir.getDirectoryHandle(examFolderName, { create: true });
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
            const selectedMode = document.querySelector('input[name="examScoringMode"]:checked')?.value;
            const scoringMode = selectedMode === 'direct' || selectedMode === 'entryTest' ? selectedMode : 'questions';
            const entryTestConfig = scoringMode === 'entryTest' ? readEntryTestCategoriesFromForm() : null;
            if (scoringMode === 'entryTest' && !entryTestConfig) return;
            const questionCount = scoringMode === 'questions'
                ? Math.min(500, Math.max(1, parseInt(document.getElementById('examQuestionCountInput').value, 10) || 44))
                : (entryTestConfig ? entryTestConfig.totalQuestionCount : null);
            const rawPassing = parseFloat(document.getElementById('examPassingScoreInput').value);
            const passingScore = scoringMode === 'entryTest' && entryTestConfig
                ? (entryTestConfig.totalQuestionCount > 0
                    ? formatCleanNumber((entryTestConfig.overallPassingCorrect / entryTestConfig.totalQuestionCount) * 100)
                    : 0)
                : (!isNaN(rawPassing) ? Math.min(100, Math.max(0, formatCleanNumber(rawPassing))) : 75);
            const categories = entryTestConfig ? entryTestConfig.categories : undefined;
            const overallPassingCorrect = entryTestConfig ? entryTestConfig.overallPassingCorrect : undefined;

            if (!title) return;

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
                        if (prevMode === 'entryTest') {
                            return Object.values(record.categoryCorrectCounts || {}).some(value =>
                                value !== null && value !== undefined && value !== ''
                            );
                        }
                        const value = prevMode === 'direct' ? record.directScore : record.correctCount;
                        return value !== null && value !== undefined && value !== '';
                    });
                    if (
                        prevMode !== scoringMode &&
                        (prevMode === 'entryTest' || scoringMode === 'entryTest') &&
                        hasExistingScores &&
                        !window.confirm('Changing to or from Entry Test will clear existing scores because they cannot be mapped to the new scoring format. Continue?')
                    ) {
                        return;
                    }

                    Object.keys(updatedGrades).forEach(pid => {
                        const rec = updatedGrades[pid];
                        if (!rec) return;
                        if (scoringMode === 'entryTest') {
                            const priorCounts = prevMode === 'entryTest' ? rec.categoryCorrectCounts || {} : {};
                            rec.categoryCorrectCounts = Object.fromEntries(categories.map(category => {
                                const rawValue = priorCounts[category.id];
                                if (rawValue === null || rawValue === undefined || rawValue === '') {
                                    return [category.id, null];
                                }
                                const parsed = Number(rawValue);
                                return [category.id, Number.isInteger(parsed)
                                    ? Math.min(category.totalQuestions, Math.max(0, parsed))
                                    : null];
                            }));
                            delete rec.correctCount;
                            delete rec.directScore;
                            if (prevMode !== 'entryTest') resetForEntryTestCount++;
                            return;
                        }
                        if (prevMode === 'entryTest') {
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
                        questionCount,
                        passingScore,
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
                    questionCount,
                    passingScore,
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
                appState.grades[newId] = {};
                const examTypeLabel = scoringMode === 'direct'
                    ? 'Direct Score'
                    : (scoringMode === 'entryTest' ? `${categories.length} Entry Test categories` : `${questionCount} questions`);
                showToast(`Exam "${title}" created (${examTypeLabel}).`, 'success');
            }

            saveState();
            closeExamModal();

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
            const position = document.getElementById('pPositionInput').value.trim();
            const unit = document.getElementById('pUnitInput').value.trim();

            if (!name || !nrp || !rank) return;
            const duplicate = appState.participants.find(p => p.nrp === nrp && p.id !== editId);
            if (duplicate) {
                showToast(`Personnel ID ${nrp} is already registered.`, 'warning');
                return;
            }

            if (usesRealtimeSyncServer()) {
                const submitBtn = document.getElementById('participantSubmitBtn');
                if (submitBtn) submitBtn.disabled = true;
                setSyncUiStatus('saving', 'Saving...');
                markSyncActivity();
                try {
                    const response = await authFetch('/api/participants', {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            action: 'upsert',
                            previousId: editId || undefined,
                            participant: { rank, nrp, name, position, unit }
                        })
                    });
                    const result = await response.json().catch(() => ({}));
                    if (!response.ok) throw new Error(result.error || 'Failed to save participant.');
                    applyServerParticipantsPayload(result, false);
                    lastSuccessfulSyncAt = Date.now();
                    setSyncUiStatus('synced');
                    broadcastSyncHint({ type: 'participant-upserted' });
                    closeParticipantModal();
                    showToast(editId ? `Updated participant "${name}".` : `Participant "${name}" added.`, 'success');
                } catch (error) {
                    if (error.message !== 'Authentication required.') {
                        setSyncUiStatus('error', error.message);
                        showToast(error.message || 'Failed to save participant.', 'error');
                    }
                } finally {
                    if (submitBtn) submitBtn.disabled = false;
                }
                return;
            }

            if (editId) {
                const idx = appState.participants.findIndex(p => p.id === editId);
                if (idx > -1) {
                    const oldId = appState.participants[idx].id;
                    const newId = createParticipantId(nrp, appState.participants[idx].originalOrder);
                    migrateParticipantGrades(oldId, newId);
                    appState.participants[idx] = {
                        ...appState.participants[idx],
                        id: newId,
                        rank,
                        nrp,
                        name,
                        position,
                        unit
                    };
                }
                appState.participants = sortByRank(appState.participants);
                showToast(`Updated participant "${name}".`, 'success');
            } else {
                appState.participants.push({
                    id: createParticipantId(nrp, appState.participants.length + 1),
                    rank,
                    nrp,
                    name,
                    position,
                    unit,
                    originalOrder: appState.participants.length
                });
                appState.participants = sortByRank(appState.participants);
                showToast(`Participant "${name}" added.`, 'success');
            }

            saveState();
            closeParticipantModal();
            renderAll();
        });
    }
}

let entryTestCategorySequence = 0;

function createEntryTestCategoryId() {
    entryTestCategorySequence++;
    return `entry_category_${Date.now()}_${entryTestCategorySequence}`;
}

function renderEntryTestCategoryRow(category, index) {
    const categoryId = String(category.id || createEntryTestCategoryId());
    const categoryName = escapeHtml(category.name || `Category ${index + 1}`);
    const totalQuestions = Math.max(1, parseInt(category.totalQuestions, 10) || 10);
    const minCorrect = Math.min(totalQuestions, Math.max(0, parseInt(category.minCorrect, 10) || 0));
    return `<div data-entry-test-category="${escapeHtml(categoryId)}" class="rounded-lg border border-slate-200 bg-slate-50/60 p-3 space-y-2">
        <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-semibold text-slate-700">Category ${index + 1}</span>
            <button type="button" onclick="removeEntryTestCategoryRow(this)" class="px-2 py-1 rounded-md text-[11px] font-semibold text-rose-600 hover:bg-rose-50 transition cursor-pointer">Remove</button>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div>
                <label class="block text-[11px] font-semibold text-slate-600 mb-1">Category Name</label>
                <input type="text" data-entry-category-name value="${categoryName}" maxlength="80"
                    class="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white focus:border-brand-600 outline-none text-xs transition">
            </div>
            <div>
                <label class="block text-[11px] font-semibold text-slate-600 mb-1">Total Questions</label>
                <input type="number" data-entry-category-questions min="1" max="500" step="1" value="${totalQuestions}" oninput="updateEntryTestCategoryQuestions(this)"
                    class="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white focus:border-brand-600 outline-none text-xs font-mono transition">
            </div>
            <div>
                <label class="block text-[11px] font-semibold text-slate-600 mb-1">Minimum Correct</label>
                <input type="number" data-entry-category-min-correct min="0" max="${totalQuestions}" step="1" value="${minCorrect}" oninput="updateEntryTestCategoryTotals()"
                    class="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white focus:border-brand-600 outline-none text-xs font-mono transition">
            </div>
        </div>
    </div>`;
}

function renderEntryTestCategories(categories) {
    const container = document.getElementById('entryTestCategoriesContainer');
    if (!container) return;
    container.innerHTML = (categories || [])
        .map((category, index) => renderEntryTestCategoryRow(category, index))
        .join('');
    updateEntryTestCategoryTotals();
    lucide.createIcons({ root: container });
}

function addEntryTestCategoryRow() {
    const container = document.getElementById('entryTestCategoriesContainer');
    if (!container) return;
    const index = container.querySelectorAll('[data-entry-test-category]').length;
    container.insertAdjacentHTML('beforeend', renderEntryTestCategoryRow({
        id: createEntryTestCategoryId(),
        name: `Category ${index + 1}`,
        totalQuestions: 10,
        minCorrect: 0
    }, index));
    updateEntryTestCategoryTotals();
    lucide.createIcons({ root: container });
}

function removeEntryTestCategoryRow(button) {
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
    const totalQuestions = Array.from(container.querySelectorAll('[data-entry-category-questions]'))
        .reduce((sum, input) => sum + Math.max(0, parseInt(input.value, 10) || 0), 0);
    const minimumCorrect = Array.from(container.querySelectorAll('[data-entry-category-min-correct]'))
        .reduce((sum, input) => sum + Math.max(0, parseInt(input.value, 10) || 0), 0);
    totalLabel.textContent = `${totalQuestions} total questions`;
    minimumCorrectLabel.textContent = `${minimumCorrect} minimum correct in total`;
}

function readEntryTestCategoriesFromForm() {
    const container = document.getElementById('entryTestCategoriesContainer');
    const rows = Array.from(container?.querySelectorAll('[data-entry-test-category]') || []);
    if (rows.length === 0) {
        showToast('Add at least one Entry Test category.', 'warning');
        return null;
    }

    let totalQuestionCount = 0;
    const names = new Set();
    const categories = [];
    for (const [index, row] of rows.entries()) {
        const name = row.querySelector('[data-entry-category-name]').value.trim();
        const totalQuestions = Number(row.querySelector('[data-entry-category-questions]').value);
        const minCorrect = Number(row.querySelector('[data-entry-category-min-correct]').value);
        if (!name) {
            showToast(`Enter a name for category ${index + 1}.`, 'warning');
            return null;
        }
        if (!Number.isInteger(totalQuestions) || totalQuestions < 1 || totalQuestions > 500) {
            showToast(`Category ${index + 1} must have 1–500 total questions.`, 'warning');
            return null;
        }
        if (!Number.isInteger(minCorrect) || minCorrect < 0 || minCorrect > totalQuestions) {
            showToast(`Minimum correct for category "${name}" must be between 0 and ${totalQuestions}.`, 'warning');
            return null;
        }
        const normalizedName = name.toLocaleLowerCase();
        if (names.has(normalizedName)) {
            showToast(`Category name "${name}" is duplicated.`, 'warning');
            return null;
        }
        names.add(normalizedName);
        totalQuestionCount += totalQuestions;
        categories.push({
            id: row.dataset.entryTestCategory,
            name,
            totalQuestions,
            minCorrect
        });
    }

    if (totalQuestionCount > 500) {
        showToast('Entry Test categories cannot exceed 500 total questions.', 'warning');
        return null;
    }
    const overallPassingCorrect = categories.reduce((sum, category) => sum + category.minCorrect, 0);
    return { categories, totalQuestionCount, overallPassingCorrect };
}

function updateExamModalModeUI(mode) {
    const isDirect = mode === 'direct';
    const isEntryTest = mode === 'entryTest';
    const questionGroup = document.getElementById('examQuestionCountGroup');
    const questionInput = document.getElementById('examQuestionCountInput');
    const passingGroup = document.getElementById('examPassingScoreGroup');
    const passingInput = document.getElementById('examPassingScoreInput');
    const entryTestGroup = document.getElementById('entryTestConfigGroup');

    if (questionGroup) questionGroup.classList.toggle('hidden', isDirect || isEntryTest);
    if (questionInput) questionInput.required = !isDirect && !isEntryTest;
    if (passingGroup) {
        passingGroup.classList.toggle('hidden', isEntryTest);
        passingGroup.classList.toggle('sm:col-span-2', isDirect);
    }
    if (passingInput) passingInput.required = !isEntryTest;
    if (entryTestGroup) entryTestGroup.classList.toggle('hidden', !isEntryTest);
}

function openCreateExamModal() {
    document.getElementById('examModalTitle').textContent = 'Create New Exam';
    document.getElementById('editExamId').value = '';
    document.getElementById('examTitleInput').value = '';
    document.getElementById('examQuestionCountInput').value = 44;
    document.getElementById('examPassingScoreInput').value = 75;
    const defaultModeRadio = document.querySelector('input[name="examScoringMode"][value="questions"]');
    if (defaultModeRadio) defaultModeRadio.checked = true;
    renderEntryTestCategories([{
        id: createEntryTestCategoryId(),
        name: 'Category 1',
        totalQuestions: 10,
        minCorrect: 0
    }]);
    updateExamModalModeUI('questions');

    const modal = document.getElementById('examModal');
    modal.classList.remove('hidden');
    modal.classList.add('flex');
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
    document.getElementById('examPassingScoreInput').value = getExamPassingScore(exam);
    const modeRadio = document.querySelector(`input[name="examScoringMode"][value="${mode}"]`);
    if (modeRadio) modeRadio.checked = true;
    renderEntryTestCategories(mode === 'entryTest' ? exam.categories : [{
        id: createEntryTestCategoryId(),
        name: 'Category 1',
        totalQuestions: 10,
        minCorrect: 0
    }]);
    updateExamModalModeUI(mode);

    const modal = document.getElementById('examModal');
    modal.classList.remove('hidden');
    modal.classList.add('flex');
}

function closeExamModal() {
    const modal = document.getElementById('examModal');
    modal.classList.add('hidden');
    modal.classList.remove('flex');
}

function handleExamSwitch(examId) {
    if (!appState.exams.some(exam => exam.id === examId)) return;
    appState.activeExamId = examId;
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
            saveState();
            renderAll();
            showToast(`Exam "${exam.title}" and its folder deleted.`, 'success');
        }
    );
}

function openParticipantModal() {
    if (!requireParticipantWorkbook()) return;
    document.getElementById('participantModalTitle').textContent = 'Add Participant Manually';
    document.getElementById('participantSubmitBtn').textContent = 'Add Participant';
    document.getElementById('editParticipantId').value = '';
    document.getElementById('pRankInput').value = '';
    document.getElementById('pNrpInput').value = '';
    document.getElementById('pNameInput').value = '';
    document.getElementById('pPositionInput').value = '';
    document.getElementById('pUnitInput').value = '';

    const modal = document.getElementById('participantModal');
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    document.getElementById('pRankInput').focus();
}

function openEditParticipantModal(participantId) {
    if (!requireParticipantWorkbook()) return;
    const p = appState.participants.find(item => item.id === participantId);
    if (!p) return;

    document.getElementById('participantModalTitle').textContent = 'Edit Participant';
    document.getElementById('participantSubmitBtn').textContent = 'Save Changes';
    document.getElementById('editParticipantId').value = p.id;
    document.getElementById('pRankInput').value = p.rank || '';
    document.getElementById('pNrpInput').value = p.nrp || '';
    document.getElementById('pNameInput').value = p.name || '';
    document.getElementById('pPositionInput').value = p.position || '';
    document.getElementById('pUnitInput').value = p.unit || '';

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
            appState = { participants: [], exams: [], activeExamId: null, grades: {} };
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
