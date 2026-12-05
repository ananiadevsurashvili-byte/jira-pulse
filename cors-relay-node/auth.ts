/**
 * JiraPulse relay — session backend (18 Nov 2026 security review, Phase 2).
 *
 * Server-side identity for the org gate, replacing the client-only flows:
 *   - Google: the browser forwards its Google ID token here; it is verified
 *     SERVER-SIDE against Google's public JWKS (RS256 signature, iss, aud,
 *     exp, email_verified, org domain) before any session is minted. The
 *     old client-side `decodeJwt` trust is gone for authorization purposes.
 *   - Email codes: the relay generates a RANDOM one-time code (never a
 *     deterministic hash the page bundle could compute), stores only its
 *     SHA-256 hash with a 10-minute expiry and an attempt cap, and emails it
 *     server-side from the org mailbox (email.ts: Gmail REST or SMTP). The
 *     code never passes through the browser that requested it.
 *   - Sessions: opaque 256-bit tokens stored as SHA-256 hashes in the shared
 *     store. Data endpoints accept them via the `x-jp-session` header.
 *
 * Multi-replica safety (k8s migration): every read-modify-write of the
 * session map and the email-code map goes through blob.update() — an atomic
 * compare-and-set on the shared Valkey store. Concurrent requests on any
 * replica can no longer lose a freshly minted session, resurrect a revoked
 * one (sliding refresh racing a sign-out), reuse a single-use code, or slip
 * past the attempt cap with parallel guesses.
 *
 * Enforcement is flag-gated (`?cmd=auth:enforce`, admin token; blob-backed).
 * Flag OFF (default): legacy clients (no session logic) keep working — the
 * GitHub Pages deployment stays functional until the operator flips the
 * switch. Flag ON: every anonymous stored-cred data read requires a valid
 * session (fail closed).
 */
import { blob } from "./blob.ts";
import { sendPlatformEmail } from "./email.ts";
import { CORS_HEADERS, ORG_EMAIL_DOMAIN, sha256Hex } from "./shared.ts";

/* Public identifiers (not secrets): already shipped in the page bundles. */
export const GOOGLE_CLIENT_ID = '671098966570-21bp1aeud5o2glbjsliif3foi6n71gmh.apps.googleusercontent.com';
/* Relay-side admin list — the admin ROLE is decided here, never in the
   browser (Phase 2.1: "admin role backend-only"). Same two people the desk
   admin panels whitelisted. */
export const ADMIN_EMAILS = [
  'anania.devsurashvili@caucasusauto.com',
  'ani@caucasusauto.com',
];

/* blob keys */
const SESSIONS_KEY = 'jirapulse_sessions_v1';
const EMAIL_CODES_KEY = 'jirapulse_email_codes_v1';
const ENFORCE_KEY = 'jirapulse_enforce_sessions_v1';

/* session + code policy */
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;        /* 7 days, sliding */
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;   /* hard cap from iat */
const SESSION_EXTEND_GAP_MS = 60 * 60 * 1000;          /* extend at most hourly */
const SESSION_MAX_RECORDS = 10_000;                    /* prune beyond this */
const EMAIL_CODE_TTL_MS = 10 * 60 * 1000;              /* code valid 10 min */
const EMAIL_CODE_MAX_ATTEMPTS = 5;
const EMAIL_CODE_COOLDOWN_MS = 45 * 1000;              /* between sends */
const EMAIL_CODE_MAX_PENDING = 500;                    /* prune beyond this */

type SessionRec = {
  email: string; admin: boolean; provider: 'google' | 'email';
  iat: number; lastSeen: number; exp: number;
};
type SessionsMap = Record<string, SessionRec>;   /* key: sha256(token) */
type EmailCodeRec = { hash: string; exp: number; attempts: number; sentAt: number; delivery?: string; gen?: string };
type EmailCodesMap = Record<string, EmailCodeRec>;

