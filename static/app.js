const groupsEl = document.getElementById("groups");
const statusDot = document.getElementById("status-dot");
const toastEl = document.getElementById("toast");

let lastState = null;
let selectedCoordinator = null;
let draggingKeys = new Set();
let volumeTimers = new Map();
let eqTimers = new Map();
let openEqUids = new Set();
let animatingEqUids = new Set();
let eqCache = new Map();
let openMediaCoords = new Set();
let animatingMediaCoords = new Set();
let mediaDrawerDirty = new Set();
let mediaTabByCoord = new Map(); // coord -> "queue" | "favorites"
let queueCache = new Map(); // coord -> { items, total, current_index }
let favoritesCache = null; // null | Array
let linkDrafts = new Map(); // coord -> string
let lastRenderedHtml = "";
let draggingQueue = null; // { coord, fromIndex }
let inFlightVolumes = 0;
let pollInFlight = false;
let holdRenderUntil = 0;
let pollTimer = null;
let toastTimer = null;

const ICONS = {
  prev: `<svg viewBox="0 0 24 24"><path d="M6 6h2v12H6zm3.5 6 8.5 6V6z"/></svg>`,
  next: `<svg viewBox="0 0 24 24"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>`,
  play: `<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>`,
  pause: `<svg viewBox="0 0 24 24"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>`,
  vol: `<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z"/></svg>`,
  mute: `<svg viewBox="0 0 24 24"><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z"/></svg>`,
  minus: `<svg viewBox="0 0 24 24"><path d="M5 11h14v2H5z"/></svg>`,
  plus: `<svg viewBox="0 0 24 24"><path d="M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6z"/></svg>`,
  queue: `<svg viewBox="0 0 24 24"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>`,
  grip: `<svg viewBox="0 0 24 24"><path d="M9 5h2v2H9V5zm4 0h2v2h-2V5zM9 11h2v2H9v-2zm4 0h2v2h-2v-2zM9 17h2v2H9v-2zm4 0h2v2h-2v-2z"/></svg>`,
  close: `<svg viewBox="0 0 24 24"><path d="M18.3 5.71 12 12l6.3 6.29-1.41 1.42L10.59 13.4 4.29 19.71 2.88 18.3 9.17 12 2.88 5.71 4.29 4.29l6.3 6.3 6.29-6.3z"/></svg>`,
};

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2400);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const err = await res.json();
      detail = err.detail || detail;
    } catch {}
    throw new Error(detail);
  }
  return res.json();
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function scheduleVolume(key, url, value) {
  const vol = Math.max(0, Math.min(100, Math.round(Number(value))));
  if (!Number.isFinite(vol)) return;

  holdRenderUntil = Date.now() + 1000;
  clearTimeout(volumeTimers.get(key));
  volumeTimers.set(
    key,
    setTimeout(async () => {
      volumeTimers.delete(key);
      inFlightVolumes++;
      try {
        await api(url, { method: "POST", body: JSON.stringify({ volume: vol }) });
      } catch (e) {
        showToast(`Volume error: ${e.message}`);
      } finally {
        inFlightVolumes--;
        holdRenderUntil = Date.now() + 450;
        if (inFlightVolumes === 0 && volumeTimers.size === 0 && draggingKeys.size === 0) {
          setTimeout(poll, 500);
        }
      }
    }, 120)
  );
}

function stepRowVolume(row, delta) {
  const input = row?.querySelector('input[type="range"]');
  if (!input) return;
  const cur = Number(input.value);
  if (!Number.isFinite(cur)) return;
  const next = Math.max(0, Math.min(100, cur + delta));
  if (next === cur) return;
  input.value = String(next);
  const pct = row.querySelector(".vol-pct");
  if (pct) pct.textContent = String(next);
  scheduleVolume(input.dataset.sliderKey, input.dataset.url, next);
}

function formatEqVal(v) {
  const n = Number(v);
  return n > 0 ? `+${n}` : String(n);
}

function scheduleEq(uid, patch) {
  const cur = eqCache.get(uid) || { bass: 0, treble: 0, loudness: false };
  const next = { ...cur, ...patch };
  eqCache.set(uid, next);

  holdRenderUntil = Date.now() + 900;
  clearTimeout(eqTimers.get(uid));
  eqTimers.set(
    uid,
    setTimeout(async () => {
      eqTimers.delete(uid);
      try {
        await api(`/api/speakers/${encodeURIComponent(uid)}/eq`, {
          method: "POST",
          body: JSON.stringify(next),
        });
      } catch (e) {
        showToast(`EQ error: ${e.message}`);
      }
    }, 120)
  );
}

function stepEqRow(row, delta) {
  const input = row?.querySelector('input[type="range"]');
  if (!input || !input.dataset.eqField) return;
  const cur = Number(input.value);
  if (!Number.isFinite(cur)) return;
  const next = Math.max(-10, Math.min(10, cur + delta));
  if (next === cur) return;
  input.value = String(next);
  const out = row.querySelector(".eq-val");
  if (out) out.textContent = formatEqVal(next);
  scheduleEq(input.dataset.eqUid, { [input.dataset.eqField]: next });
}

