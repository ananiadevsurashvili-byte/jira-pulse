/**
 * JiraPulse — backend ("relay") for Jira Cloud, served same-origin at /api/
 * by the company Kubernetes ingress (separate Deployment, shared Valkey store).
 * ============================================================================
 * TWO roles in one val:
 *
 * 1) CORS PROXY (unchanged behavior): browsers cannot call the Jira Cloud REST
 *    API directly from a GitHub Pages site (Jira sends no CORS headers), so
 *    requests must pass through a relay. Forwards the Authorization header
 *    verbatim so every visitor uses their own Jira credentials.
 *
 * 2) PUBLISH BACKEND: stores the *publish configuration* (which boards are
 *    published + the chart layout) in the shared store so that viewers on
 *    ANY device see the boards immediately after signing in — no localStorage
 *    per-browser store, no admin republish needed for data freshness.
 *    The DATA itself is never stored: viewers always get live Jira numbers
 *    fetched through this relay at view time (optionally with the admin's
 *    stored read-only credentials when the viewer has none of their own).
 *
 * Commands (JSON responses):
 *   ?cmd=ping                                   → { ok }
 *   ?cmd=config:get                             → full publish config or { config:null }
 *   ?cmd=publish:set   (POST body: config)      → overwrites the whole config [admin only]
 *   ?cmd=publish:clear                          → removes the config          [admin only]
 *   ?cmd=board&bid=<id>&mode=<light|full>       → live issues for one board   [public]
 *   ?cmd=desk&project=<KEY>&domain=<host>       → live Service Desk issues for one
 *                                                 project, excluding label "Internal"
 *                                                 (Logistics viewer page)      [public]
 *
 * Admin auth for writes: the request must carry the publish-admin token.
 * The token is a shared secret minted when the admin publishes; it is sent as
 * "x-jp-admin" header (POST) and checked against the token stored WITH the
 * config (rotate-on-publish keeps it in sync between app + relay).
 *
 * Deployed endpoint (same origin as the pages):
 *   https://jirapulse.caucasusauto.com/api/   (test: jirapulse-test.caucasusauto.com)
 */
import { blob } from "./blob.ts";
import {
  CORS_HEADERS, CREDS_KEY, DESK_EXTRA_KEY, DESK_PROJECTS, ORG_EMAIL_DOMAIN, json,
  SyncGateTimeout, UPSTREAM_PAGE_BYTES, anonIssueAllowed, commentIsPublic,
  makeSyncGate, readJsonCapped, readTextCapped, sha256Hex, singleFlightRead,
} from "./shared.ts";
import { deskProjects, handleDeskAttachCmd, handleDeskCmd, handleDeskSlaCmd, resetDeskProjectsCache } from "./desk.ts";
import {
  anonSessionGate, authSession, dropSession, isAdminEmail, mintSession,
  orgEmailOk, peekSession, sessionPublic, sessionsEnforced, setEnforceFlag,
  startEmailCode, verifyEmailCode, verifyGoogleIdToken,
  bumpConfigEpoch, onConfigEpochChange, syncConfigEpoch,
} from "./auth.ts";
import { readMailConfig, saveMailConfig, mailConfigComplete } from "./email.ts";

const ALLOWED_HOST = /(^|\.)atlassian\.net$/i;

/* store keys (prefixed: the store may be shared) */
const PUB_KEY = "jirapulse_publish_v1";
export const ADMIN_KEY = "jirapulse_publish_admin_v1";
/* SLA goals shared by the logistics admin dashboard + public desk task list.
   Admin sets them once (?cmd=sla:set, x-jp-admin guarded); both surfaces read
   ?cmd=sla:get so the computed in/out-of-SLA numbers always match. No blobs →
   these defaults (the goals the user set in JSM: 2h response · 30h resolution). */
const SLA_KEY = "jirapulse_sla_goals_v1";
const DEFAULT_SLA_GOALS = { respHours: 2, resHours: 30 };


/* board response blob-cache for ?cmd=board: one board payload costs a full
   Jira chain (board context + filter + paginated search with changelog),
   and the pub master-boards replay it for EVERY published board on every
   load. Caching the finished payload makes master-all / revisits near-
   instant; ?fresh=1 bypasses and re-syncs (viewer-controlled freshness). */
const BOARD_CACHE_KEY = "jirapulse_board_cache_v2";
/* 10 min keeps hourly-style dashboards honest while collapsing the burst
   of N+1 synchronous requests a master-all load produces into one chain
   per board per window. */
const BOARD_CACHE_TTL = 10 * 60 * 1000;
/* ── global board live-sync gate (OOM hardening, 21 Dec) ───────────────
   Same factory + same rationale as the desk gate (desk.ts): N viewers
   opening N different boards/windows must never run N parallel multi-
   page downloads. Board pages are slimmer (no comment threads), so its
   own budget of 2 live syncs per process is enough. On gate timeout the
   caller answers 503 + Retry-After instead of stacking memory. */
export const { gate: boardSyncGate, run: boardSyncRun } = makeSyncGate(
  'board', 2, 45_000, 'JP_BOARD_SYNC_MAX_CONCURRENT', 'JP_BOARD_SYNC_WAIT_MS');

/* "Change Request Complexity" custom-field id: Jira instance-bound but
   effectively static, so the expensive /rest/api/3/field catalog scan
   runs at most once per day instead of on every ?cmd=board hit. */
const COMPLEXITY_FIELD_KEY = "jirapulse_complexity_field_v1";
const COMPLEXITY_FIELD_TTL = 24 * 60 * 60 * 1000;

/* Admin auth: the shared secret lives ONLY in blob storage (ADMIN_KEY) — it is
   never hardcoded in this source and never shipped to browsers. When the blob
   holds no token the relay FAILS CLOSED: every admin-gated command returns 401
   until an operator seeds a token (first boot: JP_SEED_ADMIN_TOKEN from the
   Vault-backed Secret, set-if-absent; rotation via ?cmd=admin:rotate with the
   current token). */


/* constant-time admin-token comparison: both sides are hashed and the digests
   compared byte-by-byte, so response timing never leaks how many leading
   characters of a guessed token were correct. */
async function tokenMatches(given: string, stored: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(String(given || ''))),
    crypto.subtle.digest('SHA-256', enc.encode(String(stored || ''))),
  ]);
  const av = new Uint8Array(a);
  const bv = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < av.length; i++) diff |= av[i] ^ bv[i];
  return diff === 0;
}

/* Admin check: the stored token is the ONLY source of truth. A missing or
   empty stored token fails closed (never compares against an empty string,
   which would let a header-less request match). */
async function adminAuthed(request: Request): Promise<boolean> {
  let stored = "";
  try { stored = String((await blob.getJSON(ADMIN_KEY)) || ""); } catch { stored = ""; }
  if (!stored) return false;
  const token = request.headers.get('x-jp-admin') || '';
  return await tokenMatches(token, stored);
}

/* ── CORS: approved frontend origins only ─────────────────────────────
   Browsers on any other origin get no Access-Control-Allow-Origin header,
   so their response is blocked. Non-browser clients are not affected by
   CORS at all — it is a browser policy, NOT authentication; every
   sensitive command enforces its own auth regardless. Add the
   organization's own domain(s) here when the app moves onto company
   hosting (GitLab Pages / Kubernetes ingress). */
const APPROVED_ORIGIN_RE = new RegExp(
  '^https://(ananiadevsurashvili-byte\\.github\\.io|anania\\.devsurashvili\\.gitlab\\.io' +
  '|jirapulse(-test)?\\.caucasusauto\\.com)$' +
  '|^https?://(localhost|127\\.0\\.0\\.1)(:\\d+)?$', 'i');

function applyCors(request: Request, resp: Response): Response {
  const origin = request.headers.get('origin') || '';
  const h = new Headers(resp.headers);
  h.delete('access-control-allow-origin');
  if (origin && APPROVED_ORIGIN_RE.test(origin)) {
    h.set('Access-Control-Allow-Origin', origin);
    h.append('Vary', 'Origin');
  }
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h });
}

/* ── two-tier rate limiting (30 Nov round 3) ──────────────────────────
   Tier 1 — per-instance in-memory buckets (fast, best-effort): blunts
   floods and runaway loops inside one val isolate.
   Tier 2 — centralized blob-backed fixed-window budget for the
   abuse-critical scopes. Live probing (22 requests with rotating spoofed
   sources) proved Tier 1 alone cannot produce a global budget on Val
   Town's multi-isolate runtime, so the scopes that matter for account
   security (Google sign-in, email-code sending + verification, session
   commands, admin writes) are ALSO bounded account-wide.
   Tier 2 counters are EXACT across replicas (one atomic INCR+PEXPIRE per
   identity/scope window on the shared store) and fail OPEN on storage
   outage — throttling is protection, not authentication; the in-memory
   tier still applies. Data read scopes stay Tier-1-only so a page view
   never pays a store write. */
