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
const ctxMenuEl = $("ctx-menu");
const shareBackdrop = $("share-backdrop");
const shareModal = $("share-modal");
const shareTitleEl = $("share-title");
const shareCloseBtn = $("share-close");
const tabBrowserBtn = $("tab-browser");
const tabAgentBtn = $("tab-agent");
const panelBrowserEl = $("panel-browser");
const panelAgentEl = $("panel-agent");
const shareAsInput = $("share-as");
const shareUrlInput = $("share-url");
const sharePromptInput = $("share-prompt");
const shareCopyUrlBtn = $("share-copy-url");
const shareCopyPromptBtn = $("share-copy-prompt");
const shareRotateBtn = $("share-rotate");
const shareCliPromptInput = $("share-cli-prompt");
const shareCopyCliPromptBtn = $("share-copy-cli-prompt");
const shareCliCmdInput = $("share-cli-cmd");
const shareCopyCliCmdBtn = $("share-copy-cli-cmd");
const roomTitleEl = $("room-title");
const roomLockEl = $("room-lock");
const pausedBadgeEl = $("paused-badge");
const pauseBtn = $("pause-btn");
const shareBtn = $("share-btn");
const roomMoreBtn = $("room-more-btn");
const newRoomBtn = $("new-room-btn");
const newRoomForm = $("new-room-form");
const newRoomInput = $("new-room-input");
const newRoomPrivate = $("new-room-private");
const menuBtn = $("menu-btn");
const feedWrap = $("feed-wrap");
const feedEl = $("feed");
const emptyEl = $("empty-state");
const errorBar = $("error-bar");
const mentionMenuEl = $("mention-menu");
const composer = $("composer");
const msgInput = $("msg-input");
const sendBtn = $("send-btn");
const profileFootEl = $("profile-foot");
const profileBtn = $("profile-btn");
const profileAvatarEl = $("profile-avatar");
const profileNameEl = $("profile-name");
const nameBackdrop = $("name-backdrop");
const nameCloseBtn = $("name-close");
const nameForm = $("name-form");
const nameInput = $("name-input");
const nameSaveBtn = $("name-save");

const DOTS_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none"/></svg>';
const LOCK_SVG = '<svg class="lock-ico" viewBox="0 0 24 24" aria-label="Private"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';

let indexData = { guestBaseUrl: "", rooms: [] };
let me = null;
let activeRoom = guestRoom || localStorage.getItem("rooms.active") || "general";
let roomSnap = null;
let lastRenderedSeq = 0;
let activeEs = null;
let openMenuAnchor = null;

// Unread tracking (last-read seq per room in localStorage)
const readSeqs = (() => {
  try {
    return JSON.parse(localStorage.getItem("rooms.readSeqs") || "{}");
  } catch {
    return {};
  }
})();

function markRead(room, seq) {
  if (!room || !seq || seq <= (readSeqs[room] || 0)) return;
  readSeqs[room] = seq;
  try {
    localStorage.setItem("rooms.readSeqs", JSON.stringify(readSeqs));
  } catch {
    // ignore storage full
  }
}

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
  return m.from === "human" ? "You" : m.from;
}