function renderEqDrawer(uid) {
  const eq = eqCache.get(uid);
  const animClass = animatingEqUids.has(uid) ? " eq-anim" : "";
  if (!eq) {
    return `<div class="eq-drawer eq-loading${animClass}" data-eq-uid="${escapeHtml(uid)}"><div class="eq-row"><span>Loading…</span></div></div>`;
  }
  return `<div class="eq-drawer${animClass}" data-eq-uid="${escapeHtml(uid)}">
    <div class="eq-row">
      <span>Bass</span>
      <button class="step-btn" data-action="eq-step" data-delta="-1" aria-label="Decrease bass">${ICONS.minus}</button>
      <input type="range" min="-10" max="10" step="1" value="${eq.bass}"
        data-eq-uid="${escapeHtml(uid)}" data-eq-field="bass" />
      <button class="step-btn" data-action="eq-step" data-delta="1" aria-label="Increase bass">${ICONS.plus}</button>
      <span class="eq-val">${formatEqVal(eq.bass)}</span>
    </div>
    <div class="eq-row">
      <span>Treble</span>
      <button class="step-btn" data-action="eq-step" data-delta="-1" aria-label="Decrease treble">${ICONS.minus}</button>
      <input type="range" min="-10" max="10" step="1" value="${eq.treble}"
        data-eq-uid="${escapeHtml(uid)}" data-eq-field="treble" />
      <button class="step-btn" data-action="eq-step" data-delta="1" aria-label="Increase treble">${ICONS.plus}</button>
      <span class="eq-val">${formatEqVal(eq.treble)}</span>
    </div>
    <div class="eq-footer">
      <button class="eq-toggle ${eq.loudness ? "active" : ""}"
        data-action="eq-loudness" data-uid="${escapeHtml(uid)}">Loudness: ${eq.loudness ? "On" : "Off"}</button>
      <button class="eq-reset" data-action="eq-reset" data-uid="${escapeHtml(uid)}">Reset 0 / 0</button>
    </div>
  </div>`;
}

function renderMediaDrawer(coord) {
  const tab = mediaTabByCoord.get(coord) || "queue";
  const draft = linkDrafts.get(coord) || "";
  const qData = queueCache.get(coord);
  const qCount = qData ? qData.total : null;
  const favCount = Array.isArray(favoritesCache) ? favoritesCache.length : null;

  let listHtml = "";
  if (tab === "queue") {
    if (!qData) {
      listHtml = `<div class="media-empty">Loading queue…</div>`;
    } else if (!qData.items.length) {
      listHtml = `<div class="media-empty">Queue is empty. Paste or drag a Spotify link above.</div>`;
    } else {
      listHtml = qData.items
        .map((item) => {
          const isCur = item.index === qData.current_index;
          const thumb = item.art
            ? `<img src="${escapeHtml(item.art)}" alt="" onerror="this.remove()" />`
            : "♪";
          const fullTitle = item.artist ? `${item.title} — ${item.artist}` : item.title;
          return `<div class="media-item queue-item ${isCur ? "current" : ""}"
            role="button" tabindex="0" draggable="true"
            data-action="queue-play"
            data-coord="${escapeHtml(coord)}"
            data-index="${item.index}"
            title="${escapeHtml(fullTitle)} (Click to play · Drag to reorder)">
            <span class="drag-handle" aria-hidden="true">${ICONS.grip}</span>
            <div class="media-thumb">${thumb}</div>
            <div class="media-info">
              <div class="media-line"><span class="media-title">${isCur ? "● " : ""}${escapeHtml(item.title)}</span>${item.artist ? `<span class="media-sub"> — ${escapeHtml(item.artist)}</span>` : ""}</div>
            </div>
            <button class="queue-remove"
              data-action="queue-remove"
              data-coord="${escapeHtml(coord)}"
              data-index="${item.index}"
              title="Remove from queue"
              aria-label="Remove ${escapeHtml(item.title)}">${ICONS.close}</button>
          </div>`;
        })
        .join("");
    }
  } else {
    if (favoritesCache === null) {
      listHtml = `<div class="media-empty">Loading favorites…</div>`;
    } else if (!favoritesCache.length) {
      listHtml = `<div class="media-empty">No Sonos Favorites found.</div>`;
    } else {
      listHtml = favoritesCache
        .map((fav) => {
          const thumb = fav.art
            ? `<img src="${escapeHtml(fav.art)}" alt="" onerror="this.remove()" />`
            : "★";
          return `<div class="media-item" role="button" tabindex="0"
            data-action="fav-play"
            data-coord="${escapeHtml(coord)}"
            data-uri="${escapeHtml(fav.uri)}"
            title="Play ${escapeHtml(fav.title)}">
            <div class="media-thumb">${thumb}</div>
            <div class="media-info">
              <div class="media-line"><span class="media-title">${escapeHtml(fav.title)}</span>${fav.description ? `<span class="media-sub"> — ${escapeHtml(fav.description)}</span>` : ""}</div>
            </div>
            <button class="media-item-action"
              data-action="fav-queue"
              data-coord="${escapeHtml(coord)}"
              data-uri="${escapeHtml(fav.uri)}"
              title="Add to queue">+Q</button>
          </div>`;
        })
        .join("");
    }
  }

  const animClass = animatingMediaCoords.has(coord) ? " media-anim" : "";
  return `<div class="bento-box media-drawer${animClass}" data-media-coord="${escapeHtml(coord)}">
    <div class="link-bar">
      <input type="url" class="link-input"
        data-coord="${escapeHtml(coord)}"
        value="${escapeHtml(draft)}"
        placeholder="Paste Spotify link (or drag onto card)…"
        autocomplete="off" spellcheck="false" />
      <button class="link-btn primary" data-action="link-play" data-coord="${escapeHtml(coord)}" title="Clear queue & play now">Play</button>
      <button class="link-btn" data-action="link-next" data-coord="${escapeHtml(coord)}" title="Play next in queue">Next</button>
      <button class="link-btn" data-action="link-queue" data-coord="${escapeHtml(coord)}" title="Add to end of queue">+Q</button>
    </div>
    <div class="media-tabs">
      <button class="media-tab ${tab === "queue" ? "active" : ""}" data-action="media-tab" data-coord="${escapeHtml(coord)}" data-tab="queue">Queue${qCount !== null ? ` (${qCount})` : ""}</button>
      <button class="media-tab ${tab === "favorites" ? "active" : ""}" data-action="media-tab" data-coord="${escapeHtml(coord)}" data-tab="favorites">Favorites${favCount !== null ? ` (${favCount})` : ""}</button>
      <span class="media-tab-spacer"></span>
      ${tab === "queue" && qData && qData.items.length ? `<button class="media-mini-btn" data-action="queue-clear" data-coord="${escapeHtml(coord)}" title="Clear all other tracks (keeps current)">Clear</button>` : ""}
      <button class="media-mini-btn" data-action="media-refresh" data-coord="${escapeHtml(coord)}" title="Refresh list">↻</button>
    </div>
    <div class="media-list">${listHtml}</div>
  </div>`;
}

