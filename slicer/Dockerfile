# cinatra slicer — FastAPI admin + TwelveLabs pipeline (needs ffmpeg)
FROM python:3.11-slim

# ffmpeg is required by chunker.py / cutter.py
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install Python deps first for better layer caching
COPY slicer/requirements.txt ./slicer/requirements.txt
RUN pip install --no-cache-dir -r slicer/requirements.txt

# App code (run as a package: `python -m slicer.app`)
COPY slicer ./slicer

ENV SLICER_HOST=0.0.0.0 \
    SLICER_PORT=8020

EXPOSE 8020
CMD ["python", "-m", "slicer.app"]
