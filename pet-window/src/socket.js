// One WebSocket to the Python posture server, shared by setup and pet mode.
//
// Keep a single connection for the whole session: the server releases the
// camera and stops tracking when its last client disconnects.

export const SERVER_URL = "ws://127.0.0.1:8765";

// Give up on a connection attempt after this long (the server is local, so a
// healthy one answers in a few ms).
const CONNECT_TIMEOUT_MS = 2000;

// Reconnect backoff while auto-reconnect is on: 1 s, 2 s, 4 s, then every 5 s.
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 5000;

// The first connection of a session may wait for the server to start: up to
// about a minute on the first launch of a new build (macOS scans the new
// files), under 1 s after that. Retry every second for at least this long
// (120 s).
const STARTUP_WINDOW_MS = 120_000;
const STARTUP_RETRY_MS = 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class PostureSocket {
  constructor(url = SERVER_URL) {
    this.url = url;
    this.ws = null;
    this.handlers = new Map(); // message type (or "open" / "close") -> Set of callbacks
    this.pending = null; // Promise of the connection attempt in progress
    this.autoReconnect = false;
    this.retryMs = RETRY_MIN_MS;
    this.retryTimer = null;
    this.startup = null; // Promise of the startup retry loop while it runs
    this.stopped = false; // set by stop(): no more connections this session
  }

  get connected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Subscribe to a server message type, or to "open" / "close". Returns an unsubscribe function. */
  on(type, callback) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type).add(callback);
    return () => this.handlers.get(type).delete(callback);
  }

  emit(type, payload) {
    for (const callback of this.handlers.get(type) ?? []) callback(payload);
  }

  /**
   * Resolves once connected; rejects if the server can't be reached. While
   * waitForServer() is still retrying, this waits for it instead of failing.
   */
  connect() {
    if (this.connected) return Promise.resolve();
    if (this.stopped) return Promise.reject(new Error("Connection stopped"));
    if (this.startup) return this.startup;
    return this.attempt();
  }

  /**
   * First connection of the session: retry every second until connected,
   * or reject once STARTUP_WINDOW_MS has passed (or stop() was called).
   */
  waitForServer() {
    if (this.connected) return Promise.resolve();
    if (this.startup) return this.startup;
    const deadline = Date.now() + STARTUP_WINDOW_MS;
    this.startup = (async () => {
      for (;;) {
        try {
          return await this.attempt();
        } catch (err) {
          if (this.stopped || Date.now() >= deadline) throw err;
          await sleep(STARTUP_RETRY_MS);
        }
      }
    })().finally(() => {
      this.startup = null;
    });
    return this.startup;
  }

  /** Give up for good: close the connection and never reconnect. */
  stop() {
    this.stopped = true;
    this.setAutoReconnect(false);
    this.ws?.close();
  }

  /** One connection attempt. */
  attempt() {
    if (this.connected) return Promise.resolve();
    if (this.pending) return this.pending;

    this.pending = new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      let opened = false;
      // Closing a socket that is still connecting fires onclose, which rejects below.
      const timeout = setTimeout(() => ws.close(), CONNECT_TIMEOUT_MS);

      ws.onopen = () => {
        opened = true;
        clearTimeout(timeout);
        this.pending = null;
        this.retryMs = RETRY_MIN_MS;
        this.emit("open");
        resolve();
      };

      ws.onmessage = (event) => {
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          console.warn("Ignoring non-JSON message from server");
          return;
        }
        if (message && typeof message.type === "string") this.emit(message.type, message);
      };

      // onerror carries no detail and is always followed by onclose, so only onclose is handled.
      ws.onclose = () => {
        clearTimeout(timeout);
        if (this.ws === ws) this.ws = null;
        if (opened) {
          this.emit("close");
        } else {
          this.pending = null;
          reject(new Error(`Could not reach ${this.url}`));
        }
        this.scheduleReconnect();
      };
    });
    return this.pending;
  }

  /** Turn automatic reconnecting on (pet mode) or off. */
  setAutoReconnect(enabled) {
    this.autoReconnect = enabled;
    if (!enabled) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    } else if (!this.connected && !this.pending) {
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (!this.autoReconnect || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      // A failed attempt closes and lands back in scheduleReconnect().
      if (!this.stopped) this.connect().catch(() => {});
    }, this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
  }

  /** Send a JSON message. Returns false if not connected. */
  send(message) {
    if (!this.connected) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }
}