const RATE_LIMITS: Record<string, { limit: number; windowMs: number }> = {
  proxy: { limit: 240, windowMs: 60_000 },
  board: { limit: 120, windowMs: 60_000 },
  desk: { limit: 60, windowMs: 60_000 },
  deskAttach: { limit: 240, windowMs: 60_000 },
  deskSla: { limit: 240, windowMs: 60_000 },
  lgPing: { limit: 20, windowMs: 60_000 },
  lgStats: { limit: 60, windowMs: 60_000 },
  write: { limit: 20, windowMs: 60_000 },
  read: { limit: 120, windowMs: 60_000 },
  authGoogle: { limit: 30, windowMs: 60_000 },
  authEmailStart: { limit: 6, windowMs: 60_000 },
  authEmailVerify: { limit: 12, windowMs: 60_000 },
  auth: { limit: 60, windowMs: 60_000 },
};
const WRITE_CMDS = new Set([
  'publish:set', 'publish:clear', 'creds:set', 'sla:set', 'admin:rotate',
  'desk:allow', 'desk:disallow', 'auth:enforce', 'mail:config',
]);
const rateBuckets = new Map<string, { n: number; resetAt: number }>();

/* Rate limits are keyed by VERIFIED identity first (Phase 4.1 of the 18 Nov
   review): the session-token hash when the caller presents one, falling
   back to the client IP only for session-less callers. The old raw
   X-Forwarded-For key alone let anyone spoof arbitrary source IPs (and
   poison other clients' buckets) by sending a made-up header. */
/* Rate-limit identity (M2, 30 Nov review): ONLY a session token that
   actually validates against the session store may key a bucket. The old
   logic hashed ANY x-jp-session header, so rotating junk token strings
   created fresh buckets and shed the intended request budget. Junk or
   absent tokens fall back to the trusted source IP. Authentication
   endpoints (and auth:enforce) are keyed by IP only — they are pre-session
   by definition, so their abuse budgets cannot be moved by caller-chosen
   strings at all. */
const AUTH_SCOPE_CMDS = new Set([
  'auth:google', 'auth:email-start', 'auth:email-verify',
  'auth:whoami', 'auth:signout', 'auth:enforce',
]);
/* Tier 2 (centralized) storage + scope set */
const RL_GLOBAL_KEY = "jirapulse_rl_global_v1";
const GLOBAL_SCOPES = new Set(["write", "authGoogle", "authEmailStart", "authEmailVerify", "auth"]);
async function globalLimit(identity: string, scope: string, limit: number, windowMs: number): Promise<boolean> {
  if (!GLOBAL_SCOPES.has(scope)) return false;
  try {
    const n = await blob.incrWindow(RL_GLOBAL_KEY + ':' + identity + '|' + scope, windowMs);
    return n > limit;
  } catch {
    return false;   /* storage outage → Tier 2 disabled (open); Tier 1 still applies */
  }
}
/* 30 Nov round 3 — trusted forwarded-IP handling (k8s: HAProxy ingress).
   The cluster ingress APPENDS the address it received the connection from
   at the very END of X-Forwarded-For, so the rightmost entry is set by
   trusted infrastructure and is NOT controllable by the caller. If a
   trusted L7 proxy sits in front of the ingress (e.g. a CDN edge), its hop
   is the rightmost one instead — SHARED by every caller — so such hops are
   skipped. Rule: walk the chain from the right, skip hops inside the
   trusted proxy ranges (built-in CDN edge list + JP_TRUSTED_PROXY_CIDRS),
   and use the first remaining value. Client-supplied values sit to the LEFT and
   can never reach the trusted zone. If every value is a platform hop
   (junk crafted from edge ranges), the identity degrades to the SHARED
   'ip:unknown' bucket — throttled together, never unlimited. x-real-ip is
   only consulted when no XFF chain exists (the edge strips caller-set
   values — verified live: a spoofed x-real-ip arrived as null). */
