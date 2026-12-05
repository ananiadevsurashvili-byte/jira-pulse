# JiraPulse state store — Valkey runbook

**Audience:** DevOps. The backend keeps no state in its pods. Everything lives
in the `jirapulsevalkey` release (namespace `main` / `cai-test`). Architecture
and deploy order: [DEPLOYMENT.md](../DEPLOYMENT.md).

## 1. What is stored

| Key | Content | Loss impact |
|---|---|---|
| `jirapulse_publish_v1` | published boards + chart layout | admin re-publishes |
| `jirapulse_creds_v1` | Jira **read-only** credentials | admin re-enters (`creds:set`) |
| `jirapulse_publish_admin_v1` | admin token | re-seed (§5) |
| `jirapulse_sessions_v1` | active sessions (SHA-256 of tokens) | users sign in again |
| `jirapulse_email_codes_v1` | pending login codes (hashed, 10 min) | none |
| `jirapulse_enforce_sessions_v1` | enforcement policy (absent = ON) | none (fail-closed) |
| `jirapulse_config_epoch_v1` | cross-pod cache epoch | none |
| `jirapulse_rl_global_v1:*` | rate-limit windows (expire by themselves) | none |
| `jirapulse_sla_goals_v1`, `jirapulse_desk_projects_extra_v1`, `jirapulse_mail_config_v1` | admin settings | admin re-enters |
| `jirapulse_lg_logins_v1/v2` | logistics login stats | stats reset |
| `jirapulse_board_cache_v2*`, `jirapulse_desk_cache_v4*`, `jirapulse_complexity_field_v1` | caches | none |

The total is KB-scale. `maxmemory 256mb` with `noeviction` means a full store
rejects writes instead of silently dropping sessions.

## 2. Durability settings

- AOF `appendfsync everysec`: at most about 1 s of writes is lost on a crash. RDB snapshots run as well.
- Production: PVC `jirapulse-valkey-local` (10 Gi, `ReadWriteOnce`) pre-bound to the static local PV `jirapulse-valkey-local-pv` = `worker02:/opt/jirapulse-valkey-data` (`deploy/helm/valkey/values-production.yaml`). Both carry `helm.sh/resource-policy: keep`, so a `helm uninstall` or rollback never deletes them. Test: emptyDir (DEPLOYMENT.md §3).
- One pod with `strategy: Recreate`: never two writers on the volume.
- Auth is required (`requirepass` from Secret `jirapulse-env`, key `JP_VALKEY_PASSWORD`). The password is passed in a 0600 include file, not on the command line.

## 3. Verify

```bash
NS=main
kubectl -n $NS exec deploy/jirapulsevalkey-cai -c cai -- sh -c \
  'export REDISCLI_AUTH="$VALKEY_PASSWORD"; valkey-cli ping; valkey-cli info persistence | grep -E "aof_enabled|aof_last_write_status|rdb_last_bgsave_status"; valkey-cli --scan --pattern "jirapulse_*" | head'
kubectl -n $NS exec deploy/jirapulsevalkey-cai -c cai -- valkey-cli ping   # must answer NOAUTH (auth enforced)
kubectl -n $NS logs deploy/jirapulsebackend-cai | grep 'store: valkey'
```

Persistence test (test environment): sign in, then run
`kubectl -n cai-test rollout restart deploy/jirapulsevalkey-cai`. After the pod
is Ready, reload the page: you must still be signed in.

## 4. Backup and restore

```bash
NS=main; POD=$(kubectl -n $NS get pod -l app.kubernetes.io/instance=jirapulsevalkey -o name)
# backup: consistent RDB snapshot, then copy it out
kubectl -n $NS exec $POD -c cai -- sh -c 'export REDISCLI_AUTH="$VALKEY_PASSWORD"; valkey-cli bgsave; sleep 2; valkey-cli lastsave'
kubectl -n $NS cp ${POD#pod/}:/data/dump.rdb ./jirapulse-valkey-$(date +%F).rdb -c cai
```

Restore:
1. `kubectl -n $NS scale deploy/jirapulsevalkey-cai --replicas=0`
2. Copy `dump.rdb` into the PVC with a helper pod that mounts `jirapulse-valkey-local` (or write it directly to `/opt/jirapulse-valkey-data` on worker02), and remove `/data/appendonlydir`.
3. Scale back to 1. Valkey loads the RDB and starts a new AOF.

Run the backup on a schedule (for example a CronJob, or as part of node backups) because the volume is node-local.

## 5. Re-apply a Vault seed (admin token / Jira credentials lost)

The `JP_SEED_*` values from Vault are written only while the key is empty.
To apply them again, delete the key and restart the backend:

```bash
kubectl -n $NS exec deploy/jirapulsevalkey-cai -c cai -- sh -c \
  'export REDISCLI_AUTH="$VALKEY_PASSWORD"; valkey-cli del jirapulse_publish_admin_v1'   # or jirapulse_creds_v1
kubectl -n $NS rollout restart deploy/jirapulsebackend-cai
```

Rotate the admin token afterwards with `?cmd=admin:rotate`.

## 6. The old single-container volume

The previous release's PVC `jirapulse-data` (production: static local PV
`jirapulse-data-pv`, worker02 `/opt/jirapulse-data`) is **not used** by the new
releases and **not deleted** (`resource-policy: keep`). It is what the
rollback to the single-container release (DEPLOYMENT.md §6) re-mounts. Removing it is a separate,
explicit decision outside this deployment.

## 7. Troubleshooting

| Symptom | Check |
|---|---|
| backend pods NotReady, `/readyz` → `store unavailable` | Valkey pod Ready? Do `JP_VALKEY_PASSWORD` (backend) and `VALKEY_PASSWORD` (Valkey) come from the same Secret key? |
| `/api` 503 `storage temporarily unavailable` | Valkey is restarting or unreachable. It is transient, and clients retry. |
| backend `/readyz` → store unavailable, Valkey itself healthy | NetworkPolicy: the backend pods must carry `app.kubernetes.io/instance=jirapulsebackend` (release name). |
| Valkey CrashLoop "refusing to start without auth" | Secret `jirapulse-env` is missing `JP_VALKEY_PASSWORD`. Check the Vault `.env` and the deploy-job log line `Secret jirapulse-env applied`. |
| Valkey Pending: "unbound immediate PersistentVolumeClaims" | the claim has no PV: production must use `values-production.yaml` (static PV); `kubectl get pv jirapulse-valkey-local-pv` must show `Bound`. |
| Valkey Pending: node affinity / volume node conflict | the static PV pins the pod to worker02 — the node must be Ready and `/opt/jirapulse-valkey-data` must exist on it. |
| `volume-write-check` fails (production) | The PVC is not mounted or not writable by uid 999. Check the `volume-permissions` init log. |
