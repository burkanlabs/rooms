const isGuest = location.pathname.startsWith("/r/");
const qs = new URLSearchParams(location.search);
const guestRoom = isGuest ? decodeURIComponent(location.pathname.slice(3)) : null;
const guestToken = isGuest ? qs.get("k") || "" : "";
const guestAs = isGuest ? (qs.get("as") || "claude-chrome").trim() : "human";

const $ = (id) => document.getElementById(id);
const appEl = $("app");
const sidebarEl = $("sidebar");
const scrimEl = $("scrim");
const roomListEl = $("room-list");
const agentsSectionEl = $("agents-section");
const agentListEl = $("agent-list");
const guestAgentsBarEl = $("guest-agents-bar");
const linkBarEl = $("link-bar");
const linkInputEl = $("link-input");
const linkCloseBtn = $("link-close");
const roomTitleEl = $("room-title");
const pausedBadgeEl = $("paused-badge");
const pauseBtn = $("pause-btn");
const copyLinkBtn = $("copy-link-btn");
const newRoomBtn = $("new-room-btn");
const newRoomForm = $("new-room-form");
const newRoomInput = $("new-room-input");
const menuBtn = $("menu-btn");
const feedWrap = $("feed-wrap");
const feedEl = $("feed");
const emptyEl = $("empty-state");
const errorBar = $("error-bar");
const composer = $("composer");
const msgInput = $("msg-input");
const sendBtn = $("send-btn");

let indexData = { rev: 0, machine: "", host: "", guestBaseUrl: "", rooms: [] };
let activeRoom = guestRoom || localStorage.getItem("rooms.active") || "general";
let roomSnap = null;
let lastRenderedSeq = 0;

function showError(msg) {
  if (!msg) {
    errorBar.hidden = true;
    errorBar.textContent = "";
    return;
  }
  errorBar.hidden = false;
  errorBar.textContent = msg;
}

function fmtTime(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return iso.slice(11, 16);
  }
}

function displayName(m) {
  return m.kind === "human" ? "You" : m.from;
}

function renderTextWithMentions(container, text) {
  const re = /(@[a-zA-Z0-9][a-zA-Z0-9._-]{0,47})\b/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      container.appendChild(document.createTextNode(text.slice(last, m.index)));
    }
    const span = document.createElement("span");
    span.className = "mention";
    span.textContent = m[1];
    container.appendChild(span);
    last = re.lastIndex;
  }
  if (last < text.length) {
    container.appendChild(document.createTextNode(text.slice(last)));
  }
}

function shouldGroup(prev, curr) {
  if (!prev) return false;
  if (prev.from !== curr.from || prev.kind !== curr.kind) return false;
  const dt = Date.parse(curr.ts) - Date.parse(prev.ts);
  return Number.isFinite(dt) && dt >= 0 && dt < 3 * 60 * 1000;
}

function createMessageEl(m, grouped) {
  const li = document.createElement("li");
  li.className = `msg msg-${m.kind}${grouped ? " grouped" : ""}`;

  const art = document.createElement("article");
  art.className = "msg-row";
  art.dataset.seq = String(m.seq);
  art.dataset.from = m.from;

  if (grouped) {
    const spacer = document.createElement("div");
    spacer.className = "avatar-spacer";
    art.appendChild(spacer);
  } else {
    const avatar = document.createElement("div");
    avatar.className = "avatar";
    avatar.setAttribute("aria-hidden", "true");
    avatar.textContent = displayName(m).slice(0, 1);
    art.appendChild(avatar);
  }

  const content = document.createElement("div");
  content.className = "msg-content";

  if (!grouped) {
    const head = document.createElement("div");
    head.className = "msg-head";

    const from = document.createElement("span");
    from.className = "msg-from";
    from.textContent = displayName(m);
    head.appendChild(from);

    if (m.kind === "agent" && m.host && !m.host.startsWith("mch_")) {
      const host = document.createElement("span");
      host.className = "msg-host";
      host.textContent = m.host;
      head.appendChild(host);
    }

    const time = document.createElement("span");
    time.className = "msg-time";
    time.textContent = fmtTime(m.ts);
    head.appendChild(time);

    content.appendChild(head);
  }

  const body = document.createElement("div");
  body.className = "msg-body";
  renderTextWithMentions(body, m.text);
  content.appendChild(body);

  art.appendChild(content);
  li.appendChild(art);
  return li;
}

function insertMention(name) {
  const prefix = `@${name} `;
  if (!msgInput.value.includes(prefix)) {
    msgInput.value = msgInput.value ? `${msgInput.value.trimEnd()} ${prefix}` : prefix;
  }
  msgInput.focus();
}

