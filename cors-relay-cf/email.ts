/* ── platform-mail adapter (Cloudflare Workers implementation) ──────────
   Stage 1 of email-code delivery (auth.ts deliverEmailCode). Priority:
     1. Gmail REST through the ORG mailbox (when mail:config has stored
        OAuth credentials) — works everywhere, HTTP-only
     2. SMTP submission to the org mailbox over Cloudflare's TCP sockets
        API (smtp.gmail.com:587 STARTTLS AUTH LOGIN; SMTP_PASS secret)
     3. throw → the FormSubmit Stage-2 fallback in auth.ts engages
   Same contract as the test mock: sendPlatformEmail({ to, subject, text }).

   Configuration arrives per-request via bindEmail() from index.ts; the
   org-mail OAuth config lives in KV under jirapulse_mail_config_v1
   (written by the admin via ?cmd=mail:config) — secrets never in the repo. */
import { blob } from "./blob.ts";
import { sendGmailRest, type GmailRestConfig } from "./gmail-rest.ts";

const SMTP_HOST = 'smtp.gmail.com';
const SMTP_PORT = 587;
let smtpCfg: { user: string; pass: string; from: string } = { user: '', pass: '', from: '' };

export function bindEmail(env: any): void {
  smtpCfg = {
    user: String(env?.SMTP_USER || ''),
    pass: String(env?.SMTP_PASS || ''),
    from: String(env?.EMAIL_FROM || env?.SMTP_USER || ''),
  };
}

/* org-mail OAuth config (same blob key + shape as the Val Town host);
   exported because relay-source.ts (shared verbatim) imports the helpers
   for the mail:config / mail:status admin commands */
const MAIL_CONFIG_KEY = 'jirapulse_mail_config_v1';

export async function readMailConfig(): Promise<Partial<GmailRestConfig> | null> {
  try {
    const cfg = (await blob.getJSON(MAIL_CONFIG_KEY)) as Partial<GmailRestConfig> | null;
    if (!cfg || typeof cfg !== 'object') return null;
    return cfg;
  } catch { return null; }
}

export async function saveMailConfig(patch: Partial<GmailRestConfig>): Promise<Partial<GmailRestConfig>> {
  const cur = (await readMailConfig()) || {};
  const next: Partial<GmailRestConfig> = { ...cur };
  for (const k of ['clientId', 'clientSecret', 'refreshToken', 'from'] as const) {
    if (patch[k] != null) next[k] = String(patch[k]).trim();
  }
  await blob.setJSON(MAIL_CONFIG_KEY, next);
  return next;
}

