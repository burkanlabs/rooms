import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RoomStore } from "./store.ts";
import { isValidAgentName, isValidRoomName, type MessageKind, type RoomMessage, type RoomVisibility } from "./types.ts";

interface SseClient {
  room: string;
  userId?: string;
  asName?: string;
  includeToken: boolean;
  controller: ReadableStreamDefaultController<Uint8Array>;
}

interface SadeemCaller {
  userId: string;
  name: string;
}

const encoder = new TextEncoder();

export interface HttpBridgeHooks {
  onCreate: (room: string, title?: string, ownerId?: string, visibility?: RoomVisibility) => Promise<{ id: string; title: string }>;
  onDelete: (room: string, userId: string) => Promise<boolean>;
  onClear: (room: string) => Promise<boolean>;
  onRotate: (room: string) => Promise<string>;
  onPost: (room: string, from: string, kind: MessageKind, text: string) => Promise<RoomMessage>;
  onJoin: (room: string, asName: string) => Promise<void>;
  onLeave: (room: string, asName: string) => Promise<void>;
  onPause: (room: string, paused: boolean) => Promise<boolean>;
  onVisibility: (room: string, userId: string, visibility: RoomVisibility) => Promise<RoomVisibility>;
}

function decodeHeaderName(raw: string | null): string {
  if (!raw) return "";
  try {
    return decodeURIComponent(raw).trim();
  } catch {
    return raw.trim();
  }
}