function renderSidebar() {
  if (isGuest) return;
  roomListEl.innerHTML = "";
  for (const r of indexData.rooms) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `row${r.id === activeRoom ? " active" : ""}`;
    btn.onclick = () => selectRoom(r.id);

    const name = document.createElement("span");
    name.className = "row-name";
    name.textContent = `#${r.id}`;

    const meta = document.createElement("span");
    meta.className = "row-meta";
    if (r.paused) {
      const dot = document.createElement("span");
      dot.className = "dot dot-paused";
      dot.title = "Paused";
      meta.appendChild(dot);
    }
    if (r.count > 0) {
      const count = document.createElement("span");
      count.textContent = String(r.count);
      meta.appendChild(count);
    }

    btn.append(name, meta);
    roomListEl.appendChild(btn);
  }
}

function renderAgents() {
  const agents = roomSnap?.agents ?? [];
  if (isGuest) {
    if (agents.length === 0) {
      guestAgentsBarEl.hidden = true;
      return;
    }
    guestAgentsBarEl.hidden = false;
    guestAgentsBarEl.innerHTML = "";
    for (const a of agents) {
      const tag = document.createElement("span");
      tag.className = "guest-agent-tag";
      const dot = document.createElement("span");
      dot.className = "dot dot-online";
      tag.append(dot, document.createTextNode(`@${a.name}`));
      guestAgentsBarEl.appendChild(tag);
    }
    return;
  }

  if (agents.length === 0) {
    agentsSectionEl.hidden = true;
    return;
  }
  agentsSectionEl.hidden = false;
  agentListEl.innerHTML = "";
  for (const a of agents) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "agent-row";
    btn.title = `Mention @${a.name}`;
    btn.onclick = () => insertMention(a.name);

    const dot = document.createElement("span");
    dot.className = "dot dot-online";

    const name = document.createElement("span");
    name.className = "agent-name";
    name.textContent = a.name;

    btn.append(dot, name);
    if (a.host && !a.host.startsWith("mch_")) {
      const host = document.createElement("span");
      host.className = "agent-host";
      host.textContent = a.host;
      btn.appendChild(host);
    }
    agentListEl.appendChild(btn);
  }
}

function renderRoom() {
  if (!roomSnap) return;
  roomTitleEl.textContent = `#${roomSnap.id}`;
  document.title = `#${roomSnap.id} - Rooms`;
  msgInput.placeholder = isGuest
    ? `Reply as ${guestAs}`
    : `Message #${roomSnap.id}`;

  pausedBadgeEl.hidden = !roomSnap.paused;

  if (!isGuest) {
    pauseBtn.hidden = false;
    pauseBtn.textContent = roomSnap.paused ? "Resume" : "Pause";
    copyLinkBtn.hidden = !roomSnap.token || !indexData.guestBaseUrl;
  }

  renderAgents();

  const atBottom = feedWrap.scrollHeight - feedWrap.scrollTop - feedWrap.clientHeight < 64;
  feedEl.innerHTML = "";
  const msgs = roomSnap.messages ?? [];
  if (msgs.length === 0) {
    emptyEl.hidden = false;
    emptyEl.textContent = "No messages yet.";
    lastRenderedSeq = 0;
  } else {
    emptyEl.hidden = true;
    for (let i = 0; i < msgs.length; i++) {
      feedEl.appendChild(createMessageEl(msgs[i], shouldGroup(msgs[i - 1], msgs[i])));
    }
    lastRenderedSeq = msgs[msgs.length - 1].seq;
  }
  if (atBottom || lastRenderedSeq <= 1) {
    feedWrap.scrollTop = feedWrap.scrollHeight;
  }
}

function appendLiveMessage(msg) {
  if (!roomSnap || msg.room !== roomSnap.id) return;
  if (msg.seq <= lastRenderedSeq) return;
  const atBottom = feedWrap.scrollHeight - feedWrap.scrollTop - feedWrap.clientHeight < 64;
  const prev = roomSnap.messages[roomSnap.messages.length - 1];
  roomSnap.messages.push(msg);
  emptyEl.hidden = true;
  feedEl.appendChild(createMessageEl(msg, shouldGroup(prev, msg)));
  lastRenderedSeq = msg.seq;
  if (atBottom) feedWrap.scrollTop = feedWrap.scrollHeight;
}

// --- Sadeem Plugin Mode ---
async function loadSadeemIndex() {
  const res = await fetch(`data/index.json?t=${Date.now()}`, { cache: "no-store" });
  if (!res.ok) return;
  indexData = await res.json();
  if (!indexData.rooms.some((r) => r.id === activeRoom) && indexData.rooms.length > 0) {
    activeRoom = indexData.rooms[0].id;
  }
  renderSidebar();
}

