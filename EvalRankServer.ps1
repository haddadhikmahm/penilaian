$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$publicRoot = Join-Path $root 'public'
$privateRoot = Join-Path $root 'private'
$workbookPath = Join-Path $privateRoot 'data_peserta.xlsx'
$examRoot = Join-Path $root 'ujian'
$batchesPath = Join-Path $examRoot 'batches.json'
$envLocalPath = Join-Path $root '.env.local'
$failedLoginStore = @{}
$script:participantsRevision = 1
$script:lastWorkbookSig = ''

function Get-LanUrls([int]$port = 8765) {
    $urls = @()
    try {
        $ifaces = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()
        foreach ($iface in $ifaces) {
            if ($iface.OperationalStatus -ne [System.Net.NetworkInformation.OperationalStatus]::Up) { continue }
            if ($iface.NetworkInterfaceType -eq [System.Net.NetworkInformation.NetworkInterfaceType]::Loopback) { continue }
            $props = $iface.GetIPProperties()
            foreach ($uni in $props.UnicastAddresses) {
                if ($uni.Address.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) {
                    $ipStr = $uni.Address.ToString()
                    if ($ipStr -ne '127.0.0.1' -and -not $ipStr.StartsWith('169.254.')) {
                        $urls += "http://${ipStr}:${port}"
                    }
                }
            }
        }
    } catch {}
    return @($urls | Select-Object -Unique)
}

function Get-WorkbookStatSig {
    if (-not (Test-Path -LiteralPath $workbookPath -PathType Leaf)) { return 'missing' }
    $fi = Get-Item -LiteralPath $workbookPath
    return "$($fi.LastWriteTimeUtc.Ticks):$($fi.Length)"
}

function Sync-ParticipantsRevisionFromDisk {
    $sig = Get-WorkbookStatSig
    if (-not $script:lastWorkbookSig) {
        $script:lastWorkbookSig = $sig
    } elseif ($sig -ne $script:lastWorkbookSig) {
        $script:lastWorkbookSig = $sig
        $script:participantsRevision++
    }
    return @{ sig = $sig; participantsRevision = $script:participantsRevision }
}

function Get-BatchesFromDisk {
    if (-not (Test-Path -LiteralPath $batchesPath -PathType Leaf)) {
        return @()
    }
    try {
        $parsed = (Get-Content -LiteralPath $batchesPath -Raw -Encoding UTF8) | ConvertFrom-Json
        if ($parsed -and $parsed.batches) {
            return @($parsed.batches)
        }
    } catch {}
    return @()
}

function Sync-BatchesFromParticipants($participants) {
    $existing = @(Get-BatchesFromDisk)
    $existingArr = @()
    $existingByLower = @{}

    foreach ($b in $existing) {
        $bName = ([string]$b.name).Trim()
        if (-not $bName) { continue }
        $bKey = $bName.ToLowerInvariant()
        if ($existingByLower.ContainsKey($bKey)) { continue }
        $bId = if ($b.id) { ([string]$b.id).Trim() } else { '' }
        $units = @($b.units | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ })
        $entry = [ordered]@{ id = $bId; name = $bName; units = $units }
        $existingArr += $entry
        $existingByLower[$bKey] = $entry
    }

    $activeBatchOrder = [System.Collections.ArrayList]::new()
    $activeBatchMeta = @{}
    foreach ($p in @($participants)) {
        $bName = ([string]$p.batch).Trim()
        if (-not $bName) { continue }
        $bKey = $bName.ToLowerInvariant()
        if (-not $activeBatchMeta.ContainsKey($bKey)) {
            [void]$activeBatchOrder.Add($bKey)
            $activeBatchMeta[$bKey] = @{
                name = $bName
                unitList = [System.Collections.ArrayList]::new()
                unitSeen = @{}
            }
        }
        $uName = ([string]$p.unit).Trim()
        if ($uName) {
            $uKey = $uName.ToLowerInvariant()
            $meta = $activeBatchMeta[$bKey]
            if (-not $meta.unitSeen.ContainsKey($uKey)) {
                $meta.unitSeen[$uKey] = $true
                [void]$meta.unitList.Add($uName)
            }
        }
    }

    $orderedKeys = [System.Collections.ArrayList]::new()
    $seenOrdered = @{}
    foreach ($ex in $existingArr) {
        $k = $ex.name.ToLowerInvariant()
        if ($activeBatchMeta.ContainsKey($k) -and -not $seenOrdered.ContainsKey($k)) {
            $seenOrdered[$k] = $true
            [void]$orderedKeys.Add($k)
        }
    }
    foreach ($k in $activeBatchOrder) {
        if (-not $seenOrdered.ContainsKey($k)) {
            $seenOrdered[$k] = $true
            [void]$orderedKeys.Add($k)
        }
    }

    $usedIds = @{}
    $usedUnits = @{}
    $outList = [System.Collections.ArrayList]::new()

    $idx = 0
    foreach ($bKey in $orderedKeys) {
        $idx++
        $meta = $activeBatchMeta[$bKey]
        $prev = if ($existingByLower.ContainsKey($bKey)) { $existingByLower[$bKey] } else { $null }
        $baseId = if ($prev -and $prev.id) {
            $prev.id
        } else {
            $slug = ([regex]::Replace($meta.name.ToLowerInvariant(), '[^a-z0-9_-]', '_')).Trim('_')
            if ($slug) { $slug } else { "batch_$idx" }
        }
        $candId = $baseId
        $suffix = 2
        while ($usedIds.ContainsKey($candId)) {
            $candId = "${baseId}_$suffix"
            $suffix++
        }
        $usedIds[$candId] = $true

        $activeUnitLower = @{}
        foreach ($u in $meta.unitList) { $activeUnitLower[$u.ToLowerInvariant()] = $true }
        $units = [System.Collections.ArrayList]::new()
        if ($prev) {
            foreach ($u in @($prev.units)) {
                $uKey = $u.ToLowerInvariant()
                if (-not $activeUnitLower.ContainsKey($uKey) -or $usedUnits.ContainsKey($uKey) -or $units.Count -ge 2) { continue }
                $usedUnits[$uKey] = $true
                [void]$units.Add($u)
            }
        }
        foreach ($u in $meta.unitList) {
            $uKey = $u.ToLowerInvariant()
            if ($usedUnits.ContainsKey($uKey) -or $units.Count -ge 2) { continue }
            $usedUnits[$uKey] = $true
            [void]$units.Add($u)
        }

        [void]$outList.Add([ordered]@{ id = $candId; name = $meta.name; units = @($units) })
    }

    $prevNormJson = (@{ batches = @($existingArr) } | ConvertTo-Json -Depth 6 -Compress)
    $nextNormJson = (@{ batches = @($outList) } | ConvertTo-Json -Depth 6 -Compress)
    if ($prevNormJson -ne $nextNormJson) {
        if (-not (Test-Path -LiteralPath $examRoot)) { [void](New-Item -ItemType Directory -Path $examRoot) }
        $jsonOut = (@{ batches = @($outList) } | ConvertTo-Json -Depth 6)
        [System.IO.File]::WriteAllText($batchesPath, $jsonOut, [System.Text.UTF8Encoding]::new($false))
    }
}

function Get-ExamDirectoriesOnDisk {
    $results = [System.Collections.ArrayList]::new()
    if (-not (Test-Path -LiteralPath $examRoot -PathType Container)) {
        return $results
    }
    $topDirs = Get-ChildItem -LiteralPath $examRoot -Directory | Sort-Object Name
    foreach ($topDir in $topDirs) {
        $hasMeta = Test-Path -LiteralPath (Join-Path $topDir.FullName 'exam.json') -PathType Leaf
        $hasReport = @(Get-ChildItem -LiteralPath $topDir.FullName -Filter 'hasil_ujian_*.xlsx' -File -ErrorAction SilentlyContinue).Count -gt 0
        if ($hasMeta -or $hasReport) {
            [void]$results.Add(@{
                FolderName = $topDir.Name
                LeafName = $topDir.Name
                FullName = $topDir.FullName
                CreationTime = $topDir.CreationTime
                CreationTimeUtc = $topDir.CreationTimeUtc
            })
            continue
        }
        $subDirs = Get-ChildItem -LiteralPath $topDir.FullName -Directory -ErrorAction SilentlyContinue | Sort-Object Name
        foreach ($subDir in $subDirs) {
            [void]$results.Add(@{
                FolderName = "$($topDir.Name)/$($subDir.Name)"
                LeafName = $subDir.Name
                FullName = $subDir.FullName
                CreationTime = $subDir.CreationTime
                CreationTimeUtc = $subDir.CreationTimeUtc
            })
        }
    }
    $sorted = @($results | Sort-Object { $_.CreationTime }, { $_.FolderName })
    return $sorted
}

