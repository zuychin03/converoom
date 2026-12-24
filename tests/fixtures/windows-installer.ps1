param([string]$Root, [string]$Mode, [string]$ModulePath, [string]$NodePath)
$ErrorActionPreference = 'Stop'
$calls = [System.Collections.Generic.List[object]]::new()
$receipt = $null
$failure = $null
$data = Join-Path $Root 'data'
New-Item -ItemType Directory -Path $data -Force | Out-Null
Set-Content -LiteralPath (Join-Path $data 'retained.txt') -Value 'keep existing work' -NoNewline
if ($Mode -like '*lock*') {
  $owner = @{ 'locked' = $null; 'locked-by-a-running-process' = $PID; 'lock-left-behind' = 0 }[$Mode]
  if ($Mode -eq 'lock-left-behind') { $owner = (Start-Process cmd.exe '/c exit' -WindowStyle Hidden -PassThru -Wait).Id }
  Set-Content -LiteralPath (Join-Path $data 'runtime.lock') -Value (ConvertTo-Json -Compress @{ pid = $owner })
}
if ($Mode -eq 'upgrade' -or $Mode -eq 'legacy') {
  New-Item -ItemType Directory -Path (Join-Path $data 'runtime/0.1.9') -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $data 'runtime/0.1.9/installation.json') -Value '{"version":"0.1.9"}' -NoNewline
  if ($Mode -eq 'upgrade') { Set-Content -LiteralPath (Join-Path $data 'runtime/active.json') -Value '{"version":"0.1.9"}' -NoNewline }
}
if ($Mode -eq 'launcher') {
  New-Item -ItemType Directory -Path (Join-Path $data 'bin') -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $data 'bin/converoom.ps1') -Value 'throw "launcher of an earlier version"' -NoNewline
}
try {
  if (![System.IO.File]::Exists($ModulePath)) { throw 'Installer implementation missing' }
  $module = Import-Module $ModulePath -Force -PassThru
  if ($Mode -eq 'entry') {
    $stub = 'param($Bundle, $DataDirectory, $Products, [switch]$NoPath, [switch]$LocalOnly); return @{ node = $env:CONVEROOM_TEST_NODE; cli = (Join-Path $Bundle "argv.mjs"); dataDirectory = $DataDirectory; tailscale = "NeedsLogin" }'
    [System.IO.File]::WriteAllText((Join-Path $Root 'windows-install.psm1'), ('function Install-ConveroomBundle { ' + $stub + ' }'))
    [System.IO.File]::WriteAllText((Join-Path $Root 'argv.mjs'), 'import{writeFileSync}from"node:fs";writeFileSync(process.env.CONVEROOM_TEST_ARGV,JSON.stringify(process.argv.slice(2)))')
    $env:CONVEROOM_TEST_NODE = $NodePath
    $env:CONVEROOM_TEST_ARGV = Join-Path $Root 'argv.json'
    & (Join-Path $Root 'install.ps1') -Bundle $Root -DataDirectory $data -Products @() -NoPath
    $receipt = [System.IO.File]::ReadAllText($env:CONVEROOM_TEST_ARGV) | ConvertFrom-Json
  } elseif ($Mode -eq 'argv') {
    $receipt = & $module {
      param($NodePath)
      $output = Invoke-ConveroomProgram $NodePath @('-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--',
        'a "quote"', '', 'C:\space path\', '$(literal); & whoami', 'Tiếng Việt')
      return ($output | ConvertFrom-Json)
    } $NodePath
  } elseif ($Mode -eq 'path' -or $Mode -eq 'earlier-node') {
    $receipt = & $module {
      param($Mode, $Data)
      if (!(Get-Command Set-ConveroomUserPath).Parameters.ContainsKey('Key')) { throw 'This would change the real user PATH' }
      $bin = Join-Path $Data 'bin'; $agents = Join-Path $Data 'tools/agents'; $node = Join-Path $Data 'tools/node-v26.15.1'
      $name = 'Software\ConveroomTest-' + [guid]::NewGuid()
      $registry = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($name)
      $read = { @{ path = $registry.GetValue('Path', '', 'DoNotExpandEnvironmentNames'); kind = [string]$registry.GetValueKind('Path') } }
      try {
        if ($Mode -eq 'earlier-node') {
          $plain = Join-Path $Data 'tools/node-v26.13.0'; $used = Join-Path $Data 'tools/node-v24.1.0'; $gone = Join-Path $Data 'tools/node-v22.1.0'
          foreach ($folder in @("$plain/node_modules/npm", "$plain/node_modules/corepack", "$used/node_modules/npm", "$used/node_modules/@openai/codex",
            "$used/node_modules/@openai/.codex-x1", "$used/node_modules/opencode-ai")) { [System.IO.Directory]::CreateDirectory($folder) | Out-Null }
          $registry.SetValue('Path', (@('%USERPROFILE%\Mine', $bin, $used, ($plain + '\'), $agents, ($plain + '\own'), 'D:\Other\tools\node-v26.13.0', $gone.ToUpperInvariant(),
            'C:\Program Files\nodejs') -join ';'), 'ExpandString')
          foreach ($time in 1, 2) { Set-ConveroomUserPath @($bin, $node, $agents) -Node $node -Key $name }
          return @{ path = (& $read).path.Replace($Data, 'DATA') }
        }
        Set-ConveroomUserPath @('C:\Data\bin') -Node $node -Key $name
        $fresh = & $read
        $registry.SetValue('Path', '%USERPROFILE%\.dotnet\tools;C:\Own;%USERPROFILE%\Mine;', 'ExpandString')
        foreach ($time in 1, 2) { Set-ConveroomUserPath @('C:\Data\bin', (Join-Path $env:USERPROFILE 'Mine')) -Node $node -Key $name }
        return @{ fresh = $fresh; existing = & $read }
      } finally { $registry.Dispose(); [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($name) }
    } $Mode (Join-Path $Root 'own [1]+data')
  } else {
  $receipt = & $module {
    param($Root, $Mode, $Calls, $Data)
    $script:installed = @{}
    if ($Mode -eq 'existing') { foreach ($name in @('git', 'tailscale', 'codex')) { $script:installed[$name] = $true } }
    function script:Find-ConveroomCommand($Name) {
      if ($Name -eq 'winget' -or $script:installed[$Name]) { return ($Name + '.exe') }
      return $null
    }
    function script:Update-ConveroomPath { }
    function script:Set-ConveroomUserPath($Paths) { }
    function script:Invoke-ConveroomProgram($Command, $Arguments) {
      $Calls.Add(@{ command = $Command; args = @($Arguments) })
      if ($Arguments[0] -eq 'install') {
        if ($Mode -eq 'failed') { throw 'Git.Git installer failed' }
        if ($Arguments -contains 'Git.Git') { $script:installed['git'] = $true }
        if ($Arguments -contains 'Tailscale.Tailscale') { $script:installed['tailscale'] = $true }
      }
      if ($Arguments -contains '@openai/codex') { $script:installed['codex'] = $true }
      if ($Arguments -contains 'setup' -or $Arguments -contains 'upgrade') {
        $target = Join-Path $Data 'runtime/0.2.0/dist'
        New-Item -ItemType Directory -Path $target -Force | Out-Null
        Set-Content -LiteralPath (Join-Path $target 'cli.js') -Value 'stable fixture'
      }
      if ($Arguments -contains 'doctor') { return '{"products":[{"product":"codex","installed":true}]}' }
      if ($Arguments -contains '--json') { return '{"BackendState":"NeedsLogin"}' }
      return ''
    }
    Install-ConveroomBundle -Bundle (Join-Path $Root 'bundle') -DataDirectory $Data -Products @('codex')
  } $Root $Mode $calls $data
  }
} catch { $failure = $_.Exception.Message }
$launcher = Join-Path $data 'bin/converoom-launcher.ps1'
$typed = @()
if ($Mode -eq 'launcher' -and !$failure) {
  # What a new terminal does on a default Windows 11, where PowerShell runs no script file. The stand-in deletes the launcher's folder, as uninstall does.
  Copy-Item -LiteralPath $NodePath -Destination (Join-Path $data 'tools/node-v26.15.1/node.exe') -Force
  [System.IO.File]::WriteAllText((Join-Path $data 'runtime/0.2.0/dist/cli.js'),
    "const fs=require('node:fs');console.log(JSON.stringify(process.argv.slice(2)));if(process.argv[2]==='uninstall')fs.rmSync(process.argv.at(-1)+'/bin',{recursive:true});process.exit(7)")
  $env:PATH = (Join-Path $data 'bin') + ';' + $env:PATH
  $ErrorActionPreference = 'Continue'
  foreach ($line in @("converoom start 'two words'; 'exit ' + `$LASTEXITCODE", "converoom uninstall; 'exit ' + `$LASTEXITCODE")) {
    $typed += (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Restricted -Command $line 2>&1 | Out-String).Trim()
  }
}
$retained = [System.IO.File]::ReadAllText((Join-Path $data 'retained.txt'))
$launcherText = ''
if ([System.IO.File]::Exists($launcher)) { $launcherText = [System.IO.File]::ReadAllText($launcher) }
$result = @{ error = $failure; calls = @($calls.ToArray()); receipt = $receipt; retained = $retained; launcher = $launcherText; typed = $typed } | ConvertTo-Json -Depth 12
[System.IO.File]::WriteAllText((Join-Path $Root 'result.json'), $result)
