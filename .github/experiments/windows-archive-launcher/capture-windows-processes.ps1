param(
  [Parameter(Mandatory)][ValidateSet('start', 'stop')][string] $Mode,
  [Parameter(Mandatory)][string] $Directory,
  [Parameter(Mandatory)][string] $SessionSuffix
)
$ErrorActionPreference = 'Stop'
$session = 'PwrAgentArchBench-' + $env:GITHUB_RUN_ID + '-' + $SessionSuffix
$available = Join-Path $Directory 'etw-session-started'
$trace = Join-Path $Directory 'process-starts.etl'

if ($Mode -eq 'start') {
  New-Item -ItemType Directory -Force -Path $Directory | Out-Null
  & logman.exe create trace $session -p Microsoft-Windows-Kernel-Process 0x10 4 -o $trace -ets
  if ($LASTEXITCODE -eq 0) {
    Set-Content $available 'started'
  } else {
    Write-Warning 'Windows kernel trace could not start. Node launch and Git Trace2 probes remain available.'
  }
  exit 0
}

if (!(Test-Path $available)) { exit 0 }
& logman.exe stop $session -ets
if ($LASTEXITCODE -ne 0) {
  Write-Warning 'Windows kernel trace could not stop cleanly.'
  exit 0
}
$traceFiles = @(Get-ChildItem $Directory -Filter '*.etl')
if ($traceFiles.Count -eq 0) {
  Write-Warning 'Windows kernel trace did not produce an event log.'
  exit 0
}

$knownNode = [System.Collections.Generic.HashSet[uint32]]::new()
$seenNode = [System.Collections.Generic.HashSet[uint32]]::new()
$descendants = [System.Collections.Generic.HashSet[uint32]]::new()
$counts = @{}
foreach ($file in Get-ChildItem $Directory -Filter 'node-*.json') {
  if ($file.BaseName -match '^node-(\d+)$') { [void] $knownNode.Add([uint32] $Matches[1]) }
}
Get-WinEvent -Path $traceFiles.FullName -Oldest | ForEach-Object {
  if ($_.ProviderName -ne 'Microsoft-Windows-Kernel-Process' -or $_.Id -notin @(1, 2)) { return }
  $fields = @{}
  foreach ($field in ([xml] $_.ToXml()).Event.EventData.Data) { $fields[$field.GetAttribute('Name')] = $field.InnerText }
  if (!$fields.ContainsKey('ProcessID')) { return }
  $processId = [uint32] $fields.ProcessID
  if ($_.Id -eq 2) {
    [void] $descendants.Remove($processId)
    return
  }
  $name = [IO.Path]::GetFileNameWithoutExtension([string] $fields.ImageName).ToLowerInvariant()
  $nodeRoot = $name -eq 'node' -and $knownNode.Contains($processId)
  if ($nodeRoot) { [void] $seenNode.Add($processId) }
  if (!$nodeRoot -and !$descendants.Contains([uint32] $fields.ParentProcessID)) {
    [void] $descendants.Remove($processId)
    return
  }
  [void] $descendants.Add($processId)
  $counts[$name] = 1 + [int] $counts[$name]
}
$result = @{
  knownNode = $knownNode.Count
  seenNode = $seenNode.Count
  launches = $counts
}
$result | ConvertTo-Json -Depth 4 | Set-Content (Join-Path $Directory 'os-launches.json') -Encoding utf8
foreach ($file in $traceFiles) { Remove-Item -Force -ErrorAction SilentlyContinue $file.FullName }
if ($seenNode.Count -eq 0) { Write-Warning 'Windows kernel trace did not identify a benchmark Node process.' }
