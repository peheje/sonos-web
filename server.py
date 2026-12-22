from __future__ import annotations

import logging
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import soco
import soco.config
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

soco.config.REQUEST_TIMEOUT = 3.0

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("sonos-web")

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"

app = FastAPI(title="Sonos Controller")
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

_lock = threading.RLock()
_speakers: dict[str, soco.SoCo] = {}
_executor = ThreadPoolExecutor(max_workers=16)


class VolumeBody(BaseModel):
    volume: int = Field(..., ge=0, le=100)


class MuteBody(BaseModel):
    mute: bool


class EqBody(BaseModel):
    bass: int | None = Field(default=None, ge=-10, le=10)
    treble: int | None = Field(default=None, ge=-10, le=10)
    loudness: bool | None = None


class PlaybackBody(BaseModel):
    action: str  # play | pause | toggle | next | previous


class MemberBody(BaseModel):
    uid: str
    join: bool


def discover_speakers(timeout: int = 3) -> dict[str, soco.SoCo]:
    found = soco.discover(timeout=timeout) or set()
    visible: dict[str, soco.SoCo] = {}
    for sp in found:
        try:
            if sp.is_visible:
                visible[sp.uid] = sp
        except Exception as exc:
            log.warning("Skipping speaker %s during discovery: %s", getattr(sp, "ip_address", "?"), exc)
    with _lock:
        if visible:
            _speakers.clear()
            _speakers.update(visible)
        return dict(_speakers)


def get_speakers() -> dict[str, soco.SoCo]:
    with _lock:
        if _speakers:
            return dict(_speakers)
    return discover_speakers()


def get_speaker(uid: str) -> soco.SoCo:
    speakers = get_speakers()
    sp = speakers.get(uid)
    if not sp:
        speakers = discover_speakers()
        sp = speakers.get(uid)
    if not sp:
        raise HTTPException(status_code=404, detail=f"Speaker not found: {uid}")
    return sp


def _normalize_art(art_uri: str, ip_address: str) -> str:
    if not art_uri:
        return ""
    if art_uri.startswith("/"):
        return f"http://{ip_address}:1400{art_uri}"
    return art_uri


def _read_speaker_audio(sp: soco.SoCo) -> dict[str, Any]:
    try:
        info = sp.get_speaker_info(refresh=False)
    except Exception:
        info = {}
    try:
        vol = int(sp.volume)
    except Exception:
        vol = 0
    try:
        muted = bool(sp.mute)
    except Exception:
        muted = False
    return {
        "uid": sp.uid,
        "name": sp.player_name,
        "ip": sp.ip_address,
        "model": info.get("model_name", ""),
        "volume": vol,
        "mute": muted,
    }


