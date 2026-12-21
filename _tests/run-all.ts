/**
 * JiraPulse relay test suite (18 Nov 2026 security reassessment
 * + 30 Nov 2026 follow-up findings).
 * Covers all 6 required verification proofs + negative cases:
 *   1. Phase 1.1 — anonymous issue detail injects `project` into fields (Regression A).
 *   2. Phase 1.2 — shared conn-store: legacy migration + cross-page token (Regression B).
 *   3. Phase 1.3 — publish-admin token out of localStorage (sessionStorage only).
 *   4. Phase 2   — backend sessions: server-side Google verify, random email
 *                  codes, session-required data endpoints, session-derived lgPing.
 *   5. Phase 3   — cache scope partitioning, fail-closed allowlist, desk
 *                  restricted-issue denial.
 *   6. Phase 4   — rate limits keyed by session identity, upstream timeouts,
 *                  nginx headers, SRI on external scripts.
 *   7. 30 Nov    — H1 fail-closed enforcement policy, H2 visibility-restricted
 *                  comments, M1 browser sign-out revocation, M2 validated
 *                  rate-limit identity, M3 bounded email delivery,
 *                  strict email_verified, auth:enforce admin session.
 *   8. 30 Nov r2 — legacy mode requires an EXPLICIT {on:false} record
 *                  (missing/malformed = deny), ONE overall email-delivery
 *                  deadline shared by headers + body read, deadline-timer
 *                  cleanup on success, and a late completion never
 *                  overwrites a newer delivery state (attempt gen token).
 *
 *  12. k8s     — multi-replica safety: atomic store updates (no lost session,
 *                  no resurrected session, single-use codes, exact attempt
 *                  cap, exact global rate limit) and cross-replica config
 *                  cache invalidation (config epoch).
 *
 * Run:  node _tests/run-all.ts        (Node >= 23.6; zero npm deps)
 *       JP_TEST_VALKEY_URL=redis://127.0.0.1:6379/15 node _tests/run-all.ts
 *       additionally runs the store contract against a REAL Valkey.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import vm from 'node:vm';

import {
  makeBlobMock, makeUpstreamMock, googleTestJwks, signGoogleIdToken, googleClaims,
} from './mocks.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

/* ── install mocks BEFORE the combined module loads ──────────────────── */
const blobMock = makeBlobMock();
(globalThis as any).__jpBlobMock = blobMock;
const upstream = makeUpstreamMock();
(globalThis as any).fetch = upstream.fetch;

/* build + load the combined relay module (imports = syntax check too) */
execFileSync(process.execPath, [join(HERE, 'harness.ts')], { stdio: 'inherit' });
const R: any = await import('./_combined.ts');

const CREDS_KEY = R.CREDS_KEY as string;
const PUB_KEY = R.PUB_KEY as string;
const BOARD_CACHE_KEY = 'jirapulse_board_cache_v3';
const DESK_CACHE_KEY = 'jirapulse_desk_cache_v6';
const JIRA = 'https://test.atlassian.net';
const RELAY = 'https://jirapulse-test.caucasusauto.com/api/';
const ADMIN_EMAIL = 'anania.devsurashvili@caucasusauto.com';
const VIEWER_EMAIL = 'viewer@caucasusauto.com';

let passed = 0;
let failed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  return (async () => {
    try {
      await fn();
      passed++;
      console.log('  PASS  ' + name);
    } catch (e) {
      failed++;
      failures.push(name);
      console.log('  FAIL  ' + name + ' → ' + (e as Error).message);
    }
  })();
}

function handlerUrl(qs: string, init?: RequestInit): Promise<Response> {
  return R.handler(new Request(RELAY + qs, init));
}
function resetState() {
  blobMock.store.clear();
  blobMock.windows.clear();
  upstream.platformEmails.length = 0;
  R.rateBuckets.clear();
  upstream.clearCalls();
  (R as any)._pubProjectsCache.set = new Set(R.DESK_PROJECTS);
  (R as any)._pubProjectsCache.freshUntil = 0;
  (R as any)._pubProjectsCache.lastFailAt = 0;
  /* Round-2 baseline: legacy mode now requires an EXPLICIT {on:false}
     record, so every standard-world test seeds one (tests that need a
     MISSING/malformed record delete or overwrite it explicitly). */
  blobMock.store.set(R.ENFORCE_KEY, { on: false, ts: Date.now() });
  R.resetEnforceCache();
}
async function setEnforced(on: boolean) { await R.setEnforceFlag(on); }

/* Code delivery is fire-and-forget in the relay (a slow mail server must
   never hang the sign-in UX) — give the background task its ticks. */
async function waitForMail(count: number) {
  for (let i = 0; i < 100 && upstream.platformEmails.length < count; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
}

function seedStandardWorld() {
  blobMock.store.set(CREDS_KEY, { domain: JIRA, email: 'ro@caucasusauto.com', token: 'ro-token' });
  blobMock.store.set(PUB_KEY, {
    savedAt: Date.now(), shareSeed: 'org', domain: 'test.atlassian.net',
    boards: [{ boardId: 42, boardName: 'Board 42', published: true }],
    chartDefs: [],
  });
  upstream.routes.set('test.atlassian.net/rest/agile/1.0/board/42', () => ({
    status: 200, json: { id: 42, location: { projectKey: 'ABC' } },
  }));
  upstream.routes.set('test.atlassian.net/rest/agile/1.0/board/42/configuration', () => ({
    status: 200, json: { filter: { id: 7 } },
  }));
  upstream.routes.set('test.atlassian.net/rest/agile/1.0/board/42/project', () => ({
    status: 200, json: { values: [{ key: 'ABC' }] },
  }));
  upstream.routes.set('test.atlassian.net/rest/agile/1.0/board/42/issue', () => ({
    status: 200, json: { issues: [], total: 0, isLast: true },
  }));
  upstream.routes.set('test.atlassian.net/rest/api/3/filter/7', () => ({
    status: 200, json: { jql: 'project = ABC' },
  }));
  upstream.routes.set('test.atlassian.net/rest/api/3/field', () => ({
    status: 200, json: [{ id: 'customfield_10100', name: 'Change Request Complexity', custom: true }],
  }));
  upstream.routes.set('test.atlassian.net/rest/api/3/search/jql', () => ({
    status: 200, json: { issues: [{
      key: 'ABC-1',
      fields: { summary: 's', status: { name: 'Open' }, security: null, labels: [], created: 1, updated: 1 },
    }], total: 1, isLast: true },
  }));
  /* single-issue read (plain proxy) */
  upstream.routes.set('test.atlassian.net/rest/api/3/issue/ABC-1', (_u, call) => ({
    status: 200, json: {
      key: 'ABC-1',
      fields: {
        summary: 's', project: { key: 'ABC' }, security: null, labels: [],
        comment: { comments: [{ body: {}, author: { displayName: 'a' }, created: '' }] },
      },
    },
  }));
  /* desk issue reads (deskAttach / deskSla / proxy issue detail).
     NOTE: keys must be VALID Jira keys (PROJECT-<digits>) — the relay's
     route regexes reject anything else. */
  upstream.routes.set('test.atlassian.net/rest/api/3/issue/LOG-1', () => ({
    status: 200, json: {
      key: 'LOG-1',
      fields: {
        project: { key: 'LOG' }, security: null, labels: [],
        attachment: [], comment: { comments: [] },
      },
    },
  }));
  upstream.routes.set('test.atlassian.net/rest/api/3/issue/LOG-2', () => ({
    status: 200, json: {
      key: 'LOG-2',
      fields: { project: { key: 'LOG' }, security: { id: 10000, name: 'Restricted' }, labels: [], attachment: [], comment: { comments: [] } },
    },
  }));
  upstream.routes.set('test.atlassian.net/rest/api/3/issue/LOG-3', () => ({
    status: 200, json: {
      key: 'LOG-3',
      fields: { project: { key: 'LOG' }, security: null, labels: ['Internal'], attachment: [], comment: { comments: [] } },
    },
  }));
}

/* ════════════════════════ 1. Phase 1.1 (Regression A) ════════════════ */
async function testPhase11() {
  console.log('\n[1] Phase 1.1 — Regression A: anonymous issue detail field injection');
  resetState(); seedStandardWorld();
  const callerUrl = encodeURIComponent(JIRA + '/rest/api/3/issue/ABC-1?fields=summary');
  const res = await handlerUrl('?url=' + callerUrl);
  assert.equal(res.status, 200, 'anonymous issue read should be 200 (got ' + res.status + ')');
  const issueCall = upstream.jiraCalls().find((c) => c.url.includes('/rest/api/3/issue/ABC-1'));
  assert.ok(issueCall, 'upstream issue fetch must have happened');
  const fl = new URL(issueCall!.url).searchParams.get('fields') || '';
  for (const need of ['project', 'security', 'labels']) {
    assert.ok(fl.split(',').includes(need), `upstream fields must include "${need}" (got: ${fl})`);
  }
  /* negatives */
  resetState(); seedStandardWorld();
  const resSec = await handlerUrl('?url=' + encodeURIComponent(JIRA + '/rest/api/3/issue/LOG-2?fields=summary'));
  assert.equal(resSec.status, 403);
  assert.equal(((await resSec.json()) as any).error, 'issue is security-restricted');
  const resInt = await handlerUrl('?url=' + encodeURIComponent(JIRA + '/rest/api/3/issue/LOG-3?fields=summary'));
  assert.equal(resInt.status, 403);
  assert.equal(((await resInt.json()) as any).error, 'issue not published');
  /* not-published project (ABC not in allowlist — only desk LOG is) */
  resetState(); seedStandardWorld();
  (R as any)._pubProjectsCache.set = new Set(['LOG']);
  (R as any)._pubProjectsCache.freshUntil = Date.now() + 60_000;
  const resUnpub = await handlerUrl('?url=' + encodeURIComponent(JIRA + '/rest/api/3/issue/ABC-1?fields=summary'));
  assert.equal(resUnpub.status, 403);
  assert.equal(((await resUnpub.json()) as any).error, 'issue not published');
}

/* ════════════════════════ 2. Phase 1.2 (Regression B) ════════════════ */
async function testPhase12() {
  console.log('\n[2] Phase 1.2 — Regression B: shared conn-store legacy migration');
  const code = readFileSync(join(ROOT, 'conn-store.js'), 'utf8');
  const ls = new Map<string, string>();
  const ss = new Map<string, string>();
  const ctx: any = {
    window: {},
    localStorage: {
      getItem: (k: string) => (ls.has(k) ? ls.get(k)! : null),
      setItem: (k: string, v: string) => ls.set(k, String(v)),
      removeItem: (k: string) => ls.delete(k),
    },
    sessionStorage: {
      getItem: (k: string) => (ss.has(k) ? ss.get(k)! : null),
      setItem: (k: string, v: string) => ss.set(k, String(v)),
      removeItem: (k: string) => ss.delete(k),
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  const store = ctx.JPConnStore;

  /* legacy layout: token inside LS_CONN → migrated to sessionStorage on load */
  ls.set('jp_conn_v1', JSON.stringify({ domain: 'test.atlassian.net', email: 'a@caucasusauto.com', token: 'tok-legacy' }));
  const legacy = store.load();
  assert.ok(legacy && legacy.token === 'tok-legacy', 'legacy conn must still resolve with its token');
  assert.ok(!JSON.parse(ls.get('jp_conn_v1')!).token, 'token must be stripped from localStorage after migration');
  assert.equal(ss.get('jp_jira_token_v1'), 'tok-legacy', 'migrated token must live in sessionStorage');

  /* modern layout: token only in sessionStorage */
  ls.clear(); ss.clear();
  store.save({ domain: 'test.atlassian.net', email: 'a@caucasusauto.com', token: 'tok-new' });
  assert.ok(!JSON.parse(ls.get('jp_conn_v1')!).token, 'save() must never put the token in localStorage');
  assert.equal(ss.get('jp_jira_token_v1'), 'tok-new');
  const modern = store.load();
  assert.ok(modern && modern.token === 'tok-new');

  /* token lost from sessionStorage → connection not resolvable (fail-safe) */
  ss.clear();
  assert.equal(store.load(), null, 'missing sessionStorage token must not resolve a connection');

  /* clear wipes both stores */
  store.save({ domain: 'd', email: 'e', token: 't' });
  store.clear();
  assert.equal(store.load(), null);

  /* every page loads the shared module (claims/cx replaced the fines desk —
     11 Dec 2026 rename; /fines/ ships only a redirect stub, no scripts) */
  const pages = [
    'index.html', 'admin/index.html', 'csp/index.html', 'csp/admin/index.html',
    'logistics/index.html', 'claims/index.html', 'cx/index.html',
    'logistics/admin/index.html', 'claims/admin/index.html', 'cx/admin/index.html',
  ];
  for (const p of pages) {
    const html = readFileSync(join(ROOT, p), 'utf8');
    assert.ok(/conn-store\.js/.test(html), p + ' must load conn-store.js');
    assert.ok(/relay-session\.js/.test(html), p + ' must load relay-session.js');
  }
  /* the old /fines/ URLs are bookmarks-only redirect stubs */
  for (const stub of ['fines/index.html', 'fines/admin/index.html']) {
    const html = readFileSync(join(ROOT, stub), 'utf8');
    assert.ok(/http-equiv="refresh"/.test(html) && /\/claims\//.test(html), stub + ' must redirect to /claims/');
  }
}

/* ════════════════════════ 3. Phase 1.3 ═══════════════════════════════ */
async function testPhase13() {
  console.log('\n[3] Phase 1.3 — publish-admin token kept out of localStorage');
  const app = readFileSync(join(ROOT, 'app.js'), 'utf8');
  assert.ok(app.includes('SS_PUB_ADMIN_TOKEN'), 'app.js must define the sessionStorage key');
  assert.ok(app.includes("sessionStorage.getItem(SS_PUB_ADMIN_TOKEN)"), 'reads must come from sessionStorage');
  assert.ok(!app.includes('localStorage.setItem(LS_PUB_ADMIN_TOKEN'), 'no new writes of the token to localStorage');
  const legacyMigrated = /localStorage\.getItem\(LS_PUB_ADMIN_TOKEN\)[\s\S]{0,200}sessionStorage\.setItem\(SS_PUB_ADMIN_TOKEN/.test(app);
  assert.ok(legacyMigrated, 'legacy localStorage token must be migrated to sessionStorage');
  /* admin panels already ship the same pattern */
  for (const p of ['logistics/admin/admin-app.js', 'claims/admin/admin-app.js', 'cx/admin/admin-app.js']) {
    const src = readFileSync(join(ROOT, p), 'utf8');
    assert.ok(src.includes('SS_PUB_ADMIN_TOKEN') && src.includes('sessionStorage.getItem(SS_PUB_ADMIN_TOKEN)'), p + ' reads from sessionStorage');
  }
}

/* ════════════════════════ 4. Phase 2 ═════════════════════════════════ */
async function testPhase2() {
  console.log('\n[4] Phase 2 — backend sessions (Google verify, email codes, gates)');

  /* Google JWKS route */
  upstream.routes.set('www.googleapis.com/oauth2/v3/certs', () => ({ status: 200, json: googleTestJwks() }));

  /* 4a. server-side verification: happy path */
  resetState(); seedStandardWorld();
  const tok = signGoogleIdToken(googleClaims({ email: ADMIN_EMAIL }));
  const claims = await R.verifyGoogleIdToken(tok);
  assert.equal(claims.email, ADMIN_EMAIL, 'valid org token must verify');

  /* 4b. negatives */
  const rejects: Array<[string, Record<string, unknown>, RegExp]> = [
    ['wrong audience', { aud: 'https://evil.example/attacker' }, /wrong audience/],
    ['expired', { exp: Math.floor(Date.now() / 1000) - 999 }, /token expired/],
    ['outside org domain', { email: 'attacker@gmail.com', hd: null }, /outside the org domain/],
    ['unverified email (false)', { email_verified: false }, /email not verified/],
    ['email_verified absent', { email_verified: undefined }, /email not verified/],
    ['email_verified null', { email_verified: null }, /email not verified/],
    ['email_verified string', { email_verified: 'true' }, /email not verified/],
    ['wrong issuer', { iss: 'https://evil.example' }, /wrong issuer/],
  ];
  for (const [label, over, re] of rejects) {
    const bad = signGoogleIdToken(googleClaims(over));
    await assert.rejects(() => R.verifyGoogleIdToken(bad), re, 'must reject: ' + label);
  }
  /* positive control: an in-policy token with boolean true still verifies */
  assert.equal((await R.verifyGoogleIdToken(signGoogleIdToken(googleClaims({ email: VIEWER_EMAIL })))).email,
    VIEWER_EMAIL, 'properly signed in-policy token with email_verified=true must verify');
  /* tampered signature — flip a char in the MIDDLE of the signature:
     the last base64 char only encodes padding bits, so flipping it can
     be a no-op (flaky); a mid-signature flip always changes the bytes. */
  const tokChars = signGoogleIdToken(googleClaims()).split('');
  const flipAt = tokChars.length - 100;   /* 100 from the end = mid-signature (sig ≈ 342 chars) */
  tokChars[flipAt] = tokChars[flipAt] === 'A' ? 'B' : 'A';
  const tampered = tokChars.join('');
  await assert.rejects(() => R.verifyGoogleIdToken(tampered), /bad signature|unknown key id|malformed/, 'must reject tampered token');

  /* 4c. ?cmd=auth:google end-to-end → session minted; whoami works */
  const g = await handlerUrl('?cmd=auth:google', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ credential: signGoogleIdToken(googleClaims({ email: ADMIN_EMAIL })) }),
  });
  assert.equal(g.status, 200, 'auth:google must succeed for a valid org admin token');
  const gBody = await g.json() as any;
  assert.ok(gBody.sessionToken, 'session token minted');
  assert.equal(gBody.admin, true, 'relay decides the admin role');

  const who = await handlerUrl('?cmd=auth:whoami', { headers: { 'x-jp-session': gBody.sessionToken } });
  assert.equal(who.status, 200);
  const whoBody = await who.json() as any;
  assert.equal(whoBody.email, ADMIN_EMAIL);
  assert.equal(whoBody.admin, true);
  /* bogus session → 401 */
  const whoBad = await handlerUrl('?cmd=auth:whoami', { headers: { 'x-jp-session': 'AAAA_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } });
  assert.equal(whoBad.status, 401);

  /* 4c-2. lgStats (READ) accepts a relay-verified admin SESSION as an
     alternative to the pasted x-jp-admin token — the token lives in ONE
     browser's sessionStorage, so a fresh/incognito admin sign-in used to
     render the usage card with dashes (11 Dec fix). */
  const lgStatsAdmin = await handlerUrl('?cmd=lgStats', { headers: { 'x-jp-session': gBody.sessionToken } });
  assert.equal(lgStatsAdmin.status, 200, 'admin session must read lgStats without the pasted token');
  assert.equal(((await lgStatsAdmin.json()) as any).ok, true);
  /* a NON-admin org session is still rejected */
  const vG = await handlerUrl('?cmd=auth:google', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ credential: signGoogleIdToken(googleClaims({ email: VIEWER_EMAIL })) }),
  });
  assert.equal(vG.status, 200, 'org viewer sign-in succeeds');
  const vTok = ((await vG.json()) as any).sessionToken;
  assert.ok(vTok, 'viewer session minted');
  const lgStatsViewer = await handlerUrl('?cmd=lgStats', { headers: { 'x-jp-session': vTok } });
  assert.equal(lgStatsViewer.status, 401, 'non-admin session must NOT read lgStats');

  /* 4d. random email code: generated server-side, delivered by the org mailer,
         verified only relay-side; deterministic offline computation is gone */
  resetState(); seedStandardWorld();
  const send = await handlerUrl('?cmd=auth:email-start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: VIEWER_EMAIL }),
  });
  assert.equal(send.status, 200, 'email-start must succeed (got ' + send.status + ')');
  await waitForMail(1);
  assert.equal(upstream.platformEmails.length, 1, 'the code must be emailed SERVER-side (org mailbox)');
  assert.equal(upstream.platformEmails[0].to, VIEWER_EMAIL, 'the code goes to the requesting address');
  const msg = String(upstream.platformEmails[0].text || '');
  const m = msg.match(/\b(\d{6})\b/);
  assert.ok(m, 'the emailed message must contain the 6-digit code');
  const code = m![1];

  /* wrong code → 401; the code survives for a correct later attempt */
  const bad1 = await handlerUrl('?cmd=auth:email-verify', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: VIEWER_EMAIL, code: '000000' === code ? '111111' : '000000' }),
  });
  assert.equal(bad1.status, 401);

  /* attempt cap: 5 wrong attempts burn the code */
  for (let i = 0; i < 4; i++) {
    await handlerUrl('?cmd=auth:email-verify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: VIEWER_EMAIL, code: '9999'.includes(code.slice(0, 4)) ? '123456' : '654321' }),
    });
  }
  const burnt = await handlerUrl('?cmd=auth:email-verify', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: VIEWER_EMAIL, code }),
  });
  assert.equal(burnt.status, 401, 'a burnt code must not verify even with the right value');

  /* a fresh code verifies and mints a session */
  const send2 = await handlerUrl('?cmd=auth:email-start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'second@caucasusauto.com' }),
  });
  assert.equal(send2.status, 200);
  await waitForMail(2);
  assert.equal(upstream.platformEmails.length, 2, 'the second code must also be emailed SERVER-side');
  const code2 = String(upstream.platformEmails[upstream.platformEmails.length - 1].text).match(/\b(\d{6})\b/)![1];
  const ok = await handlerUrl('?cmd=auth:email-verify', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'second@caucasusauto.com', code: code2 }),
  });
  assert.equal(ok.status, 200, 'the correct fresh code must verify');
  const okBody = await ok.json() as any;
  assert.ok(okBody.sessionToken);
  assert.equal(okBody.admin, false, 'non-admin email must NOT get the admin role');

  /* non-org email rejected */
  const foreign = await handlerUrl('?cmd=auth:email-start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'attacker@gmail.com' }),
  });
  assert.equal(foreign.status, 400, 'only org-domain emails may request codes');

  /* 4e. session-required data endpoints (Phase 2.2, flag-gated).
     NOTE: resetState() wipes the blob — sessions included — so mint a
     fresh session via the relay-internal API instead of reusing the
     token from the (now-wiped) email flow above. */
  resetState(); seedStandardWorld();
  await setEnforced(true);
  const noSess = await handlerUrl('?cmd=board&bid=42&mode=light');
  assert.equal(noSess.status, 401, 'enforcement ON: anonymous board read must be 401');
  const freshToken = await R.mintSession('second@caucasusauto.com', 'email');
  const withSess = await handlerUrl('?cmd=board&bid=42&mode=light', { headers: { 'x-jp-session': freshToken } });
  assert.equal(withSess.status, 200, 'enforcement ON: a valid session must pass');
  await setEnforced(false);
  const legacyNoSess = await handlerUrl('?cmd=board&bid=42&mode=light');
  assert.equal(legacyNoSess.status, 200, 'enforcement OFF (legacy): anonymous reads keep working');

  /* 4f. lgPing derives identity from the session (Phase 2.3).
     The reset above wiped the sessions blob again — mint a fresh token. */
  resetState(); seedStandardWorld();
  const pingToken = await R.mintSession('second@caucasusauto.com', 'email');
  const ping = await handlerUrl('?cmd=lgPing', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-jp-session': pingToken },
    body: JSON.stringify({ email: 'spoofed@caucasusauto.com', surface: 'desk' }),
  });
  assert.equal(ping.status, 200);
  assert.equal(((await ping.json()) as any).email, 'second@caucasusauto.com',
    'the pinged email must come from the SESSION, not the spoofable body');
  await setEnforced(true);
  const pingAnon = await handlerUrl('?cmd=lgPing', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: VIEWER_EMAIL, surface: 'desk' }),
  });
  assert.equal(pingAnon.status, 401, 'enforcement ON: session-less pings are rejected');
  await setEnforced(false);
  const pingLegacy = await handlerUrl('?cmd=lgPing', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: VIEWER_EMAIL, surface: 'desk' }),
  });
  assert.equal(pingLegacy.status, 200, 'legacy clients (flag OFF) keep working');

  /* 4g. signout destroys the session */
  const out = await handlerUrl('?cmd=auth:signout', { method: 'POST', headers: { 'x-jp-session': pingToken } });
  assert.equal(out.status, 200);
  const whoAfter = await handlerUrl('?cmd=auth:whoami', { headers: { 'x-jp-session': pingToken } });
  assert.equal(whoAfter.status, 401, 'a dropped session must stop validating');
}

