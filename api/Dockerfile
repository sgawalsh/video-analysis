FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS base

RUN apk update && apk upgrade --no-cache
RUN npm install -g npm@latest

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ---------- Runtime ----------
FROM gcr.io/distroless/nodejs24:latest AS runtime

WORKDIR /app

# copy production node_modules
COPY --from=base /app/node_modules ./node_modules

# copy application source
COPY src ./src
COPY migrations ./migrations
COPY package.json ./

USER nonroot
CMD ["src/server.js"]

# ---------- Migration Image ----------
FROM base AS migrate
WORKDIR /app

COPY --from=base /app/node_modules ./node_modules
COPY src ./src
COPY migrations ./migrations
COPY package.json ./

CMD ["node", "migrations/cli.js"]