/* ── platform-mail adapter (Cloudflare Workers implementation) ──────────
   Stage 1 of email-code delivery (auth.ts deliverEmailCode). Same contract
   as the Val Town shim and the test mock: sendPlatformEmail({ to, subject,
   text }); a throw engages the FormSubmit Stage-2 fallback.

   Provider selection (first configured wins):
   - BREVO_API_KEY: transactional email without domain DNS — a single
     verified sender address (EMAIL_FROM, confirmed once in the Brevo UI)
     is enough to deliver to any recipient. Free tier 300/day.
   - RESEND_API_KEY: also supported, but Resend only delivers to arbitrary
     recipients after domain verification (SPF/DKIM DNS records — an IT
     action). Useful later as an upgrade path. */
let cfg: { brevoKey: string; resendKey: string; from: string } = { brevoKey: '', resendKey: '', from: '' };

export function bindEmail(env: any): void {
  cfg = {
    brevoKey: String(env?.BREVO_API_KEY || ''),
    resendKey: String(env?.RESEND_API_KEY || ''),
    from: String(env?.EMAIL_FROM || ''),
  };
}

export async function sendPlatformEmail(opts: { to: string; subject: string; text: string }): Promise<void> {
  const to = String(opts?.to || '').trim();
  const subject = String(opts?.subject || '');
  const text = String(opts?.text || '');
  if (!to || !subject) throw new Error('platform email: to and subject are required');
  if (!cfg.brevoKey && !cfg.resendKey) throw new Error('platform email not configured (no BREVO_API_KEY / RESEND_API_KEY)');
  if (!cfg.from) throw new Error('platform email: EMAIL_FROM not configured');

  if (cfg.brevoKey) {
    const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': cfg.brevoKey,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({
        sender: { email: cfg.from },
        to: [{ email: to }],
        subject,
        textContent: text,
      }),
    });
    if (!resp.ok) throw new Error('platform email (Brevo): HTTP ' + resp.status);
    return;
  }

  const resp = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + cfg.resendKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from: cfg.from, to: [to], subject, text }),
  });
  if (!resp.ok) throw new Error('platform email (Resend): HTTP ' + resp.status);
}
