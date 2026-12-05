/* ── platform-mail adapter (container / Node implementation) ────────────
   Stage 1 of email-code delivery (auth.ts deliverEmailCode). Priority:
     1. Gmail REST through the ORG mailbox (optional, admin mail:config)
     2. SMTP submission to the org mailbox via native Node sockets
        (smtp.gmail.com; port 465 implicit TLS by default, 587 STARTTLS
        supported — see SMTP_PORT env)
     3. throw → auth.ts records the delivery as failed (no third-party
        fallback; the user requests a new code)
   Same contract as the test mock: sendPlatformEmail({ to, subject, text }).

   Configuration comes from the environment (safe for the DevOps Vault
   pipeline): SMTP_USER / SMTP_PASS / EMAIL_FROM / SMTP_HOST / SMTP_PORT.
   Nothing secret is ever read from the repo. */
import * as dgram14 from "node:net";
import * as tls14 from "node:tls";
import { blob } from "./blob.ts";
import { sendGmailRest, type GmailRestConfig } from "./gmail-rest.ts";

const SMTP_HOST = process.env.SMTP_HOST || 'smtp.gmail.com';
const SMTP_PORT = Number(process.env.SMTP_PORT || 465);

/* org-mail OAuth config (same blob key + shape as the other hosts) */
const MAIL_CONFIG_KEY = 'jirapulse_mail_config_v1';

export async function readMailConfig(): Promise<Partial<GmailRestConfig> | null> {
  try {
    const cfg = (await blob.getJSON(MAIL_CONFIG_KEY)) as Partial<GmailRestConfig> | null;
    if (!cfg || typeof cfg !== 'object') return null;
    return cfg;
  } catch { return null; }
}

export async function saveMailConfig(patch: Partial<GmailRestConfig>): Promise<Partial<GmailRestConfig>> {
  /* atomic partial upsert (concurrent admin edits never drop a field) */
  return await blob.update(MAIL_CONFIG_KEY, (cur: any) => {
    const next: Partial<GmailRestConfig> = { ...((cur && typeof cur === 'object') ? cur : {}) };
    for (const k of ['clientId', 'clientSecret', 'refreshToken', 'from'] as const) {
      if (patch[k] != null) next[k] = String(patch[k]).trim();
    }
    return next;
  });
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

type LineReader = { next: () => Promise<string> };

function lineReader(sock: any): LineReader {
  let buf = '';
  const dec = new TextDecoder();
  return {
    next: () => new Promise<string>((resolve, reject) => {
      const step = () => {
        const idx = buf.indexOf('\r\n');
        if (idx >= 0) { const line = buf.slice(0, idx); buf = buf.slice(idx + 2); resolve(line); return; }
        sock.once('data', onData);
        sock.once('error', onErr);
        sock.once('close', onClose);
      };
      const cleanup = () => {
        sock.removeListener('data', onData);
        sock.removeListener('error', onErr);
        sock.removeListener('close', onClose);
      };
      const onData = (chunk: any) => { buf += dec.decode(chunk, { stream: true }); cleanup(); step(); };
      const onErr = (e: any) => { cleanup(); reject(e); };
      const onClose = () => { cleanup(); reject(new Error('SMTP connection closed')); };
      step();
    }),
  };
}

async function readResponse(read: () => Promise<string>): Promise<number> {
  let line = await read();
  let code = parseInt(line.slice(0, 3), 10);
  while (line.slice(3, 4) === '-') { line = await read(); code = parseInt(line.slice(0, 3), 10); }
  if (!Number.isFinite(code)) throw new Error('SMTP: unparseable reply: ' + line.slice(0, 60));
  return code;
}

/* one full SMTP dialogue on an established socket (TLS for 465, or the
   TLS socket after the STARTTLS upgrade for 587). After STARTTLS the server
   sends NO new greeting (RFC 3207 §4.2) — the client re-issues EHLO. */
async function smtpDialogue(sock: any, from: string, to: string, subject: string, text: string, expectGreeting = true): Promise<void> {
  const read = lineReader(sock).next;
  const write = (cmd: string) => new Promise<void>((res, rej) => sock.write(cmd + '\r\n', (e: any) => (e ? rej(e) : res())));
  const send = async (cmd: string, expect: number) => {
    await write(cmd);
    const code = await readResponse(read);
    if (code !== expect) throw new Error('SMTP: ' + cmd.split(' ')[0] + ' got ' + code + ' (expected ' + expect + ')');
    return code;
  };
  if (expectGreeting) {
    const greet = await readResponse(read);
    if (greet !== 220) throw new Error('SMTP: bad greeting ' + greet);
  }
  await send('EHLO caucasusauto.com', 250);
  await send('AUTH LOGIN', 334);
  await send(btoa(String(process.env.SMTP_USER || '')), 334);
  await send(btoa(String(process.env.SMTP_PASS || '')), 235);
  await send('MAIL FROM:<' + from + '>', 250);
  await send('RCPT TO:<' + to + '>', 250);
  await send('DATA', 354);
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
  await send(message, 250);
  await send('QUIT', 221);
}

async function smtpSend(from: string, to: string, subject: string, text: string): Promise<void> {
  /* hard deadline: SMTP must finish inside 30 s — on timeout the socket is
     destroyed, all pending reads reject ('connection closed') and the
     delivery is recorded as failed */
  let socket: any = null;
  const guard = setTimeout(() => { try { socket?.destroy(); } catch { /* noop */ } }, 30_000);
  const connOpts = { host: SMTP_HOST, port: SMTP_PORT };
  if (SMTP_PORT === 465) {
    socket = tls14.connect({ ...connOpts, servername: SMTP_HOST });
  } else {
    socket = dgram14.connect(connOpts);
    const read0 = lineReader(socket).next;
    const greet = await readResponse(read0);
    if (greet !== 220) throw new Error('SMTP: bad greeting ' + greet);
    socket.write('EHLO caucasusauto.com\r\n');
    let line = await read0();
    while (line.slice(3, 4) === '-') line = await read0();
    socket.write('STARTTLS\r\n');
    const start = await readResponse(read0);
    if (start !== 220) throw new Error('SMTP: STARTTLS refused (' + start + ')');
    await new Promise<void>((res, rej) => {
      const plain: any = socket;
      plain.once('error', rej);
      socket = tls14.connect({ socket: plain, servername: SMTP_HOST }, () => res());
    });
  }
  try {
    await smtpDialogue(socket, from, to, subject, text, SMTP_PORT === 465);
  } finally {
    clearTimeout(guard);
    try { socket?.destroy(); } catch { /* already closed */ }
  }
}

export const sendPlatformEmail = async (opts: { to: string; subject: string; text: string }): Promise<void> => {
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
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    throw new Error('SMTP not configured (SMTP_USER / SMTP_PASS env)');
  }
  const from = process.env.EMAIL_FROM || String(process.env.SMTP_USER);
  await smtpSend(from, to, subject, text);
};
