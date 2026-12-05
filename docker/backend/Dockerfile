# JiraPulse backend (relay) — separate Deployment behind the same ingress host
# at /api/. Node >= 23.6 runs the TypeScript sources natively (type stripping);
# the backend has ZERO npm dependencies, so there is no install step.
# Build context: repository root (docker build -f docker/backend/Dockerfile .)
FROM node:24-alpine

ENV NODE_ENV=production \
    JP_BIND=0.0.0.0 \
    JP_PORT=8787 \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning

WORKDIR /app
COPY cors-relay-node/*.ts ./

# non-root (uid/gid 1000 "node" from the base image); sources stay root-owned
USER node
EXPOSE 8787
STOPSIGNAL SIGTERM
CMD ["node", "server.ts"]
