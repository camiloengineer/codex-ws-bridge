package main

import (
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
	"github.com/camiloengineer/codex-ws-bridge-go/bridge"
)

var upgrader = websocket.Upgrader{
	CheckOrigin: func(r *http.Request) bool { return true },
}

func main() {
	portStr := os.Getenv("PORT")
	defaultPort := 25420
	if p, err := strconv.Atoi(portStr); err == nil && p > 0 {
		defaultPort = p
	}

	defaultCwd := os.Getenv("CODEX_CWD")
	if defaultCwd == "" {
		defaultCwd, _ = os.Getwd()
	}

	defaultNoTunnel := os.Getenv("CODEX_NO_TUNNEL") == "1"

	port := flag.Int("port", defaultPort, "Port to run the bridge on")
	cwd := flag.String("cwd", defaultCwd, "Current working directory for codex app-server")
	noTunnel := flag.Bool("no-tunnel", defaultNoTunnel, "Disable cloudflared tunnel")
	flag.Parse()

	projectName := filepath.Base(*cwd)
	if projectName == "" {
		projectName = "codex"
	}

	translator := bridge.NewTranslator(projectName, *cwd)
	if err := translator.Init(); err != nil {
		log.Fatalf("[codex-ws-bridge] failed to init translator: %v", err)
	}

	if !*noTunnel {
		bridge.PruneAllStaleSessions()
	}

	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			log.Printf("Upgrade error: %v", err)
			return
		}

		translator.AddClient(ws)

		// Heartbeat setup
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		go func() {
			for range ticker.C {
				if err := ws.WriteMessage(websocket.PingMessage, nil); err != nil {
					ws.Close()
					return
				}
			}
		}()

		for {
			var msg bridge.WsBridgeClientMessage
			err := ws.ReadJSON(&msg)
			if err != nil {
				if websocket.IsUnexpectedCloseError(err, websocket.CloseGoingAway, websocket.CloseAbnormalClosure) {
					log.Printf("WS Error: %v", err)
				}
				break
			}
			
			if msg.Type == "ping" {
				ws.WriteJSON(map[string]string{"type": "pong"})
				continue
			}
			
			translator.HandleClientMessage(msg)
		}

		translator.RemoveClient(ws)
		ws.Close()
	})

	server := &http.Server{Addr: ":" + strconv.Itoa(*port)}

	go func() {
		log.Printf("[codex-ws-bridge] listening on 0.0.0.0:%d (cwd: %s)", *port, *cwd)
		if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("Server error: %v", err)
		}
	}()

	var tunnelHandle *bridge.TunnelHandle
	if !*noTunnel {
		tunnelHandle = bridge.StartTunnel(*port, translator.GetSessionId(), projectName)
	}

	stopChan := make(chan os.Signal, 1)
	signal.Notify(stopChan, os.Interrupt, syscall.SIGTERM)
	<-stopChan

	log.Println("[codex-ws-bridge] Shutting down...")
	if tunnelHandle != nil {
		tunnelHandle.Stop()
	}
	translator.Cleanup()
	server.Close()
}
