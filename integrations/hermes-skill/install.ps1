<#
.SYNOPSIS
CoreFeed × Hermes Agent 技能 Windows PowerShell 一键安装脚本 (integrations/hermes-skill/install.ps1)
支持 Windows 原生 ~/.hermes 安装，并自动检测本机 WSL2 中的 ~/.hermes 同步安装。
#>
param(
    [string]$CoreFeedUrl = "",
    [string]$XiaoAiUrl = "",
    [string]$HermesHome = "",
    [switch]$SkipCheck
)

$ErrorActionPreference = "Stop"

$CoreFeedRepo = if ($env:COREFEED_REPO -and -not [string]::IsNullOrWhiteSpace($env:COREFEED_REPO)) {
    $env:COREFEED_REPO.Trim().Trim("/")
} else {
    "alanhsun/CoreFeed"
}

$RawSkillBase = if ($env:COREFEED_RAW_SKILL_BASE) {
    $env:COREFEED_RAW_SKILL_BASE.TrimEnd("/")
} else {
    "https://raw.githubusercontent.com/$CoreFeedRepo/main/integrations/hermes-skill/corefeed-news"
}

function Fetch-SkillAsset {
    param(
        [string]$AssetRel,
        [string]$AssetName,
        [string]$DestPath
    )
    if ($CoreFeedUrl) {
        $LanBase = $CoreFeedUrl.TrimEnd("/")
        $LanUrl = "$LanBase/api/ai/hermes-skill/$AssetName"
        try {
            Invoke-WebRequest -UseBasicParsing -TimeoutSec 4 -Uri $LanUrl -OutFile $DestPath
            if ((Test-Path $DestPath) -and ((Get-Item $DestPath).Length -gt 0)) {
                return
            }
        } catch {
            # Fall back to GitHub raw URL when LAN CoreFeed is unreachable
        }
    }
    Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 -Uri "$RawSkillBase/$AssetRel" -OutFile $DestPath
}

function Escape-PosixSingleQuoted {
    param([string]$Value)
    if ($null -eq $Value) { return "" }
    return ($Value -replace "'", "'\''")
}

function Assert-SafeParamValue {
    param(
        [string]$Name,
        [string]$Value
    )
    if ([string]::IsNullOrEmpty($Value)) { return }
    if ($Value -match '["\x00-\x1F\x7F]') {
        throw "参数 $Name 包含非法字符（双引号或换行/控制字符），已拒绝执行。"
    }
}

Assert-SafeParamValue -Name "COREFEED_REPO" -Value $CoreFeedRepo
Assert-SafeParamValue -Name "CoreFeedUrl" -Value $CoreFeedUrl
Assert-SafeParamValue -Name "XiaoAiUrl" -Value $XiaoAiUrl

$ResolvedHermesHome = if ($HermesHome) {
    $HermesHome
} elseif ($env:HERMES_HOME) {
    $env:HERMES_HOME
} else {
    Join-Path $HOME ".hermes"
}

$DestSkillDir = Join-Path $ResolvedHermesHome "skills\corefeed-news"
$DestScriptsDir = Join-Path $DestSkillDir "scripts"
$EnvFile = Join-Path $ResolvedHermesHome ".env"
$SkillEnvFile = Join-Path $DestSkillDir ".env"

New-Item -ItemType Directory -Force -Path $DestScriptsDir | Out-Null

$LocalSkillDir = if ($PSScriptRoot) { Join-Path $PSScriptRoot "corefeed-news" } else { "" }
$SkillMdDest = Join-Path $DestSkillDir "SKILL.md"
$CliPyDest = Join-Path $DestScriptsDir "corefeed_cli.py"

if ($LocalSkillDir -and (Test-Path (Join-Path $LocalSkillDir "SKILL.md")) -and (Test-Path (Join-Path $LocalSkillDir "scripts\corefeed_cli.py"))) {
    Copy-Item -Force (Join-Path $LocalSkillDir "SKILL.md") $SkillMdDest
    Copy-Item -Force (Join-Path $LocalSkillDir "scripts\corefeed_cli.py") $CliPyDest
} else {
    Fetch-SkillAsset -AssetRel "SKILL.md" -AssetName "SKILL.md" -DestPath $SkillMdDest
    Fetch-SkillAsset -AssetRel "scripts/corefeed_cli.py" -AssetName "corefeed_cli.py" -DestPath $CliPyDest
}