const TRUSTED_EDGE_CIDRS = [
  /* operator-supplied trusted proxies in front of the ingress (comma list) */
  ...String((globalThis as any).process?.env?.JP_TRUSTED_PROXY_CIDRS || '').split(',').map((x: string) => x.trim()).filter(Boolean),
  /* Cloudflare published edge ranges (harmless when no CDN is in front) */
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22',
  '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20',
  '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32',
  '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
];
function parseIpBytes(ip: string): number[] | null {
  if (ip.includes(':')) {
    const parts = ip.split('::');
    if (parts.length > 2) return null;
    const head = parts[0] ? parts[0].split(':') : [];
    const tail = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
    const fill = 8 - head.length - tail.length;
    if (parts.length === 2 && fill < 1) return null;
    const groups: string[] = parts.length === 2 ? [...head, ...Array(fill).fill('0'), ...tail] : head;
    if (groups.length !== 8) return null;
    const bytes: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      const v = parseInt(g, 16);
      bytes.push((v >> 8) & 0xff, v & 0xff);
    }
    return bytes;
  }
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const b = m.slice(1).map(Number);
  if (b.some((x) => x > 255)) return null;
  return b;
}
function ipInCidr(ip: string, cidr: string): boolean {
  const slash = cidr.indexOf('/');
  const range = slash < 0 ? cidr : cidr.slice(0, slash);
  const bits = slash < 0 ? (range.includes(':') ? 128 : 32) : Number(cidr.slice(slash + 1));
  const p = parseIpBytes(ip), c = parseIpBytes(range);
  if (!p || !c || p.length !== c.length) return false;
  for (let i = 0; i < p.length; i++) {
    const lo = i * 8;
    if (bits >= lo + 8) {
      if (p[i] !== c[i]) return false;
    } else if (bits > lo) {
      const mask = (0xff << (8 - (bits - lo))) & 0xff;
      return (p[i] & mask) === (c[i] & mask);
    } else break;
  }
  return true;
}
function isTrustedEdgeIp(ip: string): boolean {
  for (const cidr of TRUSTED_EDGE_CIDRS) if (ipInCidr(ip, cidr)) return true;
  return false;
}
function clientIpIdentity(request: Request): string {
  const xff = (request.headers.get('x-forwarded-for') || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (xff.length === 0) {
    const real = (request.headers.get('x-real-ip') || 'unknown').trim();
    return 'ip:' + (real || 'unknown');   /* no chain → edge-set x-real-ip (caller-set values are stripped live) */
  }
  if (xff.length === 1) return 'ip:' + xff[0];   /* single value = appended by the platform = true client */
  for (let i = xff.length - 1; i >= 0; i--) {
    if (i > 0 && isTrustedEdgeIp(xff[i])) continue;        /* platform hop — skip it */
    if (isTrustedEdgeIp(xff[i])) break;                    /* entry 0 is itself an edge IP → junk */
    return 'ip:' + xff[i];                                 /* first non-platform hop from the right */
  }
  return 'ip:unknown';   /* platform-only chain → SHARED bucket (never spoofable, never free) */
}
async function rateIdentity(request: Request, cmd: string): Promise<string> {
  if (AUTH_SCOPE_CMDS.has(cmd)) return clientIpIdentity(request);
  const tok = (request.headers.get('x-jp-session') || '').trim();
  if (tok && (await peekSession(request))) {
    return 's:' + (await sha256Hex(tok)).slice(0, 24);
  }
  return clientIpIdentity(request);
}
async function rateLimit(request: Request): Promise<boolean> {
  const u = new URL(request.url);
  const cmd = u.searchParams.get('cmd') || '';
  const scope = cmd
    ? (WRITE_CMDS.has(cmd) ? 'write'
      : cmd === 'board' ? 'board'
      : cmd === 'desk' ? 'desk'
      : cmd === 'deskAttach' ? 'deskAttach'
      : cmd === 'deskSla' ? 'deskSla'
      : cmd === 'lgPing' ? 'lgPing'
      : cmd === 'lgStats' ? 'lgStats'
      : cmd === 'auth:google' ? 'authGoogle'
      : cmd === 'auth:email-start' ? 'authEmailStart'
      : cmd === 'auth:email-verify' ? 'authEmailVerify'
      : cmd === 'auth:whoami' || cmd === 'auth:signout' ? 'auth'
      : 'read')
    : 'proxy';
  const cfg = RATE_LIMITS[scope];
  if (!cfg) return false;
  const identity = await rateIdentity(request, cmd);
  const now = Date.now();
  if (rateBuckets.size > 10_000) {
    for (const [k, b] of rateBuckets) if (b.resetAt <= now) rateBuckets.delete(k);
    if (rateBuckets.size > 10_000) rateBuckets.clear();
  }
  const key = identity + '|' + scope;
  const b = rateBuckets.get(key);
  if (!b || b.resetAt <= now) {
    rateBuckets.set(key, { n: 1, resetAt: now + cfg.windowMs });
    return await globalLimit(identity, scope, cfg.limit, cfg.windowMs);
  }
  b.n += 1;
  if (b.n > cfg.limit) return true;
  return await globalLimit(identity, scope, cfg.limit, cfg.windowMs);
}

/* ────────────────────────── entrypoint ────────────────────────── */
async function handler(request: Request): Promise<Response> {
  /* cross-replica cache coherence: drop stale config caches if another
     replica changed shared config since this process last looked */
  if (request.method !== 'OPTIONS') await syncConfigEpoch();
  const resp = await route(request);
  return applyCors(request, resp);
}

async function route(request: Request): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (await rateLimit(request)) return json({ error: 'too many requests' }, 429);
  const u = new URL(request.url);

  /* ── publish backend commands ── */
  const cmd = u.searchParams.get('cmd');
  if (cmd) {
    try {
      if (cmd === 'ping') return json({ ok: true, ts: Date.now() });

      if (cmd === 'config:get') {
        const cfg = await blob.getJSON(PUB_KEY);
        return json({ config: cfg ?? null });
      }

      if (cmd === 'publish:set') {
        if (!(await adminAuthed(request))) return json({ error: 'admin auth required' }, 401);
        let body: unknown;
        try { body = await request.json(); } catch { return json({ error: 'invalid JSON body' }, 400); }
        if (!body || typeof body !== 'object') return json({ error: 'config must be an object' }, 400);
        await blob.setJSON(PUB_KEY, body);
        await bumpConfigEpoch();
        /* anonymous proxy reads scope themselves against the published
           boards — rebuild the derived project allowlist in the background */
        publishedProjects(true).catch(() => { /* best-effort */ });
        return json({ ok: true, savedAt: Date.now() });
      }

      if (cmd === 'publish:clear') {
        if (!(await adminAuthed(request))) return json({ error: 'admin auth required' }, 401);
        await blob.setJSON(PUB_KEY, null);
        await bumpConfigEpoch();
        /* nothing is published anymore → anonymous reads shrink to the
           built-in desk projects immediately */
        _pubProjectsCache = { set: new Set(DESK_PROJECTS), freshUntil: Date.now() + PUB_PROJECTS_TTL, lastFailAt: 0 };
        return json({ ok: true });
      }

      if (cmd === 'creds:set') {
        if (!(await adminAuthed(request))) return json({ error: 'admin auth required' }, 401);
        const body = await request.json().catch(() => null);
        if (!body?.domain || !body?.email || !body?.token) return json({ error: 'domain, email and token required' }, 400);
        await blob.setJSON(CREDS_KEY, {
          domain: String(body.domain),
          email: String(body.email),
          token: String(body.token),
          savedAt: Date.now(),
        });
        await bumpConfigEpoch();
        return json({ ok: true });
      }

      /* live board data for published viewers:
         ?cmd=board&bid=<boardId>&mode=light|full&domain=<host>
         Authorization header: the VIEWER's own Jira creds when they have them
         (preferred — zero stored credentials); if absent, falls back to the
         admin's stored read-only Jira credentials (set once via creds:set). */
      if (cmd === 'board') {
        return await handleBoardCmd(u, request);
      }

      if (cmd === 'desk') {
        return await handleDeskCmd(u, request);
      }

      /* attachments for ONE issue (logistics task card popup) */
      if (cmd === 'deskAttach') {
        return await handleDeskAttachCmd(u, request);
      }

      /* JSM-native SLA clocks for ONE issue (logistics task lists).
         Reads the same service-desk SLA data Jira shows in the agent view
         (Time to first response / Time to resolution cycles) — the client
         renders GREEN/RED from Jira's own verdict instead of re-computing
         an approximation. */
      if (cmd === 'deskSla') {
        return await handleDeskSlaCmd(u, request);
      }

      /* lightweight login-activity tracking (logistics admin dashboard):
         POST ?cmd=lgPing  body {email}  → upsert one visitor record
         GET  ?cmd=lgStats            → sorted activity + active/today counts */
      if (cmd === 'lgPing') {
        return await handleLgPing(request);
      }
      if (cmd === 'lgStats') {
        return await handleLgStats(request);
      }

      /* ── SLA goals (logistics desk) ──
         GET  ?cmd=sla:get          → { goals: { respHours, resHours } }
         POST ?cmd=sla:set          body { respHours, resHours } (hours, admin token) */
      if (cmd === 'sla:get') {
        const goals = await blob.getJSON(SLA_KEY);
        return json({ ok: true, goals: goals ?? DEFAULT_SLA_GOALS });
      }
      if (cmd === 'sla:set') {
        if (!(await adminAuthed(request))) return json({ error: 'admin auth required' }, 401);
        const body = await request.json().catch(() => null);
        const rh = Number(body?.respHours), sh = Number(body?.resHours);
        if (!isFinite(rh) || rh <= 0 || rh > 24 * 30 || !isFinite(sh) || sh <= 0 || sh > 24 * 180) {
          return json({ error: 'respHours/resHours must be positive hours' }, 400);
        }
        const goals = { respHours: rh, resHours: sh, savedAt: Date.now() };
        await blob.setJSON(SLA_KEY, goals);
        return json({ ok: true, goals });
      }

      /* rotate the publish-admin token: requires the CURRENT valid token in
         x-jp-admin plus { newToken } in the JSON body. Use it whenever the
         shared secret may have leaked (it is never shipped in the app bundle). */
      if (cmd === 'admin:rotate') {
        if (!(await adminAuthed(request))) return json({ error: 'admin auth required' }, 401);
        const body = await request.json().catch(() => null);
        const next = String(body?.newToken || '');
        if (!/^[A-Za-z0-9_\-]{24,96}$/.test(next)) {
          return json({ error: 'newToken must be 24-96 chars of [A-Za-z0-9_-]' }, 400);
        }
        /* atomic: rotate only if the stored token is STILL the one that
           authorized this request (two concurrent rotations cannot both win) */
        const presented = request.headers.get('x-jp-admin') || '';
        let rotated = false;
        await blob.update(ADMIN_KEY, async (cur: any) => {
          rotated = false;
          if (!cur || !(await tokenMatches(presented, String(cur)))) return undefined;
          rotated = true;
          return next;
        });
        if (!rotated) return json({ error: 'admin token changed concurrently — retry with the current token' }, 409);
        return json({ ok: true, rotatedAt: Date.now() });
      }
      if (cmd === 'mail:config') {
        /* admin-only: store (partially update) the ORG mailbox OAuth config
           used by the Gmail-REST Stage-1 sender. Only fingerprints/booleans
           are ever returned — never the stored secrets. Admin SESSION or
           admin token both work (same dual check as auth:enforce). */
        const sessM = await authSession(request);
        if (!(!!sessM && sessM.admin === true) && !(await adminAuthed(request))) {
          return json({ error: 'admin auth required' }, 401);
        }
        const body = await request.json().catch(() => null);
        const saved = await saveMailConfig({
          clientId: body?.clientId,
          clientSecret: body?.clientSecret,
          refreshToken: body?.refreshToken,
          from: body?.from,
        });
        return json({ ok: true, configured: mailConfigComplete(saved), from: saved.from || null });
      }
      if (cmd === 'mail:status') {
        /* admin-only: is the org mailbox sender configured? (no secrets) */
        const sessS = await authSession(request);
        if (!(!!sessS && sessS.admin === true) && !(await adminAuthed(request))) {
          return json({ error: 'admin auth required' }, 401);
        }
        const cfg = await readMailConfig();
        return json({ ok: true, configured: mailConfigComplete(cfg), from: cfg?.from || null });
      }

      /* ── session backend (18 Nov review, Phase 2) ──
         POST ?cmd=auth:google        {credential}         → verified Google sign-in
         POST ?cmd=auth:email-start   {email}              → random code by email
         POST ?cmd=auth:email-verify  {email, code}        → session on success
         GET  ?cmd=auth:whoami        x-jp-session header  → { email, admin, ... }
         POST ?cmd=auth:signout       x-jp-session header  → destroys the session
         POST ?cmd=auth:enforce       {on} (admin session or admin token)
             → legacy-compat switch:
             ON = anonymous stored-cred data reads require a valid session;
             OFF (default) = legacy clients keep working (GitHub Pages). */
      if (cmd === 'auth:google') {
        const body = await request.json().catch(() => null);
        const credential = String(body?.credential || '');
        if (!credential) return json({ error: 'credential required' }, 400);
        try {
          const id = await verifyGoogleIdToken(credential);
          const token = await mintSession(id.email, 'google');
          return json({ ok: true, sessionToken: token, email: id.email, admin: isAdminEmail(id.email) });
        } catch (e) {
          return json({ error: 'Google sign-in rejected: ' + String((e as Error)?.message || 'invalid token') }, 401);
        }
      }
      if (cmd === 'auth:email-start') {
        const body = await request.json().catch(() => null);
        const email = String(body?.email || '').toLowerCase().trim();
        if (!orgEmailOk(email)) return json({ error: 'an @' + ORG_EMAIL_DOMAIN + ' address is required' }, 400);
        try {
          await startEmailCode(email, 'Your JiraPulse access code');
          return json({ ok: true, sentTo: email });
        } catch (e) {
          /* 503 (not 502): some gateways replace 502 bodies with their own
             error page, which would hide the JSON the frontend needs. */
          return json({
            error: String((e as Error)?.message || 'email delivery failed'),
            activating: (e as any)?.activating === true,
          }, 503);
        }
      }
      if (cmd === 'auth:email-verify') {
        const body = await request.json().catch(() => null);
        const email = String(body?.email || '').toLowerCase().trim();
        const code = String(body?.code || '').trim();
        if (!orgEmailOk(email) || !/^\d{6}$/.test(code)) return json({ error: 'email and 6-digit code required' }, 400);
        if (!(await verifyEmailCode(email, code))) return json({ error: 'wrong or expired code' }, 401);
        const token = await mintSession(email, 'email');
        return json({ ok: true, sessionToken: token, email, admin: isAdminEmail(email) });
      }
      if (cmd === 'auth:whoami') {
        const sess = await authSession(request);
        if (!sess) return json({ error: 'no valid session' }, 401);
        return json({ ok: true, ...sessionPublic(sess) });
      }
      if (cmd === 'auth:signout') {
        await dropSession(request);
        return json({ ok: true });
      }
      if (cmd === 'auth:enforce') {
        /* Runbook alignment (30 Nov review): either a VERIFIED ADMIN SESSION
           (allowlisted admin email, relay-decided) or the shared x-jp-admin
           secret may flip the enforcement flag. */
        const sess = await authSession(request);
        const adminSession = !!sess && sess.admin === true;
        if (!adminSession && !(await adminAuthed(request))) {
          return json({ error: 'admin auth required' }, 401);
        }
        const body = await request.json().catch(() => null);
        const on = body?.on === true;
        await setEnforceFlag(on);
        return json({ ok: true, enforced: on });
      }

      /* desk allowlist: let the admin publish additional service-desk
         projects for anonymous desk reads (e.g. a second department desk)
         without a redeploy. desk:allow adds, desk:disallow removes; the
         merged set is DESK_PROJECTS + the blob's extra list. */
      if (cmd === 'desk:allow' || cmd === 'desk:disallow') {
        if (!(await adminAuthed(request))) return json({ error: 'admin auth required' }, 401);
        const body = await request.json().catch(() => null);
        const project = String(body?.project || '').trim().toUpperCase();
        /* both selector forms: letter-started project KEY or numeric Jira
           project id — publishing the ID survives any future key rename */
        if (!/^([A-Z][A-Z0-9_]{1,9}|\d{1,10})$/.test(project)) {
          return json({ error: 'invalid project key' }, 400);
        }
        let set = new Set<string>();
        try {
          await blob.update(DESK_EXTRA_KEY, (b: any) => {
            set = new Set<string>((b && Array.isArray(b.projects)) ? b.projects.map((p: any) => String(p)) : []);
            if (cmd === 'desk:allow') set.add(project); else set.delete(project);
            return { projects: [...set], savedAt: Date.now() };
          });
        } catch { return json({ error: 'store write failed' }, 500); }
        await bumpConfigEpoch();
        resetDeskProjectsCache();
        return json({ ok: true, deskProjects: [...DESK_PROJECTS, ...set].sort() });
      }

      return json({ error: 'unknown cmd: ' + cmd }, 400);
    } catch (e) {
      /* shared store briefly unreachable (e.g. Valkey restart): retryable 503,
         no internal detail */
      if (/^(ValkeyError|Error): (valkey:|store )|ECONNREFUSED|ECONNRESET|EAI_AGAIN/.test(String(e))) {
        return new Response(JSON.stringify({ error: 'storage temporarily unavailable — retry shortly' }), {
          status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '5', ...CORS_HEADERS },
        });
      }
      return json({ error: 'command failed', detail: String(e) }, 500);
    }
  }

  /* ── plain CORS proxy (unchanged) ── */
  return await handleProxy(request, u);
}