/* ── enforcement flag (legacy-compat switch) ───────────────────────────
   H1 (30 Nov review): the flag has THREE states. A blob read failure
   yields 'unknown' (cached only briefly) and every consumer must treat
   unknown as ENFORCED — a storage outage must never hand the legacy
   anonymous path back to callers. Only an affirmative OFF lets legacy
   clients through. */
type EnforceState = 'on' | 'off' | 'unknown';
let _enforceCache: { state: EnforceState; freshUntil: number } = { state: 'off', freshUntil: 0 };

export async function enforceState(): Promise<EnforceState> {
  const now = Date.now();
  if (now < _enforceCache.freshUntil) return _enforceCache.state;
  try {
    const f = (await blob.getJSON(ENFORCE_KEY)) as any;
    /* H1 (30 Nov follow-up): legacy anonymous mode requires a VALID
       EXPLICIT OFF record ({on:false}). A missing, malformed, or
       unreadable policy is 'unknown' and FAILS CLOSED — storage outages
       and never-configured relays deny protected reads until an operator
       records the policy. */
    let state: EnforceState;
    if (f?.on === true) state = 'on';
    else if (!!f && typeof f === 'object' && f.on === false) state = 'off';
    else state = 'unknown';
    _enforceCache = { state, freshUntil: now + (state === 'unknown' ? 10_000 : 60_000) };
  } catch {
    /* fail CLOSED, and only briefly: recovery is picked up within seconds */
    _enforceCache = { state: 'unknown', freshUntil: now + 10_000 };
  }
  return _enforceCache.state;
}

export async function sessionsEnforced(): Promise<boolean> {
  /* 'on' and 'unknown' both enforce (H1, fail closed); only a definite
     'off' enables the legacy anonymous path. */
  return (await enforceState()) !== 'off';
}

export async function setEnforceFlag(on: boolean): Promise<void> {
  await blob.setJSON(ENFORCE_KEY, { on: !!on, ts: Date.now() });
  _enforceCache = { state: on ? 'on' : 'off', freshUntil: 0 };
  /* other replicas drop their cached policy on their next request */
  await bumpConfigEpoch();
}

/* ── cross-replica cache coherence (k8s migration) ─────────────────────
   Several modules keep short-lived in-memory copies of shared config (the
   enforcement policy, the published-project allowlist, the desk allowlist).
   With more than one replica, a change handled by replica A must reach the
   caches of replica B immediately — otherwise B could keep serving
   unpublished projects or ignore a freshly enabled enforcement. Every
   config write bumps a shared epoch counter; each request compares it with
   the epoch this process last saw and drops ALL config caches on a change
   (or when the epoch cannot be read — fail closed). */
export const CONFIG_EPOCH_KEY = 'jirapulse_config_epoch_v1';
const _epochInvalidators: Array<() => void> = [];
let _epochSeen: number | null = null;

export function onConfigEpochChange(fn: () => void): void {
  _epochInvalidators.push(fn);
}

function invalidateConfigCaches(): void {
  _enforceCache = { state: 'off', freshUntil: 0 };
  for (const fn of _epochInvalidators) { try { fn(); } catch { /* keep going */ } }
}

export async function syncConfigEpoch(): Promise<void> {
  let epoch: number | null;
  try { epoch = Number((await blob.getJSON(CONFIG_EPOCH_KEY)) || 0); } catch { epoch = null; }
  if (epoch === null || epoch !== _epochSeen) {
    invalidateConfigCaches();
    _epochSeen = epoch;
  }
}

export async function bumpConfigEpoch(): Promise<void> {
  try {
    const n = await blob.incr(CONFIG_EPOCH_KEY);
    /* this replica already applied its own change; only skip the local
       invalidation when no other replica bumped in between */
    if (_epochSeen !== null && n === _epochSeen + 1) _epochSeen = n;
  } catch { _epochSeen = null; }
}

/* Force the next policy read to hit the blob (used after out-of-band flag
   changes, e.g. the test harness simulating a storage failure). */
