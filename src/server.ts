// HTTP + SSE server. Uses node:http so it runs inside opencode (Bun) and under plain Node (mock/dev).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { BusEvent, Store } from "./store.ts";
import type { ControlRequest, Op } from "./types.ts";

export type Controller = (req: ControlRequest) => Promise<void>;

/** A callback endpoint owned by another plugin process on this machine. */
export interface Forwarder {
  id: string;
  port: number;
  token: string;
}

export interface HubOptions {
  port: number;
  host: string;
  token?: string;
  /** extra host names accepted without a token (e.g. a Tailscale MagicDNS name) */
  allowedHosts?: string[];
  html: string;
  js: string;
  onForward?: (owner: Forwarder, sessions: string[]) => void;
}

/** header the plugin sends when forwarding events; a custom header forces a CORS preflight in browsers */
export const INGEST_HEADER = "x-pixel-office";

/** identifies the answering server, so forwarding processes notice when another one took over the port */
export const HUB_HEADER = "x-pixel-office-hub";

const COOKIE = "po_token";
export const MAX_BODY = 5 * 1024 * 1024;
/** unsent bytes after which a stalled browser is dropped; it reconnects and gets a fresh snapshot */
const MAX_CLIENT_BACKLOG = 32 * 1024 * 1024;

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "font-src 'self' data:; img-src 'self' data:; connect-src 'self'";

const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** Host header without the port, lower-cased; keeps IPv6 brackets */
export function hostName(header: string | undefined): string {
  const h = (header ?? "").trim().toLowerCase();
  if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1);
  return h.replace(/:\d+$/, "");
}

/**
 * Without a token every route is limited to hosts a DNS-rebinding page cannot pose as: loopback names,
 * IP literals (a rebinding page always sends its own domain) and names listed in allowedHosts.
 */
export function hostAllowed(header: string | undefined, opts: Pick<HubOptions, "token" | "allowedHosts">): boolean {
  if (opts.token) return true;
  const host = hostName(header);
  if (!host) return false;
  if (LOOPBACK_NAMES.has(host) || IPV4.test(host) || (host.startsWith("[") && host.endsWith("]"))) return true;
  return (opts.allowedHosts ?? []).some((h) => h.toLowerCase() === host);
}

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function readCookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k !== name) continue;
    try {
      return decodeURIComponent(v.join("="));
    } catch {
      return; // malformed value: same as no cookie
    }
  }
}

function parseJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const isLoopback = (addr?: string) => !!addr && (addr === "::1" || addr.startsWith("127.") || addr === "::ffff:127.0.0.1");

function isControl(body: any): body is ControlRequest {
  return !!body && typeof body.sessionID === "string" && !!body.sessionID &&
    (body.action === "interrupt" || (body.action === "permission" && typeof body.requestID === "string" &&
      ["once", "always", "reject"].includes(body.decision)));
}

function isForwarder(value: any): value is Forwarder {
  return !!value && typeof value.id === "string" && value.id.length <= 128 &&
    Number.isInteger(value.port) && value.port > 0 && value.port < 65536 &&
    typeof value.token === "string" && /^[a-f0-9]{64}$/.test(value.token);
}

/** Private reverse channel. No browser nonce or public UI is exposed here. */
export class ControlRelay {
  private server?: Server;
  private controller: Controller;
  private token = randomBytes(32).toString("hex");
  private id = randomBytes(16).toString("hex");

  constructor(controller: Controller) {
    this.controller = controller;
  }

