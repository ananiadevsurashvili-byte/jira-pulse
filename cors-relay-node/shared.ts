/**
 * JiraPulse relay — shared constants & helpers (imported by main.tsx + desk.ts).
 * Split out of the original single-file source (historical: kept under a
 * 80,000-character per-file limit).
 */

/* store keys (prefixed: the store may be shared).
   CREDS_KEY: the stored read-only Jira credentials (set via ?cmd=creds:set). */
export const CREDS_KEY = "jirapulse_creds_v1";

/* The organization's email domain — the org gate allows only addresses in
   this domain (mirror of the page bundles' PUBLISH_DOMAIN). */
export const ORG_EMAIL_DOMAIN = "caucasusauto.com";

/* ── Logistics viewer page (?cmd=desk) ── */
export const DESK_EXCLUDE_LABEL = "Internal";
/* Sensitive-case issue types (Jira issuetype IDs). Records of these types
   never leave the relay in ANY stored-cred response (desk list, ?url=
   detail, deskAttach, deskSla) even without the Internal label or a
   security level. 11633 = claims "sensitive case" task type. */
export const SENSITIVE_ISSUETYPE_IDS = ["11633"];
export const DESK_FIELDS_BASE = "summary,description,status,resolution,resolutiondate,created,updated,assignee,reporter,labels,attachment,comment";

/* desk response blob-cache: one full LOG sync costs ~40 sequential Jira
   pages; caching the finished result (even very briefly) makes page
   revisits and multi-viewer bursts near-instant. Freshness remains
   viewer-controlled: ?fresh=1 bypasses and re-syncs. */
/* v5 (17 Dec): pre-fix v4 blobs were cached WITHOUT the issuetype field,
   so their rows cannot be re-screened for sensitive-case types after the
   gate went live — stale v4 entries may still contain type-11633 records.
   Bumping the version makes every old blob unreachable in one stroke and
   the first post-deploy viewer rebuilds the cache from Jira (screened). */
export const DESK_CACHE_KEY = "jirapulse_desk_cache_v6";
/* Anonymous (viewer-without-creds) desk-family reads are restricted to these
   project keys — the stored read-only creds must not become a loophole for
   enumerating other Jira/JSM projects. The logistics desk and its admin both
   hardcode DESK_PROJECT = 'LOG'; add a key here if a second desk goes live. */
/* built-in desk allowlist (base set); the admin can extend it at runtime
   via ?cmd=desk:allow (blob-backed extra list, see DESK_EXTRA_KEY) */
/* Claims desk ships pinned: Jira project ID 12097 (FNS key today — the id
   survives a later rename). Pinning it in code means the allowlist arrives
   WITH the deploy itself and no one-time ?cmd=desk:allow admin call is
   needed after each fresh cluster/redeploy. */
export const DESK_PROJECTS = new Set(["LOG", "12097"]);
/* blob key holding the admin-added desk projects (merged with DESK_PROJECTS) */
export const DESK_EXTRA_KEY = "jirapulse_desk_projects_extra_v1";
/* 60s made every incognito visit pay the full multi-minute desk sync
   (viewer almost always arrived after the slot expired) → boards looked
   permanently empty. 15 min keeps the payload fresh enough for status
   changes while making real back-to-back visits INSTANT. */
export const DESK_CACHE_TTL = 15 * 60 * 1000;

/* Per-response CORS headers WITHOUT Access-Control-Allow-Origin: the origin
   echo is added per-request by applyCors() in main (approved origins only). */
export const CORS_HEADERS = {
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, x-jp-admin, x-jp-session',
  'Access-Control-Max-Age': '86400',
};

// Generate JSON in small pieces. Concurrent readers of the same issue array
// reuse serialized text, never a Response or a mutable stream.
const encodedPages = new WeakMap<any[], Map<number, { text: string; next: number }>>();
function issueStream(obj: any): ReadableStream<Uint8Array> {
  const { issues, ...meta } = obj;
  const prefix = JSON.stringify(meta).slice(0, -1);
  const encoder = new TextEncoder();
  let chunks = encodedPages.get(issues);
  if (!chunks) { chunks = new Map(); encodedPages.set(issues, chunks); }
  let pos = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      let part = chunks!.get(pos);
      if (!part) {
        let next = pos, text = '';
        while (next < issues.length && text.length < 32_768) {
          text += (next ? ',' : '') + (JSON.stringify(issues[next]) ?? 'null');
          next++;
        }
        part = { text, next };
        chunks!.set(pos, part);
      }
      const head = pos ? '' : prefix + (prefix === '{' ? '' : ',') + '"issues":[';
      pos = part.next;
      const last = pos === issues.length;
      controller.enqueue(encoder.encode(head + part.text + (last ? ']}' : '')));
      if (last) controller.close();
    },
  }, { highWaterMark: 0 });
}