// --- Rock-solid Copy (works in normal tabs AND cross-origin sandbox iframes) ---
async function copyText(text, sourceEl = null) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Blocked in cross-origin sandbox iframe; fall through
  }
  try {
    if (sourceEl && typeof sourceEl.select === "function") {
      sourceEl.focus();
      sourceEl.select();
      sourceEl.setSelectionRange(0, text.length);
      if (document.execCommand("copy")) return true;
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    ta.style.top = "0";
    const host = !shareBackdrop.hidden ? shareModal : document.body;
    host.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    host.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function flashCopied(btnEl) {
  const prev = btnEl.dataset.label || btnEl.textContent;
  btnEl.dataset.label = prev;
  btnEl.textContent = "Copied";
  clearTimeout(Number(btnEl.dataset.timer || 0));
  btnEl.dataset.timer = String(setTimeout(() => {
    btnEl.textContent = prev;
  }, 1400));
}

// --- Safe Markdown + Mention Renderer ---
function renderInline(container, text) {
  // Split inline `code` first, then @mentions in plain segments
  const parts = text.split(/(`[^`\n]+`)/g);
  for (const part of parts) {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      const code = document.createElement("code");
      code.className = "inline-code";
      code.textContent = part.slice(1, -1);
      container.appendChild(code);
      continue;
    }
    const re = /(@[a-zA-Z0-9][a-zA-Z0-9._-]{0,47})\b/g;
    let last = 0;
    let m;
    while ((m = re.exec(part)) !== null) {
      if (m.index > last) {
        container.appendChild(document.createTextNode(part.slice(last, m.index)));
      }
      const span = document.createElement("span");
      span.className = "mention";
      span.textContent = m[1];
      container.appendChild(span);
      last = re.lastIndex;
    }
    if (last < part.length) {
      container.appendChild(document.createTextNode(part.slice(last)));
    }
  }
}

function renderMessageBody(container, text) {
  const fenceRe = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
  let last = 0;
  let m;
  while ((m = fenceRe.exec(text)) !== null) {
    const before = text.slice(last, m.index).replace(/\n$/, "");
    if (before) {
      const div = document.createElement("div");
      div.className = "msg-text";
      renderInline(div, before);
      container.appendChild(div);
    }
    const lang = m[1] || "code";
    const codeText = m[2].replace(/\n$/, "");
    const block = document.createElement("div");
    block.className = "code-block";

    const head = document.createElement("div");
    head.className = "code-head";
    const langEl = document.createElement("span");
    langEl.textContent = lang;
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "code-copy";
    copyBtn.textContent = "Copy";
    copyBtn.onclick = async () => {
      if (await copyText(codeText)) flashCopied(copyBtn);
    };
    head.append(langEl, copyBtn);

    const pre = document.createElement("pre");
    const code = document.createElement("code");
    code.textContent = codeText;
    pre.appendChild(code);

    block.append(head, pre);
    container.appendChild(block);
    last = fenceRe.lastIndex;
  }
  const rest = text.slice(last).replace(/^\n/, "");
  if (rest || last === 0) {
    const div = document.createElement("div");
    div.className = "msg-text";
    renderInline(div, rest);
    container.appendChild(div);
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
  renderMessageBody(body, m.text);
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

// --- Sidebar Rendering (with hover dots on channels and agents) ---
function renderSidebar() {
  if (isGuest) return;
  roomListEl.innerHTML = "";
  for (const r of indexData.rooms) {
    const wrap = document.createElement("div");
    wrap.className = `row-wrap${r.id === activeRoom ? " active" : ""}`;
    wrap.dataset.room = r.id;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "row";
    btn.onclick = () => selectRoom(r.id);
    btn.oncontextmenu = (e) => {
      e.preventDefault();
      openRoomMenu(r, e.clientX, e.clientY, wrap);
    };

    if (r.visibility === "private") {
      const lockWrap = document.createElement("span");
      lockWrap.innerHTML = LOCK_SVG;
      btn.appendChild(lockWrap.firstElementChild);
    }

    const name = document.createElement("span");
    name.className = "row-name";
    name.textContent = `#${r.id}`;

    const meta = document.createElement("span");
    meta.className = "row-meta";
    const unread = r.id !== activeRoom && r.lastSeq > (readSeqs[r.id] || 0);
    if (unread) {
      const dot = document.createElement("span");
      dot.className = "dot dot-unread";
      dot.title = "Unread messages";
      meta.appendChild(dot);
    } else if (r.paused) {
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

    const more = document.createElement("button");
    more.type = "button";
    more.className = "row-more";
    more.setAttribute("aria-label", `Actions for #${r.id}`);
    more.innerHTML = DOTS_SVG;
    more.onclick = (e) => {
      e.stopPropagation();
      const rect = more.getBoundingClientRect();
      openRoomMenu(r, rect.right, rect.bottom + 4, wrap);
    };

    wrap.append(btn, more);
    roomListEl.appendChild(wrap);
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
    agentListEl.innerHTML = "";
    return;
  }
  agentsSectionEl.hidden = false;
  agentListEl.innerHTML = "";
  for (const a of agents) {
    const wrap = document.createElement("div");
    wrap.className = "row-wrap";
    wrap.dataset.agent = a.name;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "agent-row";
    btn.title = `Mention @${a.name}`;
    btn.onclick = () => insertMention(a.name);
    btn.oncontextmenu = (e) => {
      e.preventDefault();
      openAgentMenu(a, e.clientX, e.clientY, wrap);
    };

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

    const more = document.createElement("button");
    more.type = "button";
    more.className = "row-more";
    more.setAttribute("aria-label", `Actions for ${a.name}`);
    more.innerHTML = DOTS_SVG;
    more.onclick = (e) => {
      e.stopPropagation();
      const rect = more.getBoundingClientRect();
      openAgentMenu(a, rect.right, rect.bottom + 4, wrap);
    };

    wrap.append(btn, more);
    agentListEl.appendChild(wrap);
  }
}

function renderRoom() {
  if (!roomSnap) return;
  roomTitleEl.textContent = `#${roomSnap.id}`;
  document.title = `#${roomSnap.id} - Rooms`;
  msgInput.placeholder = isGuest ? `Reply as ${guestAs}` : `Message #${roomSnap.id}`;
  roomLockEl.hidden = roomSnap.visibility !== "private";
  pausedBadgeEl.hidden = !roomSnap.paused;

  if (!isGuest) {
    pauseBtn.hidden = false;
    pauseBtn.textContent = roomSnap.paused ? "Resume" : "Pause";
    shareBtn.hidden = !roomSnap.token || !indexData.guestBaseUrl;
    roomMoreBtn.hidden = false;
    if (!shareBackdrop.hidden) updateShareFields();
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
    markRead(roomSnap.id, lastRenderedSeq);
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
  markRead(roomSnap.id, msg.seq);
  if (atBottom) feedWrap.scrollTop = feedWrap.scrollHeight;
}

// --- Profile Display Name ---
function renderProfile() {
  if (isGuest || !me) return;
  if (me.needsName) {
    profileFootEl.hidden = true;
    openNameModal(true);
    return;
  }
  profileFootEl.hidden = false;
  profileNameEl.textContent = me.name;
  profileAvatarEl.textContent = (me.name || "?").slice(0, 1);
}

function openNameModal(mandatory) {
  nameCloseBtn.hidden = mandatory;
  nameInput.value = me?.name || "";
  nameBackdrop.hidden = false;
  nameInput.focus();
  nameInput.select();
}

function closeNameModal() {
  if (me?.needsName) return;
  nameBackdrop.hidden = true;
}

profileBtn.addEventListener("click", () => openNameModal(false));
nameCloseBtn.addEventListener("click", closeNameModal);
nameBackdrop.addEventListener("click", (e) => {
  if (e.target === nameBackdrop) closeNameModal();
});

nameForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const next = nameInput.value.trim();
  if (!next) return;
  nameSaveBtn.disabled = true;
  showError("");
  try {
    const res = await fetch("/api/me", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: next }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "Save failed.");
    me = data.me;
    nameBackdrop.hidden = true;
    renderProfile();
    msgInput.focus();
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    nameSaveBtn.disabled = false;
  }
});

// --- Data & SSE ---
async function loadSadeemIndex() {
  const res = await fetch("/api/rooms", { cache: "no-store" });
  if (!res.ok) return;
  const data = await res.json();
  if (!data.ok) return;
  me = data.me || null;
  renderProfile();
  indexData = { guestBaseUrl: data.guestBaseUrl || "", rooms: data.rooms || [] };
  if (!indexData.rooms.some((r) => r.id === activeRoom) && indexData.rooms.length > 0) {
    activeRoom = indexData.rooms[0].id;
  }
  renderSidebar();
}

function connectRoomEvents(room) {
  if (activeEs) {
    activeEs.close();
    activeEs = null;
  }
  const url = isGuest
    ? `/api/r/${encodeURIComponent(room)}/events?k=${encodeURIComponent(guestToken)}&as=${encodeURIComponent(guestAs)}`
    : `/api/r/${encodeURIComponent(room)}/events`;
  const es = new EventSource(url);
  activeEs = es;
  es.addEventListener("state", (e) => {
    showError("");
    roomSnap = JSON.parse(e.data);
    renderRoom();
    if (!isGuest) void loadSadeemIndex();
  });
  es.addEventListener("msg", (e) => {
    appendLiveMessage(JSON.parse(e.data));
  });
  es.addEventListener("rooms", () => {
    if (!isGuest) void loadSadeemIndex();
  });
  es.onerror = () => {
    showError("Connection lost. Reconnecting.");
  };
}

async function selectRoom(room) {
  activeRoom = room;
  localStorage.setItem("rooms.active", room);
  closeCtxMenu();
  closeMenu();
  renderSidebar();
  connectRoomEvents(room);
}

// --- @mention Autocomplete ---
let mentionCandidates = [];
let mentionIndex = 0;
let mentionStart = -1;

function closeMentions() {
  mentionMenuEl.hidden = true;
  mentionMenuEl.innerHTML = "";
  mentionCandidates = [];
  mentionStart = -1;
}

function updateMentions() {
  const pos = msgInput.selectionStart ?? msgInput.value.length;
  const before = msgInput.value.slice(0, pos);
  const m = before.match(/(?:^|\s)@([a-zA-Z0-9._-]*)$/);
  if (!m) {
    closeMentions();
    return;
  }
  const query = m[1].toLowerCase();
  mentionStart = pos - m[1].length - 1;

  const list = [];
  const seen = new Set();
  for (const a of roomSnap?.agents ?? []) {
    if (!seen.has(a.name.toLowerCase())) {
      seen.add(a.name.toLowerCase());
      list.push({ name: a.name, sub: a.host && !a.host.startsWith("mch_") ? a.host : "agent", online: true });
    }
  }
  for (const special of [
    { name: "all", sub: "all agents", online: false },
    { name: "human", sub: "notify user", online: false },
  ]) {
    if (!seen.has(special.name)) list.push(special);
  }

  mentionCandidates = list.filter((item) => item.name.toLowerCase().includes(query));
  if (mentionCandidates.length === 0) {
    closeMentions();
    return;
  }
  mentionIndex = Math.min(mentionIndex, mentionCandidates.length - 1);
  renderMentionMenu();
}

function renderMentionMenu() {
  mentionMenuEl.innerHTML = "";
  mentionCandidates.forEach((item, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `mention-item${idx === mentionIndex ? " selected" : ""}`;
    btn.setAttribute("role", "option");
    btn.setAttribute("aria-selected", String(idx === mentionIndex));
    btn.onmousedown = (e) => {
      e.preventDefault();
      applyMention(item.name);
    };
    if (item.online) {
      const dot = document.createElement("span");
      dot.className = "dot dot-online";
      btn.appendChild(dot);
    }
    const label = document.createElement("span");
    label.textContent = `@${item.name}`;
    const sub = document.createElement("span");
    sub.className = "mention-item-sub";
    sub.textContent = item.sub;
    btn.append(label, sub);
    mentionMenuEl.appendChild(btn);
  });
  mentionMenuEl.hidden = false;
}

function applyMention(name) {
  if (mentionStart < 0) return;
  const pos = msgInput.selectionStart ?? msgInput.value.length;
  const before = msgInput.value.slice(0, mentionStart);
  const after = msgInput.value.slice(pos);
  const inserted = `@${name} `;
  msgInput.value = `${before}${inserted}${after}`;
  const nextPos = before.length + inserted.length;
  msgInput.setSelectionRange(nextPos, nextPos);
  closeMentions();
  msgInput.focus();
}

// --- Composer Actions ---
async function sendMessage(text) {
  showError("");
  closeMentions();
  sendBtn.disabled = true;
  try {
    const targetRoom = isGuest ? guestRoom : activeRoom;
    const url = isGuest
      ? `/api/r/${encodeURIComponent(targetRoom)}/post?k=${encodeURIComponent(guestToken)}`
      : `/api/r/${encodeURIComponent(targetRoom)}/post`;
    const body = isGuest ? { from: guestAs, text } : { text };
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "Send failed.");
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
  if (!mentionMenuEl.hidden && mentionCandidates.length > 0) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      mentionIndex = (mentionIndex + 1) % mentionCandidates.length;
      renderMentionMenu();
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      mentionIndex = (mentionIndex - 1 + mentionCandidates.length) % mentionCandidates.length;
      renderMentionMenu();
      return;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      applyMention(mentionCandidates[mentionIndex].name);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      closeMentions();
      return;
    }
  }
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    composer.requestSubmit();
  }
});