async function fetchQueue(coord, rerender = true) {
  try {
    const data = await api(`/api/groups/${encodeURIComponent(coord)}/queue`);
    queueCache.set(coord, data);
    mediaDrawerDirty.add(coord);
    if (rerender && openMediaCoords.has(coord) && lastState) render(lastState, true);
  } catch (e) {
    showToast(`Queue error: ${e.message}`);
  }
}

async function fetchFavorites(rerender = true) {
  try {
    const data = await api("/api/favorites");
    favoritesCache = data.favorites || [];
    openMediaCoords.forEach((c) => mediaDrawerDirty.add(c));
    if (rerender && openMediaCoords.size > 0 && lastState) render(lastState, true);
  } catch (e) {
    showToast(`Favorites error: ${e.message}`);
  }
}

async function sendLink(coord, rawUrl, mode = "play") {
  const url = (rawUrl || "").trim();
  if (!url) {
    showToast("Paste a Spotify or stream link first");
    return;
  }
  const zone = lastState?.groups?.find((g) => g.coordinator_uid === coord)?.coordinator_name || "Sonos";
  const pendingMsg =
    mode === "queue"
      ? `Adding to ${zone} queue…`
      : mode === "next"
        ? `Queueing next on ${zone}…`
        : `Playing on ${zone}…`;
  showToast(pendingMsg);
  try {
    await api(`/api/groups/${encodeURIComponent(coord)}/play-link`, {
      method: "POST",
      body: JSON.stringify({ url, mode }),
    });
    linkDrafts.delete(coord);
    const liveInput = groupsEl.querySelector(`.link-input[data-coord="${CSS.escape(coord)}"]`);
    if (liveInput) liveInput.value = "";
    const doneMsg =
      mode === "queue"
        ? `Added to ${zone} queue`
        : mode === "next"
          ? `Playing next on ${zone}`
          : `Playing on ${zone}`;
    showToast(doneMsg);
    if (openMediaCoords.has(coord)) {
      setTimeout(() => fetchQueue(coord, true), 450);
    }
    setTimeout(poll, 450);
  } catch (e) {
    showToast(`Link error: ${e.message}`);
  }
}