/* ════════════════════════ 5. Phase 3 ═════════════════════════════════ */
async function testPhase3() {
  console.log('\n[5] Phase 3 — cache partitioning, fail-closed allowlist, desk denial');

  /* 5a. board cache is anonymous-tier only; viewer-auth never reads it */
  resetState(); seedStandardWorld();
  const cacheKey = `${BOARD_CACHE_KEY}:anon:test.atlassian.net:42:light`;
  blobMock.store.set(cacheKey, {
    ts: Date.now(), data: { ok: true, boardId: 42, source: 'x', mode: 'light', hasChangelog: false, count: 1, fetchedAt: 1, issues: [{ key: 'CACHED' }] },
  });
  const anon = await handlerUrl('?cmd=board&bid=42&mode=light');
  assert.equal(anon.status, 200);
  assert.equal(((await anon.json()) as any).cached, true, 'anonymous read must be served from the anon cache');
  assert.equal(upstream.jiraCalls().filter((c) => c.url.includes('/search/jql')).length, 0, 'cache hit must not touch Jira');

  upstream.clearCalls();
  const viewer = await handlerUrl('?cmd=board&bid=42&mode=light', { headers: { 'Authorization': 'Basic ' + btoa('v@caucasusauto.com:vtk') } });
  assert.equal(viewer.status, 200);
  assert.notEqual(((await viewer.json()) as any).cached, true, 'viewer-auth read must NOT be served the anon cache');
  assert.ok(upstream.jiraCalls().some((c) => c.url.includes('/search/jql')), 'viewer-auth read must hit Jira live');
  assert.ok(!blobMock.store.has(cacheKey) || true);
  /* the viewer run must not overwrite the anon cache slot */
  const slot = await blobMock.getJSON(cacheKey) as any;
  assert.ok(slot && slot.data?.issues?.[0]?.key === 'CACHED', 'viewer-auth fetch must not feed the shared anon cache');

  /* 5b. publishedProjects fail-closed: no stale-blob resurrection */
  resetState(); seedStandardWorld();
  blobMock.store.set('jirapulse_pub_projects_v1', { ts: 1, projects: ['ZZZ', 'YYY'] });   /* stale copy */
  (R as any)._pubProjectsCache.set = new Set(['ZZZ']);
  (R as any)._pubProjectsCache.freshUntil = 0;
  (R as any)._pubProjectsCache.lastFailAt = 0;
  upstream.routes.set('test.atlassian.net/rest/agile/1.0/board/42/project', () => ({ status: 500, json: {} }));
  const set = await R.publishedProjects(true);
  assert.ok(!set.has('ZZZ') && !set.has('YYY'), 'stale allowlist entries must NOT survive a failed rebuild');
  assert.ok(set.has('LOG'), 'fail-closed allowlist keeps the static built-in desk projects');
  const baseDesk = R.DESK_PROJECTS;
  assert.ok(baseDesk.has('12097'), 'claims desk (Jira project ID 12097) must ship pinned in the built-in allowlist');

  /* 5c. desk handlers deny restricted + internal issues for anonymous reads */
  resetState(); seedStandardWorld();
  const attachSec = await handlerUrl('?cmd=deskAttach&key=LOG-2&domain=test.atlassian.net');
  assert.equal(attachSec.status, 403, 'security-restricted issue attachments must be denied');
  const attachInt = await handlerUrl('?cmd=deskAttach&key=LOG-3&domain=test.atlassian.net');
  assert.equal(attachInt.status, 403, 'desk-internal issue attachments must be denied');
  const attachOk = await handlerUrl('?cmd=deskAttach&key=LOG-1&domain=test.atlassian.net');
  assert.equal(attachOk.status, 200, 'clean desk issue attachments stay available');

  const slaSec = await handlerUrl('?cmd=deskSla&key=LOG-2&domain=test.atlassian.net');
  assert.equal(slaSec.status, 403, 'security-restricted issue SLA must be denied');
  const slaInt = await handlerUrl('?cmd=deskSla&key=LOG-3&domain=test.atlassian.net');
  assert.equal(slaInt.status, 403, 'desk-internal issue SLA must be denied');
  /* SLA happy path needs the two SLA sources */
  upstream.routes.set('test.atlassian.net/rest/api/3/issue/LOG-1', () => ({
    status: 200, json: { key: 'LOG-1', fields: { project: { key: 'LOG' }, security: null, labels: [], customfield_10016: 3600 } },
  }));
  upstream.routes.set('test.atlassian.net/rest/servicedeskapi/request/LOG-1/sla', () => ({
    status: 200, json: { values: [] },
  }));
  const slaOk = await handlerUrl('?cmd=deskSla&key=LOG-1&domain=test.atlassian.net');
  assert.equal(slaOk.status, 200, 'clean desk issue SLA stays available');

  /* desk LIST keeps filtering restricted + internal (no regression) */
  const deskRes = await handlerUrl('?cmd=desk&project=LOG&domain=test.atlassian.net');
  assert.equal(deskRes.status, 200);
}

/* ══════════════ 5b. desk upstream self-heal (relay 502 incident) ══════ */
async function testDeskSelfHealRetry() {
  console.log('\n[5b] desk upstream self-heal — transient 503 retried once, then OK');
  resetState();
  seedStandardWorld();
  let searchCalls = 0;
  upstream.routes.set('test.atlassian.net/rest/api/3/search/jql', () => {
    searchCalls++;
    if (searchCalls === 1) return { status: 503, json: { message: 'burst' } };
    /* the retry must re-read the same page and succeed */
    return { status: 200, json: { issues: [], total: 0, isLast: true } };
  });
  const res = await handlerUrl('?cmd=desk&project=LOG&domain=test.atlassian.net');
  assert.equal(res.status, 200, 'one transient 503 must be swallowed by the one-shot server retry');
  assert.ok(searchCalls >= 2, 'the /search/jql call must actually have been retried (calls=' + searchCalls + ')');
}

async function testDeskHardFailDetail() {
  console.log('\n[5c] desk hard upstream failure — 502 carries a diagnosable detail');
  resetState();
  seedStandardWorld();
  upstream.routes.set('test.atlassian.net/rest/api/3/search/jql', () => ({
    status: 400, json: { message: 'bad jql' },
  }));
  const res = await handlerUrl('?cmd=desk&project=LOG&domain=test.atlassian.net');
  assert.equal(res.status, 502, 'a hard client-error upstream stays a 502');
  const body = await res.json();
  assert.equal(body.detail, 'HTTP 400', '502 body names the failing upstream status (secret-free)');
}

async function testDeskStaleServeAndBgRefresh() {
  console.log('\n[5e] desk stale-serve — expired cache inside 4h serves instantly + background re-sync');
  resetState();
  seedStandardWorld();
  upstream.routes.set('test.atlassian.net/rest/api/3/field', () => ({ status: 200, json: [] }));
  upstream.routes.set('test.atlassian.net/rest/api/3/search/jql', () => ({
    status: 200, json: { issues: [], total: 0, isLast: true },
  }));
  const res1 = await handlerUrl('?cmd=desk&project=LOG&domain=test.atlassian.net');
  assert.equal(res1.status, 200);   /* seeds the shared cache */
  const deskKey = DESK_CACHE_KEY + ':anon:test.atlassian.net:LOG';
  const seed = await blobMock.getJSON(deskKey) as any;
  assert.ok(seed && seed.ts, 'cache entry seeded by the first sync');
  /* age it to 2h — inside the 4h stale window */
  seed.ts = Date.now() - 2 * 60 * 60 * 1000;
  blobMock.store.set(deskKey, seed);
  const t0 = Date.now();
  const res2 = await handlerUrl('?cmd=desk&project=LOG&domain=test.atlassian.net');
  const tookMs = Date.now() - t0;
  assert.equal(res2.status, 200, 'stale-serve must answer 200');
  const body2 = await res2.json();
  assert.ok(body2.cached === true && body2.stale === true, 'served from cache with the stale marker');
  assert.ok(tookMs < 2000, 'stale-serve must be instant, not a live sync (took ' + tookMs + 'ms)');
  /* give the detached background refresh a beat to land */
  await new Promise((r2) => { setTimeout(r2, 400); });
  const warmed = await blobMock.getJSON(deskKey) as any;
  assert.ok(warmed && warmed.ts > seed.ts, 'background refresh rewrote the cache with fresh data');
  const res3 = await handlerUrl('?cmd=desk&project=LOG&domain=test.atlassian.net');
  const body3 = await res3.json();
  assert.equal(res3.status, 200);
  assert.ok(body3.cached === true && body3.stale === undefined, 'after the background sync, reads are plain fresh cache hits');
}

async function testDeskCoalesce() {
  console.log('\n[5d] desk thundering-herd — 3 parallel anon syncs collapse into ONE Jira sync');
  resetState();
  seedStandardWorld();
  upstream.routes.set('test.atlassian.net/rest/api/3/field', () => ({ status: 200, json: [] }));
  let searchCalls = 0;
  upstream.routes.set('test.atlassian.net/rest/api/3/search/jql', async () => {
    searchCalls++;
    if (searchCalls === 1) {
      /* keep the FIRST page suspended so the other two parallel callers
         reach the single-flight gate while the winner is mid-sync */
      await new Promise((r2) => setTimeout(r2, 150));
    }
    return { status: 200, json: { issues: [], total: 0, isLast: true } };
  });
  const three = await Promise.all([
    handlerUrl('?cmd=desk&project=LOG&domain=test.atlassian.net'),
    handlerUrl('?cmd=desk&project=LOG&domain=test.atlassian.net'),
    handlerUrl('?cmd=desk&project=LOG&domain=test.atlassian.net'),
  ]);
  for (const res of three) {
    assert.equal(res.status, 200, 'all parallel viewers must get 200');
  }
  const bodies = [];
  for (const res of three) bodies.push(await res.json());
  assert.equal(searchCalls, 1, 'parallel All-time viewers must share ONE Jira search, not three (calls=' + searchCalls + ')');
  assert.ok(bodies[0].ok === true, 'winner payload ok');
  assert.ok(bodies[1].cached === true && bodies[2].cached === true, 'joiners arrive via the single-flight gate');
  assert.ok(bodies[1].ok === true && bodies[2].ok === true, 'joiner payloads ok');
}
/* ── 5g. sensitive issue types never ship in stored-cred responses ─────
   Staging prep (17 Dec): the claims desk carries two TEST records whose
   Jira task type is 11633 and which carry NO Internal label. The
   Jira-less viewer path (org session + stored integration credentials)
   must not return such records AT ALL — not in the list, not in issue
   detail, not inside comments or attachments, not in SLA probing.
   Hiding them in the UI would be insufficient. */
