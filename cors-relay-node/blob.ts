/* ── storage adapter (container / Node implementation) ──────────────────
   File-system backed, with the identical getJSON/setJSON API the relay
   modules already use against the Val Town blob and the Cloudflare KV
   adapter. Meant to run INSIDE the app container (one process), behind
   the container nginx, with the data directory on a Kubernetes volume so
   state survives pod restarts.

   Semantics notes (documented for the migration):
   - Single-process, strict consistency within the pod: every read hits
     the disk; writes are atomic (temp file + rename) so a crash can never
     leave a half-written store.
   - The data directory must be a mounted volume (RWX or single replica);
     map it via the JP_DATA_DIR environment variable.
   - One-time admin bootstrap: if the store does not exist yet and
     JP_SEED_ADMIN_TOKEN is set in the environment, the token is written
     to the admin key exactly once (seed happens only when the key is
     absent, so later rotations via admin:rotate are never clobbered). */
import * as fs4 from "node:fs";
import * as path4 from "node:path";

let dataDir: string | null = null;

/* called once at server start (and by tests): point the store at a dir */
export function bindBlob(dir: string): void {
  fs4.mkdirSync(dir, { recursive: true });
  dataDir = dir;
}

function fileFor(key: string): string {
  if (!dataDir) throw new Error('data dir not initialised (bindBlob)');
  /* keys are relay constants [a-z0-9_]+ — keep the sanitizer for safety */
  const safe = String(key).replace(/[^a-zA-Z0-9._-]/g, '_');
  return path4.join(dataDir, safe + '.json');
}

export const blob = {
  async getJSON(key: string): Promise<any> {
    const f = fileFor(key);
    let text: string;
    try {
      text = await fs4.promises.readFile(f, 'utf8');
    } catch {
      if (!dataDir) throw new Error('data dir not initialised (bindBlob)');
      return null;
    }
    try { return JSON.parse(text); } catch { return null; }   /* malformed → empty */
  },

  async setJSON(key: string, value: unknown): Promise<void> {
    const f = fileFor(key);
    const tmp = f + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2);
    await fs4.promises.writeFile(tmp, JSON.stringify(value ?? null), 'utf8');
    try {
      await fs4.promises.rename(tmp, f);   /* atomic on the same volume */
    } catch (e) {
      try { await fs4.promises.unlink(tmp); } catch { /* best effort */ }
      throw e;
    }
  },
};

/* one-time admin token seed (see header comment) — call after bindBlob */
export async function seedAdminToken(adminKey: string): Promise<void> {
  const seed = String(process.env.JP_SEED_ADMIN_TOKEN || '').trim();
  if (!seed || !dataDir) return;
  const existing = await blob.getJSON(adminKey);
  if (existing) return;                      /* never clobber a live token */
  await blob.setJSON(adminKey, seed);
}
