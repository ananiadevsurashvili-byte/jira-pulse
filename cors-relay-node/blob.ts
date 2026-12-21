/* ── storage adapter (container / Node implementation) ──────────────────
   The relay modules talk to ONE small key/value API (`blob`):

     getJSON(key)                 → parsed value | null
     setJSON(key, value)          → blind overwrite (caches, whole-object config)
     update(key, fn)              → ATOMIC read-modify-write. fn(current) returns
                                    the next value, or `undefined` to leave the
                                    key untouched; the call returns the value
                                    that is stored afterwards. fn MAY run more
                                    than once (optimistic retry) — it must be
                                    free of side effects other than recording
                                    its own result in a closure variable.
     incrWindow(key, windowMs)    → atomic counter with a fixed expiry window
                                    (first increment starts the window)
     incr(key)                    → atomic counter without expiry (config epoch)

   Backends (chosen once at start by bindStore / bindBlob):

   1. Valkey / Redis (JP_VALKEY_URL) — PRODUCTION. Shared by every replica.
      update() is compare-and-set on the raw stored string (one Lua script,
      executed atomically by the server) with bounded optimistic retries, so
      concurrent writers on any number of pods never lose updates.
   2. Directory of JSON files (JP_DATA_DIR) — local development and the
      offline test suite ONLY. update() is serialized per key inside this
      process (correct for exactly one process; never use it with more than
      one replica). Writes are atomic (temp file + rename).

   One-time bootstrap from Vault (set-if-absent, race-free on Valkey, so
   later admin changes are never clobbered): JP_SEED_ADMIN_TOKEN → admin
   token; JP_SEED_JIRA_EMAIL/_TOKEN/_DOMAIN → Jira read-only credentials. */
import * as fs4 from "node:fs";
import * as path4 from "node:path";
import { Valkey } from "./valkey.ts";

type Store = {
  kind: string;
  getJSON(key: string): Promise<any>;
  setJSON(key: string, value: unknown, ttlMs?: number): Promise<void>;
  update(key: string, fn: (cur: any) => any): Promise<any>;
  incrWindow(key: string, windowMs: number): Promise<number>;
  incr(key: string): Promise<number>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
};

const UPDATE_MAX_ATTEMPTS = 64;

function parseOrNull(text: string | null | undefined): any {
  if (text == null) return null;
  try { return JSON.parse(text); } catch { return null; }   /* malformed → empty */
}

/* deep copy so a mutator can edit the value it received in place */
function clone(v: any): any {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}

/* ── backend 1: Valkey ─────────────────────────────────────────────── */
/* KEYS[1]; ARGV[1]='1' when the key was absent at read time, ARGV[2]=the
   raw string read, ARGV[3]=the new raw string. Returns 1 on success, 0 when
   another writer changed the key in between (caller re-reads and retries). */
const CAS_LUA = `
local cur = redis.call('GET', KEYS[1])
if ARGV[1] == '1' then
  if cur then return 0 end
elseif cur ~= ARGV[2] then
  return 0
end
redis.call('SET', KEYS[1], ARGV[3])
return 1`;

const INCR_WINDOW_LUA = `
local n = redis.call('INCR', KEYS[1])
if n == 1 or redis.call('PTTL', KEYS[1]) < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return n`;

