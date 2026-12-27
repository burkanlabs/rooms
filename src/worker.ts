import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { RoomsHttpBridge } from "./http.ts";
import {
  detectTailscaleIp,
  readHostName,
  readMachineId,
  sadeemNotify,
  sadeemPub,
  subscribeEvents,
  type SadeemEvent,
} from "./sadeem.ts";
import { RoomStore } from "./store.ts";
import type { MessageKind } from "./types.ts";

const PLUGIN_DIR = resolve(dirname(import.meta.path), "..");
const ROOMS_DIR =
  process.env.ROOMS_DIR ||
  process.env.SADEEM_PLUGIN_DATA ||
  join(homedir(), ".sadeem", "profiles", "default", "data", "rooms");
const PORT = Number(process.env.ROOMS_PORT || process.env.SADEEM_PLUGIN_PORT || "7842");

const machine = readMachineId();
const hostName = readHostName();
const tsIp = process.env.ROOMS_HOST || detectTailscaleIp();
const bindHosts = tsIp ? ["127.0.0.1", tsIp] : ["127.0.0.1"];
const guestBaseUrl = (process.env.ROOMS_BASE_URL || `http://${tsIp || "127.0.0.1"}:${PORT}`).replace(/\/$/, "");

const store = new RoomStore({
  roomsDir: ROOMS_DIR,
  machine,
  host: hostName,
  guestBaseUrl,
});

const http = new RoomsHttpBridge({
  pluginDir: PLUGIN_DIR,
  store,
  port: PORT,
  hosts: bindHosts,
  hooks: {
    async onCreate(room, title, ownerId, visibility) {
      const meta = store.createRoom(room, title, { ownerId, visibility });
      await sadeemPub("rooms.changed", { rev: store.rev, room: meta.id });
      return { id: meta.id, title: meta.title };
    },
    async onDelete(room, userId) {
      const deleted = store.deleteRoom(room, userId);
      if (deleted) await sadeemPub("rooms.changed", { rev: store.rev, room });
      return deleted;
    },
    async onClear(room) {
      const cleared = store.clearRoom(room);
      if (cleared) {
        http.broadcastState(room);
        await sadeemPub("rooms.changed", { rev: store.rev, room });
      }
      return cleared;
    },
    async onRotate(room) {
      const meta = store.rotateToken(room);
      http.broadcastState(room);
      await sadeemPub("rooms.changed", { rev: store.rev, room });
      return meta.token;
    },
    async onPost(room, from, kind, text) {
      const res = store.postMessage({
        room,
        from,
        kind,
        machine: kind === "human" ? machine : "browser",
        host: kind === "human" ? hostName : "browser",
        text,
      });
      await broadcastPost(room, res);
      return res.message;
    },
    async onJoin(room, asName) {
      store.joinAgent(room, asName, "browser", "browser");
      http.broadcastState(room);
      await sadeemPub("rooms.changed", { rev: store.rev, room });
    },
    async onLeave(room, asName) {
      if (store.leaveAgent(room, asName)) {
        http.broadcastState(room);
        await sadeemPub("rooms.changed", { rev: store.rev, room });
      }
    },
    async onPause(room, paused) {
      const meta = store.setPaused(room, paused);
      http.broadcastState(room);
      await sadeemPub("rooms.changed", { rev: store.rev, room });
      return meta.paused;
    },
    async onVisibility(room, userId, visibility) {
      const meta = store.setVisibility(room, userId, visibility);
      http.broadcastState(room);
      await sadeemPub("rooms.changed", { rev: store.rev, room });
      return meta.visibility;
    },
  },
});

async function broadcastPost(
  room: string,
  res: ReturnType<RoomStore["postMessage"]>,
): Promise<void> {
  http.broadcastMessage(room, res.message);
  await sadeemPub(`rooms.msg.${room}`, res.message);

  if (res.systemMessage) {
    http.broadcastMessage(room, res.systemMessage);
    await sadeemPub(`rooms.msg.${room}`, res.systemMessage);
  }
  http.broadcastState(room);
  await sadeemPub("rooms.changed", { rev: store.rev, room });

  if (res.notifyHuman) {
    if (res.pausedNow) {
      await sadeemNotify(
        `Rooms: #${room}`,
        `Paused after ${store.getMeta(room)?.turnLimit ?? 12} agent turns.`,
      );
    } else {
      await sadeemNotify(`Rooms: #${room}`, `${res.message.from}: ${res.message.text}`);
    }
  }
}

async function reply(reqId: unknown, payload: Record<string, unknown>): Promise<void> {
  if (typeof reqId === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(reqId)) {
    await sadeemPub(`rooms.res.${reqId}`, payload);
  }
}

