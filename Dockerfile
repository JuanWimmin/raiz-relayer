# syntax=docker/dockerfile:1
# ──────────────────────────────────────────────────────────────────────────────
# raiz-relayer — imagen de producción (Fly.io / cualquier runtime Docker).
#
# Multi-stage: la etapa `build` compila TypeScript con las devDependencies; la
# etapa `runtime` solo lleva dependencias de producción, dist/ y config/.
# No hay secretos aquí ni en la imagen: RELAYER_ADMIN_SECRET llega SIEMPRE por
# variable de entorno en tiempo de ejecución.
# ──────────────────────────────────────────────────────────────────────────────

# La imagen base va fijada por digest (el índice multi-arquitectura de Docker Hub):
# el tag es solo para leerla; lo que manda es el sha256. Dependabot propone las
# actualizaciones. Si cambia la versión de Node, cambiar también .nvmrc.

# ── Etapa 1: build ────────────────────────────────────────────────────────────
FROM node:24.23.0-alpine3.25@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54 AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ── Etapa 2: runtime ──────────────────────────────────────────────────────────
FROM node:24.23.0-alpine3.25@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54 AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=8080 \
    DATABASE_PATH=/data/relayer.db

# Solo dependencias de producción (sin tsx, vitest, typescript…).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist
# deployments.testnet.json: IDs de contratos + G… pública del admin (no es secreto).
COPY config ./config

# Nunca root. La imagen oficial trae el usuario `node` (uid 1000).
# La base de datos (SQLite) vive en /data: ahí se monta un volumen, que hereda este
# dueño. Tiene que ser un sistema de archivos local; el modo WAL no funciona sobre NFS.
RUN mkdir -p /data && chown -R node:node /app /data
USER node
VOLUME ["/data"]

EXPOSE 8080

# Liveness: /v1/live no toca la red (200 mientras el proceso responda). NO usar
# /v1/health: da 503 cuando cae Stellar y el runtime reiniciaría un relayer sano.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/v1/live || exit 1

# El servidor no migra por su cuenta: antes de arrancarlo por primera vez (y en cada
# actualización que traiga migraciones) se corre, con el mismo volumen:
#   docker run --rm -v <volumen>:/data <imagen> node dist/cli.js migrate
CMD ["node", "dist/index.js"]