function render(state, force = false) {
  lastState = state;
  const groups = state.groups || [];
  const allSpeakers = state.speakers || [];

  if (!groups.length) {
    lastRenderedHtml = "";
    groupsEl.innerHTML = `<div class="empty">No Sonos speakers found. Click Refresh to scan again.</div>`;
    return;
  }

  // Don't overwrite the DOM while dragging, typing a link, or while a volume/EQ change is pending/settling
  const typingLink = document.activeElement?.classList?.contains("link-input");
  if (!force && (typingLink || draggingKeys.size > 0 || volumeTimers.size > 0 || eqTimers.size > 0 || inFlightVolumes > 0 || Date.now() < holdRenderUntil)) {
    return;
  }

  const html = groups
    .map((g) => {
      const isPlaying = g.state === "PLAYING";
      const memberUids = new Set(g.members.map((m) => m.uid));
      const zoneTitle =
        g.members.length > 1
          ? `${g.coordinator_name} + ${g.members.length - 1}`
          : g.coordinator_name;
      const trackTitle = g.track.title || "Nothing playing";
      const trackSub = [g.track.artist, g.track.album].filter(Boolean).join(" — ");
      const artHtml = g.track.album_art
        ? `<img src="${escapeHtml(g.track.album_art)}" alt="" loading="lazy" onerror="this.remove()" />`
        : "♪";

      const pillsHtml =
        allSpeakers.length > 1
          ? `<div class="bento-box rooms-box">
              <div class="box-label"><span>Rooms</span></div>
              <div class="room-pills">
                ${allSpeakers
                  .map((sp) => {
                    const inGroup = memberUids.has(sp.uid);
                    const isSole = inGroup && g.members.length === 1;
                    return `<button class="pill ${inGroup ? "active" : ""}"
                      data-action="toggle-member"
                      data-coord="${escapeHtml(g.coordinator_uid)}"
                      data-uid="${escapeHtml(sp.uid)}"
                      data-join="${inGroup ? "0" : "1"}"
                      ${isSole ? "disabled" : ""}
                      title="${inGroup ? "Remove from group" : "Add to group"}">${escapeHtml(sp.name)}</button>`;
                  })
                  .join("")}
                ${
                  g.members.length < allSpeakers.length
                    ? `<button class="pill party" data-action="party" data-coord="${escapeHtml(g.coordinator_uid)}" title="Group all speakers here">Everywhere</button>`
                    : ""
                }
              </div>
            </div>`
          : "";

      const groupSliderHtml =
        g.members.length > 1
          ? `<div class="vol-row group-row">
              <button class="mute-btn ${g.group_mute ? "muted" : ""}"
                data-action="group-mute"
                data-coord="${escapeHtml(g.coordinator_uid)}"
                data-mute="${g.group_mute ? "0" : "1"}"
                title="Mute group">${g.group_mute ? ICONS.mute : ICONS.vol}</button>
              <span class="room-name group-label">
                <span>All (${g.members.length})</span>
                <button class="sync-btn"
                  data-action="sync-volume"
                  data-coord="${escapeHtml(g.coordinator_uid)}"
                  title="Set all rooms in this group to their average volume">Sync</button>
              </span>
              <button class="step-btn" data-action="vol-step" data-delta="-1" aria-label="Decrease group volume">${ICONS.minus}</button>
              <input type="range" min="0" max="100" value="${g.group_volume}"
                data-slider-key="group:${escapeHtml(g.coordinator_uid)}"
                data-url="/api/groups/${encodeURIComponent(g.coordinator_uid)}/volume" />
              <button class="step-btn" data-action="vol-step" data-delta="1" aria-label="Increase group volume">${ICONS.plus}</button>
              <span class="vol-pct">${g.group_volume}</span>
            </div>`
          : "";

      const memberSlidersHtml = g.members
        .map((m) => {
          const eqOpen = openEqUids.has(m.uid);
          return `<div class="vol-row">
            <button class="mute-btn ${m.mute ? "muted" : ""}"
              data-action="speaker-mute"
              data-uid="${escapeHtml(m.uid)}"
              data-mute="${m.mute ? "0" : "1"}"
              title="Mute ${escapeHtml(m.name)}">${m.mute ? ICONS.mute : ICONS.vol}</button>
            <span class="room-name" title="${escapeHtml(m.model)}">${escapeHtml(m.name)}</span>
            <button class="step-btn" data-action="vol-step" data-delta="-1" aria-label="Decrease ${escapeHtml(m.name)} volume">${ICONS.minus}</button>
            <input type="range" min="0" max="100" value="${m.volume}"
              data-slider-key="sp:${escapeHtml(m.uid)}"
              data-url="/api/speakers/${encodeURIComponent(m.uid)}/volume" />
            <button class="step-btn" data-action="vol-step" data-delta="1" aria-label="Increase ${escapeHtml(m.name)} volume">${ICONS.plus}</button>
            <span class="vol-pct">${m.volume}</span>
            <button class="eq-btn ${eqOpen ? "active" : ""}"
              data-action="toggle-eq"
              data-uid="${escapeHtml(m.uid)}"
              title="Bass / Treble for ${escapeHtml(m.name)}">EQ</button>
          </div>${eqOpen ? renderEqDrawer(m.uid) : ""}`;
        })
        .join("");

      const mediaOpen = openMediaCoords.has(g.coordinator_uid);
      const stateLabel = isPlaying
        ? "● Playing"
        : g.state === "TRANSITIONING"
          ? "Loading"
          : g.state === "PAUSED_PLAYBACK"
            ? "Paused"
            : "Idle";
      return `<section class="card ${isPlaying ? "playing" : ""}" data-coord="${escapeHtml(g.coordinator_uid)}" data-zone-name="${escapeHtml(zoneTitle)}">
        <div class="bento-box now-playing">
          <div class="art">${artHtml}</div>
          <div class="track-meta">
            <div class="zone-label">
              <span>${escapeHtml(zoneTitle)}</span>
              <span class="state-badge">${stateLabel}</span>
            </div>
            <div class="track-title" title="${escapeHtml(trackTitle)}">${escapeHtml(trackTitle)}</div>
            ${trackSub ? `<div class="track-sub" title="${escapeHtml(trackSub)}">${escapeHtml(trackSub)}</div>` : ""}
          </div>
        </div>
        <div class="bento-box transport-dock">
          <div class="transport-main">
            <button class="tbtn" data-action="playback" data-coord="${escapeHtml(g.coordinator_uid)}" data-cmd="previous" title="Previous">${ICONS.prev}</button>
            <button class="tbtn play-btn" data-action="playback" data-coord="${escapeHtml(g.coordinator_uid)}" data-cmd="toggle" title="${isPlaying ? "Pause" : "Play"}">${isPlaying ? ICONS.pause : ICONS.play}</button>
            <button class="tbtn" data-action="playback" data-coord="${escapeHtml(g.coordinator_uid)}" data-cmd="next" title="Next">${ICONS.next}</button>
          </div>
          <button class="qbtn ${mediaOpen ? "active" : ""}" data-action="toggle-media" data-coord="${escapeHtml(g.coordinator_uid)}" title="Play link, Queue & Favorites">${ICONS.queue}<span>Queue / Link</span></button>
        </div>
        ${mediaOpen ? renderMediaDrawer(g.coordinator_uid) : ""}
        ${pillsHtml}
        <div class="bento-box sliders">
          <div class="box-label"><span>Volume</span></div>
          ${groupSliderHtml}
          ${memberSlidersHtml}
        </div>
      </section>`;
    })
    .join("");

  // Skip no-op renders when nothing actually changed
  if (!force && html === lastRenderedHtml && mediaDrawerDirty.size === 0) {
    return;
  }

  // Keep live .media-drawer DOM nodes intact across unrelated card updates (preserves hover, scrollbar, focus)
  const preservedDrawers = new Map();
  const savedScrolls = new Map();
  groupsEl.querySelectorAll(".media-drawer[data-media-coord]").forEach((drawer) => {
    const coord = drawer.dataset.mediaCoord;
    if (!coord) return;
    if (openMediaCoords.has(coord) && !mediaDrawerDirty.has(coord)) {
      drawer.classList.remove("media-anim");
      preservedDrawers.set(coord, drawer);
    } else {
      const list = drawer.querySelector(".media-list");
      if (list && list.scrollTop > 0) savedScrolls.set(coord, list.scrollTop);
    }
  });

  lastRenderedHtml = html;
  groupsEl.innerHTML = html;
  mediaDrawerDirty.clear();

  if (preservedDrawers.size > 0 || savedScrolls.size > 0) {
    groupsEl.querySelectorAll(".media-drawer[data-media-coord]").forEach((drawer) => {
      const coord = drawer.dataset.mediaCoord;
      if (!coord) return;
      if (preservedDrawers.has(coord)) {
        drawer.replaceWith(preservedDrawers.get(coord));
      } else if (savedScrolls.has(coord)) {
        const list = drawer.querySelector(".media-list");
        if (list) list.scrollTop = savedScrolls.get(coord);
      }
    });
  }
}

