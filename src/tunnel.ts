import { spawn, type ChildProcess } from 'node:child_process';
import https from 'node:https';
import { debugLogger } from './logger.js';

const CLOUDFLARED_BIN = '/usr/local/bin/cloudflared';
const FIRESTORE_PROJECT = 'reportability-frontend-staging';
const FIRESTORE_DOC = `projects/${FIRESTORE_PROJECT}/databases/(default)/documents/config/bridge`;
const FIRESTORE_URL = `https://firestore.googleapis.com/v1/${FIRESTORE_DOC}`;
const TUNNEL_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
const HEARTBEAT_INTERVAL_MS = 30_000;
const STALE_SESSION_MS = 90_000;

interface TunnelHandle {
  stop: () => void;
}

interface SessionData {
  tunnelUrl: string;
  projectName: string;
  updatedAt: string;
}

function firestoreRequest(method: string, urlStr: string, body?: string): void {
  const url = new URL(urlStr);
  const headers: Record<string, string> = {};
  if (body) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(Buffer.byteLength(body));
  }

  const req = https.request(
    {
      hostname: url.hostname,
      path: `${url.pathname}${url.search}`,
      method,
      headers,
    },
    (res) => {
      if (res.statusCode !== 200) {
        debugLogger.error(
          `[tunnel] Firestore ${method} failed (HTTP ${String(res.statusCode)})`,
        );
      }
      res.resume();
    },
  );

  req.on('error', (err) => {
    debugLogger.error(`[tunnel] Firestore request error: ${err.message}`);
  });

  if (body) req.write(body);
  req.end();
}

function dig(obj: unknown, ...keys: string[]): unknown {
  let current: unknown = obj;
  for (const key of keys) {
    if (typeof current !== 'object' || current === null || !(key in current)) {
      return undefined;
    }
    current = Object.getOwnPropertyDescriptor(current, key)?.value;
  }
  return current;
}

function readCurrentSessions(): Promise<Record<string, SessionData>> {
  return new Promise((resolve) => {
    const url = new URL(FIRESTORE_URL);

    const req = https.request(
      {
        hostname: url.hostname,
        path: url.pathname,
        method: 'GET',
      },
      (res) => {
        let data = '';
        res.on('data', (chunk: Buffer) => {
          data += chunk.toString();
        });
        res.on('end', () => {
          try {
            const doc: unknown = JSON.parse(data);
            const sessionsMap = dig(
              doc,
              'fields',
              'sessions',
              'mapValue',
              'fields',
            );
            if (typeof sessionsMap !== 'object' || sessionsMap === null) {
              resolve({});
              return;
            }
            const result: Record<string, SessionData> = {};
            for (const [id, val] of Object.entries(sessionsMap)) {
              const strVal = (key: string): string =>
                String(
                  dig(val, 'mapValue', 'fields', key, 'stringValue') ?? '',
                );
              result[id] = {
                tunnelUrl: strVal('tunnelUrl'),
                projectName: strVal('projectName'),
                updatedAt: strVal('updatedAt'),
              };
            }
            resolve(result);
          } catch {
            resolve({});
          }
        });
      },
    );

    req.on('error', () => resolve({}));
    req.end();
  });
}

function buildSessionsMapValue(sessions: Record<string, SessionData>): object {
  const fields: Record<string, object> = {};
  for (const [id, data] of Object.entries(sessions)) {
    fields[id] = {
      mapValue: {
        fields: {
          tunnelUrl: { stringValue: data.tunnelUrl },
          projectName: { stringValue: data.projectName },
          updatedAt: { stringValue: data.updatedAt },
        },
      },
    };
  }
  return { mapValue: { fields } };
}

function pruneStale(
  sessions: Record<string, SessionData>,
  keepId: string,
): number {
  const now = Date.now();
  let pruned = 0;
  for (const [id, s] of Object.entries(sessions)) {
    if (id === keepId) continue;
    const age = now - new Date(s.updatedAt).getTime();
    if (age > STALE_SESSION_MS) {
      delete sessions[id];
      pruned++;
    }
  }
  return pruned;
}

async function upsertSession(
  sessionId: string,
  data: SessionData,
): Promise<void> {
  const sessions = await readCurrentSessions();
  const pruned = pruneStale(sessions, sessionId);
  if (pruned > 0) {
    debugLogger.log(`[tunnel] Pruned ${String(pruned)} stale session(s)`);
  }
  sessions[sessionId] = data;

  const body = JSON.stringify({
    fields: {
      sessions: buildSessionsMapValue(sessions),
    },
  });

  firestoreRequest(
    'PATCH',
    `${FIRESTORE_URL}?updateMask.fieldPaths=sessions`,
    body,
  );

  debugLogger.log(
    `[tunnel] Upserted session ${sessionId} in Firestore (${Object.keys(sessions).length} total)`,
  );
}

async function removeSession(sessionId: string): Promise<void> {
  const sessions = await readCurrentSessions();
  delete sessions[sessionId];

  const body = JSON.stringify({
    fields: {
      sessions: buildSessionsMapValue(sessions),
    },
  });

  firestoreRequest(
    'PATCH',
    `${FIRESTORE_URL}?updateMask.fieldPaths=sessions`,
    body,
  );

  debugLogger.log(
    `[tunnel] Removed session ${sessionId} from Firestore (${Object.keys(sessions).length} remaining)`,
  );
}

