"""FastAPI admin for the cinatra slicer pipeline."""

from __future__ import annotations

import json
import re
import time
from pathlib import Path
from typing import Optional

try:
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).resolve().parent / ".env")
except ImportError:
    pass

from fastapi import BackgroundTasks, FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware

from .config import (
    DEFAULT_SEGMENT_DEFINITIONS,
    STATIC_DIR,
    TEMPLATES_DIR,
    TL_API_KEY,
    UPLOADS_DIR,
)
from .jobs import JOBS
from .pipeline import run_job
from .storage import (
    delete_clip_row,
    delete_object,
    insert_clip,
    json_key_for,
    list_clips,
    make_storage_key,
    ping_bucket,
    ping_db,
    put_bytes,
    put_json,
    row_to_admin_clip,
)

import os as _os
_FEED_PORT = _os.environ.get("PORT", "3020")

app = FastAPI(title="cinatra slicer admin", docs_url="/api/docs", redoc_url=None)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[f"http://127.0.0.1:{_FEED_PORT}", f"http://localhost:{_FEED_PORT}"],
    allow_methods=["GET"],
    allow_headers=["*"],
)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


@app.get("/", response_class=HTMLResponse)
def admin_root() -> HTMLResponse:
    html = (TEMPLATES_DIR / "admin.html").read_text(encoding="utf-8")
    html = html.replace(
        "{{ SEGMENT_DEFINITIONS_JSON }}",
        json.dumps(DEFAULT_SEGMENT_DEFINITIONS, ensure_ascii=False, indent=2),
    )
    html = html.replace(
        "{{ HAS_ENV_KEY_BOOL }}",
        "true" if TL_API_KEY else "false",
    )
    import os
    feed_url = os.environ.get("FEED_URL", f"http://127.0.0.1:{os.environ.get('PORT', '3020')}/")
    html = html.replace("{{ FEED_URL }}", feed_url)
    return HTMLResponse(html)


@app.get("/api/health")
def health() -> dict:
    db_ok = ping_db()
    s3_ok = ping_bucket()
    return {
        "ok": db_ok and s3_ok,
        "db": db_ok,
        "s3": s3_ok,
        "uploads": str(UPLOADS_DIR),
        "tl_api_key_loaded": bool(TL_API_KEY),
    }


@app.get("/api/jobs")
def list_jobs() -> list[dict]:
    return [j.to_dict() for j in JOBS.list()]


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str) -> dict:
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "job not found")
    return job.to_dict()


@app.get("/api/clips")
def list_clips_endpoint() -> list[dict]:
    return [row_to_admin_clip(r) for r in list_clips()]


def _slug_filename(name: str) -> str:
    name = re.sub(r"[^A-Za-z0-9._-]+", "_", name).strip("_")
    return name or "upload.bin"


@app.post("/api/jobs")
async def create_job(
    background: BackgroundTasks,
    movie_title: str = Form(...),
    segment_definitions: str = Form(...),
    api_key: str = Form(""),
    upload_url: str = Form(""),
    keep_source: str = Form(""),
    file: Optional[UploadFile] = None,
) -> dict:

    try:
        defs = json.loads(segment_definitions)
    except json.JSONDecodeError as exc:
        raise HTTPException(400, f"segment_definitions must be valid JSON: {exc}")
    if not isinstance(defs, list) or not defs:
        raise HTTPException(400, "segment_definitions must be a non-empty list")

    key = (api_key.strip() or TL_API_KEY).strip()
    if not key:
        raise HTTPException(400, "Missing TwelveLabs API key (set TL_API_KEY in .env or paste in the form)")

    has_file = file is not None and (file.filename or "").strip() != ""
    has_url = bool(upload_url.strip())
    if has_file == has_url:
        raise HTTPException(400, "Provide exactly one of: file upload OR url")

    local_path: Optional[Path] = None
    source = "url" if has_url else "file"
    source_label = upload_url.strip() if has_url else (file.filename or "upload")

    job = JOBS.create(movie=movie_title.strip() or "untitled", source=source, source_label=source_label)
    job.log(f"Job created (source={source})")

    if has_file:
        safe_name = _slug_filename(file.filename or "upload.bin")
        local_path = UPLOADS_DIR / f"{job.id}_{safe_name}"
        size = 0
        with open(local_path, "wb") as out:
            while True:
                chunk = await file.read(8 * 1024 * 1024)
                if not chunk:
                    break
                size += len(chunk)
                out.write(chunk)
        job.log(f"Saved upload {local_path.name} ({size/1_048_576:.1f} MiB)")

    background.add_task(
        run_job,
        job,
        api_key=key,
        segment_definitions=defs,
        local_path=local_path,
        url=upload_url.strip() or None,
        keep_source=bool(keep_source),
    )
    return {"job_id": job.id, "status": job.status}