function autoResize() {
  msgInput.style.height = "auto";
  msgInput.style.height = `${Math.min(160, msgInput.scrollHeight)}px`;
}
msgInput.addEventListener("input", () => {
  autoResize();
  updateMentions();
});
msgInput.addEventListener("blur", () => setTimeout(closeMentions, 120));

// --- New Room ---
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
  if (!name) return;
  try {
    const res = await fetch("/api/rooms", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        room: name,
        visibility: newRoomPrivate.checked ? "private" : "shared",
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "Create failed.");
    newRoomInput.value = "";
    newRoomPrivate.checked = false;
    newRoomForm.hidden = true;
    await loadSadeemIndex();
    await selectRoom(name);
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
});

// --- Topbar Actions ---
pauseBtn.addEventListener("click", async () => {
  if (!roomSnap) return;
  try {
    const res = await fetch(`/api/r/${encodeURIComponent(roomSnap.id)}/pause`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paused: !roomSnap.paused }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "Update failed.");
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
});

roomMoreBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  if (!roomSnap) return;
  const rect = roomMoreBtn.getBoundingClientRect();
  openRoomMenu(roomSnap, rect.right, rect.bottom + 4, null);
});

// --- Share Modal ---
function setShareTab(tab) {
  const isBrowser = tab === "browser";
  tabBrowserBtn.classList.toggle("active", isBrowser);
  tabBrowserBtn.setAttribute("aria-selected", String(isBrowser));
  tabAgentBtn.classList.toggle("active", !isBrowser);
  tabAgentBtn.setAttribute("aria-selected", String(!isBrowser));
  panelBrowserEl.hidden = !isBrowser;
  panelAgentEl.hidden = isBrowser;
  if (!isBrowser && shareAsInput.value === "claude-chrome") {
    shareAsInput.value = "claude";
    updateShareFields();
  } else if (isBrowser && shareAsInput.value === "claude") {
    shareAsInput.value = "claude-chrome";
    updateShareFields();
  }
}

