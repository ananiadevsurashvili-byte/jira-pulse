# JiraPulse backend migration — Val Town → Cloudflare Workers

**Audience:** DevOps. Everything needed to review, deploy, verify and roll back
the backend migration is in this file. No assistance from the original author
or the AI agent is required.

**Why:** the backend ("relay") currently runs on Val Town, which has announced
end-of-life: code becomes read-only on **10 Dec 2026**, everything stops on
**10 Jan 2027**. This migration moves the whole backend to Cloudflare Workers.

**Status of this branch:** code-complete, tests green. **Not deployed** — the
Cloudflare deploy step is a manual CI job (see §7) and requires no changes to
any existing production infrastructure.

---

## 1. Architecture overview

```
BEFORE (until 10 Jan 2027)
  Browser ──► static pages (company k8s + GitHub Pages)
          └─► backend on Val Town  (https://gensweaty--65df49bca6d911f19f231607ee4eb77e.web.val.run)
                  ├─ Jira REST (caucasusauto.atlassian.net) with server-side creds
                  └─ email: Val Town platform mail → FormSubmit fallback

AFTER
  Browser ──► static pages (UNCHANGED)
          └─► backend on Cloudflare Workers (jirapulse-relay.<subdomain>.workers.dev
                                          or jirapulse-relay.caucasusauto.com, §9)
                  ├─ Jira REST (same server-side creds, stored in KV)
                  └─ email: SMTP via smtp.gmail.com:587 from notification@caucasusauto.com
                            (optional Gmail REST path, §8)
```

The frontend is static and untouched in its behavior; only the relay URL and
one CSP directive change at cutover (§9). The worker is a pure fetch handler:
**there are no scheduled jobs, no cron, no queues** in the current backend, so
none had to be migrated. Email-code delivery is done inline within the
login-code request (with a hard deadline), so no background workers exist.

## 2. What the backend does (Val Town dependency inventory)

Single HTTP entrypoint: `GET/POST /?cmd=<command>` with CORS + security
headers. Complete command list (all migrated 1:1):

| Command | Purpose | Auth |
|---|---|---|
| `ping` | liveness | none |
| `config:get` | publish config (read-only fields) | anonymous (public fields only) |
| `board` | aggregated board data from Jira | org session under enforcement |
| `desk` | desk/LOG issue list from Jira | org session under enforcement |
| `deskAttach` | issue attachment proxy | org session |
| `deskSla` | desk SLA summary | org session |
| `lgPing`, `lgStats` | logistics board probes/stats | org session under enforcement |
| `sla:get`, `sla:set` | SLA goals | read / admin session+token (write) |
| `publish:set`, `publish:clear` | published-board config | admin session+token (write) |
| `creds:set` | store Jira credentials server-side | admin session+token (write) |
| `admin:rotate` | rotate the admin token | admin token (write) |
| `mail:config`, `mail:status` | org mailbox sender config | admin session or token |
| `auth:google` | Google OAuth sign-in (id_token verify) | public (rate-limited) |
| `auth:email-start`, `auth:email-verify` | email login codes | public (rate-limited) |
| `auth:whoami`, `auth:signout` | session info/revoke | session |
| `auth:enforce` | 3-state enforcement switch | admin session or token |
| `desk:allow`, `desk:disallow` | published-board allowlist | admin session+token (write) |

**Security features migrated verbatim** (same code files): session
management (7-day sliding, 30-day cap, sha256-hashed tokens), one-time email
codes (10 min, 5 attempts), 3-state enforcement flag that **fails closed**,
two-tier rate limiting (per-isolate + global budget keyed by trusted
client-IP identity that skips Cloudflare/edge hops), strict allowlists, no
client-side admin secrets, CSP `script-src` without `unsafe-inline`.

**Server-side storage (the ONLY state):** Workers KV namespace `JP_KV`, keys:

