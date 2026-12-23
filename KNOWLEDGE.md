# Sonos + Spotify Minimal Linux Desktop Setup — Knowledge & Replication Guide

This document describes the complete setup for controlling a local Sonos system alongside Spotify Web Player on Linux (Fedora Workstation / GNOME Wayland) in a single, one-click, 1/3 + 2/3 split window. It is written so an LLM or human can replicate the setup nearly identically on another machine.

---

## 1. Design Philosophy & Why This Exists

- **No heavy desktop apps:** Uninstalled both Gnomos (GTK4 Flatpak, ~500 MB RAM) and the Spotify Flatpak (window resize/titlebar bugs on GNOME Wayland).
- **Split responsibilities:**
  - **Sonos control** (`http://127.0.0.1:8787`): Custom lightweight local web app (~47 MB RAM) built on Python + `soco` + FastAPI + vanilla HTML/CSS/JS. Zero npm/build step, auto-starts via `systemd --user`.
  - **Music browsing & casting** (`https://open.spotify.com/collection/albums`): Official Spotify Web Player in Firefox with Widevine DRM enabled, casting via Spotify Connect directly to Sonos speakers.
- **One-click 1/3 + 2/3 layout:** Because `open.spotify.com` blocks iframes (`X-Frame-Options` / `frame-ancestors`) and GNOME Wayland does not allow two separate windows to position themselves at custom ratios, both pages live inside **one dedicated Firefox profile** (`sonos-spotify`) using **Firefox's built-in Split View**, styled with `userChrome.css` to lock the left pane to 1/3 (Sonos) and right pane to 2/3 (Spotify) and hide the unfocused pane's URL footer badge.
- **Short room names:** Renamed Sonos rooms on the speakers themselves to crisp 1-word names (`Living`, `Dining`, `Guest`, `Kitchen`, `Den`) so they never truncate in a 1/3-width pane.

---

## 2. File Map

| Path | Purpose |
|---|---|
| `/home/peter/Projects/sonos-web/.venv` | Python venv (`soco`, `fastapi`, `uvicorn`) |
| `/home/peter/Projects/sonos-web/server.py` | FastAPI + SoCo backend (`127.0.0.1:8787`) |
| `/home/peter/Projects/sonos-web/static/index.html` | Single-page HTML shell + keyboard shortcut footer |
| `/home/peter/Projects/sonos-web/static/style.css` | Dark Adwaita-matching CSS, compact `@media (max-width: 720px)` layout for 1/3 width |
| `/home/peter/Projects/sonos-web/static/app.js` | Frontend polling, optimistic debounced controls, EQ drawer, keyboard shortcuts |
| `/home/peter/.config/systemd/user/sonos-web.service` | User systemd service (auto-starts on login) |
| `/home/peter/.config/sonos-spotify-profile/user.js` | Dedicated Firefox profile prefs (session restore, DRM, `userChrome.css`) |
| `/home/peter/.config/sonos-spotify-profile/chrome/userChrome.css` | Locks Split View to 1/3 + 2/3 and hides `<address-footer>` |
| `/home/peter/.local/bin/sonos-spotify` | Smart launcher (opens both URLs on first run; restores saved session after) |
| `/home/peter/.local/share/applications/sonos-spotify.desktop` | GNOME app menu / Dash to Panel launcher (`StartupWMClass=sonos-spotify`) |

---

## 3. Replication Spec (for LLMs)

### 3.1 Backend (`server.py`)
- **Stack:** Python 3, `soco`, `fastapi`, `uvicorn` bound to `127.0.0.1:8787`.
- **Speaker discovery:**
  - `soco.discover(timeout=3)` on startup (wrapped in `try/except` so booting before Wi-Fi is up never crashes) and lazily on first `GET /api/state` if the speaker cache is empty.
  - Filter strictly by `sp.is_visible` so bonded stereo pairs (e.g., Play:5 L/R) appear once as the visible coordinator.
- **Fast concurrent state polling (`GET /api/state`):**
  - Set `soco.config.REQUEST_TIMEOUT = 3.0` so an unreachable speaker never hangs a worker.
  - Use a `ThreadPoolExecutor(max_workers=16)` with **flat (non-nested)** submissions: first fetch all speakers' `volume`/`mute` in parallel, then fetch all groups' transport/track info in parallel (~150 ms total). Never submit child futures to the same pool from inside a worker thread (avoids thread-pool starvation deadlocks under concurrent polls).
  - In `app.js`, guard `poll()` with `pollInFlight` so overlapping poll requests never pile up.
  - Normalize relative `album_art` paths starting with `/` by prepending `f"http://{coord.ip_address}:1400"`.
  - If `artist` is empty and `title` is empty or looks like a raw URI (`x-...` or `://`), fall back to `coord.get_current_media_info().get("channel")` for radio streams.
  - Sort groups: `PLAYING` first, then `TRANSITIONING`, `PAUSED_PLAYBACK`, `STOPPED`, then alphabetically by `coordinator_name`.
  - Sort members within each group: coordinator first, then alphabetically.
