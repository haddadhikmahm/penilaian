'use strict';

const fflate = require('fflate');
const { DOMParser, XMLSerializer } = require('@xmldom/xmldom');

const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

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

    const orderA = typeof a.originalOrder === 'number' ? a.originalOrder : 0;
    const orderB = typeof b.originalOrder === 'number' ? b.originalOrder : 0;
    if (orderA !== orderB) return orderA - orderB;

    return String(a.name || '').localeCompare(String(b.name || ''), 'id', { sensitivity: 'base' });
}

function sortByRank(list) {
    return [...list].sort(compareParticipantsByRank);
}

function createParticipantId(nrp, rowIndex) {
    const normalizedNrp = String(nrp || '').trim();
    return normalizedNrp
        ? `p_nrp_${encodeURIComponent(normalizedNrp).replace(/'/g, '%27')}`
        : `p_row_${rowIndex}`;
}

function columnLettersToIndex(address) {
    const match = String(address || '').match(/^[A-Za-z]+/);
    if (!match) return -1;
    const letters = match[0].toUpperCase();
    let num = 0;
    for (let i = 0; i < letters.length; i++) {
        num = num * 26 + (letters.charCodeAt(i) - 64);
    }
    return num - 1;
}

function indexToColumnLetters(index) {
    let n = index + 1;
    let out = '';
    while (n > 0) {
        const rem = (n - 1) % 26;
        out = String.fromCharCode(65 + rem) + out;
        n = Math.floor((n - 1) / 26);
    }
    return out;
}

function getChildElements(node, localName) {
    const out = [];
    if (!node || !node.childNodes) return out;
    for (let i = 0; i < node.childNodes.length; i++) {
        const child = node.childNodes[i];
        if (child.nodeType === 1 && (!localName || child.localName === localName)) {
            out.push(child);
        }
    }
    return out;
}

function removeNode(node) {
    if (node && node.parentNode) {
        node.parentNode.removeChild(node);
    }
}

function parseXml(bytes) {
    const text = Buffer.from(bytes).toString('utf8');
    return new DOMParser().parseFromString(text, 'application/xml');
}

function serializeXml(doc) {
    const xml = new XMLSerializer().serializeToString(doc);
    return new Uint8Array(Buffer.from(xml, 'utf8'));
}

function collectTextNodes(node) {
    const nodes = node.getElementsByTagNameNS('*', 't');
    let text = '';
    for (let i = 0; i < nodes.length; i++) {
        text += nodes[i].textContent || '';
    }
    return text;
}

function findParticipantHeaderRow(aoa) {
    for (let r = 0; r < Math.min(15, aoa.length); r++) {
        const values = (aoa[r] || []).map(cell => String(cell || '').trim().toLowerCase());
        if (values.some(h => ['nama lengkap', 'full name', 'participant name', 'nama', 'name', 'nama peserta'].includes(h))) {
            return r;
        }
    }
    return 0;
}