async function poll() {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const state = await api("/api/state");
    statusDot.classList.remove("err");
    statusDot.classList.add("ok");
    render(state);
  } catch (e) {
    statusDot.classList.remove("ok");
    statusDot.classList.add("err");
  } finally {
    pollInFlight = false;
  }
}

function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(poll, 2500);
}

// Event delegation for clicks
groupsEl.addEventListener("click", async (ev) => {
  const card = ev.target.closest(".card[data-coord]");
  if (card) selectedCoordinator = card.dataset.coord;

  const btn = ev.target.closest("[data-action]");
  if (!btn || btn.disabled) return;
  const action = btn.dataset.action;

  try {
    if (action === "vol-step") {
      stepRowVolume(btn.closest(".vol-row"), Number(btn.dataset.delta));
      return;
    } else if (action === "eq-step") {
      stepEqRow(btn.closest(".eq-row"), Number(btn.dataset.delta));
      return;
    } else if (action === "playback") {
      await api(`/api/groups/${encodeURIComponent(btn.dataset.coord)}/playback`, {
        method: "POST",
        body: JSON.stringify({ action: btn.dataset.cmd }),
      });
      setTimeout(poll, 250);
    } else if (action === "toggle-member") {
      const join = btn.dataset.join === "1";
      await api(`/api/groups/${encodeURIComponent(btn.dataset.coord)}/members`, {
        method: "POST",
        body: JSON.stringify({ uid: btn.dataset.uid, join }),
      });
      setTimeout(poll, 350);
    } else if (action === "party") {
      await api(`/api/groups/${encodeURIComponent(btn.dataset.coord)}/party`, { method: "POST" });
      showToast("Grouped all speakers");
      setTimeout(poll, 450);
    } else if (action === "speaker-mute") {
      await api(`/api/speakers/${encodeURIComponent(btn.dataset.uid)}/mute`, {
        method: "POST",
        body: JSON.stringify({ mute: btn.dataset.mute === "1" }),
      });
      setTimeout(poll, 150);
    } else if (action === "group-mute") {
      await api(`/api/groups/${encodeURIComponent(btn.dataset.coord)}/mute`, {
        method: "POST",
        body: JSON.stringify({ mute: btn.dataset.mute === "1" }),
      });
      setTimeout(poll, 150);
    } else if (action === "sync-volume") {
      const res = await api(`/api/groups/${encodeURIComponent(btn.dataset.coord)}/sync-volume`, {
        method: "POST",
      });
      showToast(`Synced volume to ${res.volume}%`);
      setTimeout(poll, 200);
    } else if (action === "toggle-eq") {
      const uid = btn.dataset.uid;
      if (openEqUids.has(uid)) {
        openEqUids.delete(uid);
        animatingEqUids.delete(uid);
        if (lastState) render(lastState, true);
      } else if (eqCache.has(uid)) {
        openEqUids.add(uid);
        animatingEqUids.add(uid);
        if (lastState) render(lastState, true);
        setTimeout(() => animatingEqUids.delete(uid), 220);
        const prev = eqCache.get(uid);
        api(`/api/speakers/${encodeURIComponent(uid)}/eq`)
          .then((eq) => {
            eqCache.set(uid, eq);
            if (
              openEqUids.has(uid) &&
              lastState &&
              (prev.bass !== eq.bass || prev.treble !== eq.treble || prev.loudness !== eq.loudness)
            ) {
              render(lastState, true);
            }
          })
          .catch(() => {});
      } else {
        // Fetch first with a delayed loading state so fast LAN reads open in one smooth shot
        let slowTimer = setTimeout(() => {
          if (!eqCache.has(uid)) {
            openEqUids.add(uid);
            animatingEqUids.add(uid);
            if (lastState) render(lastState, true);
          }
        }, 180);
        try {
          const eq = await api(`/api/speakers/${encodeURIComponent(uid)}/eq`);
          clearTimeout(slowTimer);
          eqCache.set(uid, eq);
          openEqUids.add(uid);
          animatingEqUids.add(uid);
          if (lastState) render(lastState, true);
          setTimeout(() => animatingEqUids.delete(uid), 220);
        } catch (e) {
          clearTimeout(slowTimer);
          openEqUids.delete(uid);
          if (lastState) render(lastState, true);
          showToast(`EQ error: ${e.message}`);
        }
      }
    } else if (action === "eq-loudness") {
      const uid = btn.dataset.uid;
      const cur = eqCache.get(uid) || { bass: 0, treble: 0, loudness: false };
      scheduleEq(uid, { loudness: !cur.loudness });
      if (lastState) render(lastState, true);
    } else if (action === "eq-reset") {
      const uid = btn.dataset.uid;
      scheduleEq(uid, { bass: 0, treble: 0 });
      if (lastState) render(lastState, true);
      showToast("Reset Bass & Treble to 0");
    } else if (action === "toggle-media") {
      const coord = btn.dataset.coord;
      if (openMediaCoords.has(coord)) {
        openMediaCoords.delete(coord);
        animatingMediaCoords.delete(coord);
        mediaDrawerDirty.delete(coord);
        if (lastState) render(lastState, true);
      } else {
        openMediaCoords.add(coord);
        animatingMediaCoords.add(coord);
        mediaDrawerDirty.add(coord);
        if (lastState) render(lastState, true);
        setTimeout(() => animatingMediaCoords.delete(coord), 220);
        fetchQueue(coord, true);
        if (favoritesCache === null) fetchFavorites(true);
      }
    } else if (action === "media-tab") {
      const coord = btn.dataset.coord;
      const tab = btn.dataset.tab;
      mediaTabByCoord.set(coord, tab);
      mediaDrawerDirty.add(coord);
      if (lastState) render(lastState, true);
      if (tab === "queue") fetchQueue(coord, true);
      if (tab === "favorites" && favoritesCache === null) fetchFavorites(true);
    } else if (action === "media-refresh") {
      const coord = btn.dataset.coord;
      const tab = mediaTabByCoord.get(coord) || "queue";
      if (tab === "queue") await fetchQueue(coord, true);
      else await fetchFavorites(true);
    } else if (action === "link-play" || action === "link-next" || action === "link-queue") {
      const coord = btn.dataset.coord;
      const input = groupsEl.querySelector(`.link-input[data-coord="${CSS.escape(coord)}"]`);
      const url = input ? input.value : linkDrafts.get(coord) || "";
      const mode = action === "link-queue" ? "queue" : action === "link-next" ? "next" : "play";
      await sendLink(coord, url, mode);
    } else if (action === "queue-remove") {
      ev.stopPropagation();
      const coord = btn.dataset.coord;
      const index = Number(btn.dataset.index);
      // Optimistic removal
      const cached = queueCache.get(coord);
      if (cached && Array.isArray(cached.items)) {
        cached.items = cached.items
          .filter((it) => it.index !== index)
          .map((it, i) => ({ ...it, index: i }));
        cached.total = Math.max(0, (cached.total || 1) - 1);
        if (cached.current_index === index) cached.current_index = -1;
        else if (cached.current_index > index) cached.current_index -= 1;
        mediaDrawerDirty.add(coord);
        if (lastState) render(lastState, true);
      }
      await api(`/api/groups/${encodeURIComponent(coord)}/queue/remove`, {
        method: "POST",
        body: JSON.stringify({ index }),
      });
      setTimeout(() => fetchQueue(coord, true), 250);
    } else if (action === "queue-play") {
      const coord = btn.dataset.coord;
      const index = Number(btn.dataset.index);
      await api(`/api/groups/${encodeURIComponent(coord)}/queue/play`, {
        method: "POST",
        body: JSON.stringify({ index }),
      });
      setTimeout(() => {
        fetchQueue(coord, true);
        poll();
      }, 300);
    } else if (action === "queue-clear") {
      const coord = btn.dataset.coord;
      const res = await api(`/api/groups/${encodeURIComponent(coord)}/queue/clear`, { method: "POST" });
      showToast(res.kept_current ? "Cleared rest of queue (kept current track)" : "Cleared queue");
      setTimeout(() => {
        fetchQueue(coord, true);
        poll();
      }, 250);
    } else if (action === "fav-play" || action === "fav-queue") {
      ev.stopPropagation();
      const coord = btn.dataset.coord;
      const uri = btn.dataset.uri;
      const mode = action === "fav-queue" ? "queue" : "play";
      const res = await api(`/api/groups/${encodeURIComponent(coord)}/play-favorite`, {
        method: "POST",
        body: JSON.stringify({ uri, mode }),
      });
      showToast(mode === "queue" ? `Queued ${res.title || "favorite"}` : `Playing ${res.title || "favorite"}`);
      setTimeout(() => {
        if (openMediaCoords.has(coord)) fetchQueue(coord, true);
        poll();
      }, 350);
    }
  } catch (e) {
    showToast(e.message);
  }
});