/* ─────────────────── live board fetch for viewers ─────────────────── */
/* Uses the SAME multi-strategy approach as the app: board context (filter
   JQL + project keys) → project-wide JQL search with changelog (full data)
   → board issue endpoint fallback. Runs server-side so viewers pay only one
   round-trip and get a normalised { issues, hasChangelog } payload back. */
async function handleBoardCmd(u: URL, request: Request): Promise<Response> {
  const bid = parseInt(u.searchParams.get('bid') || '', 10);
  if (!bid || bid < 1) return json({ error: 'invalid bid' }, 400);
  const mode = u.searchParams.get('mode') === 'full' ? 'full' : 'light';
  const domainParam = (u.searchParams.get('domain') || '').trim();
  /* captured before the creds block reassigns authHeader — viewers bringing
     their own Authorization get live fetches that must NOT pollute the
     shared blob cache (it is served to every other caller) */
  const hadViewerAuth = !!request.headers.get('authorization');

  /* credentials: viewer's own Authorization header wins; else admin's stored creds */
  let authHeader = request.headers.get('authorization') || '';
  let domain = '';
  const stored = await blob.getJSON(CREDS_KEY);
  if (authHeader) {
    if (domainParam && /(^|\.)atlassian\.net$/i.test(domainParam)) {
      domain = domainParam;
    } else {
      domain = stored?.domain || '';
    }
  }
  if (!authHeader) {
    /* Phase 2.2 (18 Nov review): anonymous stored-cred reads REQUIRE an org
       session when enforcement is ON (fail closed); legacy clients keep
       working while the enforcement flag is OFF. */
    const gate = await anonSessionGate(request);
    if (gate instanceof Response) return gate;
    if (!stored?.domain || !stored?.email || !stored?.token) {
      return json({ error: 'no credentials available (viewer not connected and no stored creds)' }, 401);
    }
    /* published-board allowlist: an ANONYMOUS read may only touch boards the
       admin actually published — the stored read-only creds must never become
       a loophole for enumerating every board in the Jira site. Viewers who
       bring their own Authorization header are unaffected (their creds, their
       own Jira scope). */
    let allowed: Set<number>;
    try {
      const cfg = (await blob.getJSON(PUB_KEY)) as any;
      allowed = new Set<number>(((cfg && Array.isArray(cfg.boards)) ? cfg.boards : [])
        .filter((b: any) => b && b.published !== false)
        .map((b: any) => parseInt(b.boardId, 10))
        .filter((n: number) => Number.isFinite(n) && n > 0));
    } catch {
      allowed = new Set<number>();   /* config unreadable → fail closed */
    }
    if (!allowed.has(bid)) return json({ error: 'board not published' }, 403);
    authHeader = 'Basic ' + btoa(stored.email + ':' + stored.token);
    domain = stored.domain;
  }
  /* normalize scheme: app may send scheme-less "x.atlassian.net" */
  if (domain && !/^https:\/\//i.test(domain)) domain = 'https://' + domain;
  if (!domain || !/^https:\/\/[a-z0-9.-]+\.atlassian\.net$/i.test(domain)) {
    return json({ error: 'no usable Jira domain' }, 401);
  }
  const base = domain.replace(/\/+$/, '');

  /* headers for every Jira call we make below */
  const jh: Record<string, string> = {
    'Authorization': authHeader,
    'Accept': 'application/json',
    'User-Agent': 'JiraPulse-Relay/1.0',
  };
  const get = async (path: string): Promise<Response> => {
    return await fetch(base + path, {
      method: 'GET', headers: jh, redirect: 'follow',
      signal: AbortSignal.timeout(45_000),   /* Phase 4.1: no upstream hang */
    });
  };

  /* ── 0. payload blob-cache: instant replay within the TTL window ──
     Phase 3.1 (18 Nov review): the cache is AUTH-scope-partitioned. It
     holds ONLY anonymous (stored-cred) payloads — restricted issues are
     stripped from them — and only anonymous reads may consult it. A
     viewer WITH their own Authorization header must never be served the
     anonymous copy (their own Jira scope may legitimately include
     restricted issues, and their fetch must not be fed by someone else's
     cache). Keys are tenant-scoped (domain) + board + mode + the explicit
     "anon" tier, and the version was bumped (v2) so stale v1 entries are
     never read. */
  const forceFresh = u.searchParams.get('fresh') === '1';
  const boardKey = `${BOARD_CACHE_KEY}:anon:${domain.replace(/^https:\/\//i, '').toLowerCase()}:${bid}:${mode}`;
  if (!hadViewerAuth && !forceFresh) {
    try {
      /* single-flight read (OOM hardening, 21 Dec): concurrent hits of the
         SAME board key share one store round-trip + one JSON.parse burst */
      const cached = await singleFlightRead('boardread:' + boardKey, () => blob.getJSON(boardKey)) as any;
      if (cached && cached.data && cached.ts && Date.now() - cached.ts < BOARD_CACHE_TTL) {
        return json({ ...cached.data, cached: true, cacheAge: Date.now() - cached.ts });
      }
    } catch { /* missing/corrupt cache → full sync below */ }
  }

  /* ── 1. board context: type/location/config-filter/projects (all
        resolved in one round-trip wave — the filter JQL fetch used to run
        serially after the config response and stretched every uncached
        load) ── */
  const [boardResp, cfgResp, projectsResp, filterJql] = await Promise.all([
    get(`/rest/agile/1.0/board/${bid}`).catch(() => null),
    get(`/rest/agile/1.0/board/${bid}/configuration`).catch(() => null),
    get(`/rest/agile/1.0/board/${bid}/project`).catch(() => null),
    /* filter JQL: needs cfgResp settled first, so resolved inside the same
       wave instead of a separate serial wait afterwards */
    (async () => {
      let fid: string | null = null;
      try {
        const cfg = cfgResp ? await readJsonCapped(cfgResp, UPSTREAM_PAGE_BYTES) : null;
        fid = (cfg && !cfg.capped ? cfg.data?.filter?.id : null) || null;
      } catch { /* ignore */ }
      if (!fid) return '';
      try {
        const fResp = await get(`/rest/api/3/filter/${fid}`);
        if (fResp.ok) {
          const got = await readJsonCapped(fResp, UPSTREAM_PAGE_BYTES);
          return (got && !got.capped ? got.data?.jql : null) || '';
        }
      } catch { /* ignore */ }
      return '';
    })(),
  ]);
  let projectKeys: string[] = [];
  try {
    /* capped parses (OOM hardening, 21 Dec): every upstream body is
       untrusted regardless of endpoint — even "small" config endpoints */
    const got = projectsResp ? await readJsonCapped(projectsResp, UPSTREAM_PAGE_BYTES) : null;
    const pj = got && !got.capped ? got.data : null;
    const vals = pj?.values || pj || [];
    if (Array.isArray(vals)) projectKeys = vals.map((p: any) => p.key).filter(Boolean);
  } catch { /* ignore */ }
  if (!projectKeys.length) {
    try {
      const bgot = boardResp ? await readJsonCapped(boardResp, UPSTREAM_PAGE_BYTES) : null;
      const loc = bgot && !bgot.capped ? bgot.data?.location : null;
      if (loc?.projectKey) projectKeys = [loc.projectKey];
    } catch { /* ignore */ }
  }

  /* ── 2. search: project-wide JQL first (full fields incl. resolutiondate),
        then filter JQL, then the board issue endpoint ── */
  const FIELDS = 'summary,status,resolutiondate,created,updated,issuetype,assignee,priority,labels';
  /* cap raised 600 → 5000: long time ranges must return the REAL issue pool */
  const MAX_TOTAL = 5000;
  const withChangelog = mode === 'full';

  /* discover the "Change Request Complexity" custom field id from the field catalog
     (ids differ per Jira instance and unknown ids are silently dropped from `fields`)
     so the complexity distribution charts work for public viewers too.
     The catalog scan costs a full /rest/api/3/field round trip, so the result
     is blob-cached for a day and only re-discovered live when missing/expired. */
  let complexityFieldId = '';
  let complexityFromCache = false;
  try {
    const cfCached = await blob.getJSON(COMPLEXITY_FIELD_KEY) as any;
    if (cfCached && cfCached.id && cfCached.ts && Date.now() - cfCached.ts < COMPLEXITY_FIELD_TTL) {
      complexityFieldId = String(cfCached.id);
      complexityFromCache = true;
    }
  } catch { /* missing/corrupt cache → live discovery below */ }
  if (!complexityFromCache) {
    try {
      const fResp = await get('/rest/api/3/field');
      if (fResp.ok) {
        /* capped parse (OOM hardening, 21 Dec) — same as the desk side */
        const got = await readJsonCapped(fResp, UPSTREAM_PAGE_BYTES);
        const catalog: any[] = got && !got.capped && Array.isArray(got.data) ? got.data : [];
        const wanted = catalog.find((f) => f && f.custom && /change request complexity/i.test(f.name || ''))
          || catalog.find((f) => f && f.custom && /complexity/i.test(f.name || ''));
        if (wanted?.id) {
          complexityFieldId = String(wanted.id);
          blob.setJSON(COMPLEXITY_FIELD_KEY, { ts: Date.now(), id: complexityFieldId }).catch(() => { /* best-effort */ });
        }
      }
    } catch { /* best-effort — charts just show "no data" without it */ }
  }
  /* anonymous payloads additionally carry the security field so restricted
     issues can be dropped below (logged-in viewers keep their own scope) */
  const SEARCH_FIELDS = (complexityFieldId ? `${FIELDS},${complexityFieldId}` : FIELDS) +
    (hadViewerAuth ? '' : ',security');

  async function searchJql(jql: string): Promise<any[] | null> {
    const out: any[] = [];
    let pageSize = withChangelog ? 25 : 50;
    for (let pass = 0; pass < 6; pass++) {
      out.length = 0;
      let nextPageToken: string | null = null;
      let ok = true;
      while (out.length < MAX_TOTAL) {
        const qp = new URLSearchParams();
        qp.set('jql', jql);
        qp.set('fields', SEARCH_FIELDS);
        qp.set('maxResults', String(pageSize));
        if (withChangelog) qp.set('expand', 'changelog');
        if (nextPageToken) qp.set('nextPageToken', nextPageToken);
        let resp: Response;
        try {
          resp = await get(`/rest/api/3/search/jql?${qp.toString()}`);
        } catch (e) {
          return null;
        }
        if (resp.status === 413 && pageSize > 1) { ok = false; }        // shrink & restart
        else if (resp.status === 410 || resp.status === 400) return null; // endpoint disabled / bad JQL
        else if (!resp.ok) return null;
        else {
          /* 8 MB streaming cap (OOM hardening, 21 Dec): an oversize page is
             handled exactly like a Jira 413 — shrink the page and restart */
          const got = await readJsonCapped(resp, UPSTREAM_PAGE_BYTES);
          if (got?.capped) { ok = false; }
          else if (!got) { return null; }
          else {
            const page = got.data;
            if (Array.isArray(page.issues)) out.push(...page.issues);
            if (page.isLast === true || !page.nextPageToken) break;
            nextPageToken = page.nextPageToken;
          }
        }
        if (!ok) break;
      }
      if (ok) return out.slice(0, MAX_TOTAL);
      pageSize = Math.max(1, Math.floor(pageSize / 2));
    }
    return null;
  }

  async function fetchBoardIssues(cap = MAX_TOTAL): Promise<any[] | null> {
    const out: any[] = [];
    let startAt = 0;
    while (out.length < cap) {
      const resp = await get(`/rest/agile/1.0/board/${bid}/issue?startAt=${startAt}&maxResults=50&fields=${encodeURIComponent(SEARCH_FIELDS)}`).catch(() => null);
      if (!resp || !resp.ok) return out.length ? out : null;
      /* same 8 MB streaming cap — insurance for the fixed 50-row page */
      const got = await readJsonCapped(resp, UPSTREAM_PAGE_BYTES);
      if (!got || got.capped) return out.length ? out : null;
      const page = got.data;
      const vals = Array.isArray(page.issues) ? page.issues : [];
      out.push(...vals);
      const total = typeof page.total === 'number' ? page.total : null;
      if (!vals.length || page.isLast === true) break;
      if (total !== null && startAt + vals.length >= total) break;
      startAt += vals.length;
    }
    return out.slice(0, cap);
  }

  /* every live download runs under the board gate (OOM hardening, 21 Dec):
     at most boardSyncGate.limit concurrent syncs per process; a caller
     that cannot get a slot inside the wait budget fails FAST instead of
     stacking memory. searchJql/fetchBoardIssues return null on failure —
     the ONLY throw here is the gate timeout → 503 + Retry-After. */
  let issues: any[] | null = null;
  let source = '';
  try {
    if (projectKeys.length) {
      issues = await boardSyncRun(() => searchJql(`project in (${projectKeys.map((k) => `"${k}"`).join(', ')}) ORDER BY created DESC`));
      if (issues) source = 'projects-search';
    }
    if (!issues && filterJql) {
      issues = await boardSyncRun(() => searchJql(filterJql));
      if (issues) source = 'filter-search';
    }
    if (!issues) {
      issues = await boardSyncRun(() => fetchBoardIssues());
      if (issues) source = 'board-endpoint';
    }
  } catch (e) {
    if (e instanceof SyncGateTimeout) {
      return json({ error: 'Jira sync is busy — please retry shortly', busy: true }, 503, { 'Retry-After': '10' });
    }
    throw e;
  }
  if (!issues) return json({ error: 'could not load board issues from Jira' }, 502);

  /* anonymous viewers must not see security-restricted issues even on a
     published board (the stored read-only integration identity can see
     them — the anonymous human must not) */
  if (!hadViewerAuth) {
    issues = issues.filter((i) => i?.fields?.security == null);
  }

  const hasChangelog = issues.some((i) => i?.changelog?.histories?.length);

  const payload = {
    ok: true,
    boardId: bid,
    source,
    mode,
    hasChangelog,
    count: issues.length,
    fetchedAt: Date.now(),
    issues,
  };
  /* store the finished payload (best-effort — a failed write just means the
     next request pays the full chain again). Only stored-cred fetches may
     feed the SHARED cache: a viewer-cred fetch reflects that one viewer's
     Jira scope and would leak it to every other caller. */
  if (!hadViewerAuth) {
    try { await blob.setJSON(boardKey, { ts: Date.now(), data: payload }); } catch { /* ignore */ }
  }
  return json(payload);
}


/* ───────────────── login-activity tracking (admin dashboard) ──────────
   One blob record per viewer email per surface: desk | admin.
   Fired from the logistics desk + logistics/admin pages on load / on sign-in.
   `jirapulse_lg_logins_v1` = legacy combined record (kept for existing data);
   `jirapulse_lg_logins_v2` = { desk: {email: rec}, admin: {email: rec} } */
const LG_LOGINS_KEY = "jirapulse_lg_logins_v1";
const LG_LOGINS_V2_KEY = "jirapulse_lg_logins_v2";
const LG_ACTIVE_MS = 15 * 60 * 1000;        /* "active now" window */
const LG_PING_COOLDOWN_MS = 60 * 1000;      /* min gap between accepted upserts per email */

type LgLoginRec = { email: string; firstTs: number; lastTs: number; count: number; lastUa: string };

async function lgUpsertLogin(surface: "desk" | "admin", email: string, now: number, ua: string): Promise<LgLoginRec> {
  /* legacy seed: an existing v1 record migrates into the bucket (the desk
     page is where most traffic came from while v1 was the only sink) */
  const legacy = (await blob.getJSON(LG_LOGINS_KEY)) || {};
  const lr = legacy[email];
  let out: LgLoginRec | null = null;
  let wrote = false;
  /* one atomic read-modify-write per pinging viewer: concurrent pings from
     different viewers on different replicas no longer overwrite each other */
  await blob.update(LG_LOGINS_V2_KEY, (cur: any) => {
    wrote = false;
    const map2 = cur || { desk: {}, admin: {} };
    if (!map2.desk) map2.desk = {};
    if (!map2.admin) map2.admin = {};
    const bucket = surface === "admin" ? map2.admin : map2.desk;
    if (!bucket[email] && lr) bucket[email] = { email, firstTs: Number(lr.firstTs) || now, lastTs: Number(lr.lastTs) || 0, count: Number(lr.count) || 0, lastUa: String(lr.lastUa || "") };
    const rec: LgLoginRec = bucket[email] || { email, firstTs: now, lastTs: 0, count: 0, lastUa: "" };
    /* write-cooldown: repeat pings inside the window are pure no-ops. The
       client fires these fire-and-forget and ignores the response, and the
       30 min session gap dwarfs the cooldown, so real users see no change —
       this only caps store-write spam from scripted floods. */
    if (now - Number(rec.lastTs || 0) < LG_PING_COOLDOWN_MS) { out = rec; return undefined; }
    const isNewSession = now - Number(rec.lastTs || 0) > 30 * 60 * 1000;  /* 30min gap = new "session" */
    bucket[email] = {
      email,
      firstTs: Number(rec.firstTs) || now,
      lastTs: now,
      count: (Number(rec.count) || 0) + (isNewSession ? 1 : 0),
      lastUa: ua,
    };
    out = bucket[email];
    wrote = true;
    return map2;
  });
  const rec = out as unknown as LgLoginRec;
  if (!wrote) return rec;
  /* keep v1 in sync as a running union so downgrades / older admin builds still see something */
  await blob.update(LG_LOGINS_KEY, (cur: any) => {
    const v1 = cur || {};
    v1[email] = { email, firstTs: rec.firstTs, lastTs: now, count: Math.max(Number(v1[email]?.count) || 0, rec.count), lastUa: ua };
    return v1;
  });
  return rec;
}

async function handleLgPing(request: Request): Promise<Response> {
  const body = await request.json().catch(() => null);
  /* Phase 2.3 (18 Nov review): the pinged identity comes from the verified
     session, never from the (spoofable) request body. Legacy clients that
     still POST {email} without a session are accepted only while the
     enforcement flag is OFF. */
  const sess = await authSession(request);
  let email = sess ? sess.email : '';
  if (!sess) {
    if (await sessionsEnforced()) return json({ error: 'org sign-in required (no valid session)' }, 401);
    email = String(body?.email || '').toLowerCase().trim();
  }
  /* length cap keeps abuse payloads (mega-strings) out of the login blob */
  if (!email || email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return json({ error: 'email required' }, 400);
  }
  const now = Date.now();
  const surface = body?.surface === 'admin' ? 'admin' : 'desk';
  const rec = await lgUpsertLogin(surface, email, now, String((request.headers.get('user-agent') || '').slice(0, 120)));
  return json({ ok: true, email, lastTs: rec.lastTs, count: rec.count });
}

async function lgStatsFor(bucket: Record<string, any> | undefined): Promise<any> {
  const users = Object.values(bucket || {})
    .map((r: any) => ({
      email: String(r.email || ''),
      firstTs: Number(r.firstTs) || 0,
      lastTs: Number(r.lastTs) || 0,
      count: Number(r.count) || 0,
      lastUa: String(r.lastUa || ''),
    }))
    .sort((a: any, b: any) => b.lastTs - a.lastTs);
  const now = Date.now();
  const dayStart = new Date(new Date(now).setHours(0, 0, 0, 0)).getTime();
  const weekStart = now - 7 * 24 * 60 * 60 * 1000;
  const sessions = users.reduce((s: number, r: any) => s + (Number(r.count) || 0), 0);
  return {
    activeNow: users.filter((r: any) => now - r.lastTs <= LG_ACTIVE_MS).length,
    today: users.filter((r: any) => r.lastTs >= dayStart).length,
    week: users.filter((r: any) => r.lastTs >= weekStart).length,
    total: users.length,
    sessions,
    users,
  };
}

async function handleLgStats(request: Request): Promise<Response> {
  /* Login-activity stats expose visitor emails and user agents → the
     response is restricted to the relay admin: EITHER the x-jp-admin
     shared secret OR a relay-verified admin session (mintSession sets
     `admin` server-side from ADMIN_EMAILS — the browser cannot claim
     it). The session path keeps the admin dashboards' usage card working
     after a fresh sign-in: the pasted token lives only in one browser's
     sessionStorage, so a new/incognito session used to show dashes
     (11 Dec "Platform usage & logins is empty" fix). A READ command only
     — every admin WRITE keeps requiring the shared token. */
  let statsAuthed = await adminAuthed(request);
  if (!statsAuthed) {
    const sess = await authSession(request);
    statsAuthed = !!sess && sess.admin === true;
  }
  if (!statsAuthed) return json({ error: 'admin auth required' }, 401);
  /* v2 = per-surface { desk, admin }; fall back to v1 (legacy union) when empty */
  const v2 = (await blob.getJSON(LG_LOGINS_V2_KEY)) || null;
  const now = Date.now();
  if (v2 && ((v2.desk && Object.keys(v2.desk).length) || (v2.admin && Object.keys(v2.admin).length))) {
    return json({
      ok: true,
      cmd: 'lgStats',
      now,
      desk: await lgStatsFor(v2.desk),
      admin: await lgStatsFor(v2.admin),
      /* top-level: union across both surfaces (back-compat for older admin page) */
      ...await lgStatsFor({ ...(v2.desk || {}), ...(v2.admin || {}) }),
    });
  }
  const map = (await blob.getJSON(LG_LOGINS_KEY)) || {};
  const stats = await lgStatsFor(map);
  return json({ ok: true, cmd: 'lgStats', now, desk: stats, ...stats });
}

/* ───────────── derived allowlist of PUBLISHED projects ─────────────────
   Anonymous ?url= reads must never touch data outside what the admin has
   actually published. The allowlist = every published agile board's project
   keys ∪ the desk projects (DESK_PROJECTS). It is resolved with the stored
   read-only creds, cached in memory (24 h TTL), and rebuilt in the
   background after every publish:set / publish:clear.
   Phase 3.2 (18 Nov review): FAIL-CLOSED on rebuild failure — the stale
   blob copy that used to be resurrected here is gone; an expired allowlist
   shrinks to the static built-in desk projects instead. */
const PUB_PROJECTS_TTL = 24 * 60 * 60 * 1000;
let _pubProjectsCache: { set: Set<string>; freshUntil: number; lastFailAt: number } = {
  set: new Set<string>(DESK_PROJECTS), freshUntil: 0, lastFailAt: 0,
};
/* another replica published/unpublished/changed creds → drop this copy
   (fail closed until the next rebuild: built-in desk projects only) */
onConfigEpochChange(() => {
  _pubProjectsCache = { set: new Set<string>(DESK_PROJECTS), freshUntil: 0, lastFailAt: 0 };
});
onConfigEpochChange(() => resetDeskProjectsCache());

async function publishedProjects(force = false): Promise<Set<string>> {
  const now = Date.now();
  if (!force && now < _pubProjectsCache.freshUntil) return _pubProjectsCache.set;
  /* after a failed rebuild, back off for a minute so a Jira outage cannot
     turn every anonymous read into a burst of Jira calls */
  if (!force && now - _pubProjectsCache.lastFailAt < 60_000) return _pubProjectsCache.set;
  const out = new Set<string>(DESK_PROJECTS);
  let fresh: string[] | null = null;
  try {
    const cfg = (await blob.getJSON(PUB_KEY)) as any;
    const bids = ((cfg && Array.isArray(cfg.boards)) ? cfg.boards : [])
      .filter((b: any) => b && b.published !== false)
      .map((b: any) => parseInt(b.boardId, 10))
      .filter((n: number) => Number.isFinite(n) && n > 0);
    const stored = await blob.getJSON(CREDS_KEY);
    if (stored?.domain && stored?.email && stored?.token && bids.length) {
      const base = String(stored.domain).replace(/^https?:\/\//, '').replace(/\/+$/, '');
      const jh: Record<string, string> = {
        'Authorization': 'Basic ' + btoa(stored.email + ':' + stored.token),
        'Accept': 'application/json',
        'User-Agent': 'JiraPulse-Relay/1.0',
      };
      /* per board: project list first, then the board itself (single-project
         boards carry location.projectKey) — a board that fails BOTH marks the
         whole rebuild incomplete so the previous copy stays authoritative */
      const resolved = await Promise.all(bids.map(async (bid: number): Promise<string[] | null> => {
        try {
          const pr = await fetch(`https://${base}/rest/agile/1.0/board/${bid}/project`, { headers: jh, redirect: 'follow', signal: AbortSignal.timeout(20_000) });
          if (pr.ok) {
            const pgot = await readJsonCapped(pr, UPSTREAM_PAGE_BYTES);
            const pj = pgot && !pgot.capped ? pgot.data : null;
            const vals = pj?.values || (Array.isArray(pj) ? pj : []);
            const keys = (Array.isArray(vals) ? vals : []).map((p: any) => String(p?.key || '')).filter(Boolean);
            if (keys.length) return keys;
          }
          const br = await fetch(`https://${base}/rest/agile/1.0/board/${bid}`, { headers: jh, redirect: 'follow', signal: AbortSignal.timeout(20_000) });
          if (br.ok) {
            const bgot = await readJsonCapped(br, UPSTREAM_PAGE_BYTES);
            const loc = bgot && !bgot.capped ? bgot.data?.location : null;
            return loc?.projectKey ? [String(loc.projectKey)] : [];
          }
        } catch { /* single-board failure → rebuild marked incomplete */ }
        return null;
      }));
      if (resolved.every((r) => r !== null)) {
        for (const ks of resolved as string[][]) for (const k of ks) out.add(k);
        fresh = [...out];
      }
    }
  } catch { /* rebuild failed — fail closed below */ }
  if (fresh) {
    _pubProjectsCache = { set: new Set<string>(fresh), freshUntil: now + PUB_PROJECTS_TTL, lastFailAt: 0 };
    return _pubProjectsCache.set;
  }
  _pubProjectsCache.lastFailAt = now;
  /* Phase 3.2 (18 Nov review) — FAIL CLOSED: no stale-blob resurrection.
     When the rebuild fails and the in-memory copy has expired, the derived
     allowlist shrinks to the STATIC built-in desk projects. Serving the old
     blob copy would keep authorizing reads against boards the admin may
     have already unpublished (the copy can outlive the publish state). */
  _pubProjectsCache.set = new Set<string>(DESK_PROJECTS);
  return _pubProjectsCache.set;
}

/* ────────────────────────── plain CORS proxy ────────────────────────── */
async function handleProxy(request: Request, u: URL): Promise<Response> {
  const target = u.searchParams.get('url');
  if (!target) {
    return json({ error: 'Missing ?url= parameter or ?cmd= command' }, 400);
  }
  let targetUrl: URL;
  try {
    targetUrl = new URL(target);
  } catch {
    // tolerate the raw (unencoded) form used by some relay templates
    try { targetUrl = new URL(u.search.slice(5)); }
    catch { return json({ error: 'Invalid ?url= parameter' }, 400); }
  }
  if (targetUrl.protocol !== 'https:' || !ALLOWED_HOST.test(targetUrl.hostname)) {
    return json({ error: 'Only https://*.atlassian.net URLs are allowed' }, 403);
  }

  // Forward only the auth-relevant headers verbatim to Jira
  const headers = new Headers();
  for (const h of ['authorization', 'content-type', 'accept', 'user-agent']) {
    const v = request.headers.get(h);
    if (v) headers.set(h, v);
  }

  /* ── anonymous reads are scoped to PUBLISHED data ──────────────────────
     Without a viewer Authorization header the stored read-only creds are
     used ONLY for two narrow, published-scope GETs (single-issue detail for
     the card popup, and attachment content for its previews — both proven
     against the derived published-project allowlist first). Every other
     anonymous request goes to Jira without credentials, so Jira itself
     refuses it with 401. Viewers with their own Authorization header are
     unaffected (their creds, their own Jira scope). */
  if (!headers.get('authorization') && request.method === 'GET') {
    let m: RegExpMatchArray | null;
    if ((m = targetUrl.pathname.match(/^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]*-\d+)$/))) {
      return await anonIssueGet(request, targetUrl, m[1]);
    }
    if ((m = targetUrl.pathname.match(/^\/rest\/api\/3\/attachment\/content\/(\d+)$/))) {
      const jpKey = (u.searchParams.get('jpKey') || '').trim().toUpperCase();
      if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(jpKey)) {
        return json({ error: 'attachment reads require jpKey (the parent issue key)' }, 400);
      }
      return await anonAttachmentGet(request, targetUrl, jpKey, m[1]);
    }
  }

  let upstream: Response;
  try {
    upstream = await fetch(targetUrl.toString(), {
      method: request.method,
      headers,
      body: (request.method === 'GET' || request.method === 'HEAD')
        ? undefined
        : await request.arrayBuffer(),
      redirect: 'follow',
      signal: AbortSignal.timeout(45_000),
    });
  } catch (e) {
    return json({ error: 'Upstream fetch failed', detail: String(e) }, 502);
  }

  // Relay Jira's response back, with CORS headers added by applyCors()
  const out = new Headers();
  for (const [k, v] of upstream.headers) {
    const lk = k.toLowerCase();
    if (['content-encoding', 'content-length', 'transfer-encoding',
      'content-security-policy', 'x-frame-options'].includes(lk)) continue;
    out.set(k, v);
  }
  out.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept');
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

