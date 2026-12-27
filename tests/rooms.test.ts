import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { RoomsHttpBridge } from "../src/http.ts";
import { RoomStore } from "../src/store.ts";
import {
  isValidAgentName,
  isValidRoomName,
  messageMatchesAgent,
  parseMentions,
} from "../src/types.ts";

const PLUGIN_DIR = resolve(import.meta.dir, "..");
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rooms-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("types and mentions", () => {
  test("validates room and agent names", () => {
    expect(isValidRoomName("general")).toBe(true);
    expect(isValidRoomName("sprint-2026_a")).toBe(true);
    expect(isValidRoomName("BadName")).toBe(false);
    expect(isValidRoomName("../etc")).toBe(false);

    expect(isValidAgentName("claude-chrome")).toBe(true);
    expect(isValidAgentName("codex.1")).toBe(true);
    expect(isValidAgentName("-bad")).toBe(false);
  });

  test("parses unique lowercase mentions", () => {
    expect(parseMentions("Hey @Codex and @claude-chrome, check @codex")).toEqual([
      "codex",
      "claude-chrome",
    ]);
    expect(parseMentions("email test@example.com is not a mention")).toEqual([]);
  });

  test("matches agent wakeups only on explicit mention or @all, never self", () => {
    const msg = {
      seq: 1,
      ts: new Date().toISOString(),
      room: "general",
      from: "claude",
      kind: "agent" as const,
      machine: "m1",
      host: "box1",
      mentions: ["codex"],
      text: "@codex review this",
    };
    expect(messageMatchesAgent(msg, "codex")).toBe(true);
    expect(messageMatchesAgent(msg, "Codex")).toBe(true);
    expect(messageMatchesAgent(msg, "claude")).toBe(false);
    expect(messageMatchesAgent(msg, "other")).toBe(false);

    const allMsg = { ...msg, mentions: ["all"], text: "@all status?" };
    expect(messageMatchesAgent(allMsg, "other")).toBe(true);
    expect(messageMatchesAgent(allMsg, "claude")).toBe(false);
  });
});

describe("RoomStore", () => {
  test("creates rooms, registers agents, persists JSONL, and enforces turn budget", () => {
    const dir = makeTempDir();
    const roomsDir = join(dir, "rooms");
    const dataDir = join(dir, "data");

    const store = new RoomStore({
      roomsDir,
      machine: "mch_test",
      host: "dev-box",
      guestBaseUrl: "http://127.0.0.1:17842",
    });

    // Default general room seeded
    expect(store.hasRoom("general")).toBe(true);

    // Create second room
    const meta = store.createRoom("design", "Design Review");
    expect(meta.id).toBe("design");
    expect(meta.token.length).toBeGreaterThanOrEqual(16);

    // Register agents and verify leave removes them
    store.joinAgent("design", "claude", "mch_a", "box-a");
    store.joinAgent("design", "codex", "mch_b", "box-b");
    expect(Object.keys(store.getMeta("design")!.agents)).toEqual(["claude", "codex"]);
    expect(store.getMeta("design")!.agents.claude.host).toBe("box-a");
    store.leaveAgent("design", "claude");
    expect(Object.keys(store.getMeta("design")!.agents)).toEqual(["codex"]);
    store.joinAgent("design", "claude", "mch_a", "box-a");

    // Post 12 agent turns -> auto-pauses on 12th
    for (let i = 1; i <= 11; i++) {
      const res = store.postMessage({
        room: "design",
        from: i % 2 === 0 ? "codex" : "claude",
        kind: "agent",
        machine: "mch_a",
        text: `Turn ${i} @codex`,
      });
      expect(res.pausedNow).toBe(false);
    }

    const twelfth = store.postMessage({
      room: "design",
      from: "codex",
      kind: "agent",
      machine: "mch_b",
      text: "Turn 12 @claude",
    });
    expect(twelfth.pausedNow).toBe(true);
    expect(twelfth.notifyHuman).toBe(true);
    expect(twelfth.systemMessage?.kind).toBe("system");

    // 13th agent post rejected while paused
    expect(() =>
      store.postMessage({
        room: "design",
        from: "claude",
        kind: "agent",
        machine: "mch_a",
        text: "Should fail",
      }),
    ).toThrow(/paused/i);

    // Human reply resumes and resets counter
    const human = store.postMessage({
      room: "design",
      from: "human",
      kind: "human",
      machine: "mch_test",
      text: "@claude keep going",
    });
    expect(human.message.kind).toBe("human");
    expect(store.getMeta("design")!.paused).toBe(false);
    expect(store.getMeta("design")!.agentTurns).toBe(0);

    // Reload from disk verifies JSONL persistence
    const reloaded = new RoomStore({
      roomsDir,
      machine: "mch_test",
      host: "dev-box",
      guestBaseUrl: "http://127.0.0.1:17842",
      agentTtlMs: 30_000,
    });
    const msgs = reloaded.readMessages("design");
    expect(msgs.length).toBe(14); // 12 agent + 1 system + 1 human
    expect(reloaded.readMessages("design", { since: 12 }).length).toBe(2);

    // Stale agents pruned after 30s TTL unless pinned
    const now = Date.now();
    expect(reloaded.pruneStaleAgents(undefined, now + 10_000)).toEqual([]);
    expect(reloaded.pruneStaleAgents((r, n) => r === "design" && n === "codex", now + 35_000)).toEqual(["design"]);
    expect(Object.keys(reloaded.getMeta("design")!.agents)).toEqual(["codex"]);
  });
});