- **API Endpoints:**
  - `GET /` → serves `static/index.html`
  - `GET /api/state` → `{ groups: [...], speakers: [...] }`
  - `POST /api/discover` → rediscovers visible speakers, returns `{ count }`
  - `POST /api/speakers/{uid}/volume` (`{ volume: 0..100 }`) → sets `sp.volume`
  - `POST /api/speakers/{uid}/mute` (`{ mute: bool }`) → sets `sp.mute`
  - `GET /api/speakers/{uid}/eq` → returns `{ bass: -10..10, treble: -10..10, loudness: bool }` (fetched on demand only when the user opens a speaker's EQ drawer)
  - `POST /api/speakers/{uid}/eq` (`{ bass?, treble?, loudness? }`) → sets `sp.bass`, `sp.treble`, `sp.loudness`
  - `POST /api/groups/{coordinator_uid}/volume` (`{ volume: 0..100 }`) → sets `sp.group.volume` (proportional scaling across grouped rooms)
  - `POST /api/groups/{coordinator_uid}/mute` (`{ mute: bool }`) → sets `sp.group.mute`
  - `POST /api/groups/{coordinator_uid}/sync-volume` → reads current volume of all visible members in parallel, computes `round(sum(vols) / len(vols))`, sets every visible member to that exact average in parallel, returns `{ ok: true, volume: avg }`
  - `POST /api/groups/{coordinator_uid}/playback` (`{ action: "play"|"pause"|"toggle"|"next"|"previous" }`)
  - `POST /api/groups/{coordinator_uid}/members` (`{ uid, join: bool }`) → `member.join(coord)` or `member.unjoin()`
  - `POST /api/groups/{coordinator_uid}/party` → `coord.partymode()`
  - `POST /api/ungroup-all` → calls `unjoin()` on any speaker in a multi-room group

### 3.2 Frontend (`static/index.html`, `style.css`, `app.js`)
- **Visual design:**
  - Dark theme matching GNOME Adwaita Dark: `--bg: #121215`, `--surface: #1b1b20`, `--surface-2: #24242b`, `--border: #2c2c35`, `--text: #f3f3f6`, `--muted: #9898a6`, `--accent: #22c55e`, `--danger: #ef4444`.
  - No Sonos Favorites UI (intentionally omitted to keep cards uncluttered).
  - Compact responsive styling under `@media (max-width: 720px)` tailored for a 1/3-width split pane (`44px` album art, `76px` room-name column, tight padding, `22px` step buttons).
- **Card structure (one card per Sonos group):**
  1. **Now Playing row:** Album art thumbnail, zone label + green `● Playing` badge, track title + artist/album, Prev / Play-Pause / Next circular icon buttons.
  2. **Room grouping pills:** All rooms in the house rendered as toggle pills right on the card (lit = in group; click to join/unjoin in one click; sole remaining room disabled), followed inline by a dashed **Everywhere** pill (no `margin-left: auto` so it wraps cleanly on narrow widths).
  3. **Volume rows:**
     - When `members.length > 1`, a top **All (N)** group row with mute button, `All (N)` label + compact **Sync** button (calls `/sync-volume`), `−` button, range slider, `+` button, and `%` readout.
     - One row per member room: mute button, room name, `−` button, range slider, `+` button, `%` readout, and an **EQ** toggle button.
     - All `−` and `+` buttons use centered inline SVGs (not text glyphs, which sit off-center due to font baseline metrics).
  4. **Inline EQ drawer** (hidden until **EQ** is clicked): Bass slider (`-10..+10`), Treble slider (`-10..+10`), **Loudness: On/Off** pill toggle, and **Reset 0 / 0** button. Open drawer state (`openEqUids`) persists across background polls.
- **Race-free volume & polling logic (critical):**
  - Poll `/api/state` every `2500 ms`.
  - Never do a read-from-speaker-then-increment loop. Stepping volume (`−`/`+` click or keyboard repeat) reads the local `input.value`, clamps `Math.max(0, Math.min(100, cur + delta))` with `Number.isFinite` guard, updates the DOM optimistically, and coalesces into a single debounced `POST` (`120 ms`).
  - Suppress background `render()` while `draggingKeys.size > 0 || volumeTimers.size > 0 || eqTimers.size > 0 || inFlightVolumes > 0 || Date.now() < holdRenderUntil` (extended `1000 ms` on input and `450 ms` after request completion, followed by a reconciling `poll()` at `500 ms`). Explicit UI clicks (toggling EQ, Loudness, Reset) call `render(lastState, true)` to re-render immediately.
- **Keyboard shortcuts** (targets last-clicked card, else playing group, else first group):
  - `↑` / `↓` or `+` (`=`) / `-`: volume ±1
  - `Space`: play/pause
  - `M`: mute/unmute
  - `[` / `]`: previous / next track
  - Displayed in a subtle bottom footer with flex-centered `<kbd>` pills (and inline SVG icons for `+` and `-`).

---

## 4. Exact Configs & Commands

### 4.1 Install Backend & Systemd Service
```bash
mkdir -p ~/Projects/sonos-web/static
python3 -m venv ~/Projects/sonos-web/.venv
~/Projects/sonos-web/.venv/bin/pip install --upgrade pip soco fastapi uvicorn
```

`~/.config/systemd/user/sonos-web.service`:
```ini
[Unit]
Description=Minimal Sonos Web Controller
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/home/peter/Projects/sonos-web
ExecStart=/home/peter/Projects/sonos-web/.venv/bin/uvicorn server:app --host 127.0.0.1 --port 8787
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

Enable and start:
```bash
systemctl --user daemon-reload
systemctl --user enable --now sonos-web.service
```

### 4.2 Dedicated Firefox Split View Profile (1/3 Sonos + 2/3 Spotify)
Requires Firefox with native Split View (tested on Firefox 162.0 on Fedora 45).

Create profile:
```bash
mkdir -p ~/.config/sonos-spotify-profile/chrome
firefox -CreateProfile "sonos-spotify $HOME/.config/sonos-spotify-profile"
```

`~/.config/sonos-spotify-profile/user.js`:
```js
// Always restore previous windows, tabs, and split view
user_pref("browser.startup.page", 3);
user_pref("browser.sessionstore.resume_from_crash", true);
user_pref("browser.tabs.warnOnClose", false);
user_pref("browser.tabs.warnOnCloseOtherTabs", false);
user_pref("browser.shell.checkDefaultBrowser", false);
// Enable DRM (Widevine) for Spotify Web Player
user_pref("media.eme.enabled", true);
// Enable userChrome.css for 1/3 + 2/3 Split View ratio
user_pref("toolkit.legacyUserProfileCustomizations.stylesheets", true);
```

`~/.config/sonos-spotify-profile/chrome/userChrome.css`:
```css
/* Force Split View panes in this profile to 1/3 (Sonos) + 2/3 (Spotify) */
#tabbrowser-tabpanels[splitview] .split-view-panel[column="0"] {
  flex: 0 0 33% !important;
  width: 33% !important;
}

