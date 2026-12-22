# sonos-web

Minimal local web controller for Sonos speakers (~47 MB RAM) built with Python (`soco` + FastAPI) and vanilla HTML/CSS/JS — designed to pair cleanly with Spotify Web Player (`open.spotify.com`) in a 1/3 + 2/3 Firefox Split View window on Linux.

## Features
- **Now Playing** cards (playing zones sorted first) with album art and play/pause/prev/next
- **One-click room grouping** via inline room pill toggles + **Everywhere** + **Ungroup all**
- **Volume & mute** per room and per group, **Sync** button (levels all rooms in a group to their average), plus `−`/`+` ±1 step buttons
- **Per-speaker EQ drawer** (Bass, Treble, Loudness, Reset) loaded on demand
- **Keyboard shortcuts:** `↑`/`↓` or `+`/`-` (vol ±1), `Space` (play/pause), `M` (mute), `[`/`]` (prev/next)
- **Zero build step** — runs as a `systemd --user` service on `http://127.0.0.1:8787`

## Quick Start
```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/uvicorn server:app --host 127.0.0.1 --port 8787
```

See [KNOWLEDGE.md](KNOWLEDGE.md) for the full architecture, systemd auto-start setup, and dedicated Firefox 1/3 + 2/3 Split View configuration.
