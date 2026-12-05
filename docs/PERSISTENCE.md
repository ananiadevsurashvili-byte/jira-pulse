# JiraPulse — persistent state volume (runbook)

**Audience:** DevOps / on-call. Covers the Kubernetes volume that holds the
relay state, how to verify it, and how to back it up and restore it.

## 1. What is stored

The relay (`cors-relay-node`) keeps all server-side state as JSON files in
`JP_DATA_DIR=/data/jirapulse` — one file per key, written atomically
(temp file + rename, so a crash never leaves a half-written file).

| File | Content | Sensitivity |
|---|---|---|
| `jirapulse_publish_admin_v1.json` | admin token | **secret** |
| `jirapulse_creds_v1.json`, `jirapulse_publish_v1.json` | stored Jira credentials, publish config | **secret** |
| `jirapulse_mail_config_v1.json` | optional Gmail OAuth config | **secret** |
| `jirapulse_sessions_v1.json`, `jirapulse_email_codes_v1.json` | session / login-code hashes | sensitive |
| `jirapulse_enforce_sessions_v1.json`, `jirapulse_sla_goals_v1.json`, `jirapulse_desk_projects_extra_v1.json` | settings | internal |
| `jirapulse_lg_logins_v1/v2.json` | login analytics (emails, user agents) | personal data |
| `jirapulse_*cache*`, `jirapulse_rl_global_v1.json`, `jirapulse_complexity_field_v1.json` | caches / rate-limit budget | disposable |

Treat the volume and every backup of it as **secret** (encrypted at rest,
restricted access).

## 2. Kubernetes configuration

Defined in [`deploy/helm/values.yaml`](../deploy/helm/values.yaml) plus the
per-environment [`values-test.yaml`](../deploy/helm/values-test.yaml) /
[`values-production.yaml`](../deploy/helm/values-production.yaml), applied by
the shared DevOps pipeline through `HELM_VALUES_FILE` /
`HELM_VALUES_FILE_<ENV>` (requires cai chart `>= 0.7.1`, pinned with
`CAI_CHART_VERSION` in `.gitlab-ci.yml`).

| Setting | Value |
|---|---|
| PVC | `jirapulse-data`, StorageClass `local-path`, `10Gi`, `ReadWriteOnce` |
| Volume placement | **default:** `local.path` empty → the local-path provisioner creates the directory on the node the pod is first scheduled to and keeps the pod on that node. **Fixed node:** set `local.path` + `local.nodeName` in `values-<env>.yaml` → the chart creates the static local PV `jirapulse-data-pv` there (directory must exist) and pins the pod to that node. |
| Mount / env | `/data/jirapulse`, `JP_DATA_DIR=/data/jirapulse` |
| Replicas / HPA | `1` / disabled — the store is single-writer (last-writer-wins) |
| Strategy | `Recreate` — the old pod stops before the new one starts (short downtime per deploy, never two writers) |
| Process user | uid/gid `101` (nginx-unprivileged), `runAsNonRoot`, `fsGroup: 101` |
| Init containers | `volume-permissions` (root, `chown 101:101` — host-path volumes ignore `fsGroup`), `volume-write-check` (uid 101, **fails the pod** unless the volume is mounted and writable) |

**PVC lifecycle.** The chart creates the claim on first install only and
annotates it `helm.sh/resource-policy: keep`. After that it is not part of
the Helm release any more: `helm upgrade --force`, `--atomic` rollbacks and
`helm uninstall` never touch it. Resize or delete it with `kubectl` only.

> Do not raise `replicaCount` or enable HPA: the store is single-writer and
> concurrent writers would silently overwrite each other's state.

> **Local volume trade-off:** the data lives on ONE node's disk. If that node
> is down, the pod stays `Pending` until it is back (no failover), and losing
> the disk loses the data — the backups in §4 are mandatory. Draining that
> node (maintenance) means downtime for JiraPulse.

## 3. Verify persistence (test environment first)

Namespaces: test = `cai-test`, production = `main`. Release/Deployment:
`jirapulse` / `jirapulse-cai` (from the project title).