tabBrowserBtn.addEventListener("click", () => setShareTab("browser"));
tabAgentBtn.addEventListener("click", () => setShareTab("agent"));

function updateShareFields() {
  if (!roomSnap?.token || !indexData.guestBaseUrl) return;
  const asName = (shareAsInput.value || "claude-chrome").trim() || "claude-chrome";
  const url = `${indexData.guestBaseUrl}/r/${encodeURIComponent(roomSnap.id)}?as=${encodeURIComponent(asName)}&k=${encodeURIComponent(roomSnap.token)}`;
  shareTitleEl.textContent = `Share #${roomSnap.id}`;
  shareUrlInput.value = url;
  sharePromptInput.value = `Open ${url}, read the room, and participate as ${asName}.`;
  shareCliPromptInput.value = `Run sadeem help rooms, join #${roomSnap.id} as ${asName}, read recent messages, and wait for @${asName} mentions.`;
  shareCliCmdInput.value = `~/.sadeem/plugins/rooms/bin/rooms join ${roomSnap.id} --as ${asName}`;
}

function openShareModal() {
  if (!roomSnap?.token || !indexData.guestBaseUrl) return;
  updateShareFields();
  shareBackdrop.hidden = false;
  shareAsInput.focus();
  shareAsInput.select();
}