| Key | Content |
|---|---|
| `jirapulse_publish_v1` | published-board config + Jira credentials |
| `jirapulse_publish_admin_v1` | admin token (plain string JSON) |
| `jirapulse_sessions_v1` | active sessions |
| `jirapulse_email_codes_v1` | pending login codes |
| `jirapulse_enforce_sessions_v1` | enforcement flag (missing record = enforced, fail-closed) |
| `jirapulse_sla_goals_v1`, `jirapulse_board_cache_v2`, `jirapulse_complexity_field_v1` | SLA goals, 15-min board cache, complexity field |
| `jirapulse_rl_global_v1` | global rate-limit budget (Tier 2) |
| `jirapulse_lg_logins_v1`, `jirapulse_lg_logins_v2` | logistics login analytics |
| `jirapulse_mail_config_v1` | optional Gmail-REST sender config (§8) |

**Why KV (not D1/R2):** the workload is read-heavy, tiny, key-shaped and has
no query needs; the same shape was already the Val Town blob API. KV's
eventual consistency only affects cross-PoP session revocation latency
(≤ ~60 s). Concurrency is last-writer-wins read-modify-write, identical to
the current behavior and acceptable at this scale (also documented in the
security notes, §13).

**Frontend references to Val Town that must change at cutover (§9):**
`app.js`, `logistics/app.js`, `fines/app.js`, `logistics/admin/admin-app.js`,
`fines/admin/admin-app.js`, `csp/index.html`, `csp/admin/index.html`
(relay URL constants), `docker/nginx.conf` (CSP `connect-src`).

## 3. Cloudflare resources to create (one-time)

From the org's **existing** Cloudflare account (the one serving
caucasusauto.com):

```bash
cd cors-relay-cf
npm ci                          # installs wrangler 4 (devDependency)
npx wrangler login              # or use CLOUDFLARE_API_TOKEN (§7)
npx wrangler kv namespace create JP_KV
# → copy the printed namespace id into wrangler.jsonc → kv_namespaces[0].id
```

Secrets (Worker secrets, never in the repo):

```bash
npx wrangler secret put SMTP_USER    # notification@caucasusauto.com
npx wrangler secret put SMTP_PASS    # Gmail app password (validated 1 Dec 2026)
npx wrangler secret put EMAIL_FROM   # notification@caucasusauto.com
```

Admin token seeding (empty KV = no admin access):

```bash
npx wrangler kv key put "jirapulse_publish_admin_v1" '"<64-hex-admin-token>"' \
  --binding JP_KV --remote
# NOTE the JSON quotes around the value — the key stores a JSON string
```

Optional — publish a stable custom domain (recommended, avoids depending on
the account workers.dev subdomain):

```bash
# with Zone Workers Routes edit permission, or via Dashboard → Workers → jirapulse-relay → Settings → Domains & Routes
npx wrangler deploy --routes "jirapulse-relay.caucasusauto.com/*"
```

`wrangler.jsonc` is already committed (worker name `jirapulse-relay`,
compatibility date 2026-11-01, `JP_KV` binding, `SMTP_USER`/`EMAIL_FROM`
as plain vars — put the same values in secrets if you prefer secrets only).

## 4. Required Cloudflare permissions (least privilege)

| Permission | Why |
|---|---|
| Account → **Workers Scripts: Edit** | create/upload the worker |
| Account → **Workers KV Storage: Edit** | create the KV namespace, seed the admin token |
| Account → **Account Settings: Read** | resolve account id during deploys |
| Zone → Workers Routes: Edit | **only** if publishing the custom domain route (§3, optional) |

A token with the first three is exactly what the CI deploy job needs.

## 5. Environment variables and secrets

| Name | Kind | Value | Notes |
|---|---|---|---|
| `SMTP_USER` | wrangler var or secret | `notification@caucasusauto.com` | sender mailbox (already validated) |
| `SMTP_PASS` | **secret** | Gmail app password | store via `wrangler secret put`; rotate after cutover (it passed through chat) |
| `EMAIL_FROM` | wrangler var or secret | `notification@caucasusauto.com` | From: header |
| `JP_KV` | KV binding | namespace id in wrangler.jsonc | all state |
| `CLOUDFLARE_ACCOUNT_ID` | GitLab protected variable | account id | read by wrangler in CI |
| `CLOUDFLARE_API_TOKEN` | GitLab protected **masked** variable | API token | read by wrangler in CI |
| — | — | — | no backend code reads any other environment variables; there are none on Val Town either |

