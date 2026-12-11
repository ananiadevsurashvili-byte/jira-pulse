# JiraPulse frontend — static pages only (nginx-unprivileged, port 8080).
# The backend is a separate Deployment; the ingress routes /api/ to it.
# Build context: repository root (docker build -f docker/frontend/Dockerfile .)
FROM nginxinc/nginx-unprivileged:stable-alpine

COPY docker/nginx.conf /etc/nginx/conf.d/default.conf

COPY index.html app.js styles.css conn-store.js relay-session.js /usr/share/nginx/html/
COPY admin/index.html /usr/share/nginx/html/admin/index.html
COPY csp/index.html /usr/share/nginx/html/csp/index.html
COPY csp/admin/index.html /usr/share/nginx/html/csp/admin/index.html
COPY logistics/index.html logistics/app.js logistics/styles.css /usr/share/nginx/html/logistics/
COPY logistics/admin/index.html logistics/admin/admin-app.js /usr/share/nginx/html/logistics/admin/
COPY claims/index.html claims/app.js claims/styles.css /usr/share/nginx/html/claims/
COPY claims/admin/index.html claims/admin/admin-app.js /usr/share/nginx/html/claims/admin/
COPY cx/index.html cx/app.js cx/styles.css /usr/share/nginx/html/cx/
COPY cx/admin/index.html cx/admin/admin-app.js /usr/share/nginx/html/cx/admin/
# old /fines/ bookmarks: the fines desk was renamed to claims (same Jira
# project FNS). Only lightweight redirect pages ship at /fines/.
COPY fines/index.html /usr/share/nginx/html/fines/index.html
COPY fines/admin/index.html /usr/share/nginx/html/fines/admin/index.html

EXPOSE 8080
