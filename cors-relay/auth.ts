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
 *     server-side through FormSubmit. The code never passes through the
 *     browser that requested it.
 *   - Sessions: opaque 256-bit tokens stored as SHA-256 hashes in blob
 *     storage. Data endpoints accept them via the `x-jp-session` header.
 *
 * Enforcement is flag-gated (`?cmd=auth:enforce`, admin token; blob-backed).
 * Flag OFF (default): legacy clients (no session logic) keep working — the
 * GitHub Pages deployment stays functional until the operator flips the
 * switch. Flag ON: every anonymous stored-cred data read requires a valid
 * session (fail closed).
 */
import { blob } from "https://esm.town/v/std/blob";
import { email as sendPlatformEmail } from "https://esm.town/v/std/email";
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
  const map = ((await blob.getJSON(SESSIONS_KEY)) || {}) as SessionsMap;
  map[hash] = rec;
  pruneSessions(map);
  await blob.setJSON(SESSIONS_KEY, map);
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
  if (Number(rec.exp) <= now) { delete map[hash]; await blob.setJSON(SESSIONS_KEY, map).catch(() => {}); return null; }
  if (now - Number(rec.lastSeen) > SESSION_EXTEND_GAP_MS) {
    rec.lastSeen = now;
    rec.exp = Math.min(Number(rec.iat) + SESSION_MAX_AGE_MS, now + SESSION_TTL_MS);
    map[hash] = rec;
    pruneSessions(map);
    await blob.setJSON(SESSIONS_KEY, map).catch(() => { /* best-effort */ });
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
  try {
    const map = ((await blob.getJSON(SESSIONS_KEY)) || {}) as SessionsMap;
    if (map[hash]) { delete map[hash]; await blob.setJSON(SESSIONS_KEY, map); return true; }
  } catch { /* ignore */ }
  return false;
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
    const map = ((await blob.getJSON(EMAIL_CODES_KEY)) || {}) as EmailCodesMap;
    const rec = map[key];
    if (!rec) return;
    if (gen !== undefined && rec.gen !== gen) return;
    if (rec.delivery && rec.delivery !== 'pending') return;
    rec.delivery = delivery;
    await blob.setJSON(EMAIL_CODES_KEY, map);
  } catch { /* diagnostics only — never fatal */ }
}

/* Deliver the code email in the background. NEVER awaited by the request
   path: FormSubmit accepts the submission within seconds (verified live on
   20 Nov — even aborted fetches were delivered), but its HTTP response can
   take 40s+ from datacenter egress, which would hang the sign-in UX. The
   result is recorded on the code record for diagnostics. */
/* Bounded delivery (30 Nov review M3): the background mailer must reach a
   recorded failure even when the mail service NEVER resolves — a pending
   delivery may not hang forever. Same documented Val Town exception as
   before: no AbortSignal (a signal-carrying fetch to formsubmit.co never
   completes on this runtime — verified live 20 Nov), so a timer races the
   delivery instead. Tests override the deadline via __jpEmailTimeoutMs
   (read at call time so a test hook set after module load still applies). */
function emailDeliveryTimeoutMs(): number {
  return (globalThis as any).__jpEmailTimeoutMs || 90_000;
}