`.env.example` (repo root) is a placeholder template only; `.dev.vars.example`
(cors-relay-cf/) is the local-development equivalent. Real `.env` / `.dev.vars`
files are git-ignored.

## 6. Local development

```bash
cd cors-relay-cf
cp .dev.vars.example .dev.vars   # fill in SMTP_PASS
npm ci
npm run dev                      # wrangler dev → http://localhost:8787
curl 'http://localhost:8787/?cmd=ping'
```

## 7. GitLab CI/CD

Added to `.gitlab-ci.yml` (does not touch the docker/helm frontend flow):

- **`backend_tests`** (stage `build`): runs the full offline test suite
  (`node _tests/run-all.ts`, zero npm deps) on every push and MR.
- **`cf_deploy`** (stage `deploy`): **manual**, only on the default branch,
  only when the protected variable `CLOUDFLARE_API_TOKEN` exists. Runs
  `npm ci && npx wrangler deploy`.

DevOps one-time setup:
1. Repo → **Settings → CI/CD → Variables** → add `CLOUDFLARE_ACCOUNT_ID`
   and `CLOUDFLARE_API_TOKEN`, both **Protected** (optionally Masked for the
   token; Account IDs are not maskable).
2. Fill `kv_namespaces[0].id` in `cors-relay-cf/wrangler.jsonc` (from §3).
3. Merge the MR. The pipeline on the default branch shows `cf_deploy` as a
   manual play button (**production deployment requires manual approval**).

Deploy from a workstation instead: `npx wrangler deploy` in `cors-relay-cf/`.

## 8. Email configuration

Login codes are sent through a priority chain in
`cors-relay-cf/email.ts` → `gmail-rest.ts`:

1. **SMTP submission to the org mailbox** (`smtp.gmail.com:587`, STARTTLS,
   AUTH LOGIN) — needs only the three secrets. **Validated live 1 Dec 2026**
   (test mail delivered from `notification@caucasusauto.com`, DKIM-signed by
   Google Workspace). Works immediately after cutover, no DNS changes.
2. **Gmail REST API** — used only if an admin stores an OAuth config via
   `?cmd=mail:config` (server-side KV; useful if SMTP ever gets blocked).
   Optional, not needed for go-live.
3. **FormSubmit fallback** — third-party form service, kept as the last
   resort only (it is the flaky path being replaced).

DNS/Deliverability: `notification@caucasusauto.com` is a live Google
Workspace mailbox; sending through Google's own submission host requires no
SPF/DKIM changes. **Rotate the Gmail app password after cutover** and update
the secret (`npx wrangler secret put SMTP_PASS`).

## 9. Frontend cutover (after the worker is verified)

One coordinated change, suggested order:

1. Deploy + verify the worker (§3, §10). Note its URL.
2. Replace the relay URL in these files (constant
   `https://gensweaty--65df49bca6d911f19f231607ee4eb77e.web.val.run…`):
   `app.js` (OWN_RELAY + PUB_RELAY), `logistics/app.js`, `fines/app.js`,
   `logistics/admin/admin-app.js`, `fines/admin/admin-app.js`,
   `csp/index.html`, `csp/admin/index.html`.
3. Update CSP `connect-src`: `docker/nginx.conf` (and the CSP meta/header in
   the csp pages if they embed it) — add the new host. Keep the Val Town
   host in the CSP list **until** the cutover commit is deployed everywhere,
   then remove it in a follow-up.
4. Deploy through the existing flow (push `test` → auto test env; `main` →
   manual `deploy_production`).
5. Verify both frontends sign in, then decommission readiness: the Val Town
   val keeps running as a safety net until 10 Jan 2027 and can serve
   rollbacks instantly (§11).

## 10. Testing and verification

**Verified locally / in CI (offline, deterministic):**
- Full suite: **13 test groups** (`_tests/run-all.ts`, Node ≥ 23.6,
  `node _tests/run-all.ts`) — endpoint behavior (board/desk/auth/codes),
  enforcement fail-closed, rate limiting (two tiers, trusted-IP identity),
  email delivery chain incl. deadline + fallback, CSP/no-inline rules,
  worker-graph sync + link check, **worker-sources Val-Town-free scan**.