function valkeyStore(client: Valkey, prefix: string): Store {
  const k = (key: string) => prefix + key;
  return {
    kind: 'valkey ' + client.describe() + (prefix ? ' prefix=' + prefix : ''),
    async getJSON(key) {
      return parseOrNull(await client.cmd('GET', k(key)));
    },
    async setJSON(key, value, ttlMs) {
      const arg = JSON.stringify(value ?? null);
      if (ttlMs !== undefined) {
        // The shared noeviction store must retain room for sessions and
        // settings. This is an advisory check, not a cross-pod reservation.
        const bytes = Buffer.byteLength(arg);
        if (bytes > 12 * 1024 * 1024) return;
        try {
          const info = String(await client.cmd('INFO', 'memory'));
          const used = Number(/^used_memory:(\d+)/m.exec(info)?.[1]);
          const max = Number(/^maxmemory:(\d+)/m.exec(info)?.[1]);
          if (max > 0 && used + bytes > max * 0.75) return;
        } catch {
          // Managed instances may deny INFO. Still use the size cap and expiry.
        }
        await client.cmd('SET', k(key), arg, 'PX', ttlMs);
      } else {
        await client.cmd('SET', k(key), arg);
      }
    },
    async update(key, fn) {
      for (let attempt = 1; attempt <= UPDATE_MAX_ATTEMPTS; attempt++) {
        const raw: string | null = await client.cmd('GET', k(key));
        const next = await fn(clone(parseOrNull(raw)));
        if (next === undefined) return parseOrNull(raw);
        const out = JSON.stringify(next);
        const ok = await client.cmd('EVAL', CAS_LUA, 1, k(key), raw == null ? '1' : '0', raw ?? '', out);
        if (Number(ok) === 1) return JSON.parse(out);
        /* contended: short randomized backoff after the first few retries */
        if (attempt > 3) await new Promise((r) => setTimeout(r, Math.min(50, attempt * 2) * Math.random()));
      }
      throw new Error('store update contention on ' + key + ' (gave up after ' + UPDATE_MAX_ATTEMPTS + ' attempts)');
    },
    async incrWindow(key, windowMs) {
      return Number(await client.cmd('EVAL', INCR_WINDOW_LUA, 1, k(key), Math.max(1, Math.floor(windowMs))));
    },
    async incr(key) {
      return Number(await client.cmd('INCR', k(key)));
    },
    async ping() {
      try { return (await client.cmd('PING')) === 'PONG'; } catch { return false; }
    },
    async close() { await client.close(); },
  };
}

/* ── backend 2: JSON files (single process only) ───────────────────── */
function fileStore(dir: string): Store {
  fs4.mkdirSync(dir, { recursive: true });
  const locks = new Map<string, Promise<unknown>>();
  const fileFor = (key: string) => {
    /* keys are relay constants [a-z0-9_:|.-]+ — keep the sanitizer for safety */
    const safe = String(key).replace(/[^a-zA-Z0-9._-]/g, '_');
    return path4.join(dir, safe + '.json');
  };
  async function read(key: string): Promise<any> {
    let text: string;
    try { text = await fs4.promises.readFile(fileFor(key), 'utf8'); } catch { return null; }
    return parseOrNull(text);
  }
  async function write(key: string, value: unknown): Promise<void> {
    const f = fileFor(key);
    const tmp = f + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2);
    await fs4.promises.writeFile(tmp, JSON.stringify(value ?? null), 'utf8');
    try {
      await fs4.promises.rename(tmp, f);   /* atomic on the same volume */
    } catch (e) {
      try { await fs4.promises.unlink(tmp); } catch { /* best effort */ }
      throw e;
    }
  }
  /* per-key critical section (in-process) */
  function locked<T>(key: string, body: () => Promise<T>): Promise<T> {
    const prev = locks.get(key) || Promise.resolve();
    const run = prev.then(body, body);
    const tail = run.catch(() => { /* keep the chain alive */ });
    locks.set(key, tail);
    tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
    return run;
  }
  const windows = new Map<string, number>();   /* key → resetAt (ms) */
  return {
    kind: 'file ' + dir + ' (single process only)',
    getJSON: read,
    setJSON: (key, value) => locked(key, () => write(key, value)),
    update: (key, fn) => locked(key, async () => {
      const cur = await read(key);
      const next = await fn(clone(cur));
      if (next === undefined) return cur;
      await write(key, next);
      return clone(next);
    }),
    incrWindow: (key, windowMs) => locked(key, async () => {
      const now = Date.now();
      const resetAt = windows.get(key) || 0;
      let n = Number(await read(key)) || 0;
      if (resetAt <= now) { n = 0; windows.set(key, now + windowMs); }
      n += 1;
      await write(key, n);
      return n;
    }),
    incr: (key) => locked(key, async () => {
      const n = (Number(await read(key)) || 0) + 1;
      await write(key, n);
      return n;
    }),
    async ping() { return true; },
    async close() { /* nothing to release */ },
  };
}

