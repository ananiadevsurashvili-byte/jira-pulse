# JiraPulse on Kubernetes — frontend + backend + shared store

**Audience:** DevOps. Everything needed to review, deploy, verify and roll back
the move of the JiraPulse backend off Val Town into the company Kubernetes
cluster. Storage runbook: [docs/PERSISTENCE.md](docs/PERSISTENCE.md).

**Why:** the backend ("relay") ran on Val Town, which goes read-only on
**10 Dec 2026** and stops on **10 Jan 2027**. Val Town, the Cloudflare Workers
fallback and the FormSubmit mail fallback are removed from the code base.

---

## 1. Architecture

```
Browser ──► HAProxy ingress  jirapulse[-test].caucasusauto.com
              ├─ /      → Service jirapulse-cai         (release jirapulse)
              │             nginx, static pages, 2 replicas
              └─ /api   → Service jirapulsebackend-cai  (release jirapulsebackend)
                            Node backend, 2+ replicas, stateless
                              ├─ Valkey  jirapulsevalkey-cai:6379 (release jirapulsevalkey)
                              │          1 pod, password, AOF on a PVC
                              ├─ Jira REST (caucasusauto.atlassian.net)
                              └─ org mailbox (smtp.gmail.com:465 / Gmail REST)
```

- **Same origin.** The pages call `/api/?cmd=...`, so there is no CORS and no
  third-party host in the CSP (`connect-src 'self' https://*.atlassian.net …`).
  The ingress routes `/api` (Prefix) to the backend Service; the longest prefix
  wins, so `/` keeps going to nginx. The frontend nginx does not proxy anything.
- **Stateless backend.** All server-side state (sessions, login codes,
  publish config, Jira read-only creds, admin token, SLA goals, rate-limit
  counters, caches) lives in Valkey. Any number of backend replicas is safe.
- **Three releases of the same `cai` chart (0.7.2)**, deployed by the shared
  GitLab template. Release names are the job's `HELM_RELEASE_NAME` with
  non-alphanumerics stripped.

| Release | Image | Values | Ingress |
|---|---|---|---|
| `jirapulse` | `$CI_REGISTRY_IMAGE` (docker/frontend/Dockerfile) | `deploy/helm/values*.yaml` | `/` |
| `jirapulsebackend` | `$CI_REGISTRY_IMAGE/backend` (docker/backend/Dockerfile) | `deploy/helm/backend/values.yaml` | `/api` |
| `jirapulsevalkey` | `public.ecr.aws/valkey/valkey:8.1-alpine` | `deploy/helm/valkey/values.yaml` | none |

## 2. Multi-replica correctness

The old file store did read-modify-write on whole JSON documents, which loses
updates even inside one process (async interleaving). Every such write now
goes through `blob.update()`: an atomic compare-and-set on Valkey (a Lua
script) with bounded retries. Fixed races:

| Data | Race before | Now |
|---|---|---|
| sessions | parallel sign-ins lost sessions; a sliding refresh racing a sign-out **resurrected the revoked session** | atomic insert / refresh-if-present / delete |
| login codes | parallel verifications could **reuse a single-use code**; parallel wrong guesses bypassed the 5-attempt cap; parallel sends bypassed the cooldown | check + consume/count in one step (fails closed on store errors) |
| global rate limit | undercounted under concurrency | `INCR` + `PEXPIRE` per identity/window, exact across pods |
| admin token rotation | two rotations could both "win" | rotate only if the stored token is still the one presented (409 otherwise) |
| desk allowlist, login stats, mail config | concurrent writers overwrote each other | atomic upserts |

**Per-process caches stay coherent.** Enforcement policy (60 s), published
project allowlist (24 h) and desk allowlist (60 s) are cached in memory. Every
config write bumps a shared epoch (`jirapulse_config_epoch_v1`); each request
compares it and drops stale caches. Without this, another pod could keep serving
**unpublished projects for up to 24 h** after `publish:clear`. If the epoch is
unreadable, the caches are dropped, so the code fails closed.

## 3. One-time prerequisites

1. **Vault.** Create a KV-v2 secret in engine `cai` with key `.env`. Paths:
   `jirapulse/test` (vault-test) and `prod/nodejs/jirapulse` (vault). Both
   are set in `.gitlab-ci.yml` as `TEST_VAULT_PATH` / `PROD_VAULT_PATH`.
   The value uses plain `KEY=value` lines with no quotes:
   ```
   JP_VALKEY_PASSWORD=<openssl rand -hex 32>
   SMTP_USER=notification@caucasusauto.com
   SMTP_PASS=<Gmail app password — rotate: the previous one passed through chat>
   EMAIL_FROM=notification@caucasusauto.com
   JP_SEED_ADMIN_TOKEN=<openssl rand -hex 32>
   ```
   On every deploy, the template step `.vault_env_k8s_secret` writes this to
   the Secret `jirapulse-env` in the target namespace. Pods roll when its
   content changes (annotation `vault-env-sha`).
2. **DevOps repo** (branch `feature/cai-chart-persistence`, which this project
   includes):
   - publish chart `cai` **0.7.2** (probes, PDB, `command`/`args`, `envFrom`/`extraEnv`, `ingress.path`);
   - merge the template change (`HELM_IMAGE_REPOSITORY`/`HELM_IMAGE_TAG`, `VAULT_ENV_K8S_SECRET`). Both are opt-in, and other projects are unchanged.
3. **Cluster:**
   - egress to `public.ecr.aws`;
   - a `local-path` StorageClass (already used);
   - permission for the deploy identity to `create/patch` Secrets in `main` and `cai-test`.
4. **Runner:** `dtzar/helm-kubectl` needs `curl` and `jq`. The step installs `jq` with `apk` if it is missing.

## 4. Deploy order

