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
// 2. STATE & LINKED PARTICIPANT WORKBOOK
// =========================================================================
const STORAGE_KEY = 'evalrank_pro_enterprise_v5';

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

function usesLocalWorkbookServer() {
    return location.protocol === 'http:' &&
        (location.hostname === '127.0.0.1' || location.hostname === 'localhost') &&
        location.port === '8765';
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

function initApp() {
    const saved = localStorage.getItem(STORAGE_KEY);
    const isLocalServer = usesLocalWorkbookServer();
    if (saved) {
        try {
            const parsed = JSON.parse(saved);
            (parsed.participants || []).forEach((participant, index) => {
                const nrp = String(participant.nrp || '').trim();
                const id = participant.id || participant.uid || createParticipantId(nrp, index);
                if (nrp) legacyParticipantIds.set(nrp, id);
            });
            appState = {
                ...appState,
                ...parsed,
                participants: (!isLocalServer && Array.isArray(parsed.participants)) ? parsed.participants : [],
                exams: Array.isArray(parsed.exams) ? parsed.exams : [],
                grades: parsed.grades || {}
            };
        } catch (e) {
            console.error('Failed to parse saved state:', e);
        }
    }

    appState.exams = Array.isArray(appState.exams) ? appState.exams : [];
    appState.grades = appState.grades || {};

    if (!isLocalServer) {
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

    saveState();
    setupDragAndDrop();
    setupModalListeners();
    renderAll();
    switchTab(getTabFromLocation(), { replaceUrl: true });
    restoreParticipantWorkbook();
    if (isLocalServer) {
        loadExamsFromLocalServer();
        window.addEventListener('focus', () => {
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
    } else {
        restoreExamDirectory();
    }
}

function saveState() {
    try {
        const stateToStore = usesLocalWorkbookServer()
            ? { activeExamId: appState.activeExamId }
            : { ...appState, participants: participantWorkbookHandle ? [] : appState.participants };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(stateToStore));
    } catch (e) {
        showToast('Unable to save changes to browser localStorage.', 'error');
    }
    const participantSnapshot = JSON.stringify(appState.participants);
    if (usesLocalWorkbookServer() && lastSyncedParticipantSnapshot !== null) {
        queueLocalWorkbookSave(participantSnapshot);
    } else if (participantWorkbookHandle) {
        queueParticipantWorkbookSave(participantSnapshot);
    }
}

async function loadExamsFromLocalServer(silent = false) {
    if (!usesLocalWorkbookServer() || examFolderSyncInFlight) return;
    examFolderSyncInFlight = true;
    try {
        const response = await authFetch('/api/exams', { cache: 'no-store' });
        const result = await response.json();
        if (!response.ok) {
            if (response.status === 404) {
                throw new Error('Local server is outdated. Please double-click Buka EvalRank.bat to restart the server.');
            }
            throw new Error(result.error || 'Failed to read exams folder.');
        }
        const examsRaw = Array.isArray(result.exams)
            ? result.exams
            : (result.exams ? [result.exams] : []);
        const normalizedExams = examsRaw.map(ex => ({
            id: String(ex.id),
            title: String(ex.title || ex.folderName || 'Exam'),
            folderName: String(ex.folderName || createExamFolderName(String(ex.title || 'Exam'))),
            scoringMode: ex.scoringMode === 'direct' ? 'direct' : 'questions',
            questionCount: ex.scoringMode === 'direct' ? null : Math.max(1, parseInt(ex.questionCount, 10) || 44),
            passingScore: getExamPassingScore(ex),
            createdAt: ex.createdAt || new Date().toISOString()
        }));
        const normalizedGrades = {};
        const rawGrades = result.grades || {};
        normalizedExams.forEach(ex => {
            const g = rawGrades[ex.id];
            normalizedGrades[ex.id] = (g && typeof g === 'object') ? g : {};
        });

        const prevJson = JSON.stringify({ exams: appState.exams, grades: appState.grades });
        const nextJson = JSON.stringify({ exams: normalizedExams, grades: normalizedGrades });
        lastExamFolderSyncAt = Date.now();

        if (!silent || prevJson !== nextJson) {
            appState.exams = normalizedExams;
            appState.grades = normalizedGrades;
            appState.activeExamId = normalizedExams.some(ex => ex.id === appState.activeExamId)
                ? appState.activeExamId
                : (normalizedExams[0]?.id || null);
            saveState();
            renderAll();
        }
    } catch (error) {
        console.error('Unable to load exams from folder:', error);
        if (!silent) showToast(`Failed to load exams from folder: ${error.message}`, 'error');
    } finally {
        examFolderSyncInFlight = false;
    }
}

function queueExamGradesSave(exam) {
    if (!usesLocalWorkbookServer() || !exam) return;
    const folderName = exam.folderName || createExamFolderName(exam.title);
    const examId = exam.id;
    if (examGradesSaveTimers.has(examId)) {
        clearTimeout(examGradesSaveTimers.get(examId));
    }
    const timer = setTimeout(() => {
        examGradesSaveTimers.delete(examId);
        const latestExam = appState.exams.find(e => e.id === examId) || exam;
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
            })
            .catch(error => {
                console.error('Unable to save exam grades to folder:', error);
                showToast(`Failed to save grades to exam folder: ${error.message}`, 'error');
            });
    }, 200);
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
    if (usesLocalWorkbookServer()) {
        const body = typeof examPayload === 'string'
            ? { folderName }
            : { ...examPayload, folderName };
        const response = await authFetch('/api/exam-folders', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Failed to create exam folder.');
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
    if (usesLocalWorkbookServer()) {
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
            if (response.status === 404) {
                throw new Error('Local server needs restart. Please re-run Buka EvalRank.bat.');
            }
            throw new Error(result.error || 'Failed to update exam folder.');
        }
        return { folderName: result.folderName, hasReport: Boolean(result.hasReport) };
    }
    try {
        const rootDir = await ensureExamRootDirectoryHandle();
        if (rootDir) {
            await rootDir.getDirectoryHandle(newFolderName, { create: true });
        }
    } catch (error) {
        console.warn('Skipping local directory rename in browser mode:', error);
    }
    return { folderName: newFolderName, hasReport: false };
}

async function deleteExamFolder(folderName) {
    if (!folderName) return;
    if (usesLocalWorkbookServer()) {
        const params = new URLSearchParams({ folderName });
        const response = await authFetch(`/api/exam-folders?${params}`, { method: 'DELETE' });
        const result = await response.json();
        if (!response.ok) {
            if (response.status === 404) {
                throw new Error('Local server needs restart. Please re-run Buka EvalRank.bat.');
            }
            throw new Error(result.error || 'Failed to delete exam folder.');
        }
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
    if (usesLocalWorkbookServer()) {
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

async function loadParticipantsFromLocalServer() {
    const response = await authFetch('/api/participants', { cache: 'no-store' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Excel server failed to read the workbook.');
    const participants = Array.isArray(result.participants) ? result.participants : null;
    if (!participants) throw new Error('Server returned an invalid participant data format.');
    const existingByNrp = new Map(appState.participants.map(participant => [
        String(participant.nrp || '').trim(),
        participant.id
    ]));
    const normalized = participants.map((participant, index) => {
        const nrp = String(participant.nrp || '').trim();
        const id = createParticipantId(nrp, index + 1);
        migrateParticipantGrades(existingByNrp.get(nrp), id);
        return {
            id,
            nrp,
            rank: String(participant.rank || ''),
            name: String(participant.name || ''),
            position: String(participant.position || ''),
            unit: String(participant.unit || ''),
            originalOrder: index
        };
    });
    appState.participants = sortByRank(normalized);
    lastSyncedParticipantSnapshot = JSON.stringify(appState.participants);
    saveState();
    renderAll();
    setParticipantWorkbookStatus(`Connected: data_peserta.xlsx (${normalized.length} participants)`, 'connected');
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
    if (usesLocalWorkbookServer()) {
        try {
            await loadParticipantsFromLocalServer();
            showToast('Participants reloaded from data_peserta.xlsx.', 'success');
        } catch (error) {
            console.error('Unable to reload participants from local workbook server:', error);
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
    return exam && exam.scoringMode === 'direct' ? 'direct' : 'questions';
}

function getExamPassingScore(exam) {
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
    return '';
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
    const list = appState.participants.map(p => {
        let gradedExamCount = 0;
        let scoreSum = 0;
        let passingSum = 0;
        const perExamScores = {};

        exams.forEach(exam => {
            const res = evaluateParticipantScore(exam, p.id);
            perExamScores[exam.id] = res;
            if (res.isGraded) {
                gradedExamCount++;
                scoreSum += res.finalScore;
                passingSum += res.passingScore;
            }
        });

        const isGraded = gradedExamCount > 0;
        const finalScore = isGraded ? formatCleanNumber(scoreSum / gradedExamCount) : 0;
        const avgPassingScore = isGraded ? formatCleanNumber(passingSum / gradedExamCount) : 75;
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
    const hasExam = Boolean(exam);
    select.disabled = !hasExam;
    document.getElementById('configureExamBtn').disabled = !hasExam;
    document.getElementById('deleteExamBtn').disabled = !hasExam;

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
        const badge = getExamScoringMode(e) === 'direct' ? 'Direct Score' : `${e.questionCount} Qs`;
        return `<option value="${e.id}" ${e.id === exam.id ? 'selected' : ''}>${escapeHtml(e.title)} (${badge})</option>`;
    }).join('');

    // Top Workspace Header
    const mode = getExamScoringMode(exam);
    const passingScore = getExamPassingScore(exam);
    document.getElementById('headerExamTitle').textContent = exam.title;
    if (mode === 'direct') {
        document.getElementById('headerQuestionBadge').textContent = 'Direct Score';
        document.getElementById('headerFormulaHint').textContent = `Mode: Direct Score (0–100) • Passing Score: ${passingScore}`;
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
    selectEl.innerHTML = `<option value="all">All</option>` +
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
            <p class="mt-1 mb-4 text-xs text-slate-500">Create a new exam to start entering participant scores.</p>
            <button onclick="openCreateExamModal()" class="px-4 py-2 rounded-lg bg-brand-600 text-white text-xs font-semibold hover:bg-brand-700 transition cursor-pointer">Create Exam</button>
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
        if (statusFilter === 'graded') return evalRes.isGraded;
        if (statusFilter === 'passed') return evalRes.isGraded && evalRes.isPassed;
        if (statusFilter === 'failed') return evalRes.isGraded && !evalRes.isPassed;
        if (statusFilter === 'ungraded') return !evalRes.isGraded;
        return true;
    });

    const mode = getExamScoringMode(exam);
    const isDirectMode = mode === 'direct';

    thead.innerHTML = `<tr>
        <th class="py-3 px-4 w-12 text-center">#</th>
        <th class="py-3 px-4 min-w-[145px]">Personnel ID</th>
        <th class="py-3 px-4 min-w-[100px]">Military Rank</th>
        <th class="py-3 px-4 min-w-[190px]">Full Name</th>
        <th class="py-3 px-4 min-w-[155px]">Unit</th>
        <th class="py-3 px-4 text-center min-w-[225px]">${isDirectMode ? 'Direct Score (0–100)' : 'Correct Answers'}</th>
        <th class="py-3 px-4 text-right min-w-[165px]">Final Score (0–100)</th>
    </tr>`;

    if (filteredParticipants.length === 0) {
        tbody.innerHTML = `<tr><td colspan="7" class="py-10 text-center text-slate-500 text-xs sm:text-sm">No participants match your search or filter criteria.</td></tr>`;
        return;
    }

    const examGrades = appState.grades[exam.id] || {};

    tbody.innerHTML = filteredParticipants.map((p, idx) => {
        const record = examGrades[p.id] || {};
        const evalRes = evaluateParticipantScore(exam, p.id);
        const barWidth = evalRes.isGraded ? Math.min(100, Math.max(0, evalRes.finalScore)) : 0;

        let inputCellHtml = '';
        if (isDirectMode) {
            const directVal = (record.directScore !== undefined && record.directScore !== null) ? record.directScore : '';
            inputCellHtml = `
                <div class="inline-flex items-center gap-1.5">
                    <button type="button" id="btn-dec-${p.id}" onclick="adjustDirectScore('${p.id}', -1)" title="Decrease by 1"
                        ${directVal === '' || Number(directVal) <= 0 ? 'disabled' : ''}
                        class="w-8 h-8 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 active:bg-slate-200 disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-slate-50 text-slate-700 font-bold flex items-center justify-center transition cursor-pointer">−</button>
                    <input type="number" step="any" min="0" max="100"
                        id="input-direct-${p.id}"
                        data-field="direct"
                        value="${directVal}"
                        oninput="updateDirectScore('${p.id}', this.value, this)"
                        onkeydown="handleGridKeydown(event, this)"
                        placeholder="0–100"
                        class="grade-input grade-input-direct w-24 h-8 text-center text-xs sm:text-sm font-mono font-bold rounded-lg border border-slate-200 bg-white focus:border-brand-600 focus:ring-2 focus:ring-brand-600/15 outline-none transition">
                    <button type="button" id="btn-inc-${p.id}" onclick="adjustDirectScore('${p.id}', 1)" title="Increase by 1"
                        ${directVal !== '' && Number(directVal) >= 100 ? 'disabled' : ''}
                        class="w-8 h-8 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 active:bg-slate-200 disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-slate-50 text-slate-700 font-bold flex items-center justify-center transition cursor-pointer">+</button>
                </div>`;
        } else {
            const correctVal = (record.correctCount !== undefined && record.correctCount !== null) ? record.correctCount : '';
            inputCellHtml = `
                <div class="inline-flex items-center gap-1.5 whitespace-nowrap">
                    <button type="button" id="btn-dec-${p.id}" onclick="adjustCorrectCount('${p.id}', -1)" title="Decrease by 1"
                        ${correctVal === '' || Number(correctVal) <= 0 ? 'disabled' : ''}
                        class="w-8 h-8 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 active:bg-slate-200 disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-slate-50 text-slate-700 font-bold flex items-center justify-center transition cursor-pointer">−</button>
                    <input type="number" step="any" min="0" max="${exam.questionCount}"
                        id="input-correct-${p.id}"
                        data-field="correct"
                        value="${correctVal}"
                        oninput="updateCorrectScore('${p.id}', this.value, this)"
                        onkeydown="handleGridKeydown(event, this)"
                        placeholder="0"
                        class="grade-input grade-input-correct w-20 h-8 text-center text-xs sm:text-sm font-mono font-bold rounded-lg border border-slate-200 bg-white focus:border-brand-600 focus:ring-2 focus:ring-brand-600/15 outline-none transition">
                    <button type="button" id="btn-inc-${p.id}" onclick="adjustCorrectCount('${p.id}', 1)" title="Increase by 1"
                        ${correctVal !== '' && Number(correctVal) >= exam.questionCount ? 'disabled' : ''}
                        class="w-8 h-8 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 active:bg-slate-200 disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-slate-50 text-slate-700 font-bold flex items-center justify-center transition cursor-pointer">+</button>
                    <span class="text-xs font-mono text-slate-400 ml-1">/ ${exam.questionCount}</span>
                </div>`;
        }

        return `<tr class="hover:bg-slate-50/90 transition">
            <td class="py-3 px-4 text-center text-xs font-mono font-medium text-slate-400">${idx + 1}</td>
            <td class="py-3 px-4 font-mono tabular-nums text-xs font-medium text-slate-700 whitespace-nowrap">${escapeHtml(p.nrp || '-')}</td>
            <td class="py-3 px-4 text-xs whitespace-nowrap">
                ${p.rank ? `<span class="inline-flex items-center px-2 py-0.5 rounded-md bg-brand-50 text-brand-700 border border-brand-200/70 font-semibold">${escapeHtml(p.rank)}</span>` : '<span class="text-slate-400">-</span>'}
            </td>
            <td class="py-3 px-4 font-semibold text-slate-900 leading-snug">${escapeHtml(p.name)}</td>
            <td class="py-3 px-4 text-xs font-medium text-slate-600 whitespace-nowrap">
                ${p.unit ? `<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-200/80">${escapeHtml(p.unit)}</span>` : '<span class="text-slate-400">-</span>'}
            </td>
            <td class="py-3 px-4 text-center">${inputCellHtml}</td>
            <td class="py-3 px-4 text-right">
                <div class="inline-flex flex-col items-end min-w-[110px]">
                    <div class="flex items-center gap-1.5">
                        <span id="pass-badge-${p.id}">${renderPassBadgeHtml(evalRes.status)}</span>
                        <span id="final-score-${p.id}" class="font-mono tabular-nums font-bold text-sm sm:text-base ${!evalRes.isGraded ? 'text-slate-300' : (evalRes.isPassed ? 'text-emerald-700' : 'text-rose-600')}">
                            ${evalRes.isGraded ? evalRes.finalScore : '—'}
                        </span>
                    </div>
                    <div class="w-24 h-1.5 bg-slate-100 rounded-full overflow-hidden mt-1 border border-slate-200/50">
                        <div id="score-bar-${p.id}" class="h-full rounded-full transition-all duration-200 ${!evalRes.isGraded ? 'bg-transparent' : (evalRes.isPassed ? 'bg-emerald-600' : 'bg-rose-500')}" style="width: ${barWidth}%"></div>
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

function setExamGradeField(exam, participantId, field, rawValue, maxAllowed, inputEl, overflowMessage) {
    if (!appState.grades[exam.id]) appState.grades[exam.id] = {};
    if (!appState.grades[exam.id][participantId]) appState.grades[exam.id][participantId] = {};

    const strVal = String(rawValue ?? '').trim();
    if (strVal === '') {
        appState.grades[exam.id][participantId][field] = null;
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

function updateRowDisplayOnly(exam, participantId) {
    const evalRes = evaluateParticipantScore(exam, participantId);
    const mode = getExamScoringMode(exam);

    const passBadgeEl = document.getElementById(`pass-badge-${participantId}`);
    if (passBadgeEl) {
        passBadgeEl.innerHTML = renderPassBadgeHtml(evalRes.status);
    }

    const finalEl = document.getElementById(`final-score-${participantId}`);
    if (finalEl) {
        finalEl.textContent = evalRes.isGraded ? evalRes.finalScore : '—';
        finalEl.className = `font-mono tabular-nums font-bold text-sm sm:text-base ${!evalRes.isGraded ? 'text-slate-300' : (evalRes.isPassed ? 'text-emerald-700' : 'text-rose-600')}`;
    }

    const barEl = document.getElementById(`score-bar-${participantId}`);
    if (barEl) {
        const barWidth = evalRes.isGraded ? Math.min(100, Math.max(0, evalRes.finalScore)) : 0;
        barEl.style.width = `${barWidth}%`;
        barEl.className = `h-full rounded-full transition-all duration-200 ${!evalRes.isGraded ? 'bg-transparent' : (evalRes.isPassed ? 'bg-emerald-600' : 'bg-rose-500')}`;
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
    const middleColLabel = isOverallMode ? 'Exams Graded' : 'Correct';
    const colSpan = isDirectMode ? 7 : 8;

    if (rankingThead) {
        rankingThead.innerHTML = `<tr>
            <th class="py-3 px-4 w-16 text-center">Rank #</th>
            <th class="py-3 px-4 min-w-[145px]">Personnel ID</th>
            <th class="py-3 px-4 min-w-[100px]">Military Rank</th>
            <th class="py-3 px-4 min-w-[190px]">Full Name</th>
            <th class="py-3 px-4 min-w-[155px]">Unit</th>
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
            ${isDirectMode ? '' : `<td class="py-3 px-4 text-center font-mono text-xs font-medium text-slate-600">${item.detailText}</td>`}
            <td class="py-3 px-4 text-right font-mono tabular-nums font-bold text-sm sm:text-base ${!item.isGraded ? 'text-slate-400' : (item.isPassed ? 'text-emerald-700' : 'text-rose-600')}">
                ${item.isGraded ? item.finalScore : '—'}
            </td>
            <td class="py-3 px-4 text-center">
                ${item.isGraded ? renderPassBadgeHtml(item.status) : '<span class="text-xs font-mono text-slate-400">—</span>'}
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

function setupDragAndDrop() {
    const dropzone = document.getElementById('excelDropzone');
    if (!dropzone) return;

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
        if (file) setSelectedImportFile(file);
    });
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
    reader.onload = function (e) {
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

            const exam = getActiveExam();
            if (Object.keys(importedGradesMap).length > 0 && exam) {
                if (!appState.grades[exam.id]) appState.grades[exam.id] = {};
                const examMode = getExamScoringMode(exam);
                const maxQ = Math.max(1, parseInt(exam.questionCount, 10) || 1);
                let clampedImportCount = 0;
                const activeIds = new Set(appState.participants.map(p => p.id));

                Object.keys(importedGradesMap).forEach(id => {
                    if (!activeIds.has(id)) return;
                    const importedRec = importedGradesMap[id];
                    if (examMode === 'direct') {
                        if (importedRec.directScore !== undefined) {
                            let scoreVal = importedRec.directScore;
                            if (scoreVal > 100) {
                                scoreVal = 100;
                                clampedImportCount++;
                            }
                            appState.grades[exam.id][id] = {
                                ...(appState.grades[exam.id][id] || {}),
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
                            appState.grades[exam.id][id] = {
                                ...(appState.grades[exam.id][id] || {}),
                                correctCount: Math.max(0, val)
                            };
                        }
                    }
                });
                if (clampedImportCount > 0) {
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

function deleteParticipant(participantId) {
    if (!requireParticipantWorkbook()) return;
    showConfirm(
        'Delete Participant',
        'This participant and their recorded scores across all exams will be removed. Continue?',
        () => {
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
        () => {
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
async function exportLeaderboardToExcel() {
    const selectedExamFilter = document.getElementById('rankingExamFilter')?.value || 'all';
    if (selectedExamFilter === 'all') {
        await exportOverallResultsToExcel();
    } else {
        await exportResultsToExcel(selectedExamFilter);
    }
}

async function exportOverallResultsToExcel() {
    if (appState.exams.length === 0) {
        showToast('No exams available to export.', 'warning');
        return;
    }
    const rankedList = computeOverallRankedList();
    const gradedList = rankedList.filter(r => r.isGraded);
    if (rankedList.length === 0) {
        showToast('No participant data available to export.', 'warning');
        return;
    }

    const scores = gradedList.map(r => r.finalScore);
    const passedCount = gradedList.filter(r => r.isPassed).length;
    const failedCount = gradedList.length - passedCount;
    const avgScore = gradedList.length > 0
        ? (scores.reduce((acc, s) => acc + s, 0) / gradedList.length).toFixed(2)
        : '0.00';
    const highestScore = gradedList.length > 0 ? Math.max(...scores).toFixed(2) : '0.00';

    const wb = XLSX.utils.book_new();
    const wsData = [];
    wsData.push(['PRELIMINARY ASSESSMENT — OVERALL ASSESSMENT REPORT']);
    wsData.push(['Scope', `All Exams (${appState.exams.length})`]);
    wsData.push(['Total Participants', rankedList.length]);
    wsData.push(['Evaluated Count', gradedList.length]);
    wsData.push(['Passed Count', passedCount]);
    wsData.push(['Failed Count', failedCount]);
    wsData.push(['Overall Average', Number(avgScore)]);
    wsData.push(['Highest Average', Number(highestScore)]);
    wsData.push(['Export Timestamp', new Date().toLocaleString('en-US')]);
    wsData.push([]);

    const tableHeader = [
        'Rank #',
        'Personnel ID',
        'Military Rank',
        'Full Name',
        'Unit',
        ...appState.exams.map(e => e.title),
        'Exams Graded',
        'Average (0-100)',
        'Status'
    ];
    wsData.push(tableHeader);
    const startDataRowIdx = wsData.length;

    rankedList.forEach(item => {
        wsData.push([
            item.rankNumber !== null ? item.rankNumber : '-',
            String(item.nrp || '-'),
            item.rank || '-',
            item.name,
            item.unit || '-',
            ...appState.exams.map(e => {
                const res = item.perExamScores[e.id];
                return res && res.isGraded ? res.finalScore : '-';
            }),
            item.detailText,
            item.isGraded ? item.finalScore : 0,
            item.status
        ]);
    });

    const ws = XLSX.utils.aoa_to_sheet(wsData);
    for (let i = 0; i < rankedList.length; i++) {
        const nrpCellAddr = XLSX.utils.encode_cell({ r: startDataRowIdx + i, c: 1 });
        if (ws[nrpCellAddr]) {
            ws[nrpCellAddr].t = 's';
            ws[nrpCellAddr].z = '@';
            ws[nrpCellAddr].v = String(rankedList[i].nrp || '-');
        }
    }
    ws['!cols'] = [
        { wch: 10 },
        { wch: 24 },
        { wch: 16 },
        { wch: 32 },
        { wch: 24 },
        ...appState.exams.map(() => ({ wch: 18 })),
        { wch: 14 },
        { wch: 18 },
        { wch: 12 }
    ];

    XLSX.utils.book_append_sheet(wb, ws, 'Overall Leaderboard');
    XLSX.writeFile(wb, 'overall_exam_results.xlsx');
    showToast('Excel report overall_exam_results.xlsx downloaded.', 'success');
}

async function exportResultsToExcel(targetExamId, silent = false) {
    const exam = targetExamId
        ? (appState.exams.find(e => e.id === targetExamId) || getActiveExam())
        : getActiveExam();
    if (!exam) {
        if (!silent) showToast('Create or select an exam before exporting results.', 'warning');
        return;
    }
    const rankedList = computeRankedList(exam);
    const gradedList = rankedList.filter(r => r.isGraded);

    if (rankedList.length === 0) {
        if (!silent) showToast('No participant data available to export.', 'warning');
        return;
    }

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
    const wb = XLSX.utils.book_new();
    const wsData = [];

    // Executive Header Block
    wsData.push(['PRELIMINARY ASSESSMENT — OFFICIAL ASSESSMENT REPORT']);
    wsData.push(['Exam Title', exam.title]);
    wsData.push(['Scoring Mode', isDirectMode ? 'Direct Score (0-100)' : 'Questions (Correct / Wrong)']);
    if (!isDirectMode) {
        wsData.push(['Total Questions', exam.questionCount]);
    }
    wsData.push(['Passing Score', passingScore]);
    wsData.push(['Total Participants', rankedList.length]);
    wsData.push(['Evaluated Count', gradedList.length]);
    wsData.push(['Passed Count', passedCount]);
    wsData.push(['Failed Count', failedCount]);
    wsData.push(['Class Average', Number(avgScore)]);
    wsData.push(['Highest Score', Number(highestScore)]);
    wsData.push(['Export Timestamp', new Date().toLocaleString('en-US')]);
    wsData.push([]);

    // Ranked Table Header
    const tableHeader = isDirectMode
        ? [
            'Rank #',
            'Personnel ID',
            'Military Rank',
            'Full Name',
            'Unit',
            'Final Score (0-100)',
            'Status'
        ]
        : [
            'Rank #',
            'Personnel ID',
            'Military Rank',
            'Full Name',
            'Unit',
            'Correct Answers',
            'Wrong Answers',
            'Total Questions',
            'Final Score (0-100)',
            'Status'
        ];
    wsData.push(tableHeader);

    const startDataRowIdx = wsData.length;

    // Ranked Table Rows
    rankedList.forEach(item => {
        if (isDirectMode) {
            wsData.push([
                item.rankNumber !== null ? item.rankNumber : '-',
                String(item.nrp || '-'),
                item.rank || '-',
                item.name,
                item.unit || '-',
                item.isGraded ? item.finalScore : 0,
                item.status
            ]);
        } else {
            wsData.push([
                item.rankNumber !== null ? item.rankNumber : '-',
                String(item.nrp || '-'),
                item.rank || '-',
                item.name,
                item.unit || '-',
                item.isGraded ? item.correctCount : 0,
                item.isGraded ? item.wrongCount : exam.questionCount,
                exam.questionCount,
                item.isGraded ? item.finalScore : 0,
                item.status
            ]);
        }
    });

    const ws = XLSX.utils.aoa_to_sheet(wsData);

    // Explicitly enforce text type ('s') & '@' format on NRP column (Column B / index 1)
    for (let i = 0; i < rankedList.length; i++) {
        const nrpCellAddr = XLSX.utils.encode_cell({ r: startDataRowIdx + i, c: 1 });
        if (ws[nrpCellAddr]) {
            ws[nrpCellAddr].t = 's';
            ws[nrpCellAddr].z = '@';
            ws[nrpCellAddr].v = String(rankedList[i].nrp || '-');
        }
    }

    ws['!cols'] = isDirectMode
        ? [
            { wch: 10 }, // Rank #
            { wch: 24 }, // NRP
            { wch: 16 }, // Military Rank
            { wch: 32 }, // Full Name
            { wch: 24 }, // Satrad / Unit
            { wch: 22 }, // Final Score (0-100)
            { wch: 12 }  // Status
        ]
        : [
            { wch: 10 }, // Rank #
            { wch: 24 }, // NRP
            { wch: 16 }, // Military Rank
            { wch: 32 }, // Full Name
            { wch: 24 }, // Satrad / Unit
            { wch: 17 }, // Correct Answers
            { wch: 17 }, // Wrong Answers
            { wch: 17 }, // Total Questions
            { wch: 22 }, // Final Score (0-100)
            { wch: 12 }  // Status
        ];

    XLSX.utils.book_append_sheet(wb, ws, 'Leaderboard Report');

    const examFolderName = exam.folderName || createExamFolderName(exam.title);
    const reportFileName = `hasil_ujian_${examFolderName.replace(/\s+/g, '_')}.xlsx`;
    const excelData = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    const excelBlob = new Blob([excelData], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });

    if (usesLocalWorkbookServer()) {
        const params = new URLSearchParams({ folderName: examFolderName, fileName: reportFileName });
        try {
            const response = await authFetch(`/api/exam-results?${params}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
                body: excelBlob
            });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || 'Failed to save Excel report.');
            if (!silent) showToast(`Excel report saved to ${examFolderName}/${reportFileName}.`, 'success');
            return;
        } catch (error) {
            console.error('Unable to save the exam report using the local server:', error);
            showToast(`Failed to save Excel report: ${error.message}`, 'error');
            return;
        }
    }

    const rootDir = await ensureExamRootDirectoryHandle();
    if (rootDir) {
        try {
            const examDirectory = await rootDir.getDirectoryHandle(examFolderName, { create: true });
            const fileHandle = await examDirectory.getFileHandle(reportFileName, { create: true });
            const writable = await fileHandle.createWritable();
            await writable.write(excelBlob);
            await writable.close();
            if (!silent) showToast(`Excel report saved to ${examFolderName}/${reportFileName}.`, 'success');
            return;
        } catch (error) {
            console.warn('Direct folder export unavailable, falling back to browser download:', error);
        }
    }

    if (!silent) {
        XLSX.writeFile(wb, reportFileName);
        showToast(`Excel report ${reportFileName} downloaded.`, 'success');
    }
}

// =========================================================================
// 9. MODAL CONTROLLERS
// =========================================================================
function setupModalListeners() {
    document.getElementById('examForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const editId = document.getElementById('editExamId').value;
        const title = document.getElementById('examTitleInput').value.trim();
        const scoringMode = document.querySelector('input[name="examScoringMode"]:checked')?.value === 'direct' ? 'direct' : 'questions';
        const questionCount = scoringMode === 'questions'
            ? Math.min(500, Math.max(1, parseInt(document.getElementById('examQuestionCountInput').value, 10) || 44))
            : null;
        const rawPassing = parseFloat(document.getElementById('examPassingScoreInput').value);
        const passingScore = !isNaN(rawPassing) ? Math.min(100, Math.max(0, formatCleanNumber(rawPassing))) : 75;

        if (!title) return;

        if (editId) {
            const idx = appState.exams.findIndex(ex => ex.id === editId);
            if (idx > -1) {
                const prevExam = appState.exams[idx];
                const prevMode = getExamScoringMode(prevExam);
                const prevQuestionCount = Math.max(1, parseInt(prevExam.questionCount, 10) || 44);
                const oldFolderName = prevExam.folderName || createExamFolderName(prevExam.title);

                const updatedGrades = JSON.parse(JSON.stringify(appState.grades[editId] || {}));
                let adjustedCount = 0;
                let convertedToDirectCount = 0;
                let convertedToQuestionsCount = 0;

                Object.keys(updatedGrades).forEach(pid => {
                    const rec = updatedGrades[pid];
                    if (!rec) return;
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
                    passingScore
                };

                let renameResult;
                try {
                    renameResult = await renameExamFolder(oldFolderName, updatedExamDraft, updatedGrades);
                } catch (error) {
                    console.error('Unable to update exam folder:', error);
                    showToast(`Failed to update exam folder: ${error.message}`, 'error');
                    return;
                }

                appState.exams[idx] = {
                    ...updatedExamDraft,
                    folderName: renameResult.folderName
                };
                appState.grades[editId] = updatedGrades;

                if (renameResult.hasReport) {
                    await exportResultsToExcel(editId, true);
                }

                if (adjustedCount > 0) {
                    showToast(`Exam updated & ${adjustedCount} scores capped at ${questionCount} questions.`, 'warning');
                } else if (convertedToDirectCount > 0) {
                    showToast(`Converted ${convertedToDirectCount} scores to 0–100 scale.`, 'success');
                } else if (convertedToQuestionsCount > 0) {
                    showToast(`Converted ${convertedToQuestionsCount} scores to correct answers (out of ${questionCount} questions).`, 'success');
                } else {
                    showToast('Exam configuration & folder updated.', 'success');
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
                createdAt
            };
            let folderName;
            try {
                folderName = await createExamFolder(newExam);
                if (!folderName) return;
            } catch (error) {
                if (error.name === 'AbortError') return;
                console.error('Unable to create the exam folder:', error);
                showToast(`Exam was not created because folder creation failed: ${error.message}`, 'error');
                return;
            }
            appState.exams.push({
                ...newExam,
                folderName
            });
            appState.activeExamId = newId;
            appState.grades[newId] = {};
            showToast(`Exam "${title}" created (${scoringMode === 'direct' ? 'Direct Score' : `${questionCount} questions`}).`, 'success');
        }

        saveState();
        closeExamModal();
        renderAll();
    });

    document.getElementById('participantForm').addEventListener('submit', (e) => {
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

function updateExamModalModeUI(mode) {
    const isDirect = mode === 'direct';
    const questionGroup = document.getElementById('examQuestionCountGroup');
    const questionInput = document.getElementById('examQuestionCountInput');
    const passingGroup = document.getElementById('examPassingScoreGroup');

    if (questionGroup) questionGroup.classList.toggle('hidden', isDirect);
    if (questionInput) questionInput.required = !isDirect;
    if (passingGroup) passingGroup.classList.toggle('sm:col-span-2', isDirect);
}

function openCreateExamModal() {
    document.getElementById('examModalTitle').textContent = 'Create New Exam';
    document.getElementById('editExamId').value = '';
    document.getElementById('examTitleInput').value = '';
    document.getElementById('examQuestionCountInput').value = 44;
    document.getElementById('examPassingScoreInput').value = 75;
    const defaultModeRadio = document.querySelector('input[name="examScoringMode"][value="questions"]');
    if (defaultModeRadio) defaultModeRadio.checked = true;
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
            const folderName = exam.folderName || createExamFolderName(exam.title);
            try {
                await deleteExamFolder(folderName);
            } catch (error) {
                console.error('Unable to delete exam folder:', error);
                showToast(`Failed to delete exam folder: ${error.message}`, 'error');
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
            participantWorkbookGeneration++;
            pendingParticipantSnapshot = null;
            participantWorkbookHandle = null;
            appState = { participants: [], exams: [], activeExamId: null, grades: {} };
            initApp();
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
