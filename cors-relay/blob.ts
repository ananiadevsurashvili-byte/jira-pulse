/* ── storage adapter (Val Town host shim) ────────────────────────────────
   Every relay module imports `blob` from THIS file, never from the
   platform URL directly. The Cloudflare Workers deployment (cors-relay-cf/)
   ships its own blob.ts with the identical getJSON/setJSON API backed by
   Workers KV; the four relay modules are shared byte-for-byte between the
   two hosts. */
import { blob as platformBlob } from "https://esm.town/v/std/blob";
export const blob = platformBlob;
