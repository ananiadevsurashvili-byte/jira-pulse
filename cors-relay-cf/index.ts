/* ── Cloudflare Workers entrypoint for the JiraPulse relay ──────────────
   The four relay modules (shared.ts, auth.ts, desk.ts, relay-source.ts)
   are copied verbatim from ../cors-relay/ by deploy.ps1 — that directory
   is the single source of truth; only the two platform adapters
   (blob.ts, email.ts) are host-specific. The Val Town deployment of the
   same sources runs until 10 Jan 2027 as the migration safety net. */
import valHandler from "./relay-source.ts";
import { bindKv } from "./blob.ts";
import { bindEmail } from "./email.ts";

export default {
  async fetch(request: Request, env: any, _ctx: any): Promise<Response> {
    bindKv(env.JP_KV);
    bindEmail(env);
    return await valHandler(request);
  },
};