#tabbrowser-tabpanels[splitview] .split-view-panel[column="1"] {
  flex: 1 1 0% !important;
  width: auto !important;
}

/* Hide the URL/security badge in the bottom-right of the unfocused split pane */
#tabbrowser-tabpanels[splitview] address-footer {
  display: none !important;
}

/* Hide the URL bar until focused (press Ctrl+L to reveal it) */
#nav-bar:not(:focus-within) {
  min-height: 0 !important;
  max-height: 0 !important;
  overflow: hidden !important;
  opacity: 0 !important;
  padding: 0 !important;
  margin: 0 !important;
  border: none !important;
}
```

`~/.local/bin/sonos-spotify` (`chmod +x`):
```bash
#!/usr/bin/env bash
set -euo pipefail

PROFILE_DIR="$HOME/.config/sonos-spotify-profile"

if [[ -f "$PROFILE_DIR/sessionstore.jsonlz4" || -f "$PROFILE_DIR/sessionstore-backups/recovery.jsonlz4" ]]; then
  exec env MOZ_APP_REMOTINGNAME=SonosSpotify firefox -P sonos-spotify --name SonosSpotify --class SonosSpotify
else
  exec env MOZ_APP_REMOTINGNAME=SonosSpotify firefox -P sonos-spotify --name SonosSpotify --class SonosSpotify \
    "http://127.0.0.1:8787" \
    "https://open.spotify.com/collection/albums"
fi
```

`~/.local/share/applications/sonos-spotify.desktop`:
```ini
[Desktop Entry]
Name=Sonos + Spotify
Comment=Dedicated Sonos Controller & Spotify Web Player
Exec=/home/peter/.local/bin/sonos-spotify
Icon=audio-speakers
Terminal=false
Type=Application
Categories=AudioVideo;Audio;Music;
StartupNotify=true
StartupWMClass=SonosSpotify
```

### 4.3 One-Time UI Setup After Launching `Sonos + Spotify`
1. Log into `open.spotify.com` in the Spotify tab.
2. Right-click the Sonos tab → **Add Split View** (Sonos on the left as `column="0"`, Spotify on the right as `column="1"`).
3. In Spotify's left **Your Library** sidebar, pick **Albums** + **Grid view** and click the expand (`→`) button (Spotify persists this in browser storage).
4. Pin **Sonos + Spotify** to Dash to Panel. Every future click restores the exact single-window 1/3 Sonos + 2/3 Spotify split layout.

---

## 5. Gotchas & Notes

- **Renaming Sonos rooms via `soco`:** Setting `sp.player_name = "NewName"` updates the speaker immediately, but `soco` caches `player_name` in memory until `sp.get_speaker_info(refresh=True)` or a fresh discovery is called.
- **Why Split View instead of two Firefox windows:** On GNOME Wayland, applications cannot control their own screen coordinates, so two separate windows tile 50/50. Firefox's single-window Split View keeps both pages inside one window where `userChrome.css` controls the exact 33%/67% flex ratio.
- **Why not Spotify Flatpak:** On GNOME Wayland, Spotify's CEF client draws an unstyled blue CSD titlebar unless forced to XWayland (`--nosocket=wayland --socket=x11`), and still has window-resizing quirks. `open.spotify.com` in Firefox avoids all of it.
