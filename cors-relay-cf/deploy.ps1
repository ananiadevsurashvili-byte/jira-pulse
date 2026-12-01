# Deploy the JiraPulse relay to Cloudflare Workers.
#
# 1) Syncs the four shared relay sources from ../cors-relay/ (single source
#    of truth) into this directory — only blob.ts / email.ts / index.ts /
#    wrangler.jsonc are host-specific.
# 2) Deploys via wrangler.
#
# Prerequisites:
#   - Node/npm on PATH (npx wrangler works; it self-installs on first run)
#   - A Cloudflare account + an API token with "Workers Scripts:Edit" and
#     "Workers KV Storage:Edit", exported as:
#       CLOUDFLARE_API_TOKEN=<token>
#       CLOUDFLARE_ACCOUNT_ID=<account id>
#   - A KV namespace created once:
#       npx wrangler kv namespace create JP_KV
#     ...its id pasted into wrangler.jsonc.
#   - Secrets set once:
#       npx wrangler secret put SMTP_PASS       (Gmail app password, from %USERPROFILE%\.jirapulse\smtp-gmail-apppass.txt)
#     (SMTP_USER / EMAIL_FROM are non-secret vars already in wrangler.jsonc)
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$src = Join-Path $here '..\cors-relay'
foreach ($f in @('shared.ts', 'auth.ts', 'desk.ts', 'relay-source.ts', 'gmail-rest.ts')) {
  Copy-Item (Join-Path $src $f) (Join-Path $here $f) -Force
  Write-Host ("synced " + $f)
}
npx wrangler deploy
