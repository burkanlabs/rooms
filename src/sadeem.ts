import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";

export interface SadeemEvent {
  topic: string;
  machine?: string;
  device?: string;
  origin?: string;
  session?: string;
  ts?: string;
  data?: Record<string, unknown>;
}

export function readMachineId(): string {
  const profileDir =
    process.env.SADEEM_PROFILE_DIR || join(homedir(), ".sadeem", "profiles", "default");
  const path = join(profileDir, "machine.id");
  if (!existsSync(path)) return "local";
  return readFileSync(path, "utf8").trim() || "local";
}

export function readHostName(): string {
  return hostname().replace(/\.local$/, "") || "local";
}

export function detectTailscaleIp(): string | null {
  try {
    const res = spawnSync("tailscale", ["ip", "-4"], {
      encoding: "utf8",
      timeout: 2000,
    });
    if (res.status === 0 && res.stdout) {
      const ip = res.stdout.trim().split(/\r?\n/)[0]?.trim();
      if (ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip;
    }
  } catch {
    // tailscale not installed
  }
  return null;
}

export async function sadeemPub(topic: string, data?: unknown): Promise<boolean> {
  const args = ["pub", topic];
  if (data !== undefined) {
    args.push(JSON.stringify(data));
  }
  return new Promise((resolve) => {
    const child = spawn("sadeem", args, { stdio: ["ignore", "ignore", "pipe"] });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

export async function sadeemNotify(title: string, body: string): Promise<boolean> {
  const shortBody = body.length > 140 ? `${body.slice(0, 137)}...` : body;
  return new Promise((resolve) => {
    const child = spawn("sadeem", ["notify", "--title", title, shortBody], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

export function subscribeEvents(
  pattern: string,
  onEvent: (ev: SadeemEvent) => void,
  onExit?: (code: number | null) => void,
): { stop: () => void } {
  const child = spawn("sadeem", ["sub", pattern], {
    stdio: ["ignore", "pipe", "pipe"],
  });

  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as SadeemEvent;
        onEvent(parsed);
      } catch {
        // ignore malformed line
      }
    }
  });

  child.on("close", (code) => {
    onExit?.(code);
  });

  return {
    stop() {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    },
  };
}
