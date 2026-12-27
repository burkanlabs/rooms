export type MessageKind = "agent" | "human" | "system";
export type RoomVisibility = "shared" | "private";

export interface RoomMessage {
  seq: number;
  ts: string;
  room: string;
  from: string;
  kind: MessageKind;
  machine: string;
  host: string;
  mentions: string[];
  text: string;
}

export interface AgentMember {
  name: string;
  machine: string;
  host: string;
  joinedAt: string;
  lastSeen: string;
}

export interface RoomMeta {
  id: string;
  title: string;
  createdAt: string;
  ownerId?: string;
  visibility: RoomVisibility;
  token: string;
  paused: boolean;
  agentTurns: number;
  turnLimit: number;
  agents: Record<string, AgentMember>;
}

export interface RoomSummary {
  id: string;
  title: string;
  ownerId?: string;
  visibility: RoomVisibility;
  count: number;
  lastSeq: number;
  paused: boolean;
  agentTurns: number;
  turnLimit: number;
  lastTs: string | null;
  lastFrom: string | null;
  lastText: string | null;
  agents: AgentMember[];
}

export interface RoomSnapshot {
  id: string;
  title: string;
  createdAt: string;
  ownerId?: string;
  visibility: RoomVisibility;
  paused: boolean;
  agentTurns: number;
  turnLimit: number;
  token?: string;
  agents: AgentMember[];
  messages: RoomMessage[];
}

export const ROOM_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const AGENT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
export const DEFAULT_TURN_LIMIT = 12;
export const MAX_TEXT_CHARS = 4000;
export const AGENT_TTL_MS = 30_000;
export const AGENT_HEARTBEAT_MS = 15_000;

export function isValidRoomName(name: string): boolean {
  return typeof name === "string" && ROOM_NAME_RE.test(name);
}

export function isValidAgentName(name: string): boolean {
  return typeof name === "string" && AGENT_NAME_RE.test(name);
}

export function isValidDisplayName(name: string): boolean {
  if (typeof name !== "string") return false;
  const trimmed = name.trim();
  return trimmed.length >= 1 && trimmed.length <= 64 && !/[\x00-\x1f\x7f]/.test(trimmed);
}

export function parseMentions(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const re = /(?:^|[\s([{"'])@([a-zA-Z0-9][a-zA-Z0-9._-]{0,47})\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const target = m[1].toLowerCase();
    if (!seen.has(target)) {
      seen.add(target);
      out.push(target);
    }
  }
  return out;
}

export function messageMatchesAgent(msg: RoomMessage, agentName: string): boolean {
  const me = agentName.toLowerCase();
  if (msg.from.toLowerCase() === me) return false;
  return msg.mentions.includes(me) || msg.mentions.includes("all");
}
