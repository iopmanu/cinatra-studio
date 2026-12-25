# cinatra

**[Как ранжируются фильмы и сцены](studio/RANKING.md) · [CINATRA Studio · Монтаж MP4, похожие фильмы и личная лента](studio/README.md) · [Карточки с видео и публикация](studio/FEED.md)**


[Три сценария](studio/PRODUCT.md) · [Запуск новой версии](studio/deploy/README.md) · [Схема и интерфейсы](studio/README.md) · [План развития](studio/ROADMAP.md)

## Исходная версия с TwelveLabs

> TikTok-подобная лента из коротких **киномоментов**. Загружаешь фильм → сервис вытаскивает через TwelveLabs самые сочные сцены → нарезает их ffmpeg-ом → они появляются в вертикальной ленте с тонами, тегами и таймкодами.
>
> Видео хранятся в **Yandex Object Storage** (S3 API), метаданные — в **Postgres**. И фид-сервер, и slicer пишут в один бакет и одну таблицу `clips`; лента читает их одним SQL-запросом.

```
┌────────────────────┐                ┌──────────────────────┐                ┌──────────────────────┐
│  Feed (Node:3000)  │ ◀── читает ──▶ │  Yandex S3 + Postgres │ ◀── пишет ─── │  Slicer (Python:8000) │
│  ─ server.js (API) │ ── пишет ───▶  │  (mp4 + clips table)  │               │  ─ FastAPI + TwelveLabs│
└────────────────────┘                └──────────────────────┘                └──────────────────────┘
        ▲                                                                                 │
        │                                                                                 ▼
   твой браузер                                                                    TwelveLabs API
```

---

## Требования

| что | минимум | как поставить (macOS) |
|---|---|---|
| Node.js | 20+ (нужен `--env-file`) | `brew install node` |
| Docker | любой свежий | `brew install --cask docker` |
| Python | 3.9+ | уже есть на macOS, или `brew install python@3.12` |
| ffmpeg | 6+ | `brew install ffmpeg` |
| TwelveLabs API key | Free plan ок | https://playground.twelvelabs.io → API Keys |
| Yandex Object Storage | сервисный аккаунт + бакет + статический ключ | см. ниже |

Проверь, что всё на месте:
```bash
node --version && python3 --version && ffmpeg -version | head -1
```

---

## Yandex Object Storage (один раз)

