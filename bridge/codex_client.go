package bridge

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"sync"
)

type PendingRequest struct {
	Resolve chan interface{}
	Reject  chan error
}

type CodexClient struct {
	child   *exec.Cmd
	stdin   io.WriteCloser
	nextId  int
	pending sync.Map
	ready   bool

	OnNotification  func(CodexNotification)
	OnServerRequest func(CodexServerRequest)
	OnExit          func(error)
}

func NewCodexClient() *CodexClient {
	return &CodexClient{
		nextId: 1,
	}
}

func (c *CodexClient) Start() error {
	bin := os.Getenv("CODEX_BIN")
	if bin == "" {
		bin = "codex"
	}

	c.child = exec.Command(bin, "app-server")
	
	stdin, err := c.child.StdinPipe()
	if err != nil {
		return err
	}
	c.stdin = stdin

	stdout, err := c.child.StdoutPipe()
	if err != nil {
		return err
	}

	stderr, err := c.child.StderrPipe()
	if err != nil {
		return err
	}

	if err := c.child.Start(); err != nil {
		return err
	}

	// Read stderr
	go func() {
		scanner := bufio.NewScanner(stderr)
		buf := make([]byte, 0, 64*1024)
		scanner.Buffer(buf, 50*1024*1024)
		for scanner.Scan() {
			log.Printf("[codex:stderr] %s", scanner.Text())
		}
	}()

	// Read stdout
	go func() {
		scanner := bufio.NewScanner(stdout)
		buf := make([]byte, 0, 64*1024)
		scanner.Buffer(buf, 50*1024*1024)
		for scanner.Scan() {
			c.handleLine(scanner.Text())
		}
	}()

	// Wait for exit
	go func() {
		err := c.child.Wait()
		log.Printf("[codex] app-server exited")
		c.ready = false

		c.pending.Range(func(key, value interface{}) bool {
			req := value.(*PendingRequest)
			req.Reject <- fmt.Errorf("codex app-server exited")
			return true
		})
		// Clear sync map (in Go 1.23+ there is clear, but let's iterate to be safe)
		c.pending.Range(func(key, value interface{}) bool {
			c.pending.Delete(key)
			return true
		})

		if c.OnExit != nil {
			c.OnExit(err)
		}
	}()

	return nil
}

func (c *CodexClient) Initialize() error {
	title := "Codex WebSocket Bridge (Go)"
	clientInfo := CodexClientInfo{
		Name:    "codex_ws_bridge_go",
		Title:   &title,
		Version: "0.1.0",
	}

	params := map[string]interface{}{
		"clientInfo":   clientInfo,
		"capabilities": nil,
	}

	_, err := c.Request("initialize", params)
	if err != nil {
		return err
	}

	c.Notify("initialized", nil)
	c.ready = true
	return nil
}

func (c *CodexClient) IsReady() bool {
	return c.ready
}

func (c *CodexClient) Request(method string, params interface{}) (interface{}, error) {
	id := c.nextId
	c.nextId++

	req := &PendingRequest{
		Resolve: make(chan interface{}, 1),
		Reject:  make(chan error, 1),
	}
	c.pending.Store(float64(id), req)

	msg := map[string]interface{}{
		"id":     id,
		"method": method,
		"params": params,
	}

	if err := c.write(msg); err != nil {
		c.pending.Delete(float64(id))
		return nil, err
	}

	select {
	case res := <-req.Resolve:
		return res, nil
	case err := <-req.Reject:
		return nil, err
	}
}

func (c *CodexClient) Notify(method string, params interface{}) {
	msg := map[string]interface{}{
		"method": method,
	}
	if params != nil {
		msg["params"] = params
	}
	c.write(msg)
}

func (c *CodexClient) Respond(id interface{}, result interface{}) {
	msg := map[string]interface{}{
		"id":     id,
		"result": result,
	}
	c.write(msg)
}

func (c *CodexClient) Stop() {
	if c.child != nil && c.child.Process != nil {
		c.child.Process.Signal(os.Interrupt)
	}
}

func (c *CodexClient) write(message interface{}) error {
	if c.stdin == nil {
		return nil
	}
	data, err := json.Marshal(message)
	if err != nil {
		return err
	}
	_, err = c.stdin.Write(append(data, '\n'))
	return err
}

func (c *CodexClient) handleLine(line string) {
	if line == "" {
		return
	}

	var msg map[string]interface{}
	if err := json.Unmarshal([]byte(line), &msg); err != nil {
		log.Printf("[codex] non-JSON line: %s", line)
		return
	}

	idVal, hasId := msg["id"]
	methodVal, hasMethod := msg["method"]

	// Server Request
	if hasId && hasMethod {
		if c.OnServerRequest != nil {
			methodStr, _ := methodVal.(string)
			rawParams, _ := json.Marshal(msg["params"])
			c.OnServerRequest(CodexServerRequest{
				ID:     idVal,
				Method: methodStr,
				Params: rawParams,
			})
		}
		return
	}

	// Response to our Request
	if hasId {
		idNum, ok := idVal.(float64)
		if !ok {
			return
		}
		
		val, ok := c.pending.Load(idNum)
		if !ok {
			return
		}
		c.pending.Delete(idNum)
		req := val.(*PendingRequest)

		if errVal, hasError := msg["error"]; hasError && errVal != nil {
			errMap, ok := errVal.(map[string]interface{})
			msgErr := "codex app-server error"
			if ok && errMap["message"] != nil {
				msgErr = errMap["message"].(string)
			}
			req.Reject <- fmt.Errorf(msgErr)
		} else {
			req.Resolve <- msg["result"]
		}
		return
	}

	// Notification
	if hasMethod {
		if c.OnNotification != nil {
			methodStr, _ := methodVal.(string)
			rawParams, _ := json.Marshal(msg["params"])
			c.OnNotification(CodexNotification{
				Method: methodStr,
				Params: rawParams,
			})
		}
	}
}