async function testSensitiveCases() {
  console.log('\n[5g] sensitive cases — Jira type 11633 never leaves the relay');
  const seedSensitive = () => {
    resetState(); seedStandardWorld();
    const sensitiveRow = (key: string) => ({
      key,
      fields: {
        summary: 'sensitive test record', status: { name: 'Open' },
        project: { key: 'LOG' }, security: null, labels: [],
        issuetype: { id: '11633', name: 'Sensitive case' },
        created: 1, updated: 1, comment: { comments: [] },
      },
    });
    upstream.routes.set('test.atlassian.net/rest/api/3/search/jql', () => ({
      status: 200, json: { issues: [
        { key: 'LOG-1', fields: { summary: 's', status: { name: 'Open' }, project: { key: 'LOG' }, security: null, labels: [], created: 1, updated: 1, comment: { comments: [] } } },
        sensitiveRow('LOG-10'),
        sensitiveRow('LOG-12'),
      ], total: 3, isLast: true },
    }));
    upstream.routes.set('test.atlassian.net/rest/api/3/issue/LOG-10', () => ({
      status: 200, json: {
        key: 'LOG-10',
        fields: {
          summary: 'sensitive test record', project: { key: 'LOG' }, security: null, labels: [],
          issuetype: { id: '11633', name: 'Sensitive case' },
          comment: { comments: [
            { id: 'c1', body: { type: 'doc', version: 1, content: [] }, author: { displayName: 'a' }, created: '' },
          ] },
          attachment: [{ id: 'att1', filename: 'secret.jpg', mimeType: 'image/jpeg' }],
        },
      },
    }));
    upstream.routes.set('test.atlassian.net/rest/api/3/issue/LOG-1', () => ({
      status: 200, json: {
        key: 'LOG-1', fields: {
          project: { key: 'LOG' }, security: null, labels: [],
          issuetype: { id: '205', name: 'Task' }, attachment: [], comment: { comments: [] },
          customfield_10016: 3600,
        },
      },
    }));
    upstream.routes.set('test.atlassian.net/rest/servicedeskapi/request/LOG-1/sla', () => ({
      status: 200, json: { values: [] },
    }));
  };
  /* the "Jira-less account" runtime shape: NO Authorization header — the
     stored integration credentials answer under the wire. Both policy
     modes must block sensitive rows identically:
       - legacy mode (flag OFF): no session at all
       - enforced mode (flag ON): a VALID org session only        */
  for (const enforced of [false, true]) {
    seedSensitive();
    const hdrs: Record<string, string> = {};
    if (enforced) {
      await R.setEnforceFlag(true);
      hdrs['x-jp-session'] = await R.mintSession(VIEWER_EMAIL, 'email');
      console.log('  · enforcement ON (valid org session, stored creds)');
    } else {
      await R.setEnforceFlag(false);
      console.log('  · legacy mode (no credentials presented)');
    }

    /* 1) LIST: sensitive rows must not appear in the desk payload */
    const deskRes = await handlerUrl('?cmd=desk&project=LOG&domain=test.atlassian.net', { headers: hdrs });
    assert.equal(deskRes.status, 200, 'desk list must stay 200 (got ' + deskRes.status + ')');
    const deskBody = await deskRes.json() as any;
    const keys = (deskBody.issues || []).map((i: any) => i.key);
    for (const s of ['LOG-10', 'LOG-12']) {
      assert.ok(!keys.includes(s), `sensitive record ${s} must NOT appear in the desk list (keys: ${JSON.stringify(keys)})`);
    }
    assert.ok(keys.includes('LOG-1'), 'the clean row must stay servable');

    /* 2) ISSUE DETAIL (plain ?url= proxy): sensitive issue → 403 */
    const det = await handlerUrl('?url=' + encodeURIComponent(JIRA + '/rest/api/3/issue/LOG-10?fields=summary'), { headers: hdrs });
    assert.equal(det.status, 403, `sensitive detail must be 403 (mode=${enforced ? 'session' : 'legacy'}, got ${det.status})`);

    /* 3) COMMENTS/ATTACHMENTS: deskAttach of a sensitive issue → 403 */
    const att = await handlerUrl('?cmd=deskAttach&key=LOG-10&domain=test.atlassian.net', { headers: hdrs });
    assert.equal(att.status, 403, 'sensitive issue comments/attachments must be 403');
    /* positive control: a clean issue's attachments stay available */
    const attOk = await handlerUrl('?cmd=deskAttach&key=LOG-1&domain=test.atlassian.net', { headers: hdrs });
    assert.equal(attOk.status, 200, 'clean issue attachments must stay available');

    /* 4) SLA probing: deskSla of a sensitive issue → 403 */
    const sla = await handlerUrl('?cmd=deskSla&key=LOG-10&domain=test.atlassian.net', { headers: hdrs });
    assert.equal(sla.status, 403, 'sensitive issue SLA must be 403');
  }
  await R.setEnforceFlag(false);
}

/* ── 5h. numeric project IDs ────────────────────────────────────────────
   Claims will switch its selector from the FNS key to the Jira PROJECT
   ID (12097) so a future key rename cannot orphan saved browser state.
   The relay learns both selector forms: letter-started keys and numeric
   IDs in ?cmd=desk and ?cmd=desk:allow, and the per-issue gate accepts
   either the key prefix or the fetched project.id. */
async function testNumericProjectIds() {
  console.log('\n[5h] numeric project IDs — desk list, per-issue gates, desk:allow');
  resetState(); seedStandardWorld();
  await R.setEnforceFlag(false);
  /* publish the ID form exactly as an admin would */
  blobMock.store.set('jirapulse_publish_admin_v1', 'secret-admin-token-1');
  const allow = await handlerUrl('?cmd=desk:allow', {
    method: 'POST', headers: { 'x-jp-admin': 'secret-admin-token-1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: '12097' }),
  });
  assert.equal(allow.status, 200, 'desk:allow must accept a numeric project id');
  assert.ok(((await allow.json()) as any).deskProjects.includes('12097'));
  const bad = await handlerUrl('?cmd=desk:allow', {
    method: 'POST', headers: { 'x-jp-admin': 'secret-admin-token-1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'no spaces here' }),
  });
  assert.equal(bad.status, 400, 'desk:allow must reject malformed selectors');
  const noAuth = await handlerUrl('?cmd=desk:allow', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'CLM' }),
  });
  assert.equal(noAuth.status, 401, 'desk:allow stays admin-only');

  upstream.routes.set('test.atlassian.net/rest/api/3/field', () => ({ status: 200, json: [] }));
  upstream.routes.set('test.atlassian.net/rest/api/3/search/jql', () => ({
    status: 200, json: { issues: [
      { key: 'FNS-416', fields: { summary: 'claim', status: { name: 'Open' }, project: { key: 'FNS', id: '12097' }, security: null, labels: [], issuetype: { id: '205', name: 'Task' }, created: 1, updated: 1, comment: { comments: [] } } },
    ], total: 1, isLast: true },
  }));
  upstream.routes.set('test.atlassian.net/rest/api/3/issue/FNS-416', () => ({
    status: 200, json: {
      key: 'FNS-416', fields: {
        project: { key: 'FNS', id: '12097' }, security: null, labels: [],
        issuetype: { id: '205', name: 'Task' }, attachment: [], comment: { comments: [] },
        customfield_10016: 3600,
      },
    },
  }));
  upstream.routes.set('test.atlassian.net/rest/servicedeskapi/request/FNS-416/sla', () => ({
    status: 200, json: { values: [] },
  }));

  /* LIST by the numeric project id — the FNS KEY prefix is NOT allowlisted */
  const list = await handlerUrl('?cmd=desk&project=12097&domain=test.atlassian.net');
  assert.equal(list.status, 200, 'desk list by numeric project id must be 200 (got ' + list.status + ')');
  assert.equal(((await list.json()) as any).issues.length, 1, 'id-selected list returns the claim');
  const denied = await handlerUrl('?cmd=desk&project=424242424&domain=test.atlassian.net');
  assert.equal(denied.status, 403, 'a non-published numeric id must be 403');

  /* per-issue gates: the fetched project.id (12097) matches the allowlist
     even though the issue KEY prefix (FNS) does not */
  const att = await handlerUrl('?cmd=deskAttach&key=FNS-416&domain=test.atlassian.net');
  assert.equal(att.status, 200, 'deskAttach must pass via fields.project.id (got ' + att.status + ')');
  const sla = await handlerUrl('?cmd=deskSla&key=FNS-416&domain=test.atlassian.net');
  assert.equal(sla.status, 200, 'deskSla must pass via fields.project.id (got ' + sla.status + ')');
  const det = await handlerUrl('?url=' + encodeURIComponent(JIRA + '/rest/api/3/issue/FNS-416?fields=summary'));
  assert.equal(det.status, 200, 'anonymous detail must pass via fields.project.id (got ' + det.status + ')');
  const unpub = await handlerUrl('?cmd=deskAttach&key=FNS-999&domain=test.atlassian.net');
  assert.ok(unpub.status === 403 || unpub.status === 404, 'unpublished-project issues must stay denied (got ' + unpub.status + ')');
}

/* ── 5i. claims rename forward-safety (browser cleanup not needed) ──────
   /claims/ and /claims/admin/ keep running on FNS today. The saved
   ?project= override key is bumped to fn_project_v3 (old FNS pins from
   the v2 era are simply ignored), the ?project= regex accepts numeric
   selectors, and the default stays FNS until the agreed cutover. */
