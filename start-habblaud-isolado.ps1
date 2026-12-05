# Launcher isolado do fork com a integração Local scripts do OpenBot, apenas em loopback.
param(
    [switch]$Demo
)

$env:HABBLAUD_UPDATE_CHECK = "0"
$env:HABBLAUD_WORLD = "0"
$env:HABBLAUD_HOST = "127.0.0.1"
$env:HABBLAUD_PORT = "4748"
# Uma sala por ferramenta (OpenBot, Claude, Codex...) e, ocioso há 2 min, o agente vai para a copa/lounge.
$env:HABBLAUD_ROOMS_BY_TOOL = "1"
$env:HABBLAUD_REST_IDLE_MIN = "2"
# Deduplicação OpenBot: o servidor esconde sozinho só as pastas OpenBot\Agents\<id> dos agentes espelhados (Local scripts).
# Não defina HABBLAUD_OPENBOT_EXCLUDE_CWDS aqui: ela esconderia TODOS os agentes do OpenBot, inclusive os sem espelho.
Remove-Item Env:HABBLAUD_OPENBOT_EXCLUDE_CWDS, Env:HABBLAUD_CODEX_EXCLUDE_CWDS -ErrorAction SilentlyContinue

Set-Location -Path $PSScriptRoot
if ($Demo) {
    Write-Host "Iniciando fork Habblaud em modo de demonstração (http://127.0.0.1:4748)..."
    node dist/server/index.js --demo
} else {
    Write-Host "Iniciando fork Habblaud integrado ao OpenBot (http://127.0.0.1:4748)..."
    node dist/server/index.js
}
