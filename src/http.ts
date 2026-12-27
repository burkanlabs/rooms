import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RoomStore } from "./store.ts";
import { isValidAgentName, isValidRoomName, type RoomMessage } from "./types.ts";

interface SseClient {
  room: string;
  asName?: string;
  controller: ReadableStreamDefaultController<Uint8Array>;
}

const encoder = new TextEncoder();

export interface HttpBridgeHooks {
  onPost: (room: string, from: string, text: string) => Promise<RoomMessage>;
  onJoin: (room: string, asName: string) => Promise<void>;
  onLeave: (room: string, asName: string) => Promise<void>;
}

export class RoomsHttpBridge {
  private servers: Array<ReturnType<typeof Bun.serve>> = [];
  private clients = new Set<SseClient>();
  private pluginDir: string;
  private store: RoomStore;
  private hooks: HttpBridgeHooks;
  readonly port: number;
  readonly hosts: string[];

  constructor(opts: {
    pluginDir: string;
    store: RoomStore;
    hooks: HttpBridgeHooks;
    port: number;
    hosts: string[];
  }) {
    this.pluginDir = opts.pluginDir;
    this.store = opts.store;
    this.hooks = opts.hooks;
    this.port = opts.port;
    this.hosts = Array.from(new Set(opts.hosts.filter(Boolean)));
  }

  start(): void {
    const fetch = (req: Request) => this.handle(req);
    for (const hostname of this.hosts) {
      try {
        const srv = Bun.serve({
          hostname,
          port: this.port,
          idleTimeout: 255,
          fetch,
        });
        this.servers.push(srv);
      } catch (err) {
        console.error(`[rooms] HTTP bind failed on ${hostname}:${this.port}:`, err);
      }
    }
  }

  stop(): void {
    for (const c of this.clients) {
      try {
        c.controller.close();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    for (const s of this.servers) {
      try {
        s.stop(true);
      } catch {
        // ignore
      }
    }
    this.servers = [];
  }

  broadcastMessage(room: string, msg: RoomMessage): void {
    const payload = encoder.encode(`event: msg\ndata: ${JSON.stringify(msg)}\n\n`);
    for (const c of this.clients) {
      if (c.room !== room) continue;
      try {
        c.controller.enqueue(payload);
      } catch {
        this.clients.delete(c);
      }
    }
  }

  broadcastState(room: string): void {
    const snap = this.store.getSnapshot(room, false);
    if (!snap) return;
    const payload = encoder.encode(`event: state\ndata: ${JSON.stringify(snap)}\n\n`);
    for (const c of this.clients) {
      if (c.room !== room) continue;
      try {
        c.controller.enqueue(payload);
      } catch {
        this.clients.delete(c);
      }
    }
  }

  private serveStatic(filename: string, contentType: string): Response {
    const p = join(this.pluginDir, filename);
    if (!existsSync(p)) return new Response("Not found", { status: 404 });
    return new Response(readFileSync(p), {
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "no-store",
      },
    });
  }

  private json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/rooms.css") return this.serveStatic("rooms.css", "text/css; charset=utf-8");
    if (path === "/app.js") return this.serveStatic("app.js", "application/javascript; charset=utf-8");
    if (path === "/icon.svg") return this.serveStatic("icon.svg", "image/svg+xml");

    // Top-level room page for Claude Chrome extension: /r/<room>?as=claude-chrome&k=<token>
    const pageMatch = path.match(/^\/r\/([^/]+)$/);
    if (pageMatch && req.method === "GET") {
      const room = decodeURIComponent(pageMatch[1]);
      const token = url.searchParams.get("k");
      if (!isValidRoomName(room) || !this.store.verifyToken(room, token)) {
        return new Response("Invalid or expired room link.", { status: 403 });
      }
      return this.serveStatic("index.html", "text/html; charset=utf-8");
    }

    // Room JSON API
    const apiMatch = path.match(/^\/api\/r\/([^/]+)(?:\/(events|post|join))?$/);
    if (apiMatch) {
      const room = decodeURIComponent(apiMatch[1]);
      const action = apiMatch[2] ?? "";
      const token = url.searchParams.get("k");
      if (!isValidRoomName(room) || !this.store.verifyToken(room, token)) {
        return this.json({ ok: false, error: "Invalid or expired room token." }, 403);
      }

      if (!action && req.method === "GET") {
        const snap = this.store.getSnapshot(room, false);
        if (!snap) return this.json({ ok: false, error: "Room not found." }, 404);
        return this.json({ ok: true, room: snap });
      }

      if (action === "events" && req.method === "GET") {
        const asName = url.searchParams.get("as") || undefined;
        if (asName && isValidAgentName(asName)) {
          void this.hooks.onJoin(room, asName);
        }
        const snap = this.store.getSnapshot(room, false);
        let clientRef: SseClient | null = null;
        let pingTimer: ReturnType<typeof setInterval> | null = null;

        const stream = new ReadableStream<Uint8Array>({
          start: (controller) => {
            clientRef = { room, asName, controller };
            this.clients.add(clientRef);
            if (snap) {
              controller.enqueue(encoder.encode(`event: state\ndata: ${JSON.stringify(snap)}\n\n`));
            }
            pingTimer = setInterval(() => {
              try {
                controller.enqueue(encoder.encode(": ping\n\n"));
              } catch {
                if (pingTimer) clearInterval(pingTimer);
                if (clientRef) this.clients.delete(clientRef);
              }
            }, 20000);
          },
          cancel: () => {
            if (pingTimer) clearInterval(pingTimer);
            if (clientRef) this.clients.delete(clientRef);
            if (asName && isValidAgentName(asName)) {
              void this.hooks.onLeave(room, asName);
            }
          },
        });

        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
          },
        });
      }

      if (action === "post" && req.method === "POST") {
        let body: { from?: string; text?: string };
        try {
          body = (await req.json()) as { from?: string; text?: string };
        } catch {
          return this.json({ ok: false, error: "Invalid JSON." }, 400);
        }
        const from = (body.from || url.searchParams.get("as") || "guest").trim();
        const text = (body.text || "").trim();
        try {
          const message = await this.hooks.onPost(room, from, text);
          return this.json({ ok: true, message });
        } catch (err) {
          return this.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }

      if (action === "join" && req.method === "POST") {
        let body: { as?: string };
        try {
          body = (await req.json()) as { as?: string };
        } catch {
          return this.json({ ok: false, error: "Invalid JSON." }, 400);
        }
        const asName = (body.as || url.searchParams.get("as") || "").trim();
        if (!isValidAgentName(asName)) {
          return this.json({ ok: false, error: "Invalid agent name." }, 400);
        }
        await this.hooks.onJoin(room, asName);
        return this.json({ ok: true });
      }
    }

    return new Response("Not found", { status: 404 });
  }
}
