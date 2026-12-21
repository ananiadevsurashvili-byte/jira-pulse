/* ── JiraPulse backend server (Node, zero npm dependencies) ─────────────
   Serves the relay's fetch(Request) → Response handler over node:http as
   its OWN Kubernetes Deployment ("jirapulse-backend"). The cluster ingress
   routes https://<host>/api/ to this Service (same origin as the pages);
   the frontend nginx is not involved. Routing inside the relay is purely
   query-based (?cmd= / ?url=), so the /api/ path prefix needs no rewrite.

   Runtime configuration (env only — nothing baked into the image):
     JP_PORT              listen port                  (default 8787)
     JP_BIND              listen address               (default 127.0.0.1;
                                                        k8s sets 0.0.0.0)
     JP_VALKEY_URL        shared store, e.g. redis://jirapulse-valkey:6379/0
                          REQUIRED for more than one replica
     JP_VALKEY_PASSWORD   store password (from the Vault-backed Secret)
     JP_VALKEY_USERNAME   optional ACL user
     JP_VALKEY_PREFIX     optional key prefix (shared Valkey instances)
     JP_DATA_DIR          JSON-file store for local dev / tests when
                          JP_VALKEY_URL is unset (single process ONLY)
     JP_SEED_ADMIN_TOKEN  one-time admin token (set-if-absent)
     JP_SEED_JIRA_EMAIL / JP_SEED_JIRA_TOKEN / JP_SEED_JIRA_DOMAIN
                          one-time Jira read-only credentials (set-if-absent)
     JP_TRUSTED_PROXY_CIDRS  extra trusted L7 proxies in front of the ingress
     JP_SHUTDOWN_GRACE_MS drain time after SIGTERM     (default 20000)
     SMTP_USER/SMTP_PASS/EMAIL_FROM/SMTP_HOST/SMTP_PORT  org mailbox

   Probe endpoints (pod-local; through the ingress they sit under /api/ and
   therefore never match):
     GET /healthz  liveness  — the event loop answers
     GET /readyz   readiness — the shared store answers PING and the
                               process is not draining */

import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as path5 from "node:path";
import { fileURLToPath } from "node:url";
import { bindBlob, bindStoreFromEnv, closeStore, seedAdminToken, seedJiraCreds, storeKind, storePing } from "./blob.ts";
import { CREDS_KEY } from "./shared.ts";
import readRelayHandler, { ADMIN_KEY } from "./relay-source.ts";

let ready = false;
let draining = false;

function endpointOf(req: IncomingMessage): string {
  const host = String(req.headers.host || 'localhost');
  return new URL('http://' + host + '/' + (req.url || '/')).origin;
}

/* convert a node request into the standard fetch(Request) the relay speaks */
function toRequest(endpoint: string, req: IncomingMessage, body: Buffer | null): Request {
  const headers = new Headers();
  for (const [h, v] of Object.entries(req.headers)) {
    if (v == null) continue;
    if (Array.isArray(v)) { for (const x of v) headers.append(h, x); } else { headers.set(h, String(v)); }
  }
  const method = String(req.method || 'GET').toUpperCase();
  const init: RequestInit = { method, headers };
  if (body != null && method !== 'GET' && method !== 'HEAD') init.body = body;
  return new Request(endpoint + (req.url || '/'), init);
}

/* binary-safe AND memory-safe (OOM hardening, 21 Dec): stream the handler's
   body straight into the socket. Buffering the whole body first
   (resp.arrayBuffer()) meant every proxied attachment — or N concurrent
   ones — materialized ENTIRELY on the heap before the first byte left the
   process; under a burst that alone could exceed the pod's budget with
   nothing else even running. Bodies now flow chunk by chunk; only a
   body-less response (204/304/HEAD) ends directly. */
async function respond(res: ServerResponse, resp: Response): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  resp.headers.forEach((v, k) => {
    const arr = headers[k];
    if (arr === undefined) headers[k] = v;
    else if (Array.isArray(arr)) arr.push(v);
    else headers[k] = [arr, v];
  });
  res.writeHead(resp.status, resp.statusText, headers);
  const body = resp.body;
  if (!body) { res.end(); return; }
  try {
    await pipeline(Readable.fromWeb(body as any), res);
  } catch {
    /* client went away or the source aborted mid-stream — the socket is
       already half-dead; there is nothing meaningful left to send */
    try { res.destroy(); } catch { /* already destroyed */ }
  }
}