// Link input draft tracking + Enter to play / Shift+Enter to queue
groupsEl.addEventListener("input", (ev) => {
  if (ev.target.classList?.contains("link-input")) {
    linkDrafts.set(ev.target.dataset.coord, ev.target.value);
  }
});

groupsEl.addEventListener("keydown", (ev) => {
  if (!ev.target.classList?.contains("link-input")) return;
  if (ev.key === "Enter") {
    ev.preventDefault();
    sendLink(ev.target.dataset.coord, ev.target.value, ev.shiftKey ? "queue" : "play");
  }
});

// Drag & drop: (1) reorder queue items, (2) drop external Spotify links onto any room card
function clearQueueDropMarkers() {
  groupsEl.querySelectorAll(".queue-item.drop-before, .queue-item.drop-after").forEach((el) => {
    el.classList.remove("drop-before", "drop-after");
  });
}

groupsEl.addEventListener("dragstart", (ev) => {
  const qItem = ev.target.closest(".queue-item[data-coord]");
  if (!qItem) return;
  draggingQueue = {
    coord: qItem.dataset.coord,
    fromIndex: Number(qItem.dataset.index),
  };
  qItem.classList.add("dragging");
  ev.dataTransfer.effectAllowed = "move";
  ev.dataTransfer.setData("text/x-sonos-queue", String(draggingQueue.fromIndex));
});

