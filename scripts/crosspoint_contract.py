"""Shared CrossPoint v1 release contract. Keep both checkouts identical via sync_crosspoint.py."""

import hashlib
import io
import json
import re
import zipfile
from dataclasses import dataclass
from urllib.parse import parse_qsl

PUBLIC_FILES = ("manifest.json", "device.json", "plugin.js", "README.md")
MAX_BYTES = 1024 * 1024
API = "{cfg.server}/api/crosspoint/"
VERSION_HEADER = "X-Flibusta-Version"
NUMBER = r"(?:0|[1-9][0-9]{0,8})"
VERSION = rf"{NUMBER}\.{NUMBER}\.{NUMBER}"


def version_key(version: str) -> tuple[int, ...]:
    if not isinstance(version, str) or not re.fullmatch(VERSION, version):
        raise ValueError("Invalid plugin version")
    return tuple(map(int, version.split(".")))


def validate_device(device: dict) -> None:
    """Only accept the native keyboard login and search protocol this server implements."""
    auth, browse, download = device["auth"], device["browse"], device["download"]
    start, search = auth["request"], browse["search"]
    if (device["config"]["file"] != "config.json"
            or device["token"] != {"file": "token.json", "path": "access_token"}
            or auth["type"] != "password" or auth.get("token_path", "access_token") != "access_token"
            or start["url"] != API + "start" or start.get("method", "POST") != "POST"):
        raise ValueError("Incompatible reader login")
    if (browse.get("format", "json") != "json" or browse["method"] != "POST"
            or browse["url"] != API + "catalog" or search.get("url", browse["url"]) != browse["url"]
            or browse["headers"].get("Content-Type") != "application/x-www-form-urlencoded"
            or browse["items"] != "items" or type(browse["page_size"]) is not int or not 1 <= browse["page_size"] <= 16
            or any(browse["fields"][key] != key for key in ("id", "title", "author"))):
        raise ValueError("Incompatible book catalogue")
    fields = parse_qsl(search["body"], keep_blank_values=True, strict_parsing=True)
    required = {("q", "{query}"), ("offset", "{offset}"), ("limit", "{limit}")}
    if len(dict(fields)) != len(fields) or not required.issubset(fields) or "{query}" not in search["body"]:
        raise ValueError("Incompatible search form")
    if (download.get("method", "GET") != "GET" or download["url"] != API + "download/{id}/epub"
            or any(req["headers"].get("Authorization") != "Bearer {token}" for req in (browse, download))):
        raise ValueError("Incompatible book download or authentication")


def validate_ui(manifest: dict, device: dict) -> None:
    """Validate the declarative reader UI before publishing any file from this snapshot."""
    if "ui" not in manifest and version_key(manifest["version"]) < (1, 2, 11):
        return  # Pre-UI snapshots remain downloadable for readers mid-update.
    ui = manifest["ui"]
    if type(ui["schema"]) is not int or ui["schema"] != 1:
        raise ValueError("Unsupported reader UI schema")
    for action in (device["auth"]["request"], device["browse"], device["download"]):
        if action["headers"].get(VERSION_HEADER) != manifest["version"]:
            raise ValueError("Reader UI version mismatch")
    home = ui["home"]
    if (type(home["books"]) is not int or not 1 <= home["books"] <= device["browse"]["page_size"]
            or not isinstance(home["show_intro"], bool)):
        raise ValueError("Invalid reader shelf settings")
    validate_ui_texts(ui)


