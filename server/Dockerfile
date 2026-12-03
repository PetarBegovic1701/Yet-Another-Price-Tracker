# Image for the API and the backup service (same image, different command).
# Build context is the repository root, so the shared extension code in lib/ is available.

FROM node:24-alpine

# pg_dump must be the same major version as the postgres service (or newer).
RUN apk add --no-cache postgresql17-client rsync tzdata

WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY lib/ /app/lib/
# The web app and the extension UI files it reuses (served at / and /shared/).
COPY web/ /app/web/
COPY ui/chart.js ui/base.css /app/ui/
COPY server/src/ ./src/
COPY server/migrations/ ./migrations/

ENV NODE_ENV=production \
    PORT=8787 \
    SHOTS_DIR=/data/shots \
    BACKUP_DIR=/backups

RUN mkdir -p /data/shots /backups && chown -R node:node /data /backups
USER node

EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -qO- http://127.0.0.1:8787/api/health >/dev/null || exit 1

CMD ["node", "src/index.js"]
