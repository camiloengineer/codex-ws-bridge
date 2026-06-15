package bridge

import "encoding/json"

// --- WebSocket Bridge Protocol (WsBridgeMessage) ---
// Server -> Client

type WsBridgeMessage struct {
	Type          string                 `json:"type"`
	SessionID     string                 `json:"sessionId,omitempty"`
	ProjectName   string                 `json:"projectName,omitempty"`
	StartTime     string                 `json:"startTime,omitempty"`
	Text          string                 `json:"text,omitempty"`
	Timestamp     string                 `json:"timestamp,omitempty"`
	IsStreaming   bool                   `json:"isStreaming,omitempty"`
	CallID        string                 `json:"callId,omitempty"`
	Name          string                 `json:"name,omitempty"`
	Status        string                 `json:"status,omitempty"`
	Description   string                 `json:"description,omitempty"`
	Args          map[string]interface{} `json:"args,omitempty"`
	ResultDisplay *ToolCallResultDisplay `json:"resultDisplay,omitempty"`
	ErrorText     string                 `json:"errorText,omitempty"`
	DurationMs    int                    `json:"durationMs,omitempty"`
	State         string                 `json:"state,omitempty"`
	Items         []WsBridgeMessage      `json:"items,omitempty"`
}

type ToolCallResultDisplay struct {
	Kind         string `json:"kind"`
	Text         string `json:"text,omitempty"`
	Truncated    bool   `json:"truncated,omitempty"`
	FilePath     string `json:"filePath,omitempty"`
	FileName     string `json:"fileName,omitempty"`
	FileDiff     string `json:"fileDiff,omitempty"`
	IsNewFile    bool   `json:"isNewFile,omitempty"`
	AddedLines   int    `json:"addedLines,omitempty"`
	RemovedLines int    `json:"removedLines,omitempty"`
}

// Client -> Server
type WsBridgeClientMessage struct {
	Type      string `json:"type"`
	Text      string `json:"text,omitempty"`
	SessionID string `json:"sessionId,omitempty"`
}

// --- Codex App-Server JSON-RPC Protocol (Lite) ---

// CodexClientInfo represents the handshake info
type CodexClientInfo struct {
	Name    string  `json:"name"`
	Title   *string `json:"title"`
	Version string  `json:"version"`
}

// CodexServerRequest sent by the server to the client
type CodexServerRequest struct {
	ID     interface{}     `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

// CodexNotification sent by the server to the client
type CodexNotification struct {
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

// CodexItem represents the dynamic item from codex-protocol
type CodexItem struct {
	Type             string            `json:"type"`
	ID               string            `json:"id"`
	Command          string            `json:"command,omitempty"`
	Cwd              string            `json:"cwd,omitempty"`
	Status           string            `json:"status,omitempty"`
	ExitCode         *int              `json:"exitCode,omitempty"`
	DurationMs       *int              `json:"durationMs,omitempty"`
	AggregatedOutput *string           `json:"aggregatedOutput,omitempty"`
	Text             *string           `json:"text,omitempty"`
	Summary          []string          `json:"summary,omitempty"`
	Changes          []FileChange      `json:"changes,omitempty"`
	Server           *string           `json:"server,omitempty"`
	Tool             *string           `json:"tool,omitempty"`
	Arguments        interface{}       `json:"arguments,omitempty"`
	Query            *string           `json:"query,omitempty"`
	Result           interface{}       `json:"result,omitempty"`
	Error            *CodexError       `json:"error,omitempty"`
}

type FileChange struct {
	Path string `json:"path"`
	Kind string `json:"kind"`
	Diff string `json:"diff"`
}

type CodexError struct {
	Message string `json:"message"`
}

type ItemNotif struct {
	Item   CodexItem `json:"item"`
	TurnID string    `json:"turnId"`
}

type DeltaNotif struct {
	ItemID string `json:"itemId"`
	Delta  string `json:"delta"`
	TurnID string `json:"turnId"`
}

type TurnNotif struct {
	Turn TurnData `json:"turn"`
}

type TurnData struct {
	ID     string      `json:"id"`
	Status string      `json:"status,omitempty"`
	Error  *CodexError `json:"error,omitempty"`
}
