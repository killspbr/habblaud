# Integração OpenBot → Habblaud

O Habblaud mostra no escritório os agentes do OpenBot ao lado do Claude Code, do Codex e das outras ferramentas, tudo na
mesma página (porta 4748 neste fork). Cada agente do OpenBot aparece **uma vez só**: um agente que roda com Claude ou
Codex aparece como o agente do OpenBot, nunca como um segundo boneco.

**Salas.** O launcher do fork liga uma sala por ferramenta (`HABBLAUD_ROOMS_BY_TOOL=1`): "OpenBot" para todos os agentes do OpenBot, qualquer que seja o provedor que estejam usando (Hermes, Devin, Claude, Codex...), e "Claude", "Codex" etc. só para demandas feitas direto a essas ferramentas. Agente ocioso há 2 min (`HABBLAUD_REST_IDLE_MIN`) sai da sala de produção e circula pela copa, lounge e banheiros; ao voltar a trabalhar, retorna à sua sala. Assim as salas de produção mostram só quem está em atividade.

Tudo é local (loopback) e não gasta token: nenhuma pergunta é feita a um modelo para saber o que está acontecendo.

## O que aparece

| O quê | De onde vem | Código |
| --- | --- | --- |
| Todos os agentes do OpenBot (nome e provedor) | banco local do OpenBot, só leitura | `server/openbot/db-status.ts` |
| "Trabalhando no <provedor>" | turno em andamento no banco (qualquer provedor) ou sessão nativa Claude/Codex | `db-status.ts`, `bridge.ts` |
| Pedidos de aprovação e perguntas pendentes | API Local scripts do OpenBot | `local-scripts.ts`, `bridge.ts` |
| Resposta pelo escritório | API Local scripts (`POST .../messages`) | `bridge.ts` |
| Cartão de consumo (tokens e custo estimado, 24 h e 7 dias) | tabela `agent_usage_records` do banco | `db-status.ts`, `client/src/ui/openbot-usage.ts` |

Os agentes **com** Local scripts (`allowAutomation`, lista em `ALLOWED_OPENBOT_AGENT_IDS`) recebem mensagens e aprovações
pelo Habblaud. Os **sem** Local scripts entram **somente para visualização** (status e provedor): a interação com eles é
feita pelos chefes deles, não pelo Habblaud.

## Como funciona

```
OpenBot (app)                          Habblaud (este fork, porta 4748)
 ├─ openbot.db  ──── somente leitura ──▶ OpenBotDbStatus ──┐  status, agentes e consumo
 └─ Local scripts (HTTP, loopback) ────▶ OpenBotLocalBridge ┼─▶ ExternalSource (tool "openbot") ─▶ Office
                                                            │
 sessões nativas Claude/Codex em OpenBot\Agents\<id> ─▶ excluídas do escritório; só o status delas é emprestado
```

- **`OpenBotLocalBridge`** (`server/openbot/bridge.ts`) sincroniza periodicamente: cria um boneco por agente do
  OpenBot, publica eventos (`prompt`, `waiting`, `idle`) só quando o estado muda e leva aprovações e respostas de volta ao
  OpenBot. Precedência do status: pedido pendente (API) > "aguardando" nativo > "trabalhando" (nativo ou banco) > ocioso.
- **`OpenBotDbStatus`** (`server/openbot/db-status.ts`) abre `%APPDATA%\OpenBot\openbot.db` em modo `readOnly` com
  `PRAGMA query_only=ON`, então não escreve nada nem mexe no WAL do OpenBot. Um turno `running`, sem `completed_at` e com
  menos de 6 h é um agente trabalhando. Só lê ids, nome, provedor, status do turno e números de consumo: nunca o texto das
  mensagens, as instruções dos agentes, o modelo nem a base de preço.
- **Sem duplicar bonecos** (`server/sources/exclude-cwd.ts`): com o banco disponível, as sessões nativas do Claude
  Code/Codex sob `OpenBot\Agents` ficam fora do escritório (o agente já está no boneco OpenBot). Sem o banco, só as pastas
  dos agentes com Local scripts são escondidas. O status dessas sessões escondidas continua sendo lido para o boneco.
- A API do Local scripts (`%APPDATA%\OpenBot\automation\{url,token}`, só loopback) não informa status nem cria rotinas:
  por isso o status vem do banco.

## Conector do Devin direto

Demandas feitas **direto ao Devin** (CLI ou Desktop, fora do OpenBot) entram no escritório como um boneco só por sessão,
na sala **"Devin"**. O conector não consulta modelo, não lê conversa e não gasta token: ele usa os hooks locais do próprio
Devin e publica eventos na fonte de agentes externos do Habblaud.

```
Devin (CLI/Desktop) ── hooks locais ──▶ scripts/devin-hook.mjs ── POST /api/external/events ─▶ sala "Devin"
```

Instalação neste fork (a porta padrão do Habblaud upstream é 4747; aqui o servidor roda na **4748**):