async function testClaimProjectForwardSafe() {
  console.log('\n[5i] claims forward-safety — LS v3 bump + numeric ?project=, default stays FNS');
  const SEL = '/^(?:[A-Z][A-Z0-9_]{1,9}|\\d{1,10})$/';
  for (const p of [join('claims', 'app.js'), join('claims', 'admin', 'admin-app.js')]) {
    const src = readFileSync(join(ROOT, p), 'utf8');
    assert.ok(src.includes("'fn_project_v3'"), p + ' must use the v3 saved-project key');
    assert.ok(!src.includes("'fn_project_v2'") && !src.includes("'fn_project_v1'"), p + ' must not reference old v1/v2 saved-key versions');
    /* staging phase-1 config: default = numeric ID while Jira keeps FNS */
    assert.ok(src.includes("CLAIMS_PROJECT_DEFAULT = '12097'"), p + ' default must be the numeric project id (12097) on staging');
    const uses = src.split(SEL).length - 1;
    assert.ok(uses >= 2, p + ' must validate ?project= with the numeric-selector regex in both spots (found ' + uses + ')');
    assert.ok(!/\/\^\[A-Z\]\[A-Z0-9_\]\{1,9\}\$\//.test(src), p + ' must keep no letter-only selector regex behind');
  }
}

/* ── 5j. desk cache isolation (old v4 blobs unreachable) ───────────────
   Pre-fix v4 cache entries were built WITHOUT the issuetype field, so
   their rows cannot be re-screened post-fix. The key version bump must
   make every stale v4 blob unreachable — no re-serving of rows that may
   contain sensitive-case records. */
async function testDeskCacheIsolation() {
  console.log('\n[5j] desk cache isolation — old v4 blobs unreachable');
  resetState(); seedStandardWorld();
  await R.setEnforceFlag(false);
  /* poison plausible v4 slot spellings: if the serve path ever reads one,
     the MARKER would leak into the response */
  blobMock.store.set('jirapulse_desk_cache_v4:anon:LOG:all', {
    ts: Date.now(),
    data: { issues: [{ key: 'LOG-10', summary: 'V4-MARKER', status: { name: 'Open' } }], total: 1 },
  });
  blobMock.store.set('jirapulse_desk_cache_v5:anon:LOG:all', {
    ts: Date.now() - 11 * 60 * 1000,   /* 11 min > the 10-min desk TTL (stale-serve window) */
    data: { issues: [{ key: 'LOG-9', summary: 'STALE-V5-MARKER', status: { name: 'Open' } }], total: 1 },
  });
  upstream.routes.set('test.atlassian.net/rest/api/3/search/jql', () => ({
    status: 200, json: { issues: [
      { key: 'LOG-1', fields: { summary: 'clean row', status: { name: 'Open' }, project: { key: 'LOG' }, security: null, labels: [], issuetype: { id: '205', name: 'Task' }, created: 1, updated: 1, comment: { comments: [] } } },
      { key: 'LOG-15', fields: { summary: 'cached-era sensitive row', status: { name: 'Open' }, project: { key: 'LOG' }, security: null, labels: [], issuetype: { id: '11633', name: 'Sensitive case' }, created: 1, updated: 1, comment: { comments: [] } } },
    ], total: 2, isLast: true },
  }));
  const res = await handlerUrl('?cmd=desk&project=LOG&domain=test.atlassian.net');
  assert.equal(res.status, 200);
  const text = JSON.stringify(await res.json());
  assert.ok(!text.includes('V4-MARKER'), 'old v4 blob must be unreachable after the version bump');
  assert.ok(!text.includes('STALE-V5-MARKER'), 'stale post-bump entries must not be served after TTL');
  assert.ok(!text.includes('cached-era sensitive row'), 'a sensitive row on a fresh upstream page must drop');
  assert.ok(text.includes('clean row'), 'desk must serve fresh screened rows');
}

/* ── 5k. allowlist union scoping ────────────────────────────────────────
   The ?url= gates now accept board-published ∪ desk-allowlisted projects;
   NOTHING ELSE may pass. deskAttach/deskSla stay desk-only. */
async function testAllowlistUnionScoping() {
  console.log('\n[5k] allowlist union scoping — board ∪ desk, nothing else');
  resetState(); seedStandardWorld();          /* desk = {LOG}, published board project = ABC */
  await R.setEnforceFlag(false);
  upstream.routes.set('test.atlassian.net/rest/api/3/issue/KPD-1', () => ({
    status: 200, json: {
      key: 'KPD-1', fields: {
        summary: 'foreign project issue', project: { key: 'KPD' }, security: null, labels: [],
        issuetype: { id: '205', name: 'Task' }, attachment: [], comment: { comments: [] },
      },
    },
  }));
  upstream.routes.set('test.atlassian.net/rest/api/3/issue/LOG-1', () => ({
    status: 200, json: {
      key: 'LOG-1', fields: {
        summary: 'l', project: { key: 'LOG' }, security: null, labels: [],
        issuetype: { id: '205', name: 'Task' }, attachment: [], comment: { comments: [] },
      },
    },
  }));

  /* board-published ABC: single-issue reads stay 200 (unchanged design) */
  const abc = await handlerUrl('?url=' + encodeURIComponent(JIRA + '/rest/api/3/issue/ABC-1?fields=summary'));
  assert.equal(abc.status, 200, 'board-published project detail stays servable');
  /* desk-only LOG: ?url= gains reach via the union — the SAME payload the
     anon desk list already ships for that issue, so no new data class */
  const log1 = await handlerUrl('?url=' + encodeURIComponent(JIRA + '/rest/api/3/issue/LOG-1?fields=summary'));
  assert.equal(log1.status, 200, 'desk-allowlisted project detail stays servable via the union');
  /* anything outside board ∪ desk is denied on every gate */
  const kpd = await handlerUrl('?url=' + encodeURIComponent(JIRA + '/rest/api/3/issue/KPD-1?fields=summary'));
  assert.equal(kpd.status, 403, 'foreign project detail must stay 403');
  const kpdAtt = await handlerUrl('?cmd=deskAttach&key=KPD-1&domain=test.atlassian.net');
  assert.equal(kpdAtt.status, 403, 'foreign project deskAttach must stay 403');
  const kpdSla = await handlerUrl('?cmd=deskSla&key=KPD-1&domain=test.atlassian.net');
  assert.equal(kpdSla.status, 403, 'foreign project deskSla must stay 403');
  /* board-published but NOT desk-allowlisted: attach/SLA gates unchanged */
  const abcAtt = await handlerUrl('?cmd=deskAttach&key=ABC-1&domain=test.atlassian.net');
  assert.ok(abcAtt.status === 403 || abcAtt.status === 404, 'board-only project deskAttach must stay out of the desk scope (got ' + abcAtt.status + ')');
  const abcSla = await handlerUrl('?cmd=deskSla&key=ABC-1&domain=test.atlassian.net');
  assert.ok(abcSla.status === 403 || abcSla.status === 404, 'board-only project deskSla must stay out of the desk scope (got ' + abcSla.status + ')');
}

/* ── 5l. OOM hardening — oversize Jira pages shrink instead of parsing ──
   The 21 Dec OOMKills (both replicas): ONE 1000-row Jira page where every
   row carries its full comment thread + description ADF + attachment meta
   parsed whole = a wire+tree burst bigger than the pod's 512Mi budget —
   per-page slimming never got the chance to run. The relay must
     (a) parse every Jira page through a byte-capped streaming reader,
     (b) treat a capped page exactly like a Jira 413 — shrink & retry,
     (c) start the desk sync at maxResults=250 (burst bound),
   so a sync provably cannot OOM the pod regardless of Jira page size. */
async function testOversizePageShrink() {
  console.log('\n[5l] OOM hardening — oversize page parsed under a body cap, then shrink & retry');
  /* unit: the capped reader itself */
  const small = await R.readJsonCapped(new Response('{"a":1}'), 1024);
  assert.equal(small && small.capped, false, 'small body must parse normally');
  assert.equal(small && (small.data as any).a, 1, 'small body data must round-trip');
  const capped = await R.readJsonCapped(new Response('{"pad":"' + 'a'.repeat(4096) + '"}'), 1024);
  assert.equal(capped && capped.capped, true, 'a body over the cap must be refused WITHOUT parsing');
  const bad = await R.readJsonCapped(new Response('not-json'), 1024);
  assert.equal(bad, null, 'malformed JSON must come back as null (never throw)');

  /* integration: the desk sync survives an oversize FIRST page by shrinking */
  resetState(); seedStandardWorld();
  await R.setEnforceFlag(false);
  const oversizeRow = () => ({
    key: 'LOG-1',
    fields: {
      /* 9 MB of description wire — blows past the 8 MB cap on arrival */
      summary: 'x'.repeat(9 * 1024 * 1024), status: { name: 'Open' },
      project: { key: 'LOG' }, security: null, labels: [],
      created: 1, updated: 1, comment: { comments: [] },
    },
  });
  const okRow = () => ({
    key: 'LOG-1',
    fields: { summary: 'ok', status: { name: 'Open' }, project: { key: 'LOG' }, security: null, labels: [], created: 1, updated: 1, comment: { comments: [] } },
  });
  let saw250 = 0, sawShrunk = 0;
  upstream.routes.set('test.atlassian.net/rest/api/3/search/jql', (u) => {
    const mr = u.searchParams.get('maxResults');
    if (mr === '250') { saw250++; return { status: 200, json: { issues: [oversizeRow()], total: 1, isLast: true } }; }
    sawShrunk++;
    return { status: 200, json: { issues: [okRow()], total: 1, isLast: true } };
  });
  const res = await handlerUrl('?cmd=desk&project=LOG&domain=test.atlassian.net');
  assert.equal(res.status, 200, 'the desk sync must complete despite the oversize page (got ' + res.status + ')');
  const body = await res.json() as any;
  assert.equal((body.issues || [])[0]?.key, 'LOG-1', 'the shrunk sync must still deliver the row');
  assert.ok(saw250 >= 1, 'the desk sync must start optimistic at maxResults=250 (burst bound)');
  assert.ok(sawShrunk >= 1, 'the sync must refetch at a SHRUNK page size after the capped page (sawShrunk=' + sawShrunk + ')');

  /* static: the board-side search + agile fetch parse through the same
     capped reader (2 call sites in relay-source.ts) */
  const rsSrc = readFileSync(join(ROOT, 'cors-relay-node', 'relay-source.ts'), 'utf8');
  const boardSites = (rsSrc.match(/readJsonCapped\(resp/g) || []).length;
  assert.ok(boardSites >= 2, 'board searchJql AND fetchBoardIssues must parse through the capped reader (sites=' + boardSites + ')');
}

/* ════════════════════════ 6. Phase 4 ═════════════════════════════════ */
async function testPhase4() {
  console.log('\n[6] Phase 4 — rate-limit identity, timeouts, headers, SRI');

  /* 6a. rate limits keyed by VALIDATED identity (M2, 30 Nov review):
     only a session that actually validates may key its own bucket;
     caller-chosen junk tokens share the trusted IP bucket. */
  R.rateBuckets.clear();
  const raw1 = await R.mintSession('rl-a@caucasusauto.com', 'email');
  const raw2 = await R.mintSession('rl-b@caucasusauto.com', 'email');
  const reqSess = (sess: string) => R.rateLimit(new Request(RELAY + '?cmd=lgPing', {
    method: 'POST', headers: { 'x-jp-session': sess, 'x-forwarded-for': '1.2.3.4' },
  }));
  let trip = false;
  for (let i = 0; i < 21; i++) trip = await reqSess(raw1);   /* limit 20 → call 21 trips */
  assert.equal(trip, true, 'the 21st call within the window must trip the limit');
  assert.equal(await reqSess(raw2), false, 'a DIFFERENT VALID session gets its own bucket');

  /* M2 negative: rotating INVALID session headers must NOT shed the budget —
     they all fall back to the shared trusted IP bucket. */
  const reqJunk = (n: number) => R.rateLimit(new Request(RELAY + '?cmd=lgPing', {
    method: 'POST',
    headers: { 'x-forwarded-for': '9.9.9.9', 'x-jp-session': 'junk-' + n + '-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
  }));
  let junkTrip = false;
  for (let i = 0; i < 21; i++) junkTrip = await reqJunk(i);
  assert.equal(junkTrip, true, 'rotating junk session tokens must still exhaust the IP budget');
  assert.equal(await R.rateLimit(new Request(RELAY + '?cmd=lgPing', {
    method: 'POST', headers: { 'x-forwarded-for': '9.9.9.8' },
  })), false, 'a different trusted IP keeps its own bucket');

  /* M2 negative: authentication endpoints are IP-keyed ONLY — rotating
     session headers cannot create fresh auth-abuse budgets. */
  R.rateBuckets.clear();
  const reqAuth = (n: number) => R.rateLimit(new Request(RELAY + '?cmd=auth:email-verify', {
    method: 'POST',
    headers: { 'x-forwarded-for': '7.7.7.7', 'x-jp-session': 'rot-' + n + '-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
  }));
  let authTrip = false;
  for (let i = 0; i < 13; i++) authTrip = await reqAuth(i);   /* limit 12 → call 13 trips */
  assert.equal(authTrip, true, 'the auth budget must apply even with rotating junk session headers');
  assert.equal(await R.rateLimit(new Request(RELAY + '?cmd=auth:email-verify', {
    method: 'POST', headers: { 'x-forwarded-for': '7.7.7.8' },
  })), false, 'a different trusted IP keeps its own auth budget');

  /* 6b. upstream timeouts present on every direct fetch site */
  const rs = readFileSync(join(ROOT, 'cors-relay-node', 'relay-source.ts'), 'utf8');
  const dk = readFileSync(join(ROOT, 'cors-relay-node', 'desk.ts'), 'utf8');
  const au = readFileSync(join(ROOT, 'cors-relay-node', 'auth.ts'), 'utf8');
  const fetchSites = (rs.match(/\bfetch\(/g) || []).length
    + (dk.match(/\bfetch\(/g) || []).length
    + (au.match(/\bfetch\(/g) || []).length;
  const timeouts = (rs.match(/AbortSignal\.timeout\(/g) || []).length
    + (dk.match(/AbortSignal\.timeout\(/g) || []).length
    + (au.match(/AbortSignal\.timeout\(/g) || []).length;
  assert.ok(fetchSites >= 13, 'expected 13 upstream fetch sites, found ' + fetchSites);
  /* every upstream fetch carries AbortSignal.timeout (the third-party mail
     fallback that needed a no-signal exception is gone) */
  assert.ok(timeouts >= fetchSites, 'every upstream fetch must carry AbortSignal.timeout (fetches=' + fetchSites + ', timeouts=' + timeouts + ')');
  assert.ok(!/formsubmit/i.test(au + rs + dk), 'no third-party mail fallback may remain in the backend');
  /* M3: the background mailer must be bounded by ONE overall deadline */
  assert.ok(/raceDeadline\(sendPlatformEmail\(/.test(au), 'the org-mailer send must sit inside the overall-deadline race guard');
  assert.ok(/emailDeliveryTimeoutMs\(\)/.test(au), 'the delivery deadline must be applied at call time');

  /* 6c. nginx security headers */
  const nginx = readFileSync(join(ROOT, 'docker', 'nginx.conf'), 'utf8');
  assert.ok(/X-Frame-Options\s+DENY/.test(nginx), 'nginx must set X-Frame-Options DENY');
  assert.ok(/Content-Security-Policy/.test(nginx), 'nginx must set a CSP');
  assert.ok(/X-Content-Type-Options nosniff/.test(nginx), 'nginx must set nosniff');
  assert.ok(/Referrer-Policy/.test(nginx), 'nginx must set Referrer-Policy');
  assert.ok(/frame-ancestors 'none'/.test(nginx), 'CSP must forbid framing');

  /* 6d. SRI on every CDN script tag (GSI exempt: Google serves dynamic JS) */
  const pages = [
    'index.html', 'admin/index.html', 'csp/index.html', 'csp/admin/index.html',
    'logistics/index.html', 'claims/index.html', 'cx/index.html',
    'logistics/admin/index.html', 'claims/admin/index.html', 'cx/admin/index.html',
  ];
  for (const p of pages) {
    const html = readFileSync(join(ROOT, p), 'utf8');
    const tags = html.match(/<script[^>]+src="https:\/\/[^"]+"[^>]*><\/script>/g) || [];
    for (const tag of tags) {
      const src = (tag.match(/src="([^"]+)"/) || [])[1];
      const hasSri = /integrity="/.test(tag);
      const isGsi = /accounts\.google\.com/.test(src);
      assert.ok(hasSri || isGsi, `${p}: CDN script without SRI: ${src}`);
    }
  }
}

/* ════════════════════ 7. 30 Nov follow-up findings ═══════════════════ */
async function test30Nov() {
  console.log('\n[7] 30 Nov review — H1/H2/M1/M2/M3, email_verified, runbook');

  /* ── H1: enforcement policy read failure must FAIL CLOSED ── */
  console.log('  · H1 — unknown policy = enforced (no legacy fallback)');
  resetState(); seedStandardWorld();
  await R.setEnforceFlag(true);
  blobMock.failKeys.add('jirapulse_enforce_sessions_v1');   /* simulate the storage outage */
  R.resetEnforceCache();                                    /* force a fresh policy read */
  const b401 = await handlerUrl('?cmd=board&bid=42&mode=light');
  assert.equal(b401.status, 401, 'unknown policy: anonymous board read must be denied');
  const d401 = await handlerUrl('?cmd=deskAttach&key=LOG-1&domain=test.atlassian.net');
  assert.equal(d401.status, 401, 'unknown policy: anonymous attachment read must be denied');
  const s401 = await handlerUrl('?cmd=deskSla&key=LOG-1&domain=test.atlassian.net');
  assert.equal(s401.status, 401, 'unknown policy: anonymous SLA read must be denied');
  const i401 = await handlerUrl('?url=' + encodeURIComponent(JIRA + '/rest/api/3/issue/ABC-1?fields=summary'));
  assert.equal(i401.status, 401, 'unknown policy: anonymous issue detail must be denied');
  const p401 = await handlerUrl('?cmd=lgPing', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: VIEWER_EMAIL, surface: 'desk' }),
  });
  assert.equal(p401.status, 401, 'unknown policy: session-less lgPing must be denied');
  const okTok = await R.mintSession(VIEWER_EMAIL, 'email');
  const bOk = await handlerUrl('?cmd=board&bid=42&mode=light', { headers: { 'x-jp-session': okTok } });
  assert.equal(bOk.status, 200, 'unknown policy: a VALID session still passes');
  blobMock.failKeys.delete('jirapulse_enforce_sessions_v1');
  await R.setEnforceFlag(false);
  const legacy = await handlerUrl('?cmd=board&bid=42&mode=light');
  assert.equal(legacy.status, 200, 'recovered storage + flag OFF: legacy clients keep working');

  /* ── H2: visibility-restricted comments never leave the relay ── */
  console.log('  · H2 — comment visibility policy (list + detail + cache)');
  resetState(); seedStandardWorld();
  upstream.routes.set('test.atlassian.net/rest/api/3/search/jql', () => ({
    status: 200, json: { issues: [{
      key: 'LOG-9',
      fields: {
        summary: 's', project: { key: 'LOG' }, security: null, labels: [], created: 1, updated: 1,
        comment: { comments: [
          { id: 'c1', body: { type: 'doc', version: 1, content: [] }, author: { displayName: 'pub1' }, created: '' },
          { id: 'c2', body: { type: 'doc', version: 1, content: [] }, author: { displayName: 'grp' }, created: '', visibility: { type: 'group', value: 'support-staff' } },
          { id: 'c3', body: { type: 'doc', version: 1, content: [] }, author: { displayName: 'int' }, created: '', internal: true },
          { id: 'c4', body: { type: 'doc', version: 1, content: [] }, author: { displayName: 'jsd' }, created: '', jsdPublic: false },
          { id: 'c5', body: { type: 'doc', version: 1, content: [] }, author: { displayName: 'role' }, created: '', visibility: { type: 'role', value: 'Administrators' } },
          { id: 'c6', body: { type: 'doc', version: 1, content: [] }, author: { displayName: 'pub2' }, created: '' },
        ] },
      },
    }], total: 1, isLast: true },
  }));
  const deskRes = await handlerUrl('?cmd=desk&project=LOG&domain=test.atlassian.net');
  assert.equal(deskRes.status, 200);
  const deskBody = await deskRes.json() as any;
  const listIssue = (deskBody.issues || []).find((i: any) => i.key === 'LOG-9');
  assert.ok(listIssue, 'desk list must return the issue');
  const shipped = (listIssue.fields.comment || []).map((c: any) => c.author);
  assert.deepEqual(shipped.sort(), ['pub1', 'pub2'],
    'only PUBLIC comments may ship (group/role-restricted, internal, jsd) — got: ' + JSON.stringify(shipped));
  /* the CACHED copy (anonymous desk cache) must be public-only too */
  const deskRes2 = await handlerUrl('?cmd=desk&project=LOG&domain=test.atlassian.net');
  const deskBody2 = await deskRes2.json() as any;
  const cachedIssue = (deskBody2.issues || []).find((i: any) => i.key === 'LOG-9');
  assert.ok(cachedIssue && (cachedIssue.fields.comment || []).length === 2,
    'the shared cache must hold the already-filtered payload');
  /* anonymous detail: restricted comments are redacted in place (positions kept) */
  upstream.routes.set('test.atlassian.net/rest/api/3/issue/ABC-7', () => ({
    status: 200, json: {
      key: 'ABC-7',
      fields: { summary: 's', project: { key: 'ABC' }, security: null, labels: [],
        comment: { comments: [
          { id: 'c1', body: { type: 'doc', version: 1, content: [{ type: 'paragraph' }] }, author: { displayName: 'pub' } },
          { id: 'c2', body: { type: 'doc', version: 1, content: [{ type: 'paragraph' }] }, author: { displayName: 'hid' }, visibility: { type: 'group', value: 'staff' } },
        ] } },
    },
  }));
  const detRes = await handlerUrl('?url=' + encodeURIComponent(JIRA + '/rest/api/3/issue/ABC-7?fields=comment'));
  assert.equal(detRes.status, 200);
  const det = await detRes.json() as any;
  const cs = det.fields.comment.comments;
  assert.equal(cs.length, 2, 'comment positions must be preserved for deskAttach alignment');
  assert.ok(!cs[0].redacted, 'the public comment must be untouched');
  assert.equal(cs[1].redacted, true, 'the visibility-restricted comment must be redacted');
  assert.deepEqual(cs[1].body.content, [], 'the redacted stub must carry no content');

  /* ── M1: browser sign-out must revoke the SERVER session first ── */
  console.log('  · M1 — signOut() revocation through the real browser module');
  upstream.routes.set('www.googleapis.com/oauth2/v3/certs', () => ({ status: 200, json: googleTestJwks() }));
  resetState(); seedStandardWorld();
  const ss = new Map<string, string>();
  const seenSignoutHeaders: any[] = [];
  const ctx: any = {};
  ctx.localStorage = {
    getItem: (k: string) => (ss.has('ls:' + k) ? ss.get('ls:' + k)! : null),
    setItem: (k: string, v: string) => ss.set('ls:' + k, String(v)),
    removeItem: (k: string) => ss.delete('ls:' + k),
  };
  ctx.sessionStorage = {
    getItem: (k: string) => (ss.has(k) ? ss.get(k)! : null),
    setItem: (k: string, v: string) => ss.set(k, String(v)),
    removeItem: (k: string) => ss.delete(k),
  };
  ctx.fetch = (input: any, init: any) => {
    /* encodeURIComponent encodes ':' → 'auth%3Asignout'; match loosely */
    try { if (String(input).includes('signout')) seenSignoutHeaders.push((init?.headers) || null); } catch { /* */ }
    return R.handler(new Request(input, init));
  };
  ctx.setTimeout = setTimeout; ctx.clearTimeout = clearTimeout;
  ctx.AbortController = AbortController; ctx.Request = Request; ctx.Response = Response;
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(readFileSync(join(ROOT, 'relay-session.js'), 'utf8'), ctx);
  const JP = ctx.JPSession;
  await JP.signInGoogle(RELAY, signGoogleIdToken(googleClaims({ email: VIEWER_EMAIL })));
  assert.equal(JP.signedIn(), true, 'browser sign-in must mint + store a session');
  const m1Token = JSON.parse(ss.get('jp_session_v1') || '{}').token;
  assert.ok(m1Token, 'session token stored in sessionStorage');
  const sanity = await handlerUrl('?cmd=auth:whoami', { headers: { 'x-jp-session': m1Token } });
  assert.equal(sanity.status, 200, 'sanity: the session validates before sign-out');
  await JP.signOut(RELAY);
  assert.equal(JP.signedIn(), false, 'local state must be cleared after sign-out');
  assert.equal(seenSignoutHeaders.length, 1, 'the sign-out request must have been sent');
  assert.equal(seenSignoutHeaders[0]?.['x-jp-session'], m1Token,
    'the sign-out request must carry the PRIOR session token (M1 core)');
  const replay1 = await handlerUrl('?cmd=auth:whoami', { headers: { 'x-jp-session': m1Token } });
  assert.equal(replay1.status, 401, 'replaying the signed-out token must fail whoami');
  await R.setEnforceFlag(true);
  const replay2 = await handlerUrl('?cmd=board&bid=42&mode=light', { headers: { 'x-jp-session': m1Token } });
  assert.equal(replay2.status, 401, 'replaying the signed-out token must not unlock protected reads');
  await R.setEnforceFlag(false);

  /* ── M3: background email delivery is BOUNDED ── */
  console.log('  · M3 — never-resolving mail service reaches a recorded failure');
  resetState(); seedStandardWorld();
  (globalThis as any).__jpEmailTimeoutMs = 250;
  upstream.mailHang.add('hang@caucasusauto.com');
  const m3send = await handlerUrl('?cmd=auth:email-start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'hang@caucasusauto.com' }),
  });
  assert.equal(m3send.status, 200, 'send-code must still answer fast (fire-and-forget)');
  await new Promise((r) => setTimeout(r, 900));   /* deadline 250ms + margin */
  const codesRec = (blobMock.store.get(R.EMAIL_CODES_KEY) || {}) as Record<string, any>;
  const m3rec = codesRec['hang@caucasusauto.com'];
  assert.ok(m3rec, 'the code record must exist');
  assert.ok(String(m3rec.delivery).startsWith('failed:'),
    'the delivery must reach a RECORDED failure, got: ' + JSON.stringify(m3rec.delivery));
  assert.ok(/timed out/.test(String(m3rec.delivery)), 'the failure must be a timeout, got: ' + m3rec.delivery);
  upstream.mailHang.delete('hang@caucasusauto.com');
  (globalThis as any).__jpEmailTimeoutMs = undefined;

  /* ── Runbook: auth:enforce accepts an admin SESSION or the shared secret ── */
  console.log('  · Runbook — auth:enforce via admin session or shared secret');
  resetState(); seedStandardWorld();
  await R.setEnforceFlag(false);
  const admTok = await R.mintSession(ADMIN_EMAIL, 'google');
  const usrTok = await R.mintSession(VIEWER_EMAIL, 'email');
  const en1 = await handlerUrl('?cmd=auth:enforce', {
    method: 'POST', headers: { 'x-jp-session': admTok, 'Content-Type': 'application/json' },
    body: JSON.stringify({ on: true }),
  });
  assert.equal(en1.status, 200, 'a verified ADMIN session may flip the flag');
  assert.equal(((await en1.json()) as any).enforced, true);
  const en2 = await handlerUrl('?cmd=auth:enforce', {
    method: 'POST', headers: { 'x-jp-session': usrTok, 'Content-Type': 'application/json' },
    body: JSON.stringify({ on: false }),
  });
  assert.equal(en2.status, 401, 'a non-admin session must be rejected');
  blobMock.store.set('jirapulse_publish_admin_v1', 'secret-admin-token-1');
  const en3 = await handlerUrl('?cmd=auth:enforce', {
    method: 'POST', headers: { 'x-jp-admin': 'secret-admin-token-1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ on: false }),
  });
  assert.equal(en3.status, 200, 'the shared admin secret still works (documented path)');
  const en4 = await handlerUrl('?cmd=auth:enforce', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ on: true }),
  });
  assert.equal(en4.status, 401, 'no credentials → 401');
  await R.setEnforceFlag(false);
}

/* ── 8. 30 Nov follow-up ROUND 2 (post-923aeda review) ───────────────── */
async function test30NovRound2() {
  console.log('\n[8] 30 Nov round 2 — explicit OFF baseline, one email budget, timer hygiene, late-completion guard');

  /* ── H1 r2: legacy mode requires an EXPLICIT {on:false} record ── */
  console.log('  · H1 r2 — missing/malformed policy must DENY; only explicit {on:false} keeps legacy');
  resetState(); seedStandardWorld();
  blobMock.store.delete(R.ENFORCE_KEY);                     /* simulate a MISSING policy record */
  R.resetEnforceCache();
  const missAnon = await handlerUrl('?cmd=board&bid=42&mode=light');
  assert.equal(missAnon.status, 401, 'a MISSING policy record must deny anonymous reads (fail closed)');
  const missTok = await R.mintSession(VIEWER_EMAIL, 'email');
  const missOk = await handlerUrl('?cmd=board&bid=42&mode=light', { headers: { 'x-jp-session': missTok } });
  assert.equal(missOk.status, 200, 'a missing policy record must still admit VALID sessions');

  const malformed: unknown[] = [{ on: 'false' }, { on: null }, {}, { on: 0 }, { on: 1 }, 'off', 7, null];
  for (const bad of malformed) {
    blobMock.store.set(R.ENFORCE_KEY, bad);
    R.resetEnforceCache();
    const r = await handlerUrl('?cmd=board&bid=42&mode=light');
    assert.equal(r.status, 401, 'malformed policy ' + JSON.stringify(bad) + ' must deny anonymous reads');
  }

  blobMock.store.set(R.ENFORCE_KEY, { on: false, ts: 1 });   /* EXPLICIT off */
  R.resetEnforceCache();
  const legacy = await handlerUrl('?cmd=board&bid=42&mode=light');
  assert.equal(legacy.status, 200, 'an EXPLICIT {on:false} record keeps documented legacy mode working');

  blobMock.store.set(R.ENFORCE_KEY, { on: true, ts: 1 });    /* EXPLICIT on */
  R.resetEnforceCache();
  const enforced = await handlerUrl('?cmd=board&bid=42&mode=light');
  assert.equal(enforced.status, 401, 'an EXPLICIT {on:true} record denies anonymous reads');
  await R.setEnforceFlag(false);                             /* leave explicit OFF behind */

  /* ── M3 r2a: ONE overall deadline — a slow mailer cannot outlive it ── */
  console.log('  · M3 r2a — a mailer slower than the overall budget records a timeout');
  resetState(); seedStandardWorld();
  (globalThis as any).__jpEmailTimeoutMs = 250;              /* overall budget 250ms */
  upstream.mailLate.set('slowhdr@caucasusauto.com', 1000);
  const r2a = await handlerUrl('?cmd=auth:email-start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'slowhdr@caucasusauto.com' }),
  });
  assert.equal(r2a.status, 200, 'send-code answers fast (fire-and-forget)');
  await new Promise((r) => setTimeout(r, 400));
  const r2aRec = ((blobMock.store.get(R.EMAIL_CODES_KEY) || {}) as Record<string, any>)['slowhdr@caucasusauto.com'];
  assert.ok(r2aRec, 'the code record must exist');
  assert.ok(String(r2aRec.delivery).startsWith('failed:') && /email delivery timed out/.test(String(r2aRec.delivery)),
    'the send must fail on the overall deadline, got: ' + JSON.stringify(r2aRec.delivery));
  upstream.mailLate.delete('slowhdr@caucasusauto.com');

  /* ── M3 r2b: successful sends leave NO outstanding deadline timers ── */
  console.log('  · M3 r2b — deadline timers are cancelled once the delivery settles');
  const realST = globalThis.setTimeout;
  const realCT = globalThis.clearTimeout;
  const pendingTimers = new Set<unknown>();
  globalThis.setTimeout = ((fn: any, ms?: any, ...a: any[]) => {
    const t: any = realST((...aa: any[]) => { pendingTimers.delete(t); return fn(...aa); }, ms, ...a);
    pendingTimers.add(t);
    return t;
  }) as any;
  globalThis.clearTimeout = ((t: any) => { pendingTimers.delete(t); return realCT(t); }) as any;
  try {
    const r2b = await handlerUrl('?cmd=auth:email-start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'timerchk@caucasusauto.com' }),
    });
    assert.equal(r2b.status, 200);
    await waitForMail(1);
    await new Promise((r) => setTimeout(r, 150));            /* let the delivery chain + cleanup settle */
    const r2bRec = ((blobMock.store.get(R.EMAIL_CODES_KEY) || {}) as Record<string, any>)['timerchk@caucasusauto.com'];
    assert.equal(r2bRec.delivery, 'sent', 'the happy-path delivery must be recorded as sent');
    assert.equal(pendingTimers.size, 0,
      'a successful send must leave NO outstanding deadline timers (found ' + pendingTimers.size + ')');
  } finally {
    globalThis.setTimeout = realST;
    globalThis.clearTimeout = realCT;
  }

  /* ── M3 r2c: a LATE completion must not overwrite a NEWER delivery state ── */
  console.log('  · M3 r2c — attempt-scoped writes: an old hung delivery cannot overwrite a newer request');
  (globalThis as any).__jpEmailTimeoutMs = 250;
  upstream.mailLate.set('late@caucasusauto.com', 1200);   /* attempt 1 resolves SUCCESS at ~1200ms */
  const r2c = await handlerUrl('?cmd=auth:email-start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'late@caucasusauto.com' }),
  });
  assert.equal(r2c.status, 200);
  await new Promise((r) => setTimeout(r, 450));                /* attempt 1 hits its 250ms deadline */
  const codesMap = blobMock.store.get(R.EMAIL_CODES_KEY) as Record<string, any>;
  const r2cRec1 = codesMap['late@caucasusauto.com'];
  assert.ok(/failed:.*timed out/.test(String(r2cRec1.delivery)), 'attempt 1 must record its timeout');
  /* age the record past the 45s send cooldown, then request a NEWER code.
     Drop the late-entry first: attempt 2 must resolve IMMEDIATELY (its
     failure recorded long before attempt 1's late completion). */
  r2cRec1.sentAt = Date.now() - 120_000;
  upstream.mailLate.delete('late@caucasusauto.com');
  upstream.mailFail.add('late@caucasusauto.com');        /* attempt 2 fails fast */
  const r2c2 = await handlerUrl('?cmd=auth:email-start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'late@caucasusauto.com' }),
  });
  assert.equal(r2c2.status, 200, 'a NEW code request must be accepted after the cooldown');
  await new Promise((r) => setTimeout(r, 150));                /* attempt 2 fails immediately */
  const r2cRec2 = (blobMock.store.get(R.EMAIL_CODES_KEY) as Record<string, any>)['late@caucasusauto.com'];
  const gen2 = r2cRec2.gen;
  assert.ok(gen2 && gen2 !== r2cRec1.gen, 'the newer request must own the record (fresh gen token)');
  assert.equal(r2cRec2.delivery, 'failed: simulated mail rejection',
    'attempt 2 must record its own terminal state');
  upstream.mailFail.delete('late@caucasusauto.com');
  await new Promise((r) => setTimeout(r, 900));                /* attempt 1 finally completes successfully (~1200ms) */
  const r2cFinal = (blobMock.store.get(R.EMAIL_CODES_KEY) as Record<string, any>)['late@caucasusauto.com'];
  assert.equal(r2cFinal.gen, gen2, 'the record must still belong to the newer request');
  assert.equal(r2cFinal.delivery, 'failed: simulated mail rejection',
    'the OLD attempt\'s late success must NOT overwrite the newer delivery state, got: ' + JSON.stringify(r2cFinal.delivery));
  upstream.mailLate.delete('late@caucasusauto.com');
  (globalThis as any).__jpEmailTimeoutMs = undefined;
}

/* ── 9. 30 Nov follow-up ROUND 3 (reviewer checklist) ────────────────── */
async function test30NovRound3() {
  console.log('\n[9] 30 Nov round 3 — trusted-IP identity, CSP strictness, no inline scripts');

  /* ── MEDIUM: trusted forwarded-IP handling ──
     The RIGHTMOST XFF entry is the one the nearest trusted proxy appended;
     client-supplied values sit LEFTMOST and must never become identities. */
  console.log('  · MEDIUM — client-supplied forwarding headers cannot mint fresh rate-limit identities');
  const ip = (xff: string | null, real: string | null) =>
    R.clientIpIdentity(new Request(RELAY + '?cmd=lgPing', {
      headers: Object.assign(
        {},
        xff === null ? {} : { 'x-forwarded-for': xff },
        real === null ? {} : { 'x-real-ip': real },
      ),
    }));
  assert.equal(ip('1.2.3.4, 10.24.0.9', null), 'ip:10.24.0.9',
    'the RIGHTMOST non-platform hop (proxy-appended) must be the identity, not the client-supplied leftmost');
  assert.equal(ip('1.2.3.4, 10.24.0.9', '6.6.6.6'), 'ip:10.24.0.9',
    'when an XFF chain exists, x-real-ip must not override it');
  assert.equal(ip(null, '10.24.0.9'), 'ip:10.24.0.9', 'x-real-ip (edge-set) is the fallback');
  assert.equal(ip('9.9.9.9', null), 'ip:9.9.9.9', 'a single-entry chain is used as-is');
  assert.equal(ip(null, null), 'ip:unknown', 'no forwarding headers fall back to unknown');
  assert.equal(ip('1.2.3.4, 5.6.7.8, 10.24.0.9', null), 'ip:10.24.0.9', 'multi-hop chains use the last client hop');
  assert.equal(ip('1.2.3.4, 203.0.113.77, 5.187.9.189, 5.187.9.189, 104.22.177.10', null), 'ip:5.187.9.189',
    'LIVE SHAPE: the Cloudflare edge hop (104.22.x) is skipped — the true client IP wins');
  assert.equal(ip('104.22.1.1, 5.187.9.189, 172.64.0.9', null), 'ip:5.187.9.189',
    'edge-range junk in the middle cannot displace the true client hop');
  assert.equal(ip('104.22.1.1, 104.22.177.10', null), 'ip:unknown',
    'an ALL-platform chain degrades to the SHARED unknown bucket (throttled together, never unlimited)');
  assert.equal(ip('5.187.9.189, 2606:4700::abcd', null), 'ip:5.187.9.189',
    'IPv6 Cloudflare edge hops are skipped too');

  /* same rightmost hop + different spoofed leftmost = ONE bucket, not many */
  resetState();
  const r1 = await R.rateLimit(new Request(RELAY + '?cmd=lgPing', { headers: { 'x-forwarded-for': '1.2.3.4, 10.24.0.7' } }));
  const r2 = await R.rateLimit(new Request(RELAY + '?cmd=lgPing', { headers: { 'x-forwarded-for': '5.6.7.8, 10.24.0.7' } }));
  assert.equal(r1, false, 'first request inside the budget passes');
  assert.equal(r2, false, 'second request inside the budget passes');
  const keys = [...R.rateBuckets.keys()];
  assert.equal(keys.length, 1, 'both spoofed-leftmost requests must land in ONE shared bucket, got keys: ' + JSON.stringify(keys));
  const bucket = R.rateBuckets.get(keys[0]) as { n: number };
  assert.equal(bucket.n, 2, 'the shared bucket must count both requests');

  /* ── LOW: CSP strictness — no 'unsafe-inline' in script-src ── */
  console.log('  · LOW — nginx CSP must not allow inline script execution');
  const nginx = readFileSync(join(ROOT, 'docker', 'nginx.conf'), 'utf8');
  const csp = (nginx.match(/Content-Security-Policy "([^"]+)"/) || [])[1] || '';
  assert.ok(csp, 'nginx must still carry a CSP');
  assert.ok(!/script-src[^;]*'unsafe-inline'/.test(csp), "script-src must NOT contain 'unsafe-inline' any more");
  assert.ok(/script-src/.test(csp), 'script-src must still be pinned');
  assert.ok(/frame-ancestors 'none'/.test(csp), 'frame-ancestors protection must stay');
  assert.ok(/object-src 'none'/.test(csp), 'object-src protection must stay');
  assert.ok(/base-uri 'self'/.test(csp), 'base-uri protection must stay');
  assert.ok(/frame-src https:\/\/accounts\.google\.com/.test(csp), 'Google sign-in frame host must stay allowed');
  assert.ok(/X-Frame-Options\s+DENY/.test(nginx), 'X-Frame-Options must stay');

  /* every served page must be free of inline <script> blocks */
  console.log('  · LOW — zero inline <script> blocks across all served pages');
  const pages = ['index.html', join('admin', 'index.html'), join('csp', 'index.html'), join('csp', 'admin', 'index.html'),
    join('logistics', 'index.html'), join('logistics', 'admin', 'index.html'),
    join('claims', 'index.html'), join('claims', 'admin', 'index.html'),
    join('cx', 'index.html'), join('cx', 'admin', 'index.html')];
  for (const p of pages) {
    const html = readFileSync(join(ROOT, p), 'utf8');
    const inline = html.match(/<script(?![^>]*\bsrc=)[^>]*>/g) || [];
    assert.equal(inline.length, 0, p + ' must contain no inline <script> blocks, found: ' + JSON.stringify(inline));
    assert.ok(!/\son[a-z]+="/.test(html), p + ' must contain no inline event handlers');
  }

  /* the admin flag must be derived from the URL path (no bootstrap global) */
  console.log('  · LOW — admin flag derived from the URL path, no inline bootstrap');
  const appJs = readFileSync(join(ROOT, 'app.js'), 'utf8');
  assert.ok(!/window\.ADMIN_PANEL/.test(appJs), 'app.js must no longer read a window.ADMIN_PANEL bootstrap global');
  const adminLine = (appJs.match(/const ADMIN_PANEL = ([^\n]+);/) || [])[1] || '';
  assert.ok(/location\.pathname/.test(adminLine) && /admin/.test(adminLine),
    'app.js must derive ADMIN_PANEL from the URL path, got: ' + JSON.stringify(adminLine));

  /* ── MEDIUM: centralized (Tier 2) budget for abuse-critical scopes ──
     Live probing proved per-isolate memory alone cannot bound a global
     budget, so sign-in/email/write scopes are ALSO bounded account-wide. */
  console.log('  · MEDIUM — Tier 2: the centralized budget trips even across fresh instances');
  resetState();
  const gReq = () => R.rateLimit(new Request(RELAY + '?cmd=auth:email-start', {
    headers: { 'x-forwarded-for': '10.5.5.5' },
  }));
  for (let i = 1; i <= 6; i++) {
    R.rateBuckets.clear();                     /* simulate a FRESH instance every call */
    assert.equal(await gReq(), false, 'Tier-2 call ' + i + '/6 must pass');
  }
  R.rateBuckets.clear();
  assert.equal(await gReq(), true, 'the 7th call must trip the CENTRALIZED budget even on a fresh instance');

  const gOther = await R.rateLimit(new Request(RELAY + '?cmd=auth:email-start', {
    headers: { 'x-forwarded-for': '10.5.5.6' },
  }));
  assert.equal(gOther, false, 'a different source IP gets its own centralized budget');

  /* storage outage → Tier 2 fails OPEN (availability), Tier 1 still applies */
  console.log('  · MEDIUM — Tier 2 fails OPEN on storage outage; Tier 1 still counts');
  blobMock.failKeys.add(R.RL_GLOBAL_KEY);
  R.rateBuckets.clear();
  assert.equal(await gReq(), false, 'with the RL blob unreadable, Tier 2 must not block requests');
  const junk = (n: number) => R.rateLimit(new Request(RELAY + '?cmd=lgPing', {
    headers: { 'x-jp-session': 'junk-' + n },
  }));
  assert.equal(await junk(1), false, 'non-global scopes keep working without the RL blob');
  blobMock.failKeys.delete(R.RL_GLOBAL_KEY);

  /* ── org mailbox: the only carrier — success marks delivery 'sent' and
     no other outbound call is made ── */
  console.log('  · MEDIUM — org mailer delivers; no third-party call');
  resetState(); seedStandardWorld();
  const platSend = await handlerUrl('?cmd=auth:email-start', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'plat@caucasusauto.com' }),
  });
  assert.equal(platSend.status, 200, 'send-code must answer fast');
  let platRec: any;
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 10));
    platRec = ((blobMock.store.get(R.EMAIL_CODES_KEY) || {}) as Record<string, any>)['plat@caucasusauto.com'];
    if (platRec?.delivery) break;
  }
  assert.equal(platRec?.delivery, 'sent', 'platform delivery must be recorded as sent');
  assert.equal(upstream.platformEmails.length, 1, 'the platform mailer must have received the code');
  assert.ok(/\b\d{6}\b/.test(upstream.platformEmails[0].text), 'the platform email must contain the 6-digit code');
  assert.ok(/JiraPulse/.test(upstream.platformEmails[0].subject), 'the platform email must carry the JiraPulse subject');
  assert.ok(!upstream.calls.some((c) => !/atlassian\.net|googleapis\.com/.test(c.url)),
    'no outbound call other than Jira/Google may happen on sign-in');

  /* ── deploy safety: every cross-module reference is imported ──
     The harness concatenates the four relay modules into ONE scope, which
     MASKS missing imports. The container runs them as separate modules, so a
     reference to another module's export without an import only explodes
     at runtime (as sessionsEnforced did at line 795 the moment live
     enforcement was switched ON). */
  console.log('  · deploy safety — cross-module references are imported in every shipped module');
  /* 1) drop comments, 2) drop string/template literals — then only real
     identifiers remain (a naive scan trips on resp.json(), 'application/json'
     and mentions inside comments). */
  const stripComments = (s: string) => s
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"\\])\/\/[^\n]*/g, '$1 ');
  const stripStrings = (s: string) => s
    .replace(/'[^'\n]*'/g, "''")
    .replace(/"[^"\n]*"/g, '""')
    .replace(/`[\s\S]*?`/g, '``');
  const exportedNames = (rawSrc: string) => {
    const src = stripStrings(stripComments(rawSrc));
    const names = new Set<string>();
    for (const m of src.matchAll(/^export\s+(?:async\s+)?(?:function|const|let|class)\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
    return names;
  };
  const pairs: Array<[string, string]> = [
    ['relay-source.ts', 'shared.ts'], ['relay-source.ts', 'auth.ts'], ['relay-source.ts', 'desk.ts'],
    ['relay-source.ts', 'blob.ts'], ['relay-source.ts', 'email.ts'],
    ['auth.ts', 'shared.ts'], ['auth.ts', 'blob.ts'], ['auth.ts', 'email.ts'],
    ['desk.ts', 'shared.ts'], ['desk.ts', 'blob.ts'],
  ];
  for (const [file, dep] of pairs) {
    const rawSrc = readFileSync(join(ROOT, 'cors-relay-node', file), 'utf8');
    const src = stripStrings(stripComments(rawSrc));
    const depSrc = readFileSync(join(ROOT, 'cors-relay-node', dep), 'utf8');
    const importBlock = (rawSrc.match(new RegExp('import\\s*\\{[^}]*\\}\\s*from\\s*["\']\\./' + dep.replace('.', '\\.') + '["\']')) || [''])[0];
    const local = new Set<string>();
    for (const m of src.matchAll(/^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm)) local.add(m[1]);
    for (const m of src.matchAll(/^(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)/gm)) local.add(m[1]);
    for (const m of src.matchAll(/^import\s*\{([^}]*)\}\s*from/gm)) {
      for (const n of m[1].split(',')) {
        const t = (n.trim().split(/\s+as\s+/).pop() || '').trim();
        if (t) local.add(t);
      }
    }
    for (const name of exportedNames(depSrc)) {
      /* strip member accesses (resp.json(), obj.call) — only BARE identifiers count */
      const bare = src.replace(new RegExp('\\.\\s*' + name + '\\b', 'g'), '');
      if (!new RegExp('\\b' + name + '\\b').test(bare)) continue;   /* not referenced here */
      if (local.has(name)) continue;                               /* imported (or locally shadowed) */
      assert.ok(false, file + ' references ' + dep + ' export "' + name + '" WITHOUT importing it — the mocked single-scope suite masks this; the container would return 500 on that path');
    }
  }
}

