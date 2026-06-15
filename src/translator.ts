import type { WebSocket } from 'ws';
import {
  CodexClient,
  type CodexNotification,
  type CodexServerRequest,
} from './codexClient.js';
import { debugLogger } from './logger.js';
import type {
  WsBridgeMessage,
  WsBridgeClientMessage,
  ToolCallResultDisplay,
} from './protocol.js';

const APPROVAL_POLICY = process.env['CODEX_APPROVAL_POLICY'] ?? 'on-request';
const SANDBOX_MODE = process.env['CODEX_SANDBOX'] ?? 'workspace-write';
const MAX_TEXT_LEN = 48_000;
const MAX_DIFF_LEN = 60_000;

/** Narrow local views of the codex app-server payloads actually consumed here. */
interface CodexItem {
  type: string;
  id: string;
  command?: string;
  cwd?: string;
  status?: string;
  exitCode?: number | null;
  durationMs?: number | null;
  aggregatedOutput?: string | null;
  text?: string;
  summary?: string[];
  changes?: Array<{ path: string; kind: string; diff: string }>;
  server?: string;
  tool?: string;
  arguments?: unknown;
  query?: string;
  result?: unknown;
  error?: { message?: string } | null;
}
interface ItemNotif {
  item: CodexItem;
  turnId: string;
}
interface DeltaNotif {
  itemId: string;
  delta: string;
  turnId: string;
}
interface TurnNotif {
  turn: { id: string; status?: string; error?: { message?: string } | null };
}

function truncate(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const half = Math.floor(max / 2) - 40;
  const head = text.slice(0, half);
  const tail = text.slice(-half);
  return {
    text: `${head}\n\n... [${text.length - head.length - tail.length} bytes elided] ...\n\n${tail}`,
    truncated: true,
  };
}

/**
 * Drives a single codex app-server thread and bridges it to WsBridge clients.
 * One Translator owns one codex process and one thread; multiple WebSocket
 * clients may attach and share the same conversation + history.
 */
export class Translator {
  private readonly codex = new CodexClient();
  private readonly clients = new Set<WebSocket>();
  private history: WsBridgeMessage[] = [];
  private readonly projectName: string;
  private readonly cwd: string;
  private readonly startTime = new Date().toISOString();

  private threadId = '';
  private activeTurnId: string | null = null;
  private autoApprove = false;

  /** Cumulative buffers keyed by codex itemId (deltas → full text). */
  private readonly agentBuffers = new Map<string, string>();
  private readonly cmdBuffers = new Map<string, string>();
  /** Server-initiated approval requests waiting for a set_yolo to release them. */
  private readonly pendingApprovals: Array<{ id: number | string; method: string }> = [];

  constructor(projectName: string, cwd: string) {
    this.projectName = projectName;
    this.cwd = cwd;
    this.codex.on('notification', (n: CodexNotification) => this.onNotification(n));
    this.codex.on('serverRequest', (r: CodexServerRequest) => this.onServerRequest(r));
    this.codex.on('exit', () => {
      this.broadcastAndRecord({
        type: 'error',
        text: 'codex app-server terminó inesperadamente',
        timestamp: new Date().toISOString(),
      });
    });
  }

  async init(): Promise<void> {
    this.codex.start();
    await this.codex.initialize();
    const res = (await this.codex.request('thread/start', {
      cwd: this.cwd,
      approvalPolicy: APPROVAL_POLICY,
      sandbox: SANDBOX_MODE,
    })) as { thread?: { id?: string } };
    this.threadId = res.thread?.id ?? '';
    debugLogger.log(`[translator] thread started: ${this.threadId}`);
  }

  getSessionId(): string {
    return this.threadId;
  }

  addClient(ws: WebSocket): void {
    this.clients.add(ws);
    this.sendTo(ws, {
      type: 'session_info',
      sessionId: this.threadId,
      projectName: this.projectName,
      startTime: this.startTime,
    });
    if (this.history.length > 0) {
      this.sendTo(ws, { type: 'history_sync', items: this.history });
    }
  }

  removeClient(ws: WebSocket): void {
    this.clients.delete(ws);
  }

