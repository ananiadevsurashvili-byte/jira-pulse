/**
 * JiraPulse relay test mocks — Val Town blob, Jira REST, Google JWKS and
 * FormSubmit, all in-process. No network access happens in the tests.
 */
import { generateKeyPairSync, createSign } from 'node:crypto';

/* ── blob mock (Val Town std/blob) ───────────────────────────────────── */
export function makeBlobMock() {
  const store = new Map<string, unknown>();
  /* keys listed here make getJSON throw — used to simulate a storage
     outage (H1: the enforcement-policy read must fail CLOSED) */
  const failKeys = new Set<string>();
  return {
    store,
    failKeys,
    async getJSON(key: string): Promise<unknown> {
      if (failKeys.has(key)) throw new Error('simulated blob outage for ' + key);
      if (!store.has(key)) return undefined;
      return JSON.parse(JSON.stringify(store.get(key)));
    },
    async setJSON(key: string, value: unknown): Promise<void> {
      if (failKeys.has(key)) throw new Error('simulated blob outage for ' + key);
      store.set(key, JSON.parse(JSON.stringify(value)));
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
    async list(): Promise<string[]> {
      return [...store.keys()];
    },
  };
}

/* ── upstream (Jira + Google + FormSubmit) fetch mock ────────────────── */
export type UpstreamCall = { url: string; method: string; auth: string; body: string | null };
export type UpstreamMock = {
  calls: UpstreamCall[];
  jiraCalls: () => UpstreamCall[];
  clearCalls: () => void;
  routes: Map<string, (u: URL, call: UpstreamCall) => { status: number; json?: unknown }>;
  formSubmits: { email: string; payload: any; origin: string | null; referer: string | null }[];
  /* emails whose FormSubmit delivery NEVER resolves (M3: the background
     mailer must reach a recorded bounded failure) */
  formSubmitHang: Set<string>;
  /* emails whose FormSubmit fetch resolves SUCCESS after N ms (late
     completion: a slow-but-eventually-fine delivery) */
  formSubmitLate: Map<string, number>;
  /* emails whose FormSubmit fetch resolves SUCCESS after N ms but whose
     response BODY never resolves (single overall budget: the body read
     must only get the time the header stage left unspent) */
  formSubmitBodyHangAfter: Map<string, number>;
  /* emails whose FormSubmit responds immediately with success:"false" */
  formSubmitFail: Set<string>;
  /* emails the PLATFORM mailer (std/email, stage 1) delivers — by default
     the platform mailer THROWS in tests so the FormSubmit fallback path is
     exercised (that is what production looked like all previous rounds) */
  platformEmailOk: Set<string>;
  /* platform mailer deliveries: { to, subject, text } */
  platformEmails: { to: string; subject: string; text: string }[];
  fetch: (input: any, init?: any) => Promise<Response>;
};

export function makeUpstreamMock(): UpstreamMock {
  const calls: UpstreamCall[] = [];
  const formSubmits: { email: string; payload: any; origin: string | null; referer: string | null }[] = [];
  const routes = new Map<string, (u: URL, call: UpstreamCall) => { status: number; json?: unknown }>();
  const formSubmitHang = new Set<string>();
  const formSubmitLate = new Map<string, number>();
  const formSubmitBodyHangAfter = new Map<string, number>();
  const formSubmitFail = new Set<string>();
  const platformEmailOk = new Set<string>();
  const platformEmails: { to: string; subject: string; text: string }[] = [];

  /* mock for https://esm.town/v/std/email — throws by default so the
     FormSubmit fallback path is exercised; emails in platformEmailOk are
     delivered through the fast platform stage (30 Nov round 3 design). */
  (globalThis as any).__jpPlatformEmail = async (opts: { to: string; subject: string; text: string }) => {
    if (!platformEmailOk.has(opts.to)) throw new Error('platform email unavailable (test default)');
    platformEmails.push({ to: String(opts.to), subject: String(opts.subject || ''), text: String(opts.text || '') });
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

    /* FormSubmit (server-side email delivery of the one-time code).
       Mimic the REAL service: a submission without browser-like Origin/
       Referer headers is rejected with success:"false" (a STRING) and
       HTTP 200 — exactly what formsubmit.co returns for bare calls. */
    if (u.hostname === 'formsubmit.co' && u.pathname.startsWith('/ajax/')) {
      const email = decodeURIComponent(u.pathname.slice('/ajax/'.length));
      /* the relay posts either JSON (legacy) or urlencoded form fields — accept both */
      const payload = body ? (body.startsWith('{') ? JSON.parse(body) : Object.fromEntries(new URLSearchParams(body))) : {};
      const origin = headers.get('origin');
      const referer = headers.get('referer');
      const accepted = !!(origin && referer);
      formSubmits.push({ email, payload, origin, referer });
      if (formSubmitHang.has(email)) {
        /* never resolves — like a mail service that accepts nothing back */
        return new Promise<Response>(() => {});
      }
      if (formSubmitBodyHangAfter.has(email)) {
        /* headers arrive (after a delay) but the body NEVER arrives */
        await new Promise((r) => setTimeout(r, formSubmitBodyHangAfter.get(email)!));
        return new Response(
          new ReadableStream({ start() { /* deliberately never closes */ } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (formSubmitLate.has(email)) {
        /* slow upstream: headers + body only arrive after N ms */
        await new Promise((r) => setTimeout(r, formSubmitLate.get(email)!));
      }
      if (formSubmitFail.has(email)) {
        return jsonRes(200, { success: 'false', message: 'simulated FormSubmit rejection' });
      }
      return jsonRes(200, accepted
        ? { success: 'true', message: 'The form was submitted successfully.' }
        : { success: 'false', message: 'Make sure you open this page through a web server, FormSubmit will not work in pages browsed as HTML files.' });
    }

    /* route table (Jira / Google JWKS) */
    const key = u.host + u.pathname;
    const route = routes.get(key) || routes.get(u.host + u.pathname.replace(/\?.*$/, ''));
    if (route) {
      const r = route(u, call);
      return jsonRes(r.status, r.json);
    }
    return jsonRes(404, { error: 'no mock route for ' + key });
  }

  return {
    calls,
    jiraCalls: () => calls.filter((c) => c.url.includes('.atlassian.net/')),
    clearCalls: () => { calls.length = 0; },
    routes,
    formSubmits,
    formSubmitHang,
    formSubmitLate,
    formSubmitBodyHangAfter,
    formSubmitFail,
    platformEmailOk,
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