/* ── binding ───────────────────────────────────────────────────────── */
let store: Store | null = null;

function active(): Store {
  if (!store) throw new Error('store not initialised (bindStore / bindBlob)');
  return store;
}

/* JSON-file store in `dir` (tests, local development) */
export function bindBlob(dir: string): void {
  store = fileStore(dir);
}

/* Valkey store (production) */
export function bindValkey(url: string, opts: { password?: string; username?: string; prefix?: string } = {}): void {
  const client = new Valkey(url, { password: opts.password, username: opts.username });
  store = valkeyStore(client, opts.prefix || '');
}

/* choose the backend from the environment */
export function bindStoreFromEnv(fallbackDir: string): string {
  const url = String(process.env.JP_VALKEY_URL || '').trim();
  if (url) {
    bindValkey(url, {
      password: process.env.JP_VALKEY_PASSWORD || undefined,
      username: process.env.JP_VALKEY_USERNAME || undefined,
      prefix: process.env.JP_VALKEY_PREFIX || '',
    });
  } else {
    bindBlob(process.env.JP_DATA_DIR || fallbackDir);
  }
  return active().kind;
}

export function storeKind(): string { return store ? store.kind : 'unbound'; }
export async function storePing(): Promise<boolean> { return store ? await store.ping() : false; }
export async function closeStore(): Promise<void> { if (store) await store.close(); }

export const blob = {
  getJSON: (key: string): Promise<any> => active().getJSON(key),
  setJSON: (key: string, value: unknown, ttlMs?: number) => active().setJSON(key, value, ttlMs),
  update: (key: string, fn: (cur: any) => any): Promise<any> => active().update(key, fn),
  incrWindow: (key: string, windowMs: number): Promise<number> => active().incrWindow(key, windowMs),
  incr: (key: string): Promise<number> => active().incr(key),
};

/* one-time admin token seed (see header comment) — call after binding */
export async function seedAdminToken(adminKey: string): Promise<void> {
  const seed = String(process.env.JP_SEED_ADMIN_TOKEN || '').trim();
  if (!seed || !store) return;
  await blob.update(adminKey, (cur) => (cur ? undefined : seed));   /* never clobber a live token */
}

/* one-time Jira read-only credentials seed (Vault .env → Secret → env):
   JP_SEED_JIRA_EMAIL + JP_SEED_JIRA_TOKEN (+ optional JP_SEED_JIRA_DOMAIN).
   Same record shape as ?cmd=creds:set; written only while the key is absent,
   so credentials later changed by an admin are never overwritten. Returns
   'seeded' | 'kept' | 'skipped' (env incomplete) | 'off' (no seed env). */
export async function seedJiraCreds(credsKey: string): Promise<'seeded' | 'kept' | 'skipped' | 'off'> {
  const email = String(process.env.JP_SEED_JIRA_EMAIL || '').trim();
  const token = String(process.env.JP_SEED_JIRA_TOKEN || '').trim();
  const domain = String(process.env.JP_SEED_JIRA_DOMAIN || 'caucasusauto.atlassian.net').trim();
  if (!email && !token) return 'off';
  if (!email || !token || !store) return 'skipped';
  let wrote = false;
  await blob.update(credsKey, (cur) => {
    if (cur) return undefined;
    wrote = true;
    return { domain, email, token, savedAt: Date.now() };
  });
  return wrote ? 'seeded' : 'kept';
}
