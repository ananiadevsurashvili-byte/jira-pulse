# JiraPulse backend migration — Val Town → in-container (Kubernetes)

**Audience:** DevOps. Everything needed to review, deploy, verify and roll back
the backend migration is in this file. No assistance from the original author
or the AI agent is required.

**Why:** the backend ("relay") currently runs on Val Town, which has announced
end-of-life: code becomes read-only on **10 Dec 2026**, everything stops on
**10 Jan 2027**. Per the accepted plan, the backend moves INTO the existing
app container on the company Kubernetes — one container serves the static
pages AND the backend process (localhost only), fronted by the same nginx.

**Status of this branch:** code-complete, all tests green (CI job
`backend_tests`). **Nothing is deployed or changed in production by merging** —
your standard docker/helm pipeline deploys it, exactly like the frontend.

---

## 1. Architecture overview

```
BEFORE (until 10 Jan 2027)
  Browser ──► nginx (pages, company k8s)
          └─► BACKEND ON VAL TOWN (third-party, shutting down)
                  ├─ Jira REST (caucasusauto.atlassian.net) with server-side creds
                  └─ email: 3rd-party fallbacks (FormSubmit…)

AFTER (one container, same pod, same ingress)
  Browser ──► nginx in the container
                ├─ /            → static pages           (unchanged)
                └─ /api/        → 127.0.0.1:8787         (new, localhost only)
                                     │  cors-relay-node/server (Node ≥ 23.6, zero npm deps)
                                     ├─ Jira REST (same server-side creds)
                                     └─ email: notification@caucasusauto.com
                                        via smtp.gmail.com (SMTP_USER/SMTP_PASS env)
```

Benefits of this design: no third-party backend host at all, same-origin
requests (no relay domain in CSP `connect-src`), and login codes finally come
from your own mailbox. There are **no scheduled jobs, no cron** in the backend
— the whole backend is a request handler, integrated verbatim.

Storage: the process keeps its state as JSON files in a data directory
(`JP_DATA_DIR`). Mount it as a Kubernetes volume so state survives restarts.
File format is exactly the relay's blob API (atomic write = temp file +
rename); semantics equal to before (last-writer-wins, documented in §14).

## 2. What the backend does (Val Town dependency inventory)

Single HTTP entrypoint: `GET/POST /api/?cmd=<command>` with the same security
headers as today. Complete command list (all migrated 1:1):

| Command | Purpose | Auth |
|---|---|---|
| `ping` | liveness | none |
| `config:get` | publish config (read-only fields) | anonymous (public fields only) |
| `board` | aggregated board data from Jira | org session under enforcement |
| `desk` | desk/LOG issue list from Jira | org session under enforcement |
| `deskAttach` | issue attachment proxy | org session |
| `deskSla` | desk SLA summary | org session |
| `lgPing`, `lgStats` | logistics board probes/stats | org session under enforcement |
| `sla:get`, `sla:set` | SLA goals | read / admin (write) |
| `publish:set`, `publish:clear` | published-board config | admin (write) |
| `creds:set` | store Jira credentials server-side | admin (write) |
| `admin:rotate` | rotate the admin token | admin token |
| `mail:config`, `mail:status` | org mailbox sender config | admin |
| `auth:google` | Google OAuth sign-in (id_token verify) | public (rate-limited) |
| `auth:email-start`, `auth:email-verify` | email login codes | public (rate-limited) |
| `auth:whoami`, `auth:signout` | session info/revoke | session |
| `auth:enforce` | 3-state enforcement switch | admin |
| `desk:allow`, `desk:disallow` | published-board allowlist | admin (write) |

**Security features migrated verbatim** (the same source files run on Val
Town and in the container): session management (7-day sliding, 30-day cap,
sha256-hashed tokens), one-time email codes (10 min, 5 attempts), 3-state
enforcement flag that **fails closed**, two-tier rate limiting (in-process
buckets + a global budget keyed by client-IP identity taken from
`X-Forwarded-For`), strict allowlists, no client-side admin secrets, CSP
`script-src` without `unsafe-inline`.

