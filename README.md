# codex-ws-bridge

POC: puente que **maneja codex (`codex app-server`, JSON-RPC sobre stdio)** y expone el
**protocolo WebSocket `WsBridge`** que ya consume la app móvil `gemini-cli-mobile` —
sin tocar el móvil ni forkear la monorepo de OpenAI.

```
gemini-cli-mobile  ──wss── codex-ws-bridge ──JSON-RPC stdio── codex app-server
   (sin cambios)            (este repo)                          (sin cambios)
        │ discovery                  │ publica
        └──── Firestore config/bridge ◄── tunnel.ts (cloudflared)
```

## Qué prueba

Comunicación bidireccional con **streaming en vivo** (`item/agentMessage/delta`),
**trazabilidad de tools** (`commandExecution`, `fileChange`, `mcpToolCall`) y
**approvals** (`set_yolo` → auto-aprueba). El móvil no cambia ni una línea: el
adaptador traduce eventos codex ↔ `WsBridgeMessage`.

## Prerrequisitos

- Node `22.16.0`.
- `codex` en el PATH (o `CODEX_BIN` apuntando al binario). Probado con codex-cli `0.139.0`.
- `codex login` hecho (`~/.codex/auth.json`) o `CODEX_API_KEY` en el entorno.
- Para el discovery real: `/usr/local/bin/cloudflared` (igual que el bridge gemini).

## Build

```bash
npm install
npm run build
```

## Correr

**Smoke local (sin túnel ni Firestore):**

```bash
node dist/index.js --no-tunnel --cwd /ruta/a/un/proyecto --port 25420
# en otra terminal:
node dist/smoke.js 25420
```

El smoke envía `set_yolo` + un prompt y verifica la secuencia
`session_info → responding → agent_content(streaming) → tool_call → idle`.

**Real (con discovery para el móvil):**

```bash
node dist/index.js --cwd /ruta/a/un/proyecto
```

Levanta cloudflared, publica la sesión en Firestore `config/bridge`
(proyecto `reportability-frontend-staging`) y el móvil la descubre y conecta.

## Variables de entorno

| Var | Default | Descripción |
|---|---|---|
| `PORT` | `25420` | Puerto del WebSocket server |
| `CODEX_CWD` | `cwd` actual | Directorio de trabajo de codex |
| `CODEX_BIN` | `codex` | Ruta al binario de codex |
| `CODEX_APPROVAL_POLICY` | `on-request` | Política de approval del thread (`never`, `on-failure`, `on-request`, `untrusted`) |
| `CODEX_SANDBOX` | `workspace-write` | Sandbox (`read-only`, `workspace-write`, `danger-full-access`) |
| `CODEX_NO_TUNNEL` | — | `1` = LAN/local-only, sin cloudflared/Firestore |
| `CODEX_BRIDGE_DEBUG` | — | `1` = logs verbosos a stderr |

## Frontera y actualización

- **codex** entra como binario externo. Actualización continua: bumpear codex
  (`npm update @openai/codex` o reinstalar el standalone). **No hay git pull/fork** de OpenAI.
- **`src/codex-protocol/`**: tipos del app-server generados con
  `codex app-server generate-ts` (pinned a codex `0.139.0`). Referencia + base para el
  contract test. No se compilan (excluidos en `tsconfig.json`); regenerar tras cada bump.
- **`protocol.ts` / `tunnel.ts`**: copiados de `robotia-gemini-cli/packages/ws-bridge`
  (contrato de cable con el móvil). Sync manual ocasional si cambia el contrato del móvil.

## Mapa de traducción

| Móvil → bridge | → codex |
|---|---|
| `prompt` | `thread/start` (1ª vez) + `turn/start` |
| `cancel` | `turn/interrupt` |
| `set_yolo` | auto-aprueba approvals (`acceptForSession`) |

| codex → bridge | → Móvil |
|---|---|
| `item/agentMessage/delta` | `agent_content` (streaming, acumulado) |
| `item/commandExecution/outputDelta` | `tool_call` resultDisplay `ansi` (stdout en vivo) |
| `item/started` / `item/completed` | `tool_call` / `agent_content` / `thinking` |
| `turn/started` · `turn/completed` | `streaming_state` responding / idle |
| `item/*/requestApproval` | `tool_call` `awaiting_approval` |

## Fuera de scope (POC)

Multi-sesión, resume de threads, features experimentales del app-server
(realtime, plugins, remote-control), endurecimiento de auth del túnel.
