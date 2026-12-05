# Base image: node:24-alpine through the ArvanCloud Docker Hub mirror, because Docker Hub refuses
# the CI runner (403). Pinned by digest, so the mirror cannot serve different content; the digest is
# the official image index (same as export-back). To upgrade Node, replace the digest.
ARG NODE_IMAGE=docker.arvancloud.ir/node:24-alpine@sha256:a34ab6d7f6f4813f4d0c5469d74685604b962fbdbf5793a7bc7b4998ecb867c8

# Ahanportal API (NestJS). Migrations in drizzle/ run on startup; uploaded files
# live in /app/uploads (mount a volume there). All settings come from environment
# variables (see docker-compose.yml next to the frontend and backend folders).

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM ${NODE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# Read at startup by the migrator (process.cwd()/drizzle)
COPY --from=build /app/drizzle ./drizzle
# One-off tools: npm run import:ahanonline, slugs:rebuild
COPY --from=build /app/scripts ./scripts
RUN mkdir -p uploads && chown node:node uploads
USER node
EXPOSE 4010
CMD ["node", "dist/main"]
