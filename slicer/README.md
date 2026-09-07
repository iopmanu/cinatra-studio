# cinatra · slicer

Python-сервис с админкой: через TwelveLabs вытаскивает интересные моменты из фильма, нарезает их ffmpeg-ом и кладёт в общий **Yandex Object Storage** + Postgres-таблицу `clips`, откуда их подхватывает фид-сервер.

## Что делает пайплайн

1. Принимает фильм через админку — файлом (до 200 MB direct upload) или URL (до 4 GB).
2. Загружает в TwelveLabs (`assets.create` → ждёт `ready`). Большие файлы режутся ffmpeg-ом на куски ~180 MB с overlap 8 сек, индексируются по очереди, сегменты склеиваются по IoU.
3. Шлёт `segment_definitions` в `analyze_async.tasks` → получает список сегментов с таймкодами и пользовательскими полями (`emotional_tone`, `tiktok_appeal`, `description`, …).
4. Локально режет фильм через `ffmpeg` по таймкодам в `tempfile`, заливает `.mp4` в S3-бакет, пишет строку в `clips`.
5. Лента (`server.js`) видит новые записи в `clips` и отдаёт их браузеру.

## Установка

```bash
cd slicer
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

cp .env.example .env
# впиши TL_API_KEY=...
# впиши S3_BUCKET / S3_ACCESS_KEY / S3_SECRET_KEY (те же, что в корневом .env)
```

Нужен `ffmpeg` в `PATH` (`brew install ffmpeg`).

## Запуск

```bash
# из корня cinatra/
slicer/.venv/bin/python -m slicer.app
# админка → http://127.0.0.1:8000
# фид    → http://127.0.0.1:3000  (запускается отдельно: `npm start`)
```

## Замечания по TwelveLabs API

Endpoint для `segment_definitions` в SDK на момент написания не везде доступен одинаково — `slicer/twelvelabs_client.py` перебирает три варианта пути (`/segments`, `/analyze/segments`, `/analyze`). Если ни один не подошёл, поправь константу `ANALYZE_PATHS` под актуальный путь твоего API.

Загрузка/индексация — через официальный SDK (`twelvelabs` Python package).

## Структура

```
slicer/
├── app.py                 ── FastAPI: HTML админка + REST API
├── pipeline.py            ── оркестрация (upload → index → analyze → cut → S3+Postgres)
├── storage.py             ── boto3 + psycopg-обёртки (та же таблица clips, что у Node)
├── twelvelabs_client.py   ── обёртка SDK + REST для segments
├── chunker.py             ── ffmpeg split для >200 MB
├── cutter.py              ── ffmpeg cut по таймкодам
├── jobs.py                ── in-memory трекер задач
├── config.py              ── env vars + дефолтный segment_definitions
├── templates/admin.html
├── static/admin.{css,js}
└── uploads/               ── временное хранилище source-файлов (удаляются после `done`)
```
