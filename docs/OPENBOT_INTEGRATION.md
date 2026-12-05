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