export function resetEnforceCache(): void {
  _enforceCache = { state: 'off', freshUntil: 0 };
}

/* ── base64url helpers ───────────────────────────────────────────────── */
function b64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
}
function b64urlEncode(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function randomToken(): string {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
}
function randomCode(): string {
  /* 6 digits, uniform over 100000..999999 (no leading-zero ambiguity) */
  const n = 100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000);
  return String(n);
}

/* ── Google ID token verification (server-side, JWKS RS256) ─────────── */
type GoogleClaims = { email: string; sub: string; name?: string };
let _jwksCache: { keys: any[]; fetchedAt: number } | null = null;
const JWKS_TTL_MS = 24 * 60 * 60 * 1000;

async function fetchJwks(): Promise<any[]> {
  if (_jwksCache && Date.now() - _jwksCache.fetchedAt < JWKS_TTL_MS) return _jwksCache.keys;
  const resp = await fetch('https://www.googleapis.com/oauth2/v3/certs', {
    method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(10_000),
  });
  if (!resp.ok) throw new Error('JWKS fetch failed (HTTP ' + resp.status + ')');
  const jwks = await resp.json();
  if (!Array.isArray(jwks?.keys) || !jwks.keys.length) throw new Error('empty JWKS');
  _jwksCache = { keys: jwks.keys, fetchedAt: Date.now() };
  return _jwksCache.keys;
}

export function orgEmailOk(email: string): boolean {
  const e = String(email || '').toLowerCase().trim();
  return e.endsWith('@' + ORG_EMAIL_DOMAIN) && e.split('@')[1] === ORG_EMAIL_DOMAIN;
}

/* Verify a Google ID token end-to-end on the server. Returns the verified
   identity or throws with a short reason (never echo token contents). */
export async function verifyGoogleIdToken(credential: string): Promise<GoogleClaims> {
  const parts = String(credential || '').split('.');
  if (parts.length !== 3) throw new Error('malformed token');
  let header: any, claims: any;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  } catch {
    throw new Error('malformed token');
  }
  if (!header || header.alg !== 'RS256' || !header.kid) throw new Error('unsupported token');
  const keys = await fetchJwks();
  const jwk = keys.find((k) => k && k.kid === header.kid)
    /* unknown kid (Google rotated) → refresh the cache once */
    || await (async () => {
      _jwksCache = null;
      const fresh = await fetchJwks();
      return fresh.find((k) => k && k.kid === header.kid) || null;
    })();
  if (!jwk) throw new Error('unknown key id');
  const key = await crypto.subtle.importKey(
    'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify(
    { name: 'RSASSA-PKCS1-v1_5' },
    key,
    b64urlDecode(parts[2]),
    new TextEncoder().encode(parts[0] + '.' + parts[1]),
  );
  if (!ok) throw new Error('bad signature');
  const now = Math.floor(Date.now() / 1000);
  if (claims.aud !== GOOGLE_CLIENT_ID) throw new Error('wrong audience');
  if (!claims.exp || now > Number(claims.exp) + 60) throw new Error('token expired');
  if (!['https://accounts.google.com', 'accounts.google.com'].includes(String(claims.iss || ''))) {
    throw new Error('wrong issuer');
  }
  const email = String(claims.email || '').toLowerCase().trim();
  /* Hardening (30 Nov review): require an affirmative boolean true — a
     missing, null, or string-valued claim is NOT acceptable even when the
     signature is valid. */
  if (claims.email_verified !== true) throw new Error('email not verified');
  if (!orgEmailOk(email)) throw new Error('outside the org domain');
  /* Workspace tokens carry hd; when present it must be the org domain */
  if (claims.hd != null && String(claims.hd).toLowerCase() !== ORG_EMAIL_DOMAIN) {
    throw new Error('outside the org domain');
  }
  return { email, sub: String(claims.sub || ''), name: claims.name ? String(claims.name) : undefined };
}

