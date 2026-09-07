import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
ROOT_DIR = BASE_DIR.parent

UPLOADS_DIR = BASE_DIR / "uploads"
TEMPLATES_DIR = BASE_DIR / "templates"
STATIC_DIR = BASE_DIR / "static"

UPLOADS_DIR.mkdir(parents=True, exist_ok=True)

DATABASE_URL = os.environ.get("DATABASE_URL", "postgres://cinatra:cinatra@localhost:5432/cinatra")
S3_ENDPOINT = os.environ.get("S3_ENDPOINT", "https://storage.yandexcloud.net")
S3_PUBLIC_URL = os.environ.get("S3_PUBLIC_URL", S3_ENDPOINT)
S3_REGION = os.environ.get("S3_REGION", "ru-central1")
S3_BUCKET = os.environ["S3_BUCKET"]
S3_ACCESS_KEY = os.environ["S3_ACCESS_KEY"]
S3_SECRET_KEY = os.environ["S3_SECRET_KEY"]

TL_API_KEY = os.environ.get("TL_API_KEY", "")
TL_API_BASE = os.environ.get("TL_API_BASE", "https://api.twelvelabs.io/v1.3")

# Pegasus is the generation model used by analyze_async tasks with
# time_based_metadata. The slicer does not need a marengo (search) model
# because analyze_async runs directly on the uploaded asset, no index required.
TL_GENERATE_MODEL = os.environ.get("TL_GENERATE_MODEL", "pegasus1.5")

# Segment duration constraints handed to TwelveLabs (analyze_async params).
# Tuned for short-form clips (TikTok / Reels).
MIN_SEGMENT_DURATION = float(os.environ.get("MIN_SEGMENT_DURATION", "5"))
MAX_SEGMENT_DURATION = float(os.environ.get("MAX_SEGMENT_DURATION", "60"))

# Chunking — TwelveLabs caps direct upload at 200 MB, so larger files get
# split into overlapping chunks and re-stitched after analysis.
UPLOAD_LIMIT_MB = int(os.environ.get("UPLOAD_LIMIT_MB", "200"))
CHUNK_TARGET_MB = int(os.environ.get("CHUNK_TARGET_MB", "180"))   # safety margin under 200
CHUNK_OVERLAP_SEC = float(os.environ.get("CHUNK_OVERLAP_SEC", "8"))
CHUNK_DEDUP_IOU = float(os.environ.get("CHUNK_DEDUP_IOU", "0.4"))

# Default segment_definitions used by the admin (user-provided schema).
DEFAULT_SEGMENT_DEFINITIONS = [
    {
        "id": "movie_moments_for_tiktok",
        "description": (
            "Extract captivating moments from a movie specifically for short-form viral edits "
            "(TikTok, Reels, Shorts). Focus on: engaging dialogues with emotional hooks, "
            "visually striking or dramatic scenes, dynamic shot transitions, and any moment "
            "that can stand alone as a 15-60 second clip. Prioritize high energy, strong "
            "emotional reactions, quotable lines, cinematic visuals, and abrupt or artistic "
            "camera movements. Ignore slow, uneventful passages."
        ),
        "fields": [
            {
                "name": "moment_type",
                "type": "string",
                "description": (
                    "Type of moment: DIALOGUE (quotable, emotional, or intense conversation), "
                    "VISUAL_SCENE (explosions, beautiful landscapes, action sequences, dramatic lighting), "
                    "SHOT_TRANSITION (fast cuts, whip pans, match cuts, zoom-ins/outs that feel impactful)"
                ),
                "enum": ["DIALOGUE", "VISUAL_SCENE", "SHOT_TRANSITION"],
            },
            {
                "name": "tiktok_appeal",
                "type": "string",
                "description": (
                    "How suitable this moment is for TikTok: HIGH (hook within first 3 seconds, "
                    "loopable, meme potential, strong emotional punch), MEDIUM (good but needs context), "
                    "LOW (interesting but too long or slow for short-form)"
                ),
                "enum": ["HIGH", "MEDIUM", "LOW"],
            },
            {
                "name": "emotional_tone",
                "type": "string",
                "description": "Dominant emotion or vibe of the moment, useful for thematic compilations",
                "enum": ["EXCITING", "FUNNY", "DRAMATIC", "SAD", "ROMANTIC", "SCARY", "SATISFYING"],
            },
            {
                "name": "key_entities",
                "type": "string",
                "description": (
                    "Actors, characters, or visual elements that make the moment stand out "
                    "(e.g., 'Leonardo DiCaprio pointing', 'rainy street fight', \"whispered 'I love you'\")"
                ),
            },
            {
                "name": "description",
                "type": "string",
                "description": (
                    "Short, hook-driven description that could serve as TikTok caption or text overlay. "
                    "Include a timestamp range suggestion if possible."
                ),
            },
        ],
    }
]