Run it on test first (branch `test`), then on `main`:

1. `build_*` and `build_backend_*` run automatically. `backend_tests` runs the
   offline suite plus a real Valkey service container.
2. **`deploy_valkey_test`** (manual). Run it once before the first backend deploy, and later only for Valkey upgrades.
3. `deploy_backend_test` (automatic on `test`). `--atomic --wait` succeeds only when both pods are Ready, which requires Valkey to answer.
4. `deploy_test` (frontend). The pages switch to `/api/` at this point.
5. **Bootstrap state.** The new store starts empty and nothing is migrated from Val Town:
   - The admin token is seeded from `JP_SEED_ADMIN_TOKEN` (written only if absent).
   - Enforcement starts **ON** (fail-closed default).
   - Sign in as an admin and re-enter the Jira read-only creds (`creds:set`), the published boards (`publish:set`) and any extra desk projects (`desk:allow`).
   - Users sign in again; old Val Town sessions do not carry over.

Production uses `deploy_valkey_production`, then `deploy_backend_production`,
then `deploy_production`, all manual.

## 5. Configuration (backend env)

| Variable | Source | Meaning |
|---|---|---|
| `JP_VALKEY_URL` | values | `redis://jirapulsevalkey-cai:6379/0` |
| `JP_VALKEY_PASSWORD` | Secret | must equal the Valkey `requirepass` (same Secret key) |
| `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM` | Secret | org mailbox; `SMTP_HOST`/`SMTP_PORT` default `smtp.gmail.com`/`465` |
| `JP_SEED_ADMIN_TOKEN` | Secret | first boot only (set-if-absent) |
| `JP_BIND`, `JP_PORT` | values | `0.0.0.0`, `8787` |
| `JP_TRUSTED_PROXY_CIDRS` | optional | L7 proxies in front of the ingress (comma list) whose hop must be skipped in `X-Forwarded-For` |
| `JP_VALKEY_PREFIX` | optional | key prefix, if the store is ever shared |

Client identity for rate limits is the **rightmost** `X-Forwarded-For` entry.
The haproxytech ingress appends it, and callers cannot spoof it (tested).

## 6. Verification (after each deploy)

```bash
NS=main; HOST=https://jirapulse.caucasusauto.com     # test: cai-test / jirapulse-test
kubectl -n $NS get deploy jirapulse-cai jirapulsebackend-cai jirapulsevalkey-cai
kubectl -n $NS get endpoints jirapulse-cai jirapulsebackend-cai          # 2 + 2 addresses
kubectl -n $NS get pdb                                                   # ALLOWED DISRUPTIONS 1 each
kubectl -n $NS logs deploy/jirapulsebackend-cai | grep 'store: valkey'   # NOT "file"
curl -s  "$HOST/api/?cmd=ping"                                           # {"ok":true,...}
curl -si "$HOST/api/?cmd=board&bid=1&mode=light" | head -1               # HTTP 401 (fail-closed)
curl -sI "$HOST/" | grep -i content-security-policy                      # no val.run
# end-to-end: sign in with an email code on the site → board loads → sign out
# zero-downtime: run during a rollout, expect no output
while true; do for p in / '/api/?cmd=ping'; do c=$(curl -s -o /dev/null -w '%{http_code}' "$HOST$p"); [ "$c" != 200 ] && echo "$(date +%T) $p $c"; done; sleep 0.3; done
```

Store checks are in [docs/PERSISTENCE.md](docs/PERSISTENCE.md) §3.

## 7. Rollback

| Scope | Action |
|---|---|
| backend release | `helm -n main rollback jirapulsebackend <rev>`. State is in Valkey, so nothing is lost. |
| frontend release | `helm -n main rollback jirapulse <rev>`. The previous frontend points at Val Town, which runs until **10 Jan 2027** with its own (older) state, so users must sign in again. |
| store | `helm -n main rollback jirapulsevalkey <rev>`. The PVC is kept (`resource-policy: keep`); restore procedure in PERSISTENCE.md §4. |
| everything | `git revert` the merge commit and redeploy; or roll back all three releases. |

## 8. Known limits

- **Single Valkey pod.** A Valkey restart (upgrade or node drain) makes
  store-backed `/api` calls return **503 + `Retry-After`** for about 2–6 s. That
  was measured locally, with 0 errors on the pages and on `ping`. The data
  volume is `local-path`, so it is pinned to one node: back it up (PERSISTENCE.md).
  Valkey with Sentinel is the upgrade path if that is not enough. The shared
  `redis-ha` was deliberately not used: it runs **without auth** and with
  RDB-only persistence, and this store holds the Jira credentials and the admin token.
- **No NetworkPolicy** is templated. Recommended: allow ingress to
  `jirapulsevalkey-cai:6379` only from `app.kubernetes.io/instance=jirapulsebackend`
  (Cilium is available).
- Google sign-in (server-side JWKS verification) and the Jira-backed commands
  are covered by the offline suite with mocks. Exercise them end-to-end
  on the test environment.

## 9. Tests and local development

```bash
node _tests/run-all.ts                                   # Node ≥ 23.6, zero npm deps
JP_TEST_VALKEY_URL=redis://127.0.0.1:6379/15 node _tests/run-all.ts   # + real-Valkey contract
# run the backend locally against a local Valkey
JP_VALKEY_URL=redis://127.0.0.1:6379/0 JP_VALKEY_PASSWORD=... \
SMTP_USER=... SMTP_PASS=... node cors-relay-node/server.ts
curl 'http://127.0.0.1:8787/?cmd=ping'; curl http://127.0.0.1:8787/readyz
```

Without `JP_VALKEY_URL` the backend uses a JSON-file store in `JP_DATA_DIR`.
That is for local development only, with a single process; it prints a warning.