  async listen(): Promise<Forwarder> {
    const server = createServer((req, res) => {
      const reply = (code: number, body = "") => {
        res.writeHead(code, { ...SECURITY_HEADERS, "content-type": "text/plain", "cache-control": "no-store" });
        res.end(body);
      };
      void (async () => {
        const bearer = req.headers.authorization?.replace(/^Bearer\s+/i, "") ?? "";
        if (!isLoopback(req.socket.remoteAddress) || !safeEqual(bearer, this.token)) return reply(401, "unauthorized");
        if (req.headers[INGEST_HEADER] !== "control") return reply(403, "missing control header");
        if (req.method !== "POST" || req.url !== "/") return reply(405);
        let body: unknown;
        try { body = JSON.parse(await readBody(req)); } catch { return reply(400, "bad request"); }
        if (!isControl(body)) return reply(400, "bad request");
        try {
          await this.controller(body);
          reply(200);
        } catch (err) {
          reply(502, String(err));
        }
      })().catch(() => { if (!res.headersSent) reply(500); else res.end(); });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    this.server = server;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("relay has no port");
    return { id: this.id, token: this.token, port: address.port };
  }

  async close() {
    const server = this.server;
    this.server = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}

export class Hub {
  readonly store: Store;
  private opts: HubOptions;
  private clients = new Set<ServerResponse>();
  private server?: Server;
  private timers: ReturnType<typeof setInterval>[] = [];
  /** per-process secret embedded in the page; control requests must echo it (blocks cross-site POSTs) */
  private nonce = randomBytes(16).toString("hex");
  private id = randomBytes(8).toString("hex");
  private controller?: Controller;

  constructor(store: Store, opts: HubOptions) {
    this.store = store;
    this.opts = opts;
  }

  setController(c: Controller | undefined) {
    this.controller = c;
  }

  /**
   * Writes from the UI (permission replies, stop) are allowed with a token, or without one only when
   * the server listens on loopback and the request names a loopback host (no DNS rebinding).
   */
  private controlAllowed(req: IncomingMessage): { ok: boolean; reason?: string } {
    if (!this.controller) return { ok: false, reason: "host API has no controls" };
    if (this.opts.token) return { ok: true };
    const loopbackBind = this.opts.host === "127.0.0.1" || this.opts.host === "localhost" || this.opts.host === "::1";
    if (!loopbackBind) return { ok: false, reason: "set PIXEL_OFFICE_TOKEN to control over the network" };
    if (!LOOPBACK_NAMES.has(hostName(req.headers.host))) return { ok: false, reason: "localhost only" };
    return { ok: true };
  }

  get clientCount() {
    return this.clients.size;
  }

  get port() {
    const address = this.server?.address();
    return address && typeof address !== "string" ? address.port : this.opts.port;
  }

  ingest(ev: BusEvent) {
    this.broadcast(this.store.apply(ev));
  }

  broadcast(ops: Op[]) {
    if (!ops.length || !this.clients.size) return;
    this.write(`event: ops\ndata: ${JSON.stringify(ops)}\n\n`);
  }

  private write(msg: string) {
    for (const c of this.clients) {
      if (c.writableLength > MAX_CLIENT_BACKLOG) {
        this.clients.delete(c);
        c.destroy();
      } else c.write(msg);
    }
  }

  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        this.handle(req, res).catch(() => {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
      });
      server.once("error", reject);
      server.listen(this.opts.port, this.opts.host, () => {
        server.off("error", reject);
        server.on("error", () => {});
        this.server = server;
        this.timers.push(
          setInterval(() => this.broadcast(this.store.tick()), 250),
          setInterval(() => this.write(": ping\n\n"), 15_000),
        );
        for (const t of this.timers) (t as { unref?: () => void }).unref?.();
        resolve();
      });
    });
  }

