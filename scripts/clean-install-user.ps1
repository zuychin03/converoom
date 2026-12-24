# Used by clean-install.mjs on a GitHub machine only: it makes a Windows account and changes the machine PATH.
param([ValidateSet('create', 'run')][string]$Action, [string]$Name, [string]$Directory, [string]$MachinePath)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'This makes a Windows account, so it runs only on a GitHub machine.' }
$password = ConvertTo-SecureString $env:CONVEROOM_CLEAN_PASSWORD -AsPlainText -Force
if ($Action -eq 'create') {
  New-LocalUser -Name $Name -Password $password -PasswordNeverExpires -Description 'Converoom clean install check' | Out-Null
  # S-1-5-32-545 is Users: a standard account, not an administrator.
  Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $Name
  [Environment]::SetEnvironmentVariable('Path', $MachinePath, 'Machine')
  # GitHub's machines send every account's global npm packages to C:\npm\prefix.
  [Environment]::SetEnvironmentVariable('npm_config_prefix', $null, 'Machine')
  exit 0
}
# With no environment given, Windows builds one from the account's own profile and registry, as it does for a new terminal.
$info = [System.Diagnostics.ProcessStartInfo]::new()
$info.FileName = $env:CONVEROOM_CLEAN_PROGRAM
$info.Arguments = $env:CONVEROOM_CLEAN_ARGUMENTS
$info.WorkingDirectory = $Directory
$info.UserName = $Name
$info.Domain = $env:COMPUTERNAME
$info.Password = $password
$info.LoadUserProfile = $true
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
$info.RedirectStandardInput = $true
$info.RedirectStandardOutput = $true
$info.RedirectStandardError = $true
$process = [System.Diagnostics.Process]::Start($info)
$process.StandardInput.Close()
$copies = @($process.StandardOutput.BaseStream.CopyToAsync([Console]::OpenStandardOutput()),
  $process.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError()))
$process.WaitForExit()
# A browser the command opened can keep these streams open after the command has ended.
[System.Threading.Tasks.Task]::WaitAll($copies, 5000) | Out-Null
[Environment]::Exit($process.ExitCode)
