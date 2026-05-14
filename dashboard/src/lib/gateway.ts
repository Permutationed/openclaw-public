import WebSocket from "ws";
import { env, getOpenclawToken } from "@/lib/env";

/**
 * Thrown when the gateway responds with a JSON-RPC "method not found" style
 * error, so callers can detect and fall back to alternative behavior.
 */
export class RPCMethodNotFoundError extends Error {
  readonly method: string;
  readonly code: number | undefined;

  constructor(method: string, code?: number, message?: string) {
    super(message ?? `RPC method not found: ${method}`);
    this.name = "RPCMethodNotFoundError";
    this.method = method;
    this.code = code;
  }
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  method: string;
  timeout: NodeJS.Timeout;
}

interface Subscriber {
  method: string;
  handler: (event: unknown) => void;
}

interface JSONRPCResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
  method?: string;
  params?: unknown;
}

const RECONNECT_BASE_MS = 1000;
const RECONNECT_CAP_MS = 30000;
const CALL_TIMEOUT_MS = 15000;
// BUG_AUDIT #086: cap inbound WS frames at 1MB to prevent memory exhaustion
// from bad/giant gateway responses before JSON.parse is called.
const MAX_FRAME_BYTES = 1_000_000;

export interface HandleGatewayMessageOpts {
  /**
   * Injectable JSON parser for tests so we can assert it was NOT called
   * on oversized frames. Defaults to JSON.parse.
   */
  jsonParse?: (data: string) => unknown;
  /**
   * Optional callback invoked with the parsed JSONRPCResponse message.
   * In production the OpenClawGateway passes its own handleMessage method here.
   */
  onMessage?: (msg: JSONRPCResponse) => void;
}

/** Minimal WS interface for the message handler — injectable for tests. */
export interface WsLike {
  close(code?: number, reason?: string): void;
}

/**
 * BUG_AUDIT #086: named, extracted WS message handler for testability.
 * Rejects frames over MAX_FRAME_BYTES with close code 1009 (message too big)
 * BEFORE calling JSON.parse.
 */
export function handleGatewayMessage(
  ws: WsLike,
  data: WebSocket.RawData,
  opts: HandleGatewayMessageOpts = {},
): void {
  const jsonParseFn = opts.jsonParse ?? JSON.parse.bind(JSON);
  // Guard: check byte length before converting to string / parsing.
  const buf = data instanceof Buffer ? data : Buffer.from(data as ArrayBuffer);
  if (buf.byteLength > MAX_FRAME_BYTES) {
    console.warn(
      `[gateway] inbound frame too large (${buf.byteLength} bytes > ${MAX_FRAME_BYTES}), closing 1009`,
    );
    try {
      ws.close(1009, "message too large");
    } catch {
      /* ignore */
    }
    return;
  }
  try {
    const msg = jsonParseFn(buf.toString("utf8")) as JSONRPCResponse;
    opts.onMessage?.(msg);
  } catch (err) {
    console.warn("[gateway] failed to parse message:", err);
  }
}
// BUG_AUDIT #126 — handshake budget. Without this, a TCP connect that
// stalls before WebSocket upgrade (DNS hang, SYN drop, mid-upgrade silence)
// leaves connect() awaiting an open/close event that never fires. 15s is
// generous for any real network and matches CALL_TIMEOUT_MS.
const CONNECT_TIMEOUT_MS = 15000;

export class OpenClawGateway {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private subscribers = new Set<Subscriber>();
  private connectingPromise: Promise<void> | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private explicitDisconnect = false;
  private _isConnected = false;
  private readonly url: string;
  /**
   * D#2: when an explicit token is passed at construction we honor it
   * for back-compat (tests, scripts that override). When NOT passed,
   * we resolve the token at every `connect()` so a keychain rotation
   * is picked up without restarting the process. `null` here means
   * "use lazy resolution" — `connect()` calls `getOpenclawToken()`.
   */
  private readonly explicitToken: string | null;
  /**
   * BUG_AUDIT #126 — handshake budget. If neither `open` nor `close`
   * fires within this window, the socket is terminated and `connect()`
   * rejects so callers can recover instead of hanging.
   */
  private readonly connectTimeoutMs: number;