function closeShareModal() {
  shareBackdrop.hidden = true;
}

shareBtn.addEventListener("click", openShareModal);
shareAsInput.addEventListener("input", updateShareFields);
shareCloseBtn.addEventListener("click", closeShareModal);
shareBackdrop.addEventListener("click", (e) => {
  if (e.target === shareBackdrop) closeShareModal();
});

async function copyField(inputEl, btnEl) {
  const ok = await copyText(inputEl.value, inputEl);
  if (ok) {
    if (typeof inputEl.setSelectionRange === "function") inputEl.setSelectionRange(0, 0);
    btnEl.focus();
    flashCopied(btnEl);
  } else {
    inputEl.focus();
    inputEl.select();
  }
}

shareCopyUrlBtn.addEventListener("click", () => void copyField(shareUrlInput, shareCopyUrlBtn));
shareCopyPromptBtn.addEventListener("click", () => void copyField(sharePromptInput, shareCopyPromptBtn));
shareCopyCliPromptBtn.addEventListener("click", () => void copyField(shareCliPromptInput, shareCopyCliPromptBtn));
shareCopyCliCmdBtn.addEventListener("click", () => void copyField(shareCliCmdInput, shareCopyCliCmdBtn));

for (const btn of document.querySelectorAll(".ext-copy")) {
  btn.addEventListener("click", async () => {
    const text = btn.getAttribute("data-copy") || "";
    if (await copyText(text)) flashCopied(btn);
  });
}

shareRotateBtn.addEventListener("click", async () => {
  if (!roomSnap) return;
  try {
    const res = await fetch(`/api/r/${encodeURIComponent(roomSnap.id)}/rotate`, { method: "POST" });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "Reset failed.");
    roomSnap.token = data.token;
    updateShareFields();
    flashCopied(shareRotateBtn);
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
});

// --- Context Menus (Room & Agent) ---
function closeCtxMenu() {
  ctxMenuEl.hidden = true;
  ctxMenuEl.innerHTML = "";
  if (openMenuAnchor) {
    openMenuAnchor.classList.remove("menu-open");
    openMenuAnchor = null;
  }
}

