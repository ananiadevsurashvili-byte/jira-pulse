# JiraPulse on Kubernetes — frontend + backend + Valkey

**Audience:** DevOps. How to deploy, verify and roll back JiraPulse as three
independent releases. Storage runbook: [docs/PERSISTENCE.md](docs/PERSISTENCE.md).

**Starting point (Dec 2026):** test and production run the interim
single-container release `jirapulse` (nginx + Node in one pod, JSON files on
PVC `jirapulse-data`). This deployment replaces it with a **clean start**:
a fresh Valkey store, no data migration. The old PVC/PV are left untouched.
Val Town, Cloudflare Workers and FormSubmit are no longer used.

## 1. Architecture

```
Browser ──► HAProxy ingress  jirapulse[-test].caucasusauto.com
              ├─ /      → jirapulse-cai          (release jirapulse)         nginx, static, 2 replicas
              └─ /api   → jirapulsebackend-cai   (release jirapulsebackend)  Node, 2 replicas, stateless
                              └─► jirapulsevalkey-cai:6379 (release jirapulsevalkey)
                                    1 pod, password, AOF; NetworkPolicy: backend only
```

| Release | Image | Values | Ingress |
|---|---|---|---|
| `jirapulse` | `$CI_REGISTRY_IMAGE` (`docker/frontend/Dockerfile`) | `deploy/helm/values*.yaml` | `/` |
| `jirapulsebackend` | `$CI_REGISTRY_IMAGE/backend` (`docker/backend/Dockerfile`) | `deploy/helm/backend/values.yaml` | `/api` |
| `jirapulsevalkey` | `public.ecr.aws/valkey/valkey:8.1-alpine` | `deploy/helm/valkey/values.yaml` + `values-test.yaml` / `values-production.yaml` | none |

- **Same origin:** pages call `/api/?cmd=…`; the ingress routes `/api` (Prefix)
  to the backend, everything else to nginx. No CORS, no third-party relay.
- **Independent:** each release has its own image, Deployment, Service, PDB and
  pipeline job; frontend and backend scale separately.
- **Stateless backend:** all state (sessions, login codes, config, Jira
  read-only credentials, admin token, rate limits, caches) lives in Valkey.
  Every read-modify-write is an atomic compare-and-set on Valkey, rate limits
  use atomic counters, and a shared config epoch invalidates per-pod caches —
  any number of backend replicas is safe.
- **Valkey is reachable only from the backend pods** (NetworkPolicy, TCP 6379;
  no egress). Requires a CNI that enforces NetworkPolicy (Cilium/Calico).

## 2. Vault — credentials and bootstrap

KV-v2 engine `cai`, key `.env`, paths in `.gitlab-ci.yml`:
`test/nodejs/jirapulse` (vault-test) and `prod/nodejs/jirapulse` (vault).
Every deploy job copies it into the Secret `jirapulse-env`; pods restart when
it changes. Add these lines (plain `KEY=value`, no quotes; keep existing keys):

```
JP_VALKEY_PASSWORD=<openssl rand -hex 32>      # Valkey requirepass + backend client
SMTP_USER=notification@caucasusauto.com        # org mailbox for login codes
SMTP_PASS=<Gmail app password>
EMAIL_FROM=notification@caucasusauto.com
JP_SEED_ADMIN_TOKEN=<openssl rand -hex 32>     # admin token on first boot
JP_SEED_JIRA_EMAIL=<read-only Jira account>    # Jira creds on first boot
JP_SEED_JIRA_TOKEN=<its Jira API token>
# JP_SEED_JIRA_DOMAIN=caucasusauto.atlassian.net (default)
```

The `JP_SEED_*` values are written to Valkey **only if the key is still
empty**. Later changes in the admin UI (`admin:rotate`, `creds:set`) are kept
across restarts. To re-apply a seed, delete the key (PERSISTENCE.md §5).

## 3. Prerequisites (once)

1. Vault entries from §2 on both Vault servers.
2. DevOps repo: publish chart `cai` **0.7.4** (HELM_CHART_VERSION in the chart pipeline) and merge the template change
   (`HELM_IMAGE_REPOSITORY`/`HELM_IMAGE_TAG`, `VAULT_ENV_K8S_SECRET`). Both
   are opt-in; other projects are unchanged.
3. Cluster: egress to `public.ecr.aws`; the deploy identity may create/patch
   Secrets and NetworkPolicies in `main` / `cai-test`.
4. Storage:
   - production: static local PV, 10 Gi, on `worker02:/opt/jirapulse-valkey-data`
     (`deploy/helm/valkey/values-production.yaml`; a dynamic `local-path` PVC
     stayed Pending). Create the directory first:
     `sudo mkdir -p /opt/jirapulse-valkey-data` on worker02;
   - test: no local-path provisioner → Valkey on an emptyDir
     (`deploy/helm/valkey/values-test.yaml`; data resets when the pod is
     rescheduled). Check `kubectl get storageclass` and switch to one of the
     variants listed in that file once persistent storage exists.

## 4. Deploy (test first, then production)