/* ONE overall deadline (30 Nov follow-up): the timer covers headers AND
   body parsing together — two separate races could add up past the budget.
   The timer is cancelled as soon as the race settles, so a successful send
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
    /* ONE overall budget (30 Nov follow-up): ALL delivery stages share a
       single deadline — each stage only gets the time the previous ones
       left unspent, so the total can never exceed the configured budget. */
    const budgetMs = emailDeliveryTimeoutMs();
    const deadlineAt = Date.now() + budgetMs;

    /* ── Stage 1 (30 Nov round 3): Val Town PLATFORM email ──
       FormSubmit degraded badly for datacenter sources (verified live:
       submissions from Val Town never completed — delivery stuck 'pending'
       — while the same payload from a residential IP worked; earlier the
       JSON/table path delivered EMPTY bodies). std/email is the platform's
       own fast, key-less transport and needs no third-party bot checks. */
    try {
      await raceDeadline(sendPlatformEmail({
        to: email,
        subject,
        text: body,
      }), Math.max(1, deadlineAt - Date.now()), 'platform email').result;
      await markDelivery(email, 'sent', gen);
      return;
    } catch {
      /* platform email rejected or hung — fall through to the FormSubmit
         fallback with whatever budget remains */
    }

    /* ── Stage 2 (fallback): FormSubmit with the REMAINING shared budget ── */
    const resp = await raceDeadline(fetch('https://formsubmit.co/ajax/' + encodeURIComponent(email), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json',
        /* FormSubmit's bot check treats a request with no Origin/Referer as
           "a local HTML file" and rejects/hangs it — present a browser-like
           site origin so server-side delivery is accepted. */
        'Origin': 'https://ananiadevsurashvili-byte.github.io',
        'Referer': 'https://ananiadevsurashvili-byte.github.io/jira-pulse/',
      },
      body: new URLSearchParams({
        /* Classic urlencoded form fields (30 Nov round 3): FormSubmit's
           JSON/table rendering currently delivers EMPTY bodies (verified
           live — the code text was stripped), while the classic form
           encoding delivers the fields verbatim. The email field is in the
           URL; the fields below carry subject + body. */
        _subject: subject,
        message: body,
        _captcha: 'false',
      }).toString(),
    }), Math.max(1, deadlineAt - Date.now()), 'email delivery').result;
    const data = await raceDeadline(resp.json().catch(() => ({})), Math.max(1, deadlineAt - Date.now()), 'email delivery read').result;
    /* FormSubmit returns `success` as a STRING ("true"/"false"), not a
       boolean — accept both spellings or real rejections look like success. */
    const okFlag = !!data && (data.success === true || String(data.success).toLowerCase() === 'true');
    if (!resp.ok || !okFlag) {
      const reason = String((data && (data.message || data.error)) || ('HTTP ' + resp.status));
      throw new Error(reason);
    }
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
  const map = ((await blob.getJSON(EMAIL_CODES_KEY)) || {}) as EmailCodesMap;
  const prev = map[key];
  const now = Date.now();
  if (prev && now - Number(prev.sentAt) < EMAIL_CODE_COOLDOWN_MS) {
    throw new Error('code already sent — wait a minute and check your inbox');
  }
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
  map[key] = rec;
  pruneEmailCodes(map);
  await blob.setJSON(EMAIL_CODES_KEY, map);
  void deliverEmailCode(key, code, subject, gen);
}

/* Verify a submitted code against the stored hash. Failures increment the
   attempt counter (persisted); exceeding the cap burns the code. */
export async function verifyEmailCode(email: string, code: string): Promise<boolean> {
  const key = String(email).toLowerCase().trim();
  const map = ((await blob.getJSON(EMAIL_CODES_KEY)) || {}) as EmailCodesMap;
  const rec = map[key];
  const now = Date.now();
  if (!rec || Number(rec.exp) <= now) return false;
  if (Number(rec.attempts) >= EMAIL_CODE_MAX_ATTEMPTS) return false;
  const hash = await sha256Hex(key + '|' + String(code || '').trim());
  if (hash !== rec.hash) {
    rec.attempts = Number(rec.attempts) + 1;
    map[key] = rec;
    await blob.setJSON(EMAIL_CODES_KEY, map);
    return false;
  }
  delete map[key];
  await blob.setJSON(EMAIL_CODES_KEY, map).catch(() => { /* best-effort */ });
  return true;
}

/* ── public payload shape for the client ─────────────────────────────── */
export type SessionPublic = { email: string; admin: boolean; provider: string; exp: number };

export function sessionPublic(rec: SessionRec): SessionPublic {
  return { email: rec.email, admin: !!rec.admin, provider: rec.provider, exp: Number(rec.exp) };
}

export function isAdminEmail(email: string): boolean {
  return ADMIN_EMAILS.includes(String(email || '').toLowerCase().trim());
}
