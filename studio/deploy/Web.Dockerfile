FROM node:24-bookworm-slim AS node
FROM python:3.12-slim-bookworm AS runtime
WORKDIR /app/studio
COPY --from=node /usr/local/bin/node /usr/local/bin/node
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libgomp1 libatomic1 \
    && rm -rf /var/lib/apt/lists/* \
    && node --version && ffmpeg -version \
    && useradd --uid 1000 --create-home studio \
    && install -d -o studio -g studio -m 700 /data
ENV PYTHONDONTWRITEBYTECODE=1 CINATRA_MODELS=/app/models
COPY requirements.txt ./
RUN python -m pip install --no-cache-dir -r requirements.txt
FROM runtime
RUN --mount=type=bind,source=analyze.py,target=/app/studio/analyze.py \
    --mount=type=bind,source=requirements-speech.txt,target=/app/studio/requirements-speech.txt \
    python -m pip install --no-cache-dir -r requirements-speech.txt \
    && python analyze.py --download-models --prepare-topic-cache \
    && chmod -R a+rX /app/models
ARG WITH_SCENE_SEARCH=1
ENV CINATRA_QUERY_MODEL=/app/models/query
RUN --mount=type=bind,source=semantic.py,target=/app/studio/semantic.py \
    if [ "$WITH_SCENE_SEARCH" = "1" ]; then python semantic.py --download && chmod -R a+rX /app/models/query; fi
# The adjacent Dockerfile.dockerignore whitelists API, smoke test and UI files.
COPY --chown=studio:studio . ./
USER studio
CMD ["node", "server.mjs"]
