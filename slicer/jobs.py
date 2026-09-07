import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import Dict, List, Optional


@dataclass
class Job:
    id: str
    movie: str
    source: str            # "file" or "url"
    source_label: str      # filename or url
    status: str = "queued" # queued|uploading|indexing|analyzing|cutting|done|failed
    progress: int = 0
    clips: List[str] = field(default_factory=list)
    logs: List[dict] = field(default_factory=list)
    error: Optional[str] = None
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)

    def log(self, msg: str) -> None:
        line = {"t": time.time(), "msg": msg}
        self.logs.append(line)
        self.updated_at = time.time()

    def set_status(self, status: str, progress: Optional[int] = None) -> None:
        self.status = status
        if progress is not None:
            self.progress = progress
        self.updated_at = time.time()

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "movie": self.movie,
            "source": self.source,
            "source_label": self.source_label,
            "status": self.status,
            "progress": self.progress,
            "clips": self.clips,
            "logs": self.logs[-25:],
            "error": self.error,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }


class JobStore:
    def __init__(self):
        self._jobs: Dict[str, Job] = {}
        self._lock = threading.Lock()

    def create(self, *, movie: str, source: str, source_label: str) -> Job:
        with self._lock:
            jid = uuid.uuid4().hex[:8]
            job = Job(id=jid, movie=movie, source=source, source_label=source_label)
            self._jobs[jid] = job
            return job

    def get(self, job_id: str) -> Optional[Job]:
        return self._jobs.get(job_id)

    def list(self) -> List[Job]:
        return sorted(self._jobs.values(), key=lambda j: j.created_at, reverse=True)


JOBS = JobStore()
