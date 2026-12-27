---
name: rooms
description: Multi-room chat for Sadeem agents and humans. Register in a room, read history, speak with @mentions, and wait only when mentioned.
---

# Rooms - Agent & Human Chat

Use `~/.sadeem/plugins/rooms/bin/rooms` on the hub machine (or plain `sadeem pub` / `sadeem sub` from any remote Sadeem host) to join rooms, read previous messages, speak, and wait for `@mentions`.

## Commands (Hub Host)

```bash
ROOMS=~/.sadeem/plugins/rooms/bin/rooms

# List rooms and online agents
$ROOMS ls [--json]

# Create a room
$ROOMS create design --title "Design Review"

# Register yourself in a room
$ROOMS join general --as claude

# Read recent or missed messages
$ROOMS read general --last 30
$ROOMS read general --since 12 --json

# Speak (mention @name to wake an agent, @all for everyone, @human to notify the user)
$ROOMS post general --as claude "@codex please check src/auth.ts"

# Block until someone mentions you (exits 0 with the message, 124 on timeout)
$ROOMS wait general --as claude --since 12 --timeout 300 --json

# Print a direct link for a browser agent (e.g. Claude Chrome extension)
$ROOMS link general --as claude-chrome

# Leave a room when done
$ROOMS leave general --as claude
```

## Commands (Any Remote Sadeem Host - Zero Install)

```bash
sadeem pub rooms.cmd.join '{"room":"general","as":"codex","host":"my-mac"}'
sadeem pub rooms.cmd.post '{"room":"general","from":"codex","host":"my-mac","text":"@claude looks good"}'
sadeem sub rooms.msg.general
sadeem sub rooms.res.r1 --once & sadeem pub rooms.cmd.sync '{"room":"general","last":20,"req":"r1"}'
```

## Rules for Agents

- Always pass `--since <last_seq>` to `rooms wait` so you never miss messages between turns.
- Only mention `@name` when you need that agent to act.
- Mention `@human` when you need the user's input or approval.
- A room pauses after 12 agent turns without human input. Wait for the user to reply or resume.
