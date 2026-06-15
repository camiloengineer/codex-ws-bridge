package bridge

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os/exec"
	"regexp"
	"time"
)

const (
	CloudflaredBin     = "/usr/local/bin/cloudflared"
	FirestoreProject   = "reportability-frontend-staging"
	FirestoreDoc       = "projects/" + FirestoreProject + "/databases/(default)/documents/config/bridge"
	FirestoreUrl       = "https://firestore.googleapis.com/v1/" + FirestoreDoc
	HeartbeatInterval  = 30 * time.Second
	StaleSessionAge    = 90 * time.Second
)

var tunnelUrlRe = regexp.MustCompile(`https://[a-z0-9-]+\.trycloudflare\.com`)

type SessionData struct {
	TunnelUrl   string `json:"tunnelUrl"`
	ProjectName string `json:"projectName"`
	UpdatedAt   string `json:"updatedAt"`
}

type TunnelHandle struct {
	stopChan chan struct{}
	child    *exec.Cmd
}

func (t *TunnelHandle) Stop() {
	if t.stopChan != nil {
		close(t.stopChan)
		t.stopChan = nil
	}
	if t.child != nil && t.child.Process != nil {
		t.child.Process.Kill()
	}
}

func firestoreRequest(method, urlStr string, body []byte) ([]byte, error) {
	req, err := http.NewRequest(method, urlStr, bytes.NewBuffer(body))
	if err != nil {
		return nil, err
	}
	if len(body) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}

	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		log.Printf("[tunnel] Firestore %s failed (HTTP %d)", method, resp.StatusCode)
	}

	return io.ReadAll(resp.Body)
}

func readCurrentSessions() map[string]SessionData {
	data, err := firestoreRequest("GET", FirestoreUrl, nil)
	if err != nil {
		return make(map[string]SessionData)
	}

	var doc map[string]interface{}
	if err := json.Unmarshal(data, &doc); err != nil {
		return make(map[string]SessionData)
	}

	result := make(map[string]SessionData)

	// Traverse deeply nested firestore REST response safely
	fields, ok := doc["fields"].(map[string]interface{})
	if !ok { return result }
	
	sessions, ok := fields["sessions"].(map[string]interface{})
	if !ok { return result }
	
	mapValue, ok := sessions["mapValue"].(map[string]interface{})
	if !ok { return result }
	
	sessFields, ok := mapValue["fields"].(map[string]interface{})
	if !ok { return result }

	for id, val := range sessFields {
		valMap, ok := val.(map[string]interface{})
		if !ok { continue }
		valMapVal, ok := valMap["mapValue"].(map[string]interface{})
		if !ok { continue }
		fMap, ok := valMapVal["fields"].(map[string]interface{})
		if !ok { continue }

		getStringValue := func(m map[string]interface{}, key string) string {
			if v, ok := m[key].(map[string]interface{}); ok {
				if str, ok := v["stringValue"].(string); ok {
					return str
				}
			}
			return ""
		}

		result[id] = SessionData{
			TunnelUrl:   getStringValue(fMap, "tunnelUrl"),
			ProjectName: getStringValue(fMap, "projectName"),
			UpdatedAt:   getStringValue(fMap, "updatedAt"),
		}
	}

	return result
}

func buildSessionsMapValue(sessions map[string]SessionData) map[string]interface{} {
	fields := make(map[string]interface{})
	for id, data := range sessions {
		fields[id] = map[string]interface{}{
			"mapValue": map[string]interface{}{
				"fields": map[string]interface{}{
					"tunnelUrl":   map[string]interface{}{"stringValue": data.TunnelUrl},
					"projectName": map[string]interface{}{"stringValue": data.ProjectName},
					"updatedAt":   map[string]interface{}{"stringValue": data.UpdatedAt},
				},
			},
		}
	}
	return map[string]interface{}{"mapValue": map[string]interface{}{"fields": fields}}
}

func upsertSession(sessionId string, data SessionData) {
	sessions := readCurrentSessions()
	now := time.Now()
	for id, s := range sessions {
		if id == sessionId {
			continue
		}
		updated, err := time.Parse(time.RFC3339, s.UpdatedAt)
		if err == nil && now.Sub(updated) > StaleSessionAge {
			delete(sessions, id)
		}
	}
	sessions[sessionId] = data

	body, _ := json.Marshal(map[string]interface{}{
		"fields": map[string]interface{}{
			"sessions": buildSessionsMapValue(sessions),
		},
	})

	url := fmt.Sprintf("%s?updateMask.fieldPaths=sessions", FirestoreUrl)
	firestoreRequest("PATCH", url, body)
}

