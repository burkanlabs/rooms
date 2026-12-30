import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { readHostName, sadeemPub, subscribeEvents } from "./sadeem.ts";
import {
  AGENT_HEARTBEAT_MS,
  isValidAgentName,
  isValidRoomName,
  messageMatchesAgent,
  type RoomMessage,
  type RoomSummary,
} from "./types.ts";

function usage(): never {
  console.error(`Usage:
  sadeem rooms ls [--json]
  sadeem rooms create <room> [--title "..."] [--json]
  sadeem rooms join <room> --as <name> [--json]
  sadeem rooms leave <room> --as <name> [--json]
  sadeem rooms post <room> --as <name> [--human] "<text>" [--json]
  sadeem rooms read <room> [--last 30] [--since <seq>] [--json]
  sadeem rooms wait <room> --as <name> [--since <seq>] [--timeout 300] [--all] [--json]
  sadeem rooms link <room> [--as claude-chrome] [--json]
  sadeem rooms pause <room> [--json]
  sadeem rooms resume <room> [--json]`);
  process.exit(2);
}

function parseFlags(args: string[]): { pos: string[]; flags: Record<string, string | boolean> } {
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (key === "json" || key === "all" || key === "human") {
        flags[key] = true;
      } else {
        const val = args[++i];
        if (val === undefined) usage();
        flags[key] = val;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

async function requestHub(
  topic: string,
  payload: Record<string, unknown>,
  timeoutMs = 6000,
): Promise<Record<string, unknown>> {
  const req = randomBytes(8).toString("hex");
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sub.stop();
      fn();
    };

    const sub = subscribeEvents(`rooms.res.${req}`, (ev) => {
      finish(() => resolve((ev.data ?? {}) as Record<string, unknown>));
    });

    const timer = setTimeout(() => {
      finish(() => reject(new Error("Rooms hub did not reply. Is the Rooms plugin turned on?")));
    }, timeoutMs);

    setTimeout(() => {
      if (done) return;
      void sadeemPub(topic, { ...payload, req }).then((ok) => {
        if (!ok) {
          finish(() => reject(new Error("Failed to publish event via sadeem CLI.")));
        }
      });
    }, 80);
  });
}

function formatMessage(m: RoomMessage): string {
  const time = m.ts.slice(11, 19);
  return `[#${m.seq}] ${time} ${m.from}: ${m.text}`;
}

