/**
 * JiraPulse relay test mocks — shared store, Jira REST, Google JWKS and the
 * org mailer, all in-process. No network access happens in the tests.
 */
import { generateKeyPairSync, createSign } from 'node:crypto';

/* ── store mock (same API as cors-relay-node/blob.ts) ───────────────── */
export function makeBlobMock() {
  const store = new Map<string, unknown>();
  /* keys listed here make getJSON throw — used to simulate a storage
     outage (H1: the enforcement-policy read must fail CLOSED) */
  const failKeys = new Set<string>();
  const locks = new Map<string, Promise<unknown>>();
  const windows = new Map<string, number>();
  /* keys passed through update(), in order (atomicity assertions) */
  const updates: string[] = [];
  return {
    store,
    failKeys,
    updates,
    windows,
    async getJSON(key: string): Promise<unknown> {
      if (failKeys.has(key)) throw new Error('simulated blob outage for ' + key);
      if (!store.has(key)) return undefined;
      return JSON.parse(JSON.stringify(store.get(key)));
    },
    async setJSON(key: string, value: unknown): Promise<void> {
      if (failKeys.has(key)) throw new Error('simulated blob outage for ' + key);
      store.set(key, JSON.parse(JSON.stringify(value)));
    },
    /* atomic read-modify-write: serialized per key, like the real store
       (the mutator may be async — other keys keep interleaving) */
    update(key: string, fn: (cur: any) => any): Promise<any> {
      const prev = locks.get(key) || Promise.resolve();
      const run = prev.then(async () => {
        if (failKeys.has(key)) throw new Error('simulated blob outage for ' + key);
        const cur = store.has(key) ? JSON.parse(JSON.stringify(store.get(key))) : null;
        updates.push(key);
        const next = await fn(cur);
        if (next === undefined) return cur;
        store.set(key, JSON.parse(JSON.stringify(next)));
        return JSON.parse(JSON.stringify(next));
      });
      const tail = run.catch(() => {});
      locks.set(key, tail);
      return run;
    },
    async incrWindow(key: string, windowMs: number): Promise<number> {
      if (failKeys.has(key) || failKeys.has(key.split(':')[0])) throw new Error('simulated blob outage for ' + key);
      const now = Date.now();
      const w = windows.get(key);
      const fresh = !w || w <= now || !store.has(key);
      const n = fresh ? 1 : (Number(store.get(key)) || 0) + 1;
      if (fresh) windows.set(key, now + windowMs);
      store.set(key, n);
      return n;
    },
    async incr(key: string): Promise<number> {
      if (failKeys.has(key)) throw new Error('simulated blob outage for ' + key);
      const n = (Number(store.get(key)) || 0) + 1;
      store.set(key, n);
      return n;
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
    async list(): Promise<string[]> {
      return [...store.keys()];
    },
  };
}

/* ── upstream (Jira + Google JWKS) fetch mock ──────────────────────── */
export type UpstreamCall = { url: string; method: string; auth: string; body: string | null };
export type UpstreamMock = {
  calls: UpstreamCall[];
  jiraCalls: () => UpstreamCall[];
  clearCalls: () => void;
  routes: Map<string, (u: URL, call: UpstreamCall) => { status: number; json?: unknown }>;
  /* org mailer (email.ts sendPlatformEmail) — delivers by default */
  /* recipients whose delivery NEVER resolves (M3: the background mailer
     must reach a recorded bounded failure) */
  mailHang: Set<string>;
  /* recipients whose delivery succeeds only after N ms (late completion) */
  mailLate: Map<string, number>;
  /* recipients whose delivery is rejected immediately */
  mailFail: Set<string>;
  /* successful deliveries: { to, subject, text } */
  platformEmails: { to: string; subject: string; text: string }[];
  fetch: (input: any, init?: any) => Promise<Response>;
};

export function makeUpstreamMock(): UpstreamMock {
  const calls: UpstreamCall[] = [];
  const routes = new Map<string, (u: URL, call: UpstreamCall) => { status: number; json?: unknown }>();
  const mailHang = new Set<string>();
  const mailLate = new Map<string, number>();
  const mailFail = new Set<string>();
  const platformEmails: { to: string; subject: string; text: string }[] = [];

  /* mock for the org mailer (email.ts: Gmail REST / SMTP) — the ONLY
     delivery path since the third-party fallback was removed */
  (globalThis as any).__jpPlatformEmail = async (opts: { to: string; subject: string; text: string }) => {
    const to = String(opts.to);
    if (mailHang.has(to)) return new Promise<void>(() => { /* never settles */ });
    if (mailLate.has(to)) await new Promise((r) => setTimeout(r, mailLate.get(to)!));
    if (mailFail.has(to)) throw new Error('simulated mail rejection');
    platformEmails.push({ to, subject: String(opts.subject || ''), text: String(opts.text || '') });
  };

  async function fetch(input: any, init?: any): Promise<Response> {
    const url = typeof input === 'string' ? input : String(input.url ?? input);
    const method = String(init?.method || 'GET').toUpperCase();
    const headers = new Headers(init?.headers || (typeof input !== 'string' ? input.headers : undefined));
    const auth = headers.get('authorization') || '';
    const body = init?.body != null ? String(init.body) : null;
    const call: UpstreamCall = { url, method, auth, body };
    calls.push(call);

    const u = new URL(url);

    /* route table (Jira / Google JWKS) */
    const key = u.host + u.pathname;
    const route = routes.get(key) || routes.get(u.host + u.pathname.replace(/\?.*$/, ''));
    if (route) {
      const r0 = (route as any)(u, call);
      /* handlers may be async (a thenable) — used to simulate slow upstreams */
      const r = (r0 && typeof r0.then === 'function') ? await r0 : r0;
      return jsonRes(r.status, r.json);
    }
    return jsonRes(404, { error: 'no mock route for ' + key });
  }

  return {
    calls,
    jiraCalls: () => calls.filter((c) => c.url.includes('.atlassian.net/')),
    clearCalls: () => { calls.length = 0; },
    routes,
    mailHang,
    mailLate,
    mailFail,
    platformEmails,
    fetch,
  };
}

function jsonRes(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj ?? {}), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/* ── Google ID token signer (test RSA key + JWKS) ────────────────────── */
export const { publicKey: GOOGLE_TEST_PUBLIC_KEY, privateKey: GOOGLE_TEST_PRIVATE_KEY } =
  generateKeyPairSync('rsa', { modulusLength: 2048 });

export const GOOGLE_TEST_KID = 'test-key-1';

export function googleTestJwks() {
  const jwk = GOOGLE_TEST_PUBLIC_KEY.export({ format: 'jwk' }) as any;
  return { keys: [{ ...jwk, kid: GOOGLE_TEST_KID, alg: 'RS256', use: 'sig' }] };
}

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function signGoogleIdToken(payload: Record<string, unknown>, kid = GOOGLE_TEST_KID): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const signer = createSign('RSA-SHA256');
  signer.update(header + '.' + body);
  const sig = b64url(signer.sign(GOOGLE_TEST_PRIVATE_KEY));
  return header + '.' + body + '.' + sig;
}

export function googleClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: 'https://accounts.google.com',
    aud: '671098966570-21bp1aeud5o2glbjsliif3foi6n71gmh.apps.googleusercontent.com',
    sub: '1234567890',
    email: 'viewer@caucasusauto.com',
    email_verified: true,
    hd: 'caucasusauto.com',
    name: 'Org Viewer',
    iat: now - 60,
    exp: now + 300,
    ...overrides,
  };
}
