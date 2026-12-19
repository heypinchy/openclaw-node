import { EventEmitter } from "events";
import {
  isValidProtocolMessage,
  type AgentsListResult,
  type AgentWaitResult,
  type SessionDescribeResult,
  type ChatAttachment,
  type ClientRole,
  type ConnectParams,
  type HelloOk,
  type PairingRequiredEvent,
  type ProtocolEvent,
  type ProtocolMessage,
  type ProtocolResponse,
} from "./types";
import {
  loadOrCreateDeviceIdentity,
  buildSignedDevice,
  saveDeviceToken,
  clearDeviceToken,
  type DeviceIdentityData,
} from "./device";

const PAIRING_PREFIX = "pairing required";

/**
 * Parse an OC pairing-required close reason. Format examples:
 *   "pairing required"
 *   "pairing required: scope-upgrade"
 *   "pairing required (requestId: req-abc)"
 *   "pairing required: scope-upgrade (requestId: req-abc)"
 *
 * Source of truth: OC dist/connect-error-details-*.js#buildPairingConnectCloseReason.
 * Returns null if the raw string doesn't start with "pairing required".
 */
export function parsePairingRequiredReason(raw: string): PairingRequiredEvent | null {
  if (!raw.startsWith(PAIRING_PREFIX)) return null;
  const m = raw.match(/^pairing required(?::\s*([^()]+?))?(?:\s*\(requestId:\s*([^)]+)\))?\s*$/);
  if (!m) return { raw };
  const [, reason, requestId] = m;
  return {
    raw,
    reason: reason?.trim() || undefined,
    requestId: requestId?.trim() || undefined,
  };
}

// For runtimes without a built-in WebSocket (Node.js below 22). Loaded with
// import(), because require() does not exist in the ESM build.
const loadWsPackage = async (): Promise<typeof WebSocket> => {
  try {
    // @ts-expect-error -- optional dependency without types
    return (await import("ws")).default;
  } catch {
    throw new Error(
      "No WebSocket implementation found. Use Node.js 22+ or install the `ws` package.",
    );
  }
};

export interface OpenClawClientOptions {
  /** Gateway WebSocket URL (ws:// or wss://) */
  url: string;
  /** Gateway auth token */
  token?: string;
  /** Path to device identity file (default: ~/.openclaw/device-identity.json) */
  deviceIdentityPath?: string;
  /** Connection role (default: "operator") */
  role?: ClientRole;
  /** Requested scopes (default: operator read+write) */
  scopes?: string[];
  /** Capabilities announced to the Gateway, e.g. "tool-events" (default: none) */
  caps?: string[];
  /** Client identifier string */
  clientId?: string;
  /** Client version string */
  clientVersion?: string;
  /** Auto-reconnect on disconnect (default: true) */
  autoReconnect?: boolean;
  /** Base reconnect interval in ms (default: 1000) */
  reconnectIntervalMs?: number;
  /**
   * Longest wait between two reconnect attempts in ms (default: 30000). The
   * wait doubles up to this value, so it is also how late a client can notice
   * that a restarted gateway is back. A lower cap also uses up
   * `maxReconnectAttempts` sooner.
   */
  maxReconnectDelayMs?: number;
  /** Max reconnect attempts (default: 10) */
  maxReconnectAttempts?: number;
  /** Maximum incoming message size in bytes (default: 5 * 1024 * 1024) */
  maxMessageSize?: number;
}

export interface ChatOptions {
  sessionKey?: string;
  agentId?: string;
  attachments?: ChatAttachment[];
  thinking?: string;
  deliver?: boolean;
  channel?: string;
  extraSystemPrompt?: string;
  label?: string;
  timeout?: number;
  /**
   * Explicit provider override forwarded to the Gateway's `agent` RPC.
   *
   * The Gateway resolves the session's model with `resolveSessionModelRef(cfg,
   * entry, undefined)` — `agentId` is hard-coded to `undefined` inside
   * server-methods, so without an override the lookup falls back to the
   * gateway-wide default model. That breaks the vision-capability check for
   * image attachments because the wrong model is consulted. Callers that
   * know which provider/model the agent runs on (e.g. Pinchy with its own
   * agent table) should set both fields so the Gateway sees the real pair.
   */
  provider?: string;
  /** See `provider` — set together with it. */
  model?: string;
  // when provided, yields a userMessagePersisted chunk once the Gateway acknowledges receipt
  clientMessageId?: string;
}

