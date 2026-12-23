from __future__ import annotations

import logging
import re
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import soco
import soco.config
from soco.plugins.sharelink import ShareLinkPlugin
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


class PlayLinkBody(BaseModel):
    url: str
    mode: str = "play"  # play | queue | next


class PlayFavoriteBody(BaseModel):
    uri: str
    mode: str = "play"  # play | queue


class QueuePlayBody(BaseModel):
    index: int = Field(..., ge=0)


class QueueMoveBody(BaseModel):
    from_index: int = Field(..., ge=0)
    to_index: int = Field(..., ge=0)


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


def _extract_url(raw: str) -> str:
    text = (raw or "").strip()
    m = re.search(r"(https?://\S+|spotify:\S+|x-rincon-mp3radio://\S+)", text)
    return m.group(1).strip() if m else text


@app.get("/api/favorites")
def api_favorites() -> dict[str, Any]:
    speakers = get_speakers()
    if not speakers:
        return {"favorites": []}
    sp = next(iter(speakers.values()))
    try:
        favs = sp.music_library.get_sonos_favorites(max_items=50)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))

    items = []
    for f in favs:
        resources = getattr(f, "resources", None) or []
        if not resources or not getattr(resources[0], "uri", None):
            continue
        uri = resources[0].uri
        art = _normalize_art(getattr(f, "album_art_uri", "") or "", sp.ip_address)
        items.append(
            {
                "title": (getattr(f, "title", "") or "").strip() or "Untitled",
                "description": (getattr(f, "description", "") or "").strip(),
                "art": art,
                "uri": uri,
                "is_container": uri.startswith("x-rincon-cpcontainer:"),
            }
        )
    return {"favorites": items}


@app.post("/api/groups/{coordinator_uid}/play-favorite")
def api_play_favorite(coordinator_uid: str, body: PlayFavoriteBody) -> dict[str, Any]:
    sp = get_speaker(coordinator_uid)
    coord = sp.group.coordinator if sp.group else sp
    try:
        favs = coord.music_library.get_sonos_favorites(max_items=100)
        match = None
        for f in favs:
            resources = getattr(f, "resources", None) or []
            if resources and resources[0].uri == body.uri:
                match = f
                break
        if not match:
            raise HTTPException(status_code=404, detail="Favorite not found on speaker")

        uri = body.uri
        meta = getattr(match, "resource_meta_data", "") or ""
        title = (getattr(match, "title", "") or "").strip()

        if body.mode == "queue":
            pos = coord.add_to_queue(match)
            return {"ok": True, "mode": "queue", "title": title, "position": pos}

        if uri.startswith("x-rincon-cpcontainer:"):
            coord.clear_queue()
            coord.add_to_queue(match)
            coord.play_from_queue(0)
        else:
            try:
                coord.play_uri(uri=uri, meta=meta, title=title)
            except Exception:
                coord.clear_queue()
                coord.add_to_queue(match)
                coord.play_from_queue(0)
        return {"ok": True, "mode": "play", "title": title}
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.get("/api/groups/{coordinator_uid}/queue")
def api_group_queue(coordinator_uid: str) -> dict[str, Any]:
    sp = get_speaker(coordinator_uid)
    coord = sp.group.coordinator if sp.group else sp
    try:
        queue = coord.get_queue(max_items=50)
        ti = coord.get_current_track_info()
        cur_uri = (ti.get("uri") or "").strip()
        pos_raw = ti.get("playlist_position")
        current_index = -1
        if pos_raw and str(pos_raw).isdigit():
            idx = int(pos_raw) - 1
            if 0 <= idx < len(queue) and not cur_uri.startswith(("x-rincon-mp3radio:", "x-sonosapi-stream:", "x-sonosapi-radio:")):
                current_index = idx

        items = []
        for idx, item in enumerate(queue):
            art = _normalize_art(getattr(item, "album_art_uri", "") or "", coord.ip_address)
            items.append(
                {
                    "index": idx,
                    "title": (getattr(item, "title", "") or "").strip() or "Untitled",
                    "artist": (getattr(item, "creator", "") or "").strip(),
                    "album": (getattr(item, "album", "") or "").strip(),
                    "art": art,
                }
            )
        return {
            "items": items,
            "total": int(getattr(queue, "total_matches", len(items))),
            "current_index": current_index,
        }
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/groups/{coordinator_uid}/queue/play")
def api_group_queue_play(coordinator_uid: str, body: QueuePlayBody) -> dict[str, Any]:
    sp = get_speaker(coordinator_uid)
    coord = sp.group.coordinator if sp.group else sp
    try:
        coord.play_from_queue(body.index)
        return {"ok": True, "index": body.index}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/groups/{coordinator_uid}/queue/clear")