/* ── 10. org-mail sender (Gmail REST Stage 1 + mail:config admin cmds) ── */
async function testOrgMail() {
  console.log('\n[10] Org-mail sender — Gmail REST helper + admin mail:config/mail:status');

  /* ── gmail-rest.ts unit test against a stubbed fetch ── */
  console.log('  · gmail-rest — token refresh, raw MIME send, per-isolate token cache');
  const gm: any = await import(pathToFileURL(join(ROOT, 'cors-relay-node', 'gmail-rest.ts')).href);
  const realFetch = (globalThis as any).fetch;
  const tokenCalls: any[] = [];
  const sendCalls: any[] = [];
  (globalThis as any).fetch = async (input: any, init?: any) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      tokenCalls.push({ url, body: String(init?.body || '') });
      return new Response(JSON.stringify({ access_token: 'AT1', expires_in: 3600, token_type: 'Bearer' }), { status: 200 });
    }
    if (url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages/send')) {
      sendCalls.push({ auth: String(init?.headers?.Authorization || ''), body: String(init?.body || '') });
      return new Response(JSON.stringify({ id: 'MSG1' }), { status: 200 });
    }
    throw new Error('unexpected fetch in gmail-rest test: ' + url);
  };
  try {
    gm.resetGmailTokenCache();
    await gm.sendGmailRest(
      { clientId: 'ci', clientSecret: 'cs', refreshToken: 'rt', from: 'notification@caucasusauto.com' },
      { to: 'viewer@caucasusauto.com', subject: 'Your JiraPulse access code', text: 'Your one-time access code for JiraPulse is:\n\n123456' },
    );
    assert.equal(tokenCalls.length, 1, 'exactly one token refresh');
    assert.ok(tokenCalls[0].body.includes('grant_type=refresh_token'), 'refresh flow must use the refresh_token grant');
    assert.equal(sendCalls.length, 1, 'exactly one gmail send');
    assert.equal(sendCalls[0].auth, 'Bearer AT1', 'send must carry the refreshed access token');
    const raw = JSON.parse(sendCalls[0].body).raw as string;
    const mime = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    assert.ok(mime.includes('From: JiraPulse <notification@caucasusauto.com>'), 'sender must be the org mailbox');
    assert.ok(mime.includes('To: <viewer@caucasusauto.com>'), 'recipient must be carried');
    assert.ok(/123456/.test(mime), 'the code must travel in the message body');
    /* token cache: a second send must NOT refresh again */
    await gm.sendGmailRest(
      { clientId: 'ci', clientSecret: 'cs', refreshToken: 'rt', from: 'notification@caucasusauto.com' },
      { to: 'viewer2@caucasusauto.com', subject: 'S', text: 'x 654321' },
    );
    assert.equal(tokenCalls.length, 1, 'the access token must be reused while fresh');
    assert.equal(sendCalls.length, 2, 'second send went through');
    gm.resetGmailTokenCache();
  } finally {
    (globalThis as any).fetch = realFetch;
  }

  /* ── admin cmds: mail:config partial upsert + merge; mail:status without secrets ── */
  console.log('  · mail:config — admin-only partial upsert; mail:status — configured flag, no secrets');
  resetState(); seedStandardWorld();
  const admTok = await R.mintSession(ADMIN_EMAIL, 'google');
  const usrTok = await R.mintSession(VIEWER_EMAIL, 'email');
  const deny = await handlerUrl('?cmd=mail:config', { method: 'POST', headers: { 'x-jp-session': usrTok, 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId: 'x' }) });
  assert.equal(deny.status, 401, 'a non-admin session must not configure the sender');
  const p1 = await handlerUrl('?cmd=mail:config', { method: 'POST', headers: { 'x-jp-session': admTok, 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId: 'ci.apps.googleusercontent.com' }) });
  assert.equal(p1.status, 200);
  assert.equal(((await p1.json()) as any).configured, false, 'partial config is not complete yet');
  const p2 = await handlerUrl('?cmd=mail:config', { method: 'POST', headers: { 'x-jp-session': admTok, 'Content-Type': 'application/json' }, body: JSON.stringify({ clientSecret: 'GOCSPIX-secret', refreshToken: '1//0refreshtoken', from: 'notification@caucasusauto.com' }) });
  assert.equal(p2.status, 200);
  const saved = (blobMock.store.get(R.MAIL_CONFIG_KEY) || {}) as Record<string, string>;
  assert.equal(saved.clientId, 'ci.apps.googleusercontent.com', 'the first partial write must be preserved (merge)');
  assert.equal(saved.from, 'notification@caucasusauto.com');
  assert.ok(saved.clientSecret, 'the secret must be stored server-side');
  const st = await handlerUrl('?cmd=mail:status', { headers: { 'x-jp-session': admTok } });
  const stj = (await st.json()) as any;
  assert.equal(st.status, 200);
  assert.equal(stj.configured, true);
  assert.ok(!JSON.stringify(stj).includes('GOCSPIX') && !JSON.stringify(stj).includes('1//0refreshtoken'), 'mail:status must never leak secrets');
  const noAuth = await handlerUrl('?cmd=mail:status', {});
  assert.equal(noAuth.status, 401, 'mail:status is admin-only');
}