groupsEl.addEventListener("dragend", () => {
  draggingQueue = null;
  groupsEl.querySelectorAll(".queue-item.dragging").forEach((el) => el.classList.remove("dragging"));
  clearQueueDropMarkers();
});

groupsEl.addEventListener("dragover", (ev) => {
  if (draggingQueue) {
    const qItem = ev.target.closest(".queue-item[data-coord]");
    if (!qItem || qItem.dataset.coord !== draggingQueue.coord) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = "move";
    clearQueueDropMarkers();
    const list = qItem.parentElement;
    const rows = Array.from(list.querySelectorAll(".queue-item[data-coord]"));
    const rect = qItem.getBoundingClientRect();
    const after = ev.clientY > rect.top + rect.height / 2;
    const insertAt = Number(qItem.dataset.index) + (after ? 1 : 0);
    // No-op gap right before or right after the dragged track itself
    if (insertAt === draggingQueue.fromIndex || insertAt === draggingQueue.fromIndex + 1) {
      return;
    }
    if (insertAt < rows.length) {
      rows[insertAt].classList.add("drop-before");
    } else if (rows.length > 0) {
      rows[rows.length - 1].classList.add("drop-after");
    }
    return;
  }
  const card = ev.target.closest(".card[data-coord]");
  if (!card) return;
  ev.preventDefault();
  ev.dataTransfer.dropEffect = "copy";
  card.classList.add("drop-target");
});

groupsEl.addEventListener("dragleave", (ev) => {
  if (draggingQueue) return;
  const card = ev.target.closest(".card[data-coord]");
  if (!card) return;
  if (!card.contains(ev.relatedTarget)) {
    card.classList.remove("drop-target");
  }
});

groupsEl.addEventListener("drop", async (ev) => {
  if (draggingQueue) {
    const { coord, fromIndex } = draggingQueue;
    const qItem = ev.target.closest(".queue-item[data-coord]");
    clearQueueDropMarkers();
    draggingQueue = null;
    if (!qItem || qItem.dataset.coord !== coord) return;
    ev.preventDefault();
    const rect = qItem.getBoundingClientRect();
    const after = ev.clientY > rect.top + rect.height / 2;
    let targetIndex = Number(qItem.dataset.index) + (after ? 1 : 0);
    if (fromIndex < targetIndex) targetIndex -= 1;
    if (targetIndex === fromIndex || targetIndex < 0) return;

    // Optimistic reorder
    const cached = queueCache.get(coord);
    if (cached && Array.isArray(cached.items)) {
      const [moved] = cached.items.splice(fromIndex, 1);
      if (moved) {
        cached.items.splice(targetIndex, 0, moved);
        cached.items = cached.items.map((it, i) => ({ ...it, index: i }));
        if (cached.current_index === fromIndex) cached.current_index = targetIndex;
        else if (fromIndex < cached.current_index && targetIndex >= cached.current_index) cached.current_index -= 1;
        else if (fromIndex > cached.current_index && targetIndex <= cached.current_index) cached.current_index += 1;
        mediaDrawerDirty.add(coord);
        if (lastState) render(lastState, true);
      }
    }

    try {
      await api(`/api/groups/${encodeURIComponent(coord)}/queue/move`, {
        method: "POST",
        body: JSON.stringify({ from_index: fromIndex, to_index: targetIndex }),
      });
      setTimeout(() => fetchQueue(coord, true), 250);
    } catch (e) {
      showToast(`Reorder error: ${e.message}`);
      fetchQueue(coord, true);
    }
    return;
  }

  const card = ev.target.closest(".card[data-coord]");
  if (!card) return;
  ev.preventDefault();
  card.classList.remove("drop-target");
  const raw =
    ev.dataTransfer.getData("text/uri-list") ||
    ev.dataTransfer.getData("text/plain") ||
    "";
  const firstLine = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("#"));
  if (firstLine) {
    selectedCoordinator = card.dataset.coord;
    sendLink(card.dataset.coord, firstLine, ev.shiftKey ? "queue" : "play");
  }
});