```bash
NS=cai-test; APP=jirapulse-cai; BASE=https://jirapulse-test.caucasusauto.com/api
ADMIN='<admin token>'        # never paste it into tickets/chat

# 1. volume bound with the expected spec
kubectl -n $NS get pvc jirapulse-data \
  -o custom-columns=STATUS:.status.phase,MODE:.spec.accessModes,SC:.spec.storageClassName,SIZE:.status.capacity.storage
kubectl -n $NS get pvc jirapulse-data -o jsonpath='{.metadata.uid}{"\n"}' > /tmp/pvc-uid-before

# 2. non-root write permission
kubectl -n $NS logs deploy/$APP -c volume-write-check          # OK: writable by uid 101
kubectl -n $NS logs deploy/$APP -c volume-permissions          # WARN here is fine if write-check is OK
kubectl -n $NS exec deploy/$APP -c cai -- sh -c 'id; ls -ln /data/jirapulse'

# 3. write state, then kill the pod
curl -s -X POST "$BASE/?cmd=sla:set" -H "x-jp-admin: $ADMIN" \
  -H 'Content-Type: application/json' -d '{"respHours":4,"resHours":48}'
kubectl -n $NS delete pod -l app.kubernetes.io/instance=jirapulse --wait
kubectl -n $NS rollout status deploy/$APP --timeout=180s

# 4. state survived
curl -s "$BASE/?cmd=sla:get" -H "x-jp-admin: $ADMIN"           # same respHours/resHours/savedAt

# 5. a normal pipeline redeploy keeps the SAME claim
#    (run the test deploy job, then:)
diff /tmp/pvc-uid-before <(kubectl -n $NS get pvc jirapulse-data -o jsonpath='{.metadata.uid}{"\n"}') && echo "PVC preserved"
curl -s "$BASE/?cmd=sla:get" -H "x-jp-admin: $ADMIN"           # still the same values
```

Also check where the data lives:

```bash
PV=$(kubectl -n $NS get pvc jirapulse-data -o jsonpath='{.spec.volumeName}')
kubectl get pv $PV -o jsonpath='{.spec.local.path}{.spec.hostPath.path}{"  node: "}{.spec.nodeAffinity.required.nodeSelectorTerms[0].matchExpressions[0].values[0]}{"\n"}'
kubectl -n $NS get pod -l app.kubernetes.io/instance=jirapulse -o wide   # NODE must match
```

Pass criteria: PVC `Bound`/`ReadWriteOnce`/`local-path`, pod on the PV's node; write-check `OK … uid 101`;
values identical after pod deletion and after a redeploy; PVC UID unchanged.

## 4. Backup

The files are small and individually consistent (atomic rename), so a
file-level copy while the app runs is safe. Exclude nothing — caches are
small and rebuild themselves anyway.

### 4.1 On-demand (before every risky change and before cutover)

```bash
NS=main; APP=jirapulse-cai; TS=$(date -u +%Y%m%dT%H%M%SZ)
kubectl -n $NS exec deploy/$APP -c cai -- tar czf - -C /data/jirapulse . \
  | gpg --encrypt --recipient <devops-backup-key> > jirapulse-data-$NS-$TS.tgz.gpg
gpg --decrypt jirapulse-data-$NS-$TS.tgz.gpg | tar tzf - | head   # verify readable
```

Store the encrypted archive in the restricted DevOps backup location; never
in Git, tickets or chat.

### 4.2 Scheduled

Back up the directory on the node's disk daily (keep ≥ 14 days) with the
node backup tooling, or schedule the §4.1 command from a CI job / cron
host. Find the node and directory:

```bash
PV=$(kubectl -n main get pvc jirapulse-data -o jsonpath='{.spec.volumeName}')
kubectl get pv $PV -o jsonpath='{.spec.local.path}{.spec.hostPath.path}{"  node: "}{.spec.nodeAffinity.required.nodeSelectorTerms[0].matchExpressions[0].values[0]}{"\n"}'
```