  constructor(
    url: string = env.OPENCLAW_GATEWAY_WS,
    token?: string,
    opts?: { connectTimeoutMs?: number },
  ) {
    this.url = url;
    this.explicitToken = token ?? null;
    this.connectTimeoutMs = opts?.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  }

  /** D#2: resolve current token. Explicit override wins; otherwise lazy. */
  private resolveToken(): string {
    return this.explicitToken ?? getOpenclawToken();
  }

  get isConnected(): boolean {
    return this._isConnected;
  }

  async connect(): Promise<void> {
    if (this._isConnected) return;
    if (this.connectingPromise) return this.connectingPromise;

    this.explicitDisconnect = false;
    // Build the connect promise locally; only assign to `this.connectingPromise`
    // ONCE, and only clear it from the outer `finally` after the await
    // settles. Previously, onError/onClose mutated `this.connectingPromise`
    // from inside the executor, opening a window where a concurrent caller
    // would observe `connectingPromise === null` between the rejection and
    // the outer await's microtask — and start a SECOND in-flight connect.
    // Two simultaneous connects = duplicate WebSockets = duplicate `pending`
    // bookkeeping under the same `id`. The fix: callbacks only flip
    // `_isConnected` and reject the local promise; lifecycle of the
    // connectingPromise sentinel is exclusively the outer await's job.
    //
    // Note: previously the URL also carried `?auth.token=<token>`, which
    // leaked into proxy logs, diagnostics, crash reports, and monitoring
    // output. Header-only auth (Authorization: Bearer ...) is the credential.
    const local = new Promise<void>((resolve, reject) => {
      let settled = false;
      let ws: WebSocket;
      // BUG_AUDIT #126 — handshake watchdog. Started before the WebSocket
      // is constructed; cleared in onOpen / onError / onClose / catch.
      let connectTimer: NodeJS.Timeout | null = null;

      const clearConnectTimer = () => {
        if (connectTimer !== null) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      };

      try {
        // D#2: resolve at connect() time so rotated tokens take effect
        // on the next reconnect without a process restart.
        ws = new WebSocket(this.url, {
          headers: { Authorization: `Bearer ${this.resolveToken()}` },
        });
      } catch (err) {
        reject(err as Error);
        return;
      }

      this.ws = ws;

      // BUG_AUDIT #126 — start the handshake watchdog now so that a hung
      // upgrade (DNS resolves, TCP connects, no upgrade response) is
      // forcibly aborted. `terminate()` triggers the close handler which
      // also cleans up `pending` and schedules reconnect.
      connectTimer = setTimeout(() => {
        connectTimer = null;
        if (settled) return;
        const err = new Error(
          `gateway connect timed out after ${this.connectTimeoutMs}ms`,
        );
        try {
          ws.terminate();
        } catch {
          /* ignore — onClose will fire either way */
        }
        if (!settled) {
          settled = true;
          reject(err);
        }
      }, this.connectTimeoutMs);

      const onOpen = () => {
        clearConnectTimer();
        this._isConnected = true;
        this.reconnectAttempt = 0;
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      const onMessage = (data: WebSocket.RawData) => {
        // BUG_AUDIT #086: enforce frame size limit before parsing.
        handleGatewayMessage(ws, data, {
          onMessage: (msg) => this.handleMessage(msg),
        });
      };

      const onError = (err: Error) => {
        clearConnectTimer();
        console.warn("[gateway] websocket error:", err.message);
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      const onClose = () => {
        clearConnectTimer();
        this._isConnected = false;
        const failErr = new Error("gateway connection closed");
        // if the socket closed BEFORE `open`, the connect()
        // promise was never resolved/rejected and callers awaiting
        // connect() hung forever. Reject the unsettled connect promise
        // here so callers see the failure.
        if (!settled) {
          settled = true;
          reject(failErr);
        }
        for (const [id, pc] of this.pending) {
          clearTimeout(pc.timeout);
          pc.reject(failErr);
          this.pending.delete(id);
        }
        // Reject the in-flight connect promise if onOpen never fired
        // (e.g. close-before-open). The outer await's finally will clear
        // `this.connectingPromise` in due course.
        if (!settled) {
          settled = true;
          reject(failErr);
        }
        if (!this.explicitDisconnect) {
          this.scheduleReconnect();
        }
      };

      ws.on("open", onOpen);
      ws.on("message", onMessage);
      ws.on("error", onError);
      ws.on("close", onClose);
    });

    this.connectingPromise = local;
    try {
      await local;
    } finally {
      // Only the outer await clears the sentinel, exactly once.
      if (this.connectingPromise === local) {
        this.connectingPromise = null;
      }
    }
  }

  disconnect(): void {
    this.explicitDisconnect = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
    this._isConnected = false;
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const delay = Math.min(
      RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempt),
      RECONNECT_CAP_MS,
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((err) => {
        console.warn("[gateway] reconnect failed:", err.message);
      });
    }, delay);
  }