def api_group_queue_clear(coordinator_uid: str) -> dict[str, Any]:
    sp = get_speaker(coordinator_uid)
    coord = sp.group.coordinator if sp.group else sp
    try:
        queue_size = int(coord.queue_size)
        if queue_size == 0:
            return {"ok": True, "kept_current": False}

        ti = coord.get_current_track_info()
        cur_uri = (ti.get("uri") or "").strip()
        pos_raw = ti.get("playlist_position")
        is_queue_track = (
            bool(pos_raw)
            and str(pos_raw).isdigit()
            and not cur_uri.startswith(
                ("x-rincon-mp3radio:", "x-sonosapi-stream:", "x-sonosapi-radio:", "x-sonos-vli:")
            )
        )
        cur_idx = int(pos_raw) - 1 if is_queue_track else -1

        if 0 <= cur_idx < queue_size:
            after_start = cur_idx + 1
            after_count = queue_size - after_start
            if after_count > 0:
                coord.remove_range_from_queue(after_start, after_count)
            if cur_idx > 0:
                coord.remove_range_from_queue(0, cur_idx)
            return {"ok": True, "kept_current": True}

        coord.clear_queue()
        return {"ok": True, "kept_current": False}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/groups/{coordinator_uid}/queue/remove")
def api_group_queue_remove(coordinator_uid: str, body: QueuePlayBody) -> dict[str, Any]:
    sp = get_speaker(coordinator_uid)
    coord = sp.group.coordinator if sp.group else sp
    try:
        coord.remove_from_queue(body.index)
        return {"ok": True, "index": body.index}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/groups/{coordinator_uid}/queue/move")
def api_group_queue_move(coordinator_uid: str, body: QueueMoveBody) -> dict[str, Any]:
    sp = get_speaker(coordinator_uid)
    coord = sp.group.coordinator if sp.group else sp
    if body.from_index == body.to_index:
        return {"ok": True}
    try:
        coord.move_in_queue(body.from_index, body.to_index)
        return {"ok": True, "from_index": body.from_index, "to_index": body.to_index}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/groups/{coordinator_uid}/play-link")
def api_group_play_link(coordinator_uid: str, body: PlayLinkBody) -> dict[str, Any]:
    sp = get_speaker(coordinator_uid)
    coord = sp.group.coordinator if sp.group else sp
    url = _extract_url(body.url)
    if not url:
        raise HTTPException(status_code=400, detail="Empty link")

    mode = (body.mode or "play").lower()
    if mode not in ("play", "queue", "next"):
        raise HTTPException(status_code=400, detail=f"Unknown mode: {mode}")

    try:
        sl = ShareLinkPlugin(coord)
        if sl.is_share_link(url):
            if mode == "play":
                coord.clear_queue()
                pos = sl.add_share_link_to_queue(url)
                coord.play_from_queue(max(0, int(pos) - 1))
                return {"ok": True, "mode": "play", "position": int(pos)}
            if mode == "next":
                ti = coord.get_current_track_info()
                pos_raw = ti.get("playlist_position")
                insert_pos = int(pos_raw) + 1 if (pos_raw and str(pos_raw).isdigit() and int(pos_raw) > 0) else 1
                pos = sl.add_share_link_to_queue(url, position=insert_pos, as_next=True)
                return {"ok": True, "mode": "next", "position": int(pos)}
            pos = sl.add_share_link_to_queue(url)
            return {"ok": True, "mode": "queue", "position": int(pos)}

        if url.startswith(("http://", "https://")):
            stream_uri = f"x-rincon-mp3radio://{url}"
            coord.play_uri(stream_uri)
            return {"ok": True, "mode": "play", "position": 0}
        if url.startswith("x-"):
            coord.play_uri(url)
            return {"ok": True, "mode": "play", "position": 0}

        raise HTTPException(
            status_code=400,
            detail="Unsupported link. Paste a Spotify track, album, playlist, episode, or stream URL.",
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))
