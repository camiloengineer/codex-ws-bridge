import { spawn, type ChildProcess } from 'node:child_process';
import readline from 'node:readline';
import { EventEmitter } from 'node:events';
import { debugLogger } from './logger.js';

/** Mirrors codex-protocol `ClientInfo` (see src/codex-protocol/ClientInfo.ts). */
interface ClientInfo {
  name: string;
  title: string | null;
  version: string;
}

/** A JSON-RPC request the server sends to us (has both `id` and `method`). */
export interface CodexServerRequest {
  id: number | string;
  method: string;
  params: unknown;
}

/** A JSON-RPC notification the server sends to us (has `method`, no `id`). */
export interface CodexNotification {
  method: string;
  params: unknown;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

const CLIENT_INFO: ClientInfo = {
  name: 'codex_ws_bridge',
  title: 'Codex WebSocket Bridge (POC)',
  version: '0.1.0',
};

/**
 * Thin JSON-RPC 2.0 client over a spawned `codex app-server` process.
 * Transport only: framing, id-correlation and event dispatch. All higher-level
 * orchestration (threads, turns, approvals) lives in the translator.
 *
 * Wire format follows codex app-server: newline-delimited JSON, one message per
 * line, with the `"jsonrpc":"2.0"` header omitted.
 *
 * Events:
 *  - `notification` (CodexNotification) — server → client notification
 *  - `serverRequest` (CodexServerRequest) — server → client request needing a response
 *  - `exit` (code: number | null) — the app-server process exited
 */
export class CodexClient extends EventEmitter {
  private child: ChildProcess | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private ready = false;

  start(): void {
    const bin = process.env['CODEX_BIN'] ?? 'codex';
    this.child = spawn(bin, ['app-server'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.child.on('error', (err) => {
      debugLogger.error(`[codex] spawn error: ${err.message}`);
      this.emit('exit', null);
    });

    this.child.on('exit', (code) => {
      debugLogger.log(`[codex] app-server exited with code ${String(code)}`);
      this.ready = false;
      for (const { reject } of this.pending.values()) {
        reject(new Error('codex app-server exited'));
      }
      this.pending.clear();
      this.emit('exit', code);
    });

    if (this.child.stderr) {
      const errRl = readline.createInterface({ input: this.child.stderr });
      errRl.on('line', (line) => debugLogger.log(`[codex:stderr] ${line}`));
    }

    if (!this.child.stdout) {
      throw new Error('[codex] app-server has no stdout');
    }
    const rl = readline.createInterface({
      input: this.child.stdout,
      crlfDelay: Infinity,
    });
    rl.on('line', (line) => this.handleLine(line));
  }

  /** Mandatory handshake: `initialize` request, then `initialized` notification. */
  async initialize(): Promise<void> {
    await this.request('initialize', {
      clientInfo: CLIENT_INFO,
      capabilities: null,
    });
    this.notify('initialized', undefined);
    this.ready = true;
  }

  isReady(): boolean {
    return this.ready;
  }

  request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.write(params === undefined ? { method } : { method, params });
  }

  /** Reply to a server-initiated request (e.g. approvals). */
  respond(id: number | string, result: unknown): void {
    this.write({ id, result });
  }

  stop(): void {
    if (this.child) {
      this.child.kill('SIGTERM');
      this.child = null;
    }
  }

  private write(message: unknown): void {
    if (!this.child?.stdin) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      debugLogger.log(`[codex] non-JSON line: ${line}`);
      return;
    }

    const hasId = 'id' in msg && msg['id'] !== null && msg['id'] !== undefined;
    const hasMethod = typeof msg['method'] === 'string';

    if (hasId && hasMethod) {
      this.emit('serverRequest', {
        id: msg['id'],
        method: msg['method'],
        params: msg['params'],
      } as CodexServerRequest);
      return;
    }

    if (hasId) {
      const id = Number(msg['id']);
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if ('error' in msg && msg['error']) {
        const err = msg['error'] as { message?: string };
        entry.reject(new Error(err.message ?? 'codex app-server error'));
      } else {
        entry.resolve(msg['result']);
      }
      return;
    }

    if (hasMethod) {
      this.emit('notification', {
        method: msg['method'],
        params: msg['params'],
      } as CodexNotification);
    }
  }
}