function callerOf(req: Request): SadeemCaller | null {
  const userId = req.headers.get("sadeem-user")?.trim();
  if (!userId) return null;
  const name = decodeHeaderName(req.headers.get("sadeem-user-name"));
  return { userId, name };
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

  hasGuestClient(room: string, asName: string): boolean {
    for (const c of this.clients) {
      if (c.room === room && c.asName === asName) return true;
    }
    return false;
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
    const snapWithToken = this.store.getSnapshot(room, true);
    const snapPublic = this.store.getSnapshot(room, false);
    if (!snapPublic || !snapWithToken) return;
    const withTokenBytes = encoder.encode(`event: state\ndata: ${JSON.stringify(snapWithToken)}\n\n`);
    const publicBytes = encoder.encode(`event: state\ndata: ${JSON.stringify(snapPublic)}\n\n`);
    for (const c of this.clients) {
      if (c.room !== room) continue;
      try {
        c.controller.enqueue(c.includeToken ? withTokenBytes : publicBytes);
      } catch {
        this.clients.delete(c);
      }
    }
    // Notify Sadeem app clients viewing other rooms so unread dots update live
    const ping = encoder.encode(`event: rooms\ndata: {"room":${JSON.stringify(room)}}\n\n`);
    for (const c of this.clients) {
      if (!c.includeToken || c.room === room) continue;
      try {
        c.controller.enqueue(ping);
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
    const caller = callerOf(req);

    if (path === "/rooms.css") return this.serveStatic("rooms.css", "text/css; charset=utf-8");
    if (path === "/app.js") return this.serveStatic("app.js", "application/javascript; charset=utf-8");
    if (path === "/icon.svg") return this.serveStatic("icon.svg", "image/svg+xml");

    // In-app Sadeem plugin root (proxied over E2EE with Sadeem-User header)
    if ((path === "/" || path === "/index.html") && req.method === "GET") {
      return this.serveStatic("index.html", "text/html; charset=utf-8");
    }

    // Profile display name (Sadeem app users)
    if (path === "/api/me") {
      if (!caller) return this.json({ ok: false, error: "Sign in via Sadeem." }, 403);
      if (req.method === "GET") {
        const saved = this.store.getProfileName(caller.userId);
        return this.json({
          ok: true,
          me: {
            userId: caller.userId,
            name: saved ?? caller.name,
            needsName: saved === null,
          },
        });
      }
      if (req.method === "POST") {
        let body: { name?: string };
        try {
          body = (await req.json()) as { name?: string };
        } catch {
          return this.json({ ok: false, error: "Invalid JSON." }, 400);
        }
        try {
          const saved = this.store.setProfileName(caller.userId, String(body.name || ""));
          return this.json({ ok: true, me: { userId: caller.userId, name: saved, needsName: false } });
        } catch (err) {
          return this.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
    }

    // Room list & creation (Sadeem app users)
    if (path === "/api/rooms") {
      if (!caller) return this.json({ ok: false, error: "Sign in via Sadeem." }, 403);
      if (req.method === "GET") {
        const saved = this.store.getProfileName(caller.userId);
        return this.json({
          ok: true,
          me: {
            userId: caller.userId,
            name: saved ?? caller.name,
            needsName: saved === null,
          },
          guestBaseUrl: this.store.guestBaseUrl,
          rooms: this.store.listRooms(caller.userId),
        });
      }
      if (req.method === "POST") {
        let body: { room?: string; title?: string; visibility?: RoomVisibility };
        try {
          body = (await req.json()) as { room?: string; title?: string; visibility?: RoomVisibility };
        } catch {
          return this.json({ ok: false, error: "Invalid JSON." }, 400);
        }
        try {
          const visibility: RoomVisibility = body.visibility === "private" ? "private" : "shared";
          const created = await this.hooks.onCreate(
            String(body.room || "").trim(),
            body.title,
            caller.userId,
            visibility,
          );
          return this.json({ ok: true, room: created });
        } catch (err) {
          return this.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
    }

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

    // Room JSON API (works for both Sadeem-User and guest token ?k=)
    const apiMatch = path.match(/^\/api\/r\/([^/]+)(?:\/(events|post|join|leave|pause|visibility|rotate|clear|export\.md))?$/);
    if (apiMatch) {
      const room = decodeURIComponent(apiMatch[1]);
      const action = apiMatch[2] ?? "";
      const token = url.searchParams.get("k");
      const authedByToken = isValidRoomName(room) && this.store.verifyToken(room, token);
      const authedByUser = isValidRoomName(room) && Boolean(caller) && this.store.canAccess(room, caller!.userId);
      if (!isValidRoomName(room) || (!authedByUser && !authedByToken)) {
        return this.json({ ok: false, error: "Forbidden." }, 403);
      }
      const isSadeemUser = authedByUser;

      if (!action && req.method === "GET") {
        const snap = this.store.getSnapshot(room, isSadeemUser);
        if (!snap) return this.json({ ok: false, error: "Room not found." }, 404);
        return this.json({ ok: true, room: snap });
      }

      if (!action && req.method === "DELETE") {
        if (!isSadeemUser || !caller) return this.json({ ok: false, error: "Forbidden." }, 403);
        try {
          const deleted = await this.hooks.onDelete(room, caller.userId);
          for (const c of this.clients) {
            if (c.room === room) {
              try { c.controller.close(); } catch { /* ignore */ }
              this.clients.delete(c);
            }
          }
          return this.json({ ok: true, deleted });
        } catch (err) {
          return this.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }

      if (action === "rotate" && req.method === "POST") {
        if (!isSadeemUser) return this.json({ ok: false, error: "Forbidden." }, 403);
        try {
          const nextToken = await this.hooks.onRotate(room);
          // Disconnect guest SSE clients using the old token
          for (const c of this.clients) {
            if (c.room === room && !c.includeToken) {
              try { c.controller.close(); } catch { /* ignore */ }
              this.clients.delete(c);
            }
          }
          return this.json({ ok: true, token: nextToken });
        } catch (err) {
          return this.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }

      if (action === "events" && req.method === "GET") {
        const asName = !isSadeemUser ? url.searchParams.get("as") || undefined : undefined;
        if (asName && isValidAgentName(asName)) {
          void this.hooks.onJoin(room, asName);
        }
        const snap = this.store.getSnapshot(room, isSadeemUser);
        let clientRef: SseClient | null = null;
        let pingTimer: ReturnType<typeof setInterval> | null = null;

        const stream = new ReadableStream<Uint8Array>({
          start: (controller) => {
            clientRef = { room, userId: caller?.userId, asName, includeToken: isSadeemUser, controller };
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
        let from: string;
        if (isSadeemUser) {
          const saved = this.store.getProfileName(caller!.userId);
          if (!saved) {
            return this.json({ ok: false, error: "Set your display name first." }, 400);
          }
          from = saved;
        } else {
          from = (body.from || url.searchParams.get("as") || "guest").trim();
        }
        const kind: MessageKind = isSadeemUser ? "human" : "agent";
        const text = (body.text || "").trim();
        try {
          const message = await this.hooks.onPost(room, from, kind, text);
          return this.json({ ok: true, message });
        } catch (err) {
          return this.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }

      if (action === "pause" && req.method === "POST") {
        if (!isSadeemUser) return this.json({ ok: false, error: "Forbidden." }, 403);
        let body: { paused?: boolean };
        try {
          body = (await req.json()) as { paused?: boolean };
        } catch {
          return this.json({ ok: false, error: "Invalid JSON." }, 400);
        }
        try {
          const paused = await this.hooks.onPause(room, Boolean(body.paused));
          return this.json({ ok: true, paused });
        } catch (err) {
          return this.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }

      if (action === "visibility" && req.method === "POST") {
        if (!isSadeemUser || !caller) return this.json({ ok: false, error: "Forbidden." }, 403);
        let body: { visibility?: RoomVisibility };
        try {
          body = (await req.json()) as { visibility?: RoomVisibility };
        } catch {
          return this.json({ ok: false, error: "Invalid JSON." }, 400);
        }
        const visibility: RoomVisibility = body.visibility === "private" ? "private" : "shared";
        try {
          const updated = await this.hooks.onVisibility(room, caller.userId, visibility);
          // Disconnect SSE clients that no longer have access
          for (const c of this.clients) {
            if (c.room === room && c.userId && !this.store.canAccess(room, c.userId)) {
              try { c.controller.close(); } catch { /* ignore */ }
              this.clients.delete(c);
            }
          }
          return this.json({ ok: true, visibility: updated });
        } catch (err) {
          return this.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 403);
        }
      }

      if (action === "clear" && req.method === "POST") {
        if (!isSadeemUser) return this.json({ ok: false, error: "Forbidden." }, 403);
        const cleared = await this.hooks.onClear(room);
        return this.json({ ok: true, cleared });
      }

      if (action === "export.md" && req.method === "GET") {
        const md = this.store.exportMarkdown(room);
        if (md === null) return new Response("Not found", { status: 404 });
        return new Response(md, {
          headers: {
            "Content-Type": "text/markdown; charset=utf-8",
            "Content-Disposition": `attachment; filename="${room}.md"`,
            "Cache-Control": "no-store",
          },
        });
      }

      if (action === "leave" && req.method === "POST") {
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
        await this.hooks.onLeave(room, asName);
        return this.json({ ok: true });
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
