/* ── minimal Valkey / Redis client (RESP2, zero npm dependencies) ───────
   Just enough of the protocol for the relay's shared store:
     - one pipelined connection per process (replies arrive in order)
     - AUTH (password or ACL user+password) and SELECT on every (re)connect
     - redis:// and rediss:// (TLS) URLs
     - lazy reconnect: a dropped connection rejects the in-flight commands
       and the NEXT command dials again (no unbounded offline queue)
     - per-command deadline: a reply that never arrives destroys the
       socket (pipelined replies cannot be re-associated after a gap)

   URL form: redis[s]://[[user]:password@]host[:port][/db]
   The password may also come from opts.password (preferred: keeps the
   secret out of the URL). */
import * as net from "node:net";
import * as tls from "node:tls";

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> | null };

export class ValkeyError extends Error {}

export type ValkeyOptions = {
  password?: string;
  username?: string;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
};

function encode(args: (string | number)[]): Buffer {
  const parts: Buffer[] = [Buffer.from('*' + args.length + '\r\n')];
  for (const a of args) {
    const b = Buffer.from(String(a), 'utf8');
    parts.push(Buffer.from('$' + b.length + '\r\n'), b, Buffer.from('\r\n'));
  }
  return Buffer.concat(parts);
}

/* parse ONE RESP2 value at `pos`; null = incomplete (wait for more bytes) */
function parse(buf: Buffer, pos: number): { value: any; end: number } | null {
  if (pos >= buf.length) return null;
  const lineEnd = buf.indexOf('\r\n', pos);
  if (lineEnd < 0) return null;
  const type = String.fromCharCode(buf[pos]);
  const line = buf.toString('utf8', pos + 1, lineEnd);
  const next = lineEnd + 2;
  switch (type) {
    case '+': return { value: line, end: next };
    case '-': return { value: new ValkeyError(line), end: next };
    case ':': return { value: Number(line), end: next };
    case '$': {
      const len = Number(line);
      if (len < 0) return { value: null, end: next };
      if (buf.length < next + len + 2) return null;
      return { value: buf.toString('utf8', next, next + len), end: next + len + 2 };
    }
    case '*': {
      const n = Number(line);
      if (n < 0) return { value: null, end: next };
      const out: any[] = [];
      let p = next;
      for (let i = 0; i < n; i++) {
        const r = parse(buf, p);
        if (!r) return null;
        out.push(r.value);
        p = r.end;
      }
      return { value: out, end: p };
    }
    default:
      throw new ValkeyError('protocol error: unexpected reply type ' + JSON.stringify(type));
  }
}

export class Valkey {
  private host: string;
  private port: number;
  private db: number;
  private useTls: boolean;
  private username: string;
  private password: string;
  private connectTimeoutMs: number;
  private commandTimeoutMs: number;
  private sock: net.Socket | null = null;
  private connecting: Promise<net.Socket> | null = null;
  private queue: Pending[] = [];
  private buf: Buffer = Buffer.alloc(0);
  private bulk: { bytes: Buffer; used: number } | null = null;
  private closed = false;

  constructor(url: string, opts: ValkeyOptions = {}) {
    const u = new URL(url);
    if (u.protocol !== 'redis:' && u.protocol !== 'rediss:' && u.protocol !== 'valkey:' && u.protocol !== 'valkeys:') {
      throw new Error('valkey: unsupported URL scheme ' + u.protocol);
    }
    this.useTls = u.protocol === 'rediss:' || u.protocol === 'valkeys:';
    this.host = u.hostname;
    this.port = Number(u.port || 6379);
    this.db = Number((u.pathname || '/').slice(1) || 0);
    this.username = opts.username ?? decodeURIComponent(u.username || '');
    this.password = opts.password ?? decodeURIComponent(u.password || '');
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 5_000;
    this.commandTimeoutMs = opts.commandTimeoutMs ?? 5_000;
  }

  /* host:port/db for logs — never includes credentials */
  describe(): string {
    return (this.useTls ? 'rediss://' : 'redis://') + this.host + ':' + this.port + '/' + this.db;
  }

  private fail(err: Error): void {
    const q = this.queue;
    this.queue = [];
    this.bulk = null;
    this.buf = Buffer.alloc(0);
    const s = this.sock;
    this.sock = null;
    if (s) { try { s.destroy(); } catch { /* already gone */ } }
    for (const p of q) { if (p.timer) clearTimeout(p.timer); p.reject(err); }
  }

