/**
 * WebSocket bridge protocol types.
 * Defines the wire format for server↔client communication.
 */

// Server → Client (downstream)
export type WsBridgeMessage =
  | {
      type: 'session_info';
      sessionId: string;
      projectName: string;
      startTime: string;
    }
  | { type: 'user_message'; text: string; timestamp: string }
  | {
      type: 'agent_content';
      text: string;
      timestamp: string;
      isStreaming: boolean;
    }
  | {
      type: 'tool_call';
      callId: string;
      name: string;
      status:
        | 'pending'
        | 'executing'
        | 'success'
        | 'error'
        | 'cancelled'
        | 'awaiting_approval';
      description?: string;
      /** JSON-serializable args the model passed to the tool. */
      args?: Record<string, unknown>;
      /** Structured display, supersedes the legacy `result` string field. */
      resultDisplay?: ToolCallResultDisplay;
      /** Human-readable error message when status === 'error'. */
      errorText?: string;
      /** Execution time in milliseconds (terminal statuses only). */
      durationMs?: number;
      /** @deprecated kept for backward compatibility with old clients. */
      result?: string;
    }
  | { type: 'thinking'; text: string; timestamp: string }
  | { type: 'error'; text: string; timestamp: string }
  | { type: 'info'; text: string; timestamp: string }
  | {
      type: 'streaming_state';
      state: 'idle' | 'responding' | 'waiting_for_confirmation';
    }
  | { type: 'session_list'; sessions: SessionSummary[] }
  | { type: 'history_sync'; items: WsBridgeMessage[] }
  | { type: 'pong' };

// Client → Server (upstream)
export type WsBridgeClientMessage =
  | { type: 'prompt'; text: string }
  | { type: 'cancel' }
  | { type: 'set_yolo' }
  | { type: 'list_sessions' }
  | { type: 'switch_session'; sessionId: string }
  | { type: 'ping' };

/**
 * Structured tool result payload for mobile rendering.
 * Discriminated union — clients switch on `kind`.
 */
export type ToolCallResultDisplay =
  | { kind: 'text'; text: string; truncated?: boolean }
  | {
      kind: 'diff';
      filePath: string;
      fileName: string;
      fileDiff: string;
      isNewFile?: boolean;
      addedLines?: number;
      removedLines?: number;
      truncated?: boolean;
    }
  | { kind: 'ansi'; text: string; truncated?: boolean }
  | {
      kind: 'todos';
      todos: Array<{ description: string; status: string }>;
    };

export interface SessionSummary {
  id: string;
  displayName: string;
  messageCount: number;
  lastUpdated: string;
  isCurrentSession: boolean;
}

/**
 * Payload emitted by useGeminiStream for the bridge to forward.
 */
export interface BridgeStreamEventPayload {
  eventType:
    | 'content'
    | 'thought'
    | 'tool_call'
    | 'finished'
    | 'error'
    | 'user_message'
    | 'streaming_state'
    | 'info';
  data: Record<string, unknown>;
}