function Get-DiskSyncEtag {
    $revInfo = Sync-ParticipantsRevisionFromDisk
    $parts = @("wb:$($revInfo.sig)", "pRev:$($revInfo.participantsRevision)")
    if (Test-Path -LiteralPath $batchesPath -PathType Leaf) {
        $bfi = Get-Item -LiteralPath $batchesPath
        $parts += "batches:$($bfi.LastWriteTimeUtc.Ticks):$($bfi.Length)"
    } else {
        $parts += 'batches:none'
    }
    foreach ($dir in @(Get-ExamDirectoriesOnDisk)) {
        $metaPath = Join-Path $dir.FullName 'exam.json'
        if (Test-Path -LiteralPath $metaPath -PathType Leaf) {
            $fi = Get-Item -LiteralPath $metaPath
            $parts += "ex:$($dir.FolderName):$($fi.LastWriteTimeUtc.Ticks):$($fi.Length)"
        } else {
            $parts += "exdir:$($dir.FolderName)"
        }
    }
    $bytes = Get-Sha256Bytes ($parts -join '|')
    $hex = -join ($bytes[0..7] | ForEach-Object { $_.ToString('x2') })
    return "`"local_$hex`""
}

function Start-EvalRankListener {
    $lanListener = [System.Net.HttpListener]::new()
    $lanListener.Prefixes.Add('http://+:8765/')
    try {
        $lanListener.Start()
        return @{ Listener = $lanListener; LanEnabled = $true }
    } catch {
        try { $lanListener.Close() } catch {}
        $localListener = [System.Net.HttpListener]::new()
        $localListener.Prefixes.Add('http://127.0.0.1:8765/')
        $localListener.Start()
        return @{ Listener = $localListener; LanEnabled = $false }
    }
}

$listener = $null
$lanEnabled = $false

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
            nrp = & $findColumn @('nip / nrp / nomor induk pegawai', 'nrp', 'nip', 'personnel id', 'service id', 'employee id') @('nrp', 'nip', 'nomor induk pegawai', 'personnel id', 'service id')
            rank = & $findColumn @('pangkat / golongan', 'pangkat', 'military rank', 'rank') @('pangkat', 'golongan', 'military rank')
            position = & $findColumn @('jabatan', 'position', 'role') @('jabatan', 'position')
            batch = & $findColumn @('batch', 'gelombang', 'angkatan', 'kloter') @('batch', 'gelombang', 'angkatan', 'kloter')
            unit = & $findColumn @('satuan kerja / unit', 'satrad / unit', 'satrad', 'unit', 'satuan') @('satuan kerja', 'satrad', 'unit', 'instansi')
            number = & $findColumn @('no', 'nomor', 'no.') @()
        }
        if ($columns.name -lt 0) { throw 'Full Name column not found in the first worksheet.' }

        $participants = @()
        for ($rowIndex = 1; $rowIndex -lt $rows.Count; $rowIndex++) {
            $row = $rows[$rowIndex]
            $name = if ($row.ContainsKey($columns.name)) { [string]$row[$columns.name] } else { '' }
            if ([string]::IsNullOrWhiteSpace($name)) { continue }
            $nrp = if ($columns.nrp -ge 0 -and $row.ContainsKey($columns.nrp)) { [string]$row[$columns.nrp] } else { '' }
            $nrpTrim = $nrp.Trim()
            $participants += @{
                id = if ($nrpTrim) { 'p_nrp_' + [uri]::EscapeDataString($nrpTrim).Replace("'", '%27') } else { "p_row_$($rowIndex + 1)" }
                nrp = $nrpTrim
                rank = if ($columns.rank -ge 0 -and $row.ContainsKey($columns.rank)) { [string]$row[$columns.rank] } else { '' }
                name = $name.Trim()
                position = if ($columns.position -ge 0 -and $row.ContainsKey($columns.position)) { [string]$row[$columns.position] } else { '' }
                batch = if ($columns.batch -ge 0 -and $row.ContainsKey($columns.batch)) { [string]$row[$columns.batch] } else { '' }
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
    $nextDynCol = 5
    if ($columns.position -lt 0) { $columns.position = $nextDynCol++ } else { $nextDynCol = [math]::Max($nextDynCol, $columns.position + 1) }
    $hasAnyBatch = @($participants | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_.batch) }).Count -gt 0
    if ($columns.batch -lt 0 -and $hasAnyBatch) { $columns.batch = $nextDynCol++ }
    if ($columns.number -lt 0 -and $columns.name -gt 0) {
        $context.columns.number = 0
        $columns.number = 0
    }
    $mapped = @($columns.name, $columns.nrp, $columns.rank, $columns.position, $columns.batch, $columns.unit, $columns.number | Where-Object { $_ -ge 0 } | Select-Object -Unique)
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
    if ($context.columns.position -ge 0) {
        $positionHeader = Get-OrCreateCell $document $headerRow $context.columns.position $namespace
        if ($positionHeader.SelectSingleNode("./*[local-name()='v' or local-name()='is']") -eq $null) {
            Set-WorkbookCell $document $positionHeader 'Jabatan' $namespace $true
        }
    }
    if ($columns.batch -ge 0) {
        $batchHeader = Get-OrCreateCell $document $headerRow $columns.batch $namespace
        if ($batchHeader.SelectSingleNode("./*[local-name()='v' or local-name()='is']") -eq $null) {
            Set-WorkbookCell $document $batchHeader 'Batch' $namespace $true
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
            @{ column = $columns.batch; value = $person.batch; text = $true },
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
    if ($dimension) { $dimension.SetAttribute('ref', "A1:$(Get-ColumnName $maxColumn)$lastRow") }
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

function Send-Response($context, [int]$status, [string]$contentType, [byte[]]$body, [string[]]$cookies = @()) {
    $context.Response.StatusCode = $status
    $context.Response.ContentType = $contentType
    $context.Response.ContentLength64 = $body.Length
    $context.Response.Headers['Cache-Control'] = 'no-store, no-cache, must-revalidate, private'
    $context.Response.Headers['Pragma'] = 'no-cache'
    $context.Response.Headers['X-Content-Type-Options'] = 'nosniff'
    $context.Response.Headers['X-Frame-Options'] = 'DENY'
    $context.Response.Headers['Referrer-Policy'] = 'no-referrer'
    foreach ($cookie in $cookies) {
        if ($cookie) {
            $context.Response.Headers.Add('Set-Cookie', $cookie)
        }
    }
    $context.Response.OutputStream.Write($body, 0, $body.Length)
    $context.Response.Close()
}

function Send-Json($context, [int]$status, $value, [string[]]$cookies = @()) {
    $body = [System.Text.Encoding]::UTF8.GetBytes(($value | ConvertTo-Json -Depth 12 -Compress))
    Send-Response $context $status 'application/json; charset=utf-8' $body $cookies
}

function Get-SafeExamFolderSegment([string]$raw) {
    $safe = ([string]$raw -replace '[<>:"/\\|?*\x00-\x1F]', '').Trim().TrimEnd('.', ' ')
    if ($safe -eq '.' -or $safe -eq '..') { return '' }
    return $safe
}

function Get-SafeExamFolderName([string]$raw) {
    $parts = @([string]$raw -split '[\\/]+')
    $clean = [System.Collections.ArrayList]::new()
    foreach ($part in $parts) {
        $seg = Get-SafeExamFolderSegment $part
        if ($seg) { [void]$clean.Add($seg) }
    }
    if ($clean.Count -eq 0) { return '' }
    if ($clean.Count -gt 2) {
        return "$($clean[0])/$(($clean[1..($clean.Count - 1)] -join ' '))"
    }
    return ($clean -join '/')
}

function Get-ExamDirectoryInfo([string]$folderName) {
    $safe = Get-SafeExamFolderName $folderName
    if (-not $safe) { throw 'Invalid exam folder name.' }
    $segments = @($safe -split '/' | Where-Object { $_ })
    if ($segments.Count -eq 0 -or $segments.Count -gt 2) { throw 'Invalid exam folder name.' }
    $rootFull = [System.IO.Path]::GetFullPath($examRoot).TrimEnd('\', '/') + '\'
    $joinedPath = $examRoot
    foreach ($seg in $segments) {
        $joinedPath = Join-Path $joinedPath $seg
    }
    $targetFull = [System.IO.Path]::GetFullPath($joinedPath)
    if (-not $targetFull.StartsWith($rootFull, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'Invalid exam folder path.'
    }
    return @{ Name = $safe; LeafName = $segments[$segments.Count - 1]; Path = $targetFull }
}

function Remove-EmptyBatchParentDirectory([string]$examDirPath) {
    try {
        $parentDir = Split-Path -Parent $examDirPath
        $rootFull = [System.IO.Path]::GetFullPath($examRoot).TrimEnd('\', '/')
        $parentFull = [System.IO.Path]::GetFullPath($parentDir).TrimEnd('\', '/')
        if (($parentFull -ine $rootFull) -and (Test-Path -LiteralPath $parentFull -PathType Container)) {
            $remaining = @(Get-ChildItem -LiteralPath $parentFull -Force -ErrorAction SilentlyContinue)
            if ($remaining.Count -eq 0) {
                Remove-Item -LiteralPath $parentFull -Force -ErrorAction SilentlyContinue
            }
        }
    } catch {}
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

function Get-EffectiveExamBatchScope($examObj, $unitToBatchMap) {
    $tBatches = @($examObj.targetBatches | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ })
    $tUnits = @($examObj.targetUnits | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ })
    $keys = @{}
    $labels = @{}
    if ($tBatches.Count -gt 0) {
        foreach ($b in $tBatches) {
            $k = $b.ToLowerInvariant()
            $keys[$k] = $true
            if (-not $labels.ContainsKey($k)) { $labels[$k] = $b }
        }
        return @{ allBatches = $false; keys = $keys; labels = $labels }
    }
    if ($tUnits.Count -gt 0) {
        foreach ($u in $tUnits) {
            $uKey = $u.ToLowerInvariant()
            if ($unitToBatchMap -and $unitToBatchMap.ContainsKey($uKey)) {
                $bName = $unitToBatchMap[$uKey]
                $k = $bName.ToLowerInvariant()
                $keys[$k] = $true
                if (-not $labels.ContainsKey($k)) { $labels[$k] = $bName }
            } else {
                $keys['__unassigned__'] = $true
                if (-not $labels.ContainsKey('__unassigned__')) { $labels['__unassigned__'] = 'Unassigned Batch' }
            }
        }
        return @{ allBatches = $false; keys = $keys; labels = $labels }
    }
    return @{ allBatches = $true; keys = $keys; labels = $labels }
}

function Find-DuplicateExamTitleConflict($existingExams, $candExam, [string]$excludeId, [string]$excludeFolder) {
    $candTitle = ([string]$candExam.title).Trim()
    if (-not $candTitle) { return $null }
    $candKey = $candTitle.ToLowerInvariant()

    $unitToBatch = @{}
    foreach ($b in @(Get-BatchesFromDisk)) {
        $bName = ([string]$b.name).Trim()
        if (-not $bName) { continue }
        foreach ($u in @($b.units)) {
            $uKey = ([string]$u).Trim().ToLowerInvariant()
            if ($uKey -and -not $unitToBatch.ContainsKey($uKey)) { $unitToBatch[$uKey] = $bName }
        }
    }

    $scopeA = Get-EffectiveExamBatchScope $candExam $unitToBatch
    foreach ($ex in @($existingExams)) {
        if ($excludeId -and ([string]$ex.id) -eq $excludeId) { continue }
        if ($excludeFolder -and ([string]$ex.folderName) -ieq $excludeFolder) { continue }
        $exTitleKey = ([string]$ex.title).Trim().ToLowerInvariant()
        if ($exTitleKey -ne $candKey) { continue }

        $scopeB = Get-EffectiveExamBatchScope $ex $unitToBatch
        if ($scopeA.allBatches -or $scopeB.allBatches) {
            return "Exam name `"$candTitle`" already exists (conflicts across all batches)."
        }
        foreach ($k in $scopeA.keys.Keys) {
            if ($scopeB.keys.ContainsKey($k)) {
                $lbl = if ($scopeA.labels.ContainsKey($k)) { $scopeA.labels[$k] } elseif ($scopeB.labels.ContainsKey($k)) { $scopeB.labels[$k] } else { $k }
                return "Exam name `"$candTitle`" already exists in $lbl."
            }
        }
    }
    return $null
}

function Format-BatchFolderSegment([string]$batchName) {
    $raw = ([string]$batchName).Trim()
    if (-not $raw) { return '' }
    $stripped = ([regex]::Replace($raw, '^batch[\s_-]*', '', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)).Trim()
    $seg = Get-SafeExamFolderSegment ("Batch " + $(if ($stripped) { $stripped } else { $raw }))
    return $(if ($seg) { $seg } else { 'Batch' })
}

function Get-UnitToBatchDiskMap {
    $unitToBatch = @{}
    foreach ($b in @(Get-BatchesFromDisk)) {
        $bName = ([string]$b.name).Trim()
        if (-not $bName) { continue }
        foreach ($u in @($b.units)) {
            $uKey = ([string]$u).Trim().ToLowerInvariant()
            if ($uKey -and -not $unitToBatch.ContainsKey($uKey)) { $unitToBatch[$uKey] = $bName }
        }
    }
    return $unitToBatch
}

function Get-BatchFolderNameForExam($examObj) {
    $unitToBatch = Get-UnitToBatchDiskMap
    $scope = Get-EffectiveExamBatchScope $examObj $unitToBatch
    if ($scope.allBatches -or $scope.keys.Count -eq 0) {
        $allBatches = @(Get-BatchesFromDisk | Where-Object { ([string]$_.name).Trim() })
        if ($allBatches.Count -eq 1) {
            return (Format-BatchFolderSegment ([string]$allBatches[0].name))
        }
        return ''
    }
    $labels = [System.Collections.ArrayList]::new()
    foreach ($k in $scope.keys.Keys) {
        if ($k -eq '__unassigned__') {
            [void]$labels.Add('Unassigned Batch')
        } else {
            $rawName = if ($scope.labels.ContainsKey($k)) { $scope.labels[$k] } else { $k }
            [void]$labels.Add((Format-BatchFolderSegment $rawName))
        }
    }
    if ($labels.Count -eq 0) { return '' }
    $sorted = @($labels | Sort-Object)
    $joined = Get-SafeExamFolderSegment ($sorted -join ' & ')
    return $joined
}

function Get-UniqueExamFolderName($existingExams, [string]$desiredName, [string]$excludeId, [string]$excludeFolder, [string]$batchFolder = '') {
    $leafRaw = (@([string]$desiredName -split '[\\/]+') | Select-Object -Last 1)
    $leafBase = Get-SafeExamFolderSegment $leafRaw
    if (-not $leafBase) { $leafBase = 'Exam' }
    $cleanBatch = if ($batchFolder) { Get-SafeExamFolderSegment $batchFolder } else { '' }
    $base = if ($cleanBatch) { "$cleanBatch/$leafBase" } else { $leafBase }
    $used = @{}
    foreach ($ex in @($existingExams)) {
        if ($excludeId -and ([string]$ex.id) -eq $excludeId) { continue }
        if ($excludeFolder -and ([string]$ex.folderName) -ieq $excludeFolder) { continue }
        $fn = ([string]$ex.folderName).Trim().ToLowerInvariant()
        if ($fn) { $used[$fn] = $true }
    }
    if (-not $used.ContainsKey($base.ToLowerInvariant())) { return $base }
    $suffix = 2
    $cand = "${base}_$suffix"
    while ($used.ContainsKey($cand.ToLowerInvariant())) {
        $suffix++
        $cand = "${base}_$suffix"
    }
    return $cand
}

function Move-FlatExamFoldersToBatchFolders {
    if (-not (Test-Path -LiteralPath $examRoot -PathType Container)) { return }
    $allBatchesLegacyDir = Join-Path $examRoot 'All Batches'
    if (Test-Path -LiteralPath $allBatchesLegacyDir -PathType Container) {
        foreach ($sub in @(Get-ChildItem -LiteralPath $allBatchesLegacyDir -Directory -ErrorAction SilentlyContinue)) {
            $metaPath = Join-Path $sub.FullName 'exam.json'
            $examScope = @{ targetBatches = @(); targetUnits = @() }
            if (Test-Path -LiteralPath $metaPath -PathType Leaf) {
                try {
                    $meta = (Get-Content -LiteralPath $metaPath -Raw -Encoding UTF8) | ConvertFrom-Json
                    if ($meta.targetBatches) { $examScope.targetBatches = @($meta.targetBatches) }
                    if ($meta.targetUnits) { $examScope.targetUnits = @($meta.targetUnits) }
                } catch {}
            }
            $batchFolder = Get-BatchFolderNameForExam $examScope
            $destDirPath = if ($batchFolder) { Join-Path $examRoot $batchFolder } else { $examRoot }
            $destPath = Join-Path $destDirPath $sub.Name
            if (-not (Test-Path -LiteralPath $destPath)) {
                [void](New-Item -ItemType Directory -Path $destDirPath -Force)
                [System.IO.Directory]::Move($sub.FullName, $destPath)
            }
        }
        $leftover = @(Get-ChildItem -LiteralPath $allBatchesLegacyDir -Force -ErrorAction SilentlyContinue)
        if ($leftover.Count -eq 0) {
            Remove-Item -LiteralPath $allBatchesLegacyDir -Force -ErrorAction SilentlyContinue
        }
    }

    $topDirs = Get-ChildItem -LiteralPath $examRoot -Directory -ErrorAction SilentlyContinue
    foreach ($dir in $topDirs) {
        $metaPath = Join-Path $dir.FullName 'exam.json'
        $hasMeta = Test-Path -LiteralPath $metaPath -PathType Leaf
        $hasReport = @(Get-ChildItem -LiteralPath $dir.FullName -Filter 'hasil_ujian_*.xlsx' -File -ErrorAction SilentlyContinue).Count -gt 0
        if (-not ($hasMeta -or $hasReport)) { continue }

        $examScope = @{ targetBatches = @(); targetUnits = @() }
        if ($hasMeta) {
            try {
                $meta = (Get-Content -LiteralPath $metaPath -Raw -Encoding UTF8) | ConvertFrom-Json
                if ($meta.targetBatches) { $examScope.targetBatches = @($meta.targetBatches) }
                if ($meta.targetUnits) { $examScope.targetUnits = @($meta.targetUnits) }
            } catch {}
        }
        $batchFolder = Get-BatchFolderNameForExam $examScope
        if (-not $batchFolder) { continue }
        $batchDirPath = Join-Path $examRoot $batchFolder
        $destPath = Join-Path $batchDirPath $dir.Name
        if (-not (Test-Path -LiteralPath $destPath)) {
            [void](New-Item -ItemType Directory -Path $batchDirPath -Force)
            [System.IO.Directory]::Move($dir.FullName, $destPath)
        }
    }
}

function Build-ExamMetaObject($examInput, [string]$fallbackName, $gradesObj) {
    $rawMode = if ($examInput) { [string]$examInput.scoringMode } else { '' }
    $examMode = if ($rawMode -in @('direct', 'category', 'entryTest', 'englishTest', 'finalTest')) { $rawMode } else { 'questions' }
    $isCatMode = $examMode -in @('category', 'entryTest', 'englishTest', 'finalTest')
    $catInputMode = if ($examInput -and $examInput.categoryInputMode -eq 'direct') { 'direct' } else { 'questions' }
    $examQ = if ($examMode -eq 'direct' -or ($isCatMode -and $catInputMode -eq 'direct')) { $null } else { if ($examInput -and $examInput.questionCount) { [int]$examInput.questionCount } else { 44 } }
    $hasPassingProp = $examInput -and ($null -ne $examInput.PSObject.Properties['passingScore'])
    $passing = if ($hasPassingProp) {
        if ($null -eq $examInput.passingScore -or "$($examInput.passingScore)" -eq '') { $null } else { Get-NormalizedPassingScore $examInput.passingScore }
    } else {
        75
    }
    $targetBatchesArr = [System.Collections.ArrayList]::new()
    if ($examInput -and $examInput.targetBatches) {
        foreach ($tb in @($examInput.targetBatches)) {
            $s = ([string]$tb).Trim()
            if ($s) { [void]$targetBatchesArr.Add($s) }
        }
    }
    $targetUnitsArr = [System.Collections.ArrayList]::new()
    if ($examInput -and $examInput.targetUnits) {
        foreach ($tu in @($examInput.targetUnits)) {
            $s = ([string]$tu).Trim()
            if ($s) { [void]$targetUnitsArr.Add($s) }
        }
    }
    $leafFallback = (@([string]$fallbackName -split '[\\/]+') | Select-Object -Last 1)
    if (-not $leafFallback) { $leafFallback = $fallbackName }
    $meta = @{
        id = if ($examInput -and $examInput.id) { [string]$examInput.id } else { 'exam_dir_' + [uri]::EscapeDataString($fallbackName).Replace("'", '%27') }
        title = if ($examInput -and $examInput.title) { [string]$examInput.title } else { $leafFallback }
        scoringMode = $examMode
        questionCount = $examQ
        passingScore = $passing
        targetBatches = $targetBatchesArr
        targetUnits = $targetUnitsArr
        createdAt = if ($examInput -and $examInput.createdAt) { [string]$examInput.createdAt } else { (Get-Date).ToUniversalTime().ToString('o') }
        grades = if ($gradesObj) { $gradesObj } else { @{} }
    }
    if ($examMode -eq 'questions' -and $examInput -and $null -ne $examInput.minCorrect -and "$($examInput.minCorrect)" -ne '') {
        $minC = 0
        if ([int]::TryParse([string]$examInput.minCorrect, [ref]$minC)) {
            $clampedMin = [math]::Min([int]$examQ, [math]::Max(0, $minC))
            $meta.minCorrect = $clampedMin
            if ($examQ -gt 0) {
                $meta.passingScore = Get-NormalizedPassingScore (($clampedMin / [double]$examQ) * 100.0)
            }
        }
    }
    if ($isCatMode -and $null -ne $examInput.categories) {
        $meta.categories = @($examInput.categories)
        $meta.categoryInputMode = $catInputMode
        $meta.requireAllCategoriesPass = if ($null -ne $examInput.requireAllCategoriesPass) { [bool]$examInput.requireAllCategoriesPass } else { ($examMode -eq 'entryTest') }
        if ($null -ne $examInput.overallPassingCorrect) {
            $meta.overallPassingCorrect = $examInput.overallPassingCorrect
        }
    }
    return $meta
}

function Get-ExamsFromDisk {
    $exams = [System.Collections.ArrayList]::new()
    $grades = @{}
    if (-not (Test-Path -LiteralPath $examRoot -PathType Container)) {
        return @{ exams = $exams; grades = $grades }
    }
    foreach ($dir in @(Get-ExamDirectoriesOnDisk)) {
        $folderName = $dir.FolderName
        $leafName = $dir.LeafName
        $defaultId = 'exam_dir_' + [uri]::EscapeDataString($folderName).Replace("'", '%27')
        $metaPath = Join-Path $dir.FullName 'exam.json'
        $examObj = @{
            id = $defaultId
            title = $leafName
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
                } elseif ($meta.scoringMode -in @('category', 'entryTest', 'englishTest', 'finalTest')) {
                    $examObj.scoringMode = [string]$meta.scoringMode
                    $examObj.categoryInputMode = if ($meta.categoryInputMode -eq 'direct') { 'direct' } else { 'questions' }
                    $examObj.requireAllCategoriesPass = if ($null -ne $meta.PSObject.Properties['requireAllCategoriesPass']) { [bool]$meta.requireAllCategoriesPass } else { ($meta.scoringMode -eq 'entryTest') }
                    if ($meta.categories) { $examObj.categories = @($meta.categories) }
                    if ($null -ne $meta.overallPassingCorrect) { $examObj.overallPassingCorrect = [int]$meta.overallPassingCorrect }
                    if ($examObj.categoryInputMode -eq 'direct') {
                        $examObj.questionCount = $null
                    } elseif ($meta.questionCount) {
                        $examObj.questionCount = [int]$meta.questionCount
                    }
                } elseif ($meta.questionCount) {
                    $examObj.scoringMode = 'questions'
                    $examObj.questionCount = [int]$meta.questionCount
                    if ($null -ne $meta.minCorrect -and "$($meta.minCorrect)" -ne '') {
                        $examObj.minCorrect = [int]$meta.minCorrect
                    }
                }
                if ($null -ne $meta.PSObject.Properties['passingScore']) {
                    if ($null -eq $meta.passingScore -or "$($meta.passingScore)" -eq '') {
                        $examObj.passingScore = $null
                    } else {
                        $examObj.passingScore = Get-NormalizedPassingScore $meta.passingScore
                    }
                }
                if ($meta.targetBatches) { $examObj.targetBatches = @($meta.targetBatches) } else { $examObj.targetBatches = @() }
                if ($meta.targetUnits) { $examObj.targetUnits = @($meta.targetUnits) } else { $examObj.targetUnits = @() }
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
                    if ($summary.ContainsKey('Passing Score')) {
                        $examObj.passingScore = Get-NormalizedPassingScore $summary['Passing Score']
                    } elseif ($summary.ContainsKey('Passing Score (KKM)')) {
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

function Read-DotEnvLocal {
    $map = @{}
    if (Test-Path -LiteralPath $envLocalPath -PathType Leaf) {
        foreach ($line in (Get-Content -LiteralPath $envLocalPath -Encoding UTF8)) {
            $trimmed = $line.Trim()
            if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
            $eqIdx = $trimmed.IndexOf('=')
            if ($eqIdx -le 0) { continue }
            $k = $trimmed.Substring(0, $eqIdx).Trim()
            $v = $trimmed.Substring($eqIdx + 1).Trim()
            if (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'"))) {
                if ($v.Length -ge 2) { $v = $v.Substring(1, $v.Length - 2) }
            }
            $map[$k] = $v
        }
    }
    return $map
}

function Get-ConfigValue($envFileMap, [string]$key) {
    $procVal = [Environment]::GetEnvironmentVariable($key)
    if ($procVal) { return $procVal }
    if ($envFileMap.ContainsKey($key)) { return $envFileMap[$key] }
    return ''
}

function Get-AuthConfig {
    $defaultUsername = 'admin'
    $defaultPasswordHash = 'pbkdf2_sha256$100000$RMGYT5te7+ayEb9xmOLCgQ==$E0cPMtQtypJyE5gxMhlJXye6G1U8mrkHJD9eoz94fPo='
    $defaultSessionSecret = '929e6001b8507717a2573423b77228ee1a60c34e7d929d06415baa3043175d72'

    $envMap = Read-DotEnvLocal
    $envUsername = (Get-ConfigValue $envMap 'ADMIN_USERNAME').Trim()
    $envHash = (Get-ConfigValue $envMap 'ADMIN_PASSWORD_HASH').Trim()
    $envPlain = Get-ConfigValue $envMap 'ADMIN_PASSWORD'
    $envSecret = (Get-ConfigValue $envMap 'SESSION_SECRET').Trim()

    $username = if ($envUsername) { $envUsername } else { $defaultUsername }
    $passwordHash = if ($envHash) { $envHash } elseif ($envPlain) { '' } else { $defaultPasswordHash }
    $plainPassword = $envPlain
    $sessionSecret = if ($envSecret) { $envSecret } else { $defaultSessionSecret }

    $configured = ($username.Length -gt 0) -and ($sessionSecret.Length -ge 16) -and (($passwordHash.Length -gt 0) -or ($plainPassword.Length -gt 0))
    return @{
        username = $username
        passwordHash = $passwordHash
        plainPassword = $plainPassword
        sessionSecret = $sessionSecret
        configured = $configured
    }
}

function Get-Sha256Bytes([string]$text) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        return $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes([string]$text))
    } finally {
        $sha.Dispose()
    }
}

function Test-ConstantTimeEqual([byte[]]$a, [byte[]]$b) {
    if ($null -eq $a -or $null -eq $b -or $a.Length -ne $b.Length) { return $false }
    $diff = 0
    for ($i = 0; $i -lt $a.Length; $i++) {
        $diff = $diff -bor ($a[$i] -bxor $b[$i])
    }
    return $diff -eq 0
}

function Test-ConstantTimeStringEqual([string]$a, [string]$b) {
    return Test-ConstantTimeEqual (Get-Sha256Bytes $a) (Get-Sha256Bytes $b)
}

function Test-AdminPassword([string]$inputPassword, $config) {
    if ([string]::IsNullOrEmpty($inputPassword) -or $inputPassword.Length -gt 256) { return $false }
    if ($config.passwordHash) {
        $parts = $config.passwordHash.Split('$')
        if ($parts.Length -eq 4 -and $parts[0] -eq 'pbkdf2_sha256') {
            $iterations = 0
            if (-not [int]::TryParse($parts[1], [ref]$iterations) -or $iterations -lt 10000 -or $iterations -gt 1000000) {
                return $false
            }
            try {
                $salt = [Convert]::FromBase64String($parts[2])
                $expected = [Convert]::FromBase64String($parts[3])
            } catch {
                return $false
            }
            if ($salt.Length -lt 8 -or $expected.Length -lt 16) { return $false }
            $kdf = [System.Security.Cryptography.Rfc2898DeriveBytes]::new($inputPassword, $salt, $iterations, [System.Security.Cryptography.HashAlgorithmName]::SHA256)
            try {
                $derived = $kdf.GetBytes($expected.Length)
                return Test-ConstantTimeEqual $derived $expected
            } finally {
                $kdf.Dispose()
            }
        }
        return $false
    }
    if ($config.plainPassword) {
        return Test-ConstantTimeStringEqual $inputPassword $config.plainPassword
    }
    return $false
}

function ConvertTo-Base64Url([byte[]]$bytes) {
    return [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

function ConvertFrom-Base64Url([string]$text) {
    $padded = $text.Replace('-', '+').Replace('_', '/')
    switch ($padded.Length % 4) {
        2 { $padded += '==' }
        3 { $padded += '=' }
    }
    return [Convert]::FromBase64String($padded)
}

function New-SignedToken($payloadObj, [string]$secret) {
    $json = $payloadObj | ConvertTo-Json -Compress
    $payloadB64 = ConvertTo-Base64Url ([System.Text.Encoding]::UTF8.GetBytes($json))
    $hmac = [System.Security.Cryptography.HMACSHA256]::new([System.Text.Encoding]::UTF8.GetBytes($secret))
    try {
        $sigBytes = $hmac.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($payloadB64))
    } finally {
        $hmac.Dispose()
    }
    return "$payloadB64.$(ConvertTo-Base64Url $sigBytes)"
}

function Read-SignedToken([string]$token, [string]$secret) {
    if (-not $token -or -not $secret) { return $null }
    $firstDot = $token.IndexOf('.')
    if ($firstDot -le 0 -or $firstDot -ne $token.LastIndexOf('.')) { return $null }
    $payloadB64 = $token.Substring(0, $firstDot)
    $sigB64 = $token.Substring($firstDot + 1)
    if (-not $payloadB64 -or -not $sigB64) { return $null }

    $hmac = [System.Security.Cryptography.HMACSHA256]::new([System.Text.Encoding]::UTF8.GetBytes($secret))
    try {
        $expectedSig = $hmac.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($payloadB64))
    } finally {
        $hmac.Dispose()
    }
    try {
        $actualSig = ConvertFrom-Base64Url $sigB64
        if (-not (Test-ConstantTimeEqual $actualSig $expectedSig)) { return $null }
        $payloadJson = [System.Text.Encoding]::UTF8.GetString((ConvertFrom-Base64Url $payloadB64))
        $payload = $payloadJson | ConvertFrom-Json
    } catch {
        return $null
    }
    $nowSec = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    if (-not $payload -or $null -eq $payload.exp -or $nowSec -ge [long]$payload.exp) { return $null }
    return $payload
}

function Parse-RequestCookies($request) {
    $map = @{}
    $header = $request.Headers['Cookie']
    if (-not $header) { return $map }
    foreach ($pair in $header.Split(';')) {
        $idx = $pair.IndexOf('=')
        if ($idx -le 0) { continue }
        $name = $pair.Substring(0, $idx).Trim()
        $val = $pair.Substring($idx + 1).Trim()
        if ($name) { $map[$name] = [uri]::UnescapeDataString($val) }
    }
    return $map
}

function Format-AuthCookie([string]$name, [string]$value, [int]$maxAgeSec) {
    $escaped = [uri]::EscapeDataString($value)
    return "$name=$escaped; Path=/; HttpOnly; SameSite=Strict; Max-Age=$([math]::Max(0, $maxAgeSec))"
}

function Test-OriginMatchesHost($request) {
    $hostHeader = $request.Headers['Host']
    if (-not $hostHeader) { return $false }
    $origin = $request.Headers['Origin']
    if ($origin) {
        try { return ([uri]$origin).Authority.Equals($hostHeader, [System.StringComparison]::OrdinalIgnoreCase) } catch { return $false }
    }
    $referer = $request.Headers['Referer']
    if ($referer) {
        try { return ([uri]$referer).Authority.Equals($hostHeader, [System.StringComparison]::OrdinalIgnoreCase) } catch { return $false }
    }
    return $true
}

function Get-AuthenticatedAdmin($context, $config) {
    if (-not $config.configured) { return $null }
    $cookies = Parse-RequestCookies $context.Request
    if (-not $cookies.ContainsKey('evalrank_session')) { return $null }
    $payload = Read-SignedToken $cookies['evalrank_session'] $config.sessionSecret
    if (-not $payload -or $payload.r -ne 'admin') { return $null }
    if (-not (Test-ConstantTimeStringEqual ([string]$payload.u) $config.username)) { return $null }
    return @{ username = $config.username; role = 'admin' }
}

$protectedResourceMap = @{
    'shell' = @{ file = 'workspace.html'; type = 'text/html; charset=utf-8' }
    'score.html' = @{ file = 'score.html'; type = 'text/html; charset=utf-8' }
    'analisis.html' = @{ file = 'analisis.html'; type = 'text/html; charset=utf-8' }
    'data_peserta.html' = @{ file = 'data_peserta.html'; type = 'text/html; charset=utf-8' }
    'app.js' = @{ file = 'app.js'; type = 'application/javascript; charset=utf-8' }
    'data_peserta.xlsx' = @{ file = 'data_peserta.xlsx'; type = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }
}

try {
    $listenerInfo = Start-EvalRankListener
    $listener = $listenerInfo.Listener
    $lanEnabled = $listenerInfo.LanEnabled
    $lanUrls = if ($lanEnabled) { Get-LanUrls 8765 } else { @() }

    Write-Host "EvalRank Local Server (v8) is running at http://127.0.0.1:8765/"
    if ($lanEnabled -and $lanUrls.Count -gt 0) {
        foreach ($u in $lanUrls) {
            Write-Host "LAN access URL: $u/"
        }
    } elseif (-not $lanEnabled) {
        Write-Host "[Info] LAN wildcard bind (http://+:8765/) requires URL ACL or Node.js. Running on 127.0.0.1 only." -ForegroundColor Yellow
        Write-Host "[Tip] Run Buka EvalRank.bat (auto-uses Node.js for instant LAN access) or run as Admin: netsh http add urlacl url=http://+:8765/ user=Everyone" -ForegroundColor Yellow
    }
    Write-Host "Participant workbook: $workbookPath"
    if (Test-Path -LiteralPath $workbookPath -PathType Leaf) {
        try {
            $initWb = Get-WorkbookContext
            Sync-BatchesFromParticipants $initWb.participants
        } catch {}
    }
    try { Move-FlatExamFoldersToBatchFolders } catch {}
    while ($listener.IsListening) {
        $context = $listener.GetContext()
        try {
            $path = $context.Request.Url.AbsolutePath
            $method = $context.Request.HttpMethod.ToUpperInvariant()
            $authConfig = Get-AuthConfig
            $currentLanUrls = if ($lanEnabled) { @(Get-LanUrls 8765) } else { @() }

            if ($method -eq 'GET' -and $path -eq '/api/health') {
                Send-Json $context 200 @{ ok = $true; version = 8; storageMode = 'local'; lanUrls = $currentLanUrls }
            } elseif ($method -eq 'GET' -and $path -eq '/api/public-leaderboard') {
                $clientEtag = [string]$context.Request.QueryString['etag']
                $clientPRev = [string]$context.Request.QueryString['pRev']
                $etag = Get-DiskSyncEtag
                $pRevStr = [string]$script:participantsRevision
                if ($clientEtag -and $clientEtag -eq $etag -and ((-not $clientPRev) -or ($clientPRev -eq $pRevStr))) {
                    Send-Json $context 200 @{
                        changed = $false
                        examsEtag = $etag
                        participantsRevision = $script:participantsRevision
                    }
                } else {
                    $examData = Get-ExamsFromDisk
                    $workbook = Get-WorkbookContext
                    $publicExams = @($examData.exams | ForEach-Object {
                        $copy = @{}
                        foreach ($k in $_.Keys) {
                            if ($k -notin @('folderName', 'reportFileName')) { $copy[$k] = $_[$k] }
                        }
                        $copy
                    })
                    $publicParticipants = @($workbook.participants | ForEach-Object {
                        @{
                            id = $_.id
                            nrp = $_.nrp
                            rank = $_.rank
                            name = $_.name
                            batch = if ($_.batch) { $_.batch } else { '' }
                            unit = if ($_.unit) { $_.unit } else { '' }
                            originalOrder = $_.originalOrder
                        }
                    })
                    Send-Json $context 200 @{
                        changed = $true
                        batches = @(Get-BatchesFromDisk)
                        exams = $publicExams
                        grades = $examData.grades
                        participants = $publicParticipants
                        examsEtag = $etag
                        participantsRevision = $script:participantsRevision
                    }
                }
            } elseif ($method -eq 'GET' -and $path -eq '/api/session') {
                $user = Get-AuthenticatedAdmin $context $authConfig
                $sessionPayload = @{
                    authenticated = ($null -ne $user)
                    configured = $authConfig.configured
                    storageMode = 'local'
                    storageConfigured = $true
                    realtimeSync = $true
                    user = $user
                }
                if ($null -ne $user) { $sessionPayload.lanUrls = $currentLanUrls }
                Send-Json $context 200 $sessionPayload
            } elseif ($method -eq 'POST' -and $path -eq '/api/login') {
                if (-not $authConfig.configured) {
                    Send-Json $context 503 @{ error = 'Server authentication is not configured. Run Set-AdminAuth.ps1 or configure .env.local.' }
                    continue
                }
                if (-not (Test-OriginMatchesHost $context.Request)) {
                    Send-Json $context 403 @{ error = 'Forbidden cross-origin request.' }
                    continue
                }

                $ip = if ($context.Request.RemoteEndPoint) { $context.Request.RemoteEndPoint.Address.ToString() } else { 'local' }
                $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
                if ($failedLoginStore.ContainsKey($ip)) {
                    $rec = $failedLoginStore[$ip]
                    if ($rec.lockUntil -gt $nowMs) {
                        $retrySec = [math]::Max(1, [math]::Ceiling(($rec.lockUntil - $nowMs) / 1000))
                        $context.Response.Headers['Retry-After'] = [string]$retrySec
                        Send-Json $context 429 @{ error = "Too many failed login attempts. Try again in $([math]::Ceiling($retrySec / 60)) minute(s)." }
                        continue
                    }
                    if (($nowMs - $rec.firstFailAt) -gt 900000) {
                        $failedLoginStore.Remove($ip)
                    }
                }

                $reader = [System.IO.StreamReader]::new($context.Request.InputStream, $context.Request.ContentEncoding)
                try { $rawBody = $reader.ReadToEnd() } finally { $reader.Dispose() }
                if ($rawBody.Length -gt 8192) {
                    Send-Json $context 413 @{ error = 'Request payload too large.' }
                    continue
                }
                $payload = $rawBody | ConvertFrom-Json
                $inputUser = ([string]$payload.username).Trim()
                $inputPass = [string]$payload.password

                $okUser = Test-ConstantTimeStringEqual $inputUser $authConfig.username
                $okPass = Test-AdminPassword $inputPass $authConfig
                if (-not $okUser -or -not $okPass) {
                    $prev = if ($failedLoginStore.ContainsKey($ip)) { $failedLoginStore[$ip] } else { @{ fails = 0; firstFailAt = $nowMs; lockUntil = 0 } }
                    $nextFails = $prev.fails + 1
                    $nextLock = if ($nextFails -ge 5) { $nowMs + 900000 } else { 0 }
                    $failedLoginStore[$ip] = @{ fails = $nextFails; firstFailAt = $prev.firstFailAt; lockUntil = $nextLock }
                    Start-Sleep -Milliseconds 300
                    $remaining = [math]::Max(0, 5 - $nextFails)
                    $msg = if ($nextLock -gt 0) {
                        'Too many failed attempts. Login temporarily locked for 15 minutes.'
                    } else {
                        "Invalid username or password.$(if ($remaining -gt 0) { " ($remaining attempt(s) left)" } else { '' })"
                    }
                    Send-Json $context $(if ($nextLock -gt 0) { 429 } else { 401 }) @{ error = $msg }
                    continue
                }

                if ($failedLoginStore.ContainsKey($ip)) { $failedLoginStore.Remove($ip) }
                $nowSec = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
                $token = New-SignedToken @{
                    u = $authConfig.username
                    r = 'admin'
                    iat = $nowSec
                    exp = $nowSec + 28800
                    jti = [guid]::NewGuid().ToString('N')
                } $authConfig.sessionSecret
                $cookieHeader = Format-AuthCookie 'evalrank_session' $token 28800
                Send-Json $context 200 @{
                    authenticated = $true
                    storageMode = 'local'
                    storageConfigured = $true
                    realtimeSync = $true
                    lanUrls = $currentLanUrls
                    user = @{ username = $authConfig.username; role = 'admin' }
                } @($cookieHeader)
            } elseif ($method -eq 'POST' -and $path -eq '/api/logout') {
                if (-not (Test-OriginMatchesHost $context.Request)) {
                    Send-Json $context 403 @{ error = 'Forbidden cross-origin request.' }
                    continue
                }
                Send-Json $context 200 @{ ok = $true } @((Format-AuthCookie 'evalrank_session' '' 0))
            } elseif ($path.StartsWith('/api/')) {
                $authUser = Get-AuthenticatedAdmin $context $authConfig
                if (-not $authUser) {
                    Send-Json $context 401 @{ error = 'Authentication required.' }
                    continue
                }
                if ($method -in @('POST', 'PUT', 'PATCH', 'DELETE') -and -not (Test-OriginMatchesHost $context.Request)) {
                    Send-Json $context 403 @{ error = 'Forbidden cross-origin request.' }
                    continue
                }
                if ($method -eq 'GET' -and $path -eq '/api/protected') {
                    $resourceKey = [string]$context.Request.QueryString['resource']
                    if (-not $protectedResourceMap.ContainsKey($resourceKey)) {
                        Send-Json $context 404 @{ error = 'Resource not found.' }
                        continue
                    }
                    $entry = $protectedResourceMap[$resourceKey]
                    $targetPath = [System.IO.Path]::GetFullPath((Join-Path $privateRoot $entry.file))
                    $privateFull = [System.IO.Path]::GetFullPath($privateRoot).TrimEnd('\', '/') + '\'
                    if (-not $targetPath.StartsWith($privateFull, [System.StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $targetPath -PathType Leaf)) {
                        Send-Json $context 404 @{ error = 'Resource missing.' }
                        continue
                    }
                    $bytes = [System.IO.File]::ReadAllBytes($targetPath)
                    Send-Response $context 200 $entry.type $bytes
                } elseif ($method -eq 'GET' -and $path -eq '/api/sync') {
                    $clientEtag = [string]$context.Request.QueryString['etag']
                    $clientPRev = [string]$context.Request.QueryString['pRev']
                    $etag = Get-DiskSyncEtag
                    if ($clientEtag -and $clientEtag -eq $etag) {
                        Send-Json $context 200 @{ changed = $false; examsEtag = $etag }
                    } else {
                        $examData = Get-ExamsFromDisk
                        $pRevStr = [string]$script:participantsRevision
                        Send-Json $context 200 @{
                            changed = $true
                            batches = @(Get-BatchesFromDisk)
                            exams = $examData.exams
                            grades = $examData.grades
                            examsEtag = $etag
                            participantsRevision = $script:participantsRevision
                            participantsChanged = ($clientPRev -and $clientPRev -ne $pRevStr)
                        }
                    }
                } elseif ($method -eq 'GET' -and $path -eq '/api/exams') {
                    $etag = Get-DiskSyncEtag
                    $examData = Get-ExamsFromDisk
                    Send-Json $context 200 @{
                        batches = @(Get-BatchesFromDisk)
                        exams = $examData.exams
                        grades = $examData.grades
                        examsEtag = $etag
                        participantsRevision = $script:participantsRevision
                    }
                } elseif ($method -eq 'GET' -and $path -eq '/api/participants') {
                    $workbook = Get-WorkbookContext
                    [void](Sync-ParticipantsRevisionFromDisk)
                    Send-Json $context 200 @{
                        participants = @($workbook.participants)
                        participantsRevision = $script:participantsRevision
                    }
                } elseif ($method -eq 'PUT' -and $path -eq '/api/participants') {
                    $reader = [System.IO.StreamReader]::new($context.Request.InputStream, $context.Request.ContentEncoding)
                    try { $bodyObj = ConvertFrom-Json -InputObject $reader.ReadToEnd() } finally { $reader.Dispose() }
                    $participants = if ($bodyObj -is [System.Array]) { $bodyObj } elseif ($bodyObj -and $bodyObj.participants -is [System.Array]) { $bodyObj.participants } else { throw 'Participant data must be a JSON array.' }
                    Write-Participants $participants
                    $script:lastWorkbookSig = Get-WorkbookStatSig
                    $script:participantsRevision++
                    $workbook = Get-WorkbookContext
                    Sync-BatchesFromParticipants $workbook.participants
                    $examData = Get-ExamsFromDisk
                    $etag = Get-DiskSyncEtag
                    Send-Json $context 200 @{
                        saved = $true
                        count = @($workbook.participants).Count
                        participants = @($workbook.participants)
                        participantsRevision = $script:participantsRevision
                        batches = @(Get-BatchesFromDisk)
                        exams = $examData.exams
                        grades = $examData.grades
                        examsEtag = $etag
                    }
                } elseif ($method -eq 'PATCH' -and $path -eq '/api/participants') {
                    $reader = [System.IO.StreamReader]::new($context.Request.InputStream, $context.Request.ContentEncoding)
                    try { $bodyObj = ConvertFrom-Json -InputObject $reader.ReadToEnd() } finally { $reader.Dispose() }
                    $workbook = Get-WorkbookContext
                    $currentList = @($workbook.participants)
                    $action = [string]$bodyObj.action
                    $resultMeta = @{ action = $action }

                    if ($action -eq 'upsert') {
                        $p = $bodyObj.participant
                        $prevId = [string]$bodyObj.previousId
                        $nrp = ([string]$p.nrp).Trim()
                        $name = ([string]$p.name).Trim()
                        $rank = ([string]$p.rank).Trim()
                        if (-not $name -or -not $rank) { throw 'Military Rank and Full Name are required.' }
                        $newId = if ($nrp) {
                            'p_nrp_' + [uri]::EscapeDataString($nrp).Replace("'", '%27')
                        } elseif ($prevId) {
                            $prevId
                        } else {
                            "p_row_$($currentList.Count + 2)"
                        }
                        $dup = if ($nrp) {
                            $currentList | Where-Object { $_.nrp -eq $nrp -and $_.id -ne $(if ($prevId) { $prevId } else { $newId }) } | Select-Object -First 1
                        } else { $null }
                        if ($dup) { Send-Json $context 409 @{ error = "Personnel ID $nrp is already registered." }; continue }
                        $updatedList = [System.Collections.ArrayList]::new()
                        $matched = $false
                        foreach ($item in $currentList) {
                            $matchKey = if ($prevId) { $prevId } else { $newId }
                            if ($item.id -eq $matchKey) {
                                $matched = $true
                                [void]$updatedList.Add(@{ id = $newId; nrp = $nrp; rank = $rank; name = $name; position = ([string]$p.position).Trim(); batch = ([string]$p.batch).Trim(); unit = ([string]$p.unit).Trim(); originalOrder = $item.originalOrder })
                            } else {
                                [void]$updatedList.Add($item)
                            }
                        }
                        if (-not $matched) {
                            [void]$updatedList.Add(@{ id = $newId; nrp = $nrp; rank = $rank; name = $name; position = ([string]$p.position).Trim(); batch = ([string]$p.batch).Trim(); unit = ([string]$p.unit).Trim(); originalOrder = $currentList.Count })
                        }
                        Write-Participants $updatedList.ToArray()
                    } elseif ($action -eq 'delete') {
                        $delId = [string]$bodyObj.id
                        $nextList = @($currentList | Where-Object { $_.id -ne $delId })
                        Write-Participants $nextList
                    } elseif ($action -eq 'merge') {
                        $incoming = @($bodyObj.participants)
                        $seenNrps = @{}
                        foreach ($item in $currentList) { if ($item.nrp) { $seenNrps[$item.nrp] = $true } }
                        $mergedList = [System.Collections.ArrayList]::new()
                        foreach ($item in $currentList) { [void]$mergedList.Add($item) }
                        $added = 0; $skipped = 0
                        foreach ($inc in $incoming) {
                            $nrp = ([string]$inc.nrp).Trim()
                            $name = ([string]$inc.name).Trim()
                            if (-not $name) { continue }
                            if ($nrp -and $seenNrps.ContainsKey($nrp)) { $skipped++; continue }
                            if ($nrp) { $seenNrps[$nrp] = $true }
                            [void]$mergedList.Add(@{
                                nrp = $nrp; rank = ([string]$inc.rank).Trim(); name = $name;
                                position = ([string]$inc.position).Trim(); batch = ([string]$inc.batch).Trim(); unit = ([string]$inc.unit).Trim()
                            })
                            $added++
                        }
                        Write-Participants $mergedList.ToArray()
                        $resultMeta.addedCount = $added
                        $resultMeta.skippedDuplicates = $skipped
                    } elseif ($action -eq 'bulk_update') {
                        $idSet = @{}
                        foreach ($rawId in @($bodyObj.ids)) {
                            $sId = ([string]$rawId).Trim()
                            if ($sId) { $idSet[$sId] = $true }
                        }
                        if ($idSet.Count -eq 0) {
                            Send-Json $context 400 @{ error = 'At least one participant ID is required for bulk update.' }
                            continue
                        }
                        $upd = $bodyObj.updates
                        $hasBatch = $upd -and ($upd.PSObject.Properties.Name -contains 'batch')
                        $hasUnit = $upd -and ($upd.PSObject.Properties.Name -contains 'unit')
                        $hasRank = $upd -and ($upd.PSObject.Properties.Name -contains 'rank')
                        $hasPos = $upd -and ($upd.PSObject.Properties.Name -contains 'position')
                        $updatedCount = 0
                        $updatedList = [System.Collections.ArrayList]::new()
                        foreach ($item in $currentList) {
                            if ($idSet.ContainsKey($item.id)) {
                                $updatedCount++
                                $nextRank = if ($hasRank -and ([string]$upd.rank).Trim()) { ([string]$upd.rank).Trim() } else { $item.rank }
                                [void]$updatedList.Add(@{
                                    id = $item.id
                                    nrp = $item.nrp
                                    rank = $nextRank
                                    name = $item.name
                                    position = if ($hasPos) { ([string]$upd.position).Trim() } else { $item.position }
                                    batch = if ($hasBatch) { ([string]$upd.batch).Trim() } else { $item.batch }
                                    unit = if ($hasUnit) { ([string]$upd.unit).Trim() } else { $item.unit }
                                    originalOrder = $item.originalOrder
                                })
                            } else {
                                [void]$updatedList.Add($item)
                            }
                        }
                        Write-Participants $updatedList.ToArray()
                        $resultMeta.updatedCount = $updatedCount
                    } elseif ($action -eq 'bulk_delete') {
                        $idSet = @{}
                        foreach ($rawId in @($bodyObj.ids)) {
                            $sId = ([string]$rawId).Trim()
                            if ($sId) { $idSet[$sId] = $true }
                        }
                        if ($idSet.Count -eq 0) {
                            Send-Json $context 400 @{ error = 'At least one participant ID is required for bulk delete.' }
                            continue
                        }
                        $nextList = @($currentList | Where-Object { -not $idSet.ContainsKey($_.id) })
                        Write-Participants $nextList
                        $resultMeta.deletedCount = $currentList.Count - $nextList.Count
                    } else {
                        Send-Json $context 400 @{ error = 'Unsupported participant patch action.' }
                        continue
                    }

                    $script:lastWorkbookSig = Get-WorkbookStatSig
                    $script:participantsRevision++
                    $newWb = Get-WorkbookContext
                    Sync-BatchesFromParticipants $newWb.participants
                    $examData = Get-ExamsFromDisk
                    $etag = Get-DiskSyncEtag
                    $respObj = @{
                        saved = $true
                        count = @($newWb.participants).Count
                        participants = @($newWb.participants)
                        participantsRevision = $script:participantsRevision
                        batches = @(Get-BatchesFromDisk)
                        exams = $examData.exams
                        grades = $examData.grades
                        examsEtag = $etag
                    }
                    foreach ($k in $resultMeta.Keys) { $respObj[$k] = $resultMeta[$k] }
                    Send-Json $context 200 $respObj
                } elseif (($method -eq 'PUT' -or $method -eq 'POST') -and $path -eq '/api/batches') {
                    $reader = [System.IO.StreamReader]::new($context.Request.InputStream, $context.Request.ContentEncoding)
                    try { $payload = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
                    $rawBatches = if ($payload -and $payload.batches -is [System.Array]) { @($payload.batches) } else { throw 'Batches payload must be an array.' }
                    $cleanBatches = @()
                    $seenNames = @{}
                    $seenUnits = @{}
                    foreach ($rb in $rawBatches) {
                        $bName = ([string]$rb.name).Trim()
                        if (-not $bName) { throw 'Batch name is required.' }
                        $bKey = $bName.ToLowerInvariant()
                        if ($seenNames.ContainsKey($bKey)) { throw "Duplicate batch name `"$bName`"." }
                        $seenNames[$bKey] = $true
                        $bUnits = @($rb.units | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ } | Select-Object -Unique)
                        if ($bUnits.Count -lt 1 -or $bUnits.Count -gt 2) { throw "Batch `"$bName`" must have 1 to 2 units." }
                        foreach ($u in $bUnits) {
                            $uKey = $u.ToLowerInvariant()
                            if ($seenUnits.ContainsKey($uKey)) { throw "Unit `"$u`" is assigned to more than one batch." }
                            $seenUnits[$uKey] = $true
                        }
                        $cleanBatches += @{ id = if ($rb.id) { [string]$rb.id } else { "batch_$($cleanBatches.Count + 1)" }; name = $bName; units = $bUnits }
                    }
                    if (-not (Test-Path -LiteralPath $examRoot)) { [void](New-Item -ItemType Directory -Path $examRoot) }
                    $jsonOut = (@{ batches = $cleanBatches } | ConvertTo-Json -Depth 6)
                    [System.IO.File]::WriteAllText($batchesPath, $jsonOut, [System.Text.UTF8Encoding]::new($false))
                    $etag = Get-DiskSyncEtag
                    Send-Json $context 200 @{ saved = $true; batches = $cleanBatches; examsEtag = $etag }
                } elseif ($method -eq 'POST' -and $path -eq '/api/exam-folders') {
                    $reader = [System.IO.StreamReader]::new($context.Request.InputStream, $context.Request.ContentEncoding)
                    try { $payload = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
                    $existingExamData = Get-ExamsFromDisk
                    $candTitle = if ($payload.title) { ([string]$payload.title).Trim() } else { ([string]$payload.folderName).Trim() }
                    if (-not $candTitle) { $candTitle = 'Exam' }
                    $candScope = @{
                        title = $candTitle
                        targetBatches = if ($payload.targetBatches) { @($payload.targetBatches) } else { @() }
                        targetUnits = if ($payload.targetUnits) { @($payload.targetUnits) } else { @() }
                    }
                    $conflictMsg = Find-DuplicateExamTitleConflict $existingExamData.exams $candScope ([string]$payload.id) ''
                    if ($conflictMsg) {
                        Send-Json $context 409 @{ error = $conflictMsg; code = 'DUPLICATE_EXAM_TITLE' }
                        continue
                    }
                    $batchFolder = Get-BatchFolderNameForExam $candScope
                    $safeName = Get-UniqueExamFolderName $existingExamData.exams $candTitle ([string]$payload.id) '' $batchFolder
                    $info = Get-ExamDirectoryInfo $safeName
                    if (-not (Test-Path -LiteralPath $examRoot)) { [void](New-Item -ItemType Directory -Path $examRoot) }
                    [void](New-Item -ItemType Directory -Path $info.Path -Force)
                    $metaObj = Build-ExamMetaObject $payload $info.Name @{}
                    Write-ExamMetaFile $info.Path $metaObj
                    $etag = Get-DiskSyncEtag
                    Send-Json $context 200 @{ folderName = $info.Name; id = $metaObj.id; examsEtag = $etag }
                } elseif ($method -eq 'PUT' -and $path -eq '/api/exam-folders') {
                    $reader = [System.IO.StreamReader]::new($context.Request.InputStream, $context.Request.ContentEncoding)
                    try { $payload = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
                    $existingExamData = Get-ExamsFromDisk
                    $oldInfo = Get-ExamDirectoryInfo ([string]$payload.oldFolderName)
                    $payloadId = if ($payload.id) { [string]$payload.id } else { '' }
                    $prevExam = $existingExamData.exams | Where-Object { ($payloadId -and $_.id -eq $payloadId) -or $_.folderName -ieq $oldInfo.Name } | Select-Object -First 1
                    $candTitle = if ($payload.title) { ([string]$payload.title).Trim() } elseif ($prevExam) { ([string]$prevExam.title).Trim() } else { $oldInfo.LeafName }
                    $candScope = @{
                        title = $candTitle
                        targetBatches = if ($payload.targetBatches) { @($payload.targetBatches) } else { @() }
                        targetUnits = if ($payload.targetUnits) { @($payload.targetUnits) } else { @() }
                    }
                    $conflictMsg = Find-DuplicateExamTitleConflict $existingExamData.exams $candScope $payloadId $oldInfo.Name
                    if ($conflictMsg) {
                        Send-Json $context 409 @{ error = $conflictMsg; code = 'DUPLICATE_EXAM_TITLE' }
                        continue
                    }
                    $nextBatchFolder = Get-BatchFolderNameForExam $candScope
                    $oldParts = @($oldInfo.Name -split '/')
                    $oldBatchFolder = if ($oldParts.Count -gt 1) { $oldParts[0] } else { '' }
                    $titleUnchanged = $prevExam -and (([string]$prevExam.title).Trim().ToLowerInvariant() -eq $candTitle.ToLowerInvariant())
                    $batchUnchanged = $oldBatchFolder -ieq $nextBatchFolder
                    $targetFolder = if ($titleUnchanged -and $batchUnchanged) {
                        $oldInfo.Name
                    } else {
                        Get-UniqueExamFolderName $existingExamData.exams $candTitle $payloadId $oldInfo.Name $nextBatchFolder
                    }
                    $newInfo = Get-ExamDirectoryInfo $targetFolder
                    if (-not (Test-Path -LiteralPath $examRoot)) { [void](New-Item -ItemType Directory -Path $examRoot) }
                    if ($oldInfo.Path -ne $newInfo.Path) {
                        $newParent = Split-Path -Parent $newInfo.Path
                        if (-not (Test-Path -LiteralPath $newParent -PathType Container)) {
                            [void](New-Item -ItemType Directory -Path $newParent -Force)
                        }
                        if (Test-Path -LiteralPath $oldInfo.Path -PathType Container) {
                            if (Test-Path -LiteralPath $newInfo.Path -PathType Container) {
                                throw "Exam folder '$($newInfo.Name)' already exists."
                            }
                            [System.IO.Directory]::Move($oldInfo.Path, $newInfo.Path)
                            Remove-EmptyBatchParentDirectory $oldInfo.Path
                        } else {
                            [void](New-Item -ItemType Directory -Path $newInfo.Path -Force)
                        }
                        $oldReportName = 'hasil_ujian_' + ($oldInfo.LeafName -replace '\s+', '_') + '.xlsx'
                        $newReportName = 'hasil_ujian_' + ($newInfo.LeafName -replace '\s+', '_') + '.xlsx'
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
                    $etag = Get-DiskSyncEtag
                    Send-Json $context 200 @{ folderName = $newInfo.Name; hasReport = $hasReport; examsEtag = $etag }
                } elseif (($method -eq 'PUT' -or $method -eq 'PATCH') -and $path -eq '/api/exam-grades') {
                    $reader = [System.IO.StreamReader]::new($context.Request.InputStream, $context.Request.ContentEncoding)
                    try { $payload = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
                    $info = Get-ExamDirectoryInfo ([string]$payload.folderName)
                    if (-not (Test-Path -LiteralPath $info.Path -PathType Container)) {
                        if ($method -eq 'PATCH') {
                            Send-Json $context 404 @{ error = 'Exam was deleted on another device.'; code = 'EXAM_NOT_FOUND' }
                            continue
                        }
                        [void](New-Item -ItemType Directory -Path $info.Path -Force)
                    }
                    $metaPath = Join-Path $info.Path 'exam.json'
                    $mergedGrades = @{}
                    $existingMeta = $null
                    if (Test-Path -LiteralPath $metaPath -PathType Leaf) {
                        try {
                            $existingMeta = (Get-Content -LiteralPath $metaPath -Raw -Encoding UTF8) | ConvertFrom-Json
                            if ($existingMeta.grades) {
                                foreach ($prop in $existingMeta.grades.PSObject.Properties) {
                                    $mergedGrades[$prop.Name] = $prop.Value
                                }
                            }
                        } catch {}
                    }
                    if ($method -eq 'PATCH' -and $existingMeta -and $payload.exam -and $payload.exam.scoringMode) {
                        $srvRawMode = [string]$existingMeta.scoringMode
                        $srvMode = if ($srvRawMode -eq 'direct') { 'direct' } elseif ($srvRawMode -in @('category', 'entryTest', 'englishTest', 'finalTest')) { 'category' } else { 'questions' }
                        $cliRawMode = [string]$payload.exam.scoringMode
                        $cliMode = if ($cliRawMode -eq 'direct') { 'direct' } elseif ($cliRawMode -in @('category', 'entryTest', 'englishTest', 'finalTest')) { 'category' } else { 'questions' }
                        if ($srvMode -ne $cliMode) {
                            Send-Json $context 409 @{ error = 'Exam scoring mode was changed on another device.'; code = 'EXAM_MODE_CHANGED' }
                            continue
                        }
                    }
                    $incomingMap = if ($method -eq 'PATCH' -and $payload.changes) { $payload.changes } else { $payload.grades }
                    if ($method -eq 'PUT') { $mergedGrades = @{} }
                    if ($incomingMap) {
                        foreach ($prop in $incomingMap.PSObject.Properties) {
                            $mergedGrades[$prop.Name] = $prop.Value
                        }
                    }
                    $examInput = if ($existingMeta -and $method -eq 'PATCH') { $existingMeta } else { $payload.exam }
                    $metaObj = Build-ExamMetaObject $examInput $info.Name $mergedGrades
                    Write-ExamMetaFile $info.Path $metaObj
                    $etag = Get-DiskSyncEtag
                    Send-Json $context 200 @{ saved = $true; examId = $metaObj.id; grades = $mergedGrades; examsEtag = $etag }
                } elseif ($method -eq 'DELETE' -and $path -eq '/api/exam-folders') {
                    $info = Get-ExamDirectoryInfo ([string]$context.Request.QueryString['folderName'])
                    if (Test-Path -LiteralPath $info.Path -PathType Container) {
                        Remove-Item -LiteralPath $info.Path -Recurse -Force
                        Remove-EmptyBatchParentDirectory $info.Path
                    }
                    $etag = Get-DiskSyncEtag
                    Send-Json $context 200 @{ deleted = $true; folderName = $info.Name; examsEtag = $etag }
                } elseif ($method -eq 'POST' -and $path -eq '/api/exam-results') {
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
                } else {
                    Send-Json $context 404 @{ error = 'Endpoint not found.' }
                }
            } elseif ($method -eq 'GET' -and $path -eq '/auth-client.js') {
                $js = [System.IO.File]::ReadAllBytes((Join-Path $publicRoot 'auth-client.js'))
                Send-Response $context 200 'application/javascript; charset=utf-8' $js
            } elseif ($method -eq 'GET' -and $path -eq '/leaderboard.js') {
                $js = [System.IO.File]::ReadAllBytes((Join-Path $publicRoot 'leaderboard.js'))
                Send-Response $context 200 'application/javascript; charset=utf-8' $js
            } elseif ($method -eq 'GET' -and $path -eq '/logo.png') {
                $png = [System.IO.File]::ReadAllBytes((Join-Path $publicRoot 'logo.png'))
                Send-Response $context 200 'image/png' $png
            } elseif ($method -eq 'GET' -and $path -in @('/leaderboard', '/leaderboard.html', '/ranking')) {
                $html = [System.IO.File]::ReadAllBytes((Join-Path $publicRoot 'leaderboard.html'))
                Send-Response $context 200 'text/html; charset=utf-8' $html
            } elseif ($method -eq 'GET' -and $path -in @('/', '/index.html', '/score', '/analisis', '/data_peserta', '/peserta', '/score.html', '/analisis.html', '/data_peserta.html', '/data%20perseta.html', '/data perseta.html')) {
                $html = [System.IO.File]::ReadAllBytes((Join-Path $publicRoot 'index.html'))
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
    if ($listener) {
        try { $listener.Stop() } catch {}
        try { $listener.Close() } catch {}
    }
}