  private onData(chunk: Buffer): void {
    // Large RESP bulk strings often span hundreds of TCP chunks. Copy each
    // byte once instead of concatenating the entire prefix on every event.
    if (this.bulk) {
      const { bytes, used } = this.bulk;
      const n = Math.min(chunk.length, bytes.length - used);
      chunk.copy(bytes, used, 0, n);
      this.bulk.used += n;
      if (this.bulk.used < bytes.length) return;
      this.bulk = null;
      this.buf = bytes;
      this.onData(Buffer.alloc(0));
      if (chunk.length > n && this.sock) this.onData(chunk.subarray(n));
      return;
    }
    if (chunk.length) this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    let pos = 0;
    while (pos < this.buf.length) {
      let r: { value: any; end: number } | null;
      try { r = parse(this.buf, pos); } catch (e) { this.fail(e as Error); return; }
      if (!r) break;
      pos = r.end;
      const p = this.queue.shift();
      if (!p) { this.fail(new ValkeyError('protocol error: unsolicited reply')); return; }
      if (p.timer) clearTimeout(p.timer);
      if (r.value instanceof ValkeyError) p.reject(r.value); else p.resolve(r.value);
    }
    this.buf = pos >= this.buf.length ? Buffer.alloc(0) : this.buf.subarray(pos);
    if (this.buf[0] === 36 && !this.bulk) {
      const end = this.buf.indexOf('\r\n');
      if (end > 0) {
        const size = Number(this.buf.toString('ascii', 1, end)) + end + 4;
        if (Number.isSafeInteger(size) && size > this.buf.length && size <= 32 * 1024 * 1024) {
          const bytes = Buffer.allocUnsafe(size);
          this.bulk = { bytes, used: this.buf.copy(bytes) };
          this.buf = Buffer.alloc(0);
        }
      }
    }
  }

  private dial(): Promise<net.Socket> {
    if (this.sock) return Promise.resolve(this.sock);
    if (this.connecting) return this.connecting;
    this.connecting = new Promise<net.Socket>((resolve, reject) => {
      const s: net.Socket = this.useTls
        ? tls.connect({ host: this.host, port: this.port, servername: this.host })
        : net.connect({ host: this.host, port: this.port });
      s.setNoDelay(true);
      s.setKeepAlive(true, 30_000);
      const timer = setTimeout(() => { s.destroy(new Error('valkey: connect timeout to ' + this.describe())); }, this.connectTimeoutMs);
      const ready = this.useTls ? 'secureConnect' : 'connect';
      s.once(ready, async () => {
        clearTimeout(timer);
        this.sock = s;
        s.on('data', (c: Buffer) => this.onData(c));
        try {
          if (this.password) {
            if (this.username) await this.send(['AUTH', this.username, this.password]);
            else await this.send(['AUTH', this.password]);
          }
          if (this.db) await this.send(['SELECT', this.db]);
          resolve(s);
        } catch (e) {
          this.fail(e as Error);
          reject(e);
        }
      });
      s.on('error', (e: Error) => { clearTimeout(timer); if (this.sock === s) this.fail(e); else reject(e); });
      s.on('close', () => { clearTimeout(timer); if (this.sock === s) this.fail(new ValkeyError('valkey: connection closed')); else reject(new ValkeyError('valkey: connection closed')); });
    }).finally(() => { this.connecting = null; });
    return this.connecting;
  }

  /* write on the current socket (used for the AUTH/SELECT handshake too) */
  private send(args: (string | number)[]): Promise<any> {
    const s = this.sock;
    if (!s) return Promise.reject(new ValkeyError('valkey: not connected'));
    return new Promise((resolve, reject) => {
      const p: Pending = { resolve, reject, timer: null };
      p.timer = setTimeout(() => this.fail(new ValkeyError('valkey: command timed out (' + String(args[0]) + ')')), this.commandTimeoutMs);
      this.queue.push(p);
      s.write(encode(args));
    });
  }

  async cmd(...args: (string | number)[]): Promise<any> {
    if (this.closed) throw new ValkeyError('valkey: client closed');
    await this.dial();
    return await this.send(args);
  }

  async close(): Promise<void> {
    this.closed = true;
    const s = this.sock;
    if (!s) return;
    try { await this.send(['QUIT']); } catch { /* ignore */ }
    this.fail(new ValkeyError('valkey: client closed'));
  }
}