  handleClientMessage(msg: WsBridgeClientMessage): void {
    switch (msg.type) {
      case 'prompt':
        if (msg.text?.trim()) void this.startTurn(msg.text);
        break;
      case 'cancel':
        if (this.activeTurnId) {
          void this.codex.request('turn/interrupt', {
            threadId: this.threadId,
            turnId: this.activeTurnId,
          });
        }
        break;
      case 'set_yolo':
        this.autoApprove = true;
        this.drainApprovals();
        break;
      default:
        break;
    }
  }

  cleanup(): void {
    this.codex.stop();
    this.clients.clear();
    this.history = [];
  }

  private async startTurn(text: string): Promise<void> {
    try {
      const res = (await this.codex.request('turn/start', {
        threadId: this.threadId,
        input: [{ type: 'text', text, text_elements: [] }],
      })) as { turn?: { id?: string } };
      this.activeTurnId = res.turn?.id ?? null;
    } catch (err) {
      this.broadcastAndRecord({
        type: 'error',
        text: `turn/start falló: ${err instanceof Error ? err.message : String(err)}`,
        timestamp: new Date().toISOString(),
      });
    }
  }

  // --- codex → mobile ---------------------------------------------------------

  private onNotification(n: CodexNotification): void {
    const ts = new Date().toISOString();
    switch (n.method) {
      case 'turn/started': {
        this.activeTurnId = (n.params as TurnNotif).turn?.id ?? this.activeTurnId;
        this.broadcastAndRecord({ type: 'streaming_state', state: 'responding' });
        break;
      }
      case 'turn/completed': {
        const turn = (n.params as TurnNotif).turn;
        if (turn?.status === 'failed' && turn.error?.message) {
          this.broadcastAndRecord({ type: 'error', text: turn.error.message, timestamp: ts });
        }
        this.activeTurnId = null;
        this.broadcastAndRecord({ type: 'streaming_state', state: 'idle' });
        break;
      }
      case 'error': {
        const p = n.params as { message?: string };
        this.broadcastAndRecord({ type: 'error', text: p.message ?? 'error', timestamp: ts });
        break;
      }
      case 'item/agentMessage/delta': {
        const p = n.params as DeltaNotif;
        const acc = (this.agentBuffers.get(p.itemId) ?? '') + p.delta;
        this.agentBuffers.set(p.itemId, acc);
        this.broadcastAndRecord({
          type: 'agent_content',
          text: acc,
          timestamp: ts,
          isStreaming: true,
        });
        break;
      }
      case 'item/commandExecution/outputDelta': {
        const p = n.params as DeltaNotif;
        const acc = (this.cmdBuffers.get(p.itemId) ?? '') + p.delta;
        this.cmdBuffers.set(p.itemId, acc);
        this.broadcastAndRecord({
          type: 'tool_call',
          callId: p.itemId,
          name: 'shell',
          status: 'executing',
          resultDisplay: { kind: 'ansi', text: truncate(acc, MAX_TEXT_LEN).text },
        });
        break;
      }
      case 'item/started': {
        const msg = this.mapItem((n.params as ItemNotif).item, 'started');
        if (msg) this.broadcastAndRecord(msg);
        break;
      }
      case 'item/completed': {
        const msg = this.mapItem((n.params as ItemNotif).item, 'completed');
        if (msg) this.broadcastAndRecord(msg);
        break;
      }
      default:
        break;
    }
  }

  private mapItem(item: CodexItem, phase: 'started' | 'completed'): WsBridgeMessage | null {
    const ts = new Date().toISOString();
    switch (item.type) {
      case 'agentMessage':
        if (phase !== 'completed') return null;
        this.agentBuffers.delete(item.id);
        return { type: 'agent_content', text: item.text ?? '', timestamp: ts, isStreaming: false };
      case 'reasoning':
        if (phase !== 'completed') return null;
        return {
          type: 'thinking',
          text: (item.summary ?? []).join('\n').trim() || (item.text ?? ''),
          timestamp: ts,
        };
      case 'commandExecution':
        return this.toolCall(item, item.command ?? 'shell', { command: item.command }, phase, () => {
          const out = this.cmdBuffers.get(item.id) ?? item.aggregatedOutput ?? '';
          return { kind: 'ansi', text: truncate(out, MAX_TEXT_LEN).text };
        });
      case 'fileChange': {
        const diff = (item.changes ?? []).map((c) => c.diff).join('\n');
        const first = item.changes?.[0];
        return this.toolCall(item, 'apply_patch', { files: item.changes?.map((c) => c.path) }, phase, () => ({
          kind: 'diff',
          filePath: first?.path ?? '',
          fileName: first?.path?.split('/').pop() ?? '',
          fileDiff: truncate(diff, MAX_DIFF_LEN).text,
        }));
      }
      case 'mcpToolCall':
        return this.toolCall(item, `${item.server ?? 'mcp'}:${item.tool ?? ''}`, item.arguments, phase, () => ({
          kind: 'text',
          text: truncate(JSON.stringify(item.result ?? item.error ?? {}, null, 2), MAX_TEXT_LEN).text,
        }));
      case 'webSearch':
        return this.toolCall(item, 'web_search', { query: item.query }, phase, () => ({
          kind: 'text',
          text: item.query ?? '',
        }));
      default:
        return null;
    }
  }

