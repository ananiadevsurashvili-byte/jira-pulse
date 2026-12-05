/* ── Gmail REST sender (shared by both hosts) ───────────────────────────
   Sends through the org's own Google Workspace mailbox via Google's
   official Gmail API — HTTP-only, so it works everywhere the relay runs
   (Val Town fetch sandbox AND Cloudflare Workers). Emails arrive from the
   org address (e.g. notification@caucasusauto.com) exactly like the SMTP
   submission path, with Google Workspace DKIM signing.

   Configuration comes from the relay's server-side store (never in the
   repo or any browser bundle):
     { clientId, clientSecret, refreshToken, from }
   The refresh token is minted ONCE with offline access + gmail.send scope
   for the service mailbox; this module silently refreshes short-lived
   access tokens (~1 h) and caches them per isolate.

   Import-free on purpose: the unit test exercises it against a stubbed
   fetch, and both host email adapters share it. */

export type GmailRestConfig = {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  from: string;
};

/* per-isolate access-token cache (access tokens live ~1 h) */
let cachedToken: { token: string; expAt: number } | null = null;

/* test hook: clear the cached access token */
export function resetGmailTokenCache(): void {
  cachedToken = null;
}

async function getAccessToken(cfg: GmailRestConfig): Promise<string> {
  const now = Date.now();
  if (cachedToken && cachedToken.expAt > now + 60_000) return cachedToken.token;
  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      refresh_token: cfg.refreshToken,
      grant_type: 'refresh_token',
    }).toString(),
  });
  const data = await resp.json().catch(() => ({} as any));
  if (!resp.ok || !data?.access_token) {
    throw new Error('gmail rest: token refresh failed (HTTP ' + resp.status + ')');
  }
  cachedToken = { token: String(data.access_token), expAt: now + Number(data.expires_in || 3600) * 1000 };
  return cachedToken.token;
}

/* RFC 2047 subject folding for non-ASCII subjects (plain ASCII passes
   through untouched — subjects are ASCII today, this is belt + braces). */
function encodeSubject(s: string): string {
  if (/^[\x20-\x7e\r\n]*$/.test(s)) return s;
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return '=?UTF-8?B?' + btoa(bin) + '?=';
}

export async function sendGmailRest(cfg: GmailRestConfig, opts: { to: string; subject: string; text: string }): Promise<void> {
  const to = String(opts?.to || '').trim();
  const subject = encodeSubject(String(opts?.subject || ''));
  const text = String(opts?.text || '');
  if (!to || !subject) throw new Error('gmail rest: to and subject are required');
  if (!cfg?.clientId || !cfg?.clientSecret || !cfg?.refreshToken || !cfg?.from) {
    throw new Error('gmail rest: incomplete configuration');
  }

  const token = await getAccessToken(cfg);
  const mime = [
    'From: JiraPulse <' + cfg.from + '>',
    'To: <' + to + '>',
    'Subject: ' + subject,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    text,
  ].join('\r\n');

  const bytes = new TextEncoder().encode(mime);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  const raw = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  const resp = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw }),
  });
  if (!resp.ok) {
    const detail = await resp.json().catch(() => ({} as any));
    throw new Error('gmail rest: send failed (HTTP ' + resp.status + (detail?.error?.message ? ': ' + detail.error.message : '') + ')');
  }
}
