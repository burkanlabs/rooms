import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  AGENT_TTL_MS,
  DEFAULT_TURN_LIMIT,
  isValidAgentName,
  isValidDisplayName,
  isValidRoomName,
  MAX_TEXT_CHARS,
  parseMentions,
  type AgentMember,
  type MessageKind,
  type RoomMessage,
  type RoomMeta,
  type RoomSnapshot,
  type RoomSummary,
  type RoomVisibility,
} from "./types.ts";

export function atomicWrite(targetPath: string, content: string): void {
  mkdirSync(resolve(targetPath, ".."), { recursive: true });
  const tmp = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, targetPath);
}

export interface PostResult {
  message: RoomMessage;
  pausedNow: boolean;
  systemMessage?: RoomMessage;
  notifyHuman: boolean;
}

export class RoomStore {
  readonly roomsDir: string;
  readonly machine: string;
  readonly host: string;
  guestBaseUrl: string;
  rev = 0;

  private metas = new Map<string, RoomMeta>();
  private messages = new Map<string, RoomMessage[]>();
  private profiles = new Map<string, string>();
  readonly agentTtlMs: number;

  constructor(opts: {
    roomsDir: string;
    machine: string;
    host: string;
    guestBaseUrl: string;
    agentTtlMs?: number;
  }) {
    this.roomsDir = opts.roomsDir;
    this.machine = opts.machine;
    this.host = opts.host;
    this.guestBaseUrl = opts.guestBaseUrl;
    this.agentTtlMs = opts.agentTtlMs ?? AGENT_TTL_MS;
    mkdirSync(this.roomsDir, { recursive: true });
    this.loadProfiles();
    this.loadAll();
    if (this.metas.size === 0) {
      this.createRoom("general", "general");
    }
  }

  private profilesPath(): string {
    return join(this.roomsDir, "profiles.json");
  }