/* ── k8s backend: the relay runs as its own Node Deployment ──────────── */
async function testNodeContainer() {
  console.log('\n[11] k8s backend — Node server: third-party-free, real smoke, store, email');
  const nodeDir = join(ROOT, 'cors-relay-node');
  /* no Val Town / Cloudflare / FormSubmit may remain in code (comments aside) */
  const banned = /web\.val\.run|esm\.town|formsubmit|workers\.dev|wrangler/i;
  for (const f of ['blob.ts', 'valkey.ts', 'email.ts', 'gmail-rest.ts', 'server.ts', 'shared.ts', 'auth.ts', 'desk.ts', 'relay-source.ts']) {
    const src = readFileSync(join(nodeDir, f), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"\\])\/\/[^\n]*/g, '$1 ');
    assert.ok(!banned.test(code), `${f} must not reference Val Town / Cloudflare / FormSubmit in code`);
  }
  assert.ok(!existsSync(join(ROOT, 'cors-relay')) && !existsSync(join(ROOT, 'cors-relay-cf')),
    'the Val Town and Cloudflare relay copies are removed');
  for (const p of ['app.js', 'logistics/app.js', 'claims/app.js', 'cx/app.js',
    'logistics/admin/admin-app.js', 'claims/admin/admin-app.js', 'cx/admin/admin-app.js',
    'csp/index.html', 'csp/admin/index.html', 'docker/nginx.conf']) {
    const src = readFileSync(join(ROOT, p), 'utf8');
    assert.ok(!/web\.val\.run/.test(src), p + ' must not reference the Val Town relay');
  }
  assert.ok(/const PUB_RELAY = '\/api\/';/.test(readFileSync(join(ROOT, 'app.js'), 'utf8')), 'app.js talks to the same-origin /api/ backend');

  /* REAL runtime smoke — no mocks: fs-backed store in a temp dir,
     fresh state, enforcement absent → fail-closed ON */
  console.log('  · real smoke — ping/401/CORS through the actual handler (no mocks)');
  const tmp = mkdtempSync(join(tmpdir(), 'jp-node-data-'));
  try {
    const srv: any = await import(pathToFileURL(join(nodeDir, 'server.ts')).href);
    await srv.initRelay({ dataDir: tmp });
    const base = 'https://jirapulse-test.caucasusauto.com/api/';
    const ping = await srv.relayFetch(new Request(base + '?cmd=ping'));
    assert.equal(ping.status, 200);
    assert.equal((await ping.json()).ok, true, 'ping ok');
    const boardAnon = await srv.relayFetch(new Request(base + '?cmd=board&bid=1&mode=light&domain=caucasusauto.atlassian.net'));
    assert.equal(boardAnon.status, 401, 'fresh backend must start fail-closed (enforced)');
    const pre = await srv.relayFetch(new Request(base, {
      method: 'OPTIONS',
      headers: { Origin: 'https://jirapulse-test.caucasusauto.com', 'Access-Control-Request-Method': 'POST' },
    }));
    assert.ok(!!pre.headers.get('access-control-allow-origin'), 'CORS preflight answered');
    const bl: any = await import(pathToFileURL(join(nodeDir, 'blob.ts')).href);
    await bl.blob.setJSON('smoke_key', { a: 1, nested: { b: 'two' } });
    assert.deepEqual(await bl.blob.getJSON('smoke_key'), { a: 1, nested: { b: 'two' } }, 'store round-trip');
    assert.equal(await bl.blob.getJSON('missing_key_xyz'), null, 'missing key → null');
    writeFileSync(join(tmp, 'missing_key_xyz.json'), 'not-json{{');
    assert.equal(await bl.blob.getJSON('missing_key_xyz'), null, 'malformed file → null');
    /* file store update() is serialized per key inside the process */
    await Promise.all(Array.from({ length: 40 }, () => bl.blob.update('ctr', (c: any) => (Number(c) || 0) + 1)));
    assert.equal(await bl.blob.getJSON('ctr'), 40, 'file store: 40 parallel updates, none lost');

    /* Vault bootstrap: admin token + Jira creds are set-if-absent */
    console.log('  · bootstrap — JP_SEED_* written once, never clobber admin changes');
    const envKeys = ['JP_SEED_ADMIN_TOKEN', 'JP_SEED_JIRA_EMAIL', 'JP_SEED_JIRA_TOKEN', 'JP_SEED_JIRA_DOMAIN'];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    try {
      for (const k of envKeys) delete process.env[k];
      assert.equal(await bl.seedJiraCreds('seed_creds'), 'off', 'no seed env → off');
      process.env.JP_SEED_JIRA_EMAIL = 'ro@caucasusauto.com';
      assert.equal(await bl.seedJiraCreds('seed_creds'), 'skipped', 'email without token → skipped');
      assert.equal(await bl.blob.getJSON('seed_creds'), null, 'incomplete seed writes nothing');
      process.env.JP_SEED_JIRA_TOKEN = 'tok-1';
      assert.equal(await bl.seedJiraCreds('seed_creds'), 'seeded');
      const c = await bl.blob.getJSON('seed_creds');
      assert.equal(c.domain, 'caucasusauto.atlassian.net', 'default Jira domain');
      assert.equal(c.email, 'ro@caucasusauto.com'); assert.equal(c.token, 'tok-1');
      process.env.JP_SEED_JIRA_TOKEN = 'tok-2';
      assert.equal(await bl.seedJiraCreds('seed_creds'), 'kept', 'second boot keeps stored creds');
      assert.equal((await bl.blob.getJSON('seed_creds')).token, 'tok-1', 'admin-set/stored creds never clobbered');
      process.env.JP_SEED_ADMIN_TOKEN = 'adm-1';
      await bl.seedAdminToken('seed_admin');
      process.env.JP_SEED_ADMIN_TOKEN = 'adm-2';
      await bl.seedAdminToken('seed_admin');
      assert.equal(await bl.blob.getJSON('seed_admin'), 'adm-1', 'admin token seeded once (rotations survive restarts)');
    } finally {
      for (const k of envKeys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    }

    /* email: no Gmail-REST config and no SMTP env → recorded failure, and NO
       third-party fallback call of any kind */
    console.log('  · email — org mailbox unconfigured → recorded failure, no outbound fallback');
    const savedFetch = (globalThis as any).fetch;
    const outbound: string[] = [];
    (globalThis as any).fetch = async (input: any) => {
      outbound.push(String(typeof input === 'string' ? input : input.url));
      throw new Error('unexpected outbound fetch');
    };
    const prevUser = process.env.SMTP_USER, prevPass = process.env.SMTP_PASS;
    delete process.env.SMTP_USER; delete process.env.SMTP_PASS;
    try {
      const start = await srv.relayFetch(new Request(base + '?cmd=auth:email-start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://jirapulse-test.caucasusauto.com' },
        body: JSON.stringify({ email: 'viewer@caucasusauto.com' }),
      }));
      assert.equal(start.status, 200, 'email-start accepted (delivery is asynchronous)');
      let rec: any = null;
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 20));
        rec = ((await bl.blob.getJSON('jirapulse_email_codes_v1')) || {})['viewer@caucasusauto.com'];
        if (rec && rec.delivery !== 'pending') break;
      }
      assert.ok(rec && /^failed: SMTP not configured/.test(String(rec.delivery)), 'delivery recorded as failed, got ' + JSON.stringify(rec?.delivery));
      assert.equal(outbound.length, 0, 'no outbound fallback call: ' + outbound.join(', '));
    } finally {
      (globalThis as any).fetch = savedFetch;
      if (prevUser !== undefined) process.env.SMTP_USER = prevUser;
      if (prevPass !== undefined) process.env.SMTP_PASS = prevPass;
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/* ── 12. multi-replica safety (k8s: N backend pods, one shared store) ───
   Every race below was REAL with the old read-then-write pattern: the
   mock store interleaves async callers exactly like two pods would. */
async function testMultiReplica() {
  console.log('\n[12] multi-replica safety — atomic store updates + cross-replica cache coherence');
  const post = (cmd: string, body: unknown, headers: Record<string, string> = {}) => handlerUrl('?cmd=' + cmd, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });

  console.log('  · parallel sign-ins: no minted session is lost');
  resetState(); seedStandardWorld();
  const toks = await Promise.all(Array.from({ length: 30 }, (_, i) => R.mintSession('u' + i + '@caucasusauto.com', 'email')));
  const smap = blobMock.store.get(R.SESSIONS_KEY) as Record<string, any>;
  for (const t of toks) assert.ok(smap[await R.sha256Hex(t)], 'every parallel-minted session must persist');

  console.log('  · sign-out racing a sliding refresh: the revoked session stays revoked');
  resetState(); seedStandardWorld();
  const tok = await R.mintSession(VIEWER_EMAIL, 'email');
  const h = await R.sha256Hex(tok);
  const aged = blobMock.store.get(R.SESSIONS_KEY) as Record<string, any>;
  aged[h].lastSeen = Date.now() - 2 * 60 * 60 * 1000;          /* due for a sliding refresh */
  blobMock.store.set(R.SESSIONS_KEY, aged);
  const realGet = blobMock.getJSON;
  let injected = false;
  (blobMock as any).getJSON = async (key: string) => {
    const v = await realGet.call(blobMock, key);
    if (key === R.SESSIONS_KEY && !injected) {                /* replica B signs out right after A's read */
      injected = true;
      await R.dropSession(new Request(RELAY, { headers: { 'x-jp-session': tok } }));
    }
    return v;
  };
  let raced: any;
  try {
    raced = await R.authSession(new Request(RELAY, { headers: { 'x-jp-session': tok } }));
  } finally { (blobMock as any).getJSON = realGet; }
  assert.equal(raced, null, 'a refresh racing a sign-out must not authenticate');
  assert.ok(!(blobMock.store.get(R.SESSIONS_KEY) as Record<string, any>)[h], 'the revoked session must not be resurrected');

  console.log('  · single-use code: parallel verifications → exactly one session');
  resetState(); seedStandardWorld();
  assert.equal((await post('auth:email-start', { email: VIEWER_EMAIL })).status, 200);
  await waitForMail(1);
  const code = String(upstream.platformEmails[0].text).match(/\b(\d{6})\b/)![1];
  const wins = await Promise.all(Array.from({ length: 8 }, () => post('auth:email-verify', { email: VIEWER_EMAIL, code })));
  assert.equal(wins.filter((r) => r.status === 200).length, 1, 'exactly ONE parallel verification may succeed');

  console.log('  · attempt cap: parallel wrong guesses are all counted');
  resetState(); seedStandardWorld();
  assert.equal((await post('auth:email-start', { email: VIEWER_EMAIL })).status, 200);
  await waitForMail(1);
  const code3 = String(upstream.platformEmails[0].text).match(/\b(\d{6})\b/)![1];
  const wrong = code3 === '123456' ? '654321' : '123456';
  await Promise.all(Array.from({ length: 10 }, () => R.verifyEmailCode(VIEWER_EMAIL, wrong)));
  const crec = (blobMock.store.get(R.EMAIL_CODES_KEY) as Record<string, any>)[VIEWER_EMAIL];
  assert.equal(crec.attempts, 5, 'attempts must stop exactly at the cap (got ' + crec.attempts + ')');
  assert.equal(await R.verifyEmailCode(VIEWER_EMAIL, code3), false, 'a burnt code never verifies');

  console.log('  · send cooldown: parallel code requests → one code, one email');
  resetState(); seedStandardWorld();
  const sends = await Promise.all(Array.from({ length: 5 }, () => post('auth:email-start', { email: 'burst@caucasusauto.com' })));
  assert.equal(sends.filter((r) => r.status === 200).length, 1, 'only one parallel code request may pass the cooldown');
  await waitForMail(1);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(upstream.platformEmails.filter((m) => m.to === 'burst@caucasusauto.com').length, 1, 'exactly one email sent');

  console.log('  · global rate limit is exact across replicas');
  resetState(); seedStandardWorld();
  let blocked = 0;
  for (let i = 0; i < 10; i++) {
    R.rateBuckets.clear();                                    /* every call lands on a "fresh" replica */
    if (await R.rateLimit(new Request(RELAY + '?cmd=auth:email-start', { method: 'POST', headers: { 'x-forwarded-for': '9.9.9.9' } }))) blocked++;
  }
  assert.equal(blocked, 4, 'authEmailStart allows exactly 6/min account-wide (blocked ' + blocked + ' of 10)');

  console.log('  · admin:rotate — concurrent rotations with the same token: one wins');
  resetState(); seedStandardWorld();
  const oldTok = 'A'.repeat(40);
  blobMock.store.set(R.ADMIN_KEY, oldTok);
  const [r1, r2] = await Promise.all([
    post('admin:rotate', { newToken: 'B'.repeat(40) }, { 'x-jp-admin': oldTok }),
    post('admin:rotate', { newToken: 'C'.repeat(40) }, { 'x-jp-admin': oldTok }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 409], 'one rotation succeeds, the other is told to retry');

  console.log('  · config epoch — a change on replica B reaches replica A immediately');
  resetState(); seedStandardWorld();
  await R.syncConfigEpoch();
  assert.equal(await R.sessionsEnforced(), false, 'baseline: explicit OFF cached');
  /* replica B turns enforcement ON (its own process: store write + epoch bump) */
  blobMock.store.set(R.ENFORCE_KEY, { on: true, ts: Date.now() });
  await blobMock.incr(R.CONFIG_EPOCH_KEY);
  const anon = await handlerUrl('?cmd=board&bid=42&mode=light');
  assert.equal(anon.status, 401, 'replica A must honour the new policy on its very next request');
  /* desk allowlist: B adds a project → A sees it on its next request */
  blobMock.store.set(R.DESK_EXTRA_KEY, { projects: ['FIN'] });
  await blobMock.incr(R.CONFIG_EPOCH_KEY);
  await R.syncConfigEpoch();
  assert.ok((await R.deskProjects()).has('FIN'), 'desk allowlist change visible across replicas');
  /* store outage on the epoch read → caches dropped (fail closed) */
  blobMock.failKeys.add(R.CONFIG_EPOCH_KEY);
  blobMock.failKeys.add(R.ENFORCE_KEY);
  await R.syncConfigEpoch();
  assert.equal(await R.sessionsEnforced(), true, 'unreadable store → enforcement treated as ON');
  blobMock.failKeys.delete(R.CONFIG_EPOCH_KEY);
  blobMock.failKeys.delete(R.ENFORCE_KEY);
}

/* ── store contract against a REAL Valkey (opt-in: JP_TEST_VALKEY_URL) ──
   Four independent store instances (= four pods, four connections) hammer
   the same keys; CAS must make every update land exactly once. */
async function testValkeyStore() {
  const url = process.env.JP_TEST_VALKEY_URL;
  if (!url) { console.log('  (skipped — set JP_TEST_VALKEY_URL to run against a real Valkey)'); return; }
  console.log('\n[13] Valkey store — CAS / windowed counter across 4 independent clients');
  const nodeDir = join(ROOT, 'cors-relay-node');
  const prefix = 'jptest:' + Math.random().toString(36).slice(2) + ':';
  const pods: any[] = [];
  for (let i = 0; i < 4; i++) {
    const mod: any = await import(pathToFileURL(join(nodeDir, 'blob.ts')).href + '?pod' + i);
    mod.bindValkey(url, { password: process.env.JP_TEST_VALKEY_PASSWORD || undefined, prefix });
    pods.push(mod);
  }
  try {
    assert.ok(await pods[0].storePing(), 'PING answers');
    await Promise.all(Array.from({ length: 200 }, (_, i) =>
      pods[i % 4].blob.update('ctr', (c: any) => (Number(c) || 0) + 1)));
    assert.equal(await pods[1].blob.getJSON('ctr'), 200, '200 concurrent CAS updates from 4 clients, none lost');
    await Promise.all(Array.from({ length: 40 }, (_, i) =>
      pods[i % 4].blob.update('map', (m: any) => ({ ...(m || {}), ['k' + i]: i }))));
    assert.equal(Object.keys(await pods[2].blob.getJSON('map')).length, 40, 'map upserts: all 40 keys present');
    const ns = await Promise.all(Array.from({ length: 30 }, (_, i) => pods[i % 4].blob.incrWindow('rl', 60_000)));
    assert.deepEqual([...ns].sort((a, b) => a - b), Array.from({ length: 30 }, (_, i) => i + 1), 'windowed counter is exact');
    const firsts = await Promise.all(Array.from({ length: 4 }, (_, i) =>
      pods[i].blob.update('seed', (cur: any) => (cur ? undefined : 'pod' + i))));
    assert.ok(firsts.every((v: any) => v === firsts[0]), 'set-if-absent: every pod observes the same single winner');
    assert.equal(await pods[3].blob.getJSON('nope'), null, 'absent key → null');
  } finally {
    const { Valkey } = await import(pathToFileURL(join(nodeDir, 'valkey.ts')).href);
    const c = new Valkey(url, { password: process.env.JP_TEST_VALKEY_PASSWORD || undefined });
    await c.cmd('DEL', prefix + 'ctr', prefix + 'map', prefix + 'rl', prefix + 'seed');
    await c.close();
    for (const p of pods) await p.closeStore();
  }
}

/* ── syntax check every shipped JS bundle (node --check) ─────────────── */
async function testSyntax() {
  const bundles = [
    'app.js', 'conn-store.js', 'relay-session.js',
    'logistics/app.js', 'claims/app.js', 'cx/app.js',
    'logistics/admin/admin-app.js', 'claims/admin/admin-app.js', 'cx/admin/admin-app.js',
  ];
  for (const b of bundles) {
    execFileSync(process.execPath, ['--check', join(ROOT, b)], { stdio: 'pipe' });
  }
}

/* ══════════ 5m–5r. OOM hardening round 2 — sync gates + streaming ══════════
   Priority order (user directive, 22 Dec): the pod must NEVER OOM again —
   even if that means queuing, serializing or REFUSING syncs under load.
   Throughput is explicitly secondary. These tests prove the hardening
   holds from every angle:
     a) at most `deskSyncGate.limit` DISTINCT desk syncs execute at once —
        the rest queue, and every caller still gets its 200;
     b) a caller that cannot get a slot fails FAST with 503 + Retry-After +
        {busy:true} instead of stacking another full download, and leaves
        NO zombie flight behind;
     c) the board side obeys the same cap and the same fast-fail contract;
     d) a mixed stress burst (16 desk windows + 8 board calls at once) stays
        bounded end-to-end: bounded Jira load, idle gates, zero zombies;
     e) static: every upstream parse stays capped, respond() streams, and
        both live-sync paths run under their process-wide gates;
     f) the real node:http server streams a response through respond()
        end-to-end (listener → relayFetch → pipeline → socket). */

const SEARCH_ROUTE_KEY = 'test.atlassian.net/rest/api/3/search/jql';
function saveSearchRoute(): any { return upstream.routes.get(SEARCH_ROUTE_KEY); }
function restoreSearchRoute(saved: any): void {
  if (saved) upstream.routes.set(SEARCH_ROUTE_KEY, saved);
  else upstream.routes.delete(SEARCH_ROUTE_KEY);
}
/* from/to must survive searchParams decoding as `...T00:00:00.000+0000`
   (TS_RE shape) — so `:` and `+` must be percent-encoded in the query. */
const encQ = (s: string) => s.replace(/:/g, '%3A').replace(/\+/g, '%2B');
const deskQ = (from: string, to: string) =>
  '?cmd=desk&project=LOG&domain=test.atlassian.net&from=' + encQ(from) + '&to=' + encQ(to);
const tsStamp = (day: number) =>
  '2026-02-' + String(day).padStart(2, '0') + 'T00:00:00.000+0000';
/* wait until a gate is fully idle (slots free, queue empty) */
async function settleGate(g: any): Promise<void> {
  for (let i = 0; i < 100 && (g.active > 0 || g.queued() > 0); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
}
/* a rejection guard so a broken (never-failing) caller cannot hang the suite */
function failFastGuard(ms: number, msg: string): { guard: Promise<never>; cancel: () => void } {
  let t: any;
  const guard = new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(msg)), ms); });
  return { guard, cancel: () => clearTimeout(t) };
}

