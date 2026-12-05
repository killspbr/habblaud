# Atualiza o fork do Habblaud (com a integração do OpenBot) e reinicia a tarefa agendada.
# Passos: confere a árvore limpa -> busca o upstream (origin) -> merge -> npm install (só se o lock mudou) -> build -> reinicia.
# Em conflito de merge o script CANCELA o merge (a pasta volta como estava) e diz quais arquivos conflitam.
#
# Uso (na pasta do projeto):
#   powershell -ExecutionPolicy Bypass -File scripts\windows-update.ps1 -Check      # só mostra o que há de novo no upstream
#   powershell -ExecutionPolicy Bypass -File scripts\windows-update.ps1             # merge + build + reinício
#   powershell -ExecutionPolicy Bypass -File scripts\windows-update.ps1 -NoMerge    # só build + reinício (depois de mudar o código)
#
# Não envia nada para o GitHub: o `git push` continua sendo seu.
param(
    [switch]$Check,
    [switch]$NoMerge,
    [string]$Upstream = 'origin/main'
)

$ErrorActionPreference = 'Stop'
$TaskName = 'CLR-Habblaud-Fork'
$Port = 4748
$Root = Split-Path -Parent $PSScriptRoot
Set-Location -Path $Root

# Comandos nativos escrevem avisos e progresso no stderr; no PowerShell 5.1, com 'Stop', isso viraria erro fatal.
# Por isso o 'Stop' é suspenso só durante a chamada e o que vale é o código de saída.
function Invoke-Native([string]$Exe, [string[]]$Arguments) {
    $saved = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $out = & $Exe @Arguments 2>&1 | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { "$_" } } | Where-Object { $_ }
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $saved }
    return [pscustomobject]@{ Code = $code; Text = ($out -join "`n").Trim() }
}

function Get-Git {
    $r = Invoke-Native 'git' $args
    if ($r.Code -ne 0) { throw "git $($args -join ' ') falhou: $($r.Text)" }
    return $r.Text
}

function Get-PortPid {
    $c = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { return $c.OwningProcess }
}

$branch = Get-Git rev-parse --abbrev-ref HEAD
Write-Host "Branch: $branch | upstream: $Upstream"

if (-not $NoMerge) {
    $remote = $Upstream.Split('/')[0]
    Get-Git fetch $remote --tags | Out-Null
    $behind = [int](Get-Git rev-list --count "HEAD..$Upstream")
    if ($behind -eq 0) {
        Write-Host "Já está em dia com $Upstream."
    } else {
        Write-Host "$behind commit(s) novos em ${Upstream}:"
        Write-Host (Get-Git log --oneline "HEAD..$Upstream" -n 15)
    }
    if ($Check) { return }

    if (Get-Git status --porcelain) { throw 'A árvore de trabalho tem mudanças não commitadas. Faça commit (ou guarde) antes de atualizar.' }

    if ($behind -gt 0) {
        $lockBefore = Get-Git rev-parse 'HEAD:package-lock.json'
        $merge = Invoke-Native 'git' @('merge', '--no-edit', $Upstream)
        Write-Host $merge.Text
        if ($merge.Code -ne 0) {
            $conflicts = Get-Git diff --name-only --diff-filter=U
            Invoke-Native 'git' @('merge', '--abort') | Out-Null
            throw "Conflito no merge; cancelei e a pasta voltou como estava. Arquivos em conflito:`n$conflicts`nResolva à mão (git merge $Upstream) e rode este script com -NoMerge."
        }
        $lockAfter = Get-Git rev-parse 'HEAD:package-lock.json'
        if ($lockBefore -ne $lockAfter) {
            Write-Host 'package-lock.json mudou: rodando npm install...'
            $install = Invoke-Native 'npm' @('install')
            Write-Host $install.Text
            if ($install.Code -ne 0) { throw 'npm install falhou.' }
        }
    }
} elseif ($Check) {
    Write-Host '-Check e -NoMerge juntos não fazem sentido.'
    return
}

Write-Host 'Build...'
$build = Invoke-Native 'npm' @('run', 'build')
Write-Host ($build.Text -split "`n" | Select-Object -Last 4 | Out-String).Trim()
if ($build.Code -ne 0) { throw "npm run build falhou (o Habblaud em execução não foi reiniciado):`n$($build.Text)" }

# Reinicia: para a tarefa, libera a porta e sobe de novo (sem a tarefa instalada, só avisa).
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    $owner = Get-PortPid
    if ($owner) { Stop-Process -Id $owner -Force; Start-Sleep -Seconds 2 }
    Start-ScheduledTask -TaskName $TaskName
    $up = $false
    foreach ($i in 1..15) {
        Start-Sleep -Seconds 1
        try { if ((Invoke-WebRequest -Uri "http://127.0.0.1:$Port" -UseBasicParsing -TimeoutSec 2).StatusCode -eq 200) { $up = $true; break } } catch { }
    }
    if ($up) { Write-Host "Habblaud no ar em http://127.0.0.1:$Port ($(Get-Git rev-parse --short HEAD))." }
    else { Write-Host "Reiniciei a tarefa, mas a porta $Port não respondeu em 15 s: veja $env:USERPROFILE\.habblaud\fork.log" }
} else {
    Write-Host "A tarefa '$TaskName' não está instalada: rode scripts\windows-autostart.ps1 -Action install para ela subir sozinha."
}
