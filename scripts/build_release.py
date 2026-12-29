"""Validate the exact OTA bytes before writing the release artifact."""

import hashlib
import io
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

from crosspoint_contract import PUBLIC_FILES, Release, prepare_files


def build(root: Path) -> Path:
    source = root / "flibusta"
    files = prepare_files({name: (source / name).read_bytes() for name in PUBLIC_FILES})
    version = json.loads(files["manifest.json"])["version"]
    out = io.BytesIO()
    with ZipFile(out, "w", ZIP_DEFLATED) as archive:
        for name, data in files.items():
            archive.writestr("flibusta/" + name, data)
    data = out.getvalue()
    Release.unpack(data, version, hashlib.sha256(data).hexdigest())
    output = root / "dist" / f"flibusta-crosspoint-{version}.zip"
    output.parent.mkdir(exist_ok=True)
    output.write_bytes(data)
    return output


if __name__ == "__main__":
    print(build(Path(__file__).resolve().parents[1]))
