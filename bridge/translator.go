package bridge

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type Translator struct {
	codex           *CodexClient
	clients         map[*websocket.Conn]bool
	clientsMutex    sync.Mutex
	history         []WsBridgeMessage
	projectName     string
	cwd             string
	startTime       string
	threadId        string
	activeTurnId    string
	autoApprove     bool
	agentBuffers    map[string]string
	cmdBuffers      map[string]string
	pendingApprovals []ApprovalReq
}

type ApprovalReq struct {
	ID     interface{}
	Method string
}

func NewTranslator(projectName, cwd string) *Translator {
	t := &Translator{
		codex:        NewCodexClient(),
		clients:      make(map[*websocket.Conn]bool),
		history:      make([]WsBridgeMessage, 0),
		projectName:  projectName,
		cwd:          cwd,
		startTime:    time.Now().Format(time.RFC3339),
		agentBuffers: make(map[string]string),
		cmdBuffers:   make(map[string]string),
	}

	t.codex.OnNotification = t.onNotification
	t.codex.OnServerRequest = t.onServerRequest
	t.codex.OnExit = func(err error) {
		t.broadcastAndRecord(WsBridgeMessage{
			Type:      "error",
			Text:      "codex app-server terminó inesperadamente",
			Timestamp: time.Now().Format(time.RFC3339),
		})
	}

	return t
}

func (t *Translator) Init() error {
	if err := t.codex.Start(); err != nil {
		return err
	}
	if err := t.codex.Initialize(); err != nil {
		return err
	}

	approvalPolicy := os.Getenv("CODEX_APPROVAL_POLICY")
	if approvalPolicy == "" {
		approvalPolicy = "on-request"
	}
	sandboxMode := os.Getenv("CODEX_SANDBOX")
	if sandboxMode == "" {
		sandboxMode = "workspace-write"
	}

	res, err := t.codex.Request("thread/start", map[string]interface{}{
		"cwd":            t.cwd,
		"approvalPolicy": approvalPolicy,
		"sandbox":        sandboxMode,
	})
	if err != nil {
		return err
	}

	if resMap, ok := res.(map[string]interface{}); ok {
		if thread, ok := resMap["thread"].(map[string]interface{}); ok {
			if id, ok := thread["id"].(string); ok {
				t.threadId = id
			}
		}
	}
	log.Printf("[translator] thread started: %s", t.threadId)
	return nil
}

func (t *Translator) GetSessionId() string {
	return t.threadId
}

func (t *Translator) AddClient(ws *websocket.Conn) {
	t.clientsMutex.Lock()
	t.clients[ws] = true
	t.clientsMutex.Unlock()

	t.sendTo(ws, WsBridgeMessage{
		Type:        "session_info",
		SessionID:   t.threadId,
		ProjectName: t.projectName,
		StartTime:   t.startTime,
	})

	if len(t.history) > 0 {
		t.sendTo(ws, WsBridgeMessage{
			Type:  "history_sync",
			Items: t.history,
		})
	}
}

func (t *Translator) RemoveClient(ws *websocket.Conn) {
	t.clientsMutex.Lock()
	delete(t.clients, ws)
	t.clientsMutex.Unlock()
}

func (t *Translator) HandleClientMessage(msg WsBridgeClientMessage) {
	switch msg.Type {
	case "prompt":
		if msg.Text != "" {
			go t.startTurn(msg.Text)
		}
	case "cancel":
		if t.activeTurnId != "" {
			t.codex.Request("turn/interrupt", map[string]interface{}{
				"threadId": t.threadId,
				"turnId":   t.activeTurnId,
			})
		}
	case "set_yolo":
		t.autoApprove = true
		t.drainApprovals()
	}
}

func (t *Translator) Cleanup() {
	t.codex.Stop()
	t.clientsMutex.Lock()
	for ws := range t.clients {
		ws.Close()
	}
	t.clients = make(map[*websocket.Conn]bool)
	t.clientsMutex.Unlock()
}

