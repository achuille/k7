FROM python:3.14-slim-bookworm AS python
FROM node:24-bookworm-slim AS runtime
COPY --from=python /usr/local/ /usr/local/
COPY provider/requirements.txt /opt/k7-requirements.txt
ENV NODE_ENV=production PATH="/opt/k7-venv/bin:${PATH}"
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl libopus0 libexpat1 libsqlite3-0 libffi8 libbz2-1.0 liblzma5 && rm -rf /var/lib/apt/lists/* \
 && python3 -m venv /opt/k7-venv && pip install --no-cache-dir --only-binary=:all: -r /opt/k7-requirements.txt
WORKDIR /app

FROM runtime AS build
COPY package*.json ./
COPY src/install-voice-clock.js ./src/
RUN npm ci --include=dev
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts \
 && find node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -delete \
 && find node_modules/@evan/opus/node -name '*.node' ! -name 'x64-linux.node' -delete

FROM runtime
COPY provider ./provider
RUN cd provider && python -B -c "import worker, yt_dlp, ytmusicapi" && node -v
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
CMD ["node","--dns-result-order=ipv6first","--network-family-autoselection-attempt-timeout=30","dist/ha.js"]
