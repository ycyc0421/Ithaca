import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { IthacaError } from "../contracts/interfaces.ts";
import { api, readBody } from "./api.ts";
import type { DeskService } from "./desks.ts";

const contentSecurityPolicy = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data:",
  "font-src 'self' data:", "connect-src 'self'", "object-src 'none'", "frame-ancestors 'none'",
].join("; ");

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2",
  ".ico": "image/x-icon", ".png": "image/png", ".webp": "image/webp",
};

async function staticFile(res: ServerResponse, path: string, dist: string) {
  const index = path === "/" || path === "/index.html" || path.startsWith("/desk/");
  try {
    const root = await realpath(dist);
    const file = await realpath(resolve(root, index ? "index.html" : path.slice(1)));
    const local = relative(root, file);
    if (isAbsolute(local) || local === ".." || local.startsWith(".." + sep)) {
      throw new IthacaError("FORBIDDEN", "Asset outside the web UI");
    }
    const bytes = await readFile(file);
    res.writeHead(200, { "Content-Type": types[extname(file)] ?? "application/octet-stream" });
    res.end(bytes);
  } catch (error) {
    if (error instanceof IthacaError) throw error;
    if (!index || (error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new IthacaError("NOT_FOUND", "Asset not found");
    }
    res.writeHead(200, { "Content-Type": types[".html"] });
    res.end(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Ithaca</title>
<style>body{font:18px/1.6 system-ui;max-width:36em;margin:14vh auto;padding:2em;color:#34352e;background:#faf9f4}
code{background:#e9e9df;padding:.3em .5em;border-radius:5px}</style>
<h1>Ithaca is running</h1><p>Build the web interface from the Ithaca repository, then reload this page.</p>
<p><code>pnpm run ui:build</code></p></html>`);
  }
}

function valid(value: string | undefined | null, expected: string) {
  if (!value || value.length !== expected.length) return false;
  const bytes = Buffer.from(value);
  return bytes.length === expected.length && timingSafeEqual(bytes, Buffer.from(expected));
}

function redirectPath(next: string | null) {
  if (!next?.startsWith("/") || next.startsWith("//") || /[\\\x00-\x1f\x7f]/.test(next)) return "/";
  const url = new URL(next, "http://127.0.0.1");
  return url.pathname.startsWith("//") ? "/" : url.pathname + url.search + url.hash;
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

function fail(res: ServerResponse, error: unknown) {
  if (res.headersSent) return res.end();
  if (!(error instanceof IthacaError)) {
    return json(res, 500, { error: { code: "INTERNAL_ERROR", message: "Request failed" } });
  }
  const { code, message } = error;
  const status: Record<string, number> = {
    INVALID_REQUEST: 400, INVALID_PATH: 400, INVALID_DESK: 400, UNAUTHORIZED: 401, FORBIDDEN: 403,
    POLICY_DENIED: 403, CROSS_IDENTITY_REF: 403, NOT_FOUND: 404,
  };
  json(res, status[code] ?? 409, { error: { code, message } });
}

export function httpHandler(service: DeskService, port: number, token: string, dist: string) {
  const session = randomBytes(32).toString("hex");
  const hosts = ["127.0.0.1", "localhost"];
  const origins = new Set(hosts.map(host => "http://" + host + ":" + port));
  const streams = new Set<ServerResponse>();
  let stopping = false;

  function events(req: IncomingMessage, res: ServerResponse, deskId: string | null) {
    if (!deskId) throw new IthacaError("INVALID_REQUEST", "Missing deskId");
    const surface = service.surface(deskId);
    // Token deltas are tiny frames: never let Nagle or a proxy coalesce them into bursts.
    req.socket.setNoDelay(true);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    res.write(": keepalive\n\n");
    streams.add(res);
    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      res.write(": keepalive\n\n");
    }, 15000);
    heartbeat.unref();
    let seq = 0;
    const unsubscribe = service.subscribe(surface, event => {
      if (res.writableEnded || res.destroyed) return;
      if (res.writableLength > 1024 * 1024) {
        res.destroy();
        return;
      }
      const frame = { seq: ++seq, timestamp: Date.now(), deskId, event };
      res.write("data: " + JSON.stringify(frame) + "\n\n");
    });
    res.once("close", () => {
      unsubscribe();
      clearInterval(heartbeat);
      streams.delete(res);
    });
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", contentSecurityPolicy);
    if (stopping) return res.end();
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const host = req.headers.host?.toLowerCase();
    if (!hosts.some(local => host === local || host === local + ":" + port)) {
      throw new IthacaError("FORBIDDEN", "Invalid Host");
    }
    const method = req.method ?? "GET";
    const { origin, authorization, cookie } = req.headers;
    if (origin && origins.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Vary", "Origin");
    } else if (origin !== undefined && method !== "GET" && method !== "HEAD") {
      throw new IthacaError("FORBIDDEN", "Invalid Origin");
    }
    const raw = req.url ?? "/";
    let path: string;
    try {
      path = decodeURIComponent(raw.split("?")[0]!);
    } catch {
      throw new IthacaError("INVALID_REQUEST", "Invalid URL");
    }
    if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\") ||
        path.includes("\0") || path.split("/").includes("..")) {
      throw new IthacaError("FORBIDDEN", "Invalid path");
    }
    const query = new URL(raw, "http://127.0.0.1").searchParams;
    if (method === "GET" && path === "/auth/bootstrap") {
      if (!valid(query.get("token"), token)) throw new IthacaError("UNAUTHORIZED", "Invalid token");
      res.writeHead(302, {
        "Set-Cookie": "ithaca_session=" + session + "; HttpOnly; SameSite=Strict; Path=/",
        Location: redirectPath(query.get("next")),
      });
      res.end();
      return;
    }
    if (!path.startsWith("/api/")) {
      if (method !== "GET" && method !== "HEAD") throw new IthacaError("NOT_FOUND", "Unknown endpoint");
      return staticFile(res, path, dist);
    }
    if (method === "OPTIONS" && origin && origins.has(origin)) {
      res.writeHead(204, { "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE",
        "Access-Control-Allow-Headers": "Content-Type, Authorization" });
      res.end();
      return;
    }
    const authenticated = valid(authorization, "Bearer " + token) ||
      cookie?.split(";").some(part => valid(part.trim(), "ithaca_session=" + session));
    if (method === "GET" && path === "/api/health") {
      return json(res, 200, authenticated ? { ok: true, pid: process.pid, identityId: service.identityId } : { ok: true });
    }
    if (!authenticated) throw new IthacaError("UNAUTHORIZED", "Authentication required");
    if (method === "GET" && path === "/api/events") return events(req, res, query.get("deskId"));
    const body = method === "GET" ? {} : await readBody(req);
    if (stopping) return res.end();
    const result = await api(service, method, path, query, body);
    json(res, method === "POST" && /^\/api\/desks\/[^/]+\/messages$/.test(path) ? 202 : 200, result);
  }

  return {
    handle(req: IncomingMessage, res: ServerResponse) {
      void route(req, res).catch(error => fail(res, error));
    },
    stop() {
      stopping = true;
      for (const res of streams) res.end();
    },
  };
}
