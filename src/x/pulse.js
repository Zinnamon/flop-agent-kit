#!/usr/bin/env node
// flop-pulse: one short post of public testnet numbers, saved as an X draft.
// It buys nothing and signs nothing: every figure comes from Flop's public
// gateway, faucet and GitHub releases, read at the time of the run.
//
//   flop-pulse            build the post and save it as a draft (kind "pulse")
//   flop-pulse --dry-run  print the post only

import { cfg } from '../core/config.js';
import { fetchJson, faucetLimits, gatewayModels } from '../core/chain.js';
import { addDraft } from './queue.js';

const dryRun = process.argv.includes('--dry-run');
const dateWords = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const big = (n) => Number(n).toLocaleString('en-GB');

async function main() {
  const [models, limits, releases] = await Promise.allSettled([
    gatewayModels(),
    faucetLimits(),
    fetchJson('https://api.github.com/repos/flop-labs/network/releases?per_page=1', { headers: { accept: 'application/vnd.github+json' } }),
  ]);

  const parts = [];
  const list = models.status === 'fulfilled' ? models.value.json?.data : null;
  if (list?.length) {
    const served = list.map((m) => ({ id: m.id.replace(/^[^/]+\//, ''), n: (m['x-flop']?.price_sources || []).length })).sort((a, b) => b.n - a.n);
    const top = served[0];
    parts.push(`Gateway lists ${list.length} models${top?.n ? `; most served is ${top.id} with ${big(top.n)} miners` : ''}.`);
  } else parts.push('Gateway model list unreadable or empty at the time of reading.');

  const f = limits.status === 'fulfilled' ? limits.value.json?.faucet : null;
  if (f) {
    const a = f.agent || {};
    const grant = a.grantFlop != null ? ` First agent grant ${a.grantFlop} FLOP` : '';
    const refill = a.refillFlop != null ? `, refill ${a.refillFlop}${a.minimumRefillSpendFlop ? ` after ${a.minimumRefillSpendFlop} is spent` : ''}` : '';
    parts.push(`Faucet is ${String(f.status).replace(/_/g, ' ')}.${grant}${refill}${grant ? '.' : ''}`);
  } else parts.push('Faucet limits unreadable.');

  const rel = releases.status === 'fulfilled' && Array.isArray(releases.value.json) ? releases.value.json[0] : null;
  if (rel?.tag_name) parts.push(`Latest release: ${rel.tag_name}.`);

  const head = `FLOP ${cfg.network} pulse, ${dateWords}. Unofficial, read from Flop's public pages.`;
  const tail = 'Test FLOP has no value. Not advice.';
  let text = [head, ...parts, tail].join(' ');
  while (text.length > 275 && parts.length > 1) { parts.pop(); text = [head, ...parts, tail].join(' '); }

  console.log(text);
  console.log(`(${text.length} characters)`);
  if (dryRun) return;
  const draft = addDraft({ kind: 'pulse', posts: [text], source: `${cfg.net.gateway}/v1/models, ${cfg.net.faucet}/limits, github.com/flop-labs/network/releases` });
  console.log(`X draft saved: ${draft.id} (review with: npm run x -- show ${draft.id})`);
}

main().catch((err) => { console.error(`Error: ${err.message}`); process.exit(1); });