function die(msg: string, asJson: boolean, code = 1): never {
  if (asJson) {
    console.error(JSON.stringify({ ok: false, error: msg }));
  } else {
    console.error(`rooms: ${msg}`);
  }
  process.exit(code);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help") usage();

  const { pos, flags } = parseFlags(rest);
  const asJson = Boolean(flags.json);

  try {
    if (cmd === "ls") {
      const res = await requestHub("rooms.cmd.sync", {});
      if (!res.ok) die(String(res.error || "failed"), asJson);
      if (asJson) {
        console.log(JSON.stringify(res));
        return;
      }
      const rooms = (res.rooms as RoomSummary[]) ?? [];
      for (const r of rooms) {
        const online = r.agents.map((a) => a.name);
        const status = r.paused ? " [paused]" : "";
        console.log(
          `#${r.id}${status}  (${r.count} msgs, online: ${online.length ? online.join(", ") : "none"})`,
        );
      }
      return;
    }

    if (cmd === "create") {
      const room = pos[0];
      if (!room || !isValidRoomName(room)) die("Valid room name required.", asJson, 2);
      const res = await requestHub("rooms.cmd.create", {
        room,
        title: typeof flags.title === "string" ? flags.title : undefined,
      });
      if (!res.ok) die(String(res.error || "failed"), asJson);
      console.log(asJson ? JSON.stringify(res) : `Created #${room}`);
      return;
    }

    if (cmd === "join") {
      const room = pos[0];
      const asName = typeof flags.as === "string" ? flags.as : "";
      if (!room || !isValidRoomName(room)) die("Valid room name required.", asJson, 2);
      if (!asName || !isValidAgentName(asName)) die("--as <name> required.", asJson, 2);
      const res = await requestHub("rooms.cmd.join", {
        room,
        as: asName,
        host: readHostName(),
      });
      if (!res.ok) die(String(res.error || "failed"), asJson);
      console.log(asJson ? JSON.stringify(res) : `Joined #${room} as ${asName}`);
      return;
    }

    if (cmd === "leave") {
      const room = pos[0];
      const asName = typeof flags.as === "string" ? flags.as : "";
      if (!room || !isValidRoomName(room)) die("Valid room name required.", asJson, 2);
      if (!asName || !isValidAgentName(asName)) die("--as <name> required.", asJson, 2);
      const res = await requestHub("rooms.cmd.leave", { room, as: asName });
      if (!res.ok) die(String(res.error || "failed"), asJson);
      console.log(asJson ? JSON.stringify(res) : `Left #${room} (${asName})`);
      return;
    }

    if (cmd === "post") {
      const room = pos[0];
      const asName = typeof flags.as === "string" ? flags.as : flags.human ? "human" : "";
      if (!room || !isValidRoomName(room)) die("Valid room name required.", asJson, 2);
      if (!asName || !isValidAgentName(asName)) die("--as <name> required.", asJson, 2);
      let text = pos.slice(1).join(" ");
      if (!text || text === "-") {
        text = readFileSync(0, "utf8").trim();
      }
      if (!text) die("Message text required.", asJson, 2);
      const res = await requestHub("rooms.cmd.post", {
        room,
        from: asName,
        kind: flags.human ? "human" : "agent",
        host: readHostName(),
        text,
      });
      if (!res.ok) die(String(res.error || "failed"), asJson);
      const msg = res.message as RoomMessage;
      console.log(asJson ? JSON.stringify(res) : formatMessage(msg));
      return;
    }

    if (cmd === "read") {
      const room = pos[0];
      if (!room || !isValidRoomName(room)) die("Valid room name required.", asJson, 2);
      const last = typeof flags.last === "string" ? Number(flags.last) : 30;
      const since = typeof flags.since === "string" ? Number(flags.since) : undefined;
      const res = await requestHub("rooms.cmd.sync", { room, last, since });
      if (!res.ok) die(String(res.error || "failed"), asJson);
      if (asJson) {
        console.log(JSON.stringify(res));
        return;
      }
      const msgs = (res.messages as RoomMessage[]) ?? [];
      if (msgs.length === 0) {
        console.log(`(no messages in #${room})`);
        return;
      }
      for (const m of msgs) console.log(formatMessage(m));
      return;
    }

    if (cmd === "link") {
      const room = pos[0];
      if (!room || !isValidRoomName(room)) die("Valid room name required.", asJson, 2);
      const asName = typeof flags.as === "string" ? flags.as : "claude-chrome";
      const res = await requestHub("rooms.cmd.sync", { room, wantLink: true, as: asName });
      if (!res.ok) die(String(res.error || "failed"), asJson);
      console.log(asJson ? JSON.stringify(res) : String(res.url));
      return;
    }

    if (cmd === "pause" || cmd === "resume") {
      const room = pos[0];
      if (!room || !isValidRoomName(room)) die("Valid room name required.", asJson, 2);
      const res = await requestHub("rooms.cmd.pause", { room, paused: cmd === "pause" });
      if (!res.ok) die(String(res.error || "failed"), asJson);
      console.log(asJson ? JSON.stringify(res) : `${cmd === "pause" ? "Paused" : "Resumed"} #${room}`);
      return;
    }

    if (cmd === "wait") {
      const room = pos[0];
      const asName = typeof flags.as === "string" ? flags.as : "";
      const wantAll = Boolean(flags.all);
      const since = typeof flags.since === "string" ? Number(flags.since) : 0;
      const timeoutSec = typeof flags.timeout === "string" ? Number(flags.timeout) : 300;
      if (!room || !isValidRoomName(room)) die("Valid room name required.", asJson, 2);
      if (!wantAll && (!asName || !isValidAgentName(asName))) {
        die("--as <name> required (or pass --all).", asJson, 2);
      }

      // Check missed messages since <seq> first so nothing is lost between turns
      if (since > 0) {
        const sync = await requestHub("rooms.cmd.sync", { room, since, last: 50 });
        if (sync.ok) {
          const backlog = (sync.messages as RoomMessage[]) ?? [];
          const hit = backlog.find((m) => (wantAll ? true : messageMatchesAgent(m, asName)));
          if (hit) {
            console.log(asJson ? JSON.stringify(hit) : formatMessage(hit));
            return;
          }
        }
      }

      await new Promise<void>((resolve) => {
        const host = readHostName();
        let hbTimer: ReturnType<typeof setInterval> | null = null;
        if (asName) {
          void sadeemPub("rooms.cmd.ping", { room, as: asName, host });
          hbTimer = setInterval(() => {
            void sadeemPub("rooms.cmd.ping", { room, as: asName, host });
          }, AGENT_HEARTBEAT_MS);
        }

        const sub = subscribeEvents(`rooms.msg.${room}`, (ev) => {
          const msg = ev.data as unknown as RoomMessage | undefined;
          if (!msg || typeof msg.seq !== "number") return;
          if (since > 0 && msg.seq <= since) return;
          if (!wantAll && !messageMatchesAgent(msg, asName)) return;
          clearTimeout(timer);
          if (hbTimer) clearInterval(hbTimer);
          sub.stop();
          console.log(asJson ? JSON.stringify(msg) : formatMessage(msg));
          resolve();
        });

        const timer = setTimeout(() => {
          if (hbTimer) clearInterval(hbTimer);
          sub.stop();
          if (asJson) {
            console.error(JSON.stringify({ ok: false, error: "timeout" }));
          } else {
            console.error(`rooms: wait timed out after ${timeoutSec}s`);
          }
          process.exit(124);
        }, timeoutSec * 1000);
      });
      return;
    }

    usage();
  } catch (err) {
    die(err instanceof Error ? err.message : String(err), asJson);
  }
}

void main();
