import { createServer } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { Translator } from './translator.js';
import { startTunnel, pruneAllStaleSessions } from './tunnel.js';
import { debugLogger } from './logger.js';
import type { WsBridgeClientMessage } from './protocol.js';

const HEARTBEAT_INTERVAL_MS = 30_000;
const PORT_SCAN_RANGE = 10;

export interface BridgeOptions {
  port: number;
  cwd: string;
  projectName: string;
  /** Disable cloudflared + Firestore discovery (LAN/local-only smoke runs). */
  noTunnel: boolean;
}

function isClientMessage(value: unknown): value is WsBridgeClientMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { type: unknown }).type === 'string'
  );
}

function findFreePort(base: number): Promise<number> {
  return new Promise((resolve) => {
    let attempt = 0;
    const tryPort = (p: number): void => {
      const srv = createServer();
      srv.once('error', () => {
        attempt++;
        if (attempt < PORT_SCAN_RANGE) tryPort(p + 1);
        else resolve(base);
      });
      srv.once('listening', () => srv.close(() => resolve(p)));
      srv.listen(p, '0.0.0.0');
    };
    tryPort(base);
  });
}

export async function startBridge(options: BridgeOptions): Promise<() => void> {
  const translator = new Translator(options.projectName, options.cwd);
  await translator.init();

  if (!options.noTunnel) await pruneAllStaleSessions();
  const port = await findFreePort(options.port);

  const wss = new WebSocketServer({ host: '0.0.0.0', port });
  const alive = new WeakMap<WebSocket, boolean>();
  let tunnelHandle: { stop: () => void } | null = null;

  wss.on('connection', (ws: WebSocket) => {
    alive.set(ws, true);
    translator.addClient(ws);
    ws.on('pong', () => alive.set(ws, true));
    ws.on('message', (raw: Buffer | string) => {
      try {
        const parsed: unknown = JSON.parse(raw.toString());
        if (!isClientMessage(parsed)) return;
        if (parsed.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
          return;
        }
        translator.handleClientMessage(parsed);
      } catch {
        // ignore malformed messages
      }
    });
    const onGone = () => translator.removeClient(ws);
    ws.on('close', onGone);
    ws.on('error', onGone);
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, HEARTBEAT_INTERVAL_MS);

  wss.on('listening', () => {
    debugLogger.error(`[codex-ws-bridge] listening on 0.0.0.0:${port} (cwd: ${options.cwd})`);
    if (!options.noTunnel) {
      tunnelHandle = startTunnel(port, translator.getSessionId(), options.projectName);
    }
  });

  return () => {
    clearInterval(heartbeat);
    tunnelHandle?.stop();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    translator.cleanup();
  };
}

function parseArgs(argv: string[]): BridgeOptions {
  let port = Number(process.env['PORT'] ?? 25420);
  let cwd = process.env['CODEX_CWD'] ?? process.cwd();
  let noTunnel = process.env['CODEX_NO_TUNNEL'] === '1';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' && argv[i + 1]) port = Number(argv[++i]);
    else if (argv[i] === '--cwd' && argv[i + 1]) cwd = String(argv[++i]);
    else if (argv[i] === '--no-tunnel') noTunnel = true;
  }
  const projectName = cwd.split('/').filter(Boolean).pop() ?? 'codex';
  return { port, cwd, projectName, noTunnel };
}

const isMain = process.argv[1]?.endsWith('index.js') || process.argv[1]?.endsWith('index.ts');
if (isMain) {
  const options = parseArgs(process.argv.slice(2));
  startBridge(options)
    .then((stop) => {
      const shutdown = () => {
        stop();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err: unknown) => {
      debugLogger.error(`[codex-ws-bridge] failed to start: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
