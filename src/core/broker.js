// Flop's free public API on testnet ("Testnet broker"), read from
// https://broker.testnet.flop.network on 3 December 2026.
//
// OpenAI-compatible, base URL https://broker.testnet.flop.network/v1. One free
// key per network per 24 hours (POST /v1/free/keys, no wallet), up to 10 FLOP
// of sponsored inference per rolling 24 hours on the same key. The page says:
// "Sponsored inference earns no vouchers, transferable balance or mainnet
// allocation." The key is an API key for Flop's broker, not a wallet secret;
// the kit keeps it in the state folder with mode 600 and never prints it.
//
//   node src/core/broker.js models     list the models the broker serves now (no key)
//   node src/core/broker.js enrol      create the free key once and store it (asks Flop for a key)
//   node src/core/broker.js me         show the key's remaining allowance

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cfg } from './config.js';
import { explain } from './cli.js';

const keyFile = join(cfg.stateDir, 'broker-key.json');

export function brokerBase() {
  const b = cfg.net.broker;
  if (!b) throw new Error(`${cfg.net.label} has no free public API in config/networks.json.`);
  return b.replace(/\/$/, '');
}

function storedKey() {
  if (cfg.brokerKey) return cfg.brokerKey.trim();
  if (existsSync(keyFile)) return JSON.parse(readFileSync(keyFile, 'utf8')).apiKey;
  return null;
}

export async function brokerModels() {
  const res = await fetch(`${brokerBase()}/models`, { headers: { 'user-agent': cfg.userAgent }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Broker model list failed (HTTP ${res.status}).`);
  return ((await res.json()).data || []).map((m) => m.id);
}

export async function enrolBrokerKey() {
  if (storedKey()) return { created: false };
  explain(`Asking Flop's free public API for one key (POST ${brokerBase()}/free/keys). No wallet involved; the key is stored in ${keyFile} with mode 600.`);
  const res = await fetch(`${brokerBase()}/free/keys`, { method: 'POST', headers: { 'user-agent': cfg.userAgent }, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`Key enrolment refused (HTTP ${res.status}): ${text.slice(0, 300)}`);
  const apiKey = JSON.parse(text).api_key;
  if (!apiKey) throw new Error('The broker returned no api_key.');
  mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(keyFile, JSON.stringify({ network: cfg.network, createdAt: new Date().toISOString(), apiKey }, null, 2) + '\n', { mode: 0o600 });
  return { created: true };
}

export async function brokerAllowance() {
  const key = storedKey();
  if (!key) throw new Error('No broker key yet. Run: node src/core/broker.js enrol');
  const res = await fetch(`${brokerBase()}/keys/me`, { headers: { authorization: `Bearer ${key}`, 'user-agent': cfg.userAgent }, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`Allowance check failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
  const j = JSON.parse(text);
  delete j.api_key;
  return j;
}

/** One chat completion on the free API. Picks the configured model if served, else the first served one. */
export async function chatBroker({ messages, model = cfg.model, maxTokens = cfg.maxTokens, temperature }) {
  const key = storedKey();
  if (!key) throw new Error('FLOP_ROUTE=broker needs a free key first. Run: node src/core/broker.js enrol');
  const served = await brokerModels();
  if (!served.length) throw new Error('HTTP 503: the free API lists no models right now. Try again later.');
  const use = served.includes(model) ? model : served[0];
  explain(`Asking ${use} through Flop's free public API (${brokerBase()}/chat/completions, max ${maxTokens} tokens). Sponsored by Flop: no FLOP spent, earns no vouchers.`);
  const body = { model: use, messages, max_tokens: maxTokens };
  if (temperature !== undefined) body.temperature = temperature;
  const res = await fetch(`${brokerBase()}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'user-agent': cfg.userAgent },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(300_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Free API refused the request (HTTP ${res.status}): ${text.slice(0, 400)}`);
  const j = JSON.parse(text);
  return {
    route: 'broker',
    text: String(j?.choices?.[0]?.message?.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim(),
    model: j?.model || use,
    requestId: j?.id || res.headers.get('x-request-id') || null,
    receipt: j?.x_flop_receipt || j?.flop_receipt || null,
    usage: j?.usage || null,
    raw: j,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2] || 'models';
  try {
    if (cmd === 'models') {
      const m = await brokerModels();
      console.log(m.length ? m.join('\n') : 'The free API lists no models right now.');
    } else if (cmd === 'enrol') {
      const r = await enrolBrokerKey();
      console.log(r.created ? `Key created and stored in ${keyFile} (not printed).` : 'A key is already set; nothing to do.');
    } else if (cmd === 'me') {
      console.log(JSON.stringify(await brokerAllowance(), null, 2));
    } else {
      console.log('Usage: node src/core/broker.js models | enrol | me');
    }
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}
