/* ── storage adapter (Cloudflare Workers implementation) ────────────────
   Workers KV backed, with the identical getJSON/setJSON API the relay
   modules already use against the Val Town blob. The KV namespace binding
   arrives per-request via bindKv() from index.ts (module Workers pass env
   bindings per request; the reference is kept in module scope, which is
   per-isolate and safe to reuse across requests).

   Semantics notes (documented for the migration):
   - KV is eventually consistent: a write is visible on this isolate
     immediately but can take up to ~60 s to propagate globally. The only
     user-visible consequence is that a sign-out on one edge PoP may take
     up to a minute to revoke sessions validated on another PoP.
   - KV free tier allows 1,000 writes/day; the relay's write pattern was
     audited for this (session sliding refresh is throttled to hourly per
     session, desk cache slots are 15-minute, Tier-2 rate budget only
     covers the write/auth scopes). */
let kv: any = null;

export function bindKv(namespace: any): void {
  kv = namespace;
}

export const blob = {
  async getJSON(key: string): Promise<any> {
    if (!kv) throw new Error('KV binding not initialised (bindKv)');
    return await kv.get(String(key), 'json');
  },
  async setJSON(key: string, value: unknown): Promise<void> {
    if (!kv) throw new Error('KV binding not initialised (bindKv)');
    await kv.put(String(key), JSON.stringify(value ?? null));
  },
};