**Server-side state (the ONLY files in the data dir):**

| File (JSON) | Content |
|---|---|
| `jirapulse_publish_v1.json` | published-board config + Jira credentials |
| `jirapulse_publish_admin_v1.json` | admin token |
| `jirapulse_sessions_v1.json` | active sessions |
| `jirapulse_email_codes_v1.json` | pending login codes |
| `jirapulse_enforce_sessions_v1.json` | enforcement flag (absent = enforced, fail-closed) |
| `jirapulse_sla_goals_v1.json`, `jirapulse_board_cache_v2.json`, `jirapulse_complexity_field_v1.json` | SLA goals, 15-min board cache, complexity field |
| `jirapulse_rl_global_v1.json` | global rate-limit budget |
| `jirapulse_lg_logins_v1/v2.json` | logistics login analytics |
| `jirapulse_mail_config_v1.json` | optional Gmail-REST sender config |

**Frontend references to Val Town that change at cutover (§9):** relay URL
constants in `app.js`, `logistics/app.js`, `fines/app.js`,
`logistics/admin/admin-app.js`, `fines/admin/admin-app.js`,
`csp/index.html`, `csp/admin/index.html`; CSP in `docker/nginx.conf`.

## 3. Container integration (one-time)

### 3.1 Add the backend process to the image

The backend needs Node ≥ 23.6 (native TypeScript type-stripping) and **no
npm packages at all**. Two integration styles — pick one:

**A. Same image, two processes (simplest):** ensure the base image has a Node
binary, then at container start:

```sh
node /app/cors-relay-node/server.ts &     # backend on 127.0.0.1:8787
nginx -g 'daemon off;'                    # frontend (existing entrypoint)
```