/**
 * A single chunk from a streaming chat response.
 *
 * - `text` — incremental assistant output
 * - `tool_use` / `tool_result` — tool invocation lifecycle
 * - `agent_start` / `agent_end` — per-run lifecycle boundaries (optional, useful for progress UI)
 * - `error` — terminal failure (provider auth/quota, RPC errors, ...)
 * - `done` — end of one assistant turn (multi-turn streams emit several)
 * - `userMessagePersisted` — fired when the Gateway has acknowledged and persisted the user message
 *
 * Every chunk carries the Gateway-correlated `runId` so consumers can route
 * mid-stream events to a server-side run record. The Gateway tags every
 * event payload with `runId` internally; openclaw-node forwards it
 * unchanged. For requests where the Gateway has not yet returned an
 * `accepted` response (e.g. an immediate `res.ok=false` error before any
 * event), the request id is used as the runId (the Gateway uses
 * `runId === requestId` for fresh runs).
 */
export type ChatChunk =
  | { type: "text"; text: string; runId: string }
  | { type: "tool_use"; text: string; runId: string }
  | { type: "tool_result"; text: string; runId: string }
  | { type: "done"; text: string; runId: string }
  | { type: "error"; text: string; runId: string }
  | { type: "agent_start"; text: string; runId: string }
  | { type: "agent_end"; text: string; runId: string }
  | {
      type: "userMessagePersisted";
      clientMessageId: string;
      sessionKey: string | undefined;
      persistedAt: number;
      runId: string;
    };

/**
 * Serialize a tool-result payload into the text carried by a `tool_result`
 * chunk. The Gateway's `phase:"result"` payload is a `toTranscriptToolResult`
 * object whose `content[]` holds the tool's output items; we join the text
 * items so the consumer sees the tool's ACTUAL text output (with literal
 * quotes), not a JSON-escaped envelope. Falls back to the raw string, or a
 * JSON dump for shapes we don't recognize.
 */
export function toolResultText(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (
    payload &&
    typeof payload === "object" &&
    Array.isArray((payload as { content?: unknown }).content)
  ) {
    const items = (payload as { content: unknown[] }).content;
    const texts = items
      .filter(
        (c): c is { type: "text"; text: string } =>
          !!c &&
          typeof c === "object" &&
          (c as { type?: unknown }).type === "text" &&
          typeof (c as { text?: unknown }).text === "string",
      )
      .map((c) => c.text);
    if (texts.length > 0) return texts.join("\n");
  }
  return JSON.stringify(payload ?? "");
}

const PROTOCOL_VERSION = 4;
// `WebSocket.OPEN`, which is not a global on runtimes that need the `ws` package
const WS_OPEN = 1;
const DEFAULT_SCOPES = ["operator.read", "operator.write"];

