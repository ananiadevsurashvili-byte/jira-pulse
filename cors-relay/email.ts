/* ── platform-mail adapter (Val Town host) ──────────────────────────────
   Stage 1 of email-code delivery (auth.ts deliverEmailCode). Priority:
     1. Gmail REST through the ORG mailbox (when mail:config has stored
        OAuth credentials — emails from notification@caucasusauto.com)
     2. Val Town's platform email (std/email)
     3. throw → the FormSubmit Stage-2 fallback in auth.ts engages
   The contract is identical to the test mock: sendPlatformEmail({ to,
   subject, text }).

   The org-mail configuration lives in the server-side blob store (never
   in the repo, never in a browser bundle) under MAIL_CONFIG_KEY and is
   written by the admin via ?cmd=mail:config. The Cloudflare Workers
   deployment (cors-relay-cf/email.ts) shares gmail-rest.ts and swaps
   step 2 for its SMTP submission client. */
import { blob } from "./blob.ts";
import { email as valPlatformEmail } from "https://esm.town/v/std/email";
import { sendGmailRest, type GmailRestConfig } from "./gmail-rest.ts";

export const MAIL_CONFIG_KEY = 'jirapulse_mail_config_v1';

export type MailConfig = Partial<GmailRestConfig>;

export async function readMailConfig(): Promise<MailConfig | null> {
  try {
    const cfg = (await blob.getJSON(MAIL_CONFIG_KEY)) as MailConfig | null;
    if (!cfg || typeof cfg !== 'object') return null;
    return cfg;
  } catch { return null; }   /* storage hiccup → fall through to std/email */
}

export async function saveMailConfig(patch: MailConfig): Promise<MailConfig> {
  const cur = (await readMailConfig()) || {};
  const next: MailConfig = { ...cur };
  for (const k of ['clientId', 'clientSecret', 'refreshToken', 'from'] as const) {
    if (patch[k] != null) next[k] = String(patch[k]).trim();
  }
  await blob.setJSON(MAIL_CONFIG_KEY, next);
  return next;
}

/* org-mail fully configured? (all four values non-empty) */
export function mailConfigComplete(cfg: MailConfig | null): boolean {
  return !!(cfg && cfg.clientId && cfg.clientSecret && cfg.refreshToken && cfg.from);
}

export const sendPlatformEmail = async (opts: { to: string; subject: string; text: string }): Promise<void> => {
  const cfg = await readMailConfig();
  if (mailConfigComplete(cfg)) {
    await sendGmailRest(cfg as GmailRestConfig, opts);
    return;
  }
  await valPlatformEmail(opts);
};