  private toolCall(
    item: CodexItem,
    name: string,
    args: unknown,
    phase: 'started' | 'completed',
    buildResult: () => ToolCallResultDisplay,
  ): WsBridgeMessage {
    const status =
      phase === 'started'
        ? 'executing'
        : item.status === 'completed' && (item.exitCode == null || item.exitCode === 0)
          ? 'success'
          : item.status === 'declined'
            ? 'cancelled'
            : 'error';
    return {
      type: 'tool_call',
      callId: item.id,
      name,
      status,
      args: args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined,
      resultDisplay: phase === 'completed' ? buildResult() : undefined,
      errorText: status === 'error' && item.exitCode != null ? `exit ${item.exitCode}` : undefined,
      durationMs: item.durationMs ?? undefined,
    };
  }

  // --- approvals --------------------------------------------------------------

  private onServerRequest(req: CodexServerRequest): void {
    const p = req.params as { itemId?: string; command?: string; reason?: string };
    const callId = p.itemId ?? String(req.id);
    this.broadcastAndRecord({
      type: 'tool_call',
      callId,
      name: req.method.includes('fileChange') ? 'apply_patch' : 'shell',
      status: 'awaiting_approval',
      description: p.reason ?? p.command ?? 'Aprobación requerida',
    });

    if (this.autoApprove) {
      this.respondApproval(req.id, req.method);
    } else {
      this.pendingApprovals.push({ id: req.id, method: req.method });
    }
  }

  private drainApprovals(): void {
    while (this.pendingApprovals.length > 0) {
      const a = this.pendingApprovals.shift();
      if (a) this.respondApproval(a.id, a.method);
    }
  }

  private respondApproval(id: number | string, method: string): void {
    if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
      this.codex.respond(id, { decision: 'approved_for_session' });
    } else {
      this.codex.respond(id, { decision: 'acceptForSession' });
    }
  }

  // --- history + fan-out (ported from gemini SessionBridge) -------------------

  private broadcastAndRecord(msg: WsBridgeMessage): void {
    if (msg.type === 'agent_content') {
      const lastIdx = this.findLastStreamingContentIndex();
      if (lastIdx >= 0) this.history[lastIdx] = msg;
      else this.history.push(msg);
    } else if (msg.type === 'tool_call') {
      const idx = this.history.findIndex(
        (h) => h.type === 'tool_call' && h.callId === msg.callId,
      );
      if (idx >= 0) this.history[idx] = msg;
      else this.history.push(msg);
    } else {
      this.history.push(msg);
    }
    if (this.history.length > 1000) this.history = this.history.slice(-500);
    this.broadcast(msg);
  }

  private findLastStreamingContentIndex(): number {
    for (let i = this.history.length - 1; i >= 0; i--) {
      const h = this.history[i];
      if (h.type === 'agent_content') {
        return (h as { isStreaming?: boolean }).isStreaming ? i : -1;
      }
    }
    return -1;
  }

  private broadcast(msg: WsBridgeMessage): void {
    const data = JSON.stringify(msg);
    for (const client of this.clients) {
      if (client.readyState === 1) client.send(data);
    }
  }

  private sendTo(ws: WebSocket, msg: WsBridgeMessage): void {
    if (ws.readyState === 1) ws.send(JSON.stringify(msg));
  }
}