Also confirm the StorageClass will not destroy data if the claim is ever
deleted: `kubectl get sc local-path -o jsonpath='{.reclaimPolicy}'`. The
local-path provisioner usually defaults to `Delete` (the directory is
removed with the PV); the chart's static PV (fixed-node mode) uses `Retain`.
Never delete the PVC without a fresh backup.

## 5. Restore

Stop the writer first, restore into the claim as uid 101, start again.

```bash
NS=main; APP=jirapulse-cai; FILE=jirapulse-data-main-<TS>.tgz.gpg

# 1. stop the app (the next pipeline deploy sets replicas back to 1)
kubectl -n $NS scale deploy/$APP --replicas=0
kubectl -n $NS wait --for=delete pod -l app.kubernetes.io/instance=jirapulse --timeout=120s

# 2. helper pod on the same claim, as the app user
kubectl -n $NS run jp-restore --restart=Never --image=busybox:1.37 --overrides='{
  "spec":{"securityContext":{"runAsUser":101,"runAsGroup":101,"fsGroup":101,"runAsNonRoot":true},
    "containers":[{"name":"jp-restore","image":"busybox:1.37","command":["sleep","3600"],
      "securityContext":{"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]}},
      "volumeMounts":[{"name":"d","mountPath":"/data/jirapulse"}]}],
    "volumes":[{"name":"d","persistentVolumeClaim":{"claimName":"jirapulse-data"}}]}}'
kubectl -n $NS wait --for=condition=Ready pod/jp-restore --timeout=120s

# 3. keep the current state aside, then restore
kubectl -n $NS exec jp-restore -- sh -c 'mkdir -p /data/jirapulse/.pre-restore && \
  find /data/jirapulse -maxdepth 1 -name "*.json" -exec mv {} /data/jirapulse/.pre-restore/ \;'
gpg --decrypt $FILE | kubectl -n $NS exec -i jp-restore -- tar xzf - -C /data/jirapulse
kubectl -n $NS exec jp-restore -- ls -ln /data/jirapulse

# 4. clean up and start
kubectl -n $NS delete pod jp-restore
kubectl -n $NS scale deploy/$APP --replicas=1
kubectl -n $NS rollout status deploy/$APP --timeout=180s
```

Then run the checks from §3 step 4 and sign in once. Remove
`.pre-restore/` after the restore is confirmed.

**Restore drill:** perform §4.1 + §5 in `cai-test` once before production
cutover and after any storage change.

## 6. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Pod stuck in `Init:CrashLoopBackOff`, write-check `ERROR … not writable by uid 101` | `volume-permissions` disabled or refused: on the node run `chown -R 101:101 <dir>` (dir from §4.2), or re-enable `volumePermissions`. |
| write-check `ERROR: no volume mounted` | The PVC is not mounted at `/data/jirapulse` — check `persistence.mountPath` and the Deployment's volumes. |
| Pod `Pending`, event `node(s) didn't match PersistentVolume's node affinity` | The PV's node is down/cordoned (local volume). Bring the node back, or restore a backup onto a new volume (§5). |
| `volume-permissions` rejected by admission | Namespace enforces Pod Security `restricted` (root init container). Pre-own the export as 101 and set `persistence.volumePermissions.enabled: false`. |
| PVC `Pending` | Default mode: StorageClass `local-path` missing or provisioner down (`kubectl get sc local-path`, provisioner logs; with `WaitForFirstConsumer` the PVC binds only once the pod is scheduled). Fixed-node mode: `local.path` directory missing on the node, or PV/PVC mismatch (`kubectl describe pvc jirapulse-data`). |
| Need more space | local-path does not enforce the size (the node disk is the limit) — watch the node's free space; `kubectl patch pvc jirapulse-data -p '{"spec":{"resources":{"requests":{"storage":"20Gi"}}}}'` only if the class allows expansion. Changing `size` in values has no effect after creation. |
| State lost after redeploy | Check the PVC UID (§3 step 5) and that `JP_DATA_DIR` in the pod is `/data/jirapulse`: `kubectl exec deploy/jirapulse-cai -c cai -- printenv JP_DATA_DIR`. |