export function json(obj: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  const body = Array.isArray((obj as any)?.issues) ? issueStream(obj) : JSON.stringify(obj);
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS, ...(extraHeaders || {}) },
  });
}

// Page limits alone cannot bound a many-page result. Count the wire size
// as rows arrive, before retaining another page of histories or comments.
export function rowBudget() {
  let bytes = 0;
  const limit = 16 * 1024 * 1024;
  return (row: any) => (bytes += Buffer.byteLength(JSON.stringify(row)) + 1) <= limit;
}

export function busySync(): Response {
  return json({ error: 'Jira sync is busy — please retry shortly', busy: true }, 503, { 'Retry-After': '10' });
}

/* SHA-256 hex digest helper — session tokens, email codes and rate-limit
   keys are stored/compared as hashes, never in plaintext. */
export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s || '')));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* ── issue-level authorization gate for ANONYMOUS reads ────────────────
   Single source of truth for every server-side anonymous read path: the
   plain-proxy single-issue GET, its attachment variant, and the desk
   family (?cmd=deskAttach / ?cmd=deskSla). The issue must
     1) live in the allowlist (published projects / desk projects),
   2) carry NO security level, and
   3) not carry the desk-internal exclusion label.
   Returns the denial message (→ 403) or null when allowed.
   (18 Nov review Phase 3.3: the desk handlers previously skipped checks
   2 and 3 entirely, leaking restricted-issue attachments and SLAs.) */
export function anonIssueAllowed(fields: any, allowed: Set<string>): string | null {
  /* lookup accepts BOTH selector forms — the project key (letter-started
     code) and the numeric Jira project id — because a future project KEY
     rename (e.g. FNS → CLM) must not orphan the published-desk allowlist:
     publish the ID once and any current/future key keeps working. */
  const proj = String(fields?.project?.key || '');
  const projId = String(fields?.project?.id || '');
  if ((!proj || !allowed.has(proj)) && (!projId || !allowed.has(projId))) return 'issue not published';
  if (fields?.security != null) return 'issue is security-restricted';
  /* STAGING-PREP FIX (17 Dec): sensitive-case issue types must NEVER leave
     the relay through any stored-integration-account read — the Internal
     label and security level are the only prior guards, and the two test
     records (Jira type 11633) carried NEITHER, so their summaries,
     comments and attachments were shipping to Jira-less viewers. */
  const itId = String(fields?.issuetype?.id || '');
  if (itId && SENSITIVE_ISSUETYPE_IDS.includes(itId)) return 'issue not published';
  const labels: string[] = Array.isArray(fields?.labels)
    ? fields.labels.map((l: any) => String(l || '').toLowerCase()) : [];
  if (labels.includes(String(DESK_EXCLUDE_LABEL || 'Internal').toLowerCase())) return 'issue not published';
  return null;
}

/* ── bounded JSON body reader (OOM hardening, 21 Dec) ──────────────────
   `resp.json()` materializes the ENTIRE upstream payload (wire string +
   parsed tree) in one step. On a full-project desk sync Jira returns
   pages where EVERY row carries its full comment thread, description
   ADF and attachment metadata — one such page exceeded the pod's whole
   memory budget and OOM-killed BOTH replicas (ContainerOOMKilled alerts
   21 Dec) before per-page slimming ever got a chance to run.
   readJsonCapped() streams the body under a hard byte ceiling instead:
     { capped:false, data }  body ≤ maxBytes, parsed JSON
     { capped:true }         body exceeded maxBytes, NOTHING parsed —
                             the caller treats it exactly like an HTTP
                             413: shrink the page size and retry
     null                    no body / malformed JSON
   The cap makes the parse burst provably bounded no matter how large
   Jira's pages are; an oversize page simply costs a smaller re-fetch. */
export const UPSTREAM_PAGE_BYTES = 8 * 1024 * 1024;   /* 8 MB per Jira page */
export async function readJsonCapped(
  resp: Response,
  maxBytes: number,
): Promise<{ capped: boolean; data?: any } | null> {
  if (!resp.body) return null;
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let step: any;
    try { step = await reader.read(); }
    catch {
      try { await reader.cancel(); } catch { /* already closed */ }
      return null;
    }
    if (step.done) break;
    total += step.value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* already closed */ }
      return { capped: true };
    }
    chunks.push(step.value);
  }
  try {
    const buf = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
    return { capped: false, data: JSON.parse(new TextDecoder('utf-8').decode(buf)) };
  } catch {
    return null;
  }
}

/* bounded TEXT reader — same streaming discipline as readJsonCapped but
   for non-JSON upstream bodies (Jira error pages, proxy HTML, …). The
   caller only uses these bodies for diagnostics, so an oversize or
   unreadable one is simply dropped (''). This keeps even the ERROR path
   free of an unbounded resp.text() materialization. */
