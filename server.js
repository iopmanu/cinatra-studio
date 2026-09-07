import express from "express";
import multer from "multer";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { S3Client, PutObjectCommand, HeadBucketCommand } from "@aws-sdk/client-s3";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");

const HOST          = process.env.HOST || "127.0.0.1";
const PORT          = Number(process.env.PORT) || 3000;
const DATABASE_URL  = process.env.DATABASE_URL  || "postgres://cinatra:cinatra@localhost:5432/cinatra";
const S3_ENDPOINT   = process.env.S3_ENDPOINT   || "https://storage.yandexcloud.net";
const S3_PUBLIC_URL = process.env.S3_PUBLIC_URL || S3_ENDPOINT;
const S3_REGION     = process.env.S3_REGION     || "ru-central1";
const S3_BUCKET     = process.env.S3_BUCKET;
const S3_ACCESS_KEY = process.env.S3_ACCESS_KEY;
const S3_SECRET_KEY = process.env.S3_SECRET_KEY;

for (const [name, val] of Object.entries({ S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY })) {
  if (!val) { console.error(`missing env ${name}`); process.exit(1); }
}

const TONE_EMOJI = {
  EXCITING: "⚡️", FUNNY: "😂", DRAMATIC: "🎭", SAD: "💧",
  ROMANTIC: "💗", SCARY: "👁️", SATISFYING: "✨",
};

const FALLBACK_AVATAR = "🎬";
const FALLBACK_CAPTIONS = [
  "когда нашёл идеальное место ✨",
  "просто момент, который захотелось сохранить",
  "вайб этой недели 🌙",
  "это видео изменит твой день",
];

const pool = new pg.Pool({ connectionString: DATABASE_URL });

const s3 = new S3Client({
  endpoint: S3_ENDPOINT,
  region: S3_REGION,
  credentials: { accessKeyId: S3_ACCESS_KEY, secretAccessKey: S3_SECRET_KEY },
  forcePathStyle: true,
});

function fmtTime(sec) {
  if (typeof sec !== "number" || !isFinite(sec)) return "";
  const s = Math.round(sec);
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function rowToVideo(row, i) {
  const tone = (row.emotional_tone || "").toUpperCase();
  const start = row.start_sec, end = row.end_sec;
  const range = (start != null && end != null) ? `${fmtTime(start)} — ${fmtTime(end)}` : null;

  const autoTags = [
    row.moment_type   && `#${String(row.moment_type).toLowerCase()}`,
    tone              && `#${tone.toLowerCase()}`,
    row.tiktok_appeal === "HIGH" && "#viral",
    row.manual        && "#hand-picked",
  ].filter(Boolean);
  const tags = [...(row.tags || []), ...autoTags];

  let sound;
  if (row.key_entities) sound = `сцена · ${row.key_entities}`;
  else if (range)       sound = `${row.movie || "scene"} · ${range}`;
  else if (row.movie)   sound = row.movie;
  else                  sound = "scene";

  return {
    id: row.id,
    src: `${S3_PUBLIC_URL}/${S3_BUCKET}/${row.storage_key}`,
    title: row.movie || row.source_file || row.storage_key,
    author: row.movie || row.source_file || "cinatra",
    avatar: TONE_EMOJI[tone] || FALLBACK_AVATAR,
    caption: row.description || row.key_entities || FALLBACK_CAPTIONS[i % FALLBACK_CAPTIONS.length],
    sound,
    tags,
    likes: row.likes,
    comments: row.comments,
    shares: row.shares,
    scene: {
      movie: row.movie || null,
      tone: tone || null,
      appeal: row.tiktok_appeal || null,
      start: start ?? null,
      end: end ?? null,
      range,
    },
  };
}

const app = express();
app.use(express.json({ limit: "1mb" }));

app.get("/api/videos", async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, storage_key, source_file, movie, start_sec, end_sec,
              description, emotional_tone, key_entities, moment_type,
              tiktok_appeal, manual, tags, likes, comments, shares, created_at
         FROM clips
        ORDER BY created_at ASC, id ASC`
    );
    res.json({ videos: rows.map(rowToVideo) });
  } catch (err) {
    console.error("[/api/videos] db error:", err.message);
    res.status(500).json({ error: "db_unavailable", videos: [] });
  }
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024 },
});

function parseMetadata(raw) {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

function safeKey(name) {
  const base = path.basename(name).replace(/[^\w.\-]+/g, "_");
  const ts = Date.now();
  const rand = Math.random().toString(36).slice(2, 8);
  return `${ts}_${rand}_${base}`;
}

app.post("/api/clips", upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "file_required" });

  const meta = parseMetadata(req.body.metadata);
  const contentType = req.file.mimetype || "video/mp4";
  const storage_key = safeKey(req.file.originalname || "clip.mp4");

  try {
    await s3.send(new PutObjectCommand({
      Bucket: S3_BUCKET,
      Key: storage_key,
      Body: req.file.buffer,
      ContentType: contentType,
      ContentLength: req.file.size,
    }));
  } catch (err) {
    console.error("[/api/clips] s3 error:", err.message);
    return res.status(502).json({ error: "s3_upload_failed", detail: err.message });
  }

  const tags = Array.isArray(meta.tags) ? meta.tags.map(String) : [];

  try {
    const { rows } = await pool.query(
      `INSERT INTO clips
        (storage_key, source_file, bytes, content_type,
         movie, start_sec, end_sec, description, emotional_tone,
         key_entities, moment_type, tiktok_appeal, manual, tags)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING *`,
      [
        storage_key,
        req.file.originalname || null,
        req.file.size,
        contentType,
        meta.movie ?? null,
        meta.start ?? null,
        meta.end ?? null,
        meta.description ?? null,
        meta.emotional_tone ?? null,
        meta.key_entities ?? null,
        meta.moment_type ?? null,
        meta.tiktok_appeal ?? null,
        Boolean(meta.manual),
        tags,
      ]
    );
    res.status(201).json({ clip: rowToVideo(rows[0], 0) });
  } catch (err) {
    console.error("[/api/clips] db insert error:", err.message);
    res.status(500).json({ error: "db_insert_failed", detail: err.message });
  }
});

app.get("/api/health", async (_req, res) => {
  const checks = { db: false, s3: false };
  try { await pool.query("SELECT 1"); checks.db = true; } catch {}
  try { await s3.send(new HeadBucketCommand({ Bucket: S3_BUCKET })); checks.s3 = true; } catch {}
  const ok = checks.db && checks.s3;
  res.status(ok ? 200 : 503).json({ ok, ...checks });
});

app.use(express.static(PUBLIC_DIR));

app.listen(PORT, HOST, () => {
  console.log(`\n  ▶  cinatra running at  http://${HOST}:${PORT}`);
  console.log(`  ▶  postgres:           ${DATABASE_URL.replace(/:[^:@]*@/, ":***@")}`);
  console.log(`  ▶  s3 (public):        ${S3_PUBLIC_URL}/${S3_BUCKET}`);
  console.log(`  ▶  upload at:          http://127.0.0.1:${PORT}/upload.html\n`);
});