func (t *Translator) startTurn(text string) {
	res, err := t.codex.Request("turn/start", map[string]interface{}{
		"threadId": t.threadId,
		"input": []map[string]interface{}{
			{"type": "text", "text": text, "text_elements": []interface{}{}},
		},
	})
	if err != nil {
		t.broadcastAndRecord(WsBridgeMessage{
			Type:      "error",
			Text:      fmt.Sprintf("turn/start falló: %v", err),
			Timestamp: time.Now().Format(time.RFC3339),
		})
		return
	}

	if resMap, ok := res.(map[string]interface{}); ok {
		if turn, ok := resMap["turn"].(map[string]interface{}); ok {
			if id, ok := turn["id"].(string); ok {
				t.activeTurnId = id
			}
		}
	}
}

func (t *Translator) onNotification(n CodexNotification) {
	ts := time.Now().Format(time.RFC3339)
	var params map[string]interface{}
	json.Unmarshal(n.Params, &params)

	switch n.Method {
	case "turn/started":
		if turn, ok := params["turn"].(map[string]interface{}); ok {
			if id, ok := turn["id"].(string); ok {
				t.activeTurnId = id
			}
		}
		t.broadcastAndRecord(WsBridgeMessage{Type: "streaming_state", State: "responding"})
	case "turn/completed":
		if turn, ok := params["turn"].(map[string]interface{}); ok {
			status, _ := turn["status"].(string)
			if status == "failed" {
				if errObj, ok := turn["error"].(map[string]interface{}); ok {
					if msg, ok := errObj["message"].(string); ok {
						t.broadcastAndRecord(WsBridgeMessage{Type: "error", Text: msg, Timestamp: ts})
					}
				}
			}
		}
		t.activeTurnId = ""
		t.broadcastAndRecord(WsBridgeMessage{Type: "streaming_state", State: "idle"})
	case "error":
		msg := "error"
		if m, ok := params["message"].(string); ok {
			msg = m
		}
		t.broadcastAndRecord(WsBridgeMessage{Type: "error", Text: msg, Timestamp: ts})
	case "item/agentMessage/delta":
		itemId, _ := params["itemId"].(string)
		delta, _ := params["delta"].(string)
		acc := t.agentBuffers[itemId] + delta
		t.agentBuffers[itemId] = acc
		t.broadcastAndRecord(WsBridgeMessage{
			Type:        "agent_content",
			Text:        acc,
			Timestamp:   ts,
			IsStreaming: true,
		})
	case "item/commandExecution/outputDelta":
		itemId, _ := params["itemId"].(string)
		delta, _ := params["delta"].(string)
		acc := t.cmdBuffers[itemId] + delta
		t.cmdBuffers[itemId] = acc
		t.broadcastAndRecord(WsBridgeMessage{
			Type:   "tool_call",
			CallID: itemId,
			Name:   "shell",
			Status: "executing",
			ResultDisplay: &ToolCallResultDisplay{
				Kind: "ansi",
				Text: truncate(acc, 48000),
			},
		})
	case "item/started":
		t.handleItemEvent(params["item"], "started", ts)
	case "item/completed":
		t.handleItemEvent(params["item"], "completed", ts)
	}
}

func (t *Translator) handleItemEvent(itemRaw interface{}, phase string, ts string) {
	itemBytes, _ := json.Marshal(itemRaw)
	var item CodexItem
	json.Unmarshal(itemBytes, &item)

	switch item.Type {
	case "agentMessage":
		if phase == "completed" {
			delete(t.agentBuffers, item.ID)
			txt := ""
			if item.Text != nil {
				txt = *item.Text
			}
			t.broadcastAndRecord(WsBridgeMessage{Type: "agent_content", Text: txt, Timestamp: ts, IsStreaming: false})
		}
	case "reasoning":
		if phase == "completed" {
			txt := ""
			if len(item.Summary) > 0 {
				txt = item.Summary[0]
			} else if item.Text != nil {
				txt = *item.Text
			}
			t.broadcastAndRecord(WsBridgeMessage{Type: "thinking", Text: txt, Timestamp: ts})
		}
	case "commandExecution":
		cmd := "shell"
		if item.Command != "" {
			cmd = item.Command
		}
		args := map[string]interface{}{"command": cmd}
		
		var resDisplay *ToolCallResultDisplay
		if phase == "completed" {
			out := t.cmdBuffers[item.ID]
			if item.AggregatedOutput != nil && out == "" {
				out = *item.AggregatedOutput
			}
			resDisplay = &ToolCallResultDisplay{Kind: "ansi", Text: truncate(out, 48000)}
		}

		t.sendToolCall(item, cmd, args, phase, resDisplay)
	case "fileChange":
		args := map[string]interface{}{"files": []string{}}
		if len(item.Changes) > 0 {
			args["files"] = []string{item.Changes[0].Path}
		}

		var resDisplay *ToolCallResultDisplay
		if phase == "completed" {
			diff := ""
			path := ""
			if len(item.Changes) > 0 {
				diff = item.Changes[0].Diff
				path = item.Changes[0].Path
			}
			resDisplay = &ToolCallResultDisplay{
				Kind:     "diff",
				FilePath: path,
				FileDiff: truncate(diff, 60000),
			}
		}
		t.sendToolCall(item, "apply_patch", args, phase, resDisplay)
	}
}