/* the whole backend: one fetch(Request) → Response call */
export async function relayFetch(req: Request): Promise<Response> {
  if (!ready) throw new Error('relay server not initialized (call initRelay/startServer)');
  return await readRelayHandler(req);
}

/* adapt a node IncomingMessage to the fetch(Request) the relay speaks */
export async function fetchHandler(req: IncomingMessage, body: Buffer | null): Promise<Response> {
  const endpoint = endpointOf(req);
  return await relayFetch(toRequest(endpoint, req, body));
}

/* initialize storage + one-time admin seed without listening (tests, embedders).
   opts.dataDir forces the JSON-file store (tests); otherwise the backend is
   chosen from the environment (JP_VALKEY_URL → Valkey). */
export async function initRelay(opts?: { dataDir?: string }): Promise<void> {
  if (ready) return;
  if (opts?.dataDir) bindBlob(opts.dataDir);
  else bindStoreFromEnv('jirapulse-data');
  await seedAdminToken(ADMIN_KEY);
  const creds = await seedJiraCreds(CREDS_KEY);
  if (creds === 'skipped') console.warn('WARNING: JP_SEED_JIRA_EMAIL and JP_SEED_JIRA_TOKEN must both be set — Jira credentials not seeded');
  if (creds === 'seeded') console.log('Jira read-only credentials seeded from the environment');
  ready = true;
  console.log(`jirapulse relay initialized (store: ${storeKind()})`);
}

function plain(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

/* startListening: initialize, then node:http on JP_PORT/JP_BIND */
export async function startServer(opts?: { dataDir?: string; port?: number; bindIp?: string }): Promise<void> {
  if (!opts?.dataDir && !process.env.JP_VALKEY_URL) {
    console.warn('WARNING: JP_VALKEY_URL is not set — using the single-process JSON-file store. ' +
      'Never run more than one replica in this mode.');
  }
  await initRelay({ dataDir: opts?.dataDir });

  const port = opts?.port ?? Number(process.env.JP_PORT || 8787);
  const bindIp = opts?.bindIp || process.env.JP_BIND || '127.0.0.1';

  const server = createServer((req, res) => {
    const path = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && path === '/healthz') { plain(res, 200, 'ok'); return; }
    if (req.method === 'GET' && path === '/readyz') {
      if (draining) { plain(res, 503, 'draining'); return; }
      storePing().then(
        (ok) => plain(res, ok ? 200 : 503, ok ? 'ready' : 'store unavailable'),
        () => plain(res, 503, 'store unavailable'),
      );
      return;
    }
    const chunks: Buffer[] = [];   /* bodies are tiny (admin cmds); 1 MiB cap */
    let len = 0;
    let tooLarge = false;
    req.on('data', (c: Buffer) => {
      if (tooLarge) return;
      len += c.length;
      if (len > 1_048_576) {
        tooLarge = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end('{"error":"body too large"}');
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('error', () => { try { res.destroy(); } catch { /* noop */ } });
    req.on('end', () => {
      if (tooLarge) return;
      const body = chunks.length ? Buffer.concat(chunks) : null;
      fetchHandler(req, body)
        .then((resp) => respond(res, resp))
        .catch((e) => {
          console.error('request failed:', req.method, path, String(e && e.message || e));
          try {
            if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'internal error' }));
          } catch { /* client gone */ }
        });
    });
  });
  /* behind the ingress: keep-alive must outlive the proxy's idle timeout */
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 180_000;   /* Jira aggregates can take a while */

  await new Promise<void>((res, rej) => {
    server.once('error', rej);
    server.listen(port, bindIp, () => res());
  });
  console.log(`jirapulse relay listening on ${bindIp}:${port}`);

  /* graceful shutdown: readiness fails first (endpoints drop), in-flight
     requests finish, then the store connection closes */
  const shutdown = (sig: string) => {
    if (draining) return;
    draining = true;
    console.log(`${sig} received — draining`);
    const grace = Number(process.env.JP_SHUTDOWN_GRACE_MS || 20_000);
    const hard = setTimeout(() => process.exit(0), grace);
    hard.unref();
    server.close(() => {
      closeStore().finally(() => process.exit(0));
    });
    server.closeIdleConnections();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

/* run directly: `node cors-relay-node/server.ts` */
const isMain =
  !!process.argv[1] &&
  fileURLToPath(import.meta.url) === path5.resolve(process.argv[1]);
if (isMain) {
  startServer().catch((e) => { console.error('relay start failed:', e); process.exit(1); });
}