function getParticipantColumnIndexes(headerRow) {
    const headers = (headerRow || []).map(cell => String(cell || '').trim().toLowerCase());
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

function resolveFirstSheetInfo(files) {
    if (!files['xl/workbook.xml'] || !files['xl/_rels/workbook.xml.rels']) {
        throw new Error('Invalid Excel workbook structure.');
    }
    const workbookXml = parseXml(files['xl/workbook.xml']);
    const relsXml = parseXml(files['xl/_rels/workbook.xml.rels']);

    const sheetNodes = workbookXml.getElementsByTagNameNS('*', 'sheet');
    if (!sheetNodes || sheetNodes.length === 0) {
        throw new Error('Workbook has no sheets.');
    }
    const firstSheet = sheetNodes[0];
    const sheetName = firstSheet.getAttribute('name') || 'Sheet1';
    const relId =
        firstSheet.getAttributeNS(REL_NS, 'id') ||
        firstSheet.getAttribute('r:id') ||
        firstSheet.getAttribute('id');

    let target = '';
    const relNodes = relsXml.getElementsByTagNameNS('*', 'Relationship');
    for (let i = 0; i < relNodes.length; i++) {
        if (relNodes[i].getAttribute('Id') === relId) {
            target = relNodes[i].getAttribute('Target') || '';
            break;
        }
    }
    if (!target) {
        throw new Error('Participant sheet relationship not found in workbook.');
    }

    const parts = target.startsWith('/') ? [] : ['xl'];
    target.split('/').forEach(part => {
        if (part === '..') parts.pop();
        else if (part && part !== '.') parts.push(part);
    });
    const sheetPath = parts.join('/');
    if (!files[sheetPath]) {
        throw new Error(`Worksheet missing in archive: ${sheetPath}`);
    }

    return { workbookXml, sheetName, sheetPath };
}

function readSharedStrings(files) {
    const sharedStrings = [];
    if (!files['xl/sharedStrings.xml']) return sharedStrings;
    const sharedXml = parseXml(files['xl/sharedStrings.xml']);
    const siNodes = sharedXml.getElementsByTagNameNS('*', 'si');
    for (let i = 0; i < siNodes.length; i++) {
        sharedStrings.push(collectTextNodes(siNodes[i]));
    }
    return sharedStrings;
}

function extractCellValue(cell, sharedStrings) {
    const type = cell.getAttribute('t') || '';
    if (type === 'inlineStr') {
        return collectTextNodes(cell);
    }
    const vNodes = getChildElements(cell, 'v');
    const raw = vNodes.length > 0 ? (vNodes[0].textContent || '') : '';
    if (type === 's') {
        const idx = parseInt(raw, 10);
        return Number.isFinite(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : '';
    }
    return raw;
}

function parseSheetRows(sheetXml, sharedStrings) {
    const sheetDataList = sheetXml.getElementsByTagNameNS('*', 'sheetData');
    if (!sheetDataList || sheetDataList.length === 0) {
        throw new Error('Participant worksheet has no sheetData.');
    }
    const sheetData = sheetDataList[0];
    const rowNodes = getChildElements(sheetData, 'row');
    const rowMap = new Map();
    let maxRowNum = 0;
    let maxColIdx = 0;

    for (const rowNode of rowNodes) {
        const rNum = parseInt(rowNode.getAttribute('r'), 10);
        if (!Number.isFinite(rNum) || rNum <= 0) continue;
        if (rNum > maxRowNum) maxRowNum = rNum;
        const cells = new Map();
        for (const cell of getChildElements(rowNode, 'c')) {
            const colIdx = columnLettersToIndex(cell.getAttribute('r'));
            if (colIdx < 0) continue;
            if (colIdx > maxColIdx) maxColIdx = colIdx;
            cells.set(colIdx, extractCellValue(cell, sharedStrings));
        }
        rowMap.set(rNum, { rowNode, cells });
    }

    const aoa = [];
    for (let r = 1; r <= maxRowNum; r++) {
        const arr = [];
        const entry = rowMap.get(r);
        if (entry) {
            for (let c = 0; c <= maxColIdx; c++) {
                arr.push(entry.cells.has(c) ? entry.cells.get(c) : '');
            }
        }
        aoa.push(arr);
    }

    return { sheetData, rowMap, aoa };
}

function normalizeNrpValue(raw) {
    const str = String(raw ?? '').trim();
    if (!str) return '';
    if (/^-?\d+(\.\d+)?[eE][+-]?\d+$/.test(str)) {
        const num = Number(str);
        if (Number.isFinite(num)) {
            return num.toLocaleString('fullwide', { useGrouping: false }).trim();
        }
    }
    return str;
}

function parseParticipantsFromWorkbookBuffer(buffer) {
    const files = fflate.unzipSync(new Uint8Array(buffer));
    const { sheetPath } = resolveFirstSheetInfo(files);
    const sharedStrings = readSharedStrings(files);
    const sheetXml = parseXml(files[sheetPath]);
    const { aoa } = parseSheetRows(sheetXml, sharedStrings);

    if (aoa.length === 0) {
        throw new Error('Participant worksheet is empty.');
    }

    const headerRowIdx = findParticipantHeaderRow(aoa);
    const columns = getParticipantColumnIndexes(aoa[headerRowIdx] || []);
    if (columns.name < 0) {
        throw new Error('Participant name column not found in the first sheet.');
    }

    const participants = [];
    const usedIds = new Set();
    for (let r = headerRowIdx + 1; r < aoa.length; r++) {
        const row = aoa[r] || [];
        const name = String(row[columns.name] || '').trim();
        if (!name) continue;
        const nrp = columns.nrp < 0 ? '' : normalizeNrpValue(row[columns.nrp]);
        let id = createParticipantId(nrp, r + 1);
        if (usedIds.has(id)) id = `${id}_${r + 1}`;
        usedIds.add(id);

        participants.push({
            id,
            nrp,
            rank: columns.rank < 0 ? '' : String(row[columns.rank] || '').trim(),
            name,
            position: columns.position < 0 ? '' : String(row[columns.position] || '').trim(),
            batch: columns.batch < 0 ? '' : String(row[columns.batch] || '').trim(),
            unit: columns.unit < 0 ? '' : String(row[columns.unit] || '').trim(),
            originalOrder: participants.length
        });
    }

    return sortByRank(participants);
}

function getOrCreateWorkbookCell(xmlDocument, row, column, namespace) {
    const address = `${indexToColumnLetters(column)}${row.getAttribute('r')}`;
    const cells = getChildElements(row, 'c');
    let cell = cells.find(c => c.getAttribute('r') === address);
    if (!cell) {
        cell = xmlDocument.createElementNS(namespace, 'c');
        cell.setAttribute('r', address);
        const nextCell = cells.find(c => columnLettersToIndex(c.getAttribute('r')) > column);
        row.insertBefore(cell, nextCell || null);
    }
    return cell;
}

function setWorkbookCellValue(xmlDocument, cell, value, namespace, asText) {
    while (cell.firstChild) {
        cell.removeChild(cell.firstChild);
    }
    if (asText) {
        cell.setAttribute('t', 'inlineStr');
        const inline = xmlDocument.createElementNS(namespace, 'is');
        const text = xmlDocument.createElementNS(namespace, 't');
        const str = String(value ?? '');
        text.textContent = str;
        if (/^\s|\s$/.test(str)) {
            text.setAttributeNS(XML_NS, 'xml:space', 'preserve');
        }
        inline.appendChild(text);
        cell.appendChild(inline);
    } else {
        cell.removeAttribute('t');
        const numeric = xmlDocument.createElementNS(namespace, 'v');
        numeric.textContent = String(value ?? '');
        cell.appendChild(numeric);
    }
}

function updateWorkbookSummaryRanges(files, workbookXml, sheetName, lastRow, lastColumnLetter, participantSheetPath) {
    const escapedName = sheetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rangePattern = new RegExp(`('${escapedName}'!\\$[A-Z]+\\$\\d+:\\$[A-Z]+\\$)\\d+`, 'g');

    Object.keys(files)
        .filter(p => /^xl\/worksheets\/sheet\d+\.xml$/.test(p) && p !== participantSheetPath)
        .forEach(p => {
            const doc = parseXml(files[p]);
            const formulas = doc.getElementsByTagNameNS('*', 'f');
            for (let i = 0; i < formulas.length; i++) {
                const formula = formulas[i];
                formula.textContent = (formula.textContent || '').replace(rangePattern, `$1${lastRow}`);
            }
            files[p] = serializeXml(doc);
        });

    const definedNames = workbookXml.getElementsByTagNameNS('*', 'definedName');
    for (let i = 0; i < definedNames.length; i++) {
        const defName = definedNames[i];
        const attrName = defName.getAttribute('name') || '';
        if (attrName.includes('FilterDatabase')) {
            defName.textContent = (defName.textContent || '').replace(
                /(!\$[A-Z]+\$\d+:\$)[A-Z]+\$\d+/,
                `$1${lastColumnLetter}$${lastRow}`
            );
        }
    }
    files['xl/workbook.xml'] = serializeXml(workbookXml);
}

function writeParticipantsToWorkbookBuffer(baseBuffer, participants) {
    const files = fflate.unzipSync(new Uint8Array(baseBuffer));
    const { workbookXml, sheetName, sheetPath } = resolveFirstSheetInfo(files);
    const sharedStrings = readSharedStrings(files);
    const sheetXml = parseXml(files[sheetPath]);
    const namespace = sheetXml.documentElement.namespaceURI;
    const { sheetData, rowMap, aoa } = parseSheetRows(sheetXml, sharedStrings);

    const headerRowIdx = findParticipantHeaderRow(aoa);
    const headerRowNumber = headerRowIdx + 1;
    const headerEntry = rowMap.get(headerRowNumber);
    if (!headerEntry) {
        throw new Error('Participant header row not found in Excel file.');
    }

    const columns = getParticipantColumnIndexes(aoa[headerRowIdx] || []);
    if (columns.name < 0) {
        throw new Error('Participant name column not found in the first sheet.');
    }
    if (columns.number < 0 && String((aoa[headerRowIdx] || [])[0] || '').trim().toLowerCase() === 'no') {
        columns.number = 0;
    }

    let nextColIdx = Math.max((aoa[headerRowIdx] || []).length, 5);
    const hasAnyPosition = (participants || []).some(p => String(p.position || '').trim() !== '');
    if (columns.position < 0 && hasAnyPosition) {
        columns.position = nextColIdx++;
        const posHeaderCell = getOrCreateWorkbookCell(sheetXml, headerEntry.rowNode, columns.position, namespace);
        setWorkbookCellValue(sheetXml, posHeaderCell, 'Jabatan', namespace, true);
    }

    const hasAnyBatch = (participants || []).some(p => String(p.batch || '').trim() !== '');
    if (columns.batch < 0 && hasAnyBatch) {
        columns.batch = nextColIdx++;
        const batchHeaderCell = getOrCreateWorkbookCell(sheetXml, headerEntry.rowNode, columns.batch, namespace);
        setWorkbookCellValue(sheetXml, batchHeaderCell, 'Batch', namespace, true);
    }

    const mappedColumns = [columns.name, columns.nrp, columns.rank, columns.position, columns.batch, columns.unit, columns.number]
        .filter(idx => idx >= 0);
    const mappedSet = new Set(mappedColumns);
    const maxColumn = Math.max(...mappedColumns);

    const oldParticipantRows = [];
    const sortedRowEntries = Array.from(rowMap.entries()).sort((a, b) => a[0] - b[0]);
    for (const [rNum, entry] of sortedRowEntries) {
        if (rNum <= headerRowNumber) continue;
        const nameVal = String(entry.cells.get(columns.name) || '').trim();
        if (nameVal) {
            oldParticipantRows.push({ rowNumber: rNum, rowNode: entry.rowNode });
        }
    }

    const startRowNumber = oldParticipantRows.length > 0
        ? oldParticipantRows[0].rowNumber
        : headerRowNumber + 1;
    const rowTemplates = new Map(oldParticipantRows.map(item => [item.rowNumber, item.rowNode.cloneNode(true)]));
    const lastTemplate = oldParticipantRows.length > 0
        ? oldParticipantRows[oldParticipantRows.length - 1].rowNode.cloneNode(true)
        : null;

    oldParticipantRows.forEach(item => removeNode(item.rowNode));

    const safeParticipants = Array.isArray(participants) ? participants : [];
    safeParticipants.forEach((participant, index) => {
        const rowNumber = startRowNumber + index;
        const exactTemplate = rowTemplates.get(rowNumber);
        const template = exactTemplate || lastTemplate;
        const row = template ? template.cloneNode(true) : sheetXml.createElementNS(namespace, 'row');
        row.setAttribute('r', String(rowNumber));

        const isClonedFallback = !exactTemplate;
        for (const cell of getChildElements(row, 'c')) {
            const addr = cell.getAttribute('r') || '';
            const colLetter = addr.replace(/[0-9]/g, '');
            const colIdx = columnLettersToIndex(colLetter);
            if (isClonedFallback) {
                cell.setAttribute('r', `${colLetter}${rowNumber}`);
            }
            if (isClonedFallback && !mappedSet.has(colIdx)) {
                removeNode(cell);
            }
        }

        const rowValues = [
            [columns.name, participant.name || '', true],
            [columns.nrp, participant.nrp || '', true],
            [columns.rank, participant.rank || '', true],
            [columns.position, participant.position || '', true],
            [columns.batch, participant.batch || '', true],
            [columns.unit, participant.unit || '', true],
            [columns.number, index + 1, false]
        ];
        for (const [colIdx, val, isText] of rowValues) {
            if (colIdx < 0) continue;
            const cell = getOrCreateWorkbookCell(sheetXml, row, colIdx, namespace);
            setWorkbookCellValue(sheetXml, cell, val, namespace, isText);
        }

        sheetData.appendChild(row);
    });

    const allRows = getChildElements(sheetData, 'row')
        .sort((a, b) => parseInt(a.getAttribute('r'), 10) - parseInt(b.getAttribute('r'), 10));
    allRows.forEach(r => sheetData.appendChild(r));

    const lastRow = Math.max(headerRowNumber, startRowNumber + safeParticipants.length - 1);
    const lastColLetter = indexToColumnLetters(maxColumn);

    const dimensions = sheetXml.getElementsByTagNameNS('*', 'dimension');
    if (dimensions.length > 0) {
        dimensions[0].setAttribute('ref', `A1:${lastColLetter}${lastRow}`);
    }
    const filters = sheetXml.getElementsByTagNameNS('*', 'autoFilter');
    if (filters.length > 0) {
        filters[0].setAttribute('ref', `A${headerRowNumber}:${lastColLetter}${lastRow}`);
    }

    files[sheetPath] = serializeXml(sheetXml);
    updateWorkbookSummaryRanges(
        files,
        workbookXml,
        sheetName,
        Math.max(lastRow, headerRowNumber + 1),
        lastColLetter,
        sheetPath
    );

    const updatedBytes = fflate.zipSync(files, { level: 6 });
    return Buffer.from(updatedBytes);
}

module.exports = {
    getRankWeight,
    compareParticipantsByRank,
    sortByRank,
    createParticipantId,
    parseParticipantsFromWorkbookBuffer,
    writeParticipantsToWorkbookBuffer
};