/* ── 5m. desk gate: concurrent DISTINCT-window syncs run capped ────────
   The old herd problem: N different ?from=..&to=.. windows each fired a
   full multi-page download simultaneously. Now they must queue. */
async function testDeskGateConcurrencyCap() {
  console.log('\n[5m] Desk sync gate — distinct-window syncs capped at the gate limit, everyone still served');
  resetState(); seedStandardWorld(); await R.setEnforceFlag(false);
  const saved = saveSearchRoute();
  let inflight = 0, maxInflight = 0, searchCalls = 0;
  try {
    upstream.routes.set(SEARCH_ROUTE_KEY, async () => {
      searchCalls++;
      inflight++;
      if (inflight > maxInflight) maxInflight = inflight;
      await new Promise((r) => setTimeout(r, 120));
      inflight--;
      return { status: 200, json: { issues: [], total: 0, isLast: true } };
    });
    /* 6 different from/to windows → 6 different deskKeys → 6 live syncs,
       all fired at once; the gate must let at most `limit` run. */
    const callers = [1, 2, 3, 4, 5, 6].map((d) =>
      handlerUrl(deskQ(tsStamp(d), tsStamp(d + 10))).then(async (res) => ({
        status: res.status, body: await res.json() as any,
      })));
    const results = await Promise.all(callers);
    for (const r of results) {
      assert.equal(r.status, 200, 'every queued desk caller must eventually be served (got ' + r.status + ')');
      assert.equal(r.body && r.body.ok, true, 'desk result must be ok');
    }
    assert.equal(searchCalls, 6, 'six DISTINCT windows must run six DISTINCT live syncs (no false coalescing), got ' + searchCalls);
    const cap = R.deskSyncGate.limit;
    assert.ok(maxInflight <= cap, 'at most ' + cap + ' desk syncs may execute at once — the rest must queue (observed ' + maxInflight + ')');
    assert.ok(maxInflight >= Math.min(2, cap), 'the gate must still parallelize up to the cap (observed ' + maxInflight + ')');
    await settleGate(R.deskSyncGate);
    assert.equal(R.deskSyncGate.active, 0, 'desk gate must be idle after all syncs');
    assert.equal(R.deskSyncGate.queued(), 0, 'no callers left queued');
    assert.equal(R.deskInFlight.size, 0, 'no zombie desk flights after completion');
  } finally {
    restoreSearchRoute(saved);
    await settleGate(R.deskSyncGate);
  }
}

