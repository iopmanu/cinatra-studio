"""Yandex Object Storage + Postgres helpers for the slicer.

Same bucket and `clips` table as server.js — cuts from the TwelveLabs
pipeline and the manual-clip endpoint show up in the feed without
extra plumbing.
"""

from __future__ import annotations

import json
import os
import random
import re
import string
import time
from pathlib import Path
from typing import Any, Iterable

import boto3
import psycopg
from botocore.config import Config as BotoConfig

from .config import (
    DATABASE_URL,
    S3_ACCESS_KEY,
    S3_BUCKET,
    S3_ENDPOINT,
    S3_REGION,
    S3_SECRET_KEY,
)


_s3 = boto3.client(
    "s3",
    endpoint_url=S3_ENDPOINT,
    region_name=S3_REGION,
    aws_access_key_id=S3_ACCESS_KEY,
    aws_secret_access_key=S3_SECRET_KEY,
    config=BotoConfig(signature_version="s3v4", s3={"addressing_style": "path"}),
)


def make_storage_key(name: str) -> str:
    base = re.sub(r"[^\w.\-]+", "_", os.path.basename(name or "clip.mp4")) or "clip.mp4"
    rand = "".join(random.choices(string.ascii_lowercase + string.digits, k=6))
    return f"{int(time.time() * 1000)}_{rand}_{base}"


def put_bytes(key: str, data: bytes, *, content_type: str = "video/mp4") -> None:
    _s3.put_object(Bucket=S3_BUCKET, Key=key, Body=data,
                   ContentType=content_type, ContentLength=len(data))


def put_file(key: str, path: Path, *, content_type: str = "video/mp4") -> int:
    size = path.stat().st_size
    with path.open("rb") as fp:
        _s3.put_object(Bucket=S3_BUCKET, Key=key, Body=fp,
                       ContentType=content_type, ContentLength=size)
    return size


def json_key_for(storage_key: str) -> str:
    """Sidecar metadata key for a given video object key (foo.mp4 → foo.json)."""
    root, dot, _ext = storage_key.rpartition(".")
    return f"{root if dot else storage_key}.json"


def put_json(key: str, obj: Any) -> int:
    data = json.dumps(obj, ensure_ascii=False, indent=2).encode("utf-8")
    _s3.put_object(Bucket=S3_BUCKET, Key=key, Body=data,
                   ContentType="application/json; charset=utf-8", ContentLength=len(data))
    return len(data)


def delete_object(key: str) -> None:
    _s3.delete_object(Bucket=S3_BUCKET, Key=key)


def _rows(cur) -> list[dict[str, Any]]:
    cols = [d.name for d in cur.description]
    return [dict(zip(cols, r)) for r in cur.fetchall()]


def insert_clip(
    *, storage_key: str, source_file: str | None, size: int, content_type: str,
    movie: str | None = None,
    start_sec: float | None = None, end_sec: float | None = None,
    description: str | None = None, emotional_tone: str | None = None,
    key_entities: str | None = None, moment_type: str | None = None,
    tiktok_appeal: str | None = None, manual: bool = False,
    tags: Iterable[str] | None = None,
) -> dict[str, Any]:
    with psycopg.connect(DATABASE_URL) as conn, conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO clips
              (storage_key, source_file, bytes, content_type,
               movie, start_sec, end_sec, description, emotional_tone,
               key_entities, moment_type, tiktok_appeal, manual, tags)
            VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
            RETURNING *
            """,
            (storage_key, source_file, size, content_type,
             movie, start_sec, end_sec, description, emotional_tone,
             key_entities, moment_type, tiktok_appeal, manual,
             [str(t) for t in (tags or [])]),
        )
        return _rows(cur)[0]


def list_clips() -> list[dict[str, Any]]:
    with psycopg.connect(DATABASE_URL) as conn, conn.cursor() as cur:
        cur.execute("SELECT * FROM clips ORDER BY created_at ASC, id ASC")
        return _rows(cur)


def delete_clip_row(storage_key: str) -> bool:
    with psycopg.connect(DATABASE_URL) as conn, conn.cursor() as cur:
        cur.execute("DELETE FROM clips WHERE storage_key = %s", (storage_key,))
        return cur.rowcount > 0


def ping_db() -> bool:
    try:
        with psycopg.connect(DATABASE_URL) as conn, conn.cursor() as cur:
            cur.execute("SELECT 1")
            return True
    except Exception:
        return False


def ping_bucket() -> bool:
    try:
        _s3.head_bucket(Bucket=S3_BUCKET)
        return True
    except Exception:
        return False


def row_to_admin_clip(row: dict[str, Any]) -> dict[str, Any]:
    """Shape a clips row to match what static/admin.js expects."""
    meta = {k: row.get(k) for k in (
        "movie", "emotional_tone", "moment_type", "tiktok_appeal",
        "key_entities", "description", "manual",
    ) if row.get(k) is not None}
    if row.get("start_sec") is not None: meta["start"] = row["start_sec"]
    if row.get("end_sec")   is not None: meta["end"]   = row["end_sec"]
    return {"file": row["storage_key"], "size": row.get("bytes") or 0, "meta": meta}