/**
 * Prune all stale sessions from Firestore on startup.
 * Also clears legacy root-level fields left by the old tunnel-watchdog.sh.
 * Can be called without a live session — useful for cleaning up after crashes.
 */
export async function pruneAllStaleSessions(): Promise<number> {
  const sessions = await readCurrentSessions();
  const now = Date.now();
  let pruned = 0;

  for (const [id, s] of Object.entries(sessions)) {
    const age = now - new Date(s.updatedAt).getTime();
    if (age > STALE_SESSION_MS) {
      delete sessions[id];
      pruned++;
    }
  }

  // Always write back — also clears legacy root-level fields from watchdog
  const body = JSON.stringify({
    fields: {
      sessions: buildSessionsMapValue(sessions),
      // Overwrite legacy root fields with empty values
      tunnelUrl: { stringValue: '' },
      updatedAt: { stringValue: '' },
      wsPort: { integerValue: '0' },
      lanIp: { stringValue: '' },
    },
  });

  firestoreRequest(
    'PATCH',
    `${FIRESTORE_URL}?updateMask.fieldPaths=sessions&updateMask.fieldPaths=tunnelUrl&updateMask.fieldPaths=updatedAt&updateMask.fieldPaths=wsPort&updateMask.fieldPaths=lanIp`,
    body,
  );

  if (pruned > 0) {
    debugLogger.log(
      `[tunnel] Startup prune: removed ${String(pruned)} stale session(s)`,
    );
  }
  debugLogger.log(
    `[tunnel] Startup cleanup complete (${Object.keys(sessions).length} active sessions)`,
  );

  return pruned;
}

/**
 * Starts a Cloudflare quick tunnel pointing at the given local port.
 * Publishes session to Firestore sessions map with periodic heartbeat.
 * On stop: kills cloudflared, stops heartbeat, removes session from map.
 */
export function startTunnel(
  port: number,
  sessionId: string,
  projectName: string,
): TunnelHandle {
  let child: ChildProcess | null = null;
  let published = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let lastTunnelUrl = '';

  try {
    child = spawn(
      CLOUDFLARED_BIN,
      [
        'tunnel',
        '--url',
        `http://localhost:${String(port)}`,
        '--no-autoupdate',
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } catch (err) {
    debugLogger.error(
      `[tunnel] Failed to spawn cloudflared: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { stop: () => {} };
  }

  const handleOutput = (data: Buffer): void => {
    const line = data.toString();
    if (published) return;

    const match = TUNNEL_URL_RE.exec(line);
    if (match?.[0]) {
      published = true;
      respawnDelay = 5_000; // Reset backoff on successful connection
      lastTunnelUrl = `wss://${match[0].replace('https://', '')}`;
      debugLogger.log(`[tunnel] Detected URL: ${lastTunnelUrl}`);

      void upsertSession(sessionId, {
        tunnelUrl: lastTunnelUrl,
        projectName,
        updatedAt: new Date().toISOString(),
      });

      heartbeatTimer = setInterval(() => {
        void upsertSession(sessionId, {
          tunnelUrl: lastTunnelUrl,
          projectName,
          updatedAt: new Date().toISOString(),
        });
      }, HEARTBEAT_INTERVAL_MS);
    }
  };

  child.stdout?.on('data', handleOutput);
  child.stderr?.on('data', handleOutput);

  const respawnTunnel = (): void => {
    published = false;
    lastTunnelUrl = '';
    // Clear the old heartbeat to prevent interval accumulation on respawn
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    try {
      child = spawn(
        CLOUDFLARED_BIN,
        [
          'tunnel',
          '--url',
          `http://localhost:${String(port)}`,
          '--no-autoupdate',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      child.stdout?.on('data', handleOutput);
      child.stderr?.on('data', handleOutput);
      child.on('exit', onExit);
      child.on('error', (err) => {
        debugLogger.error(`[tunnel] cloudflared error: ${err.message}`);
      });
      debugLogger.log('[tunnel] Respawned cloudflared');
    } catch (err) {
      debugLogger.error(
        `[tunnel] Failed to respawn cloudflared: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  let stopped = false;
  let respawnDelay = 5_000;
  const MAX_RESPAWN_DELAY = 60_000;

  const onExit = (code: number | null): void => {
    debugLogger.log(`[tunnel] cloudflared exited with code ${String(code)}`);
    child = null;
    if (!stopped) {
      debugLogger.log(
        `[tunnel] Unexpected exit — respawning in ${String(respawnDelay / 1000)}s`,
      );
      setTimeout(respawnTunnel, respawnDelay);
      respawnDelay = Math.min(respawnDelay * 2, MAX_RESPAWN_DELAY);
    }
  };

  child.on('exit', onExit);

  child.on('error', (err) => {
    debugLogger.error(`[tunnel] cloudflared error: ${err.message}`);
  });

  debugLogger.log(`[tunnel] Started cloudflared for port ${String(port)}`);

  return {
    stop: () => {
      stopped = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (child) {
        child.kill('SIGTERM');
        child = null;
        debugLogger.log('[tunnel] Stopped cloudflared');
      }
      if (published) {
        void removeSession(sessionId);
      }
    },
  };
}