export class OpenClawClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private options: Required<
    Pick<
      OpenClawClientOptions,
      | "url"
      | "role"
      | "scopes"
      | "autoReconnect"
      | "reconnectIntervalMs"
      | "maxReconnectDelayMs"
      | "maxReconnectAttempts"
      | "maxMessageSize"
    >
  > &
    OpenClawClientOptions;

  private pendingRequests = new Map<
    string,
    { resolve: (value: ProtocolResponse) => void; reject: (error: Error) => void }
  >();

  private _activeChats = new Map<string, () => void>();

  private reconnectAttempts = 0;
  private _isConnected = false;
  private _shouldReconnect = true;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private _availableMethods: string[] = [];
  private deviceIdentity: DeviceIdentityData | null = null;
  private deviceIdentityPath: string | null = null;
  /**
   * Per-connect-attempt bookkeeping. Reset on every connect() call. Lets
   * us tell "connection closed before authentication completed while we
   * were using the persisted deviceToken" apart from a network blip after
   * a successful handshake.
   */
  private currentAttempt: {
    usedPersistedToken: boolean;
    reachedHelloOk: boolean;
  } | null = null;

  constructor(options: OpenClawClientOptions) {
    super();
    this.options = {
      role: "operator",
      scopes: DEFAULT_SCOPES,
      autoReconnect: true,
      reconnectIntervalMs: 1000,
      maxReconnectDelayMs: 30000,
      maxReconnectAttempts: 10,
      maxMessageSize: 5 * 1024 * 1024,
      ...options,
    };

    if (this.options.token && this.options.url.startsWith("ws://")) {
      process.emitWarning(
        "Connecting with authentication token over insecure ws:// transport. " +
          "Use wss:// in production to prevent token interception.",
        "InsecureTransportWarning",
      );
    }

    this.deviceIdentityPath =
      this.options.deviceIdentityPath ||
      `${process.env.HOME || "/tmp"}/.openclaw/device-identity.json`;
    this.deviceIdentity = loadOrCreateDeviceIdentity(this.deviceIdentityPath);
  }

  private persistDeviceTokenIfChanged(deviceToken: string | undefined): void {
    if (!deviceToken || !this.deviceIdentityPath) return;
    if (this.deviceIdentity?.deviceToken === deviceToken) return;
    try {
      saveDeviceToken(this.deviceIdentityPath, deviceToken);
      if (this.deviceIdentity) this.deviceIdentity.deviceToken = deviceToken;
    } catch (err) {
      this.emit("error", err instanceof Error ? err : new Error("Failed to persist deviceToken"));
    }
  }

  /**
   * Called when the WebSocket closes or errors before a hello-ok arrives.
   * If we were using the persisted deviceToken, the gateway has effectively
   * rejected it — clear it so the next reconnect attempt falls back to the
   * bootstrap token (which triggers a re-pair and a fresh deviceToken).
   */
  private handleConnectFailure(rejectConnectPromise?: (err: Error) => void): void {
    const attempt = this.currentAttempt;
    if (!attempt) return;
    if (!attempt.reachedHelloOk && attempt.usedPersistedToken && this.deviceIdentityPath) {
      try {
        clearDeviceToken(this.deviceIdentityPath);
      } catch {
        // Best-effort: next attempt will just retry with the same (stale) token.
      }
      if (this.deviceIdentity) this.deviceIdentity.deviceToken = undefined;
    }
    if (!attempt.reachedHelloOk && rejectConnectPromise) {
      rejectConnectPromise(new Error("WebSocket closed before handshake completed"));
    }
    this.currentAttempt = null;
  }

  /**
   * Reject every in-flight request when the connection is lost. Without this, a
   * request whose response is still pending when the socket closes (e.g. the
   * Gateway restarts mid-`config.apply`) would stall for the full 30 s request
   * timeout instead of failing fast — and across a storm of config pushes those
   * stalls compound, which is how a freshly-created agent's config could fail to
   * reach OpenClaw's runtime within the caller's retry budget
   * (heypinchy/pinchy#464). The message includes "Not connected to OpenClaw
   * Gateway" so callers can recognize a disconnect and retry the moment the
   * Gateway is back. Each pending entry's `reject` clears its own timeout.
   */
  private rejectPendingRequests(reason: string): void {
    if (this.pendingRequests.size === 0) return;
    const error = new Error(`Not connected to OpenClaw Gateway: ${reason}`);
    // Snapshot then clear first, so a reject handler that re-enters can't see a
    // half-drained map.
    const pending = Array.from(this.pendingRequests.values());
    this.pendingRequests.clear();
    for (const entry of pending) entry.reject(error);
  }

  get isConnected(): boolean {
    return this._isConnected;
  }

  /** RPC methods advertised by the Gateway in the hello-ok handshake. */
  get availableMethods(): string[] {
    return this._availableMethods;
  }

  /** Check whether a specific RPC method is available on the connected Gateway. */
  hasMethod(method: string): boolean {
    return this._availableMethods.includes(method);
  }

  /**
   * Connect to the OpenClaw Gateway and complete the handshake.
   */
  async connect(): Promise<HelloOk> {
    this._shouldReconnect = true;
    this.cancelReconnect();
    this.currentAttempt = { usedPersistedToken: false, reachedHelloOk: false };
    const WS = globalThis.WebSocket ?? (await loadWsPackage());

    return new Promise<HelloOk>((resolve, reject) => {
      let ws: WebSocket;
      try {
        ws = new WS(this.options.url) as unknown as WebSocket;
      } catch (err) {
        reject(err);
        return;
      }
      this.ws = ws;
      // After disconnect() and connect() the old socket may end while the new
      // one is in use. Its end must not touch the new connection's state.
      const isSuperseded = () => this.ws !== null && this.ws !== ws;

      let opened = false;
      const onOpen = () => {
        // The challenge event follows; it triggers the connect request.
        opened = true;
      };

      const onMessage = (event: MessageEvent | { data: string }) => {
        const data =
          typeof event === "object" && "data" in event ? String(event.data) : String(event);
        if (data.length > this.options.maxMessageSize) {
          this.emit(
            "error",
            new Error(
              `Message size ${data.length} exceeds limit of ${this.options.maxMessageSize} bytes`,
            ),
          );
          return;
        }
        try {
          const parsed: unknown = JSON.parse(data);
          if (!isValidProtocolMessage(parsed)) {
            this.emit(
              "error",
              new Error(
                `Invalid protocol message: unexpected type "${(parsed as Record<string, unknown>)?.type}"`,
              ),
            );
            return;
          }
          this.handleMessage(parsed, resolve);
        } catch {
          // Ignore unparseable messages
        }
      };

      // Runtimes differ in what they fire when a connection fails or is cut:
      // only "error" or only "close" (Node 22), or "error" and then "close"
      // (Node 24, `ws`). Either way the connection has ended once.
      let ended = false;

      const onError = (err: Event | Error) => {
        // A connection that breaks once it is open is reported by its "close".
        if (ended || opened) return;
        ended = true;
        const error = err instanceof Error ? err : new Error("WebSocket connection failed");
        reject(error);
        if (isSuperseded()) return;
        try {
          this.emit("error", error);
        } finally {
          // Runs even if a listener throws, or there is none. No "close" may
          // follow (Node 22), so reconnect and reject in-flight requests here;
          // the latter would otherwise stall to the 30 s timeout.
          this._isConnected = false;
          this.rejectPendingRequests("connection error");
          this.handleConnectFailure();
          this.maybeReconnect();
        }
      };

      const onClose = (event?: { code?: number; reason?: string }) => {
        if (ended) return;
        ended = true;
        if (isSuperseded()) {
          reject(new Error("WebSocket closed before handshake completed"));
          return;
        }
        this._isConnected = false;
        // Fail in-flight requests immediately rather than letting them stall to
        // the 30 s request timeout — the caller's reconnect/retry logic recovers
        // far faster (see rejectPendingRequests).
        this.rejectPendingRequests("connection closed");
        // OC 4.29+: gateway closes with code 1008 + "pairing required: …" when a non-loopback
        // peer needs operator-side approval. Surface as a typed event so consumers can drive
        // an external approval flow (e.g. via `openclaw devices approve <requestId>` from inside
        // the gateway container) or at minimum log the requestId for diagnostics.
        if (event?.code === 1008 && typeof event.reason === "string") {
          const parsed = parsePairingRequiredReason(event.reason);
          if (parsed) this.emit("pairingRequired", parsed);
        }
        this.emit("disconnected", { reason: "closed" });
        this.handleConnectFailure(reject);
        this.maybeReconnect();
      };

      ws.addEventListener("open", onOpen);
      ws.addEventListener("message", onMessage as never);
      ws.addEventListener("error", onError as never);
      ws.addEventListener("close", onClose);
    });
  }

  /**
   * Gracefully disconnect from the Gateway.
   */
  async disconnect(): Promise<void> {
    this._shouldReconnect = false;
    this.cancelReconnect();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this._isConnected = false;
    this.rejectPendingRequests("disconnected");
  }

  /**
   * Send a chat message and return an async iterator of response chunks.
   */
  async *chat(message: string, options?: ChatOptions): AsyncGenerator<ChatChunk> {
    const id = this.generateId();

    this.send({
      type: "req",
      id,
      method: "agent",
      params: {
        message,
        sessionKey: options?.sessionKey,
        agentId: options?.agentId,
        ...(options?.attachments && { attachments: options.attachments }),
        ...(options?.thinking !== undefined && { thinking: options.thinking }),
        ...(options?.deliver !== undefined && { deliver: options.deliver }),
        ...(options?.channel !== undefined && { channel: options.channel }),
        ...(options?.extraSystemPrompt !== undefined && {
          extraSystemPrompt: options.extraSystemPrompt,
        }),
        ...(options?.label !== undefined && { label: options.label }),
        ...(options?.timeout !== undefined && { timeout: options.timeout }),
        ...(options?.provider !== undefined && { provider: options.provider }),
        ...(options?.model !== undefined && { model: options.model }),
        idempotencyKey: id,
      },
    });

    const abortKey = options?.sessionKey || id;
    const onAccepted =
      options?.clientMessageId != null
        ? (runId: string): ChatChunk => ({
            type: "userMessagePersisted",
            clientMessageId: options.clientMessageId!,
            sessionKey: options.sessionKey,
            persistedAt: Date.now(),
            runId,
          })
        : undefined;

    yield* this._streamAgentRequest(id, abortKey, onAccepted);
  }

  // shared streaming machinery for chat()
  private async *_streamAgentRequest(
    requestId: string,
    abortKey: string,
    onAccepted?: (runId: string) => ChatChunk,
  ): AsyncGenerator<ChatChunk> {
    // Collect streaming chunks until done.
    // OpenClaw sends cumulative text in "agent" events (stream: "assistant"),
    // so we track the previous length and yield only the new portion.
    const chunks: ChatChunk[] = [];
    let done = false;
    let resolveChunk: (() => void) | null = null;
    let cumulativeLength = 0;
    let errorEmitted = false;
    // Latest runId observed on the wire. Defaults to requestId because the
    // Gateway uses `runId === requestId` for fresh runs — this ensures the
    // terminal `done` chunk has a usable runId even if no event ever
    // arrived (immediate ok/abort).
    let lastRunId: string = requestId;

    // Register in _activeChats so chatAbort() can terminate this generator
    this._activeChats.set(abortKey, () => {
      done = true;
      resolveChunk?.();
    });

    const onMessage = (msg: ProtocolMessage) => {
      if (msg.type === "event") {
        const event = msg as ProtocolEvent;
        if (
          event.event === "agent" &&
          event.payload &&
          (event.payload as Record<string, unknown>).runId === requestId
        ) {
          const payload = event.payload as Record<string, unknown>;
          const stream = payload.stream as string | undefined;
          const data = payload.data as Record<string, unknown> | undefined;
          // Forward the Gateway-tagged runId on every chunk so consumers
          // (e.g. Pinchy's ActiveRuns map) can correlate events to a
          // server-side run record across a disconnect+reconnect. The guard
          // above already verified `payload.runId === requestId`, so this
          // is just a typed extraction.
          const runId = payload.runId as string;
          lastRunId = runId;

          if (stream === "assistant") {
            const delta = data?.delta as string | undefined;
            const text = data?.text as string | undefined;
            if (typeof delta === "string") {
              // Preferred path: OpenClaw emits the just-added slice in
              // `delta`. Use it directly — unambiguous across turns.
              if (delta.length > 0) {
                // Turn-boundary detection: OpenClaw's visibleTextAccumulator
                // restarts at 0 for each new assistant turn (e.g. after a
                // tool round-trip). The first event of a new turn therefore
                // has delta === text. We only treat that as a boundary if
                // we've already seen content from a previous turn
                // (cumulativeLength > 0), otherwise the very first chunk
                // of the whole stream would be flagged as a boundary too.
                if (delta === text && cumulativeLength > 0) {
                  chunks.push({ type: "done", text: "", runId });
                }
                // Newer Gateways send `text` only on the first frame of an
                // assistant item, so count the deltas in between.
                cumulativeLength = text?.length ?? cumulativeLength + delta.length;
                chunks.push({ type: "text", text: delta, runId });
                resolveChunk?.();
              }
            } else if (text !== undefined) {
              // Backwards-compat path for OpenClaw releases that only emit
              // `text` (cumulative within a turn). A new turn restarts the
              // counter at 0 — when we see the length drop below our
              // watermark, treat that as a turn boundary (this path is
              // relevant when no tool event sat between the two turns).
              if (text.length < cumulativeLength) {
                chunks.push({ type: "done", text: "", runId });
                cumulativeLength = 0;
              }
              if (text.length > cumulativeLength) {
                const newText = text.slice(cumulativeLength);
                cumulativeLength = text.length;
                chunks.push({ type: "text", text: newText, runId });
                resolveChunk?.();
              }
            }
          } else if (stream === "tool") {
            const phase = data?.phase as string | undefined;
            // The Gateway names the tool in `name`; older releases used `tool`.
            const toolName = (data?.tool as string) ?? (data?.name as string) ?? "unknown";

            if (phase === "start") {
              chunks.push({ type: "tool_use", text: toolName, runId });
              resolveChunk?.();
            } else if (phase === "end" || phase === "result") {
              // A tool result. The current Gateway emits `phase:"result"` with a
              // `result` object (`toTranscriptToolResult`, whose `content[].text`
              // holds the tool's text output); older releases emitted
              // `phase:"end"` with `output`. Support BOTH — without the `result`
              // case the tool result never reaches consumers at all (the
              // `end`/`output` shape is not what the current Gateway sends), so
              // e.g. a marker a plugin writes into its output would be lost.
              const payload = phase === "result" ? data?.result : data?.output;
              const outputText = toolResultText(payload);
              chunks.push({ type: "tool_result", text: `${toolName}: ${outputText}`, runId });
              // A completed tool call ends the current assistant turn. Only
              // emit the turn-boundary marker if we've actually seen
              // assistant text in this turn (cumulativeLength > 0) — back-
              // to-back tool calls without intervening text should not
              // produce spurious boundaries. Then reset the watermark so
              // the legacy `text`-only path correctly tracks the next turn.
              if (cumulativeLength > 0) {
                chunks.push({ type: "done", text: "", runId });
                cumulativeLength = 0;
              }
              resolveChunk?.();
            }
          } else if (stream === "lifecycle") {
            const phase = data?.phase as string | undefined;
            if (phase === "start") {
              chunks.push({ type: "agent_start", text: "", runId });
              resolveChunk?.();
            } else if (phase === "end") {
              chunks.push({ type: "agent_end", text: "", runId });
              resolveChunk?.();
            } else if (phase === "error") {
              const rawError = data?.error;
              const errorText =
                typeof rawError === "string" && rawError.trim() ? rawError : "LLM request failed.";
              if (!errorEmitted) {
                errorEmitted = true;
                chunks.push({ type: "error", text: errorText, runId });
                resolveChunk?.();
              }
            }
            // Unknown phases silently ignored — forward-compatible with future
            // OpenClaw additions (e.g. "compaction", "retry").
          }
        }
      }
      if (msg.type === "res" && (msg as ProtocolResponse).id === requestId) {
        const res = msg as ProtocolResponse;
        const payload = res.payload as Record<string, unknown> | undefined;
        // The Gateway uses `runId === requestId` for fresh runs; if the
        // payload tags a runId we forward it verbatim, otherwise we fall
        // back to the requestId so error chunks fired before any event
        // (e.g. immediate res.ok=false) still carry a usable id.
        const runId = (payload?.runId as string | undefined) ?? requestId;
        lastRunId = runId;
        // "accepted" means the Gateway has received and persisted the user
        // message in the session. Emit a userMessagePersisted chunk so
        // callers can transition a message from "sending" to "sent" state.
        if (payload?.status === "accepted") {
          if (onAccepted) {
            chunks.push(onAccepted(runId));
            resolveChunk?.();
          }
          return;
        }
        // Propagate error responses as error chunks
        if (!res.ok && res.error?.message && !errorEmitted) {
          errorEmitted = true;
          chunks.push({ type: "error", text: res.error.message, runId });
        }
        done = true;
        resolveChunk?.();
      }
    };

    this.on("_raw", onMessage);

    try {
      while (!done) {
        if (chunks.length > 0) {
          yield chunks.shift()!;
        } else {
          await new Promise<void>((r) => {
            resolveChunk = r;
          });
        }
      }
      // Yield remaining chunks
      while (chunks.length > 0) {
        yield chunks.shift()!;
      }
      yield { type: "done", text: "", runId: lastRunId };
    } finally {
      this.off("_raw", onMessage);
      this._activeChats.delete(abortKey);
    }
  }

  /**
   * Send a chat message and return the complete response.
   */
  async chatSync(message: string, options?: ChatOptions): Promise<string> {
    let result = "";
    for await (const chunk of this.chat(message, options)) {
      if (chunk.type === "text") {
        result += chunk.text;
      }
    }
    return result;
  }

  /**
   * Abort a running chat in the given session.
   */
  async chatAbort(
    sessionKey: string,
    runId?: string,
  ): Promise<Record<string, unknown> | undefined> {
    // Terminate the local generator immediately so it doesn't hang
    this._activeChats.get(sessionKey)?.();

    const params: Record<string, unknown> = { sessionKey };
    if (runId !== undefined) {
      params.runId = runId;
    }
    const res = await this.request("chat.abort", params);
    return res.payload;
  }

  /**
   * Check the health of the Gateway connection.
   * Uses a 5-second timeout (shorter than the default 30s for requests).
   */
  async health(): Promise<Record<string, unknown>> {
    const id = this.generateId();
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error("Health check timed out"));
      }, 5000);
      this.pendingRequests.set(id, {
        resolve: (res) => {
          clearTimeout(timeout);
          resolve(res.payload as Record<string, unknown>);
        },
        reject: (err) => {
          clearTimeout(timeout);
          reject(err);
        },
      });
      this.send({ type: "req", id, method: "health", params: {} });
    });
  }

  /**
   * Session management helpers.
   */
  readonly sessions = {
    list: async (options?: { limit?: number; kinds?: string[] }) => {
      const res = await this.request("sessions.list", options || {});
      return res.payload;
    },
    history: async (sessionKey: string, options?: { limit?: number }) => {
      const res = await this.request("chat.history", {
        sessionKey,
        ...options,
      });
      return res.payload;
    },
    send: async (sessionKey: string, message: string) => {
      const res = await this.request("chat.send", {
        sessionKey,
        message,
      });
      return res.payload;
    },
    delete: async (key: string, options?: { deleteTranscript?: boolean }) => {
      const res = await this.request("sessions.delete", {
        key,
        ...options,
      });
      return res.payload;
    },
    reset: async (key: string, options?: { reason?: "new" | "reset" }) => {
      const res = await this.request("sessions.reset", {
        key,
        ...options,
      });
      return res.payload;
    },
    compact: async (key: string, options?: { maxLines?: number }) => {
      const res = await this.request("sessions.compact", {
        key,
        ...options,
      });
      return res.payload;
    },
    describe: async (key: string, opts?: { agentId?: string }): Promise<SessionDescribeResult> => {
      const res = await this.request("sessions.describe", {
        key,
        ...(opts?.agentId !== undefined && { agentId: opts.agentId }),
      });
      return res.payload as unknown as SessionDescribeResult;
    },
    /**
     * Subscribe to a session's live event stream via `sessions.messages.subscribe`.
     *
     * The Gateway then pushes every event for this session to this connection —
     * such as word-for-word assistant deltas (`event: "agent"`), transcript
     * snapshots (`event: "session.message"`), tool events, and lifecycle/state
     * changes — regardless of which connection triggered the run. `handler` is
     * invoked with each `ProtocolEvent` whose `payload.sessionKey` matches the
     * subscribed session (the caller-supplied key OR the canonical key the
     * Gateway echoes in the subscribe response — so canonicalization can't
     * silently drop events).
     *
     * The listener is registered before the subscribe request is sent, so no
     * event is missed in the subscribe window. The subscription does NOT survive
     * a reconnect (the Gateway drops it when the socket closes) — re-subscribe on
     * the client's `connected` event if you need it to persist. Call the returned
     * `unsubscribe()` to stop; it always removes the local listener and makes a
     * best-effort unsubscribe RPC (it never throws, so teardown is safe even when
     * the socket is already closed).
     */
    subscribeMessages: async (
      key: string,
      handler: (event: ProtocolEvent) => void,
      opts?: { agentId?: string },
    ): Promise<{ unsubscribe: () => Promise<void> }> => {
      // Match both the caller-supplied key and the Gateway's canonical key
      // (added once the subscribe response arrives) so a canonicalized
      // `sessionKey` on pushed events is still delivered.
      const matchKeys = new Set<string>([key]);
      const listener = (event: ProtocolEvent) => {
        const sessionKey = (event.payload as { sessionKey?: string } | undefined)?.sessionKey;
        if (sessionKey !== undefined && matchKeys.has(sessionKey)) handler(event);
      };
      this.on("event", listener);
      const params = {
        key,
        ...(opts?.agentId !== undefined && { agentId: opts.agentId }),
      };
      let res: ProtocolResponse;
      try {
        res = await this.request("sessions.messages.subscribe", params);
      } catch (err) {
        this.off("event", listener);
        throw err;
      }
      const canonicalKey = (res.payload as { key?: string } | undefined)?.key;
      if (typeof canonicalKey === "string") matchKeys.add(canonicalKey);
      return {
        unsubscribe: async () => {
          this.off("event", listener);
          // Best-effort: the local listener is already gone, so a closed socket
          // (e.g. during teardown) must not turn cleanup into a thrown error.
          try {
            await this.request("sessions.messages.unsubscribe", params);
          } catch {
            // ignore — nothing left to clean up locally
          }
        },
      };
    },
  };

  /**
   * Agent helpers.
   *
   * - `list()` — list agents from the Gateway's **runtime** config.
   *
   * `agents.list` is backed by the same runtime view (`getRuntimeConfig()`)
   * that the Gateway's chat-dispatch handler checks before accepting a message,
   * so it is the authoritative readiness signal: if an agent id appears here, a
   * `chat`/`agent` dispatch for that id will not be rejected with
   * "unknown agent id". This is distinct from `config.get()`, which reads the
   * config FILE and can lead the applied runtime by seconds-to-minutes while a
   * write propagates.
   */
  readonly agents = {
    list: async (): Promise<AgentsListResult> => {
      const res = await this.request("agents.list", {});
      return res.payload as unknown as AgentsListResult;
    },
  };

  /**
   * Configuration management helpers.
   *
   * - `get()` — fetch the current config and its hash
   * - `patch(raw, baseHash)` — apply a JSON merge patch (objects merge, `null` deletes, arrays replace)
   * - `apply(raw)` — replace the full config
   *
   * Both `patch` and `apply` support optimistic locking via `baseHash`.
   */
  readonly config = {
    get: async () => {
      const res = await this.request("config.get", {});
      return res.payload as Record<string, unknown>;
    },
    patch: async (
      raw: string,
      baseHash: string,
      options?: { sessionKey?: string; note?: string; restartDelayMs?: number },
    ) => {
      const res = await this.request("config.patch", {
        raw,
        baseHash,
        ...options,
      });
      return res.payload;
    },
    apply: async (
      raw: string,
      baseHash?: string,
      options?: { sessionKey?: string; note?: string; restartDelayMs?: number },
    ) => {
      const res = await this.request("config.apply", {
        raw,
        ...(baseHash && { baseHash }),
        ...options,
      });
      return res.payload;
    },
  };

  /**
   * Channel status helpers.
   */
  readonly channels = {
    status: async (): Promise<Record<string, unknown> | undefined> => {
      const res = await this.request("channels.status", {});
      return res.payload;
    },
  };

  /**
   * Channel pairing helpers.
   *
   * Note: These RPC method names are inferred from the CLI behavior.
   * If the Gateway doesn't expose them, use hasMethod() to check availability
   * before calling, and fall back to CLI calls if needed.
   */
  readonly pairing = {
    list: async (channel: string): Promise<Record<string, unknown> | undefined> => {
      const res = await this.request("pairing.list", { channel });
      return res.payload;
    },
    approve: async (
      channel: string,
      code: string,
    ): Promise<Record<string, unknown> | undefined> => {
      const res = await this.request("pairing.approve", { channel, code });
      return res.payload;
    },
  };

  /**
   * Wait for a run to reach a terminal state via the `agent.wait` RPC.
   *
   * This is the Gateway's authoritative run-liveness oracle: given a `runId` it
   * long-polls and returns the run's current or terminal state. While the run
   * is still going the result has `status: "pending"`; once it ends the result
   * has `status: "ok"` with `endedAt` and `stopReason` set. If the poll window
   * elapses first the result has `status: "timeout"`.
   *
   * @param runId - The run to wait on.
   * @param opts.timeoutMs - How long the Gateway should long-poll before
   *   returning a "timeout" result. Omit to use the Gateway default.
   */
  async agentWait(runId: string, opts?: { timeoutMs?: number }): Promise<AgentWaitResult> {
    const res = await this.request("agent.wait", {
      runId,
      ...(opts?.timeoutMs !== undefined && { timeoutMs: opts.timeoutMs }),
    });
    return res.payload as unknown as AgentWaitResult;
  }

  /**
   * Send a raw protocol request and wait for the response.
   */
  async request(method: string, params: Record<string, unknown> = {}): Promise<ProtocolResponse> {
    const id = this.generateId();

    return new Promise<ProtocolResponse>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`Request ${method} timed out`));
      }, 30000);

      this.pendingRequests.set(id, {
        resolve: (res) => {
          clearTimeout(timeout);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timeout);
          reject(err);
        },
      });

      this.send({ type: "req", id, method, params });
    });
  }

  // --- Internal ---

  private handleMessage(msg: ProtocolMessage, connectResolve?: (value: HelloOk) => void): void {
    this.emit("_raw", msg);

    if (msg.type === "event") {
      const event = msg as ProtocolEvent;

      // Handle connect challenge
      if (event.event === "connect.challenge" && event.payload) {
        this.sendConnectRequest(event.payload as { nonce: string; ts: number });
        return;
      }

      this.emit("event", event);
      this.emit("protocol:event", event);
      return;
    }

    if (msg.type === "res") {
      const res = msg as ProtocolResponse;

      // Handle connect response
      if (res.ok && res.payload && (res.payload as unknown as HelloOk).type === "hello-ok") {
        this._isConnected = true;
        this.reconnectAttempts = 0;
        if (this.currentAttempt) this.currentAttempt.reachedHelloOk = true;
        const helloOk = res.payload as unknown as HelloOk;
        this._availableMethods = helloOk.features?.methods ?? [];
        this.persistDeviceTokenIfChanged(helloOk.auth?.deviceToken);
        this.emit("connected", helloOk);
        connectResolve?.(helloOk);
        return;
      }

      // Handle pending request responses
      const pending = this.pendingRequests.get(res.id);
      if (pending) {
        this.pendingRequests.delete(res.id);
        if (res.ok) {
          pending.resolve(res);
        } else {
          pending.reject(new Error(res.error?.message || `Request failed: ${res.id}`));
        }
      }

      this.emit("protocol:response", res);
    }
  }

  private sendConnectRequest(challenge: { nonce: string; ts: number }): void {
    const clientId = this.options.clientId || "gateway-client";
    const role = this.options.role || "operator";
    const scopes = this.options.scopes || DEFAULT_SCOPES;

    // Prefer the persisted per-device token (issued by the Gateway on a
    // previous successful connect) over the bootstrap token. The Gateway
    // rejects the bootstrap token for already-paired devices.
    const persistedToken = this.deviceIdentity?.deviceToken;
    const connectToken = persistedToken || this.options.token;
    if (this.currentAttempt) {
      this.currentAttempt.usedPersistedToken = Boolean(persistedToken);
    }

    const device = this.deviceIdentity
      ? buildSignedDevice({
          identity: this.deviceIdentity,
          nonce: challenge.nonce,
          clientId,
          clientMode: "backend",
          role,
          scopes,
          token: connectToken,
        })
      : undefined;

    const params: ConnectParams = {
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: {
        id: clientId,
        version: this.options.clientVersion || "0.3.0",
        platform: process.platform,
        mode: "backend",
      },
      role,
      scopes,
      caps: this.options.caps ?? [],
      commands: [],
      permissions: {},
      auth: {
        token: connectToken,
      },
      locale: Intl.DateTimeFormat().resolvedOptions().locale || "en-US",
      userAgent: `openclaw-node/0.2.1`,
      ...(device && { device }),
    };

    this.send({
      type: "req",
      id: this.generateId(),
      method: "connect",
      params: params as unknown as Record<string, unknown>,
    });
  }

  private send(msg: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WS_OPEN) {
      throw new Error("Not connected to OpenClaw Gateway");
    }
    this.ws.send(JSON.stringify(msg));
  }

  private generateId(): string {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  private maybeReconnect(): void {
    if (!this._shouldReconnect || !this.options.autoReconnect) return;
    if (this.reconnectAttempts >= this.options.maxReconnectAttempts) {
      this.emit("error", new Error("Max reconnect attempts reached"));
      return;
    }

    const delay = Math.min(
      this.options.reconnectIntervalMs * Math.pow(2, this.reconnectAttempts),
      this.options.maxReconnectDelayMs,
    );
    this.reconnectAttempts++;

    this.cancelReconnect();
    this.reconnectTimer = setTimeout(() => {
      this.connect().catch((err) => {
        this.emit("error", err);
      });
    }, delay);
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }
}