export async function readTextCapped(resp: Response, maxBytes: number): Promise<string> {
  if (!resp.body) return '';
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let step: any;
    try { step = await reader.read(); }
    catch {
      try { await reader.cancel(); } catch { /* already closed */ }
      return '';
    }
    if (step.done) break;
    total += step.value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* already closed */ }
      return '';
    }
    chunks.push(step.value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return new TextDecoder('utf-8').decode(buf);
}

/* single-flight cache READ (OOM hardening, 21 Dec): the WRITE side of the
   shared caches is already coalesced (desk single-flight + bg-refresh
   leases), but the READ side could still stampede — 60 viewers hitting the
   same just-refreshed desk key meant 60 concurrent store round-trips and
   60 concurrent JSON.parse bursts of the same multi-MB payload. Concurrent
   reads of the SAME key now share ONE load: one store round-trip, one
   parse, and every caller gets the same parsed object (callers never
   mutate it — they only spread it into their response). */
const singleFlightReads = new Map<string, Promise<any>>();
export function singleFlightRead(key: string, load: () => Promise<any>): Promise<any> {
  const existing = singleFlightReads.get(key);
  if (existing) return existing;
  const p = load().finally(() => { if (singleFlightReads.get(key) === p) singleFlightReads.delete(key); });
  p.catch(() => { /* no unhandled rejection while nobody else has joined yet */ });
  singleFlightReads.set(key, p);
  return p;
}

/* ── global live-sync gate factory (OOM hardening, 21 Dec) ─────────────
   The single-flight maps only coalesce IDENTICAL cache keys: N viewers
   opening N different windows/boards would still run N parallel multi-
   page downloads — the "lots of tasks loading at once" stampede that
   OOM-killed both replicas. Throughput is explicitly NOT the priority:
   NEVER OOM beats always-fast. Each sync family therefore gets a
   process-wide gate that allows only gate.limit live syncs at a time;
   everyone else waits a bounded gate.waitMs for a slot and fails FAST
   (SyncGateTimeout → caller answers 503 + Retry-After) instead of
   stacking more memory. The gate wraps ONLY the Jira download — never
   the response — and releases the slot in a finally, so it can never
   leak (even when the sync throws). Same-key joiners ride the
   single-flight maps and are not charged a slot of their own. */
export class SyncGateTimeout extends Error {
  constructor(label: string) {
    super(label + ' sync gate timeout');
    this.name = 'SyncGateTimeout';
  }
}
export interface SyncGateHandle {
  gate: { limit: number; waitMs: number; active: number; queued(): number };
  run: <T>(fn: () => Promise<T>) => Promise<T>;
}
export function makeSyncGate(
  label: string,
  defaultLimit: number,
  defaultWaitMs: number,
  envLimit: string,
  envWait: string,
): SyncGateHandle {
  const queue: (() => void)[] = [];
  const gate = {
    limit: positiveInt(process.env[envLimit], defaultLimit, 8),
    waitMs: positiveInt(process.env[envWait], defaultWaitMs, 120_000),
    active: 0,
    queued: (): number => queue.length,
  };
  const acquire = (): Promise<void> => {
    if (gate.active < gate.limit) {
      gate.active += 1;
      return Promise.resolve();
    }
    if (queue.length >= 24) return Promise.reject(new SyncGateTimeout(label));
    return new Promise<void>((resolve, reject) => {
      const entry = () => { clearTimeout(timer); gate.active += 1; resolve(); };
      const timer = setTimeout(() => {
        const i = queue.indexOf(entry);
        if (i >= 0) queue.splice(i, 1);
        reject(new SyncGateTimeout(label));
      }, gate.waitMs);
      queue.push(entry);
    });
  };
  const release = (): void => {
    gate.active = Math.max(0, gate.active - 1);
    const next = queue.shift();
    if (next) next();
  };
  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    await acquire();
    try { return await fn(); } finally { release(); }
  };
  return { gate, run };
}

function positiveInt(value: string | undefined, fallback: number, max: number): number {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= max ? n : fallback;
}

// Cache hits for different keys also allocate parsed objects. Keep these
// separate from live downloads, so hits can still get through during a sync.
const cacheGate = makeSyncGate('cache', 2, 10_000, 'JP_CACHE_READ_MAX', 'JP_CACHE_READ_WAIT_MS');
export const cacheRead = cacheGate.run;

/* One comment-visibility policy for every response backed by the stored
   integration account (30 Nov review H2): a comment may reach anonymous or
   limited consumers only when it is FULLY public — no Jira visibility
   restriction (group/role) and no JSM internal flag. desk lists, issue
   detail redaction and deskAttach media mapping all decide through this
   helper so the three paths can never drift apart again. */
export function commentIsPublic(c: any): boolean {
  return !(c?.visibility != null || c?.internal === true || c?.jsdPublic === false);
}