def validate_ui_texts(ui: dict) -> None:
    texts = [ui["guide_title"], ui["bot_fallback"], ui["updater"]["title"], ui["updater"]["description"]]
    hints = []
    for key in ("login", "expired", "digits", "checking", "connected", "blocked", "invalid",
                "search", "intro", "unavailable", "empty"):
        pair = ui["hints"][key]
        if not isinstance(pair, list) or len(pair) != 2:
            raise ValueError(f"Invalid reader hint: {key}")
        hints.extend(pair)
    for key in ("unauthorized", "storage", "busy", "library", "large", "download",
                "range", "page", "search", "blocked", "invalid"):
        texts.append(ui["errors"][key])
    if any(not isinstance(s, str) or not s.strip() or len(s) > 512 or not s.isprintable()
           for s in [*texts, *hints, ui["details"]]):
        raise ValueError("Invalid reader text")
    if ui["details"].count("{hint}") != 1:
        raise ValueError("Reader details need one hint")
    templates = [*hints, ui["details"].replace("{hint}", "")]
    if any("{" in s or "}" in s for s in texts + [t.replace("{bot}", "") for t in templates]):
        raise ValueError("Invalid reader placeholder")


@dataclass(frozen=True)
class Release:
    version: str
    title: str
    description: str
    files: dict[str, bytes]
    ui: dict | None
    page_size: int

    def cache_cost(self, data: bytes) -> int:
        # Bound both disk and expanded data in memory, even for highly compressible ZIPs.
        return max(len(data), sum(map(len, self.files.values())))

    @classmethod
    def parse(cls, files: dict[str, bytes]) -> "Release":
        if set(files) != set(PUBLIC_FILES):
            raise ValueError("Unexpected release files")
        if sum(map(len, files.values())) > MAX_BYTES or any(not data.strip() for data in files.values()):
            raise ValueError("Invalid release size")
        if any(len(files[name]) > 8192 for name in ("manifest.json", "device.json")):
            raise ValueError("JSON exceeds the CrossPoint 8 KiB limit")
        if len(files["README.md"]) > 16384:
            raise ValueError("README exceeds the CrossPoint 16 KiB limit")
        for data in files.values():
            data.decode("utf-8")
        manifest = json.loads(files["manifest.json"])
        device = json.loads(files["device.json"])
        version_key(manifest["version"])
        if (manifest["name"] != "flibusta" or sorted(manifest["files"]) != sorted(PUBLIC_FILES)
                or not all(isinstance(manifest[k], str) and manifest[k].strip() for k in ("title", "description"))
                or manifest.get("crosspoint_api_min", 1) != 1):
            raise ValueError("Incompatible plugin manifest")
        validate_device(device)
        validate_ui(manifest, device)
        if manifest.get("ui") and re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]", files["README.md"].decode()):
            raise ValueError("Invalid guide character")
        if b"CrossPoint.registerPlugin" not in files["plugin.js"]:
            raise ValueError("Missing settings plugin")
        return cls(manifest["version"], manifest["title"], manifest["description"], files,
                   manifest.get("ui"), device["browse"]["page_size"])

    @classmethod
    def unpack(cls, data: bytes, version: str, digest: str) -> "Release":
        if len(data) > MAX_BYTES or hashlib.sha256(data).hexdigest() != digest:
            raise ValueError("Release digest mismatch")
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            if sorted(archive.namelist()) != sorted("flibusta/" + name for name in PUBLIC_FILES):
                raise ValueError("Unexpected ZIP contents")
            if sum(entry.file_size for entry in archive.infolist()) > MAX_BYTES:
                raise ValueError("Expanded release too large")
            release = cls.parse({name: archive.read("flibusta/" + name) for name in PUBLIC_FILES})
        if release.version != version:
            raise ValueError("Tag and manifest disagree")
        return release


def prepare_files(source: dict[str, bytes]) -> dict[str, bytes]:
    """Stamp source files in memory. Never rewrite a downloaded or cached release."""
    files = dict(source)
    version = json.loads(files["manifest.json"])["version"]
    if version_key(version) >= (1, 2, 11):
        device = json.loads(files["device.json"])
        for action in (device["auth"]["request"], device["browse"], device["download"]):
            action["headers"][VERSION_HEADER] = version
        files["device.json"] = (json.dumps(device, ensure_ascii=False, indent=2) + "\n").encode()
        title, _, body = files["README.md"].partition(b"\n")
        if title.rstrip(b"\r") == b"Flibusta":
            files["README.md"] = f"Flibusta {version}\n".encode() + body
    Release.parse(files)
    return files
