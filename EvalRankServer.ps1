$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$workbookPath = Join-Path $root 'data_peserta.xlsx'
$examRoot = Join-Path $root 'ujian'
$listener = [System.Net.HttpListener]::new()
$listener.Prefixes.Add('http://127.0.0.1:8765/')

function Read-ZipEntryText($archive, [string]$name) {
    $entry = $archive.GetEntry($name)
    if (-not $entry) { return $null }
    $reader = [System.IO.StreamReader]::new($entry.Open())
    try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
}

function Get-ColumnIndex([string]$address) {
    $letters = [regex]::Match($address, '^[A-Za-z]+').Value.ToUpperInvariant()
    $number = 0
    foreach ($letter in $letters.ToCharArray()) {
        $number = ($number * 26) + ([int]$letter - [int][char]'A' + 1)
    }
    return $number - 1
}

function Get-ColumnName([int]$index) {
    $name = ''
    $number = $index + 1
    while ($number -gt 0) {
        $remainder = ($number - 1) % 26
        $name = [string][char]([int][char]'A' + $remainder) + $name
        $number = [math]::Floor(($number - 1) / 26)
    }
    return $name
}

function Get-WorkbookContext {
    if (-not (Test-Path -LiteralPath $workbookPath -PathType Leaf)) {
        throw "Workbook not found: $workbookPath"
    }
    $archive = [System.IO.Compression.ZipFile]::OpenRead($workbookPath)
    try {
        $settings = [System.Xml.XmlReaderSettings]::new()
        $settings.DtdProcessing = [System.Xml.DtdProcessing]::Prohibit
        $settings.XmlResolver = $null

        $workbookXml = [System.Xml.XmlDocument]::new()
        $workbookXml.XmlResolver = $null
        $workbookXml.LoadXml((Read-ZipEntryText $archive 'xl/workbook.xml'))
        $relationshipsXml = [System.Xml.XmlDocument]::new()
        $relationshipsXml.XmlResolver = $null
        $relationshipsXml.LoadXml((Read-ZipEntryText $archive 'xl/_rels/workbook.xml.rels'))
        $firstSheet = $workbookXml.SelectSingleNode("/*[local-name()='workbook']/*[local-name()='sheets']/*[local-name()='sheet'][1]")
        if (-not $firstSheet) { throw 'Workbook has no visible sheets.' }
        $relationshipId = $firstSheet.GetAttribute('id', 'http://schemas.openxmlformats.org/officeDocument/2006/relationships')
        $relationship = $relationshipsXml.SelectSingleNode("/*[local-name()='Relationships']/*[local-name()='Relationship'][@Id='$relationshipId']")
        if (-not $relationship) { throw 'Participant sheet relationship is missing.' }
        $target = $relationship.GetAttribute('Target')
        $sheetPath = if ($target.StartsWith('/')) { $target.TrimStart('/') } else { [System.IO.Path]::GetFullPath((Join-Path $root ('xl\' + $target))).Replace($root + '\', '').Replace('\', '/') }
        $sheetPath = $sheetPath.Replace('\', '/')

        $sharedStrings = @()
        $sharedText = Read-ZipEntryText $archive 'xl/sharedStrings.xml'
        if ($sharedText) {
            $sharedXml = [System.Xml.XmlDocument]::new()
            $sharedXml.XmlResolver = $null
            $sharedXml.LoadXml($sharedText)
            foreach ($item in $sharedXml.SelectNodes("//*[local-name()='si']")) {
                $sharedStrings += ,(($item.SelectNodes(".//*[local-name()='t']") | ForEach-Object { $_.InnerText }) -join '')
            }
        }

        $sheetXml = [System.Xml.XmlDocument]::new()
        $sheetXml.XmlResolver = $null
        $sheetXml.LoadXml((Read-ZipEntryText $archive $sheetPath))
        $rows = @()
        foreach ($row in $sheetXml.SelectNodes("//*[local-name()='sheetData']/*[local-name()='row']")) {
            $cells = @{}
            foreach ($cell in $row.SelectNodes("./*[local-name()='c']")) {
                $column = Get-ColumnIndex $cell.GetAttribute('r')
                $type = $cell.GetAttribute('t')
                if ($type -eq 'inlineStr') {
                    $value = ($cell.SelectNodes(".//*[local-name()='t']") | ForEach-Object { $_.InnerText }) -join ''
                } elseif ($type -eq 's') {
                    $value = $sharedStrings[[int]$cell.SelectSingleNode("./*[local-name()='v']").InnerText]
                } else {
                    $valueNode = $cell.SelectSingleNode("./*[local-name()='v']")
                    $value = if ($valueNode) { $valueNode.InnerText } else { '' }
                }
                $cells[$column] = $value
            }
            $rows += ,$cells
        }
        if ($rows.Count -eq 0) { throw 'Participant worksheet is empty.' }

        $headers = $rows[0]
        $findColumn = {
            param([string[]]$exact, [string[]]$partial)
            foreach ($column in $headers.Keys) {
                $header = ([string]$headers[$column]).Trim().ToLowerInvariant()
                if ($exact -contains $header) { return [int]$column }
            }
            foreach ($column in $headers.Keys) {
                $header = ([string]$headers[$column]).Trim().ToLowerInvariant()
                foreach ($term in $partial) {
                    if ($header.Contains($term)) { return [int]$column }
                }
            }
            return -1
        }
        $columns = @{
            name = & $findColumn @('nama lengkap', 'full name', 'participant name', 'nama', 'name', 'nama peserta') @('nama', 'name')
            nrp = & $findColumn @('nip / nrp / nomor induk pegawai', 'nrp', 'nip') @('nrp', 'nip', 'nomor induk pegawai')
            rank = & $findColumn @('pangkat / golongan', 'pangkat', 'military rank', 'rank') @('pangkat', 'golongan', 'military rank')
            position = & $findColumn @('jabatan', 'position', 'role') @('jabatan', 'position')
            unit = & $findColumn @('satuan kerja / unit', 'satrad / unit', 'satrad', 'unit', 'satuan') @('satuan kerja', 'satrad', 'unit', 'instansi')
            number = & $findColumn @('no', 'nomor', 'no.') @()
        }
        if ($columns.name -lt 0) { throw 'Nama column not found in the first worksheet.' }

        $participants = @()
        for ($rowIndex = 1; $rowIndex -lt $rows.Count; $rowIndex++) {
            $row = $rows[$rowIndex]
            $name = if ($row.ContainsKey($columns.name)) { [string]$row[$columns.name] } else { '' }
            if ([string]::IsNullOrWhiteSpace($name)) { continue }
            $nrp = if ($columns.nrp -ge 0 -and $row.ContainsKey($columns.nrp)) { [string]$row[$columns.nrp] } else { '' }
            $participants += @{
                id = if ($nrp) { 'p_nrp_' + [uri]::EscapeDataString($nrp.Trim()).Replace("'", '%27') } else { "p_row_$($rowIndex + 1)" }
                nrp = $nrp.Trim()
                rank = if ($columns.rank -ge 0 -and $row.ContainsKey($columns.rank)) { [string]$row[$columns.rank] } else { '' }
                name = $name.Trim()
                position = if ($columns.position -ge 0 -and $row.ContainsKey($columns.position)) { [string]$row[$columns.position] } else { '' }
                unit = if ($columns.unit -ge 0 -and $row.ContainsKey($columns.unit)) { [string]$row[$columns.unit] } else { '' }
                originalOrder = $rowIndex - 1
            }
        }
        return @{ participants = $participants; columns = $columns; sheetPath = $sheetPath; sheetName = $firstSheet.GetAttribute('name'); namespace = $sheetXml.DocumentElement.NamespaceURI }
    } finally {
        $archive.Dispose()
    }
}

function Get-OrCreateCell($document, $row, [int]$column, [string]$namespace) {
    $address = (Get-ColumnName $column) + $row.GetAttribute('r')
    $cell = $row.SelectSingleNode("./*[local-name()='c'][@r='$address']")
    if (-not $cell) {
        $cell = $document.CreateElement('c', $namespace)
        $cell.SetAttribute('r', $address)
        $next = $null
        foreach ($existing in $row.SelectNodes("./*[local-name()='c']")) {
            if ((Get-ColumnIndex $existing.GetAttribute('r')) -gt $column) { $next = $existing; break }
        }
        if ($next) { [void]$row.InsertBefore($cell, $next) } else { [void]$row.AppendChild($cell) }
    }
    return $cell
}

function Set-WorkbookCell($document, $cell, $value, [string]$namespace, [bool]$text) {
    while ($cell.HasChildNodes) { [void]$cell.RemoveChild($cell.FirstChild) }
    if ($text) {
        $cell.SetAttribute('t', 'inlineStr')
        $inline = $document.CreateElement('is', $namespace)
        $textNode = $document.CreateElement('t', $namespace)
        $textNode.InnerText = [string]$value
        if ([string]$value -match '^\s|\s$') { $space = $document.CreateAttribute('xml', 'space', 'http://www.w3.org/XML/1998/namespace'); $space.Value = 'preserve'; [void]$textNode.Attributes.Append($space) }
        [void]$inline.AppendChild($textNode)
        [void]$cell.AppendChild($inline)
    } else {
        $cell.RemoveAttribute('t')
        $valueNode = $document.CreateElement('v', $namespace)
        $valueNode.InnerText = [string]$value
        [void]$cell.AppendChild($valueNode)
    }
}

function Write-Participants($participants) {
    $context = Get-WorkbookContext
    $columns = $context.columns
    if ($columns.position -lt 0) { $columns.position = 5 }
    if ($columns.number -lt 0 -and $columns.name -gt 0) {
        $context.columns.number = 0
        $columns.number = 0
    }
    $mapped = @($columns.name, $columns.nrp, $columns.rank, $columns.position, $columns.unit, $columns.number | Where-Object { $_ -ge 0 } | Select-Object -Unique)
    $maxColumn = ($mapped | Measure-Object -Maximum).Maximum
    $archive = [System.IO.Compression.ZipFile]::OpenRead($workbookPath)
    try {
        $entry = $archive.GetEntry($context.sheetPath)
        $reader = [System.IO.StreamReader]::new($entry.Open())
        try { $sheetText = $reader.ReadToEnd() } finally { $reader.Dispose() }
    } finally { $archive.Dispose() }

    $document = [System.Xml.XmlDocument]::new()
    $document.PreserveWhitespace = $true
    $document.XmlResolver = $null
    $document.LoadXml($sheetText)
    $namespace = $context.namespace
    $sheetData = $document.SelectSingleNode("//*[local-name()='sheetData']")
    $headerRow = $sheetData.SelectSingleNode("./*[local-name()='row'][@r='1']")
    if (-not $headerRow) { throw 'Participant header row was not found.' }
    if ($context.columns.position -ge 0 -and $context.columns.position -ge 0) {
        $positionHeader = Get-OrCreateCell $document $headerRow $context.columns.position $namespace
        if ($positionHeader.SelectSingleNode("./*[local-name()='v' or local-name()='is']") -eq $null) {
            Set-WorkbookCell $document $positionHeader 'Jabatan' $namespace $true
        }
    }
    $nameLetter = Get-ColumnName $columns.name
    $oldRows = @($sheetData.SelectNodes("./*[local-name()='row']") | Where-Object {
        $rowNumber = [int]$_.GetAttribute('r')
        $rowNumber -gt 1 -and $document.SelectSingleNode("//*[local-name()='c'][@r='$nameLetter$rowNumber']/*[local-name()='v' or local-name()='is']")
    })
    $startRow = if ($oldRows.Count) { [int]$oldRows[0].GetAttribute('r') } else { 2 }
    $templates = @{}
    foreach ($row in $oldRows) { $templates[[int]$row.GetAttribute('r')] = $row.CloneNode($true) }
    foreach ($row in $oldRows) { [void]$sheetData.RemoveChild($row) }

    for ($index = 0; $index -lt $participants.Count; $index++) {
        $rowNumber = $startRow + $index
        $template = if ($templates.ContainsKey($rowNumber)) { $templates[$rowNumber] } elseif ($oldRows.Count) { $oldRows[$oldRows.Count - 1].CloneNode($true) } else { $null }
        $row = if ($template) { $template.CloneNode($true) } else { $document.CreateElement('row', $namespace) }
        $row.SetAttribute('r', [string]$rowNumber)
        foreach ($cell in @($row.SelectNodes("./*[local-name()='c']"))) {
            $column = Get-ColumnIndex $cell.GetAttribute('r')
            $cell.SetAttribute('r', (Get-ColumnName $column) + $rowNumber)
            if ($column -notin $mapped) { [void]$row.RemoveChild($cell) }
        }
        $person = $participants[$index]
        $values = @(
            @{ column = $columns.name; value = $person.name; text = $true },
            @{ column = $columns.nrp; value = $person.nrp; text = $true },
            @{ column = $columns.rank; value = $person.rank; text = $true },
            @{ column = $columns.position; value = $person.position; text = $true },
            @{ column = $columns.unit; value = $person.unit; text = $true },
            @{ column = $columns.number; value = $index + 1; text = $false }
        )
        foreach ($item in $values) {
            if ($item.column -lt 0) { continue }
            $cell = Get-OrCreateCell $document $row $item.column $namespace
            Set-WorkbookCell $document $cell $item.value $namespace $item.text
        }
        [void]$sheetData.AppendChild($row)
    }

    foreach ($row in @($sheetData.SelectNodes("./*[local-name()='row']") | Sort-Object { [int]$_.GetAttribute('r') })) {
        [void]$sheetData.AppendChild($row)
    }
    $lastRow = [math]::Max(2, $startRow + $participants.Count - 1)
    $dimension = $document.SelectSingleNode("/*[local-name()='worksheet']/*[local-name()='dimension']")
    if ($dimension) { $dimension.SetAttribute('ref', "A1$(Get-ColumnName $maxColumn)$lastRow") }
    $filter = $document.SelectSingleNode("//*[local-name()='autoFilter']")
    if ($filter) { $filter.SetAttribute('ref', "A1:$(Get-ColumnName $maxColumn)$lastRow") }

    $temporaryPath = Join-Path $root ('data_peserta.' + [guid]::NewGuid().ToString('N') + '.tmp')
    $output = [System.IO.File]::Open($temporaryPath, [System.IO.FileMode]::CreateNew)
    $destination = [System.IO.Compression.ZipArchive]::new($output, [System.IO.Compression.ZipArchiveMode]::Create)
    $source = [System.IO.Compression.ZipFile]::OpenRead($workbookPath)
    try {
        foreach ($item in $source.Entries) {
            $newEntry = $destination.CreateEntry($item.FullName, [System.IO.Compression.CompressionLevel]::Optimal)
            $targetStream = $newEntry.Open()
            try {
                if ($item.FullName -eq $context.sheetPath) {
                    $bytes = [System.Text.Encoding]::UTF8.GetBytes($document.OuterXml)
                    $targetStream.Write($bytes, 0, $bytes.Length)
                } elseif ($item.FullName -match '^xl/worksheets/sheet\d+\.xml$') {
                    $input = $item.Open()
                    $reader = [System.IO.StreamReader]::new($input)
                    try { $xml = $reader.ReadToEnd() } finally { $reader.Dispose(); $input.Dispose() }
                    $escaped = [regex]::Escape($context.sheetName)
                    $formulaPattern = "('" + $escaped + "'!\$[A-Z]+\$\d+:\$[A-Z]+\$)\d+"
                    $formulaDocument = [System.Xml.XmlDocument]::new()
                    $formulaDocument.PreserveWhitespace = $true
                    $formulaDocument.XmlResolver = $null
                    $formulaDocument.LoadXml($xml)
                    foreach ($formula in $formulaDocument.SelectNodes("//*[local-name()='f']")) {
                        $formula.InnerText = [regex]::Replace($formula.InnerText, $formulaPattern, [System.Text.RegularExpressions.MatchEvaluator]{
                            param($match)
                            return $match.Groups[1].Value + $lastRow
                        })
                    }
                    $bytes = [System.Text.Encoding]::UTF8.GetBytes($formulaDocument.OuterXml)
                    $targetStream.Write($bytes, 0, $bytes.Length)
                } elseif ($item.FullName -eq 'xl/workbook.xml') {
                    $input = $item.Open()
                    $reader = [System.IO.StreamReader]::new($input)
                    try { $xml = $reader.ReadToEnd() } finally { $reader.Dispose(); $input.Dispose() }
                    $workbookDocument = [System.Xml.XmlDocument]::new()
                    $workbookDocument.PreserveWhitespace = $true
                    $workbookDocument.XmlResolver = $null
                    $workbookDocument.LoadXml($xml)
                    $filterDatabase = $workbookDocument.SelectSingleNode("//*[local-name()='definedName'][@name='_xlnm._FilterDatabase'][@localSheetId='0']")
                    if ($filterDatabase) {
                        $filterDatabase.InnerText = "'" + $context.sheetName + "'!`$A`$1:`$" + (Get-ColumnName $maxColumn) + "`$" + $lastRow
                    }
                    $bytes = [System.Text.Encoding]::UTF8.GetBytes($workbookDocument.OuterXml)
                    $targetStream.Write($bytes, 0, $bytes.Length)
                } else {
                    $input = $item.Open()
                    try { $input.CopyTo($targetStream) } finally { $input.Dispose() }
                }
            } finally { $targetStream.Dispose() }
        }
    } finally {
        $source.Dispose()
        $destination.Dispose()
        $output.Dispose()
    }

    $backupPath = Join-Path $root ('data_peserta.' + [guid]::NewGuid().ToString('N') + '.bak')
    try {
        [System.IO.File]::Replace($temporaryPath, $workbookPath, $backupPath)
    } finally {
        if (Test-Path -LiteralPath $temporaryPath) { Remove-Item -LiteralPath $temporaryPath -Force }
        if (Test-Path -LiteralPath $backupPath) { Remove-Item -LiteralPath $backupPath -Force }
    }
}

function Send-Response($context, [int]$status, [string]$contentType, [byte[]]$body) {
    $context.Response.StatusCode = $status
    $context.Response.ContentType = $contentType
    $context.Response.ContentLength64 = $body.Length
    $context.Response.Headers['Cache-Control'] = 'no-store'
    $context.Response.OutputStream.Write($body, 0, $body.Length)
    $context.Response.Close()
}

function Send-Json($context, [int]$status, $value) {
    $body = [System.Text.Encoding]::UTF8.GetBytes(($value | ConvertTo-Json -Depth 12 -Compress))
    Send-Response $context $status 'application/json; charset=utf-8' $body
}

function Get-SafeExamFolderName([string]$raw) {
    $safe = ([string]$raw -replace '[<>:"/\\|?*\x00-\x1F]', '').Trim().TrimEnd('.', ' ')
    if ($safe -eq '.' -or $safe -eq '..') { return '' }
    return $safe
}

function Get-ExamDirectoryInfo([string]$folderName) {
    $safe = Get-SafeExamFolderName $folderName
    if (-not $safe) { throw 'Invalid exam folder name.' }
    $rootFull = [System.IO.Path]::GetFullPath($examRoot).TrimEnd('\', '/') + '\'
    $targetFull = [System.IO.Path]::GetFullPath((Join-Path $examRoot $safe))
    if (-not $targetFull.StartsWith($rootFull, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'Invalid exam folder path.'
    }
    return @{ Name = $safe; Path = $targetFull }
}

function Write-ExamMetaFile([string]$folderPath, $metaObj) {
    $metaPath = Join-Path $folderPath 'exam.json'
    $json = $metaObj | ConvertTo-Json -Depth 10
    [System.IO.File]::WriteAllText($metaPath, $json, [System.Text.Encoding]::UTF8)
}

function Read-ExamSummaryFromReport([string]$xlsxPath) {
    try {
        $archive = [System.IO.Compression.ZipFile]::OpenRead($xlsxPath)
        try {
            $sharedStrings = @()
            $sharedText = Read-ZipEntryText $archive 'xl/sharedStrings.xml'
            if ($sharedText) {
                $sharedXml = [System.Xml.XmlDocument]::new()
                $sharedXml.XmlResolver = $null
                $sharedXml.LoadXml($sharedText)
                foreach ($item in $sharedXml.SelectNodes("//*[local-name()='si']")) {
                    $sharedStrings += ,(($item.SelectNodes(".//*[local-name()='t']") | ForEach-Object { $_.InnerText }) -join '')
                }
            }
            $sheetText = Read-ZipEntryText $archive 'xl/worksheets/sheet1.xml'
            if (-not $sheetText) { return $null }
            $sheetXml = [System.Xml.XmlDocument]::new()
            $sheetXml.XmlResolver = $null
            $sheetXml.LoadXml($sheetText)
            $summary = @{}
            foreach ($row in ($sheetXml.SelectNodes("//*[local-name()='sheetData']/*[local-name()='row']") | Select-Object -First 8)) {
                $cells = @{}
                foreach ($cell in $row.SelectNodes("./*[local-name()='c']")) {
                    $col = Get-ColumnIndex $cell.GetAttribute('r')
                    $t = $cell.GetAttribute('t')
                    $vNode = $cell.SelectSingleNode("./*[local-name()='v']")
                    if ($t -eq 'inlineStr') {
                        $val = ($cell.SelectNodes(".//*[local-name()='t']") | ForEach-Object { $_.InnerText }) -join ''
                    } elseif ($t -eq 's' -and $vNode) {
                        $val = $sharedStrings[[int]$vNode.InnerText]
                    } elseif ($vNode) {
                        $val = $vNode.InnerText
                    } else {
                        $val = ''
                    }
                    $cells[$col] = $val
                }
                if ($cells.ContainsKey(0) -and $cells.ContainsKey(1)) {
                    $summary[([string]$cells[0]).Trim()] = ([string]$cells[1]).Trim()
                }
            }
            return $summary
        } finally {
            $archive.Dispose()
        }
    } catch {
        return $null
    }
}

function Get-NormalizedPassingScore($rawValue) {
    $parsed = 0.0
    if ($null -ne $rawValue -and [double]::TryParse([string]$rawValue, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$parsed)) {
        return [math]::Min(100, [math]::Max(0, [math]::Round($parsed, 2)))
    }
    return 75
}

function Build-ExamMetaObject($examInput, [string]$fallbackName, $gradesObj) {
    $examMode = if ($examInput -and $examInput.scoringMode -eq 'direct') { 'direct' } else { 'questions' }
    $examQ = if ($examMode -eq 'direct') { $null } else { if ($examInput -and $examInput.questionCount) { [int]$examInput.questionCount } else { 44 } }
    $passing = if ($examInput -and $null -ne $examInput.passingScore) { Get-NormalizedPassingScore $examInput.passingScore } else { 75 }
    return @{
        id = if ($examInput -and $examInput.id) { [string]$examInput.id } else { 'exam_dir_' + [uri]::EscapeDataString($fallbackName).Replace("'", '%27') }
        title = if ($examInput -and $examInput.title) { [string]$examInput.title } else { $fallbackName }
        scoringMode = $examMode
        questionCount = $examQ
        passingScore = $passing
        createdAt = if ($examInput -and $examInput.createdAt) { [string]$examInput.createdAt } else { (Get-Date).ToUniversalTime().ToString('o') }
        grades = if ($gradesObj) { $gradesObj } else { @{} }
    }
}

function Get-ExamsFromDisk {
    $exams = [System.Collections.ArrayList]::new()
    $grades = @{}
    if (-not (Test-Path -LiteralPath $examRoot -PathType Container)) {
        return @{ exams = $exams; grades = $grades }
    }
    $dirs = Get-ChildItem -LiteralPath $examRoot -Directory | Sort-Object CreationTime, Name
    foreach ($dir in $dirs) {
        $folderName = $dir.Name
        $defaultId = 'exam_dir_' + [uri]::EscapeDataString($folderName).Replace("'", '%27')
        $metaPath = Join-Path $dir.FullName 'exam.json'
        $examObj = @{
            id = $defaultId
            title = $folderName
            folderName = $folderName
            scoringMode = 'questions'
            questionCount = 44
            passingScore = 75
            createdAt = $dir.CreationTimeUtc.ToString('o')
        }
        $examGrades = @{}

        if (Test-Path -LiteralPath $metaPath -PathType Leaf) {
            try {
                $meta = (Get-Content -LiteralPath $metaPath -Raw -Encoding UTF8) | ConvertFrom-Json
                if ($meta.id) { $examObj.id = [string]$meta.id }
                if ($meta.title) { $examObj.title = [string]$meta.title }
                if ($meta.scoringMode -eq 'direct') {
                    $examObj.scoringMode = 'direct'
                    $examObj.questionCount = $null
                } elseif ($meta.questionCount) {
                    $examObj.scoringMode = 'questions'
                    $examObj.questionCount = [int]$meta.questionCount
                }
                if ($null -ne $meta.passingScore) {
                    $examObj.passingScore = Get-NormalizedPassingScore $meta.passingScore
                }
                if ($meta.createdAt) { $examObj.createdAt = [string]$meta.createdAt }
                if ($meta.grades) { $examGrades = $meta.grades }
            } catch {
                [Console]::Error.WriteLine("Invalid exam.json in ${folderName}: $_")
            }
        } else {
            $reportFile = Get-ChildItem -LiteralPath $dir.FullName -Filter 'hasil_ujian_*.xlsx' -File -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($reportFile) {
                $summary = Read-ExamSummaryFromReport $reportFile.FullName
                if ($summary) {
                    if ($summary.ContainsKey('Exam Title') -and $summary['Exam Title']) {
                        $examObj.title = $summary['Exam Title']
                    }
                    if ($summary.ContainsKey('Scoring Mode') -and $summary['Scoring Mode'] -match 'Direct|Langsung') {
                        $examObj.scoringMode = 'direct'
                        $examObj.questionCount = $null
                    } elseif ($summary.ContainsKey('Total Questions')) {
                        $q = 0
                        if ([int]::TryParse($summary['Total Questions'], [ref]$q) -and $q -gt 0) {
                            $examObj.scoringMode = 'questions'
                            $examObj.questionCount = $q
                        }
                    }
                    if ($summary.ContainsKey('Passing Score (KKM)')) {
                        $examObj.passingScore = Get-NormalizedPassingScore $summary['Passing Score (KKM)']
                    }
                }
            }
        }
        [void]$exams.Add($examObj)
        $grades[$examObj.id] = $examGrades
    }
    return @{ exams = $exams; grades = $grades }
}

try {
    $listener.Start()
    Write-Host "EvalRank is running at http://127.0.0.1:8765/"
    Write-Host "Participant workbook: $workbookPath"
    while ($listener.IsListening) {
        $context = $listener.GetContext()
        try {
            $path = $context.Request.Url.AbsolutePath
            if ($context.Request.HttpMethod -eq 'GET' -and $path -eq '/api/health') {
                Send-Json $context 200 @{ ok = $true; version = 5 }
            } elseif ($context.Request.HttpMethod -eq 'GET' -and $path -eq '/api/exams') {
                $examData = Get-ExamsFromDisk
                Send-Json $context 200 $examData
            } elseif ($context.Request.HttpMethod -eq 'GET' -and $path -eq '/api/participants') {
                $workbook = Get-WorkbookContext
                Send-Json $context 200 @{ participants = @($workbook.participants) }
            } elseif ($context.Request.HttpMethod -eq 'PUT' -and $path -eq '/api/participants') {
                $reader = [System.IO.StreamReader]::new($context.Request.InputStream, $context.Request.ContentEncoding)
                try { $participants = ConvertFrom-Json -InputObject $reader.ReadToEnd() } finally { $reader.Dispose() }
                if ($participants -isnot [System.Array]) { throw 'Participant data must be a JSON array.' }
                Write-Participants $participants
                Send-Json $context 200 @{ saved = $true; count = $participants.Count }
            } elseif ($context.Request.HttpMethod -eq 'POST' -and $path -eq '/api/exam-folders') {
                $reader = [System.IO.StreamReader]::new($context.Request.InputStream, $context.Request.ContentEncoding)
                try { $payload = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
                $safeName = Get-SafeExamFolderName ([string]$payload.folderName)
                if (-not $safeName) { $safeName = 'Exam' }
                $info = Get-ExamDirectoryInfo $safeName
                if (-not (Test-Path -LiteralPath $examRoot)) { [void](New-Item -ItemType Directory -Path $examRoot) }
                [void](New-Item -ItemType Directory -Path $info.Path -Force)
                $metaObj = Build-ExamMetaObject $payload $info.Name @{}
                Write-ExamMetaFile $info.Path $metaObj
                Send-Json $context 200 @{ folderName = $info.Name; id = $metaObj.id }
            } elseif ($context.Request.HttpMethod -eq 'PUT' -and $path -eq '/api/exam-folders') {
                $reader = [System.IO.StreamReader]::new($context.Request.InputStream, $context.Request.ContentEncoding)
                try { $payload = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
                $oldInfo = Get-ExamDirectoryInfo ([string]$payload.oldFolderName)
                $newInfo = Get-ExamDirectoryInfo ([string]$payload.newFolderName)
                if (-not (Test-Path -LiteralPath $examRoot)) { [void](New-Item -ItemType Directory -Path $examRoot) }
                if ($oldInfo.Path -ne $newInfo.Path) {
                    if (Test-Path -LiteralPath $oldInfo.Path -PathType Container) {
                        if (Test-Path -LiteralPath $newInfo.Path -PathType Container) {
                            throw "Exam folder '$($newInfo.Name)' already exists."
                        }
                        [System.IO.Directory]::Move($oldInfo.Path, $newInfo.Path)
                    } else {
                        [void](New-Item -ItemType Directory -Path $newInfo.Path -Force)
                    }
                    $oldReportName = 'hasil_ujian_' + ($oldInfo.Name -replace '\s+', '_') + '.xlsx'
                    $newReportName = 'hasil_ujian_' + ($newInfo.Name -replace '\s+', '_') + '.xlsx'
                    $oldReportPath = Join-Path $newInfo.Path $oldReportName
                    $newReportPath = Join-Path $newInfo.Path $newReportName
                    if (($oldReportName -ne $newReportName) -and (Test-Path -LiteralPath $oldReportPath -PathType Leaf)) {
                        if (Test-Path -LiteralPath $newReportPath -PathType Leaf) {
                            Remove-Item -LiteralPath $newReportPath -Force
                        }
                        [System.IO.File]::Move($oldReportPath, $newReportPath)
                    }
                } elseif (-not (Test-Path -LiteralPath $newInfo.Path -PathType Container)) {
                    [void](New-Item -ItemType Directory -Path $newInfo.Path -Force)
                }
                if ($payload.title) {
                    $metaObj = Build-ExamMetaObject $payload $newInfo.Name $payload.grades
                    Write-ExamMetaFile $newInfo.Path $metaObj
                }
                $hasReport = @(Get-ChildItem -LiteralPath $newInfo.Path -Filter 'hasil_ujian_*.xlsx' -File -ErrorAction SilentlyContinue).Count -gt 0
                Send-Json $context 200 @{ folderName = $newInfo.Name; hasReport = $hasReport }
            } elseif ($context.Request.HttpMethod -eq 'PUT' -and $path -eq '/api/exam-grades') {
                $reader = [System.IO.StreamReader]::new($context.Request.InputStream, $context.Request.ContentEncoding)
                try { $payload = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
                $info = Get-ExamDirectoryInfo ([string]$payload.folderName)
                if (-not (Test-Path -LiteralPath $info.Path -PathType Container)) {
                    [void](New-Item -ItemType Directory -Path $info.Path -Force)
                }
                $metaObj = Build-ExamMetaObject $payload.exam $info.Name $payload.grades
                Write-ExamMetaFile $info.Path $metaObj
                Send-Json $context 200 @{ saved = $true }
            } elseif ($context.Request.HttpMethod -eq 'DELETE' -and $path -eq '/api/exam-folders') {
                $info = Get-ExamDirectoryInfo ([string]$context.Request.QueryString['folderName'])
                if (Test-Path -LiteralPath $info.Path -PathType Container) {
                    Remove-Item -LiteralPath $info.Path -Recurse -Force
                }
                Send-Json $context 200 @{ deleted = $true; folderName = $info.Name }
            } elseif ($context.Request.HttpMethod -eq 'POST' -and $path -eq '/api/exam-results') {
                $info = Get-ExamDirectoryInfo ([string]$context.Request.QueryString['folderName'])
                $safeFileName = [System.IO.Path]::GetFileName([string]$context.Request.QueryString['fileName'])
                if ($safeFileName -notmatch '^hasil_ujian_[^<>:"/\\|?*\x00-\x1F]+\.xlsx$') {
                    throw 'Invalid Excel report filename.'
                }
                if (-not (Test-Path -LiteralPath $info.Path -PathType Container)) {
                    [void](New-Item -ItemType Directory -Path $info.Path -Force)
                }
                $reportPath = Join-Path $info.Path $safeFileName
                $reportStream = [System.IO.File]::Open($reportPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
                try { $context.Request.InputStream.CopyTo($reportStream) } finally { $reportStream.Dispose() }
                Send-Json $context 200 @{ saved = $true; fileName = $safeFileName; folderName = $info.Name }
            } elseif ($context.Request.HttpMethod -eq 'GET' -and $path -eq '/app.js') {
                $js = [System.IO.File]::ReadAllBytes((Join-Path $root 'app.js'))
                Send-Response $context 200 'application/javascript; charset=utf-8' $js
            } elseif ($context.Request.HttpMethod -eq 'GET' -and $path -in @('/score.html', '/analisis.html', '/data_peserta.html', '/data%20perseta.html', '/data perseta.html')) {
                $isPartial = ($context.Request.QueryString['partial'] -eq '1') -or ($context.Request.Headers['X-EvalRank-Partial'] -eq '1')
                if ($isPartial) {
                    $partialName = switch ($path) {
                        '/score.html' { 'score.html' }
                        '/analisis.html' { 'analisis.html' }
                        default { 'data_peserta.html' }
                    }
                    $html = [System.IO.File]::ReadAllBytes((Join-Path $root $partialName))
                    Send-Response $context 200 'text/html; charset=utf-8' $html
                } else {
                    $html = [System.IO.File]::ReadAllBytes((Join-Path $root 'index.html'))
                    Send-Response $context 200 'text/html; charset=utf-8' $html
                }
            } elseif ($context.Request.HttpMethod -eq 'GET' -and $path -in @('/', '/index.html', '/score', '/analisis', '/data_peserta', '/peserta', '/exam_grading_ranking_system.html')) {
                $html = [System.IO.File]::ReadAllBytes((Join-Path $root 'index.html'))
                Send-Response $context 200 'text/html; charset=utf-8' $html
            } else {
                Send-Json $context 404 @{ error = 'Not found.' }
            }
        } catch {
            [Console]::Error.WriteLine($_)
            if ($context.Response.OutputStream.CanWrite) {
                try { Send-Json $context 500 @{ error = $_.Exception.Message } } catch { $context.Response.Close() }
            }
        }
    }
} finally {
    $listener.Stop()
    $listener.Close()
}