  private handleMessage(msg: JSONRPCResponse): void {
    // Response to an RPC call
    if (msg.id !== undefined && msg.id !== null) {
      const numericId = typeof msg.id === "number" ? msg.id : Number(msg.id);
      // Number("not-a-number") -> NaN; Map.get(NaN) is always undefined,
      // so a non-numeric server-supplied id silently drops the response.
      // Log loudly instead so we can detect server bugs.
      if (!Number.isFinite(numericId)) {
        console.warn(
          `[gateway] received response with non-numeric id ${JSON.stringify(msg.id)} — dropping`,
        );
        return;
      }
      const pc = this.pending.get(numericId);
      if (pc) {
        clearTimeout(pc.timeout);
        this.pending.delete(numericId);
        if (msg.error) {
          const code = msg.error.code;
          const errMsg = msg.error.message ?? "RPC error";
          const lower = errMsg.toLowerCase();
          const looksLikeNotFound =
            code === -32601 ||
            lower.includes("method not found") ||
            lower.includes("unknown method") ||
            lower.includes("no such method");
          if (looksLikeNotFound) {
            pc.reject(new RPCMethodNotFoundError(pc.method, code, errMsg));
          } else {
            const e = new Error(errMsg);
            (e as Error & { code?: number }).code = code;
            pc.reject(e);
          }
        } else {
          pc.resolve(msg.result);
        }
        return;
      }
    }

    // Server-pushed notification (no id, or id we don't track)
    if (msg.method) {
      for (const sub of this.subscribers) {
        if (sub.method === msg.method || sub.method === "*") {
          try {
            sub.handler(msg.params ?? msg);
          } catch (err) {
            console.warn("[gateway] subscriber handler threw:", err);
          }
        }
      }
    }
  }