/* Stored read-only credentials, already matched against the target host.
   Shared by both anonymous read paths; 401 when they are absent/mismatched. */
async function storedCredsForHost(host: string): Promise<{ auth: string; base: string } | null> {
  try {
    const stored = await blob.getJSON(CREDS_KEY);
    const storedHost = stored?.domain ? String(stored.domain).replace(/^https?:\/\//, '').replace(/\/+$/, '') : '';
    if (storedHost && stored?.email && stored?.token &&
        storedHost.toLowerCase() === host.toLowerCase()) {
      return { auth: 'Basic ' + btoa(stored.email + ':' + stored.token), base: 'https://' + storedHost };
    }
  } catch { /* fall through */ }
  return null;
}

/* anonymous single-issue GET (?url=…/rest/api/3/issue/{key}?fields=…):
   served with the stored read-only creds ONLY when the issue lives in a
   published project, carries no security level, is not excluded by the
   desk-internal label, and its restricted comments (visibility-limited /
   JSM internal) are stripped. Position placeholders keep the comment
   array aligned with ?cmd=deskAttach, whose commentIndex values refer to
   Jira's FULL comment list. */
async function anonIssueGet(request: Request, targetUrl: URL, key: string): Promise<Response> {
  /* the deny-set is the UNION of published desk projects (admin-curated
     desk allowlist) and board-published projects: the desk pages read
     single issues and attachment thumbs through THIS proxy too, and the
     desk allowlist admits both selector forms (key + numeric id), which
     keeps every claim path working after a project-key rename. */
  const [creds, pub, desk] = await Promise.all([storedCredsForHost(targetUrl.hostname), publishedProjects(), deskProjects()]);
  const allowed = new Set([...pub, ...desk]);
  if (!creds) return json({ error: 'no credentials available (viewer not connected and no stored creds)' }, 401);
  /* Phase 2.2: anonymous stored-cred reads require an org session when the
     enforcement flag is ON (fail closed; legacy mode keeps working). */
  const gate = await anonSessionGate(request);
  if (gate instanceof Response) return gate;
  /* the caller's field list may omit fields the authorization checks below
     depend on — force them in so the checks actually see the values:
     "project" (published-project allowlist), "security" (security level) and
     "labels" (desk-internal exclusion). Regression A (18 Nov review): the
     previously injected list omitted "project", so Jira answered 403 for
     callers whose field list didn't already include it — the allowlist check
     read fields.project.key === undefined and rejected legitimate issues. */
  const up = new URL(targetUrl.toString());
  const fl = (up.searchParams.get('fields') || '').split(',').map((s) => s.trim()).filter(Boolean);
  /* 'issuetype' joins the forced set: the per-issue gate drops
     sensitive-case types (Jira issuetype 11633) before anything ships */
  for (const need of ['project', 'security', 'labels', 'issuetype']) {
    if (!fl.includes(need)) fl.push(need);
  }
  up.searchParams.set('fields', fl.join(','));
  let resp: Response;
  try {
    resp = await fetch(up.toString(), {
      method: 'GET',
      headers: { 'authorization': creds.auth, 'accept': 'application/json', 'user-agent': 'JiraPulse-Relay/1.0' },
      redirect: 'follow',
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    return json({ error: 'Upstream fetch failed', detail: String(e) }, 502);
  }
  if (!resp.ok) {
    /* capped read (OOM hardening, 21 Dec): even the ERROR path never
       materializes an unbounded upstream body — an oversize/mangled error
       page simply becomes the generic JSON error */
    const text = await readTextCapped(resp, UPSTREAM_PAGE_BYTES);
    return new Response(text || JSON.stringify({ error: `Jira responded with HTTP ${resp.status}` }), {
      status: resp.status,
      headers: { 'Content-Type': resp.headers.get('content-type') || 'application/json' },
    });
  }
  /* capped parse (OOM hardening, 21 Dec): single-issue detail can carry a
     full comment thread + description ADF — never trust upstream size */
  const got = await readJsonCapped(resp, UPSTREAM_PAGE_BYTES);
  if (!got || got.capped || got.data == null) return json({ error: 'unexpected upstream payload' }, 502);
  const data: any = got.data;
  /* centralized issue-level authorization (shared with the desk handlers):
     published-project allowlist + no security level + no desk-internal label */
  const deny = anonIssueAllowed(data?.fields, allowed);
  if (deny) return json({ error: deny }, 403);
  const cs = data?.fields?.comment?.comments;
  if (Array.isArray(cs)) {
    /* redact IN PLACE (empty stub) so array positions — and therefore
       attachment commentIndex alignment — stay identical for the client.
       H2 (30 Nov review): the decision comes from the one shared policy. */
    data.fields.comment.comments = cs.map((c: any) =>
      !commentIsPublic(c)
        ? { id: c?.id, redacted: true, author: {}, body: { type: 'doc', version: 1, content: [] } }
        : c);
  }
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/* anonymous attachment-content GET (?url=…/rest/api/3/attachment/content/{id}
   &jpKey=<parent issue>): the parent issue must live in a published project,
   carry no security level, and actually reference this attachment id — only
   then is the binary streamed with the stored read-only creds. */
async function anonAttachmentGet(request: Request, targetUrl: URL, jpKey: string, attId: string): Promise<Response> {
  /* same union as anonIssueGet (desk page thumbs ride this gate too) */
  const [creds, pub, desk] = await Promise.all([storedCredsForHost(targetUrl.hostname), publishedProjects(), deskProjects()]);
  const allowed = new Set([...pub, ...desk]);
  if (!creds) return json({ error: 'no credentials available (viewer not connected and no stored creds)' }, 401);
  /* Phase 2.2: same org-session requirement as the single-issue read. */
  const gate = await anonSessionGate(request);
  if (gate instanceof Response) return gate;
  const jh = { 'authorization': creds.auth, 'accept': 'application/json', 'user-agent': 'JiraPulse-Relay/1.0' };
  let resp: Response;
  try {
    resp = await fetch(`${creds.base}/rest/api/3/issue/${encodeURIComponent(jpKey)}?fields=project,security,labels,issuetype,attachment`, {
      method: 'GET', headers: jh, redirect: 'follow', signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    return json({ error: 'Upstream fetch failed', detail: String(e) }, 502);
  }
  if (!resp.ok) {
    return json({ error: `parent issue lookup failed (HTTP ${resp.status})` }, resp.status === 404 ? 404 : 502);
  }
  /* capped parse (OOM hardening, 21 Dec): the parent-issue lookup gates the
     attachment stream — its body is upstream-controlled, so cap it too */
  const got = await readJsonCapped(resp, UPSTREAM_PAGE_BYTES);
  if (!got || got.capped || !got.data) return json({ error: 'unexpected upstream payload' }, 502);
  const issue: any = got.data;
  /* centralized issue-level authorization (same rule as anonIssueGet) */
  const deny = anonIssueAllowed(issue?.fields, allowed);
  if (deny) return json({ error: deny }, 403);
  const list: any[] = Array.isArray(issue?.fields?.attachment) ? issue.fields.attachment : [];
  if (!list.some((a: any) => String(a?.id || '') === attId)) {
    return json({ error: 'attachment does not belong to this issue' }, 403);
  }
  let upstream: Response;
  try {
    upstream = await fetch(targetUrl.toString(), {
      method: 'GET', headers: jh, redirect: 'follow', signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    return json({ error: 'Upstream fetch failed', detail: String(e) }, 502);
  }
  const out = new Headers();
  for (const [k, v] of upstream.headers) {
    const lk = k.toLowerCase();
    if (['content-encoding', 'content-length', 'transfer-encoding',
      'content-security-policy', 'x-frame-options'].includes(lk)) continue;
    out.set(k, v);
  }
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

// Request → Response entrypoint; served by server.ts (node:http)
export default handler;