1. В Yandex Cloud создай **сервисный аккаунт**, выдай ему роль `storage.editor` на каталог (или на конкретный бакет).
2. Создай **бакет** (например, `cinatra-videos`).
3. Включи **публичное чтение** объектов — иначе `<video>` в ленте не сможет их проиграть. Самый простой путь: bucket policy с `s3:GetObject` для `*`, либо через консоль выставить ACL `public-read` на бакет.
4. Сгенерируй **статический ключ доступа** сервисного аккаунта → получишь `accessKeyId` + `secretAccessKey`.
5. Пропиши их в **обоих** `.env` (для Node и для slicer'а — см. ниже).

---

## Установка (один раз)

```bash
cd /Users/z.aristarkhov/cinatra

# фид-сервер
npm install
cp .env.example .env
# открой .env и заполни S3_BUCKET / S3_ACCESS_KEY / S3_SECRET_KEY

# Postgres
docker compose up -d
# postgres → localhost:5432   (user/pass/db: cinatra)

# slicer
python3 -m venv slicer/.venv
slicer/.venv/bin/pip install -r slicer/requirements.txt
cp slicer/.env.example slicer/.env
# открой slicer/.env и заполни TL_API_KEY + те же S3_* что в корневом .env
```

Проверь, что всё живо:
```bash
curl -s http://127.0.0.1:3000/api/health   # {"ok":true,"db":true,"s3":true}
curl -s http://127.0.0.1:8000/api/health   # {"ok":true,"db":true,"s3":true,...}
```

> ⚠️ `.env` и `slicer/.env` уже в `.gitignore` — **не коммить их**.

---

## Запуск

Два терминала.

**T1 — лента (Node):**
```bash
cd /Users/z.aristarkhov/cinatra
npm start
# → http://127.0.0.1:3000
# → http://127.0.0.1:3000/upload.html  (форма загрузки)
```

**T2 — slicer-админка (Python):**
```bash
cd /Users/z.aristarkhov/cinatra
slicer/.venv/bin/python -m slicer.app
# → http://127.0.0.1:8000
```

Одной строкой в фоне:
```bash
(npm start &) ; (slicer/.venv/bin/python -m slicer.app &)
```
Остановить: `pkill -f "node server.js" ; pkill -f "slicer.app"`.

---

## Как пользоваться

### 0. Загрузить клип руками

http://127.0.0.1:3000/upload.html — выбрать файл, заполнить метаданные (movie / start / end / описание / tone), залить.

```
POST /api/clips    (multipart/form-data)
  file:     <mp4|webm|mov>
  metadata: {"movie":"…","start":0,"end":13,"description":"…","emotional_tone":"EXCITING",…}
        ↓
   Yandex S3:   cinatra-videos/<ts>_<rand>_<filename>
   Postgres:    INSERT INTO clips (...)
```

То же через curl:
```bash
curl -X POST http://127.0.0.1:3000/api/clips \
  -F "file=@/path/to/clip.mp4" \
  -F 'metadata={"movie":"Бригада","start":0,"end":13,"description":"intro","emotional_tone":"EXCITING","tiktok_appeal":"HIGH"}'
```

### 1. Нарезать фильм через TwelveLabs

1. Открой админку: http://127.0.0.1:8000
2. Введи название фильма.
3. Источник: **файл** (до 200 MB direct upload; больше — чанкинг ~180 MB с overlap 8 сек) или **URL** (публичная ссылка до 4 GB).
4. API key оставь пустым, если он уже в `slicer/.env`.
5. `segment_definitions` уже заполнен дефолтной схемой для TikTok-моментов.
6. **«Запустить пайплайн»** → в блоке «Задачи» появится запись с прогресс-баром и live-логами.

Этапы:
```
queued → chunking (только если >200 MB)
       → uploading → analyzing → cutting → done
```

После `done` нарезанные клипы лежат в Yandex-бакете, метаданные — в Postgres `clips` (с `manual=false`). Лента http://127.0.0.1:3000 подхватит автоматически.

### 2. Готовый короткий клип (без TwelveLabs)

Вторая карточка админки — **«Готовый клип · без TwelveLabs»**: кинуть файл, опционально проставить тон/тип/appeal/описание → уйдёт в S3 + строка в `clips` с `manual=true`, появится в ленте с тегом `#hand-picked`.

### 3. Смотреть ленту

http://127.0.0.1:3000

- Snap-scroll: scroll, ↑/↓, Space, J/K.
- M — мьют/анмьют.
- Tap по видео — play/pause.
- Share — share sheet на мобиле / copy на десктопе.
- ADMIN в шапке → открывает админку в новой вкладке.

---

## Конфигурация

**`./.env`** (фид-сервер):

| переменная | дефолт | что делает |
|---|---|---|
| `PORT` | `3000` | порт Node-сервера |
| `DATABASE_URL` | `postgres://cinatra:cinatra@localhost:5432/cinatra` | строка подключения к Postgres |
| `S3_ENDPOINT` | `https://storage.yandexcloud.net` | endpoint S3 |
| `S3_PUBLIC_URL` | `S3_ENDPOINT` | базовый URL для публичных ссылок (можно virtual-hosted: `https://<bucket>.storage.yandexcloud.net`) |
| `S3_REGION` | `ru-central1` | регион (для подписи) |
| `S3_BUCKET` | (обязательно) | имя бакета |
| `S3_ACCESS_KEY` | (обязательно) | static access key id |
| `S3_SECRET_KEY` | (обязательно) | static access key secret |

**`slicer/.env`** (slicer): те же `DATABASE_URL` + `S3_*` (должны совпадать с корневым `.env`) + TwelveLabs:

| переменная | дефолт | что делает |
|---|---|---|
| `TL_API_KEY` | (обязательно) | ключ TwelveLabs |
| `TL_GENERATE_MODEL` | `pegasus1.5` | модель Pegasus для analyze_async |
| `TL_API_BASE` | `https://api.twelvelabs.io/v1.3` | базовый URL API |
| `MIN_SEGMENT_DURATION` | `5` | мин. длина клипа (сек) |
| `MAX_SEGMENT_DURATION` | `60` | макс. длина клипа (сек) |
| `UPLOAD_LIMIT_MB` | `200` | порог direct-upload TwelveLabs |
| `CHUNK_TARGET_MB` | `180` | целевой размер куска при чанкинге |
| `CHUNK_OVERLAP_SEC` | `8` | перекрытие между соседними кусками |
| `CHUNK_DEDUP_IOU` | `0.4` | порог IoU для схлопывания дубликатов |

---

## Структура

```
cinatra/
├── README.md
├── docker-compose.yml        ← только postgres
├── db/init.sql               ← схема таблицы clips
├── .env.example
├── package.json              ← Express + pg + @aws-sdk/client-s3 + multer
├── server.js                 ← фид-сервер: GET /api/videos, POST /api/clips, GET /api/health
├── public/                   ← index.html, styles.css, app.js, upload.html, upload.js
└── slicer/
    ├── README.md
    ├── requirements.txt      ← + boto3, psycopg[binary]
    ├── .env.example
    ├── app.py                ← FastAPI: / (admin), /api/jobs, /api/manual-clip, /api/clips
    ├── pipeline.py           ← upload → analyze_async → cut → Yandex S3 + Postgres
    ├── storage.py            ← общий S3 + Postgres-слой
    ├── twelvelabs_client.py
    ├── chunker.py            ← ffmpeg split для >200 MB
    ├── cutter.py             ← ffmpeg cut по таймкодам
    ├── jobs.py               ← in-memory трекер с логами/прогрессом
    ├── config.py             ← env-vars + дефолтный segment_definitions
    ├── templates/admin.html
    └── static/admin.{css,js}
```

---

## Troubleshooting

**`missing env S3_BUCKET` / `S3_ACCESS_KEY` / `S3_SECRET_KEY`**
Не заполнен `.env` (для Node) или `slicer/.env` (для Python). Скопируй из `*.env.example` и впиши Yandex креды.

**`/api/health` → `s3:false`**
Бакет не существует, неверный ключ, или нет прав. Проверь имя бакета и роль `storage.editor` у сервисного аккаунта.

**Видео в ленте не играется (403)**
Объекты в бакете не public-read. Включи bucket policy с `s3:GetObject` для `*`, либо заливай с `ACL=public-read`.

**`/api/health` → `db:false`**
Postgres не поднят: `docker compose up -d postgres`.

**`Cannot find module 'express'`**
Не выполнен `npm install` в корне.

**`twelvelabs SDK not installed`**
Не активирован venv. Используй `slicer/.venv/bin/python` (полный путь).

**`ffmpeg not found in PATH`**
`brew install ffmpeg`.

**`finish_reason=length`**
JSON ответа TwelveLabs обрезан. Подними `max_tokens` или урежь `segment_definitions`.

**Пайплайн упал с `Asset not ready after 3600s`**
TwelveLabs тормозит. Повтори позже или подними `timeout` в `wait_asset()` / `_wait_and_parse()`.
