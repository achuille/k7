FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production PATH="/opt/k7-venv/bin:${PATH}"
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl python3-venv libopus0 && rm -rf /var/lib/apt/lists/* \
 && python3 -m venv /opt/k7-venv && pip install --no-cache-dir 'yt-dlp[default]==2026.12.12'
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
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
CMD ["node","--dns-result-order=ipv6first","--network-family-autoselection-attempt-timeout=30","dist/ha.js"]
