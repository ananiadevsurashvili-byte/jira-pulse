FROM nginxinc/nginx-unprivileged:stable-alpine

# ── JiraPulse: one container = static pages (nginx) + backend relay (Node) ──
# The Node relay (cors-relay-node/, zero npm deps) runs only on 127.0.0.1
# inside the container; nginx exposes the pages on 8080 and proxies /api/.
# State lives in JP_DATA_DIR (default /data/jirapulse) — mounted as a
# Kubernetes volume by deploy/helm/values.yaml (uid 101 owns it).

USER root
RUN apk add --no-cache nodejs
USER 101

COPY docker/nginx.conf /etc/nginx/conf.d/default.conf

COPY index.html app.js styles.css conn-store.js relay-session.js /usr/share/nginx/html/
COPY admin/index.html /usr/share/nginx/html/admin/index.html
COPY csp/index.html /usr/share/nginx/html/csp/index.html
COPY csp/admin/index.html /usr/share/nginx/html/csp/admin/index.html
COPY logistics/index.html logistics/app.js logistics/styles.css /usr/share/nginx/html/logistics/
COPY logistics/admin/index.html logistics/admin/admin-app.js /usr/share/nginx/html/logistics/admin/
COPY fines/index.html fines/app.js fines/styles.css /usr/share/nginx/html/fines/
COPY fines/admin/index.html fines/admin/admin-app.js /usr/share/nginx/html/fines/admin/

# backend relay (source of truth: cors-relay/, host adapters inside cors-relay-node/)
COPY cors-relay-node /app/cors-relay-node
COPY docker/start-relay.sh /app/start-relay.sh
# read-only code is enough; circle back to the non-root user for runtime
USER 101

ENV JP_PORT=8787 \
    JP_BIND=127.0.0.1 \
    JP_DATA_DIR=/data/jirapulse

EXPOSE 8080

CMD ["/bin/sh", "/app/start-relay.sh"]
