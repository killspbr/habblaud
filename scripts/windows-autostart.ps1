# Faz o fork do Habblaud (com a integração do OpenBot) subir sozinho ao entrar no Windows.
# Cria uma tarefa agendada do USUÁRIO (sem admin, sem janela), com reinício automático e log em ~\.habblaud\fork.log.
#
# Uso (na pasta do projeto):
#   powershell -ExecutionPolicy Bypass -File scripts\windows-autostart.ps1 -Action install
#   powershell -ExecutionPolicy Bypass -File scripts\windows-autostart.ps1 -Action status
#   powershell -ExecutionPolicy Bypass -File scripts\windows-autostart.ps1 -Action uninstall
#
# Antes de instalar, rode `npm run build`: a tarefa executa dist\server\index.js (start-habblaud-isolado.ps1, porta 4748).
param(
    [ValidateSet('install', 'uninstall', 'status')]
    [string]$Action = 'status'
)

$ErrorActionPreference = 'Stop'
$TaskName = 'CLR-Habblaud-Fork'
$Port = 4748
$Root = Split-Path -Parent $PSScriptRoot
$Launcher = Join-Path $Root 'start-habblaud-isolado.ps1'
$LogDir = Join-Path $env:USERPROFILE '.habblaud'
$Log = Join-Path $LogDir 'fork.log'

function Get-PortOwner {
    $c = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { return Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)" -ErrorAction SilentlyContinue }
}

switch ($Action) {
    'install' {
        if (-not (Test-Path $Launcher)) { throw "Não achei $Launcher" }
        if (-not (Test-Path (Join-Path $Root 'dist\server\index.js'))) { throw 'Falta o build: rode `npm run build` e tente de novo.' }
        New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
        $cmd = "& '$Launcher' *>&1 | Out-File -FilePath '$Log' -Append -Encoding utf8"
        $arg = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command `"$cmd`""
        $taskAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg -WorkingDirectory $Root
        $taskTrigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
        $taskSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
            -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
        $taskPrincipal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask -TaskName $TaskName -Description "Habblaud (fork com OpenBot) em http://127.0.0.1:$Port. Inicia ao entrar no Windows." `
            -Action $taskAction -Trigger $taskTrigger -Settings $taskSettings -Principal $taskPrincipal -Force | Out-Null
        if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) { throw "Não consegui criar a tarefa '$TaskName'." }
        Write-Host "Tarefa '$TaskName' criada: o fork sobe ao entrar no Windows (log: $Log)."
        $owner = Get-PortOwner
        if ($owner) {
            Write-Host "A porta $Port já está em uso (PID $($owner.ProcessId)); a tarefa não foi iniciada agora. Ela assume no próximo login, ou feche esse processo e rode: Start-ScheduledTask -TaskName $TaskName"
        } else {
            Start-ScheduledTask -TaskName $TaskName
            Write-Host "Tarefa iniciada: http://127.0.0.1:$Port"
        }
    }
    'uninstall' {
        if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
            Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
            Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
            Write-Host "Tarefa '$TaskName' removida (o servidor em execução, se houver, segue até ser fechado)."
        } else {
            Write-Host "A tarefa '$TaskName' não existe."
        }
    }
    'status' {
        $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        if ($t) { Write-Host "Tarefa '$TaskName': $($t.State)" } else { Write-Host "Tarefa '$TaskName': não instalada" }
        $owner = Get-PortOwner
        if ($owner) { Write-Host "Porta ${Port}: em uso por PID $($owner.ProcessId) ($($owner.Name))" } else { Write-Host "Porta ${Port}: livre (Habblaud fora do ar)" }
    }
}