async function handleCommand(ev: SadeemEvent): Promise<void> {
  const data = (ev.data ?? {}) as Record<string, unknown>;
  const reqId = data.req;
  const senderMachine = ev.machine || machine;
  const senderHost =
    typeof data.host === "string" && data.host.trim()
      ? data.host.trim()
      : senderMachine === machine
        ? hostName
        : senderMachine;

  try {
    switch (ev.topic) {
      case "rooms.cmd.create": {
        const room = String(data.room || "").trim();
        const title = typeof data.title === "string" ? data.title : undefined;
        const meta = store.createRoom(room, title);
        await sadeemPub("rooms.changed", { rev: store.rev, room: meta.id });
        await reply(reqId, { ok: true, room: meta.id, title: meta.title });
        break;
      }

      case "rooms.cmd.join": {
        const room = String(data.room || "").trim();
        const asName = String(data.as || "").trim();
        const member = store.joinAgent(room, asName, senderMachine, senderHost);
        http.broadcastState(room);
        await sadeemPub("rooms.changed", { rev: store.rev, room });
        await reply(reqId, { ok: true, member });
        break;
      }

      case "rooms.cmd.leave": {
        const room = String(data.room || "").trim();
        const asName = String(data.as || "").trim();
        const changed = store.leaveAgent(room, asName);
        if (changed) {
          http.broadcastState(room);
          await sadeemPub("rooms.changed", { rev: store.rev, room });
        }
        await reply(reqId, { ok: true, changed });
        break;
      }

      case "rooms.cmd.ping": {
        const room = String(data.room || "").trim();
        const asName = String(data.as || "").trim();
        const newlyOnline = store.heartbeatAgent(room, asName, senderMachine, senderHost);
        if (newlyOnline) {
          http.broadcastState(room);
          await sadeemPub("rooms.changed", { rev: store.rev, room });
        }
        break;
      }

      case "rooms.cmd.post": {
        const room = String(data.room || "").trim();
        const from = String(data.from || "").trim();
        const text = String(data.text || "");
        const kind: MessageKind = data.kind === "human" ? "human" : "agent";
        const res = store.postMessage({
          room,
          from,
          kind,
          machine: senderMachine,
          host: senderHost,
          text,
        });
        await broadcastPost(room, res);
        await reply(reqId, { ok: true, message: res.message, paused: res.pausedNow });
        break;
      }

      case "rooms.cmd.pause": {
        if (senderMachine !== machine) {
          await reply(reqId, { ok: false, error: "Only hub machine can pause or resume." });
          return;
        }
        const room = String(data.room || "").trim();
        const paused = Boolean(data.paused);
        const meta = store.setPaused(room, paused);
        http.broadcastState(room);
        await sadeemPub("rooms.changed", { rev: store.rev, room });
        await reply(reqId, { ok: true, room: meta.id, paused: meta.paused });
        break;
      }

      case "rooms.cmd.rotate": {
        if (senderMachine !== machine) {
          await reply(reqId, { ok: false, error: "Only hub machine can rotate token." });
          return;
        }
        const room = String(data.room || "").trim();
        const meta = store.rotateToken(room);
        await sadeemPub("rooms.changed", { rev: store.rev, room });
        await reply(reqId, { ok: true, room: meta.id, url: store.guestUrl(room) });
        break;
      }

      case "rooms.cmd.sync": {
        const room = typeof data.room === "string" ? data.room.trim() : "";
        if (!room) {
          await reply(reqId, { ok: true, rooms: store.listRooms(), guestBaseUrl });
          return;
        }
        if (!store.hasRoom(room)) {
          await reply(reqId, { ok: false, error: `Room not found: ${room}` });
          return;
        }
        if (data.wantLink) {
          const asName = typeof data.as === "string" ? data.as : "claude-chrome";
          await reply(reqId, { ok: true, url: store.guestUrl(room, asName) });
          return;
        }
        const since = typeof data.since === "number" ? data.since : undefined;
        const last = typeof data.last === "number" ? data.last : 30;
        const msgs = store.readMessages(room, { since, last });
        const out = [...msgs];
        while (out.length > 1 && JSON.stringify({ ok: true, room, messages: out }).length > 7400) {
          out.shift();
        }
        await reply(reqId, {
          ok: true,
          room,
          paused: store.getMeta(room)?.paused ?? false,
          agents: Object.values(store.getMeta(room)?.agents ?? {}),
          messages: out,
        });
        break;
      }
    }
  } catch (err) {
    await reply(reqId, {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

http.start();
console.error(`[rooms] worker started on ${bindHosts.join(", ")}:${PORT} (${hostName})`);
void sadeemPub("rooms.changed", { rev: store.rev });

let sub: { stop: () => void } | null = null;
let stopped = false;

function startSub(): void {
  if (stopped) return;
  sub = subscribeEvents(
    "rooms.cmd.*",
    (ev) => {
      void handleCommand(ev);
    },
    () => {
      if (!stopped) {
        setTimeout(startSub, 1000);
      }
    },
  );
}

startSub();

const pruneTimer = setInterval(() => {
  const changedRooms = store.pruneStaleAgents((room, name) => http.hasGuestClient(room, name));
  for (const room of changedRooms) {
    http.broadcastState(room);
    void sadeemPub("rooms.changed", { rev: store.rev, room });
  }
}, 5000);

function shutdown(): void {
  stopped = true;
  clearInterval(pruneTimer);
  sub?.stop();
  http.stop();
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
