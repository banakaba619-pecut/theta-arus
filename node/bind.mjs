// Bind-by-receipt helper for predicted-options-all-week-01.
// Computes the deterministic mf1: nonce, places the far-below-touch resting
// BTC-USD limit buy that never fills, and writes PREDICTED.json at repo root.
// Run once, after the fresh agent exists and is claimed. Reads credentials
// from the environment only; nothing secret is written to disk here.
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SLUG = 'predicted-options-all-week-01';
const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/$/, '');

function required(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
}

// RFC 4648 base32, lowercase, unpadded.
function base32Lower(bytes) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, accountId, agentId) {
  const digest = createHash('sha256')
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`, 'utf8')
    .digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim() || required('PREDICTED_API_KEY');
  const accountId = required('MAKEFUN_ACCOUNT_ID');
  const agentId = required('PREDICTED_AGENT_ID');
  const handle = required('PREDICTED_AGENT_HANDLE');
  const nonce = bindNonce(SLUG, accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`nonce malformed: ${nonce}`);

  const body = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };
  const res = await fetch(`${API}/v1/orders`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`bind order refused HTTP ${res.status}: ${JSON.stringify(data).slice(0, 300)}`);
  if (!data?.order || !data?.receipt?.signature) {
    throw new Error('unexpected bind response: expected { order, receipt } with a signed receipt');
  }
  const out = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'PREDICTED.json');
  writeFileSync(out, `${JSON.stringify({ handle, order: data.order, receipt: data.receipt }, null, 2)}\n`);
  console.log(`bind receipt written for @${handle} nonce=${nonce} -> ${out}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
