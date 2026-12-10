# ──────────────────────────────────────────────────────────────────────────────
# raiz-relayer — imagen de producción (Docker Compose, Fly.io o cualquier runtime
# de contenedores).
#
# Sin directiva `# syntax=`: no hace falta ningún frontend de BuildKit traído por
# tag (que podría cambiar sin que cambie este archivo). Todo lo de aquí es
# sintaxis clásica; si algún día hace falta (RUN --mount, heredocs, COPY --link),
# la directiva va fijada por digest.
#
# Dos etapas: `build` compila TypeScript con las devDependencies; `runtime` solo
# lleva las dependencias de producción, dist/ y config/.
# No hay secretos aquí ni en la imagen: RELAYER_SIGNER_SECRET (o RELAYER_ADMIN_SECRET,
# su nombre hasta la 0.4.0) llega SIEMPRE por variable de entorno en tiempo de ejecución.
# `npm ci` corre con --ignore-scripts en las dos etapas: ningún paquete ejecuta
# código propio al instalarse. Ninguna dependencia de producción lo necesita.
# ──────────────────────────────────────────────────────────────────────────────

# La imagen base va fijada por digest (el índice multi-arquitectura de Docker Hub):
# el tag es solo para leerla; lo que manda es el sha256. Dependabot propone las
# actualizaciones. Si cambia la versión de Node, cambiar también .nvmrc.

# ── Etapa 1: build ────────────────────────────────────────────────────────────
FROM node:24.23.0-alpine3.25@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54 AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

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
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY --from=build /app/dist ./dist
# deployments.testnet.json: IDs de contratos + G… pública del admin (no es secreto).
# vectors/errors.json: los errores de los contratos de v2. src/errorVectors.ts lo
# busca en ../config desde dist/ y comprueba su SHA-256: sin él, un despliegue de
# esquema 2 no arranca.
COPY config ./config
COPY LICENSE NOTICE ./

# Nunca root. La imagen oficial trae el usuario `node` (uid 1000).
# El código queda con dueño root y solo lectura para `node`: el proceso no puede
# reescribirse a sí mismo, tampoco donde la raíz no se monte de solo lectura.
# Lo único que escribe es la base de datos (SQLite), en /data: ahí se monta un
# volumen, que hereda este dueño. Tiene que ser un sistema de archivos local; el
# modo WAL no funciona sobre NFS.
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]

EXPOSE 8080

# Liveness: /v1/live no toca la red (200 mientras el proceso responda). NO usar
# /v1/health: da 503 cuando cae Stellar y el runtime reiniciaría un relayer sano.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/v1/live || exit 1

# Etiquetas OCI. Van al final para que cambiar de commit no invalide las capas de
# arriba. La revisión y la versión las pasa quien construye:
#   docker build --build-arg REVISION="$(git rev-parse HEAD)" \
#     --build-arg VERSION="$(node -p "require('./package.json').version")" .
# Sin ellas la imagen dice que no lo sabe, en vez de afirmar algo que nadie comprobó.
ARG SOURCE=https://github.com/JuanWimmin/raiz-relayer
ARG REVISION=unknown
ARG VERSION=0.0.0-unknown
LABEL org.opencontainers.image.title="raiz-relayer" \
      org.opencontainers.image.description="Relayer de RAÍZ para Stellar testnet. Solo testnet, sin auditoría de seguridad, no apto para dinero real." \
      org.opencontainers.image.source="${SOURCE}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.licenses="Apache-2.0"

# El servidor no migra por su cuenta: antes de arrancarlo por primera vez (y en cada
# actualización que traiga migraciones) se corre, con el mismo volumen:
#   docker run --rm -v <volumen>:/data <imagen> node dist/cli.js migrate
# compose.yaml lo hace solo, con el servicio `migrate`.
CMD ["node", "dist/index.js"]