| # | Job | Notes |
|---|---|---|
| 1 | `build_*`, `build_backend_*`, `backend_tests` | automatic |
| 2 | `deploy_valkey_<env>` | manual; fresh, empty store |
| 3 | `deploy_backend_<env>` | creates the `/api` route |
| 4 | `deploy_<env>` | frontend becomes static nginx, 2 replicas |
| 5 | verify (§5) | users sign in once (fresh store); admin re-selects the published boards |

On the very first backend deploy, `/api` can answer 503 for a few seconds
while the new pods start (the route exists before they are Ready). Every later
deploy is a rolling update without errors. Enforcement starts ON
(fail-closed); the admin token and Jira credentials come from Vault (§2).

## 5. Verify

```bash
NS=main; HOST=https://jirapulse.caucasusauto.com      # test: cai-test, jirapulse-test.caucasusauto.com
kubectl -n $NS get deploy jirapulse-cai jirapulsebackend-cai jirapulsevalkey-cai   # 2/2, 2/2, 1/1
kubectl -n $NS get pdb,networkpolicy
kubectl -n $NS logs deploy/jirapulsebackend-cai | grep -E 'store: valkey|seeded'
curl -s  "$HOST/api/?cmd=ping"                                            # {"ok":true,...}
curl -si "$HOST/api/?cmd=board&bid=1&mode=light" | head -1                # 401 (fail-closed)
# Valkey must refuse other pods (NetworkPolicy):
kubectl -n $NS run np-check --rm -i --restart=Never --image=busybox -- nc -w 3 jirapulsevalkey-cai 6379 </dev/null && echo OPEN || echo BLOCKED
# zero downtime during any rollout — expect no output:
while true; do for p in / '/api/?cmd=ping'; do c=$(curl -s -o /dev/null -w '%{http_code}' "$HOST$p"); [ "$c" != 200 ] && echo "$(date +%T) $p $c"; done; sleep 0.3; done
```

Then sign in on the site with an email code, open a board, sign out.

## 6. Rollback

| What | Command |
|---|---|
| a later backend / frontend / Valkey deploy | `helm -n $NS rollback <jirapulsebackend\|jirapulse\|jirapulsevalkey> <rev>` |
| back to the single-container release | 1. re-run `deploy_<env>` on the last single-container commit (pipeline → Run, or retry that pipeline's deploy job); 2. `helm -n $NS uninstall jirapulsebackend` |

Do **not** use `helm rollback jirapulse` for this step: Helm fails on the kept
`jirapulse-data` PVC ("no PersistentVolumeClaim … found"); a normal
`helm upgrade` from the old commit re-adopts it (tested). The old release
re-mounts the untouched PVC, so its state comes back exactly as it was, and
`/api` returns to its pod once the backend Ingress is gone (step 2 after
step 1, so `/api` always has a target). Valkey can stay installed (its PVC is kept on
uninstall: `resource-policy: keep`). No PV or PVC is ever deleted by these
releases.

## 7. Backend configuration

| Variable | Source | Meaning |
|---|---|---|
| `JP_VALKEY_URL` | values | `redis://jirapulsevalkey-cai:6379/0` |
| `JP_VALKEY_PASSWORD` | Vault | same value Valkey uses as `requirepass` |
| `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM` | Vault | org mailbox; `SMTP_HOST`/`SMTP_PORT` default `smtp.gmail.com`/`465` |
| `JP_SEED_ADMIN_TOKEN`, `JP_SEED_JIRA_*` | Vault | first-boot bootstrap (§2) |
| `JP_TRUSTED_PROXY_CIDRS` | optional | extra L7 proxies in front of the ingress |

Client identity for rate limits is the rightmost `X-Forwarded-For` entry,
which the ingress sets; client-supplied values cannot reset a limit (tested).

## 8. Known limits

- **One Valkey pod:** a Valkey restart gives 2–6 s of `503 + Retry-After` on
  store-backed `/api` calls (pages and `ping` unaffected). Production data is
  on one node's disk (worker02): back it up (PERSISTENCE.md §4); if worker02 is
  down, Valkey cannot start elsewhere.
- **Rate limits per client IP** (unchanged): e.g. `auth:whoami` 60/min. Users
  behind one office NAT IP share it — watch for 429 after go-live.
- **NetworkPolicy** is enforced only if the cluster CNI supports it; check with
  the `np-check` command in §5.
- The shared `redis-ha` was not used: no auth and RDB-only persistence.

## 9. Tests and local development

```bash
node _tests/run-all.ts                                                 # Node ≥ 23.6, no npm deps
JP_TEST_VALKEY_URL=redis://127.0.0.1:6379/15 JP_TEST_VALKEY_PASSWORD=… node _tests/run-all.ts
JP_VALKEY_URL=redis://127.0.0.1:6379/0 JP_VALKEY_PASSWORD=… node cors-relay-node/server.ts
```

Without `JP_VALKEY_URL` the backend uses a JSON-file store in `JP_DATA_DIR`
(single process, local development only; it prints a warning).