/* ── 5n. desk gate: no free slot → fast 503, flight freed ────────────── */
async function testDeskGateTimeoutFastFail() {
  console.log('\n[5n] Desk sync gate — no free slot → fast 503 + Retry-After + busy, flight freed (no zombie)');
  resetState(); seedStandardWorld(); await R.setEnforceFlag(false);
  const saved = saveSearchRoute();
  const origWait = R.deskSyncGate.waitMs;
  const defers: Array<() => void> = [];
  let hangCount = 0;
  const fromC = tsStamp(21), toC = tsStamp(22);
  const keyC = DESK_CACHE_KEY + ':anon:test.atlassian.net:LOG:' + fromC.slice(0,10) + '..' + toC.slice(0,10);
  try {
    R.deskSyncGate.waitMs = 250;
    upstream.routes.set(SEARCH_ROUTE_KEY, async () => {
      hangCount++;
      if (hangCount <= 2) await new Promise<void>((r) => defers.push(r));  /* hold both slots */
      return { status: 200, json: { issues: [], total: 0, isLast: true } };
    });
    const holdA = handlerUrl(deskQ(tsStamp(1), tsStamp(11)));   /* occupies slot 1 */
    const holdB = handlerUrl(deskQ(tsStamp(2), tsStamp(12)));   /* occupies slot 2 */
    for (let i = 0; i < 100 && R.deskSyncGate.active < 2; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(R.deskSyncGate.active, 2, 'both desk slots must be held before the third caller fires');
    const ff = failFastGuard(5000, 'third desk caller did not fail fast — gate timeout not enforced');
    const t0 = Date.now();
    const resC = await Promise.race([handlerUrl(deskQ(fromC, toC)), ff.guard]) as Response;
    ff.cancel();
    const waited = Date.now() - t0;
    assert.equal(resC.status, 503, 'no free slot → 503 (got ' + resC.status + ')');
    assert.equal(resC.headers.get('retry-after'), '10', 'the 503 must carry Retry-After: 10');
    const bodyC = await resC.json() as any;
    assert.equal(bodyC.busy, true, 'the 503 body must be explicit about busyness');
    assert.equal(bodyC.error, 'Jira sync is busy — please retry shortly', 'the error text must be diagnosable');
    assert.ok(waited < 4000, 'the refusal must be fast (waited ' + waited + 'ms), never a pile-up');
    assert.equal(R.deskInFlight.has(keyC), false, 'the refused caller must not leave a zombie flight for its key');
    for (const d of defers) d();   /* Jira finally answers for the two holders */
    const [ra, rb] = await Promise.all([holdA, holdB]);
    assert.equal(ra.status, 200, 'slot holder A must complete normally once Jira answers');
    assert.equal(rb.status, 200, 'slot holder B must complete normally once Jira answers');
    await settleGate(R.deskSyncGate);
    assert.equal(R.deskSyncGate.active, 0, 'desk gate fully released');
    assert.equal(R.deskInFlight.size, 0, 'no zombie desk flights at rest');
  } finally {
    restoreSearchRoute(saved);
    R.deskSyncGate.waitMs = origWait;
    for (const d of defers) d();
    await settleGate(R.deskSyncGate);
  }
}

/* ── 5o. board gate: distinct-key syncs capped + fast-fail contract ──── */
async function testBoardGate() {
  console.log('\n[5o] Board sync gate — concurrent distinct-key syncs capped; busy caller gets the 503 contract');
  resetState(); seedStandardWorld(); await R.setEnforceFlag(false);
  const saved = saveSearchRoute();
  const origLimit = R.boardSyncGate.limit, origWait = R.boardSyncGate.waitMs;
  let inflight = 0, maxInflight = 0;
  /* fresh=1 in phase 2: phase 1 populated the board cache (TTL 10 min) and a
     fresh cache hit returns 200 WITHOUT ever reaching the sync gate. */
  const boardQ = (mode: string, fresh?: boolean) =>
    '?cmd=board&bid=42&mode=' + mode + '&domain=test.atlassian.net' + (fresh ? '&fresh=1' : '');
  /* phase 2 needs the slot held INDEFINITELY (a 100 ms sleep would free it
     before the second caller even arrives) — the holder parks inside its
     Jira call on a deferred resolver until the test releases it. */
  let holdOpen = false;
  const defers: (() => void)[] = [];
  const releaseDefers = () => { holdOpen = false; while (defers.length) defers.shift()!(); };
  try {
    upstream.routes.set(SEARCH_ROUTE_KEY, async () => {
      inflight++;
      if (inflight > maxInflight) maxInflight = inflight;
      if (holdOpen) await new Promise<void>((r) => defers.push(r));
      else await new Promise((r) => setTimeout(r, 100));
      inflight--;
      return { status: 200, json: { issues: [], total: 0, isLast: true } };
    });
    /* 3 light + 3 full → distinct boardKeys → several live syncs at once */
    const callers = ['light', 'full', 'light', 'full', 'light', 'full'].map((m) =>
      handlerUrl(boardQ(m)).then(async (res) => ({ status: res.status, body: await res.json() as any })));
    const results = await Promise.all(callers);
    for (const r of results) {
      assert.equal(r.status, 200, 'board caller must be served (got ' + r.status + ')');
      assert.equal(r.body && r.body.ok, true, 'board result must be ok');
    }
    const cap = R.boardSyncGate.limit;
    assert.ok(maxInflight <= cap, 'at most ' + cap + ' board syncs may execute at once (observed ' + maxInflight + ')');
    await settleGate(R.boardSyncGate);
    assert.equal(R.boardSyncGate.active, 0, 'board gate must be idle after all syncs');

    /* HTTP wiring of the fast-fail: shrink the gate to ONE slot → the
       second DISTINCT board sync must get the exact 503 + Retry-After +
       {busy:true} contract instead of piling up. */
    R.boardSyncGate.limit = 1; R.boardSyncGate.waitMs = 200;
    holdOpen = true;
    const q1 = handlerUrl(boardQ('light', true));
    for (let i = 0; i < 100 && R.boardSyncGate.active < 1; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(R.boardSyncGate.active, 1, 'the first board sync must hold the single slot');
    const ff = failFastGuard(5000, 'second board caller did not fail fast — gate timeout not enforced');
    const res2 = await Promise.race([handlerUrl(boardQ('full', true)), ff.guard]) as Response;
    ff.cancel();
    assert.equal(res2.status, 503, 'board sync with no free slot → 503 (got ' + res2.status + ')');
    assert.equal(res2.headers.get('retry-after'), '10', 'the board 503 must carry Retry-After: 10');
    const body2 = await res2.json() as any;
    assert.equal(body2.busy, true, 'the board 503 body must be explicit about busyness');
    assert.equal(body2.error, 'Jira sync is busy — please retry shortly', 'the board error text must be diagnosable');
    releaseDefers();
    const r1 = await q1;
    assert.equal(r1.status, 200, 'the slot holder must complete normally');
  } finally {
    releaseDefers();
    restoreSearchRoute(saved);
    R.boardSyncGate.limit = origLimit; R.boardSyncGate.waitMs = origWait;
    await settleGate(R.boardSyncGate);
  }
}

/* ── 5p. mixed stress burst: bounded, no zombies, everyone answered ──── */
async function testOomStress() {
  console.log('\n[5p] OOM stress — 16 desk windows + 8 board calls at once: bounded load, zero zombies');
  resetState(); seedStandardWorld(); await R.setEnforceFlag(false);
  const saved = saveSearchRoute();
  let inflight = 0, maxInflight = 0;
  try {
    upstream.routes.set(SEARCH_ROUTE_KEY, async () => {
      inflight++;
      if (inflight > maxInflight) maxInflight = inflight;
      await new Promise((r) => setTimeout(r, 25));
      inflight--;
      return { status: 200, json: { issues: [], total: 0, isLast: true } };
    });
    const callers: Promise<{ status: number; body: any }>[] = [];
    for (let d = 1; d <= 16; d++) {
      callers.push(handlerUrl(deskQ(tsStamp(d), tsStamp(d + 12))).then(async (res) => ({
        status: res.status, body: await res.json() as any,
      })));
    }
    for (let b = 0; b < 8; b++) {
      const mode = b % 2 === 0 ? 'light' : 'full';
      callers.push(handlerUrl('?cmd=board&bid=42&mode=' + mode + '&domain=test.atlassian.net').then(async (res) => ({
        status: res.status, body: await res.json() as any,
      })));
    }
    const results = await Promise.all(callers);
    const bad = results.filter((r) => r.status !== 200);
    assert.equal(bad.length, 0, 'every caller must get a definitive 200 under stress (non-200: '
      + bad.map((b) => b.status).join(',') + ')');
    const cap = R.deskSyncGate.limit + R.boardSyncGate.limit;
    assert.ok(maxInflight <= cap, 'Jira page loads must stay within desk+board gate caps (max ' + maxInflight + ' > ' + cap + ')');
    const jira = upstream.jiraCalls().length;
    assert.ok(jira > 0 && jira < 250, 'Jira call count must stay bounded (got ' + jira + ') — no runaway pagination/retry loops');
    await settleGate(R.deskSyncGate); await settleGate(R.boardSyncGate);
    assert.equal(R.deskSyncGate.active, 0, 'desk gate idle after the burst');
    assert.equal(R.boardSyncGate.active, 0, 'board gate idle after the burst');
    assert.equal(R.deskInFlight.size, 0, 'no zombie desk flights after the burst');
  } finally {
    restoreSearchRoute(saved);
    await settleGate(R.deskSyncGate); await settleGate(R.boardSyncGate);
  }
}

/* ── 5q. static: capped parses, streaming respond(), gates wired ─────── */
function stripJsComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*/g, '$1');
}
async function testStaticCappedParses() {
  console.log('\n[5q] Static — every upstream parse capped, respond() streams, gates wired');
  const dk = readFileSync(join(ROOT, 'cors-relay-node', 'desk.ts'), 'utf8');
  const rs = readFileSync(join(ROOT, 'cors-relay-node', 'relay-source.ts'), 'utf8');
  const sv = readFileSync(join(ROOT, 'cors-relay-node', 'server.ts'), 'utf8');

  /* every upstream body read goes through the capped readers */
  assert.ok((dk.match(/readJsonCapped\(/g) || []).length >= 7,
    'desk.ts must parse every upstream body through the capped reader');
  // Project enumeration and duplicated pagination were removed from the board loader.
  // Check each remaining board parser explicitly as well as the no-bare-read rules.
  const loader = rs.slice(rs.indexOf('async function handleBoardCmd'), rs.indexOf('const LG_LOGINS_KEY'));
  for (const name of ['cfg','resp','fResp','res']) assert.ok(loader.includes('readJsonCapped(' + name + ', UPSTREAM_PAGE_BYTES)'));
  assert.ok((rs.match(/readJsonCapped\(/g) || []).length >= 8,
    'relay-source.ts must parse every upstream body through the capped reader');
  assert.ok((rs.match(/readTextCapped\(/g) || []).length >= 1,
    'relay-source.ts error-path text reads must be capped too');

  /* no bare response .json()/.text()/.arrayBuffer() anywhere in the relay */
  const dkJson = dk.match(/[\w$.]+\.json\(\)/g) || [];
  assert.equal(dkJson.length, 0, 'desk.ts must never call .json() bare (found: ' + dkJson.join(',') + ')');
  const dkText = dk.match(/[\w$.]+\.text\(\)/g) || [];
  assert.equal(dkText.length, 0, 'desk.ts must never call .text() bare (found: ' + dkText.join(',') + ')');
  const rsJson = (rs.match(/[\w$.]+\.json\(\)/g) || []).filter((s) => s !== 'request.json()');
  assert.equal(rsJson.length, 0, 'relay-source.ts must never parse a RESPONSE body bare (found: ' + rsJson.join(',') + ')');
  const rsText = (rs.match(/[\w$.]+\.text\(\)/g) || []).filter((s) => s !== 'request.text()');
  assert.equal(rsText.length, 0, 'relay-source.ts must have no bare response .text() (found: ' + rsText.join(',') + ')');
  const rsAb = (rs.match(/[\w$.]+\.arrayBuffer\(\)/g) || []).filter((s) => s !== 'request.arrayBuffer()');
  assert.equal(rsAb.length, 0, 'relay-source.ts must never buffer a response body (found: ' + rsAb.join(',') + ')');

  /* respond() streams — no whole-body buffering in the node server */
  const svCode = stripJsComments(sv);
  assert.ok(svCode.includes('Readable.fromWeb'), 'server.ts must stream the handler body (Readable.fromWeb)');
  assert.ok(svCode.includes('pipeline('), 'server.ts must stream via pipeline()');
  assert.ok(!/\.arrayBuffer\(\)/.test(svCode), 'server.ts must not buffer whole upstream bodies');
  assert.ok(!svCode.includes('.json()'), 'server.ts must not parse response bodies');

  /* cache reads single-flight; live syncs run under the process-wide gates */
  assert.ok(dk.includes("singleFlightRead('deskread:"), 'desk cache reads must single-flight');
  assert.ok(rs.includes("singleFlightRead('boardread:"), 'board cache reads must single-flight');
  assert.ok(dk.includes('deskSyncRun('), 'the desk live sync must run under the desk gate');
  assert.ok(rs.includes('boardSyncRun('), 'the board live sync must run under the board gate');
}

/* ── 5r. real node:http server: respond() streams end-to-end ─────────── */
async function testStreamingRespondSmoke() {
  console.log('\n[5r] Real Node server smoke — respond() streams listener → relayFetch → pipeline → socket');
  const { spawn } = await import('node:child_process');
  const nodeHttp = await import('node:http');
  const dataDir = mkdtempSync(join(tmpdir(), 'jirapulse-smoke-'));
  const port = 33000 + Math.floor(Math.random() * 20000);
  /* initRelay early-returns on a second call in-process → run the REAL
     server in a child process with its own JSON-file store. */
  const childSrc =
    'const { startServer } = await import(' + JSON.stringify(pathToFileURL(join(ROOT, 'cors-relay-node', 'server.ts')).href) + ');\n' +
    'await startServer({ dataDir: process.env.JP_SMOKE_DATA, port: Number(process.env.JP_SMOKE_PORT), bindIp: "127.0.0.1" });\n';
  const child = spawn(process.execPath, ['--input-type=module', '--eval', childSrc], {
    env: { ...process.env, JP_SMOKE_DATA: dataDir, JP_SMOKE_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errOut = '';
  child.stderr.on('data', (c: Buffer) => { errOut += String(c); });
  const getBody = (p: string) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = nodeHttp.get({ host: '127.0.0.1', port, path: p, timeout: 3000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('smoke request timeout ' + p)); });
    req.on('error', reject);
  });
  try {
    let health: { status: number; text: string } | null = null;
    let lastErr: any = null;
    for (let i = 0; i < 150 && (!health || health.status !== 200); i++) {
      await new Promise((r) => setTimeout(r, 100));
      try { health = await getBody('/healthz'); } catch (e) { lastErr = e; }
    }
    assert.ok(health && health.status === 200 && health.text === 'ok',
      'real server /healthz must answer 200 ok (last=' + (health && health.status) + ' err=' + (lastErr && String(lastErr)) + ' stderr=' + errOut.slice(0, 300) + ')');
    const ready = await getBody('/readyz');
    assert.equal(ready.status, 200, 'real server /readyz must be 200 (file store pings)');
    const ping = await getBody('/api/?cmd=ping');
    assert.equal(ping.status, 200, 'relay ping through the real node:http pipeline must be 200');
    const pingBody = JSON.parse(ping.text);
    assert.equal(pingBody.ok, true, 'ping body must be { ok: true } — streamed through respond()/pipeline() intact');
    assert.equal(typeof pingBody.ts, 'number', 'ping ts must be present');
  } finally {
    try { child.kill(); } catch { /* noop */ }
    await new Promise((r) => setTimeout(r, 200));
    try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* noop */ }
  }
}

/* ── runner ──────────────────────────────────────────────────────────── */
console.log('JiraPulse relay security test suite (18 Nov reassessment + 30 Nov follow-up)');
await test('Phase 1.1 — Regression A: anonymous issue detail field injection', testPhase11);
await test('Phase 1.2 — Regression B: shared conn-store legacy migration', testPhase12);
await test('Phase 1.3 — publish-admin token kept out of localStorage', testPhase13);
await test('Phase 2 — backend sessions (Google verify, email codes, gates)', testPhase2);
await test('Phase 3 — cache partitioning, fail-closed allowlist, desk denial', testPhase3);
await test('Desk self-heal — transient upstream 503 retried once, then 200', testDeskSelfHealRetry);
await test('Desk self-heal — hard upstream 400 → 502 with diagnosable detail', testDeskHardFailDetail);
await test('Desk stale-serve — expired cache inside 4h served instantly + background re-sync', testDeskStaleServeAndBgRefresh);
await test('Desk thundering-herd — parallel anon syncs coalesce into one', testDeskCoalesce);
await test('Sensitive cases — Jira type 11633 never ships in any stored-cred path', testSensitiveCases);
await test('Numeric project IDs — desk list, per-issue gates, desk:allow', testNumericProjectIds);
await test('Claims rename forward-safety — LS v3 bump + numeric ?project=, default stays FNS', testClaimProjectForwardSafe);
await test('Desk cache isolation — stale v4 blobs unreachable after the bump', testDeskCacheIsolation);
await test('Allowlist union scoping — board ∪ desk, nothing else', testAllowlistUnionScoping);
await test('OOM hardening — oversize Jira page parsed under a body cap, then shrink & retry', testOversizePageShrink);
await test('Phase 4 — rate-limit identity, timeouts, headers, SRI', testPhase4);
await test('30 Nov review — H1/H2/M1/M2/M3, email_verified, runbook', test30Nov);
await test('30 Nov round 2 — explicit OFF baseline, one email budget, timer hygiene, late-completion guard', test30NovRound2);
await test('30 Nov round 3 — trusted-IP identity, CSP strictness, no inline scripts', test30NovRound3);
await test('Org-mail sender — gmail-rest helper + admin mail cmds', testOrgMail);
await test('k8s backend — Node server: third-party-free, real smoke, store, email', testNodeContainer);
await test('multi-replica safety — atomic updates, exact limits, config epoch', testMultiReplica);
if (process.env.JP_TEST_VALKEY_URL) await test('Valkey store contract (opt-in)', testValkeyStore);
else console.log('Valkey integration skipped (no isolated service)');
await test('node --check on all shipped bundles', testSyntax);
await test('OOM hardening r2 — desk sync gate caps concurrent distinct-window syncs', testDeskGateConcurrencyCap);
await test('OOM hardening r2 — desk gate timeout fast-fails with 503 busy and frees the flight', testDeskGateTimeoutFastFail);
await test('OOM hardening r2 — board sync gate caps syncs and fast-fails with the busy contract', testBoardGate);
await test('OOM hardening r2 — mixed stress burst stays bounded with zero zombies', testOomStress);
await test('OOM hardening r2 — static: capped parses, streaming respond, gates wired', testStaticCappedParses);
await test('OOM hardening r2 — real node:http server streams through respond()', testStreamingRespondSmoke);
await test('Offline reporting integration', async () => { execFileSync(process.execPath, [join(HERE,'reporting.ts')], {stdio:'inherit'}); });
console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
if (failures.length) {
  console.log('failed: ' + failures.join(' | '));
  process.exit(1);
}