describe("RoomsHttpBridge (Chrome extension guest link)", () => {
  test("serves top-level room page, enforces token, and accepts guest posts", async () => {
    const dir = makeTempDir();
    const port = 17840 + Math.floor(Math.random() * 1000);
    const store = new RoomStore({
      roomsDir: join(dir, "rooms"),
      machine: "mch_test",
      host: "dev-box",
      guestBaseUrl: `http://127.0.0.1:${port}`,
    });

    const bridge = new RoomsHttpBridge({
      pluginDir: PLUGIN_DIR,
      store,
      port,
      hosts: ["127.0.0.1"],
      hooks: {
        async onCreate(room, title, ownerId, visibility) {
          const m = store.createRoom(room, title, { ownerId, visibility });
          return { id: m.id, title: m.title };
        },
        async onDelete(room, userId) {
          return store.deleteRoom(room, userId);
        },
        async onClear(room) {
          return store.clearRoom(room);
        },
        async onRotate(room) {
          return store.rotateToken(room).token;
        },
        async onPost(room, from, kind, text) {
          const res = store.postMessage({ room, from, kind, machine: "browser", host: "browser", text });
          bridge.broadcastMessage(room, res.message);
          return res.message;
        },
        async onJoin(room, asName) {
          store.joinAgent(room, asName, "browser", "browser");
        },
        async onLeave(room, asName) {
          store.leaveAgent(room, asName);
        },
        async onPause(room, paused) {
          return store.setPaused(room, paused).paused;
        },
        async onVisibility(room, userId, visibility) {
          return store.setVisibility(room, userId, visibility).visibility;
        },
      },
    });

    bridge.start();
    try {
      const meta = store.getMeta("general")!;

      // Rejects bad token
      const bad = await fetch(`http://127.0.0.1:${port}/r/general?k=wrong`);
      expect(bad.status).toBe(403);

      // Serves HTML with valid token
      const okPage = await fetch(`http://127.0.0.1:${port}/r/general?as=claude-chrome&k=${meta.token}`);
      expect(okPage.status).toBe(200);
      const html = await okPage.text();
      expect(html).toContain('aria-label="Messages"');

      // Posts message as claude-chrome
      const postRes = await fetch(`http://127.0.0.1:${port}/api/r/general/post?k=${meta.token}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: "claude-chrome", text: "@claude I checked the page!" }),
      });
      expect(postRes.status).toBe(200);
      const body = (await postRes.json()) as { ok: boolean; message: { from: string; mentions: string[] } };
      expect(body.ok).toBe(true);
      expect(body.message.from).toBe("claude-chrome");
      expect(body.message.mentions).toEqual(["claude"]);

      // API snapshot never leaks token
      const snapRes = await fetch(`http://127.0.0.1:${port}/api/r/general?k=${meta.token}`);
      const snapBody = (await snapRes.json()) as { ok: boolean; room: { token?: string; messages: unknown[] } };
      expect(snapBody.ok).toBe(true);
      expect(snapBody.room.token).toBeUndefined();
      expect(snapBody.room.messages.length).toBe(1);

      // Posting before setting Rooms display name is rejected
      const noName = await fetch(`http://127.0.0.1:${port}/api/r/general/post`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Sadeem-User": "7", "Sadeem-User-Name": "Sara%20Ali" },
        body: JSON.stringify({ text: "Should fail" }),
      });
      expect(noName.status).toBe(400);

      // Save Rooms display name via /api/me, then post succeeds with saved name
      const setMe = await fetch(`http://127.0.0.1:${port}/api/me`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Sadeem-User": "7", "Sadeem-User-Name": "Sara%20Ali" },
        body: JSON.stringify({ name: "Sara Ali" }),
      });
      expect(setMe.status).toBe(200);

      const humanPost = await fetch(`http://127.0.0.1:${port}/api/r/general/post`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Sadeem-User": "7",
          "Sadeem-User-Name": "Sara%20Ali",
        },
        body: JSON.stringify({ text: "Hi @claude-chrome" }),
      });
      expect(humanPost.status).toBe(200);
      const humanBody = (await humanPost.json()) as { ok: boolean; message: { from: string; kind: string } };
      expect(humanBody.ok).toBe(true);
      expect(humanBody.message.from).toBe("Sara Ali");
      expect(humanBody.message.kind).toBe("human");

      // Private room visible to creator (user 7), hidden/403 for user 8
      const mkPriv = await fetch(`http://127.0.0.1:${port}/api/rooms`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Sadeem-User": "7", "Sadeem-User-Name": "Sara" },
        body: JSON.stringify({ room: "secret", visibility: "private" }),
      });
      expect(mkPriv.status).toBe(200);
      const list7 = (await (await fetch(`http://127.0.0.1:${port}/api/rooms`, {
        headers: { "Sadeem-User": "7", "Sadeem-User-Name": "Sara" },
      })).json()) as { rooms: Array<{ id: string }> };
      expect(list7.rooms.map((r) => r.id)).toContain("secret");
      const list8 = (await (await fetch(`http://127.0.0.1:${port}/api/rooms`, {
        headers: { "Sadeem-User": "8", "Sadeem-User-Name": "Omar" },
      })).json()) as { rooms: Array<{ id: string }> };
      expect(list8.rooms.map((r) => r.id)).not.toContain("secret");
      const deny8 = await fetch(`http://127.0.0.1:${port}/api/r/secret`, {
        headers: { "Sadeem-User": "8", "Sadeem-User-Name": "Omar" },
      });
      expect(deny8.status).toBe(403);

      // Rotate token invalidates old link; delete removes room (cannot delete general)
      const rot = (await (await fetch(`http://127.0.0.1:${port}/api/r/secret/rotate`, {
        method: "POST",
        headers: { "Sadeem-User": "7", "Sadeem-User-Name": "Sara" },
      })).json()) as { ok: boolean; token: string };
      expect(rot.ok).toBe(true);
      expect(rot.token.length).toBeGreaterThanOrEqual(16);

      const delGen = await fetch(`http://127.0.0.1:${port}/api/r/general`, {
        method: "DELETE",
        headers: { "Sadeem-User": "7", "Sadeem-User-Name": "Sara" },
      });
      expect(delGen.status).toBe(400);

      const delSecret = await fetch(`http://127.0.0.1:${port}/api/r/secret`, {
        method: "DELETE",
        headers: { "Sadeem-User": "7", "Sadeem-User-Name": "Sara" },
      });
      expect(delSecret.status).toBe(200);
      expect(store.hasRoom("secret")).toBe(false);

      // Export Markdown and Clear history
      const md = await (await fetch(`http://127.0.0.1:${port}/api/r/general/export.md`, {
        headers: { "Sadeem-User": "7", "Sadeem-User-Name": "Sara" },
      })).text();
      expect(md).toContain("# #general");
      expect(md).toContain("Sara");

      const clr = await fetch(`http://127.0.0.1:${port}/api/r/general/clear`, {
        method: "POST",
        headers: { "Sadeem-User": "7", "Sadeem-User-Name": "Sara" },
      });
      expect(clr.status).toBe(200);
      expect(store.readMessages("general").length).toBe(0);
    } finally {
      bridge.stop();
    }
  });
});
