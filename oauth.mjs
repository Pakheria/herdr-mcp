// Minimal OAuth 2.1 server: PKCE required, owner password gates consent.
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';

const rand = () => randomBytes(32).toString('base64url');
const hash = (t) => createHash('sha256').update(String(t)).digest('base64url');
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
const CODE_TTL = 300_000, ACCESS_TTL = 86_400_000, REFRESH_TTL = 30 * 86_400_000, MAX_DCR = 100;
// Google's only redirect hosts for connected-app MCP OAuth clients.
// This is a security allowlist, not a deployment default: widening it permits open redirects.
const GOOGLE_REDIRECT = /^https:\/\/oauth-redirect(-sandbox|-test)?\.googleusercontent\.com\/[ra]\//;

export const createOAuth = ({ clientId, clientSecret, password, stateFile }) => {
  // Persisted state: DCR clients, access/refresh tokens. Only sha256 hashes of secrets and tokens hit disk.
  let s = {};
  try { s = JSON.parse(readFileSync(stateFile, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const clients = new Map([...Object.entries(s.clients || {}), [clientId, { secretHash: hash(clientSecret) }]]);
  const access = new Map(Object.entries(s.access || {})), refresh = new Map(Object.entries(s.refresh || {}));
  const codes = new Map();
  const save = () => {
    const now = Date.now(), live = (m) => Object.fromEntries([...m].filter(([, v]) => v.exp > now));
    const out = { clients: Object.fromEntries([...clients].filter(([k]) => k !== clientId)), access: live(access), refresh: live(refresh) };
    writeFileSync(stateFile + '.tmp', JSON.stringify(out), { mode: 0o600 });
    renameSync(stateFile + '.tmp', stateFile);
  };
  const json = (res, code, obj, h = {}) => res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...h }).end(JSON.stringify(obj));
  const live = (m, k) => { const v = m.get(k); if (v && v.exp > Date.now()) return v; m.delete(k); return null; };
  const issue = (res, client, r = rand()) => {
    const a = rand();
    access.set(hash(a), { exp: Date.now() + ACCESS_TTL });
    refresh.set(hash(r), { exp: Date.now() + REFRESH_TTL, client }); // same refresh token kept, expiry extended (persistent linking)
    save();
    json(res, 200, { access_token: a, token_type: 'Bearer', expires_in: ACCESS_TTL / 1000, refresh_token: r });
  };

  const authClient = (req, f) => {
    let id = f.get('client_id'), secret = f.get('client_secret');
    const b = /^Basic (.+)$/i.exec(req.headers.authorization || '');
    if (b) {
      const d = Buffer.from(b[1], 'base64').toString(), i = d.indexOf(':');
      id = decodeURIComponent(d.slice(0, i)); secret = decodeURIComponent(d.slice(i + 1));
    }
    const c = id && clients.get(id);
    if (!c) return null;
    if (c.secretHash && !same(hash(secret || ''), c.secretHash)) return null;
    return id;
  };

  const register = (res, raw) => {
    let meta; try { meta = JSON.parse(raw || '{}'); } catch { return json(res, 400, { error: 'invalid_client_metadata' }); }
    const uris = meta.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || !uris.every((u) => typeof u === 'string' && GOOGLE_REDIRECT.test(u))) {
      return json(res, 400, { error: 'invalid_redirect_uri', error_description: 'only oauth-redirect*.googleusercontent.com' });
    }
    if (clients.size > MAX_DCR) return json(res, 503, { error: 'temporarily_unavailable' });
    const id = 'dcr-' + rand(), pub = meta.token_endpoint_auth_method === 'none', secret = pub ? undefined : rand();
    clients.set(id, secret ? { secretHash: hash(secret) } : {});
    save();
    console.log(new Date().toISOString(), 'register', id.slice(0, 12), 'auth=' + (pub ? 'none' : 'secret'), uris.join(','));
    json(res, 201, { client_id: id, ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}), client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: uris, token_endpoint_auth_method: pub ? 'none' : 'client_secret_basic', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] });
  };

  const page = (fields, err) => '<!doctype html><meta name=viewport content="width=device-width"><title>herdr-mcp</title>'
    + '<h3>Allow this client to control herdr?</h3>' + (err ? '<p style=color:red>' + esc(err) + '</p>' : '')
    + '<form method=post action=/authorize>'
    + [...fields].map(([k, v]) => '<input type=hidden name="' + esc(k) + '" value="' + esc(v) + '">').join('')
    + '<input type=password name=password placeholder=Password autofocus> <button>Allow</button></form>';

  const authorize = (req, res, f) => {
    const p = req.method === 'GET' ? new URL(req.url, 'http://x').searchParams : f;
    const redirect = p.get('redirect_uri') || '', client = p.get('client_id') || '';
    console.log(new Date().toISOString(), 'authorize', req.method, 'client=' + client.slice(0, 12), 'redirect_uri=' + redirect, 'scope=' + (p.get('scope') || ''));
    if (!clients.has(client)) return json(res, 400, { error: 'invalid_client' });
    if (!GOOGLE_REDIRECT.test(redirect)) return json(res, 400, { error: 'invalid_request', error_description: 'redirect_uri not allowed' });
    if (p.get('response_type') !== 'code') return json(res, 400, { error: 'unsupported_response_type' });
    if (!p.get('code_challenge') || p.get('code_challenge_method') !== 'S256') return json(res, 400, { error: 'invalid_request', error_description: 'PKCE S256 required' });
    const fields = new URLSearchParams([...p].filter(([k]) => k !== 'password'));
    if (req.method === 'GET') return res.writeHead(200, { 'Content-Type': 'text/html' }).end(page(fields));
    if (!same(p.get('password') || '', password)) return res.writeHead(401, { 'Content-Type': 'text/html' }).end(page(fields, 'Wrong password'));
    const code = rand();
    codes.set(code, { exp: Date.now() + CODE_TTL, redirect, client, challenge: p.get('code_challenge') });
    const ru = new URL(redirect);
    ru.searchParams.set('code', code);
    if (p.get('state')) ru.searchParams.set('state', p.get('state'));
    res.writeHead(302, { Location: ru.toString() }).end();
  };

  const token = (req, res, f) => {
    const client = authClient(req, f);
    console.log(new Date().toISOString(), 'token', f.get('grant_type'), 'client_ok=' + !!client);
    if (!client) return json(res, 401, { error: 'invalid_client' }, { 'WWW-Authenticate': 'Basic' });
    const g = f.get('grant_type');
    if (g === 'authorization_code') {
      const k = f.get('code') || '', c = live(codes, k);
      codes.delete(k);
      if (!c || c.client !== client) return json(res, 400, { error: 'invalid_grant' });
      if (f.has('redirect_uri') && f.get('redirect_uri') !== c.redirect) return json(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
      if (createHash('sha256').update(f.get('code_verifier') || '').digest('base64url') !== c.challenge) return json(res, 400, { error: 'invalid_grant', error_description: 'PKCE failed' });
      return issue(res, client);
    }
    if (g === 'refresh_token') {
      const r = f.get('refresh_token') || '', v = live(refresh, hash(r));
      if (!v || v.client !== client) return json(res, 400, { error: 'invalid_grant' });
      return issue(res, client, r);
    }
    json(res, 400, { error: 'unsupported_grant_type' });
  };

  const route = (req, res, f, origin, path, raw) => {
    if (path.startsWith('/.well-known/oauth-protected-resource')) {
      json(res, 200, { resource: origin + '/mcp', authorization_servers: [origin], bearer_methods_supported: ['header'] }); return true;
    }
    if (path.startsWith('/.well-known/oauth-authorization-server') || path.startsWith('/.well-known/openid-configuration')) {
      json(res, 200, { issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token', registration_endpoint: origin + '/register',
        response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'] });
      return true;
    }
    if (path === '/register' && req.method === 'POST') { register(res, raw); return true; }
    if (path === '/authorize' && (req.method === 'GET' || req.method === 'POST')) { authorize(req, res, f); return true; }
    if (path === '/token' && req.method === 'POST') { token(req, res, f); return true; }
    return false;
  };

  const bearer = (req) => { const t = (/^Bearer (.+)$/i.exec(req.headers.authorization || '') || [])[1]; return !!t && !!live(access, hash(t)); };
  return { route, bearer };
};
