#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""HomeWatcher — домашний медиасервер для просмотра фильмов в локальной сети.

Зависимости: только стандартная библиотека Python 3.9+.
ffmpeg/ffprobe используются, если установлены (метаданные, обложки,
субтитры ASS, конвертация «на лету» для форматов, которые браузер не играет).
"""
from __future__ import annotations

import argparse
import codecs
import hashlib
import json
import mimetypes
import os
import re
import shutil
import socket
import stat as statmod
import subprocess
import sys
import threading
import time
import urllib.parse
import webbrowser
from concurrent.futures import ThreadPoolExecutor, as_completed
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

APP_NAME = "HomeWatcher"
APP_VERSION = "1.0.0"

FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")
VERBOSE = False

VIDEO_EXTS = {
    ".mp4", ".m4v", ".mkv", ".webm", ".mov", ".avi", ".wmv", ".flv",
    ".ts", ".m2ts", ".mpg", ".mpeg", ".ogv", ".3gp", ".divx", ".vob",
}
SUB_EXTS = {".srt", ".vtt", ".ass", ".ssa"}
# Текстовые кодеки субтитров, которые ffmpeg умеет конвертировать в WebVTT.
TEXT_SUB_CODECS = {
    "subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text",
    "microdvd", "jacosub", "sami", "realtext", "subviewer", "subviewer1",
    "vplayer", "mpl2", "pjs", "stl",
}
SKIP_DIRS = {
    "@eaDir", "#recycle", "lost+found", "$RECYCLE.BIN",
    "System Volume Information", ".Trash", ".Trashes", "@Recycle",
}
# Контейнеры и кодеки, которые браузеры играют без перекодирования.
DIRECT_EXTS = {".mp4", ".m4v", ".mov", ".webm", ".ogv", ".mkv"}
DIRECT_VC = {"h264", "vp8", "vp9", "av1"}
DIRECT_AC = {"aac", "mp3", "opus", "vorbis"}
COPY_PIX_FMTS = {"yuv420p", "yuvj420p"}

VIDEO_MIME = {
    ".mp4": "video/mp4", ".m4v": "video/mp4", ".mkv": "video/x-matroska",
    ".webm": "video/webm", ".mov": "video/quicktime", ".avi": "video/x-msvideo",
    ".wmv": "video/x-ms-wmv", ".flv": "video/x-flv", ".ts": "video/mp2t",
    ".m2ts": "video/mp2t", ".mpg": "video/mpeg", ".mpeg": "video/mpeg",
    ".ogv": "video/ogg", ".3gp": "video/3gpp", ".vob": "video/dvd-video",
    ".divx": "video/x-msvideo",
}

LANG_INFO = {
    "ru": ("ru", "Русские"), "rus": ("ru", "Русские"), "russian": ("ru", "Русские"),
    "en": ("en", "English"), "eng": ("en", "English"), "english": ("en", "English"),
    "uk": ("uk", "Українська"), "ukr": ("uk", "Українська"), "ua": ("uk", "Українська"),
    "de": ("de", "Deutsch"), "ger": ("de", "Deutsch"), "german": ("de", "Deutsch"),
    "fr": ("fr", "Français"), "fre": ("fr", "Français"), "french": ("fr", "Français"),
    "es": ("es", "Español"), "spa": ("es", "Español"), "spanish": ("es", "Español"),
    "it": ("it", "Italiano"), "ita": ("it", "Italiano"),
    "pl": ("pl", "Polski"), "pol": ("pl", "Polski"),
    "tr": ("tr", "Türkçe"), "tur": ("tr", "Türkçe"),
    "ja": ("ja", "日本語"), "jpn": ("ja", "日本語"),
    "ko": ("ko", "한국어"), "kor": ("ko", "한국어"),
    "zh": ("zh", "中文"), "chi": ("zh", "中文"), "zho": ("zh", "中文"),
}

AUDIO_LANG_NAMES = {
    "ru": "Русский", "rus": "Русский", "russian": "Русский",
    "en": "English", "eng": "English", "english": "English",
    "uk": "Українська", "ukr": "Українська", "ua": "Українська",
    "de": "Deutsch", "ger": "Deutsch", "german": "Deutsch",
    "fr": "Français", "fre": "Français", "french": "Français",
    "es": "Español", "spa": "Español", "spanish": "Español",
    "it": "Italiano", "ita": "Italiano",
    "pl": "Polski", "pol": "Polski",
    "tr": "Türkçe", "tur": "Türkçe",
    "ja": "日本語", "jpn": "日本語",
    "ko": "한국어", "kor": "한국어",
    "zh": "中文", "chi": "中文", "zho": "中文",
}

MAX_TRANSCODES = 4
MAX_THUMB_FAILS = 500

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"


def default_data_dir() -> Path:
    env = os.environ.get("HOMEWATCHER_DATA")
    if env:
        return Path(env).expanduser()
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return Path(base) / "home-watcher"
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "home-watcher"


DATA_DIR = default_data_dir()
CONFIG_FILE = DATA_DIR / "config.json"
INDEX_FILE = DATA_DIR / "index.json"
THUMBS_DIR = DATA_DIR / "thumbs"
SUBS_DIR = DATA_DIR / "subs"
# Версия формата кэша метаданных: при изменении старый кэш пересканируется.
INDEX_VERSION = 5

DEFAULT_CONFIG = {"media_dir": None, "port": 8080, "title": APP_NAME}


# --------------------------------------------------------------------------
# Утилиты
# --------------------------------------------------------------------------

def safe_str(value: str) -> str:
    """Строка, безопасная для JSON (без одиночных суррогатов из имён файлов)."""
    if not isinstance(value, str):
        return value
    try:
        value.encode("utf-8")
        return value
    except UnicodeEncodeError:
        return value.encode("utf-8", "replace").decode("utf-8")


def load_config() -> dict:
    cfg = dict(DEFAULT_CONFIG)
    try:
        raw = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return cfg
    if isinstance(raw, dict):
        for key in ("media_dir", "port", "title"):
            if key in raw:
                cfg[key] = raw[key]
    return cfg


def save_config(cfg: dict) -> None:
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        tmp = CONFIG_FILE.with_name(CONFIG_FILE.name + f".tmp{os.getpid()}")
        tmp.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, CONFIG_FILE)
    except OSError as exc:
        print(f"Не удалось сохранить настройки: {exc}", file=sys.stderr)


def clean_title(stem: str) -> str:
    title = re.sub(r"[._]+", " ", stem)
    title = re.sub(r"\s+", " ", title).strip()
    return safe_str(title or stem)


def normalize_ip(addr: str) -> str:
    if not addr:
        return ""
    value = str(addr)
    if value.startswith("::ffff:"):
        value = value[7:]
    return value.strip("[]")


def detect_own_ips() -> set:
    ips = set()
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.connect(("10.255.255.255", 1))  # пакет не отправляется
        ips.add(sock.getsockname()[0])
        sock.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.add(info[4][0])
    except OSError:
        pass
    result = set()
    for ip in ips:
        if ip and not ip.startswith("127.") and not ip.startswith("169.254.") and ip != "0.0.0.0":
            result.add(ip)
    return result


def norm_host_header(raw: str) -> str | None:
    if not raw:
        return None
    value = raw.strip().lower()
    if not value:
        return None
    if value.startswith("["):
        end = value.find("]")
        return value[1:end] if end > 0 else value
    if value.count(":") == 1:
        value = value.split(":", 1)[0]
    return value.rstrip(".")


def parse_range(header: str | None, size: int):
    """Разбирает один Range-заголовок. Возвращает (start, end) или None."""
    match = re.match(r"^\s*bytes=(\d*)-(\d*)\s*$", header or "")
    if not match:
        return None
    first, last = match.group(1), match.group(2)
    if not first and not last:
        return None
    if first:
        start = int(first)
        end = int(last) if last else size - 1
    else:
        suffix = int(last)
        if suffix <= 0:
            return None
        start = max(0, size - suffix)
        end = size - 1
    if start >= size or start > end:
        return None
    return start, min(end, size - 1)


# --------------------------------------------------------------------------
# Метаданные и субтитры
# --------------------------------------------------------------------------

def _num(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _parse_rate(value):
    """'24000/1001' -> 23.976; '25/1' -> 25.0."""
    try:
        num, den = str(value).split("/", 1)
        num, den = float(num), float(den)
        if den <= 0 or num <= 0:
            return None
        return num / den
    except (ValueError, TypeError, AttributeError):
        return None


def probe_file(path: str) -> dict:
    """Возвращает метаданные видео через ffprobe или {} при неудаче."""
    if not FFPROBE:
        return {}
    try:
        proc = subprocess.run(
            [FFPROBE, "-v", "error", "-print_format", "json",
             "-show_format", "-show_streams", path],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=40, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return {}
    if proc.returncode != 0 or not proc.stdout:
        return {}
    try:
        data = json.loads(proc.stdout)
    except ValueError:
        return {}
    fmt = data.get("format") or {}
    streams = data.get("streams") or []
    video = None
    audio = None
    for stream in streams:
        kind = stream.get("codec_type")
        if kind == "video" and video is None:
            if (stream.get("disposition") or {}).get("attached_pic"):
                continue
            video = stream
        elif kind == "audio" and audio is None:
            audio = stream
    if video is None:
        return {}

    duration = _num(fmt.get("duration")) or _num(video.get("duration"))
    if duration is None and audio is not None:
        duration = _num(audio.get("duration"))
    start_time = _num(fmt.get("start_time")) or 0.0

    width = video.get("width")
    height = video.get("height")
    rotation = None
    for side in video.get("side_data_list") or []:
        if isinstance(side, dict) and "rotation" in side:
            rotation = _num(side.get("rotation"))
    if rotation is None:
        rotation = _num((video.get("tags") or {}).get("rotate"))
    if rotation is not None and width and height:
        try:
            if abs(int(round(rotation))) % 180 == 90:
                width, height = height, width
        except (TypeError, ValueError):
            pass

    fps = _parse_rate(video.get("avg_frame_rate")) or _parse_rate(video.get("r_frame_rate"))

    subtitle_streams = []
    for stream in streams:
        if stream.get("codec_type") != "subtitle":
            continue
        codec = (stream.get("codec_name") or "").lower()
        if codec not in TEXT_SUB_CODECS:
            continue  # растровые (PGS/DVD) не конвертируются без OCR
        tags = stream.get("tags") or {}
        disp = stream.get("disposition") or {}
        subtitle_streams.append({
            "index": stream.get("index"),
            "codec": codec,
            "lang": (tags.get("language") or "").strip().lower(),
            "title": safe_str(tags.get("title") or "").strip(),
            "default": bool(disp.get("default")),
            "forced": bool(disp.get("forced")),
        })

    audio_streams = []
    for stream in streams:
        if stream.get("codec_type") != "audio":
            continue
        tags = stream.get("tags") or {}
        disp = stream.get("disposition") or {}
        audio_streams.append({
            "index": stream.get("index"),
            "codec": (stream.get("codec_name") or "").lower(),
            "lang": (tags.get("language") or "").strip().lower(),
            "title": safe_str(tags.get("title") or "").strip(),
            "channels": stream.get("channels"),
            "default": bool(disp.get("default")),
        })

    return {
        "duration": round(duration, 3) if duration and duration > 0 else None,
        "start_time": round(start_time, 6) if start_time else 0.0,
        "width": int(width) if width else None,
        "height": int(height) if height else None,
        "vcodec": video.get("codec_name"),
        "acodec": audio.get("codec_name") if audio else None,
        "pix_fmt": video.get("pix_fmt"),
        "container": fmt.get("format_name"),
        "channels": audio.get("channels") if audio else None,
        "fps": round(fps, 6) if fps else None,
        "has_b_frames": int(video.get("has_b_frames") or 0),
        "subtitle_streams": subtitle_streams,
        "audio_streams": audio_streams,
    }


def classify(ext: str, meta: dict):
    """Определяет, играет ли браузер файл напрямую и нужен ли транскод."""
    vcodec = meta.get("vcodec")
    acodec = meta.get("acodec")
    known = bool(meta.get("vcodec"))
    if known:
        direct = (
            ext in DIRECT_EXTS
            and vcodec in DIRECT_VC
            and (acodec is None or acodec in DIRECT_AC)
        )
    else:
        direct = ext in {".mp4", ".m4v", ".mov", ".webm", ".ogv"}
    if direct:
        mode = "none"
    elif known and vcodec == "h264" and meta.get("pix_fmt") in (None, *COPY_PIX_FMTS):
        mode = "copy"  # видео копируем, звук перекодируем в AAC — быстро
    else:
        mode = "full"
    if not FFMPEG:
        mode = "none" if direct else "unavailable"
    return direct, mode


def find_subtitles(media_stem_lower: str, sub_files: list) -> list:
    """Ищет субтитры рядом с файлом: movie.srt, movie.ru.srt и т.п."""
    result = []
    for filename, stem_lower, ext in sorted(sub_files, key=lambda x: x[0].lower()):
        if stem_lower == media_stem_lower:
            suffix = ""
        elif stem_lower.startswith(media_stem_lower + "."):
            suffix = stem_lower[len(media_stem_lower) + 1:]
        else:
            continue
        if ext in (".ass", ".ssa") and not FFMPEG:
            continue
        lang = ""
        label = None
        forced = False
        for token in re.split(r"[._\-\s]+", suffix):
            t = token.lower()
            if not t:
                continue
            if t in LANG_INFO:
                lang, label = LANG_INFO[t]
            elif t == "forced":
                forced = True
        if label is None:
            label = "Субтитры" + (f" ({suffix})" if suffix else "")
        if forced:
            label += " (форс.)"
        result.append({
            "name": safe_str(filename),
            "label": label,
            "lang": lang,
        })
    return result


def dedupe_subtitle_labels(subs: list) -> None:
    """Одинаковые подписи (например .srt и .vtt рядом или две дорожки с одним
    названием) нумеруем, чтобы их можно было различить в меню."""
    seen = {}
    for entry in subs:
        key = entry["label"]
        seen[key] = seen.get(key, 0) + 1
        if seen[key] > 1:
            entry["label"] = f"{key} {seen[key]}"


def embedded_subtitle_label(stream: dict) -> str:
    lang = (stream.get("lang") or "").lower()
    lang_name = LANG_INFO[lang][1] if lang in LANG_INFO else ""
    title = (stream.get("title") or "").strip()
    if title and lang_name:
        label = f"{lang_name} — {title}"
    elif title:
        label = title
    elif lang_name:
        label = lang_name
    else:
        label = "Субтитры"
    if stream.get("forced"):
        label += " (форс.)"
    return safe_str(label)


def build_embedded_subtitles(streams: list) -> list:
    """Описывает встроенные текстовые дорожки субтитров из метаданных ffprobe."""
    result = []
    for stream in streams or []:
        stream_index = stream.get("index")
        codec = (stream.get("codec") or "").lower()
        if stream_index is None or codec not in TEXT_SUB_CODECS:
            continue
        lang = (stream.get("lang") or "").lower()
        lang_code = LANG_INFO[lang][0] if lang in LANG_INFO else ""
        result.append({
            "kind": "embedded",
            "name": f"встроенная дорожка #{stream_index}",
            "label": embedded_subtitle_label(stream),
            "lang": lang_code,
            "stream_index": int(stream_index),
            "codec": codec,
        })
    return result


def audio_track_label(stream: dict) -> str:
    lang = (stream.get("lang") or "").lower()
    lang_name = AUDIO_LANG_NAMES.get(lang, "")
    title = (stream.get("title") or "").strip()
    if title and lang_name:
        label = f"{lang_name} — {title}"
    elif title:
        label = title
    elif lang_name:
        label = lang_name
    else:
        label = "Дорожка"
    return safe_str(label)


def public_audio_tracks(streams: list) -> list:
    """Описывает аудиодорожки для интерфейса: index — позиция для ?a=,
    stream_index — абсолютный номер потока в файле для ffmpeg -map."""
    result = []
    used = set()
    for stream in streams or []:
        stream_index = stream.get("index")
        if stream_index is None:
            continue
        base = audio_track_label(stream)
        label = base
        suffix = 1
        while label in used:
            suffix += 1
            label = f"{base} {suffix}"
        used.add(label)
        result.append({
            "index": len(result),
            "stream_index": int(stream_index),
            "codec": stream.get("codec") or "",
            "lang": stream.get("lang") or "",
            "title": safe_str(stream.get("title") or ""),
            "channels": stream.get("channels"),
            "default": bool(stream.get("default")),
            "label": label,
        })
    return result


def default_audio_position(item: dict):
    streams = item.get("audio_streams") or []
    for pos, stream in enumerate(streams):
        if stream.get("default"):
            return pos
    return 0 if streams else None


def decode_text(data: bytes) -> str:
    if data.startswith(codecs.BOM_UTF8):
        return data.decode("utf-8-sig", "replace")
    if data.startswith(codecs.BOM_UTF16_LE) or data.startswith(codecs.BOM_UTF16_BE):
        return data.decode("utf-16", "replace")
    sample = data[:400]
    if sample and sample.count(b"\x00") > len(sample) // 4:
        enc = "utf-16-le" if sample[1:2] == b"\x00" else "utf-16-be"
        try:
            return data.decode(enc, "replace")
        except UnicodeDecodeError:
            pass
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("cp1251", "replace")


SRT_TS_RE = re.compile(
    r"(?m)^\s*(\d{1,2}:\d{2}:\d{2}|\d{1,2}:\d{2}),(\d{1,3})\s*-->\s*"
    r"(\d{1,2}:\d{2}:\d{2}|\d{1,2}:\d{2}),(\d{1,3})(.*)$"
)


def _norm_vtt_ts(ts: str, ms: str) -> str:
    parts = ts.split(":")
    if len(parts) == 2:
        h, m, s = 0, int(parts[0]), int(parts[1])
    else:
        h, m, s = int(parts[0]), int(parts[1]), int(parts[2])
    return f"{h:02d}:{m:02d}:{s:02d}.{ms.ljust(3, '0')[:3]}"


def srt_to_vtt(text: str) -> str:
    text = text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")

    def repl(match):
        start = _norm_vtt_ts(match.group(1), match.group(2))
        end = _norm_vtt_ts(match.group(3), match.group(4))
        return f"{start} --> {end}{match.group(5)}"

    body = SRT_TS_RE.sub(repl, text).strip("\n")
    return "WEBVTT\n\n" + body + "\n"


def load_subtitle_vtt(path: Path) -> str | None:
    ext = path.suffix.lower()
    try:
        data = path.read_bytes()
    except OSError:
        return None
    if ext == ".vtt":
        text = decode_text(data).lstrip("\ufeff")
        if not text.startswith("WEBVTT"):
            text = "WEBVTT\n\n" + text
        return text
    if ext == ".srt":
        return srt_to_vtt(decode_text(data))
    if ext in (".ass", ".ssa"):
        if not FFMPEG:
            return None
        try:
            proc = subprocess.run(
                [FFMPEG, "-nostdin", "-v", "error", "-i", str(path), "-f", "webvtt", "-"],
                stdin=subprocess.DEVNULL, capture_output=True, timeout=60, check=False,
            )
        except (OSError, subprocess.TimeoutExpired):
            return None
        if proc.returncode != 0 or not proc.stdout:
            return None
        return proc.stdout.decode("utf-8", "replace")
    return None


def public_item(item: dict) -> dict:
    pub = {k: v for k, v in item.items() if k not in ("path", "rel")}
    pub["subtitles"] = [
        {
            "index": idx,
            "name": s["name"],
            "label": s["label"],
            "lang": s["lang"],
            "kind": s.get("kind", "external"),
        }
        for idx, s in enumerate(item.get("subtitles") or [])
    ]
    return pub


# --------------------------------------------------------------------------
# Библиотека: сканирование, кэш метаданных, обложки
# --------------------------------------------------------------------------

class Library:
    def __init__(self):
        self._state_lock = threading.RLock()
        self._pending_root = None
        self._items = []
        self._by_id = {}
        self._root = None
        self._scanning = False
        self._scan_error = None
        self._scanned_at = 0.0
        self._thumb_locks = {}
        self._thumb_guard = threading.Lock()
        self._thumb_fail = set()
        self._sub_locks = {}
        self._sub_guard = threading.Lock()

    # ---- состояние ----
    def snapshot(self) -> dict:
        with self._state_lock:
            return {
                "items": list(self._items),
                "scanning": self._scanning,
                "scan_error": self._scan_error,
                "root": self._root,
                "scanned_at": self._scanned_at,
            }

    def get(self, item_id: str):
        with self._state_lock:
            return self._by_id.get(item_id)

    # ---- сканирование ----
    def start_scan(self, root: str) -> None:
        with self._state_lock:
            if root != self._root:
                self._items = []
                self._by_id = {}
                self._root = root
                self._scanned_at = 0.0
            self._pending_root = root
            self._scan_error = None
            if self._scanning:
                return
            self._scanning = True
        thread = threading.Thread(target=self._worker, name="hw-scan", daemon=True)
        thread.start()

    def _worker(self) -> None:
        while True:
            with self._state_lock:
                root = self._pending_root
                self._pending_root = None
                if root is None:
                    self._scanning = False
                    return
            try:
                self._scan(root)
            except Exception as exc:  # noqa: BLE001
                if VERBOSE:
                    print(f"Ошибка сканирования: {exc}", file=sys.stderr)
                with self._state_lock:
                    self._scan_error = f"Ошибка сканирования: {exc}"

    def _scan(self, root: str) -> None:
        root_path = Path(root)
        if not root_path.is_dir():
            with self._state_lock:
                self._items = []
                self._by_id = {}
                self._root = root
                self._scan_error = "Папка не найдена или недоступна"
                self._scanned_at = time.time()
            return

        video_files = []
        subs_by_dir = {}
        for dirpath, dirnames, filenames in os.walk(root_path):
            dirnames[:] = sorted(
                d for d in dirnames if not d.startswith(".") and d not in SKIP_DIRS
            )
            for filename in filenames:
                if filename.startswith("."):
                    continue
                base, ext = os.path.splitext(filename)
                ext_l = ext.lower()
                if ext_l in SUB_EXTS:
                    subs_by_dir.setdefault(dirpath, []).append(
                        (filename, base.lower(), ext_l)
                    )
                elif ext_l in VIDEO_EXTS:
                    full = os.path.join(dirpath, filename)
                    try:
                        st = os.stat(full)
                    except OSError:
                        continue
                    if statmod.S_ISREG(st.st_mode) and st.st_size > 0:
                        video_files.append((full, st))

        cache_files = {}
        try:
            raw = json.loads(INDEX_FILE.read_text(encoding="utf-8"))
            if (
                isinstance(raw, dict)
                and raw.get("root") == str(root_path)
                and raw.get("version") == INDEX_VERSION
            ):
                cache_files = raw.get("files") or {}
        except (OSError, ValueError):
            cache_files = {}

        metas = {}
        to_probe = []
        for full, st in video_files:
            rel = os.path.relpath(full, root_path)
            cached = cache_files.get(rel)
            if (
                isinstance(cached, dict)
                and cached.get("size") == st.st_size
                and cached.get("mtime") == int(st.st_mtime)
                and isinstance(cached.get("meta"), dict)
            ):
                metas[rel] = cached["meta"]
            else:
                to_probe.append((full, st, rel))

        if to_probe and FFPROBE:
            workers = min(8, max(2, os.cpu_count() or 2))
            with ThreadPoolExecutor(max_workers=workers) as pool:
                futures = {
                    pool.submit(probe_file, full): rel for full, _st, rel in to_probe
                }
                for future in as_completed(futures):
                    rel = futures[future]
                    try:
                        metas[rel] = future.result()
                    except Exception:  # noqa: BLE001
                        metas[rel] = {}
        for _full, _st, rel in to_probe:
            metas.setdefault(rel, {})

        new_cache = {}
        items = []
        for full, st in video_files:
            rel = os.path.relpath(full, root_path)
            meta = metas.get(rel, {})
            new_cache[rel] = {
                "size": st.st_size,
                "mtime": int(st.st_mtime),
                "meta": meta,
            }
            filename = os.path.basename(full)
            stem, ext = os.path.splitext(filename)
            ext_l = ext.lower()
            direct, mode = classify(ext_l, meta)
            subs = find_subtitles(stem.lower(), subs_by_dir.get(os.path.dirname(full), []))
            for sub in subs:
                sub["path"] = os.path.join(os.path.dirname(full), sub["name"])
                sub["kind"] = "external"
            if FFMPEG:
                subs.extend(build_embedded_subtitles(meta.get("subtitle_streams") or []))
            dedupe_subtitle_labels(subs)
            items.append({
                "id": hashlib.sha1(rel.encode("utf-8", "surrogateescape")).hexdigest()[:12],
                "name": safe_str(filename),
                "title": clean_title(stem),
                "rel": safe_str(rel),
                "ext": ext_l.lstrip("."),
                "size": st.st_size,
                "mtime": int(st.st_mtime),
                "duration": meta.get("duration"),
                "start_time": meta.get("start_time") or 0.0,
                "width": meta.get("width"),
                "height": meta.get("height"),
                "vcodec": meta.get("vcodec"),
                "acodec": meta.get("acodec"),
                "pix_fmt": meta.get("pix_fmt"),
                "container": meta.get("container"),
                "fps": meta.get("fps"),
                "has_b_frames": meta.get("has_b_frames") or 0,
                "playable": direct,
                "transcode_mode": mode,
                "subtitles": subs,
                "audio_streams": public_audio_tracks(meta.get("audio_streams") or []),
                "path": full,
            })
        items.sort(key=lambda it: it["title"].lower())

        try:
            DATA_DIR.mkdir(parents=True, exist_ok=True)
            payload = {
                "version": INDEX_VERSION,
                "root": str(root_path),
                "files": new_cache,
            }
            tmp = INDEX_FILE.with_name(INDEX_FILE.name + f".tmp{os.getpid()}")
            tmp.write_text(json.dumps(payload, ensure_ascii=True), encoding="utf-8")
            os.replace(tmp, INDEX_FILE)
        except OSError:
            pass

        with self._state_lock:
            self._items = items
            self._by_id = {it["id"]: it for it in items}
            self._root = str(root_path)
            self._scanned_at = time.time()
            self._scan_error = None

    # ---- обложки ----
    def _thumb_lock(self, item_id: str) -> threading.Lock:
        with self._thumb_guard:
            lock = self._thumb_locks.get(item_id)
            if lock is None:
                lock = threading.Lock()
                self._thumb_locks[item_id] = lock
            return lock

    def thumb_path(self, item: dict) -> Path:
        return THUMBS_DIR / f"{item['id']}-{item['mtime']}.jpg"

    def ensure_thumb(self, item: dict) -> Path | None:
        if not FFMPEG:
            return None
        out = self.thumb_path(item)
        if out.exists() and out.stat().st_size > 0:
            return out
        lock = self._thumb_lock(item["id"])
        with lock:
            if out.exists() and out.stat().st_size > 0:
                return out
            if item["id"] in self._thumb_fail:
                return None
            try:
                THUMBS_DIR.mkdir(parents=True, exist_ok=True)
            except OSError:
                return None
            tmp = out.with_name(
                f".tmp-{out.name}-{threading.get_ident()}.jpg"
            )
            duration = item.get("duration") or 0
            seeks = []
            if duration > 8:
                seeks.append(min(duration * 0.15, 600.0))
            seeks.append(0)
            for seek in seeks:
                cmd = [
                    FFMPEG, "-nostdin", "-v", "error",
                    "-ss", f"{seek:.3f}",
                    "-i", item["path"],
                    "-frames:v", "1", "-an",
                    "-vf", "scale=480:-2",
                    "-q:v", "4", "-y", str(tmp),
                ]
                try:
                    subprocess.run(
                        cmd, stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        timeout=25, check=False,
                    )
                except (OSError, subprocess.TimeoutExpired):
                    continue
                if tmp.exists() and tmp.stat().st_size > 0:
                    try:
                        os.replace(tmp, out)
                    except OSError:
                        pass
                    else:
                        return out
                try:
                    tmp.unlink()
                except OSError:
                    pass
            if len(self._thumb_fail) > MAX_THUMB_FAILS:
                self._thumb_fail.clear()
            self._thumb_fail.add(item["id"])
            return None

    # ---- встроенные субтитры ----
    def _sub_lock(self, key: str) -> threading.Lock:
        with self._sub_guard:
            lock = self._sub_locks.get(key)
            if lock is None:
                lock = threading.Lock()
                self._sub_locks[key] = lock
            return lock

    def embedded_subtitle_cache_path(self, item: dict, stream_index: int) -> Path:
        return SUBS_DIR / f"{item['id']}-s{int(stream_index)}-{item['mtime']}.vtt"

    def load_embedded_subtitle(self, item: dict, stream_index: int) -> str | None:
        """Извлекает встроенную текстовую дорожку в WebVTT через ffmpeg.

        Результат кэшируется на диске: первый запрос читает видеофайл
        (для больших MKV это несколько секунд), следующие берут готовый VTT.
        """
        if not FFMPEG:
            return None
        out = self.embedded_subtitle_cache_path(item, stream_index)
        try:
            if out.exists() and out.stat().st_size > 0:
                return out.read_text(encoding="utf-8", errors="replace")
        except OSError:
            pass
        lock = self._sub_lock(f"{item['id']}:{stream_index}")
        with lock:
            try:
                if out.exists() and out.stat().st_size > 0:
                    return out.read_text(encoding="utf-8", errors="replace")
            except OSError:
                pass
            try:
                SUBS_DIR.mkdir(parents=True, exist_ok=True)
            except OSError:
                return None
            tmp = out.with_name(f".tmp-{out.name}-{threading.get_ident()}.vtt")
            cmd = [
                FFMPEG, "-nostdin", "-v", "error",
                "-i", item["path"],
                "-map", f"0:{int(stream_index)}",
                "-f", "webvtt", "-y", str(tmp),
            ]
            try:
                proc = subprocess.run(
                    cmd, stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    timeout=600, check=False,
                )
            except (OSError, subprocess.TimeoutExpired):
                try:
                    tmp.unlink()
                except OSError:
                    pass
                return None
            if proc.returncode != 0 or not tmp.exists():
                try:
                    tmp.unlink()
                except OSError:
                    pass
                return None
            try:
                text = tmp.read_text(encoding="utf-8", errors="replace")
            except OSError:
                try:
                    tmp.unlink()
                except OSError:
                    pass
                return None
            if not text.lstrip("\ufeff").startswith("WEBVTT"):
                text = "WEBVTT\n\n" + text.lstrip("\ufeff")
            try:
                os.replace(tmp, out)
            except OSError:
                pass
            return text


# --------------------------------------------------------------------------
# Транскодирование
# --------------------------------------------------------------------------

def video_copy_possible(item: dict) -> bool:
    """Копируется ли видеопоток без перекодирования (H.264 8-бит)."""
    if not FFMPEG:
        return False
    if item.get("transcode_mode") == "full":
        return False
    return (
        item.get("vcodec") == "h264"
        and item.get("pix_fmt") in (None, *COPY_PIX_FMTS)
    )


def probe_seek_start(item: dict, t: float) -> float:
    """Возвращает фактическое время первого видеокадра, с которого ffmpeg
    начнёт поток при `-ss t` (ключевой кадр/кластер не позже t)."""
    if not FFMPEG or t <= 0.05:
        return 0.0
    cmd = [
        FFMPEG, "-nostdin", "-v", "error", "-ss", f"{t:.3f}",
        "-i", item["path"], "-map", "0:v:0", "-c", "copy",
        "-frames:v", "1", "-copyts", "-start_at_zero",
        "-f", "framecrc", "-",
    ]
    try:
        proc = subprocess.run(
            cmd, stdin=subprocess.DEVNULL, capture_output=True,
            text=True, timeout=15, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return t
    timebase = None
    for line in proc.stdout.splitlines():
        line = line.strip()
        if line.startswith("#tb 0:"):
            try:
                num, den = line.split(":", 1)[1].strip().split("/")
                timebase = int(num) / int(den)
            except (ValueError, ZeroDivisionError):
                timebase = None
        elif line and not line.startswith("#") and timebase:
            cols = [col.strip() for col in line.split(",")]
            try:
                pts = int(cols[2]) * timebase
            except (ValueError, IndexError):
                continue
            return max(0.0, min(float(pts), float(t)))
    return t


def build_transcode_cmd(item: dict, start: float, mode: str, audio_pos=None) -> list:
    cmd = [FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error"]
    if start and start > 0.05:
        if mode == "copy":
            # В копировании видео звук тоже должен начинаться с того же
            # ключевого кадра, а не с запрошенной секунды.
            cmd += ["-noaccurate_seek"]
        cmd += ["-ss", f"{start:.3f}"]
    cmd += ["-i", item["path"]]
    streams = item.get("audio_streams") or []
    audio_stream_index = None
    if streams:
        if audio_pos is None:
            audio_pos = default_audio_position(item)
        if audio_pos is not None and 0 <= audio_pos < len(streams):
            audio_stream_index = streams[audio_pos].get("stream_index")
    cmd += ["-map", "0:v:0"]
    if audio_stream_index is not None:
        cmd += ["-map", f"0:{audio_stream_index}"]
    elif item.get("acodec"):
        cmd += ["-map", "0:a:0?"]
    cmd += ["-sn", "-dn"]
    # При копировании видео ffmpeg сдвигает видео на задержку переупорядочивания
    # B-кадров, а звук остаётся на месте — задерживаем звук на ту же величину.
    audio_delay_ms = 0.0
    if mode == "copy":
        has_b = item.get("has_b_frames") or 0
        fps = item.get("fps") or 0
        if has_b > 0 and fps > 0:
            audio_delay_ms = has_b * 1000.0 / fps
    if mode == "copy":
        cmd += ["-c:v", "copy"]
    else:
        cmd += [
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
            "-bf", "0",  # без B-кадров: нет сдвига видео относительно звука
            "-g", "48", "-keyint_min", "48",
            "-pix_fmt", "yuv420p", "-threads", "0",
            "-vf",
            "scale=w='min(1920,iw)':h='min(1080,ih)':"
            "force_original_aspect_ratio=decrease:force_divisible_by=2",
        ]
    if audio_stream_index is not None or item.get("acodec"):
        if audio_delay_ms >= 1.0:
            cmd += ["-af", f"adelay={audio_delay_ms:.1f}:all=1"]
        cmd += ["-c:a", "aac", "-b:a", "192k", "-ac", "2"]
    else:
        cmd += ["-an"]
    cmd += [
        "-avoid_negative_ts", "make_zero",
        "-movflags", "frag_keyframe+empty_moov+default_base_moof",
        "-f", "mp4", "pipe:1",
    ]
    return cmd


# --------------------------------------------------------------------------
# Приложение и HTTP-обработчик
# --------------------------------------------------------------------------

class App:
    def __init__(self, config: dict, library: Library):
        self.config = config
        self.library = library
        self.port = int(config.get("port") or 8080)
        self.transcode_lock = threading.Lock()
        self.active_transcodes = 0
        self.own_ips = detect_own_ips()
        self.allowed_hosts = self._build_allowed_hosts()

    def _build_allowed_hosts(self) -> set:
        hosts = {"localhost", "127.0.0.1", "::1"}
        hosts |= set(self.own_ips)
        try:
            name = socket.gethostname().lower().rstrip(".")
            if name:
                hosts.add(name)
                hosts.add(name + ".local")
            fqdn = socket.getfqdn().lower().rstrip(".")
            if fqdn:
                hosts.add(fqdn)
        except OSError:
            pass
        return hosts

    def urls(self) -> dict:
        lan = [f"http://{ip}:{self.port}" for ip in sorted(self.own_ips)]
        return {"local": f"http://localhost:{self.port}", "lan": lan}

    def host_allowed(self, host_header: str | None) -> bool:
        host = norm_host_header(host_header or "")
        if host is None:
            return True  # HTTP/1.0 без Host
        if host in self.allowed_hosts:
            return True
        if ":" not in host and "." not in host:
            return True  # односоставное имя в локальной сети
        if host.endswith(".local"):
            return True
        return False

    def is_local_client(self, addr: str) -> bool:
        ip = normalize_ip(addr)
        if not ip:
            return False
        if ip.startswith("127.") or ip in ("::1",):
            return True
        return ip in self.own_ips

    def set_media_dir(self, path: str) -> None:
        self.config["media_dir"] = path
        save_config(self.config)
        self.library.start_scan(path)

    def settings_payload(self, is_local: bool) -> dict:
        snap = self.library.snapshot()
        return {
            "app": APP_NAME,
            "version": APP_VERSION,
            "media_dir": snap["root"],
            "configured": bool(snap["root"]),
            "scanning": snap["scanning"],
            "scan_error": snap["scan_error"],
            "port": self.port,
            "is_local": is_local,
            "hostname": socket.gethostname(),
            "urls": self.urls(),
            "has_ffmpeg": bool(FFMPEG),
            "has_ffprobe": bool(FFPROBE),
            "platform": sys.platform,
            "python": sys.version.split()[0],
        }


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = f"{APP_NAME}/{APP_VERSION}"
    sys_version = ""
    _head = False

    @property
    def app(self) -> App:
        return self.server.app  # type: ignore[attr-defined]

    def log_message(self, fmt, *args):
        if VERBOSE:
            sys.stderr.write(
                "[%s] %s %s\n" % (time.strftime("%H:%M:%S"), self.client_address[0], fmt % args)
            )

    # ---- отправка ответов ----
    def _send_bytes(self, data: bytes, ctype: str, status: int = 200,
                    cache: str = "no-store", extra: dict | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        if cache:
            self.send_header("Cache-Control", cache)
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self._head or not data:
            return
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True

    def _send_json(self, obj, status: int = 200) -> None:
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self._send_bytes(data, "application/json; charset=utf-8", status=status)

    # ---- маршрутизация ----
    def do_GET(self):
        self._head = False
        self._handle_get()

    def do_HEAD(self):
        self._head = True
        self._handle_get()

    def do_POST(self):
        self._head = False
        if not self.app.host_allowed(self.headers.get("Host")):
            return self._send_json({"error": "Недопустимый заголовок Host"}, 403)
        split = urllib.parse.urlsplit(self.path)
        path = urllib.parse.unquote(split.path)
        if path == "/api/settings":
            return self._post_settings()
        if path == "/api/rescan":
            root = self.app.config.get("media_dir")
            if not root:
                return self._send_json({"error": "Папка не выбрана"}, 400)
            self.app.library.start_scan(root)
            return self._send_json({"ok": True})
        return self._send_json({"error": "Не найдено"}, 404)

    def do_OPTIONS(self):
        self.send_response(405)
        self.send_header("Allow", "GET, HEAD, POST")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _handle_get(self):
        if not self.app.host_allowed(self.headers.get("Host")):
            return self._send_json({"error": "Недопустимый заголовок Host"}, 403)
        split = urllib.parse.urlsplit(self.path)
        path = urllib.parse.unquote(split.path)
        query = urllib.parse.parse_qs(split.query)

        if path == "/favicon.ico":
            self.send_response(204)
            self.end_headers()
            return
        if path in ("/", "/index.html"):
            return self._serve_static("index.html")
        if path.startswith("/static/"):
            return self._serve_static(path[len("/static/"):])
        if path == "/api/library":
            return self._api_library()
        if path == "/api/settings":
            return self._api_settings_get()
        if path == "/api/browse":
            return self._api_browse(query)

        match = re.fullmatch(r"/api/(stream|transcode|thumb)/([0-9a-f]{12})", path)
        if match:
            kind, item_id = match.group(1), match.group(2)
            item = self.app.library.get(item_id)
            if not item:
                return self._send_json({"error": "Файл не найден в библиотеке"}, 404)
            if kind == "stream":
                return self._serve_media(item)
            if kind == "thumb":
                return self._serve_thumb(item)
            return self._serve_transcode(item, query)

        match = re.fullmatch(r"/api/sub/([0-9a-f]{12})/(\d+)", path)
        if match:
            return self._serve_sub(match.group(1), int(match.group(2)))

        match = re.fullmatch(r"/api/seekpoint/([0-9a-f]{12})", path)
        if match:
            return self._api_seekpoint(match.group(1), query)

        return self._send_json({"error": "Не найдено"}, 404)

    # ---- статика ----
    def _serve_static(self, name: str) -> None:
        if not name:
            name = "index.html"
        if not re.fullmatch(r"[A-Za-z0-9._-]+", name):
            return self._send_json({"error": "Не найдено"}, 404)
        file_path = (STATIC_DIR / name).resolve()
        if file_path.parent != STATIC_DIR or not file_path.is_file():
            return self._send_json({"error": "Не найдено"}, 404)
        mime = mimetypes.guess_type(str(file_path))[0] or "application/octet-stream"
        if name.endswith(".js"):
            mime = "text/javascript; charset=utf-8"
        elif name.endswith(".css"):
            mime = "text/css; charset=utf-8"
        elif name.endswith(".html"):
            mime = "text/html; charset=utf-8"
        try:
            data = file_path.read_bytes()
        except OSError:
            return self._send_json({"error": "Не удалось прочитать файл"}, 500)
        self._send_bytes(data, mime, cache="no-cache")

    # ---- API ----
    def _api_library(self):
        snap = self.app.library.snapshot()
        payload = {
            "app": APP_NAME,
            "version": APP_VERSION,
            "title": self.app.config.get("title") or APP_NAME,
            "media_dir": snap["root"],
            "configured": bool(snap["root"]),
            "scanning": snap["scanning"],
            "scan_error": snap["scan_error"],
            "scanned_at": snap["scanned_at"],
            "has_ffmpeg": bool(FFMPEG),
            "has_ffprobe": bool(FFPROBE),
            "items": [public_item(it) for it in snap["items"]],
        }
        self._send_json(payload)

    def _api_settings_get(self):
        is_local = self.app.is_local_client(self.client_address[0])
        self._send_json(self.app.settings_payload(is_local))

    def _api_browse(self, query):
        if not self.app.is_local_client(self.client_address[0]):
            return self._send_json(
                {"error": "Выбор папки доступен только с этого компьютера"}, 403
            )
        raw = (query.get("path") or [""])[0].strip()
        if not raw:
            raw = self.app.config.get("media_dir") or str(Path.home())
        path = Path(raw).expanduser()
        try:
            path = path.resolve(strict=True)
        except (OSError, RuntimeError):
            return self._send_json({"error": "Папка не найдена"}, 400)
        if not path.is_dir():
            return self._send_json({"error": "Это не папка"}, 400)
        dirs = []
        video_count = 0
        try:
            with os.scandir(path) as entries:
                for entry in entries:
                    if entry.name.startswith("."):
                        continue
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            dirs.append({
                                "name": safe_str(entry.name),
                                "path": safe_str(str(path / entry.name)),
                            })
                        elif entry.is_file(follow_symlinks=False) and \
                                os.path.splitext(entry.name)[1].lower() in VIDEO_EXTS:
                            video_count += 1
                    except OSError:
                        continue
        except OSError as exc:
            return self._send_json(
                {"error": f"Нет доступа к папке: {exc.strerror or exc}"}, 400
            )
        dirs.sort(key=lambda d: d["name"].lower())
        parent = str(path.parent) if path.parent != path else None
        self._send_json({
            "path": str(path),
            "parent": parent,
            "dirs": dirs,
            "video_count": video_count,
            "home": str(Path.home()),
        })

    def _post_settings(self):
        if not self.app.is_local_client(self.client_address[0]):
            return self._send_json(
                {"error": "Менять папку можно только с этого компьютера"}, 403
            )
        body = self._read_json_body()
        if body is None:
            return
        raw = body.get("media_dir")
        if not isinstance(raw, str) or not raw.strip():
            return self._send_json({"error": "Укажите путь к папке"}, 400)
        path = Path(raw.strip()).expanduser()
        try:
            path = path.resolve(strict=True)
        except (OSError, RuntimeError):
            return self._send_json({"error": "Папка не найдена"}, 400)
        if not path.is_dir():
            return self._send_json({"error": "Это не папка"}, 400)
        try:
            os.listdir(path)
        except OSError:
            return self._send_json({"error": "Нет доступа к папке"}, 400)
        self.app.set_media_dir(str(path))
        self._send_json(self.app.settings_payload(True))

    def _read_json_body(self):
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if ctype != "application/json":
            self._send_json({"error": "Ожидается JSON"}, 415)
            return None
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > 65536:
            self._send_json({"error": "Некорректное тело запроса"}, 400)
            return None
        try:
            obj = json.loads(self.rfile.read(length).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            self._send_json({"error": "Некорректный JSON"}, 400)
            return None
        if not isinstance(obj, dict):
            self._send_json({"error": "Ожидается объект JSON"}, 400)
            return None
        return obj

    # ---- потоковое видео ----
    def _serve_media(self, item: dict):
        try:
            file_obj = open(item["path"], "rb")
        except OSError:
            return self._send_json({"error": "Файл недоступен"}, 404)
        with file_obj:
            st = os.fstat(file_obj.fileno())
            size = st.st_size
            mime = VIDEO_MIME.get("." + item["ext"], "application/octet-stream")
            start, end = 0, size - 1
            status = 200
            range_header = self.headers.get("Range")
            if range_header:
                parsed = parse_range(range_header, size)
                if parsed is None:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                start, end = parsed
                status = 206
            length = end - start + 1
            self.send_response(status)
            self.send_header("Content-Type", mime)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(length))
            self.send_header("Cache-Control", "private, max-age=0")
            self.send_header("Last-Modified", self.date_time_string(int(st.st_mtime)))
            if status == 206:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.end_headers()
            if self._head or length <= 0:
                return
            file_obj.seek(start)
            remaining = length
            try:
                while remaining > 0:
                    chunk = file_obj.read(min(262144, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
            except (BrokenPipeError, ConnectionResetError, OSError):
                self.close_connection = True

    def _serve_thumb(self, item: dict):
        path = self.app.library.ensure_thumb(item)
        if not path:
            return self._send_json({"error": "Обложка недоступна"}, 404)
        try:
            data = path.read_bytes()
        except OSError:
            return self._send_json({"error": "Обложка недоступна"}, 404)
        self._send_bytes(data, "image/jpeg", cache="private, max-age=86400")

    def _api_seekpoint(self, item_id: str, query):
        item = self.app.library.get(item_id)
        if not item:
            return self._send_json({"error": "Файл не найден в библиотеке"}, 404)
        try:
            t = float((query.get("t") or ["0"])[0])
        except ValueError:
            t = 0.0
        if t < 0:
            t = 0.0
        duration = item.get("duration")
        if duration and t > duration - 1:
            t = max(0.0, duration - 1)
        actual = t
        if t > 0.05 and video_copy_possible(item):
            actual = probe_seek_start(item, t)
        self._send_json({"t": actual, "requested": t})

    def _serve_sub(self, item_id: str, index: int):
        item = self.app.library.get(item_id)
        if not item:
            return self._send_json({"error": "Файл не найден в библиотеке"}, 404)
        subs = item.get("subtitles") or []
        if index < 0 or index >= len(subs):
            return self._send_json({"error": "Субтитры не найдены"}, 404)
        sub = subs[index]
        if sub.get("kind") == "embedded":
            text = self.app.library.load_embedded_subtitle(item, sub["stream_index"])
        else:
            text = load_subtitle_vtt(Path(sub["path"]))
        if text is None:
            return self._send_json({"error": "Субтитры недоступны"}, 404)
        self._send_bytes(
            text.encode("utf-8"), "text/vtt; charset=utf-8",
            cache="private, max-age=3600",
        )

    def _serve_transcode(self, item: dict, query: dict):
        if not FFMPEG:
            return self._send_json(
                {"error": "ffmpeg не установлен — конвертация недоступна"}, 503
            )
        if self._head:
            self.send_response(405)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        mode = item.get("transcode_mode")
        forced = (query.get("mode") or [""])[0]
        if forced in ("copy", "full"):
            mode = forced
        if mode not in ("copy", "full"):
            mode = "full"
        try:
            start = float((query.get("t") or ["0"])[0])
        except ValueError:
            start = 0.0
        if start < 0:
            start = 0.0
        duration = item.get("duration")
        if duration and start > duration - 1:
            start = max(0.0, duration - 1)

        audio_pos = None
        raw_audio = (query.get("a") or [""])[0]
        if raw_audio != "":
            try:
                audio_pos = int(raw_audio)
            except ValueError:
                return self._send_json({"error": "Некорректная озвучка"}, 400)
            streams = item.get("audio_streams") or []
            if audio_pos < 0 or audio_pos >= len(streams):
                return self._send_json({"error": "Озвучка не найдена"}, 404)

        with self.app.transcode_lock:
            if self.app.active_transcodes >= MAX_TRANSCODES:
                return self._send_json(
                    {"error": "Слишком много одновременных конвертаций"}, 429
                )
            self.app.active_transcodes += 1
        proc = None
        try:
            cmd = build_transcode_cmd(item, start, mode, audio_pos)
            try:
                proc = subprocess.Popen(
                    cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                    stderr=None if VERBOSE else subprocess.DEVNULL, bufsize=0,
                )
            except OSError:
                return self._send_json({"error": "Не удалось запустить ffmpeg"}, 500)
            self.send_response(200)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            fd = proc.stdout.fileno()
            try:
                while True:
                    buf = os.read(fd, 65536)
                    if not buf:
                        break
                    self.wfile.write(b"%x\r\n" % len(buf) + buf + b"\r\n")
                    self.wfile.flush()
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                self.close_connection = True
        finally:
            if proc is not None:
                try:
                    if proc.stdout:
                        proc.stdout.close()
                except OSError:
                    pass
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        try:
                            proc.wait(timeout=2)
                        except subprocess.TimeoutExpired:
                            pass
            with self.app.transcode_lock:
                self.app.active_transcodes = max(0, self.app.active_transcodes - 1)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    # На Windows SO_REUSEADDR позволяет двум процессам занять один порт,
    # поэтому там используем монопольную привязку.
    allow_reuse_address = os.name != "nt"
    request_queue_size = 32

    def server_bind(self):
        if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            try:
                self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            except OSError:
                pass
        super().server_bind()


# --------------------------------------------------------------------------
# Запуск
# --------------------------------------------------------------------------

def print_banner(app: App, cfg: dict, hint: str = "Остановить: Ctrl+C") -> None:
    urls = app.urls()
    print()
    print(f"  {APP_NAME} {APP_VERSION} — домашний кинотеатр в локальной сети")
    print()
    media_dir = cfg.get("media_dir")
    if media_dir:
        print(f"  Папка:            {media_dir}")
    else:
        print("  Папка:            не выбрана — откройте страницу и выберите её в настройках")
    print(f"  На этом компьютере: {urls['local']}")
    if urls["lan"]:
        for url in urls["lan"]:
            print(f"  В локальной сети:   {url}")
    else:
        print("  В локальной сети:   адрес не определён (проверьте подключение к сети)")
    if FFMPEG:
        print("  ffmpeg:           найден (обложки, субтитры, конвертация на лету)")
    else:
        print("  ffmpeg:           не найден (только форматы, которые играет браузер)")
    print()
    print(f"  {hint}")
    print()
    sys.stdout.flush()


def _resolve_dir_arg(raw: str):
    """Проверяет папку из --dir. Возвращает (Path | None, код ошибки)."""
    path = Path(raw).expanduser()
    try:
        path = path.resolve(strict=True)
    except (OSError, RuntimeError):
        print(f"Ошибка: папка не найдена: {raw}", file=sys.stderr)
        return None, 2
    if not path.is_dir():
        print(f"Ошибка: это не папка: {raw}", file=sys.stderr)
        return None, 2
    return path, 0


def _configure_console() -> None:
    """В Windows консоль/перенаправленный вывод может не уметь юникодные символы
    вроде длинного тире — не даём выводу упасть из-за кодировки."""
    if os.name != "nt":
        return
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="replace")
        except (AttributeError, ValueError):
            pass


def main(argv=None) -> int:
    global VERBOSE
    _configure_console()
    parser = argparse.ArgumentParser(
        description=f"{APP_NAME} — раздаёт видео из папки в локальную сеть "
                   "и показывает их в браузерном плеере"
    )
    parser.add_argument("command", nargs="?", choices=["help"],
                        help="help — показать способы подключения (как при старте) и выйти")
    parser.add_argument("-d", "--dir", help="Папка с фильмами (переопределяет сохранённую)")
    parser.add_argument("-p", "--port", type=int, default=None, help="Порт (по умолчанию 8080)")
    parser.add_argument("--host", default="0.0.0.0",
                        help="Адрес прослушивания (по умолчанию 0.0.0.0 — вся локальная сеть)")
    parser.add_argument("--no-open", action="store_true", help="Не открывать браузер автоматически")
    parser.add_argument("-v", "--verbose", action="store_true", help="Подробный журнал запросов")
    args = parser.parse_args(argv)
    VERBOSE = args.verbose

    cfg = load_config()

    if args.command == "help":
        # Только показываем способы подключения — ничего не запускаем и не сохраняем.
        if args.dir:
            path, code = _resolve_dir_arg(args.dir)
            if path is None:
                return code
            cfg["media_dir"] = str(path)
        if args.port:
            cfg["port"] = args.port
        port = int(cfg.get("port") or 8080)
        app = App(cfg, Library())
        app.port = port
        print_banner(app, cfg, hint="Запуск: ./run.sh  (или python3 server.py)")
        return 0

    if args.dir:
        path, code = _resolve_dir_arg(args.dir)
        if path is None:
            return code
        cfg["media_dir"] = str(path)
        save_config(cfg)
    if args.port:
        cfg["port"] = args.port
        save_config(cfg)
    port = int(cfg.get("port") or 8080)

    library = Library()
    app = App(cfg, library)
    app.port = port
    try:
        server = Server((args.host, port), Handler)
    except OSError as exc:
        print(f"Не удалось занять порт {port}: {exc}", file=sys.stderr)
        print("Возможно, HomeWatcher уже запущен или порт занят. "
              "Укажите другой: --port 8090", file=sys.stderr)
        return 1
    server.app = app  # type: ignore[attr-defined]

    if cfg.get("media_dir"):
        library.start_scan(cfg["media_dir"])

    print_banner(app, cfg)

    no_open = args.no_open or bool(os.environ.get("HOMEWATCHER_NO_OPEN"))
    if not no_open:
        url = app.urls()["local"]
        threading.Timer(0.4, lambda: _open_browser(url)).start()

    try:
        server.serve_forever(poll_interval=0.3)
    except KeyboardInterrupt:
        print("\nОстановлено.")
    finally:
        server.server_close()
    return 0


def _open_browser(url: str) -> None:
    try:
        webbrowser.open(url)
    except Exception:  # noqa: BLE001
        pass


if __name__ == "__main__":
    sys.exit(main())
