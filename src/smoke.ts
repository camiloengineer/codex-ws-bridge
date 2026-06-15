import WebSocket from 'ws';

/**
 * Local smoke client: connects to the bridge, sends set_yolo + a prompt, and
 * prints the WsBridge message stream. Exits when the turn returns to idle.
 *
 * Usage: node dist/smoke.js [port] [prompt]
 */
const port = Number(process.argv[2] ?? process.env['PORT'] ?? 25420);
const prompt = process.argv[3] ?? 'Di "hola" en una línea y luego corre `ls` para listar el directorio.';

const ws = new WebSocket(`ws://localhost:${port}`);
let sawResponding = false;

const timeout = setTimeout(() => {
  console.error('\n[smoke] timeout (120s) sin idle final — cerrando');
  ws.close();
  process.exit(1);
}, 120_000);

ws.on('open', () => {
  console.error(`[smoke] conectado a ws://localhost:${port}`);
  ws.send(JSON.stringify({ type: 'set_yolo' }));
  ws.send(JSON.stringify({ type: 'prompt', text: prompt }));
  console.error(`[smoke] prompt enviado: ${prompt}\n`);
});

ws.on('message', (raw: Buffer) => {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(raw.toString()) as Record<string, unknown>;
  } catch {
    return;
  }
  const type = msg['type'];
  switch (type) {
    case 'session_info':
      console.error(`● session_info  sessionId=${String(msg['sessionId'])} project=${String(msg['projectName'])}`);
      break;
    case 'streaming_state':
      console.error(`● streaming_state → ${String(msg['state'])}`);
      if (msg['state'] === 'responding') sawResponding = true;
      if (msg['state'] === 'idle' && sawResponding) {
        console.error('\n[smoke] turno completado (idle). OK ✓');
        clearTimeout(timeout);
        ws.close();
        process.exit(0);
      }
      break;
    case 'agent_content': {
      const text = String(msg['text'] ?? '');
      const streaming = msg['isStreaming'] === true ? '…' : '✓';
      console.error(`● agent_content ${streaming} (${text.length} chars)`);
      break;
    }
    case 'tool_call':
      console.error(
        `● tool_call    [${String(msg['status'])}] ${String(msg['name'])} callId=${String(msg['callId'])}`,
      );
      break;
    case 'thinking':
      console.error(`● thinking     (${String(msg['text'] ?? '').length} chars)`);
      break;
    case 'error':
      console.error(`● error        ${String(msg['text'])}`);
      break;
    case 'info':
      console.error(`● info         ${String(msg['text'])}`);
      break;
    default:
      break;
  }
});

ws.on('error', (err) => {
  console.error(`[smoke] error de conexión: ${err.message}`);
  process.exit(1);
});
