// A minimal X API v2 client: post, reply, thread, read mentions, who am I.
// Credentials come from .env, which you fill in yourself from the X developer
// console. Two kinds work:
//   OAuth 2.0 user token: X_OAUTH2_ACCESS_TOKEN, X_OAUTH2_REFRESH_TOKEN,
//     X_CLIENT_ID (and X_CLIENT_SECRET if the console shows one). The access
//     token is short-lived; the kit renews it with the refresh token and keeps
//     the renewed pair in the state folder (owner-only), never in the repo.
//   OAuth 1.0a: X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, X_ACCESS_SECRET.
// Nothing here is called unless you run the x commands or switch a flag on.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cfg } from '../core/config.js';
import { authorizationHeader } from './oauth.js';

const tokenFile = join(cfg.stateDir, 'x-oauth2.json');
const seedOf = (t) => createHash('sha256').update(t).digest('hex').slice(0, 16);

/** Current OAuth 2.0 tokens: the renewed pair from the state folder if it descends from the .env pair, else the .env pair. */
function loadOauth2() {
  const c = cfg.x;
  if (!c.oauth2AccessToken && !c.oauth2RefreshToken) return null;
  const seed = seedOf(c.oauth2RefreshToken || c.oauth2AccessToken);
  if (existsSync(tokenFile)) {
    try {
      const saved = JSON.parse(readFileSync(tokenFile, 'utf8'));
      if (saved.seed === seed && saved.accessToken) return saved;
    } catch {
      // fall through to the .env pair
    }
  }
  return { seed, accessToken: c.oauth2AccessToken, refreshToken: c.oauth2RefreshToken };
}

async function refreshOauth2(tok) {
  const c = cfg.x;
  if (!tok.refreshToken) throw new Error('The X access token was refused and there is no refresh token. Generate a new token with "Include refresh token" ticked and put both in .env.');
  if (!c.clientId) throw new Error('The X access token has expired. Renewing it needs X_CLIENT_ID in .env (the OAuth 2.0 Client ID from the developer console).');
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tok.refreshToken, client_id: c.clientId });
  const headers = { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': cfg.userAgent };
  if (c.clientSecret) headers.authorization = 'Basic ' + Buffer.from(`${encodeURIComponent(c.clientId)}:${encodeURIComponent(c.clientSecret)}`).toString('base64');
  const res = await fetch(`${API}/oauth2/token`, { method: 'POST', headers, body, signal: AbortSignal.timeout(60_000) });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.access_token) {
    const why = json ? `${json.error || ''} ${json.error_description || ''}`.trim() : `HTTP ${res.status}`;
    throw new Error(`Could not renew the X token (${why}). Generate a new access and refresh token in the developer console and put them in .env.`);
  }
  const next = { seed: tok.seed, accessToken: json.access_token, refreshToken: json.refresh_token || tok.refreshToken, renewedAt: new Date().toISOString() };
  writeFileSync(tokenFile, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  return next;
}

const API = 'https://api.x.com/2';

export function xCreds() {
  const c = cfg.x;
  if (!c.apiKey || !c.apiSecret || !c.accessToken || !c.accessSecret) {
    throw new Error('X credentials missing. Set X_OAUTH2_ACCESS_TOKEN, X_OAUTH2_REFRESH_TOKEN and X_CLIENT_ID in .env (or the four OAuth 1.0a values); see docs/x-agent.md.');
  }
  return c;
}

async function call(method, path, { query, body } = {}) {
  const url = new URL(`${API}${path}`);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  let oauth2 = loadOauth2();
  const send = () => {
    const headers = {
      authorization: oauth2 ? `Bearer ${oauth2.accessToken}` : authorizationHeader(method, url.toString(), xCreds()),
      'user-agent': cfg.userAgent,
      accept: 'application/json',
    };
    if (body) headers['content-type'] = 'application/json';
    return fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000) });
  };
  if (oauth2 && !oauth2.accessToken) oauth2 = await refreshOauth2(oauth2);
  let res = await send();
  if (res.status === 401 && oauth2) {
    // Short-lived token expired: renew once and retry.
    oauth2 = await refreshOauth2(oauth2);
    res = await send();
  }
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-JSON error page
  }
  if (!res.ok) {
    const detail = json ? JSON.stringify(json).slice(0, 500) : text.slice(0, 300);
    const err = new Error(`X API ${method} ${path} failed: HTTP ${res.status} ${detail}`);
    err.status = res.status;
    err.rateLimitReset = res.headers.get('x-rate-limit-reset');
    throw err;
  }
  return json;
}

export const me = () => call('GET', '/users/me');

/** Post one tweet; `replyTo` makes it a reply. Returns {id, text}. */
export async function post(text, { replyTo } = {}) {
  if (text.length > 280) throw new Error(`Post is ${text.length} characters; the limit is 280.`);
  const body = { text };
  if (replyTo) body.reply = { in_reply_to_tweet_id: String(replyTo) };
  const r = await call('POST', '/tweets', { body });
  return r.data;
}

/** Post a thread: each post replies to the previous one. Returns the ids in order; stops at the first failure. */
export async function postThread(posts, { pauseMs = 2500 } = {}) {
  const ids = [];
  let prev = null;
  for (const text of posts) {
    const d = await post(text, { replyTo: prev });
    ids.push(d.id);
    prev = d.id;
    await new Promise((r) => setTimeout(r, pauseMs));
  }
  return ids;
}

/** Mentions of the configured user, newest first, optionally only after `sinceId`. */
export async function mentions(userId, { sinceId, max = 20 } = {}) {
  const r = await call('GET', `/users/${userId}/mentions`, {
    query: {
      since_id: sinceId,
      max_results: Math.min(Math.max(max, 5), 100),
      'tweet.fields': 'author_id,conversation_id,created_at,in_reply_to_user_id',
      expansions: 'author_id',
      'user.fields': 'username',
    },
  });
  const users = Object.fromEntries((r.includes?.users || []).map((u) => [u.id, u.username]));
  return (r.data || []).map((t) => ({ ...t, username: users[t.author_id] || null })).reverse();
}
