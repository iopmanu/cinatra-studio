"""
TwelveLabs SDK adapter for the cinatra slicer.

The slicer uses the **time-based metadata** flow:
    1. Upload the (chunk of a) movie as an asset.
    2. Wait for the asset to be `ready`.
    3. Create an async analysis task with Pegasus + segment_definitions.
    4. Poll until the task is `ready`, then parse `result.data`
       (a JSON string keyed by segment_definition `id`).

No index is required — analyze_async accepts asset_id directly. The `prompt`
parameter is NOT used with `analysis_mode="time_based_metadata"` (the API
rejects it). The natural-language instructions live in each
segment_definition's `description` and per-field `description`.
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass
from typing import Callable, List, Optional

try:
    from twelvelabs import TwelveLabs
except ImportError:
    TwelveLabs = None  # type: ignore

# Typed wrappers; fall back to plain dicts if the SDK is older than expected.
try:
    from twelvelabs.types import AsyncResponseFormat, VideoContext_AssetId  # type: ignore

    def _video_ctx(asset_id: str):
        return VideoContext_AssetId(asset_id=asset_id)

    def _response_format(defs: list):
        return AsyncResponseFormat(type="segment_definitions", segment_definitions=defs)
except ImportError:
    def _video_ctx(asset_id: str):
        return {"type": "asset_id", "asset_id": asset_id}

    def _response_format(defs: list):
        return {"type": "segment_definitions", "segment_definitions": defs}


from .config import MAX_SEGMENT_DURATION, MIN_SEGMENT_DURATION, TL_GENERATE_MODEL


@dataclass
class Segment:
    start: float
    end: float
    fields: dict

    def get(self, key: str, default=None):
        return self.fields.get(key, default)


class CinatraTL:
    def __init__(self, api_key: str, *, log: Optional[Callable[[str], None]] = None):
        if not api_key:
            raise ValueError("TwelveLabs API key is required")
        if TwelveLabs is None:
            raise RuntimeError("twelvelabs SDK not installed — run `pip install twelvelabs`")
        self.sdk = TwelveLabs(api_key=api_key)
        self._log = log or (lambda _msg: None)

    # ─── assets ───────────────────────────────────────────────

    def upload_local(self, path: str) -> str:
        self._log(f"upload_local path={path}")
        with open(path, "rb") as fh:
            asset = self.sdk.assets.create(method="direct", file=fh)
        return asset.id

    def upload_url(self, url: str) -> str:
        self._log(f"upload_url url={url}")
        asset = self.sdk.assets.create(method="url", url=url)
        return asset.id

    def wait_asset(self, asset_id: str, *, poll: int = 5, timeout: int = 60 * 60) -> None:
        deadline = time.time() + timeout
        while True:
            asset = self.sdk.assets.retrieve(asset_id)
            status = getattr(asset, "status", "unknown")
            self._log(f"asset {asset_id} status={status}")
            if status == "ready":
                return
            if status == "failed":
                raise RuntimeError(f"Asset {asset_id} failed to process")
            if time.time() > deadline:
                raise TimeoutError(f"Asset {asset_id} not ready after {timeout}s")
            time.sleep(poll)

    # ─── time-based-metadata segmentation ─────────────────────

    def analyze_segments(
        self,
        *,
        asset_id: str,
        segment_definitions: list,
        min_duration: float = MIN_SEGMENT_DURATION,
        max_duration: float = MAX_SEGMENT_DURATION,
    ) -> List[Segment]:
        if not isinstance(segment_definitions, list) or not segment_definitions:
            raise ValueError("segment_definitions must be a non-empty list")

        kwargs = {
            "video": _video_ctx(asset_id),
            "model_name": TL_GENERATE_MODEL,
            "analysis_mode": "time_based_metadata",
            "response_format": _response_format(segment_definitions),
        }
        if min_duration and min_duration > 0:
            kwargs["min_segment_duration"] = float(min_duration)
        if max_duration and max_duration > 0:
            kwargs["max_segment_duration"] = float(max_duration)

        self._log(
            f"analyze_async create asset={asset_id} model={TL_GENERATE_MODEL} "
            f"duration={min_duration}—{max_duration}s defs={len(segment_definitions)}"
        )
        task = self.sdk.analyze_async.tasks.create(**kwargs)
        task_id = getattr(task, "task_id", None) or getattr(task, "id", None)
        if not task_id:
            raise RuntimeError(f"analyze_async returned no task_id; got {task!r}")
        self._log(f"analyze_async task: {task_id}")

        return self._wait_and_parse(task_id)

    def _wait_and_parse(self, task_id: str, *, poll: int = 6, timeout: int = 60 * 60) -> List[Segment]:
        deadline = time.time() + timeout
        last_logged = None
        while True:
            task = self.sdk.analyze_async.tasks.retrieve(task_id)
            status = getattr(task, "status", "unknown")
            if status != last_logged:
                self._log(f"task {task_id} status={status}")
                last_logged = status
            if status == "ready":
                break
            if status == "failed":
                err = getattr(task, "error", None) or getattr(task, "failure_reason", None)
                raise RuntimeError(f"analyze_async task failed: {err or task!r}")
            if time.time() > deadline:
                raise TimeoutError(f"analyze_async task not ready after {timeout}s")
            time.sleep(poll)

        result = getattr(task, "result", None)
        if result is None:
            raise RuntimeError("analyze_async task returned no result")

        finish_reason = getattr(result, "finish_reason", None)
        if finish_reason == "length":
            self._log(
                "WARN finish_reason=length — JSON response truncated; "
                "raise max_tokens or trim segment_definitions to recover all segments"
            )

        data = getattr(result, "data", None)
        if data is None:
            raise RuntimeError(f"analyze_async result has no `data`; keys={dir(result)}")

        return _parse_segments(data, log=self._log)


def _parse_segments(data, *, log: Optional[Callable[[str], None]] = None) -> List[Segment]:
    """
    Time-based-metadata response shape:
        { "<def_id>": [
            { "start_time": 0.0, "end_time": 45.0,
              "metadata": {"description": "...", "tone": "DRAMATIC", ...} },
            ...
        ] }
    Flatten into a single list of Segments tagged with `_def_id`.
    """
    log = log or (lambda _msg: None)

    if isinstance(data, str):
        try:
            parsed = json.loads(data)
        except json.JSONDecodeError as exc:
            log(f"Failed to parse result.data as JSON: {exc}")
            log(f"First 300 chars: {data[:300]}")
            return []
    else:
        parsed = data

    if not isinstance(parsed, dict):
        log(f"Unexpected result.data type after parsing: {type(parsed).__name__}")
        return []

    out: List[Segment] = []
    for def_id, segments in parsed.items():
        if not isinstance(segments, list):
            log(f"  `{def_id}`: not a list, skipping")
            continue
        log(f"  `{def_id}`: {len(segments)} segment(s)")
        for s in segments:
            if not isinstance(s, dict):
                continue
            start = float(s.get("start_time") or 0.0)
            end = float(s.get("end_time") or start + 30.0)
            metadata = s.get("metadata") or {}
            fields = {"_def_id": def_id, **metadata}
            out.append(Segment(start=start, end=end, fields=fields))

    return out