```powershell
npm run devin:install -- --port 4748 --dry-run   # simula, sem gravar nada
npm run devin:install -- --port 4748             # instala, com backup automático da configuração
npm run devin:status -- --port 4748              # confere hooks e servidor
npm run devin:uninstall                          # remove só os hooks do Habblaud
```

- O instalador acrescenta um grupo de hooks em `%APPDATA%\devin\config.json` (`~/.config/devin/config.json` fora do
  Windows), sem tocar nos outros grupos — inclusive no hook de segurança já instalado. Antes de gravar, ele copia a
  configuração para `config.json.habblaud-backup-<data>`. Depois da instalação, abra uma sessão nova do Devin (ou retome
  uma) para os hooks carregarem.
- `SessionStart` vira `start`, `UserPromptSubmit` vira `prompt` (sem texto visível, aparece o status "Trabalhando no
  Devin"), `PreToolUse` vira `activity` com a ferramenta adaptada ao formato que o Habblaud já sabe descrever,
  `PermissionRequest` e perguntas do Devin viram `waiting`, `Stop` vira `idle` e `SessionEnd` tira o boneco.
- O `cwd` enviado é sempre a pasta fixa `~\OpenBot\Devin` (criada pelo instalador), porque a sala externa é o basename
  dessa pasta. O `cwd` real da sessão serve apenas para a deduplicação.
- **Deduplicação:** sessões cuja pasta de trabalho fica sob `~\OpenBot\Agents` (ou que trazem metadado do OpenBot) não
  emitem evento nenhum. Esses agentes já aparecem uma vez como agentes do OpenBot.
- O hook nunca decide permissão e nunca bloqueia o Devin: não imprime nada no stdout e sai com código 0 mesmo se o
  Habblaud estiver fora do ar ou recusar um evento. Em erro, ele só avisa no stderr do hook.
- Variáveis e opções: `HABBLAUD_PORT`, `--port`, `--room`, `--agents-root`, `HABBLAUD_DEVIN_ROOM`,
  `HABBLAUD_OPENBOT_AGENTS_DIR` e `HABBLAUD_DEVIN_CONFIG` (ou `--config`, para apontar outra configuração em testes).

Testes do conector: `server/test/devin-hook.test.ts` e `server/test/devin-install.test.ts`.

## Conector do Antigravity direto

Demandas feitas **direto ao Antigravity** (`agy`, fora do OpenBot) entram no escritório como um boneco só por sessão,
na sala **"Antigravity"**. O conector também é local e não gasta token: o `hooks.json` global do Antigravity chama um
script Node que publica eventos na fonte de agentes externos do Habblaud.

```
Antigravity (agy) ── hook nomeado habblaud ──▶ scripts/antigravity-hook.mjs ── POST /api/external/events ─▶ sala "Antigravity"
```

Instalação neste fork:

```powershell
npm run antigravity:install -- --port 4748 --dry-run   # simula, sem gravar nada
npm run antigravity:install -- --port 4748             # instala, com backup automático do hooks.json
npm run antigravity:status -- --port 4748              # confere hook e servidor
npm run antigravity:uninstall                          # remove só o hook habblaud, com backup
```

- O instalador acrescenta o hook nomeado `habblaud` em `~/.gemini/config/hooks.json`, o arquivo compartilhado que o
  próprio comando `/hooks` do Antigravity mantém. Hooks nomeados já existentes ficam intactos. Antes de gravar ou
  remover, a cópia vai para `hooks.json.habblaud-backup-<data>`. Se já existir um hook estranho chamado `habblaud`,
  ele não mexe. Depois da instalação, abra uma sessão nova do Antigravity.
- O Antigravity 1.5.x também reconhece plugins em `~/.gemini/config/plugins`, mas nesta instalação o formato Agent
  Plugins 1.1 ficou inerte em uma prova real (o plugin aparecia em `agy plugin list`, porém nenhum hook executou: as
  flags server-side `enable-agent-plugins-spec*` não estavam ligadas). Por isso o conector usa o mecanismo legado de
  hooks, que é o que o CLI carrega e executa hoje.
- `SessionStart` vira `start`; `PreInvocation` com `invocationNum` 0 vira `prompt` (sem texto visível, aparece o
  status "Trabalhando no Antigravity"); ferramentas de leitura viram `activity` já no `PreToolUse`; `Stop` vira
  `idle`. As próximas invocações do mesmo turno não repetem a instrução.
- **Espera por aprovação/pergunta:** o Antigravity 1.5.x não expõe `PermissionRequest` no contrato de hooks. Como
  `PreToolUse` é o único ponto anterior à aprovação, ferramentas que normalmente pedem aprovação (`run_command`,
  escrita/edição, navegador/computer use) entram como `waiting` no `PreToolUse` e viram a atividade real no
  `PostToolUse`; se a execução for auto-aprovada, essa espera dura só milissegundos. Perguntas (`ask_question` e
  afins) ficam esperando até a resposta.
- **Fim da sessão:** também não existe `SessionEnd` no contrato de hooks do Antigravity 1.5.x. O boneco então fica
  ocioso no `Stop` e sai pela limpeza normal de sessões externas ociosas do Habblaud (a mesma rede de segurança usada
  quando uma ferramenta morre sem avisar). É uma limitação do contrato, não um gasto extra.
- O `cwd` enviado é sempre a pasta fixa `~/OpenBot/Antigravity` (criada pelo instalador), porque a sala externa é o
  basename dessa pasta. O `cwd` real da sessão serve apenas para a deduplicação.
- **Deduplicação:** sessões da interface ACP — identificadas por `antigravity-acp` no `transcriptPath` ou no
  `artifactDirectoryPath` — não emitem evento nenhum, porque são as sessões que o OpenBot já espelha. Sessões sob
  `~/OpenBot/Agents` ou com metadado do OpenBot também são ignoradas como reforço.
- O hook nunca decide permissão e nunca bloqueia o Antigravity: responde `{}` no stdout (o objeto vazio de
  "sem intervenção"), exceto em `PreToolUse`, onde não responde nada — `{}` ali seria tratado como ausência de decisão
  e negaria a ferramenta; o stdout vazio faz o Antigravity falhar aberto e seguir a permissão normal. O script sai com
  código 0 mesmo se o Habblaud estiver fora do ar ou recusar um evento. Em erro, ele só avisa no stderr do hook. O
  tempo limite registrado é 3 s e a chamada HTTP desiste em menos de 1 s.
- Variáveis e opções: `HABBLAUD_PORT`, `--port`, `--room`, `--agents-root`, `HABBLAUD_ANTIGRAVITY_ROOM`,
  `HABBLAUD_OPENBOT_AGENTS_DIR` e `HABBLAUD_ANTIGRAVITY_HOOKS` (ou `--config`, para apontar outro `hooks.json` em
  testes). `--node` troca o executável Node registrado no hook.

Testes do conector: `server/test/antigravity-hook.test.ts` e `server/test/antigravity-install.test.ts`.

## Rodar

O launcher `start-habblaud-isolado.ps1` sobe o fork em `127.0.0.1:4748`, sem checagem de versão e sem o Habblaud World.
Para subir sozinho ao entrar no Windows, instale a tarefa agendada (usuário, sem admin, reinício automático, log em
`~\.habblaud\fork.log`):

```powershell
npm run build
powershell -ExecutionPolicy Bypass -File scripts\windows-autostart.ps1 -Action install   # ou status / uninstall
```

Para atualizar com o upstream (merge, `npm install` se o lock mudou, build e reinício da tarefa), use o script abaixo. Em conflito ele cancela
o merge e a pasta volta como estava; o `git push` continua sendo seu.

```powershell
powershell -ExecutionPolicy Bypass -File scriptswindows-update.ps1 -Check     # só mostra o que há de novo no upstream
powershell -ExecutionPolicy Bypass -File scriptswindows-update.ps1            # merge + build + reinício
powershell -ExecutionPolicy Bypass -File scriptswindows-update.ps1 -NoMerge   # só build + reinício, depois de mudar o código
```

Não defina `HABBLAUD_OPENBOT_EXCLUDE_CWDS` nem `HABBLAUD_CODEX_EXCLUDE_CWDS` ao usar o launcher: a exclusão é automática
e precisa esconder só o que o OpenBot espelha.

## Variáveis de ambiente

| Variável | Efeito |
| --- | --- |
| `HABBLAUD_OPENBOT_DB` | caminho de outro `openbot.db`; `0` ou `off` desliga o banco (status e consumo) |
| `HABBLAUD_OPENBOT_AGENTS_DIR` | pasta raiz dos agentes (padrão `~\OpenBot\Agents`) |
| `HABBLAUD_ROOMS_BY_TOOL` | `1`: uma sala por ferramenta (Claude, Codex, OpenCode, Grok) em vez de uma por pasta; o OpenBot sempre tem a sala dele |
| `HABBLAUD_REST_IDLE_MIN` | minutos de ociosidade para o agente ir às áreas comuns (copa, lounge, banheiros); `0` desliga (padrão) |
| `HABBLAUD_OPENBOT_EXCLUDE_CWDS` | lista (`;`) que **manda no lugar** da exclusão automática; o launcher a remove |
| `HABBLAUD_EXTERNAL` | fonte de agentes externos, ligada por padrão; `0` desliga e o OpenBot deixa de aparecer |

O banco precisa de Node com `node:sqlite` (22.13 ou mais novo). Sem ele, o resto do Habblaud segue e o status vem só das
sessões nativas.

## Limites conhecidos

- Só os agentes com Local scripts recebem mensagem, aprovação e resposta pelo Habblaud.
- O custo é a estimativa a preço de API que o OpenBot grava, não a cobrança da assinatura. Provedores que não informam
  custo (Hermes, Devin) aparecem como "sem preço" e não entram na soma em dólares.
- Se o OpenBot mudar o esquema do banco, o recurso que depende da tabela alterada se desliga sozinho (com um aviso no log)
  e volta quando o esquema voltar; o resto do Habblaud não é afetado.

## Testes

`server/openbot/{bridge,bridge-native,db-status,local-scripts}.test.ts` e `client/src/ui/openbot-usage.test.ts`
(`npx vitest run server/openbot client/src/ui`).