- `node --check` on all shipped frontend bundles.

**Requires live Cloudflare (checklist after deploy):**

```bash
BASE='https://<worker-url>'
curl -s  "$BASE/?cmd=ping"                                   # {"ok":true,...}
curl -si "$BASE/?cmd=board&bid=1&mode=light&domain=caucasusauto.atlassian.net" | head -1   # 401 (enforced)
curl -s  "$BASE/?cmd=auth:email-start" -d '{"email":"anania.devsurashvili@caucasusauto.com"}' -H 'Content-Type: application/json'  # code email must arrive FROM notification@caucasusauto.com
curl -si "$BASE/?cmd=auth:whoami" -H 'x-jp-session: <token from verify>'  # 200
```

Then: sign in via the test frontend once pointed at the worker; run the
sign-out + replay-denial check; check `wrangler tail` for errors.

## 11. Rollback procedure

- **Before frontend cutover:** nothing to roll back — the frontend still
  points at Val Town. Redeploying the worker is idempotent and side-effect
  free.
- **After frontend cutover:** repoint the frontend relay URL + CSP back to
  the Val Town host (one commit through the normal `test`/`main` pipeline).
  The Val Town val is alive until 10 Jan 2027 and retains its own state;
  sessions created on Cloudflare KV do **not** exist on Val Town, so users
  may need to sign in again after a rollback. Data written on Cloudflare
  (published config, creds) must be re-entered on the val via the admin
  commands if state divergence matters.
- Worker-level rollback: `npx wrangler rollback` (reverts to the previous
  script version instantly, KV untouched).

## 12. Costs and free-tier limits

- **Workers free plan:** 100,000 requests/day, 10 ms CPU/request — this
  backend is I/O-bound (Jira fetches) and historically sees orders of
  magnitude fewer requests than that. Effectively $0.
- **Workers KV free tier:** 1,000 writes/day, 100,000 reads/day. Write
  budget was audited: session refresh throttled to hourly per session, board
  cache 15-min slots, rate-limit budget only on write/auth scopes. Peak days
  stay well below the cap; if the cap is ever hit, the Workers Paid plan
  ($5/mo) removes it.
- Email: sending via Google's SMTP submission from an existing Workspace
  mailbox costs nothing; Gmail API path (optional) is also free.

## 13. Security review notes (already applied, migrated verbatim)

- Sessions: random 256-bit tokens, sha256-at-rest, sliding expiry + hard
  cap, revocation on sign-out, admin role derived server-side only.
- Login codes: hashed, single-use, 10-min TTL, 5 attempts, resend cooldown.
- Enforcement: 3-state flag, unknown/missing = enforced (fail-closed).
- Rate limiting: per-isolate buckets + KV-backed global budget for
  write/auth scopes; identity from trusted forwarded-IP chain that skips
  Cloudflare edge hops; global budget fails **open** on KV outage to avoid
  a full outage from storage errors (documented trade-off).
- CORS: strict origin allowlist (test + prod + Pages); CSP emits no
  `unsafe-inline` for scripts; no inline `<script>` blocks.
- Secrets: `SMTP_PASS` as Worker secret; admin token + optional OAuth config
  only in server-side KV; nothing secret in the repo or any browser bundle.
- Transport: worker is HTTPS-only behind Cloudflare; Jira creds never leave
  the server side.

## 14. Known differences vs the Val Town deployment

| Difference | Impact |
|---|---|
| KV instead of Val Town blob | eventual consistency: cross-PoP sign-out revocation ≤ ~60 s; identical API otherwise |
| `std/email` not available | replaced by SMTP/Gmail-REST chain (§8) — strictly more robust, sends from the org mailbox |
| Fresh KV namespace | empty state at first deploy: seed admin token (§3), re-enter Jira creds via `creds:set` + publish config via `publish:set`/`desk:allow`; enforcement flag self-heals to ON (fail-closed) |
| Per-isolate rate limiter | per-PoP buckets instead of per-val-isolate — Tier 2 global budget compensates |
| Val Town val kept as safety net | runs unchanged until 10 Jan 2027; do not delete it before cutover success is confirmed |