func (t *Translator) sendToolCall(item CodexItem, name string, args map[string]interface{}, phase string, res *ToolCallResultDisplay) {
	status := "executing"
	if phase == "completed" {
		if item.Status == "completed" && (item.ExitCode == nil || *item.ExitCode == 0) {
			status = "success"
		} else if item.Status == "declined" {
			status = "cancelled"
		} else {
			status = "error"
		}
	}

	msg := WsBridgeMessage{
		Type:   "tool_call",
		CallID: item.ID,
		Name:   name,
		Status: status,
		Args:   args,
	}
	if phase == "completed" {
		msg.ResultDisplay = res
	}
	if status == "error" && item.ExitCode != nil {
		msg.ErrorText = fmt.Sprintf("exit %d", *item.ExitCode)
	}
	if item.DurationMs != nil {
		msg.DurationMs = *item.DurationMs
	}
	t.broadcastAndRecord(msg)
}

func (t *Translator) onServerRequest(req CodexServerRequest) {
	var p map[string]interface{}
	json.Unmarshal(req.Params, &p)

	callId := fmt.Sprintf("%v", req.ID)
	if itemId, ok := p["itemId"].(string); ok {
		callId = itemId
	}

	name := "shell"
	if req.Method == "applyPatchApproval" {
		name = "apply_patch"
	}

	desc := "Aprobación requerida"
	if r, ok := p["reason"].(string); ok {
		desc = r
	} else if c, ok := p["command"].(string); ok {
		desc = c
	}

	t.broadcastAndRecord(WsBridgeMessage{
		Type:        "tool_call",
		CallID:      callId,
		Name:        name,
		Status:      "awaiting_approval",
		Description: desc,
	})

	if t.autoApprove {
		t.respondApproval(req.ID, req.Method)
	} else {
		t.pendingApprovals = append(t.pendingApprovals, ApprovalReq{ID: req.ID, Method: req.Method})
	}
}

func (t *Translator) drainApprovals() {
	for _, a := range t.pendingApprovals {
		t.respondApproval(a.ID, a.Method)
	}
	t.pendingApprovals = []ApprovalReq{}
}

func (t *Translator) respondApproval(id interface{}, method string) {
	decision := "acceptForSession"
	if method == "execCommandApproval" || method == "applyPatchApproval" {
		decision = "approved_for_session"
	}
	t.codex.Respond(id, map[string]string{"decision": decision})
}

func (t *Translator) broadcastAndRecord(msg WsBridgeMessage) {
	t.history = append(t.history, msg)
	if len(t.history) > 1000 {
		t.history = t.history[len(t.history)-500:]
	}

	t.clientsMutex.Lock()
	defer t.clientsMutex.Unlock()
	for ws := range t.clients {
		t.sendTo(ws, msg)
	}
}

func (t *Translator) sendTo(ws *websocket.Conn, msg WsBridgeMessage) {
	ws.WriteJSON(msg)
}

func truncate(text string, max int) string {
	if len(text) <= max {
		return text
	}
	half := (max / 2) - 40
	head := text[:half]
	tail := text[len(text)-half:]
	return fmt.Sprintf("%s\n\n... [%d bytes elided] ...\n\n%s", head, len(text)-len(head)-len(tail), tail)
}