/* ── session mint / lookup ───────────────────────────────────────────── */
function pruneSessions(map: SessionsMap): void {
  const now = Date.now();
  for (const k of Object.keys(map)) {
    if (!map[k] || Number(map[k].exp) <= now) delete map[k];
  }
  const keys = Object.keys(map);
  if (keys.length > SESSION_MAX_RECORDS) {
    keys.sort((a, b) => Number(map[a].lastSeen) - Number(map[b].lastSeen));
    for (const k of keys.slice(0, keys.length - SESSION_MAX_RECORDS)) delete map[k];
  }
}

export async function mintSession(email: string, provider: 'google' | 'email'): Promise<string> {
  const token = randomToken();
  const now = Date.now();
  const rec: SessionRec = {
    email: String(email).toLowerCase().trim(),
    admin: ADMIN_EMAILS.includes(String(email).toLowerCase().trim()),
    provider,
    iat: now,
    lastSeen: now,
    exp: now + SESSION_TTL_MS,
  };
  const hash = await sha256Hex(token);
  await blob.update(SESSIONS_KEY, (cur: SessionsMap | null) => {
    const map = (cur || {}) as SessionsMap;
    map[hash] = rec;
    pruneSessions(map);
    return map;
  });
  return token;
}

/* Resolve the `x-jp-session` header to a live session record. Sliding
   expiry: sessions used at least hourly stay alive up to the hard cap;
   otherwise they expire 7 days after mint. Returns null when absent/
   unknown/expired. The token itself is never stored — only its hash. */
export async function authSession(request: Request): Promise<SessionRec | null> {
  const token = (request.headers.get('x-jp-session') || '').trim();
  if (!token || token.length > 512 || !/^[A-Za-z0-9_\-]{43,128}$/.test(token)) return null;
  const hash = await sha256Hex(token);
  let map: SessionsMap;
  try { map = ((await blob.getJSON(SESSIONS_KEY)) || {}) as SessionsMap; } catch { return null; }
  const rec = map[hash];
  if (!rec) return null;
  const now = Date.now();
  if (Number(rec.exp) <= now) {
    /* drop it only if it is STILL the expired record (atomic) */
    await blob.update(SESSIONS_KEY, (cur: SessionsMap | null) => {
      if (!cur || !cur[hash] || Number(cur[hash].exp) > Date.now()) return undefined;
      delete cur[hash];
      return cur;
    }).catch(() => { /* best-effort cleanup */ });
    return null;
  }
  if (now - Number(rec.lastSeen) > SESSION_EXTEND_GAP_MS) {
    /* sliding refresh applied atomically to the CURRENT record: a session
       revoked (signed out) since our read stays revoked — never resurrected */
    let live: SessionRec | null = null;
    try {
      await blob.update(SESSIONS_KEY, (cur: SessionsMap | null) => {
        live = null;
        const r = cur && cur[hash];
        if (!r || Number(r.exp) <= Date.now()) return undefined;
        r.lastSeen = now;
        r.exp = Math.min(Number(r.iat) + SESSION_MAX_AGE_MS, now + SESSION_TTL_MS);
        cur![hash] = r;
        pruneSessions(cur!);
        live = r;
        return cur;
      });
    } catch {
      return rec;   /* refresh is best-effort; the record was valid at read time */
    }
    return live;
  }
  return rec;
}

/* Read-only session lookup for rate-limit keying (30 Nov review M2):
   validates the token against the session store WITHOUT the sliding-
   expiry side effects of authSession. Only a session that actually
   validates may key a rate bucket — caller-supplied junk tokens never do. */
export async function peekSession(request: Request): Promise<SessionRec | null> {
  const token = (request.headers.get('x-jp-session') || '').trim();
  if (!token || token.length > 512 || !/^[A-Za-z0-9_\-]{43,128}$/.test(token)) return null;
  const hash = await sha256Hex(token);
  let map: SessionsMap;
  try { map = ((await blob.getJSON(SESSIONS_KEY)) || {}) as SessionsMap; } catch { return null; }
  const rec = map[hash];
  if (!rec || Number(rec.exp) <= Date.now()) return null;
  return rec;
}