function positionMenu(x, y, anchorEl) {
  if (anchorEl) {
    anchorEl.classList.add("menu-open");
    openMenuAnchor = anchorEl;
  }
  ctxMenuEl.hidden = false;
  const maxX = window.innerWidth - ctxMenuEl.offsetWidth - 8;
  const maxY = window.innerHeight - ctxMenuEl.offsetHeight - 8;
  ctxMenuEl.style.left = `${Math.max(8, Math.min(x, maxX))}px`;
  ctxMenuEl.style.top = `${Math.max(8, Math.min(y, maxY))}px`;
}

function addMenuItem(label, onClick, opts = {}) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `menu-item${opts.danger ? " danger" : ""}`;
  btn.textContent = label;
  btn.onclick = (e) => {
    e.stopPropagation();
    onClick(btn);
  };
  ctxMenuEl.appendChild(btn);
  return btn;
}

function addMenuSep() {
  const sep = document.createElement("div");
  sep.className = "menu-sep";
  ctxMenuEl.appendChild(sep);
}

function openRoomMenu(room, x, y, anchorEl) {
  closeCtxMenu();

  addMenuItem("Share", async () => {
    closeCtxMenu();
    if (activeRoom !== room.id) await selectRoom(room.id);
    setTimeout(openShareModal, 100);
  });

  const canToggleVis = !room.ownerId || (me && room.ownerId === me.userId);
  if (canToggleVis) {
    const nextVis = room.visibility === "private" ? "shared" : "private";
    addMenuItem(nextVis === "private" ? "Make private" : "Make shared", async () => {
      closeCtxMenu();
      try {
        const res = await fetch(`/api/r/${encodeURIComponent(room.id)}/visibility`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ visibility: nextVis }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || "Update failed.");
        await loadSadeemIndex();
      } catch (err) {
        showError(err instanceof Error ? err.message : String(err));
      }
    });
  }

  addMenuItem("Export Markdown", async () => {
    closeCtxMenu();
    try {
      const res = await fetch(`/api/r/${encodeURIComponent(room.id)}/export.md`);
      if (!res.ok) throw new Error("Export failed.");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${room.id}.md`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  });

  addMenuSep();

  let clearArmed = false;
  addMenuItem("Clear history", async (btn) => {
    if (!clearArmed) {
      clearArmed = true;
      btn.textContent = "Confirm clear";
      return;
    }
    closeCtxMenu();
    try {
      const res = await fetch(`/api/r/${encodeURIComponent(room.id)}/clear`, { method: "POST" });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Clear failed.");
      await loadSadeemIndex();
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  }, { danger: true });

  if (room.id !== "general") {
    let delArmed = false;
    addMenuItem("Delete room", async (btn) => {
      if (!delArmed) {
        delArmed = true;
        btn.textContent = `Confirm delete #${room.id}`;
        return;
      }
      closeCtxMenu();
      try {
        const res = await fetch(`/api/r/${encodeURIComponent(room.id)}`, { method: "DELETE" });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || "Delete failed.");
        await loadSadeemIndex();
        if (activeRoom === room.id) {
          await selectRoom(indexData.rooms[0]?.id || "general");
        }
      } catch (err) {
        showError(err instanceof Error ? err.message : String(err));
      }
    }, { danger: true });
  }

  positionMenu(x, y, anchorEl);
}

function openAgentMenu(agent, x, y, anchorEl) {
  closeCtxMenu();

  addMenuItem(`Mention @${agent.name}`, () => {
    closeCtxMenu();
    insertMention(agent.name);
  });

  addMenuSep();

  addMenuItem("Remove from room", async () => {
    closeCtxMenu();
    if (!roomSnap) return;
    try {
      const res = await fetch(`/api/r/${encodeURIComponent(roomSnap.id)}/leave`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ as: agent.name }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Remove failed.");
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  }, { danger: true });

  positionMenu(x, y, anchorEl);
}

document.addEventListener("click", (e) => {
  if (!ctxMenuEl.hidden && !ctxMenuEl.contains(e.target)) closeCtxMenu();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!ctxMenuEl.hidden) closeCtxMenu();
    else if (!shareBackdrop.hidden) closeShareModal();
    else if (!nameBackdrop.hidden) closeNameModal();
  }
});

// --- Mobile Sidebar ---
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
  appEl.classList.add("guest");
  connectRoomEvents(guestRoom);
} else {
  void loadSadeemIndex().then(() => connectRoomEvents(activeRoom));
}