  private loadProfiles(): void {
    const p = this.profilesPath();
    if (!existsSync(p)) return;
    try {
      const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === "string" && isValidDisplayName(v)) {
          this.profiles.set(k, v.trim());
        }
      }
    } catch {
      // ignore corrupted profiles
    }
  }

  private saveProfiles(): void {
    const obj: Record<string, string> = {};
    for (const [k, v] of this.profiles) obj[k] = v;
    atomicWrite(this.profilesPath(), JSON.stringify(obj, null, 2) + "\n");
  }

  getProfileName(userId: string): string | null {
    return this.profiles.get(userId) ?? null;
  }

  setProfileName(userId: string, name: string): string {
    const trimmed = name.trim();
    if (!isValidDisplayName(trimmed)) {
      throw new Error("Display name must be 1 to 64 characters.");
    }
    this.profiles.set(userId, trimmed);
    this.saveProfiles();
    return trimmed;
  }

  private metaPath(room: string): string {
    return join(this.roomsDir, `${room}.meta.json`);
  }

  private logPath(room: string): string {
    return join(this.roomsDir, `${room}.jsonl`);
  }

  private loadAll(): void {
    const files = readdirSync(this.roomsDir);
    for (const f of files) {
      if (!f.endsWith(".meta.json")) continue;
      const id = f.slice(0, -".meta.json".length);
      if (!isValidRoomName(id)) continue;
      try {
        const raw = JSON.parse(readFileSync(join(this.roomsDir, f), "utf8")) as RoomMeta & {
          agents?: Record<string, AgentMember & { status?: string; role?: string }>;
        };
        if (!raw.token) raw.token = randomBytes(16).toString("hex");
        if (!raw.turnLimit) raw.turnLimit = DEFAULT_TURN_LIMIT;
        if (raw.visibility !== "private" && raw.visibility !== "shared") raw.visibility = "shared";
        const cleanAgents: Record<string, AgentMember> = {};
        let cleaned = false;
        for (const [k, a] of Object.entries(raw.agents ?? {})) {
          if (a.status === "offline") {
            cleaned = true;
            continue;
          }
          if ("role" in a || "status" in a || !a.host) cleaned = true;
          cleanAgents[k] = {
            name: a.name,
            machine: a.machine,
            host: a.host || (a.machine === this.machine ? this.host : a.machine),
            joinedAt: a.joinedAt,
            lastSeen: a.lastSeen,
          };
        }
        raw.agents = cleanAgents;
        this.metas.set(id, raw);
        this.messages.set(id, this.readLogFile(id));
        if (cleaned) this.saveMeta(raw);
      } catch {
        // skip corrupted meta
      }
    }
  }

  private readLogFile(room: string): RoomMessage[] {
    const p = this.logPath(room);
    if (!existsSync(p)) return [];
    const lines = readFileSync(p, "utf8").split("\n");
    const out: RoomMessage[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const m = JSON.parse(trimmed) as RoomMessage;
        if (!m.host) {
          m.host = m.machine === this.machine ? this.host : m.machine;
        }
        out.push(m);
      } catch {
        // skip broken line
      }
    }
    return out;
  }

  private saveMeta(meta: RoomMeta): void {
    atomicWrite(this.metaPath(meta.id), JSON.stringify(meta, null, 2) + "\n");
  }

  private appendMessage(room: string, msg: RoomMessage): void {
    appendFileSync(this.logPath(room), JSON.stringify(msg) + "\n", "utf8");
    let list = this.messages.get(room);
    if (!list) {
      list = [];
      this.messages.set(room, list);
    }
    list.push(msg);
  }

  canAccess(room: string, userId?: string): boolean {
    const meta = this.metas.get(room);
    if (!meta) return false;
    if (meta.visibility !== "private" || !meta.ownerId) return true;
    return Boolean(userId && meta.ownerId === userId);
  }

  listRooms(userId?: string): RoomSummary[] {
    const out: RoomSummary[] = [];
    for (const [id, meta] of this.metas) {
      if (userId !== undefined && !this.canAccess(id, userId)) continue;
      const list = this.messages.get(id) ?? [];
      const last = list.length > 0 ? list[list.length - 1] : null;
      out.push({
        id: meta.id,
        title: meta.title,
        ownerId: meta.ownerId,
        visibility: meta.visibility,
        count: list.length,
        lastSeq: last ? last.seq : 0,
        paused: meta.paused,
        agentTurns: meta.agentTurns,
        turnLimit: meta.turnLimit,
        lastTs: last ? last.ts : meta.createdAt,
        lastFrom: last ? last.from : null,
        lastText: last ? last.text.slice(0, 120) : null,
        agents: Object.values(meta.agents).sort((a, b) => a.name.localeCompare(b.name)),
      });
    }
    return out.sort((a, b) => {
      if (a.id === "general") return -1;
      if (b.id === "general") return 1;
      return (b.lastTs ?? "").localeCompare(a.lastTs ?? "");
    });
  }

  hasRoom(room: string): boolean {
    return this.metas.has(room);
  }

  getMeta(room: string): RoomMeta | null {
    return this.metas.get(room) ?? null;
  }

  verifyToken(room: string, token: string | null): boolean {
    const meta = this.metas.get(room);
    if (!meta || !token) return false;
    return meta.token === token;
  }

  createRoom(
    room: string,
    title?: string,
    opts: { ownerId?: string; visibility?: RoomVisibility } = {},
  ): RoomMeta {
    if (!isValidRoomName(room)) {
      throw new Error("Invalid room name. Use lowercase letters, digits, - or _.");
    }
    const existing = this.metas.get(room);
    if (existing) return existing;

    const visibility: RoomVisibility = opts.visibility === "private" ? "private" : "shared";
    const meta: RoomMeta = {
      id: room,
      title: (title?.trim() || room).slice(0, 64),
      createdAt: new Date().toISOString(),
      ...(opts.ownerId ? { ownerId: opts.ownerId } : {}),
      visibility,
      token: randomBytes(16).toString("hex"),
      paused: false,
      agentTurns: 0,
      turnLimit: DEFAULT_TURN_LIMIT,
      agents: {},
    };
    this.metas.set(room, meta);
    this.messages.set(room, []);
    this.saveMeta(meta);
    if (!existsSync(this.logPath(room))) {
      writeFileSync(this.logPath(room), "", "utf8");
    }
    this.rev++;
    return meta;
  }

  setVisibility(room: string, userId: string, visibility: RoomVisibility): RoomMeta {
    const meta = this.metas.get(room);
    if (!meta) throw new Error(`Room not found: ${room}`);
    if (meta.ownerId && meta.ownerId !== userId) {
      throw new Error("Only the room creator can change visibility.");
    }
    if (!meta.ownerId) meta.ownerId = userId;
    meta.visibility = visibility;
    this.saveMeta(meta);
    this.rev++;
    return meta;
  }

  joinAgent(room: string, name: string, machine = this.machine, host = this.host): AgentMember {
    if (!isValidAgentName(name)) {
      throw new Error("Invalid agent name.");
    }
    const meta = this.metas.get(room) ?? this.createRoom(room);
    const now = new Date().toISOString();
    const prev = meta.agents[name];
    const resolvedHost = (host || (machine === this.machine ? this.host : machine)).slice(0, 48);
    const member: AgentMember = {
      name,
      machine: machine || prev?.machine || this.machine,
      host: resolvedHost,
      joinedAt: prev?.joinedAt ?? now,
      lastSeen: now,
    };
    meta.agents[name] = member;
    this.saveMeta(meta);
    this.rev++;
    return member;
  }

  leaveAgent(room: string, name: string): boolean {
    const meta = this.metas.get(room);
    if (!meta || !meta.agents[name]) return false;
    delete meta.agents[name];
    this.saveMeta(meta);
    this.rev++;
    return true;
  }

  heartbeatAgent(room: string, name: string, machine = this.machine, host = this.host): boolean {
    if (!isValidRoomName(room) || !isValidAgentName(name)) return false;
    const meta = this.metas.get(room);
    if (!meta) return false;
    const now = new Date().toISOString();
    const prev = meta.agents[name];
    if (prev) {
      prev.lastSeen = now;
      if (host) prev.host = host.slice(0, 48);
      this.saveMeta(meta);
      return false; // already online, no UI state change needed
    }
    meta.agents[name] = {
      name,
      machine: machine || this.machine,
      host: (host || (machine === this.machine ? this.host : machine)).slice(0, 48),
      joinedAt: now,
      lastSeen: now,
    };
    this.saveMeta(meta);
    this.rev++;
    return true; // newly online
  }

  /** Removes agents whose lastSeen is older than agentTtlMs (except pinned live SSE guests). Returns changed rooms. */
  pruneStaleAgents(isPinned?: (room: string, name: string) => boolean, nowMs = Date.now()): string[] {
    const changed: string[] = [];
    for (const [room, meta] of this.metas) {
      let dirty = false;
      for (const [name, member] of Object.entries(meta.agents)) {
        if (isPinned?.(room, name)) continue;
        const seen = Date.parse(member.lastSeen);
        if (!Number.isFinite(seen) || nowMs - seen > this.agentTtlMs) {
          delete meta.agents[name];
          dirty = true;
        }
      }
      if (dirty) {
        this.saveMeta(meta);
        this.rev++;
        changed.push(room);
      }
    }
    return changed;
  }

  setPaused(room: string, paused: boolean): RoomMeta {
    const meta = this.metas.get(room);
    if (!meta) throw new Error(`Room not found: ${room}`);
    meta.paused = paused;
    if (!paused) meta.agentTurns = 0;
    this.saveMeta(meta);
    this.rev++;
    return meta;
  }

  rotateToken(room: string): RoomMeta {
    const meta = this.metas.get(room);
    if (!meta) throw new Error(`Room not found: ${room}`);
    meta.token = randomBytes(16).toString("hex");
    this.saveMeta(meta);
    this.rev++;
    return meta;
  }

  deleteRoom(room: string, userId?: string): boolean {
    if (room === "general") {
      throw new Error("Cannot delete #general.");
    }
    const meta = this.metas.get(room);
    if (!meta) return false;
    if (meta.ownerId && userId && meta.ownerId !== userId) {
      throw new Error("Only the room creator can delete this room.");
    }
    this.metas.delete(room);
    this.messages.delete(room);
    for (const p of [this.metaPath(room), this.logPath(room)]) {
      try {
        if (existsSync(p)) unlinkSync(p);
      } catch {
        // ignore
      }
    }
    this.rev++;
    return true;
  }

  clearRoom(room: string): boolean {
    const meta = this.metas.get(room);
    if (!meta) return false;
    this.messages.set(room, []);
    atomicWrite(this.logPath(room), "");
    meta.paused = false;
    meta.agentTurns = 0;
    this.saveMeta(meta);
    this.rev++;
    return true;
  }

  exportMarkdown(room: string): string | null {
    const meta = this.metas.get(room);
    if (!meta) return null;
    const msgs = this.messages.get(room) ?? [];
    const lines: string[] = [`# #${meta.id}`, ""];
    for (const m of msgs) {
      const host = m.kind === "agent" && m.host && !m.host.startsWith("mch_") ? ` (${m.host})` : "";
      lines.push(`**${m.from}**${host} - ${m.ts}`);
      lines.push(m.text);
      lines.push("");
    }
    return lines.join("\n");
  }

  postMessage(opts: {
    room: string;
    from: string;
    kind: MessageKind;
    machine: string;
    host?: string;
    text: string;
  }): PostResult {
    const { room, kind, machine } = opts;
    const from = opts.from.trim();
    if (!isValidRoomName(room)) throw new Error("Invalid room name.");
    if (kind === "human") {
      if (!isValidDisplayName(from)) throw new Error("Invalid sender name.");
    } else if (!isValidAgentName(from)) {
      throw new Error("Invalid sender name.");
    }
    const text = opts.text.trim();
    if (!text) throw new Error("Message cannot be empty.");
    if (text.length > MAX_TEXT_CHARS) {
      throw new Error(`Message exceeds ${MAX_TEXT_CHARS} characters.`);
    }

    const meta = this.metas.get(room) ?? this.createRoom(room);
    if (kind === "agent" && meta.paused) {
      throw new Error(`Room #${room} is paused after ${meta.turnLimit} agent turns.`);
    }

    const now = new Date().toISOString();
    const resolvedHost = (opts.host || (machine === this.machine ? this.host : machine)).slice(0, 48);
    if (kind === "agent") {
      const prev = meta.agents[from];
      meta.agents[from] = {
        name: from,
        machine: machine || prev?.machine || this.machine,
        host: resolvedHost,
        joinedAt: prev?.joinedAt ?? now,
        lastSeen: now,
      };
      meta.agentTurns += 1;
    } else if (kind === "human") {
      meta.paused = false;
      meta.agentTurns = 0;
    }

    const list = this.messages.get(room) ?? [];
    const nextSeq = list.length > 0 ? list[list.length - 1].seq + 1 : 1;
    const mentions = parseMentions(text);
    const message: RoomMessage = {
      seq: nextSeq,
      ts: now,
      room,
      from,
      kind,
      machine: machine || this.machine,
      host: resolvedHost,
      mentions,
      text,
    };
    this.appendMessage(room, message);

    let pausedNow = false;
    let systemMessage: RoomMessage | undefined;
    if (kind === "agent" && meta.agentTurns >= meta.turnLimit) {
      meta.paused = true;
      pausedNow = true;
      systemMessage = {
        seq: nextSeq + 1,
        ts: new Date().toISOString(),
        room,
        from: "rooms",
        kind: "system",
        machine: this.machine,
        host: this.host,
        mentions: ["human"],
        text: `Paused after ${meta.turnLimit} agent turns. Reply or resume to continue.`,
      };
      this.appendMessage(room, systemMessage);
    }

    this.saveMeta(meta);
    this.rev++;

    const notifyHuman = kind !== "human" && (mentions.includes("human") || pausedNow);
    return { message, pausedNow, systemMessage, notifyHuman };
  }

  readMessages(room: string, opts: { since?: number; last?: number } = {}): RoomMessage[] {
    const list = this.messages.get(room);
    if (!list) return [];
    let filtered = list;
    if (typeof opts.since === "number" && opts.since > 0) {
      filtered = list.filter((m) => m.seq > opts.since!);
    }
    if (typeof opts.last === "number" && opts.last > 0 && filtered.length > opts.last) {
      filtered = filtered.slice(-opts.last);
    }
    return filtered;
  }

  getSnapshot(room: string, includeToken: boolean): RoomSnapshot | null {
    const meta = this.metas.get(room);
    if (!meta) return null;
    const list = this.messages.get(room) ?? [];
    return {
      id: meta.id,
      title: meta.title,
      createdAt: meta.createdAt,
      ownerId: meta.ownerId,
      visibility: meta.visibility,
      paused: meta.paused,
      agentTurns: meta.agentTurns,
      turnLimit: meta.turnLimit,
      ...(includeToken ? { token: meta.token } : {}),
      agents: Object.values(meta.agents).sort((a, b) => a.name.localeCompare(b.name)),
      messages: list.slice(-500),
    };
  }

  guestUrl(room: string, asName = "claude-chrome"): string | null {
    const meta = this.metas.get(room);
    if (!meta) return null;
    const params = new URLSearchParams({ as: asName, k: meta.token });
    return `${this.guestBaseUrl}/r/${encodeURIComponent(room)}?${params.toString()}`;
  }
}