export async function dropSession(request: Request): Promise<boolean> {
  const token = (request.headers.get('x-jp-session') || '').trim();
  if (!token) return false;
  const hash = await sha256Hex(token);
  let dropped = false;
  try {
    await blob.update(SESSIONS_KEY, (cur: SessionsMap | null) => {
      dropped = false;
      if (!cur || !cur[hash]) return undefined;
      delete cur[hash];
      dropped = true;
      return cur;
    });
  } catch { return false; }
  return dropped;
}

/* ── the anonymous data-endpoint gate ──────────────────────────────────
   Call this at the top of every handler that would otherwise serve the
   stored read-only credentials to a request WITHOUT its own Authorization
   header. Returns either a live session record, null (legacy mode: proceed
   without a session), or a 401 Response the caller must return directly
   (enforcement ON and no valid session — fail closed). */
export async function anonSessionGate(request: Request): Promise<SessionRec | Response> {
  const sess = await authSession(request);
  if (sess) return sess;
  if (await sessionsEnforced()) {
    return new Response(JSON.stringify({ error: 'org sign-in required (no valid session)' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
    });
  }
  return null;   /* legacy mode: anonymous stored-cred reads still allowed */
}

/* ── email one-time codes (random, server-side delivery) ─────────────── */
function pruneEmailCodes(map: EmailCodesMap): void {
  const now = Date.now();
  for (const k of Object.keys(map)) {
    if (!map[k] || Number(map[k].exp) <= now) delete map[k];
  }
  const keys = Object.keys(map);
  if (keys.length > EMAIL_CODE_MAX_PENDING) {
    keys.sort((a, b) => Number(map[a].sentAt) - Number(map[b].sentAt));
    for (const k of keys.slice(0, keys.length - EMAIL_CODE_MAX_PENDING)) delete map[k];
  }
}

/* Delivery state is terminal and attempt-scoped (30 Nov follow-up): a write
   is applied only when (a) the record still belongs to THIS delivery attempt
   (the gen token — a newer code request replaces the record wholesale) and
   (b) no terminal state was recorded yet (sticky: first terminal result
   wins, so a late completion can never overwrite a newer recorded state). */
async function markDelivery(key: string, delivery: string, gen?: string): Promise<void> {
  try {
    await blob.update(EMAIL_CODES_KEY, (map: EmailCodesMap | null) => {
      const rec = map && map[key];
      if (!rec) return undefined;
      if (gen !== undefined && rec.gen !== gen) return undefined;
      if (rec.delivery && rec.delivery !== 'pending') return undefined;
      rec.delivery = delivery;
      return map;
    });
  } catch { /* diagnostics only — never fatal */ }
}

/* Deliver the code email in the background. NEVER awaited by the request
   path, so a slow mail server cannot hang the sign-in UX. The result is
   recorded on the code record for diagnostics.
   Bounded delivery (30 Nov review M3): the background mailer must reach a
   recorded failure even when the mail service NEVER answers. ONE overall
   deadline covers the whole send; tests override it via __jpEmailTimeoutMs
   (read at call time so a test hook set after module load still applies). */
function emailDeliveryTimeoutMs(): number {
  return (globalThis as any).__jpEmailTimeoutMs || 90_000;
}

/* The timer is cancelled as soon as the race settles, so a successful send
   leaves no outstanding deadline timer behind. */
function raceDeadline<T>(p: Promise<T>, ms: number, what: string): { result: Promise<T> } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const result = Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(what + ' timed out after ' + Math.round(ms / 1000) + 's')), ms);
    }),
  ]);
  result.then(
    () => { if (timer) { clearTimeout(timer); timer = null; } },
    () => { if (timer) { clearTimeout(timer); timer = null; } },
  );
  return { result };
}