# 若 Windows 本机只有 python 而无 python3，自动适配 SKILL.md 中的命令前缀
$PythonCmd = $null
if (Get-Command python3 -ErrorAction SilentlyContinue) {
    $PythonCmd = "python3"
} elseif (Get-Command python -ErrorAction SilentlyContinue) {
    $PythonCmd = "python"
}
if ($PythonCmd -eq "python") {
    $NormalizedCliPath = ($CliPyDest -replace "\\", "/")
    $SkillText = [System.IO.File]::ReadAllText($SkillMdDest, [System.Text.Encoding]::UTF8)
    $SkillText = $SkillText.Replace('python3 "${HERMES_HOME:-$HOME/.hermes}/skills/corefeed-news/scripts/corefeed_cli.py"', "python `"$NormalizedCliPath`"")
    $SkillText = $SkillText.Replace("python3 ~/.hermes/skills/corefeed-news/scripts/corefeed_cli.py", "python `"$NormalizedCliPath`"")
    [System.IO.File]::WriteAllText($SkillMdDest, $SkillText, (New-Object System.Text.UTF8Encoding($false)))
}

function Set-DotEnvKey {
    param(
        [string]$FilePath,
        [string]$Key,
        [string]$Value
    )
    if ([string]::IsNullOrWhiteSpace($Value)) { return }
    $ParentDir = Split-Path -Parent $FilePath
    if ($ParentDir -and -not (Test-Path $ParentDir)) {
        New-Item -ItemType Directory -Force -Path $ParentDir | Out-Null
    }
    $Lines = New-Object 'System.Collections.Generic.List[string]'
    if (Test-Path $FilePath) {
        foreach ($ExistingLine in [System.IO.File]::ReadAllLines($FilePath, [System.Text.Encoding]::UTF8)) {
            $Lines.Add($ExistingLine)
        }
    }
    $Found = $false
    $Updated = New-Object 'System.Collections.Generic.List[string]'
    foreach ($Line in $Lines) {
        if ($Line -match "^\s*(export\s+)?$([regex]::Escape($Key))=") {
            if (-not $Found) {
                $Updated.Add("$Key=`"$Value`"")
                $Found = $true
            }
        } else {
            $Updated.Add($Line)
        }
    }
    if (-not $Found) {
        $Updated.Add("$Key=`"$Value`"")
    }
    [System.IO.File]::WriteAllLines($FilePath, $Updated.ToArray(), (New-Object System.Text.UTF8Encoding($false)))
}

if ($CoreFeedUrl) {
    Set-DotEnvKey -FilePath $EnvFile -Key "COREFEED_BASE_URL" -Value $CoreFeedUrl
    Set-DotEnvKey -FilePath $SkillEnvFile -Key "COREFEED_BASE_URL" -Value $CoreFeedUrl
}
if ($XiaoAiUrl) {
    Set-DotEnvKey -FilePath $EnvFile -Key "OPENXIAOAI_BASE_URL" -Value $XiaoAiUrl
    Set-DotEnvKey -FilePath $SkillEnvFile -Key "OPENXIAOAI_BASE_URL" -Value $XiaoAiUrl
}

Write-Host "✅ 已安装 Hermes 技能至 Windows 目录: $DestSkillDir"
if ($CoreFeedUrl -or $XiaoAiUrl) {
    Write-Host "✅ 已写入环境变量: $EnvFile"
}

# 若未强制指定 -HermesHome 且本机装有 WSL2，检测 WSL 内是否存在 ~/.hermes 并自动同步安装
if (-not $HermesHome -and (Get-Command wsl -ErrorAction SilentlyContinue)) {
    try {
        $WslCheck = wsl sh -c 'if [ -d "$HOME/.hermes" ]; then printf "yes"; fi' 2>$null
        if ($LASTEXITCODE -eq 0 -and $WslCheck -eq "yes") {
            Assert-SafeParamValue -Name "COREFEED_REPO" -Value $CoreFeedRepo
            Assert-SafeParamValue -Name "CoreFeedUrl" -Value $CoreFeedUrl
            Assert-SafeParamValue -Name "XiaoAiUrl" -Value $XiaoAiUrl
            $InstallShUrl = "https://raw.githubusercontent.com/$CoreFeedRepo/main/integrations/hermes-skill/install.sh"
            $SafeInstallShUrl = Escape-PosixSingleQuoted $InstallShUrl
            $SafeCoreFeedRepo = Escape-PosixSingleQuoted $CoreFeedRepo
            $WslArgs = "--skip-check"
            if ($CoreFeedUrl) {
                $SafeCoreFeedUrl = Escape-PosixSingleQuoted $CoreFeedUrl
                $WslArgs += " --corefeed-url '$SafeCoreFeedUrl'"
            }
            if ($XiaoAiUrl) {
                $SafeXiaoAiUrl = Escape-PosixSingleQuoted $XiaoAiUrl
                $WslArgs += " --xiaoai-url '$SafeXiaoAiUrl'"
            }
            $WslCmd = '(wget -qO /tmp/cf-hermes-install.sh ''{0}'' 2>/dev/null || curl -fsSL ''{0}'' -o /tmp/cf-hermes-install.sh) && COREFEED_REPO=''{1}'' sh /tmp/cf-hermes-install.sh {2}; _rc=$?; rm -f /tmp/cf-hermes-install.sh; exit $_rc' -f $SafeInstallShUrl, $SafeCoreFeedRepo, $WslArgs
            wsl sh -c $WslCmd
            if ($LASTEXITCODE -eq 0) {
                Write-Host "✅ 检测到 WSL2 中的 ~/.hermes，已完成同步安装"
            } else {
                Write-Warning "⚠️ WSL2 同步安装失败 (exit=$LASTEXITCODE)，请稍后在 WSL 内手动运行 install.sh"
            }
        }
    } catch {
        # Ignore WSL inactive errors
    }
}

if (-not $SkipCheck -and $PythonCmd) {
    Write-Host "--- 连通性自检 ---"
    $env:HERMES_HOME = $ResolvedHermesHome
    & $PythonCmd $CliPyDest status
}
