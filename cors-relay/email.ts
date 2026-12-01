/* ── platform-mail adapter (Val Town host shim) ─────────────────────────
   Stage 1 of email-code delivery (auth.ts deliverEmailCode). Same contract
   as the test mock: sendPlatformEmail({ to, subject, text }); a throw
   engages the FormSubmit Stage-2 fallback. The Cloudflare Workers
   deployment (cors-relay-cf/) ships its own email.ts backed by Brevo or
   Resend with the identical call signature. */
import { email as platformEmail } from "https://esm.town/v/std/email";
export const sendPlatformEmail = platformEmail;