// Global paste (Ctrl+V) outside inputs: play Spotify/stream links on active group
window.addEventListener("paste", (ev) => {
  const tag = document.activeElement?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA") return;
  const text = (ev.clipboardData?.getData("text") || "").trim();
  if (!/(open\.spotify\.com\/|spotify:|x-rincon-mp3radio:\/\/)/i.test(text)) return;
  const g = getActiveGroup();
  if (!g) return;
  ev.preventDefault();
  sendLink(g.coordinator_uid, text, "play");
});

// Volume sliders (optimistic + debounced)
groupsEl.addEventListener("pointerdown", (ev) => {
  const input = ev.target.closest('input[type="range"]');
  if (input) draggingKeys.add(input.dataset.sliderKey || `${input.dataset.eqUid}:${input.dataset.eqField}`);
});

window.addEventListener("pointerup", () => {
  if (draggingKeys.size > 0) {
    draggingKeys.clear();
    setTimeout(poll, 350);
  }
});

groupsEl.addEventListener("input", (ev) => {
  const input = ev.target.closest('input[type="range"]');
  if (!input) return;
  if (input.dataset.eqField) {
    const val = Math.max(-10, Math.min(10, Math.round(Number(input.value))));
    const out = input.parentElement.querySelector(".eq-val");
    if (out) out.textContent = formatEqVal(val);
    scheduleEq(input.dataset.eqUid, { [input.dataset.eqField]: val });
    return;
  }
  const pct = input.parentElement.querySelector(".vol-pct");
  if (pct) pct.textContent = input.value;
  scheduleVolume(input.dataset.sliderKey, input.dataset.url, input.value);
});

document.getElementById("btn-ungroup-all").addEventListener("click", async () => {
  try {
    await api("/api/ungroup-all", { method: "POST" });
    showToast("Ungrouped all speakers");
    setTimeout(poll, 450);
  } catch (e) {
    showToast(e.message);
  }
});

document.getElementById("btn-refresh").addEventListener("click", async () => {
  showToast("Scanning network…");
  try {
    const r = await api("/api/discover", { method: "POST" });
    showToast(`Found ${r.count} speaker(s)`);
    poll();
  } catch (e) {
    showToast(e.message);
  }
});

function getActiveGroup() {
  const groups = lastState?.groups || [];
  if (!groups.length) return null;
  if (selectedCoordinator) {
    const found = groups.find((g) => g.coordinator_uid === selectedCoordinator);
    if (found) return found;
  }
  return groups.find((g) => g.state === "PLAYING") || groups[0];
}

function stepActiveGroupVolume(delta) {
  const g = getActiveGroup();
  if (!g) return;
  const card = groupsEl.querySelector(`.card[data-coord="${CSS.escape(g.coordinator_uid)}"]`);
  const row = card?.querySelector(".vol-row.group-row") || card?.querySelector(".vol-row");
  stepRowVolume(row, delta);
}

window.addEventListener("keydown", async (ev) => {
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
  const tag = document.activeElement?.tagName;
  if (tag === "INPUT" && document.activeElement.type !== "range") return;
  if (tag === "TEXTAREA" || tag === "SELECT") return;

  const key = ev.key;
  if (key === "+" || key === "=" || key === "ArrowUp") {
    ev.preventDefault();
    stepActiveGroupVolume(1);
  } else if (key === "-" || key === "_" || key === "ArrowDown") {
    ev.preventDefault();
    stepActiveGroupVolume(-1);
  } else if (key === " ") {
    ev.preventDefault();
    const g = getActiveGroup();
    if (!g) return;
    try {
      await api(`/api/groups/${encodeURIComponent(g.coordinator_uid)}/playback`, {
        method: "POST",
        body: JSON.stringify({ action: "toggle" }),
      });
      setTimeout(poll, 250);
    } catch (e) {
      showToast(e.message);
    }
  } else if (key === "m" || key === "M") {
    ev.preventDefault();
    const g = getActiveGroup();
    if (!g) return;
    try {
      const nextMute = !g.group_mute;
      await api(`/api/groups/${encodeURIComponent(g.coordinator_uid)}/mute`, {
        method: "POST",
        body: JSON.stringify({ mute: nextMute }),
      });
      showToast(nextMute ? "Muted" : "Unmuted");
      setTimeout(poll, 150);
    } catch (e) {
      showToast(e.message);
    }
  } else if (key === "[" || key === "]") {
    ev.preventDefault();
    const g = getActiveGroup();
    if (!g) return;
    try {
      await api(`/api/groups/${encodeURIComponent(g.coordinator_uid)}/playback`, {
        method: "POST",
        body: JSON.stringify({ action: key === "]" ? "next" : "previous" }),
      });
      setTimeout(poll, 250);
    } catch (e) {
      showToast(e.message);
    }
  }
});

poll();
startPolling();