async function deliverEmailCode(email: string, code: string, subject: string, gen?: string): Promise<void> {
  const body =
    'Hello,\n\n' +
    'Your one-time access code for JiraPulse is:\n\n' +
    code + '\n\n' +
    'It expires in 10 minutes. Enter it on the JiraPulse page you opened.\n\n' +
    'If you did not request this, ignore this email.';
  try {
    /* org mailbox only (email.ts: Gmail REST when configured, else SMTP
       submission). No third-party fallback: a failure is recorded and the
       user simply requests a new code. */
    await raceDeadline(sendPlatformEmail({
      to: email,
      subject,
      text: body,
    }), emailDeliveryTimeoutMs(), 'email delivery').result;
    await markDelivery(email, 'sent', gen);
  } catch (e) {
    await markDelivery(email, 'failed: ' + String((e as Error)?.message || e), gen);
  }
}

/* Generate a random code, store only its hash, and hand it to the
   background mailer. Throws only on cooldown / storage errors — delivery
   happens asynchronously (see deliverEmailCode). */
export async function startEmailCode(email: string, subject: string): Promise<void> {
  const key = String(email).toLowerCase().trim();
  const now = Date.now();
  const code = randomCode();
  /* gen identifies THIS delivery attempt: only its own background mailer
     may write a delivery state onto this record (a hung previous attempt
     finishing late must not overwrite the newer request's state). */
  const gen = randomToken().slice(0, 16);
  const rec: EmailCodeRec = {
    hash: await sha256Hex(key + '|' + code),
    exp: now + EMAIL_CODE_TTL_MS,
    attempts: 0,
    sentAt: now,
    delivery: 'pending',
    gen,
  };
  /* cooldown check + insert in ONE atomic step: parallel requests on any
     replica cannot both pass the cooldown and send two codes */
  await blob.update(EMAIL_CODES_KEY, (cur: EmailCodesMap | null) => {
    const map = (cur || {}) as EmailCodesMap;
    const prev = map[key];
    if (prev && Date.now() - Number(prev.sentAt) < EMAIL_CODE_COOLDOWN_MS) {
      throw new Error('code already sent — wait a minute and check your inbox');
    }
    map[key] = rec;
    pruneEmailCodes(map);
    return map;
  });
  void deliverEmailCode(key, code, subject, gen);
}

/* Verify a submitted code against the stored hash. Failures increment the
   attempt counter (persisted); exceeding the cap burns the code. */
export async function verifyEmailCode(email: string, code: string): Promise<boolean> {
  const key = String(email).toLowerCase().trim();
  const hash = await sha256Hex(key + '|' + String(code || '').trim());
  /* check + consume/count in ONE atomic step (fail closed: a storage error
     throws → the request fails, never "verified but not consumed"). Parallel
     verifications of the same code: exactly one wins; parallel wrong guesses
     are all counted against the cap. */
  let ok = false;
  await blob.update(EMAIL_CODES_KEY, (map: EmailCodesMap | null) => {
    ok = false;
    const rec = map && map[key];
    if (!rec || Number(rec.exp) <= Date.now()) return undefined;
    if (Number(rec.attempts) >= EMAIL_CODE_MAX_ATTEMPTS) return undefined;
    if (hash !== rec.hash) {
      rec.attempts = Number(rec.attempts) + 1;
      map![key] = rec;
      return map;
    }
    delete map![key];
    ok = true;
    return map;
  });
  return ok;
}

/* ── public payload shape for the client ─────────────────────────────── */
export type SessionPublic = { email: string; admin: boolean; provider: string; exp: number };

export function sessionPublic(rec: SessionRec): SessionPublic {
  return { email: rec.email, admin: !!rec.admin, provider: rec.provider, exp: Number(rec.exp) };
}

export function isAdminEmail(email: string): boolean {
  return ADMIN_EMAILS.includes(String(email || '').toLowerCase().trim());
}