export function mailConfigComplete(cfg: Partial<GmailRestConfig> | null): boolean {
  return !!(cfg && cfg.clientId && cfg.clientSecret && cfg.refreshToken && cfg.from);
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

/* dot-stuffing per RFC 5321: a line starting with '.' gets one more '.' */
function dotStuff(body: string): string {
  return body.split('\r\n').map((l) => (l.startsWith('.') ? '.' + l : l)).join('\r\n');
}

export async function sendPlatformEmail(opts: { to: string; subject: string; text: string }): Promise<void> {
  const to = String(opts?.to || '').trim();
  const subject = encodeSubject(String(opts?.subject || ''));
  const text = String(opts?.text || '');
  if (!to || !subject) throw new Error('platform email: to and subject are required');

  /* Stage 1a: Gmail REST through the org mailbox (if configured) */
  const cfg = await readMailConfig();
  if (mailConfigComplete(cfg)) {
    await sendGmailRest(cfg as GmailRestConfig, { to, subject: opts?.subject || '', text });
    return;
  }

  /* Stage 1b: SMTP submission to the org mailbox (validated 2026-12-01) */
  if (!smtpCfg.user || !smtpCfg.pass) throw new Error('SMTP not configured (SMTP_USER / SMTP_PASS secrets)');
  const from = smtpCfg.from || smtpCfg.user;

  /* cloudflare:sockets is Worker-only — imported lazily so the Node-based
     test suite can import this module (the dynamic import never executes
     there; the harness replaces sendPlatformEmail with a mock). */
  const { connect } = await import('cloudflare:sockets');

  const socket = connect({ hostname: SMTP_HOST, port: SMTP_PORT }, { secureTransport: 'starttls', allowHalfOpen: false });
  /* hard socket deadline: SMTP must finish inside 30s or the socket is
     torn down and the send fails (auth.ts races this stage under the
     shared 90s email budget; on failure the FormSubmit fallback engages) */
  const guard = setTimeout(() => { try { socket.close(); } catch { /* noop */ } }, 30_000);

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buf = '';
  let reader: any = null;

  const readLine = async (): Promise<string> => {
    for (;;) {
      const idx = buf.indexOf('\r\n');
      if (idx >= 0) { const line = buf.slice(0, idx); buf = buf.slice(idx + 2); return line; }
      if (!reader) reader = socket.readable.getReader();
      const { value, done } = await reader.read();
      if (done) throw new Error('SMTP connection closed unexpectedly');
      buf += decoder.decode(value, { stream: true });
    }
  };

  const readResponse = async (): Promise<number> => {
    let line = await readLine();
    let code = parseInt(line.slice(0, 3), 10);
    while (line.slice(3, 4) === '-') {          /* multi-line reply */
      line = await readLine();
      code = parseInt(line.slice(0, 3), 10);
    }
    if (!Number.isFinite(code)) throw new Error('SMTP: unparseable reply: ' + line.slice(0, 60));
    return code;
  };

  const writer = socket.writable.getWriter();
  const send = async (cmd: string, expect: number): Promise<number> => {
    await writer.write(encoder.encode(cmd + '\r\n'));
    const code = await readResponse();
    if (code !== expect) throw new Error('SMTP: ' + cmd.split(' ')[0] + ' got ' + code + ' (expected ' + expect + ')');
    return code;
  };

  try {
    const greet = await readResponse();
    if (greet !== 220) throw new Error('SMTP: bad greeting ' + greet);

    await send('EHLO caucasusauto.com', 250);
    await send('STARTTLS', 220);

    /* upgrade to TLS: drop the plaintext locks first */
    writer.releaseLock();
    if (reader) { reader.releaseLock(); reader = null; }
    const tls = socket.startTls();
    /* re-wire the line reader onto the TLS stream */
    const tlsReader = tls.readable.getReader();
    let tlsBuf = '';
    const readLineTls = async (): Promise<string> => {
      for (;;) {
        const idx = tlsBuf.indexOf('\r\n');
        if (idx >= 0) { const line = tlsBuf.slice(0, idx); tlsBuf = tlsBuf.slice(idx + 2); return line; }
        const { value, done } = await tlsReader.read();
        if (done) throw new Error('SMTP connection closed unexpectedly (TLS)');
        tlsBuf += decoder.decode(value, { stream: true });
      }
    };
    const readResponseTls = async (): Promise<number> => {
      let line = await readLineTls();
      let code = parseInt(line.slice(0, 3), 10);
      while (line.slice(3, 4) === '-') { line = await readLineTls(); code = parseInt(line.slice(0, 3), 10); }
      if (!Number.isFinite(code)) throw new Error('SMTP: unparseable reply: ' + line.slice(0, 60));
      return code;
    };
    const tlsWriter = tls.writable.getWriter();
    const sendTls = async (cmd: string, expect: number): Promise<number> => {
      await tlsWriter.write(encoder.encode(cmd + '\r\n'));
      const code = await readResponseTls();
      if (code !== expect) throw new Error('SMTP: ' + cmd.split(' ')[0] + ' got ' + code + ' (expected ' + expect + ')');
      return code;
    };

    await sendTls('EHLO caucasusauto.com', 250);
    await sendTls('AUTH LOGIN', 334);
    await sendTls(btoa(smtpCfg.user), 334);
    await sendTls(btoa(smtpCfg.pass), 235);
    await sendTls('MAIL FROM:<' + from + '>', 250);
    await sendTls('RCPT TO:<' + to + '>', 250);
    await sendTls('DATA', 354);

    const message = [
      'From: JiraPulse <' + from + '>',
      'To: <' + to + '>',
      'Subject: ' + subject,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      ...dotStuff(text).split('\r\n'),
    ].join('\r\n') + '\r\n.';
    await sendTls(message, 250);
    await sendTls('QUIT', 221);
  } finally {
    clearTimeout(guard);
    try { socket.close(); } catch { /* already closed */ }
  }
}