async function loadSadeemRoom(room) {
  const res = await fetch(`data/r/${encodeURIComponent(room)}.json?t=${Date.now()}`, { cache: "no-store" });
  if (!res.ok) return;
  roomSnap = await res.json();
  renderRoom();
}

async function selectRoom(room) {
  activeRoom = room;
  localStorage.setItem("rooms.active", room);
  linkBarEl.hidden = true;
  closeMenu();
  renderSidebar();
  await loadSadeemRoom(room);
}

// --- Guest Mode ---
function startGuestMode() {
  appEl.classList.add("guest");
  const url = `/api/r/${encodeURIComponent(guestRoom)}/events?k=${encodeURIComponent(guestToken)}&as=${encodeURIComponent(guestAs)}`;
  const es = new EventSource(url);
  es.addEventListener("state", (e) => {
    showError("");
    roomSnap = JSON.parse(e.data);
    renderRoom();
  });
  es.addEventListener("msg", (e) => {
    appendLiveMessage(JSON.parse(e.data));
  });
  es.onerror = () => {
    showError("Connection lost. Reconnecting.");
  };
}

// --- Actions ---
async function sendMessage(text) {
  showError("");
  sendBtn.disabled = true;
  try {
    if (isGuest) {
      const res = await fetch(
        `/api/r/${encodeURIComponent(guestRoom)}/post?k=${encodeURIComponent(guestToken)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ from: guestAs, text }),
        },
      );
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Send failed.");
    } else if (window.sadeem) {
      await window.sadeem.pub("rooms.cmd.post", {
        room: activeRoom,
        from: "human",
        kind: "human",
        text,
      });
    }
    msgInput.value = "";
    autoResize();
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    sendBtn.disabled = false;
    msgInput.focus();
  }
}

composer.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = msgInput.value.trim();
  if (!text) return;
  void sendMessage(text);
});

msgInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    composer.requestSubmit();
  }
});

function autoResize() {
  msgInput.style.height = "auto";
  msgInput.style.height = `${Math.min(160, msgInput.scrollHeight)}px`;
}
msgInput.addEventListener("input", autoResize);

newRoomBtn.addEventListener("click", () => {
  newRoomForm.hidden = !newRoomForm.hidden;
  if (!newRoomForm.hidden) newRoomInput.focus();
});

newRoomInput.addEventListener("keydown", (e) => {
  if (e.key === "Escape") newRoomForm.hidden = true;
});

newRoomForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = newRoomInput.value.trim().toLowerCase();
  if (!name || !window.sadeem) return;
  try {
    await window.sadeem.pub("rooms.cmd.create", { room: name });
    newRoomInput.value = "";
    newRoomForm.hidden = true;
    activeRoom = name;
    localStorage.setItem("rooms.active", name);
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
});

pauseBtn.addEventListener("click", async () => {
  if (!roomSnap || !window.sadeem) return;
  try {
    await window.sadeem.pub("rooms.cmd.pause", {
      room: roomSnap.id,
      paused: !roomSnap.paused,
    });
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
});

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Blocked in cross-origin sandbox iframe; fall through
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

copyLinkBtn.addEventListener("click", async () => {
  if (!roomSnap?.token || !indexData.guestBaseUrl) return;
  const url = `${indexData.guestBaseUrl}/r/${encodeURIComponent(roomSnap.id)}?as=claude-chrome&k=${encodeURIComponent(roomSnap.token)}`;
  const copied = await copyText(url);
  if (copied) {
    copyLinkBtn.textContent = "Copied";
    setTimeout(() => { copyLinkBtn.textContent = "Copy link"; }, 1600);
  } else {
    linkInputEl.value = url;
    linkBarEl.hidden = false;
    linkInputEl.focus();
    linkInputEl.select();
  }
});

linkCloseBtn.addEventListener("click", () => {
  linkBarEl.hidden = true;
});

linkInputEl.addEventListener("keydown", (e) => {
  if (e.key === "Escape") linkBarEl.hidden = true;
});

function closeMenu() {
  sidebarEl.classList.remove("open");
  scrimEl.hidden = true;
}

menuBtn.addEventListener("click", () => {
  sidebarEl.classList.toggle("open");
  scrimEl.hidden = !sidebarEl.classList.contains("open");
});
scrimEl.addEventListener("click", closeMenu);

// --- Boot ---
if (isGuest) {
  startGuestMode();
} else {
  void loadSadeemIndex().then(() => loadSadeemRoom(activeRoom));
  if (window.sadeem) {
    window.sadeem.sub("rooms.changed", () => {
      void loadSadeemIndex().then(() => loadSadeemRoom(activeRoom));
    });
    window.sadeem.sub("rooms.msg.*", ({ data }) => {
      if (data && data.room === activeRoom) appendLiveMessage(data);
    });
  }
}