(Use the process manager you already run — supervisord/s6/concurrency script;
both processes share the container's lifecycle.)

**B. Helm env/args:** keep the current image for pages and add the node
command via the chart's command/args override.

Environment variables (or the standard Vault `.env`):

| Variable | Required | Value / meaning |
|---|---|---|
| `SMTP_USER` | yes | `notification@caucasusauto.com` (already validated) |
| `SMTP_PASS` | yes | Gmail app password — **rotate after cutover** (it passed through chat) |
| `EMAIL_FROM` | yes | `notification@caucasusauto.com` |
| `SMTP_HOST` | no | default `smtp.gmail.com` |
| `SMTP_PORT` | no | default `465` (implicit TLS); use `587` for STARTTLS |
| `JP_PORT` | no | default `8787` |
| `JP_BIND` | no | default `127.0.0.1` — **keep localhost**, nginx exposes it |
| `JP_DATA_DIR` | no | default `./jirapulse-data` — **mount a volume here** |
| `JP_SEED_ADMIN_TOKEN` | once | see 3.3 |

`.env.example` (repo root) mirrors these with placeholders; `.dev.vars*` files
stay Cloudflare-only and are unused in this path. No Cloudflare account, token
or DNS change is required for the migration at all.

### 3.2 Nginx location (add to docker/nginx.conf, inside every server block)

```nginx
# ── JiraPulse relay (backend) ──────────────────────────────────────────
location /api/ {
    proxy_pass http://127.0.0.1:8787/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    # rate limiting keys on the ORIGINAL client IP: the org ingress is the
    # trust boundary — it must REPLACE X-Forwarded-For with the real client
    # address. Passing it through verbatim keeps the relay's identity logic
    # exact; appending another hop would merge all users into one bucket.
    proxy_set_header X-Forwarded-For $http_x_forwarded_for;
    proxy_set_header X-Real-IP $http_x_real_ip;
    proxy_pass_request_headers on;
    proxy_read_timeout 120s;        # Jira aggregates can take a while
    proxy_send_timeout 30s;
}
```

### 3.3 One-time state bootstrap

On first start the data directory is empty. Then:

1. **Admin token** — set `JP_SEED_ADMIN_TOKEN=<64-hex-token>` for the **first**
   boot only (the process writes it once if absent, then ignores it). Generate
   with `openssl rand -hex 32`. After the first login you can rotate via
   `?cmd=admin:rotate` as usual. Forgotten later? Delete the volume key file
   and seed again.
2. **Jira credentials + publish config** — after sign-in, run `?cmd=creds:set`
   and `?cmd=publish:set` / `?cmd=desk:allow` once (same as the Val Town first
   setup).
3. Enforcement self-heals: an absent policy record means **enforced**
   (fail-closed) — no action needed, which is also exactly the current live
   setting.

## 4. Permissions needed from anyone

**None beyond your normal image build/deploy.** No Cloudflare token, no third
party. (The `cors-relay-cf/` folder in the repo is a ready Cloudflare Workers
fallback — appendix A — and is NOT needed for this path.)

## 5. Environment variables and secrets

See the table in 3.1. Secrets flow through your existing Vault `.env`
pipeline (`PROD_VAULT_PATH`/`TEST_VAULT_PATH` already in the shared template);
`SMTP_PASS` must NOT appear in the repo anywhere.

## 6. Local development

```bash
cd cors-relay-node
JP_PORT=8787 SMTP_USER=notification@caucasusauto.com \
SMTP_PASS=<app-password> EMAIL_FROM=notification@caucasusauto.com \
node server.ts
curl 'http://127.0.0.1:8787/?cmd=ping'        # {"ok":true,...}
```

## 7. GitLab CI/CD

`backend_tests` (added): runs the full offline suite on every push/MR —
`node _tests/run-all.ts`, zero npm dependencies, includes a REAL runtime smoke
of the container boundary (the actual handler with file-backed storage: ping,
fail-closed denial, CORS preflight, blob round-trip, email fallback).
Frontend build/deploy jobs are untouched.

## 8. Email configuration

Login codes go through a priority chain in `cors-relay-node/email.ts`:

1. **Gmail REST** — optional, admin `?cmd=mail:config`; not needed for go-live.
2. **SMTP submission** (`smtp.gmail.com`) — primary; from
   `notification@caucasusauto.com`; validated live 1 Dec 2026 (test mail
   delivered, DKIM-signed by Google Workspace). Port 465 by default, or set
   `SMTP_PORT=587` for STARTTLS. **No DNS/SPF/DKIM changes needed.**
3. **FormSubmit** — third-party last resort, kept as fallback only.

Rotate the Gmail app password after cutover and update the env.

## 9. Frontend cutover (after the container deploy is verified)

1. Deploy the container with the backend + `location /api/` (test env first).
2. Verify: `https://jirapulse-test.caucasusauto.com/api/?cmd=ping` → ok.
3. Change the relay constants to same-origin in
   `app.js` (OWN_RELAY/PUB_RELAY), `logistics/app.js`, `fines/app.js`,
   `logistics/admin/admin-app.js`, `fines/admin/admin-app.js`,
   `csp/index.html`, `csp/admin/index.html`:
   replace `https://gensweaty--65df49bca6d911f19f231607ee4eb77e.web.val.run/`
   with `/api/`.
4. CSP (`docker/nginx.conf` + csp pages): remove the Val Town host from
   `connect-src` (same-origin `/api` needs nothing) — keep Jira hosts.
5. Push `test` → verify sign-in end-to-end (code arrives from
   `notification@caucasusauto.com`), then merge to `main` → play
   `deploy_production` as usual.
6. The Val Town val keeps running until 10 Jan 2027 as the safety net (§11).

## 10. Testing and verification

**Verified offline / in CI (no external calls):**
- Full suite: **13 test groups** (`node _tests/run-all.ts`, Node ≥ 23.6):
  endpoint behavior, auth flows, enforcement fail-closed, trusted-IP rate
  limiting, email chain, CSP rules, cross-module import safety.
- **Container boundary smoke (real handler, no mocks):** `ping` 200; fresh
  store denies anonymous `board` (401, fail-closed); CORS preflight; blob
  round-trip incl. malformed-file recovery; unconfigured email falls back to
  FormSubmit exactly once and carries the code text.
- `node --check` on all shipped frontend bundles.

**Requires the deployed container (checklist):**

```bash
BASE='https://jirapulse-test.caucasusauto.com/api'
curl -s  "$BASE/?cmd=ping"                      # {"ok":true,...}
curl -si "$BASE/?cmd=board&bid=1&mode=light&domain=caucasusauto.atlassian.net" | head -1   # 401
curl -s  "$BASE/?cmd=auth:email-start" -H 'Content-Type: application/json' \
      -d '{"email":"anania.devsurashvili@caucasusauto.com"}'    # code email from notification@
curl -si "$BASE/?cmd=auth:whoami" -H 'x-jp-session: <token>'    # 200
```

Because `/api` is same-origin, also verify the cutover frontend end-to-end
(sign-in → board loads → sign-out → replay denied).

## 11. Rollback

- **Frontend-level** (instant, most likely scenario): revert the relay
  constants/CSP commit — the frontend points back at the Val Town val, which
  lives until 10 Jan 2027 and holds its own state. Users may need to sign in
  again (sessions don't cross hosts).
- **Container-level:** remove the `/api/` location and the node process; the
  pages keep serving as before. State (data dir volume) is preserved.
- Data written in the container is NOT mirrored to Val Town; after a rollback,
  re-enter changed publish config/creds on the val if needed.

## 12. Costs and limits

- Runs inside the container/pod you already pay for; one Node process is a
  few MB RSS. No new vendor, no egress, no token.
- State volume: KB-scale (a few JSON files), negligible.

## 13. Security review notes (migrated verbatim, already live-verified)

- Sessions: random 256-bit tokens, sha256 at rest, sliding expiry + hard cap,
  revocation on sign-out, admin role derived server-side only.
- Login codes: SHA-256-hashed, single-use, 10 min, 5 attempts, resend cooldown.
- Enforcement: 3-state flag, absent/unknown = enforced (fail-closed).
- Rate limiting: per-process buckets + global file-backed budget for
  write/auth scopes; identity from the trusted forwarded-IP chain; global
  budget fails open on storage errors (same documented trade-off as before).
- CORS origin allowlist unchanged (test + prod + Pages); CSP without
  `unsafe-inline`; no inline scripts.
- Secrets only in env/Vault/helm; admin token only in the data dir; nothing
  secret in the repo or browser bundles.

## 14. Differences vs the Val Town deployment

| Difference | Impact |
|---|---|
| In-process file store (not Val Town blob) | same API; single-pod consistent; make `JP_DATA_DIR` a mounted volume |
| Same-origin `/api/` | no relay host in CSP; CORS allowlist still enforced for cross-origin callers (Pages) |
| Fresh state on first boot | seed admin token (3.3), re-enter creds/publish config; enforcement self-heals ON |
| SMTP from a Node process | org mailbox codes (replaces 3rd-party fallbacks); SMTP deadline 30 s + FormSubmit fallback |
| Val Town val kept as safety net | unchanged until 10 Jan 2027; delete only after cutover is confirmed |

## Appendix A — Cloudflare Workers fallback (prepared, optional)

The same backend is ALSO packaged as a Cloudflare Worker (`cors-relay-cf/`,
wrangler config, KV adapter) from the earlier migration plan. If the container
path is ever blocked by infrastructure questions, DEPLOYMENT.md's previous
revision (commit `f6ad692`) documents the complete CF deployment. The CF copy
is kept in sync by the test suite (`CF migration` test group) and can be
deployed with `npx wrangler deploy` from `cors-relay-cf/` at any time.