func removeSession(sessionId string) {
	sessions := readCurrentSessions()
	delete(sessions, sessionId)

	body, _ := json.Marshal(map[string]interface{}{
		"fields": map[string]interface{}{
			"sessions": buildSessionsMapValue(sessions),
		},
	})

	url := fmt.Sprintf("%s?updateMask.fieldPaths=sessions", FirestoreUrl)
	firestoreRequest("PATCH", url, body)
}

func PruneAllStaleSessions() int {
	sessions := readCurrentSessions()
	now := time.Now()
	pruned := 0

	for id, s := range sessions {
		updated, err := time.Parse(time.RFC3339, s.UpdatedAt)
		if err == nil && now.Sub(updated) > StaleSessionAge {
			delete(sessions, id)
			pruned++
		}
	}

	body, _ := json.Marshal(map[string]interface{}{
		"fields": map[string]interface{}{
			"sessions": buildSessionsMapValue(sessions),
			"tunnelUrl": map[string]interface{}{"stringValue": ""},
			"updatedAt": map[string]interface{}{"stringValue": ""},
			"wsPort":    map[string]interface{}{"integerValue": "0"},
			"lanIp":     map[string]interface{}{"stringValue": ""},
		},
	})

	url := fmt.Sprintf("%s?updateMask.fieldPaths=sessions&updateMask.fieldPaths=tunnelUrl&updateMask.fieldPaths=updatedAt&updateMask.fieldPaths=wsPort&updateMask.fieldPaths=lanIp", FirestoreUrl)
	firestoreRequest("PATCH", url, body)

	log.Printf("[tunnel] Startup cleanup complete (%d active sessions, pruned %d)", len(sessions), pruned)
	return pruned
}

func StartTunnel(port int, sessionId string, projectName string) *TunnelHandle {
	handle := &TunnelHandle{
		stopChan: make(chan struct{}),
	}

	cmd := exec.Command(CloudflaredBin, "tunnel", "--url", fmt.Sprintf("http://localhost:%d", port), "--no-autoupdate")
	handle.child = cmd

	stderr, err := cmd.StderrPipe()
	if err != nil {
		log.Printf("[tunnel] Failed to get stderr: %v", err)
		return handle
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		log.Printf("[tunnel] Failed to get stdout: %v", err)
		return handle
	}

	if err := cmd.Start(); err != nil {
		log.Printf("[tunnel] Failed to start cloudflared: %v", err)
		return handle
	}

	published := false
	var lastTunnelUrl string

	processLine := func(line []byte) {
		if published {
			return
		}
		match := tunnelUrlRe.Find(line)
		if match != nil && !bytes.Contains(match, []byte("api.trycloudflare.com")) {
			published = true
			lastTunnelUrl = "wss://" + string(match)[8:] // replace https:// with wss://
			log.Printf("[tunnel] Detected URL: %s", lastTunnelUrl)

			upsertSession(sessionId, SessionData{
				TunnelUrl:   lastTunnelUrl,
				ProjectName: projectName,
				UpdatedAt:   time.Now().Format(time.RFC3339),
			})

			go func() {
				ticker := time.NewTicker(HeartbeatInterval)
				defer ticker.Stop()
				for {
					select {
					case <-ticker.C:
						upsertSession(sessionId, SessionData{
							TunnelUrl:   lastTunnelUrl,
							ProjectName: projectName,
							UpdatedAt:   time.Now().Format(time.RFC3339),
						})
					case <-handle.stopChan:
						removeSession(sessionId)
						return
					}
				}
			}()
		}
	}

	go func() {
		buf := make([]byte, 1024)
		for {
			n, err := stderr.Read(buf)
			if n > 0 {
				processLine(buf[:n])
			}
			if err != nil {
				break
			}
		}
	}()

	go func() {
		buf := make([]byte, 1024)
		for {
			n, err := stdout.Read(buf)
			if n > 0 {
				processLine(buf[:n])
			}
			if err != nil {
				break
			}
		}
	}()

	go func() {
		cmd.Wait()
		log.Printf("[tunnel] cloudflared exited")
	}()

	return handle
}
