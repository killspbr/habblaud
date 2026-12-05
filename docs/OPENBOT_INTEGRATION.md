# Integração OpenBot → Habblaud (Protótipo Read-Only)

## 1. Descoberta técnica das interfaces documentadas
- **Lado Habblaud:** possui API local documentada `POST /api/external/events` (`server/external/http.ts` e `server/sources/external/source.ts`), restrita ao host local (`127.0.0.1`), aceitando eventos `start | prompt | activity | waiting | idle | end` com `tool: "openbot"`.
- **Lado OpenBot (bloqueio de polling externo):** o OpenBot não expõe CLI externa nem API HTTP documentada para que um processo externo consulte `list_agents` sem sondar serviços internos não documentados. A única interface sancionada para ler o status dos agentes é a ferramenta `openbot.list_agents` dentro do próprio OpenBot.

## 2. Protótipo preparado (`scripts/openbot-adapter.mjs`)
- Converte o JSON retornado por `openbot.list_agents` para o formato `ExternalEvent` do Habblaud (`working` → `prompt`, `waitingFor` → `waiting`, `queued` → `activity`, `ready` → `idle`), removendo eventual UTF-8 BOM da entrada.
- **Deduplicação segura (`--skip-native`):** consulta `GET /api/snapshot` (somente leitura) e suprime o espelho `tool: "openbot"` apenas para os `agent.id` que já possuam sessão nativa (`provider !== "external"`) com `roomId`/`cwd` exatamente sob `...\OpenBot\Agents\<agent.id>`. Nunca deduplica por nome e nunca oculta sessões Codex de outros projetos.
- **Limitação explícita (múltiplas sessões Codex no mesmo agente):** se um agente Codex (ex.: `Diretor Geral`) tiver 2 `threadId`s distintos ativos/recentes sob `OpenBot\Agents\agent-<id>`, eles podem representar conversas/rotinas diferentes; portanto não devem ser fundidos por nome nem por `cwd` sozinho.
- **Controles:** aceita exclusivamente URL loopback (`127.0.0.1` / `localhost`), não lê nem grava diretórios de sessão, não cria serviço persistente e não toca na porta `4747` (`C:\Users\claud\OpenBot\Tools\habblaud`).

## 4. Excluir sessões Codex internas de `OpenBot\Agents\` (opcional, desligado por padrão)
Para evitar exibir sessões Codex internas de `C:\Users\claud\OpenBot\Agents\` junto aos espelhos do adaptador OpenBot — sem deduplicar por nome e sem ocultar outros projetos Codex — defina a variável de ambiente antes de iniciar o servidor do fork:

```powershell
$env:HABBLAUD_CODEX_EXCLUDE_CWDS = "C:\Users\claud\OpenBot\Agents"
```

- **Comportamento:** desligada por padrão no código; quando definida (lista separada por `;`), `CodexPresence` normaliza os caminhos (`normalizeCwd`, `file:///`, `\\?\`, barra final) e exclui com limite estrito de diretório (case-insensitive no Windows) apenas os threads Codex cujo `cwd` esteja sob um dos prefixos informados (e seus subagentes), preservando todos os demais projetos Codex e todos os 30 espelhos `tool: "openbot"`.

1. Subir ou apontar para a instância Habblaud desejada (sem conflitar com a porta `4747` já em uso por `Tools\habblaud`).
2. Criar uma **rotina periódica no OpenBot** (somente leitura via `openbot.create_routine`) que chame `openbot.list_agents` e execute `node scripts/openbot-adapter.mjs` apontando para a URL loopback do Habblaud (sem hooks adicionais e sem permissões de aprovação).