def _read_group_state(
    coord: soco.SoCo,
    visible_members: list[soco.SoCo],
    audio_by_uid: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    transport_state = "STOPPED"
    try:
        transport = coord.get_current_transport_info()
        transport_state = transport.get("current_transport_state", "STOPPED")
    except Exception as exc:
        log.debug("transport error for %s: %s", coord.player_name, exc)

    track: dict[str, Any] = {
        "title": "",
        "artist": "",
        "album": "",
        "album_art": "",
        "position": "",
        "duration": "",
    }
    try:
        ti = coord.get_current_track_info()
        title = (ti.get("title") or "").strip()
        artist = (ti.get("artist") or "").strip()
        album = (ti.get("album") or "").strip()
        art = _normalize_art((ti.get("album_art") or "").strip(), coord.ip_address)

        # Fallback for radio / line-in streams where track title is empty or a raw URI
        if not artist and (not title or title.startswith("x-") or "://" in title):
            try:
                mi = coord.get_current_media_info()
                channel = (mi.get("channel") or "").strip()
                if channel:
                    title = channel
            except Exception:
                pass

        track = {
            "title": title,
            "artist": artist,
            "album": album,
            "album_art": art,
            "position": ti.get("position", ""),
            "duration": ti.get("duration", ""),
        }
    except Exception as exc:
        log.debug("track error for %s: %s", coord.player_name, exc)

    members = []
    for m in visible_members:
        data = dict(audio_by_uid[m.uid])
        data["is_coordinator"] = m.uid == coord.uid
        members.append(data)

    members.sort(key=lambda x: (not x["is_coordinator"], x["name"].lower()))

    # Group volume/mute
    try:
        group_volume = int(coord.group.volume)
    except Exception:
        group_volume = round(sum(m["volume"] for m in members) / max(len(members), 1))
    try:
        group_mute = bool(coord.group.mute)
    except Exception:
        group_mute = all(m["mute"] for m in members)

    return {
        "coordinator_uid": coord.uid,
        "coordinator_name": coord.player_name,
        "state": transport_state,
        "track": track,
        "group_volume": group_volume,
        "group_mute": group_mute,
        "members": members,
    }


@app.on_event("startup")
def _startup() -> None:
    try:
        found = discover_speakers(timeout=3)
        log.info("Discovered %d visible Sonos speakers", len(found))
    except Exception as exc:
        log.warning("Initial discovery failed: %s", exc)


@app.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/state")
def api_state() -> dict[str, Any]:
    speakers = get_speakers()
    if not speakers:
        return {"groups": [], "speakers": []}

    # Pick one speaker to read authoritative zone topology
    any_sp = next(iter(speakers.values()))
    try:
        zone_groups = list(any_sp.all_groups)
    except Exception:
        speakers = discover_speakers()
        if not speakers:
            return {"groups": [], "speakers": []}
        any_sp = next(iter(speakers.values()))
        zone_groups = list(any_sp.all_groups)

    group_specs: list[tuple[soco.SoCo, list[soco.SoCo]]] = []
    all_visible_map: dict[str, soco.SoCo] = {}

    for zg in zone_groups:
        vis = [m for m in zg.members if m.is_visible]
        if not vis:
            continue
        coord = zg.coordinator if zg.coordinator.is_visible else vis[0]
        for m in vis:
            all_visible_map[m.uid] = m
        group_specs.append((coord, vis))

    with _lock:
        if all_visible_map:
            _speakers.update(all_visible_map)

    # Flat (non-nested) parallel reads: first all speakers' audio, then all groups' transport/track
    audio_futs = {uid: _executor.submit(_read_speaker_audio, sp) for uid, sp in all_visible_map.items()}
    audio_by_uid = {uid: fut.result() for uid, fut in audio_futs.items()}

    futures = [_executor.submit(_read_group_state, coord, vis, audio_by_uid) for coord, vis in group_specs]
    groups = [f.result() for f in futures]

    # Sort: PLAYING first, then TRANSITIONING, then PAUSED_PLAYBACK, then STOPPED; then by name
    order = {"PLAYING": 0, "TRANSITIONING": 1, "PAUSED_PLAYBACK": 2, "STOPPED": 3}
    groups.sort(key=lambda g: (order.get(g["state"], 4), g["coordinator_name"].lower()))

    flat_speakers = [
        {"uid": m["uid"], "name": m["name"], "coordinator_uid": g["coordinator_uid"]}
        for g in groups
        for m in g["members"]
    ]
    flat_speakers.sort(key=lambda s: s["name"].lower())

    return {"groups": groups, "speakers": flat_speakers}


@app.post("/api/discover")
def api_discover() -> dict[str, Any]:
    found = discover_speakers(timeout=3)
    return {"count": len(found)}


@app.post("/api/speakers/{uid}/volume")
def api_speaker_volume(uid: str, body: VolumeBody) -> dict[str, Any]:
    sp = get_speaker(uid)
    try:
        sp.volume = body.volume
        return {"ok": True, "volume": body.volume}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/speakers/{uid}/mute")
def api_speaker_mute(uid: str, body: MuteBody) -> dict[str, Any]:
    sp = get_speaker(uid)
    try:
        sp.mute = body.mute
        return {"ok": True, "mute": body.mute}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.get("/api/speakers/{uid}/eq")
def api_speaker_eq_get(uid: str) -> dict[str, Any]:
    sp = get_speaker(uid)
    try:
        return {
            "bass": int(sp.bass),
            "treble": int(sp.treble),
            "loudness": bool(sp.loudness),
        }
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/speakers/{uid}/eq")
def api_speaker_eq_set(uid: str, body: EqBody) -> dict[str, Any]:
    sp = get_speaker(uid)
    try:
        if body.bass is not None:
            sp.bass = body.bass
        if body.treble is not None:
            sp.treble = body.treble
        if body.loudness is not None:
            sp.loudness = body.loudness
        return {"ok": True}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/groups/{coordinator_uid}/volume")
def api_group_volume(coordinator_uid: str, body: VolumeBody) -> dict[str, Any]:
    sp = get_speaker(coordinator_uid)
    try:
        sp.group.volume = body.volume
        return {"ok": True, "volume": body.volume}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/groups/{coordinator_uid}/mute")
def api_group_mute(coordinator_uid: str, body: MuteBody) -> dict[str, Any]:
    sp = get_speaker(coordinator_uid)
    try:
        sp.group.mute = body.mute
        return {"ok": True, "mute": body.mute}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/groups/{coordinator_uid}/sync-volume")
def api_group_sync_volume(coordinator_uid: str) -> dict[str, Any]:
    sp = get_speaker(coordinator_uid)
    try:
        members = [m for m in sp.group.members if m.is_visible] if sp.group else [sp]
        if not members:
            raise HTTPException(status_code=404, detail="No visible speakers in group")

        def _get_vol(m: soco.SoCo) -> int:
            return int(m.volume)

        vols = list(_executor.map(_get_vol, members))
        avg = round(sum(vols) / len(vols))

        def _set_vol(m: soco.SoCo) -> None:
            m.volume = avg

        list(_executor.map(_set_vol, members))
        return {"ok": True, "volume": avg}
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/groups/{coordinator_uid}/playback")
def api_playback(coordinator_uid: str, body: PlaybackBody) -> dict[str, Any]:
    sp = get_speaker(coordinator_uid)
    coord = sp.group.coordinator if sp.group else sp
    action = body.action.lower()
    try:
        if action == "toggle":
            state = coord.get_current_transport_info().get("current_transport_state")
            if state == "PLAYING":
                coord.pause()
            else:
                coord.play()
        elif action == "play":
            coord.play()
        elif action == "pause":
            coord.pause()
        elif action == "next":
            coord.next()
        elif action == "previous":
            coord.previous()
        else:
            raise HTTPException(status_code=400, detail=f"Unknown action: {action}")
        return {"ok": True}
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/groups/{coordinator_uid}/members")
def api_group_member(coordinator_uid: str, body: MemberBody) -> dict[str, Any]:
    coord = get_speaker(coordinator_uid)
    member = get_speaker(body.uid)
    try:
        if body.join:
            if member.uid != coord.uid:
                member.join(coord)
        else:
            member.unjoin()
        return {"ok": True}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/groups/{coordinator_uid}/party")
def api_party(coordinator_uid: str) -> dict[str, Any]:
    coord = get_speaker(coordinator_uid)
    try:
        coord.partymode()
        return {"ok": True}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/ungroup-all")
def api_ungroup_all() -> dict[str, Any]:
    speakers = get_speakers()
    errors = []
    for sp in speakers.values():
        try:
            vis = [m for m in sp.group.members if m.is_visible] if sp.group else []
            if len(vis) > 1:
                sp.unjoin()
        except Exception as exc:
            errors.append(f"{sp.player_name}: {exc}")
    return {"ok": True, "errors": errors}