  async close() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const c of this.clients) c.end();
    this.clients.clear();
    const s = this.server;
    this.server = undefined;
    if (!s) return;
    const closed = new Promise<void>((r) => s.close(() => r()));
    // browsers keep spare connections open that never sent a request; close() alone would wait for them
    s.closeAllConnections();
    await closed;
  }

  private authorized(req: IncomingMessage, url: URL): boolean {
    const token = this.opts.token;
    if (!token) return true;
    const bearer = req.headers.authorization?.replace(/^Bearer\s+/i, "");
    const given = url.searchParams.get("token") ?? bearer ?? readCookie(req, COOKIE);
    return !!given && safeEqual(given, token);
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (!hostAllowed(req.headers.host, this.opts)) {
      return this.send(res, 421, "text/plain; charset=utf-8", "Host not allowed – set a token or add the name to allowedHosts.");
    }

    if (path === "/api/control" && req.method === "POST") {
      if (!this.authorized(req, url)) return this.send(res, 401, "text/plain", "unauthorized");
      const nonce = req.headers["x-po-nonce"];
      if (typeof nonce !== "string" || !safeEqual(nonce, this.nonce)) return this.send(res, 403, "text/plain", "bad nonce");
      const allowed = this.controlAllowed(req);
      if (!allowed.ok) return this.send(res, 403, "text/plain", allowed.reason ?? "forbidden");
      const body = parseJson(await readBody(req));
      if (!isControl(body)) {
        return this.send(res, 400, "text/plain", "bad request");
      }
      try {
        await this.controller!(body);
        return this.send(res, 200, "application/json", JSON.stringify({ ok: true }));
      } catch (err) {
        return this.send(res, 502, "application/json", JSON.stringify({ ok: false, error: String(err) }));
      }
    }

    if (path === "/api/ingest" && req.method === "POST") {
      // without a token, only same-host opencode processes may push events
      const ok = this.opts.token ? this.authorized(req, url) : isLoopback(req.socket.remoteAddress);
      if (!ok) return this.send(res, 401, "text/plain", "unauthorized");
      // web pages cannot add custom headers cross-origin without a preflight, which is never answered
      if (req.headers[INGEST_HEADER] !== "ingest") return this.send(res, 403, "text/plain", "missing ingest header");
      const payload = parseJson(await readBody(req));
      const events: BusEvent[] = payload?.events ?? [];
      if (!payload || !Array.isArray(events)) return this.send(res, 400, "text/plain", "bad events");
      if (payload.owner !== undefined) {
        // Callbacks are exclusively local; never accept an arbitrary remote URL.
        if (!isLoopback(req.socket.remoteAddress) || !isForwarder(payload.owner) ||
            !Array.isArray(payload.sessions) || !payload.sessions.every((id: unknown) => typeof id === "string")) {
          return this.send(res, 400, "text/plain", "bad owner");
        }
        this.opts.onForward?.(payload.owner, payload.sessions);
      }
      for (const ev of events) this.ingest(ev);
      return this.send(res, 204, "text/plain", "", { [HUB_HEADER]: this.id });
    }

    if (!this.authorized(req, url)) {
      return this.send(res, 401, "text/html; charset=utf-8", UNAUTHORIZED_PAGE);
    }

    // first visit with ?token=… → remember it in a cookie and drop it from the URL
    if (this.opts.token && url.searchParams.has("token") && req.method === "GET") {
      url.searchParams.delete("token");
      const q = url.searchParams.toString();
      res.writeHead(302, {
        ...SECURITY_HEADERS,
        "set-cookie": `${COOKIE}=${encodeURIComponent(this.opts.token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
        location: (req.url ?? "/").split("?")[0] + (q ? "?" + q : ""),
      });
      return res.end();
    }

    if (req.method !== "GET") return this.send(res, 405, "text/plain", "method not allowed");

    switch (path) {
      case "/":
      case "/index.html":
        return this.send(res, 200, "text/html; charset=utf-8", this.opts.html.replace("</head>", `<meta name="po-nonce" content="${this.nonce}" /></head>`), {
          "content-security-policy": CSP,
        });
      case "/app.js":
        return this.send(res, 200, "text/javascript; charset=utf-8", this.opts.js);
      case "/api/caps": {
        const c = this.controlAllowed(req);
        return this.send(res, 200, "application/json", JSON.stringify({ control: c.ok, reason: c.reason, nonce: c.ok ? this.nonce : undefined }));
      }
      case "/api/state":
        return this.send(res, 200, "application/json", JSON.stringify(this.store.snapshot()));
      case "/api/events":
        return this.stream(req, res);
      case "/healthz":
        return this.send(res, 200, "text/plain", "ok");
    }
    return this.send(res, 404, "text/plain", "not found");
  }

  private stream(req: IncomingMessage, res: ServerResponse) {
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(`retry: 3000\n\nevent: snapshot\ndata: ${JSON.stringify(this.store.snapshot())}\n\n`);
    this.clients.add(res);
    req.on("close", () => this.clients.delete(res));
  }

  private send(res: ServerResponse, status: number, type: string, body: string, extra: Record<string, string> = {}) {
    res.writeHead(status, { ...SECURITY_HEADERS, "content-type": type, "cache-control": "no-store", ...extra });
    res.end(body);
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const UNAUTHORIZED_PAGE = `<!doctype html><meta charset="utf-8"><title>Pixel Office</title>
<body style="background:#16121f;color:#e9e4ff;font:16px monospace;display:grid;place-items:center;height:100vh;margin:0">
<div>🔒 Token required. Open the URL with <code>?token=…</code> (PIXEL_OFFICE_TOKEN).</div></body>`;