  /**
   * Send a JSON-RPC request and await the typed response.
   *
   * Pass an optional `validate` predicate to assert the runtime shape of the
   * server's `result` matches `T`. Without it, the cast is unchecked and a
   * server bug (returning `null` for a method whose `T` is `{x: number}`)
   * surfaces as a downstream `null.x` crash with no helpful trace.
   */
  async call<T = unknown>(
    method: string,
    params?: unknown,
    validate?: (x: unknown) => x is T,
  ): Promise<T> {
    if (!this._isConnected) {
      await this.connect();
    }
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error("gateway not connected");
    }
    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method,
      params: params ?? {},
      id,
    });
    return new Promise<T>((resolve, reject) => {
      // Wrap resolve/reject so any path (response, timeout, send-err, close)
      // clears the timeout AND deletes the pending entry exactly once. Belt
      // and suspenders against future edits that forget the cleanup.
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.pending.delete(id);
      };
      const wrappedResolve = (v: unknown) => {
        cleanup();
        if (validate && !validate(v)) {
          reject(
            new Error(
              `gateway.call(${method}) returned a value that failed validation`,
            ),
          );
          return;
        }
        resolve(v as T);
      };
      const wrappedReject = (err: unknown) => {
        cleanup();
        reject(err);
      };
      const timeout = setTimeout(() => {
        wrappedReject(new Error(`RPC timeout for ${method}`));
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: wrappedResolve,
        reject: wrappedReject,
        method,
        timeout,
      });
      ws.send(payload, (err) => {
        if (err) wrappedReject(err);
      });
    });
  }

  subscribe(method: string, handler: (event: unknown) => void): () => void {
    const sub: Subscriber = { method, handler };
    this.subscribers.add(sub);
    return () => {
      this.subscribers.delete(sub);
    };
  }
}

declare global {
  // eslint-disable-next-line no-var
  var __openclawGateway: OpenClawGateway | undefined;
}

export function getGateway(): OpenClawGateway {
  if (!globalThis.__openclawGateway) {
    globalThis.__openclawGateway = new OpenClawGateway();
  }
  return globalThis.__openclawGateway;
}

/**
 * D#2: clear the cached gateway singleton so the next `getGateway()`
 * builds a fresh instance. Use after rotating `OPENCLAW_TOKEN` (env or
 * keychain) when you want the current token applied immediately. The
 * existing instance's lazy `resolveToken()` already picks up the new
 * value on the next reconnect, so this is mostly useful in tests and
 * for forcing a clean reconnect.
 */
export function resetGatewaySingletonForTokenRotation(): void {
  if (globalThis.__openclawGateway) {
    try {
      globalThis.__openclawGateway.disconnect();
    } catch {
      /* ignore — best-effort */
    }
    globalThis.__openclawGateway = undefined;
  }
}

/**
 * Probes the OpenClaw gateway by attempting a TCP connection to its WS port.
 * The full handshake protocol (req/res frames with connect challenge + signed
 * device payloads) is non-trivial; for the dashboard's status-light needs a
 * port-listens probe is enough. Replace this with a real RPC call once the
 * proper handshake is implemented in OpenClawGateway.
 */
export async function gatewayHealth(
  opts: { timeoutMs?: number } = {},
): Promise<{ ok: boolean; pluginCount?: number }> {
  // BUG #42: previously a TCP-only probe so any process listening on the
  // port (e.g. `nc -l 18789`) marked the gateway "healthy" while the real
  // WebSocket gateway was crashing. Do a full WS handshake instead — server
  // accepts it -> alive at the application layer.
  // drop URL-token here too. Header-only auth.
  // Default bumped from 1500ms -> 3000ms to avoid false negatives during
  // gateway cold start on slow links (D-67).
  const envTimeoutRaw = process.env.OPENCLAW_GATEWAY_HEALTH_TIMEOUT_MS;
  const envTimeout = envTimeoutRaw ? Number(envTimeoutRaw) : NaN;
  const timeoutMs =
    opts.timeoutMs ??
    (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 3000);
  const wsUrl = env.OPENCLAW_GATEWAY_WS;
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      resolve({ ok });
    };
    let ws: WebSocket;
    try {
      // env.OPENCLAW_TOKEN snapshots boot-time process.env, but the token
      // may live in the keychain and only resolve via getOpenclawToken().
      // Prefer the lazy lookup so health checks work in keychain-only setups.
      const liveToken = getOpenclawToken() || env.OPENCLAW_TOKEN;
      ws = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${liveToken}` },
      });
    } catch {
      resolve({ ok: false });
      return;
    }
    timer = setTimeout(() => finish(false), timeoutMs);
    ws.once("open", () => finish(true));
    ws.once("error", () => finish(false));
    ws.once("close", () => finish(false));
  });
}