VIDEO_EXTS = {".mp4", ".webm", ".mov", ".m4v"}
ALLOWED_TONES = {"EXCITING", "FUNNY", "DRAMATIC", "SAD", "ROMANTIC", "SCARY", "SATISFYING"}
ALLOWED_TYPES = {"DIALOGUE", "VISUAL_SCENE", "SHOT_TRANSITION"}
ALLOWED_APPEAL = {"HIGH", "MEDIUM", "LOW"}


@app.post("/api/manual-clip")
async def manual_clip(
    file: UploadFile = File(...),
    movie_title: str = Form(""),
    description: str = Form(""),
    emotional_tone: str = Form(""),
    moment_type: str = Form(""),
    tiktok_appeal: str = Form(""),
    key_entities: str = Form(""),
) -> dict:
    """Push a ready-to-go short clip into the shared S3 bucket + Postgres."""
    if not file or not (file.filename or "").strip():
        raise HTTPException(400, "Missing file")
    ext = Path(file.filename).suffix.lower() or ".mp4"
    if ext not in VIDEO_EXTS:
        raise HTTPException(400, f"Unsupported extension: {ext}")

    ts = int(time.time())
    stem = _slug_filename(Path(file.filename).stem) or "clip"
    original_name = f"manual_{ts}_{stem}{ext}"
    storage_key = make_storage_key(original_name)

    buf = bytearray()
    while True:
        chunk = await file.read(8 * 1024 * 1024)
        if not chunk:
            break
        buf.extend(chunk)
    data = bytes(buf)

    content_type = file.content_type or "video/mp4"

    tone = emotional_tone.strip().upper()
    mtype = moment_type.strip().upper()
    appeal = tiktok_appeal.strip().upper()

    try:
        put_bytes(storage_key, data, content_type=content_type)
        try:
            put_json(json_key_for(storage_key), {
                "storage_key": storage_key,
                "movie": (movie_title.strip() or Path(file.filename).stem),
                "source_file": file.filename,
                "content_type": content_type,
                "size_bytes": len(data),
                "manual": True,
                "fields": {
                    "description": description.strip() or None,
                    "emotional_tone": tone if tone in ALLOWED_TONES else None,
                    "moment_type": mtype if mtype in ALLOWED_TYPES else None,
                    "tiktok_appeal": appeal if appeal in ALLOWED_APPEAL else None,
                    "key_entities": key_entities.strip() or None,
                },
            })
        except Exception:  # noqa: BLE001 — metadata is best-effort, keep the clip
            pass
        row = insert_clip(
            storage_key=storage_key,
            source_file=file.filename,
            size=len(data),
            content_type=content_type,
            movie=(movie_title.strip() or Path(file.filename).stem),
            description=description.strip() or None,
            emotional_tone=tone if tone in ALLOWED_TONES else None,
            moment_type=mtype if mtype in ALLOWED_TYPES else None,
            tiktok_appeal=appeal if appeal in ALLOWED_APPEAL else None,
            key_entities=key_entities.strip() or None,
            manual=True,
        )
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"storage failed: {e}")

    return row_to_admin_clip(row)


@app.delete("/api/clips/{name}")
def delete_clip(name: str) -> dict:
    if "/" in name or ".." in name:
        raise HTTPException(400, "bad name")
    if not delete_clip_row(name):
        raise HTTPException(404, "not found")
    try:
        delete_object(name)
    except Exception:
        pass
    try:
        delete_object(json_key_for(name))
    except Exception:
        pass
    return {"ok": True}


def main() -> None:
    import os
    import uvicorn
    host = os.environ.get("SLICER_HOST", "127.0.0.1")
    port = int(os.environ.get("SLICER_PORT", "8020"))
    uvicorn.run("slicer.app:app", host=host, port=port, reload=False)


if __name__ == "__main__":
    main()
