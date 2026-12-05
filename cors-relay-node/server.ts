/* ── JiraPulse relay server for the app container (Node, no deps) ───────
   Adapts the same relay-source fetch() handler that runs on Val Town (and
   is prepared for Cloudflare Workers in cors-relay-cf) to a plain
   node:http server so the WHOLE app (pages + backend) can live in a
   single container behind the container nginx.

   Runtime design (all set via env — none baked in the repo):
     JP_PORT            listen port            (default 8787)
     JP_BIND            listen address         (default 127.0.0.1 — localhost only;
                                               the container nginx proxies /api/)
     JP_DATA_DIR        state directory        (default <cwd>/jirapulse-data;
                                               MUST be a mounted volume)
     JP_SEED_ADMIN_TOKEN one-time admin token  (applied only if the store is
                                               empty; rotate afterwards with
                                               auth/admin flows)
     SMTP_USER/SMTP_PASS/EMAIL_FROM/SMTP_HOST/SMTP_PORT  org mailbox

   Client IP: the relay reads X-Forwarded-For / X-Real-IP. The container
   nginx must set these headers from the ORIGINAL client (see DEPLOYMENT.md
   §3/nginx snippet) so rate limiting keys on real users. */

import { createServer, IncomingMessage, ServerResponse } from "node:http";
import * as path5 from "node:path";
import { fileURLToPath } from "node:url";
import { bindBlob, seedAdminToken } from "./blob.ts";
import readRelayHandler, { ADMIN_KEY } from "./relay-source.ts";

let ready = false;

function endpointOf(req: IncomingMessage): string {
  const host = String(req.headers.host || 'localhost');
  return new URL('http://' + host + '/' + (req.url || '/')).origin;
}

/* convert a node request into the standard fetch(Request) the relay speaks */
function toRequest(endpoint: string, req: IncomingMessage, body: string | null): Request {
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

async function respond(res: ServerResponse, resp: Response): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  resp.headers.forEach((v, k) => {
    const arr = headers[k];
    if (arr === undefined) headers[k] = v;
    else if (Array.isArray(arr)) arr.push(v);
    else headers[k] = [arr, v];
  });
  const bodyText = await resp.text();
  res.writeHead(resp.status, resp.statusText, headers);
  if (bodyText.length) res.end(bodyText);
  else res.end();
}

/* the whole backend: one fetch(Request) → Response call */
export async function relayFetch(req: Request): Promise<Response> {
  if (!ready) throw new Error('relay server not initialized (call initRelay/startServer)');
  return await readRelayHandler(req);
}

/* adapt a node IncomingMessage to the fetch(Request) the relay speaks */
export async function fetchHandler(req: IncomingMessage, body: string | null): Promise<Response> {
  const endpoint = endpointOf(req);
  return await relayFetch(toRequest(endpoint, req, body));
}

/* initialize storage + one-time admin seed without listening (tests, embedders) */
export async function initRelay(opts?: { dataDir?: string }): Promise<void> {
  if (ready) return;
  const dir = opts?.dataDir || process.env.JP_DATA_DIR || 'jirapulse-data';
  bindBlob(dir);
  await seedAdminToken(ADMIN_KEY);
  ready = true;
  console.log(`jirapulse relay initialized (data dir: ${dir})`);
}

/* startListening: initialize, then node:http on JP_PORT/JP_BIND */
export async function startServer(opts?: { dataDir?: string; port?: number; bindIp?: string }): Promise<void> {
  await initRelay({ dataDir: opts?.dataDir });

  const port = opts?.port ?? Number(process.env.JP_PORT || 8787);
  const bindIp = opts?.bindIp || process.env.JP_BIND || '127.0.0.1';

  const server = createServer((req, res) => {
    const chunks: number[] = [];   /* bodies are tiny (admin cmds); 1 MiB cap */
    let len = 0;
    req.on('data', (c: any) => {
      len += c.length;
      if (len > 1_048_576) { res.writeHead(413); res.end('{"error":"body too large"}'); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('error', () => { try { res.destroy(); } catch { /* noop */ } });
    req.on('end', () => {
      const bodyStr = chunks.length ? Buffer.concat(chunks).toString('utf8') : null;
      fetchHandler(req, bodyStr)
        .then((resp) => respond(res, resp))
        .catch((e) => {
          try {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: String(e && e.message || e) }));
          } catch { /* client gone */ }
        });
    });
  });

  await new Promise<void>((res, rej) => {
    server.once('error', rej);
    server.listen(port, bindIp, () => res());
  });
  console.log(`jirapulse relay listening on ${bindIp}:${port}`);
}

/* run directly: `node cors-relay-node/server.ts` */
const isMain =
  !!process.argv[1] &&
  fileURLToPath(import.meta.url) === path5.resolve(process.argv[1]);
if (isMain) {
  startServer().catch((e) => { console.error('relay start failed:', e); process.exit(1); });
}
