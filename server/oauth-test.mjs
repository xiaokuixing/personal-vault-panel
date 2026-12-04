// Offline test for the OAuth 2.1 authorization server (src/oauth.mjs,
// wired in src/worker.js): discovery metadata, dynamic client
// registration, the authorize login + consent pages, PKCE code exchange,
// access-token use on /mcp, refresh rotation + reuse rejection, forged /
// expired token rejection, and fail-closed behaviour.
//
// Run: npm run test:oauth

import worker, { sessionCookieValue } from '../src/worker.js';
import { mintAccessToken } from '../src/oauth.mjs';

let passed = 0;
let failed = 0;
function check(name, cond) {
  if (cond) { passed += 1; console.log(`ok   ${name}`); }
  else { failed += 1; console.log(`FAIL ${name}`); }
}

const PASSWORD = 'correct horse battery';
const TOKEN = 'test-api-token-0123456789abcdef';
const B = 'https://panel.example';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

function fakeAssets() {
  return {
    async fetch() {
      return new Response(new Blob(['<html>panel</html>']), { status: 200, headers: { etag: '"x"' } });
    },
  };
}
const env = { PANEL_PASSWORD: PASSWORD, API_TOKEN: TOKEN, ASSETS: fakeAssets() };

const get = (path, headers = {}) => worker.fetch(new Request(B + path, { method: 'GET', headers }), env);
const postJson = (path, obj) => worker.fetch(new Request(B + path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj),
}), env);
const postForm = (path, fields, headers = {}) => worker.fetch(new Request(B + path, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
  body: new URLSearchParams(fields).toString(),
}), env);

// PKCE pair (RFC 7636 test-style verifier).
const VERIFIER = 'oauth-test-verifier-0123456789-abcdefghijklmnopqrstuvwxyz';
const CHALLENGE = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(VERIFIER)))
  .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// ---- fail closed -------------------------------------------------------------
{
  const bare = { API_TOKEN: TOKEN, ASSETS: fakeAssets() };
  const meta = await worker.fetch(new Request(B + '/.well-known/oauth-authorization-server'), bare);
  check('no PANEL_PASSWORD: AS metadata -> 503', meta.status === 503);
  const auth = await worker.fetch(new Request(B + '/oauth/authorize'), bare);
  check('no PANEL_PASSWORD: /oauth/authorize -> 503', auth.status === 503);
  const reg = await worker.fetch(new Request(B + '/oauth/register', { method: 'POST', body: '{}' }), bare);
  check('no PANEL_PASSWORD: /oauth/register -> 503', reg.status === 503);
}

// ---- discovery metadata ---------------------------------------------------------
{
  const asRes = await get('/.well-known/oauth-authorization-server');
  check('AS metadata -> 200', asRes.status === 200);
  const as = await asRes.json();
  check('AS metadata issuer is the origin', as.issuer === B);
  check('AS metadata endpoints', as.authorization_endpoint === `${B}/oauth/authorize`
    && as.token_endpoint === `${B}/oauth/token` && as.registration_endpoint === `${B}/oauth/register`);
  check('AS metadata: code + S256 only', as.response_types_supported.join() === 'code'
    && as.code_challenge_methods_supported.join() === 'S256');

  const prRes = await get('/.well-known/oauth-protected-resource');
  check('PR metadata -> 200', prRes.status === 200);
  const pr = await prRes.json();
  check('PR metadata resource is /mcp', pr.resource === `${B}/mcp`);
  check('PR metadata points at this AS', Array.isArray(pr.authorization_servers) && pr.authorization_servers[0] === B);

  const prPath = await (await get('/.well-known/oauth-protected-resource/mcp')).json();
  check('PR metadata also served at the /mcp-suffixed path', prPath.resource === `${B}/mcp`);
}

// ---- /mcp 401 advertises the resource metadata -----------------------------------
{
  const res = await worker.fetch(new Request(B + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  }), env);
  check('/mcp without auth -> 401', res.status === 401);
  const wa = res.headers.get('www-authenticate') || '';
  check('401 carries WWW-Authenticate resource_metadata', wa.includes(`resource_metadata="${B}/.well-known/oauth-protected-resource"`));
}

// ---- registration ------------------------------------------------------------------
let clientId;
{
  const bad = await postJson('/oauth/register', { redirect_uris: ['javascript:alert(1)'] });
  check('register with non-https redirect -> 400', bad.status === 400);
  const bad2 = await postJson('/oauth/register', { redirect_uris: [] });
  check('register with empty redirect_uris -> 400', bad2.status === 400);
  const ok = await postJson('/oauth/register', { client_name: 'Claude (test)', redirect_uris: [REDIRECT], grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none' });
  check('register -> 201', ok.status === 201);
  const body = await ok.json();
  clientId = body.client_id;
  check('register returns client_id', typeof clientId === 'string' && clientId.length > 0);
  check('register echoes redirect_uris', body.redirect_uris.join() === REDIRECT);
  check('register is a public client (no secret)', body.token_endpoint_auth_method === 'none' && !('client_secret' in body));
}

// ---- authorize: validation ---------------------------------------------------------
const authParams = () => ({
  response_type: 'code', client_id: clientId, redirect_uri: REDIRECT,
  code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 'state-xyz', scope: 'vault',
});
const authQuery = (over = {}) => `/oauth/authorize?${new URLSearchParams({ ...authParams(), ...over })}`;
{
  const evil = await get(authQuery({ redirect_uri: 'https://evil.example/cb' }));
  check('authorize with unregistered redirect_uri -> 400 (no redirect)', evil.status === 400);

  const plain = await get(authQuery({ code_challenge_method: 'plain' }));
  check('authorize with plain PKCE -> redirect error', plain.status === 302
    && (plain.headers.get('location') || '').includes('error=invalid_request'));

  const login = await get(authQuery());
  check('authorize without session -> 200 login page', login.status === 200);
  const loginHtml = await login.text();
  check('login page has one password field', loginHtml.includes('name="password"') && loginHtml.includes('面板密码'));
  check('login page names the client', loginHtml.includes('Claude (test)'));

  const session = await sessionCookieValue(PASSWORD);
  const consent = await get(authQuery(), { cookie: `pv_session=${session}` });
  check('authorize with panel session -> consent page directly', consent.status === 200
    && (await consent.text()).includes('同意'));
}

// ---- authorize: password + consent -> code ------------------------------------------
async function runAuthorizeFlow(password) {
  // POST the login form; on success this returns the consent page + cookie.
  const loginRes = await postForm('/oauth/authorize', { ...authParams(), password });
  if (loginRes.status !== 200) return { loginRes };
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  const consentRes = await postForm('/oauth/authorize', { ...authParams(), approve: '1' }, { cookie });
  return { loginRes, consentRes, cookie };
}
let code1;
{
  const wrong = await runAuthorizeFlow('not the password');
  check('authorize with wrong password -> 401', wrong.loginRes.status === 401);
  check('wrong password page says 密码不对', (await wrong.loginRes.text()).includes('密码不对'));

  const flow = await runAuthorizeFlow(PASSWORD);
  check('authorize with right password -> consent page', flow.loginRes.status === 200
    && (await flow.loginRes.clone().text()).includes('同意接入'));
  check('login success sets the panel session cookie', (flow.cookie || '').startsWith('pv_session='));
  check('consent approve -> 302', flow.consentRes.status === 302);
  const loc = flow.consentRes.headers.get('location') || '';
  check('consent redirect goes to the registered redirect_uri', loc.startsWith(REDIRECT));
  const back = new URL(loc);
  code1 = back.searchParams.get('code');
  check('redirect carries code + state', !!code1 && back.searchParams.get('state') === 'state-xyz');

  // Deny path: fresh flow, approve=0.
  const denyLogin = await postForm('/oauth/authorize', { ...authParams(), password: PASSWORD });
  const denyCookie = (denyLogin.headers.get('set-cookie') || '').split(';')[0];
  const deny = await postForm('/oauth/authorize', { ...authParams(), approve: '0' }, { cookie: denyCookie });
  const denyLoc = deny.headers.get('location') || '';
  check('consent deny -> redirect error=access_denied', deny.status === 302 && denyLoc.includes('error=access_denied'));
}

// ---- token exchange: PKCE enforcement + code single-use ------------------------------
const exchange = (fields) => postForm('/oauth/token', { grant_type: 'authorization_code', client_id: clientId, redirect_uri: REDIRECT, ...fields });
let access1; let refresh1;
{
  const wrongVerifier = await exchange({ code: code1, code_verifier: 'wrong-verifier-wrong-verifier-wrong-0000' });
  check('token exchange with wrong verifier -> 400', wrongVerifier.status === 400);
  check('wrong verifier -> invalid_grant', (await wrongVerifier.json()).error === 'invalid_grant');

  const reused = await exchange({ code: code1, code_verifier: VERIFIER });
  check('code is consumed even by a failed exchange -> second try invalid_grant', reused.status === 400
    && (await reused.json()).error === 'invalid_grant');

  // Fresh code for the success path.
  const flow = await runAuthorizeFlow(PASSWORD);
  const code2 = new URL(flow.consentRes.headers.get('location')).searchParams.get('code');
  const okRes = await exchange({ code: code2, code_verifier: VERIFIER });
  check('token exchange with right verifier -> 200', okRes.status === 200);
  const tokens = await okRes.json();
  access1 = tokens.access_token; refresh1 = tokens.refresh_token;
  check('token response shape', tokens.token_type === 'Bearer' && tokens.expires_in === 3600 && !!access1 && !!refresh1);
  check('token response is no-store', (okRes.headers.get('cache-control') || '').includes('no-store'));

  const badGrant = await postForm('/oauth/token', { grant_type: 'password' });
  check('unsupported grant_type -> 400', badGrant.status === 400
    && (await badGrant.json()).error === 'unsupported_grant_type');
}

// ---- access token on /mcp ---------------------------------------------------------------
const mcpCall = (token) => worker.fetch(new Request(B + '/mcp', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'vault_stats', arguments: {} } }),
}), env);
{
  const okRes = await mcpCall(access1);
  check('OAuth access token: /mcp tools/call -> 200', okRes.status === 200);
  const body = await okRes.json();
  check('OAuth access token: vault_stats isError=false', body.result.isError === false);
  check('vault_stats shows the account totals object', typeof JSON.parse(body.result.content[0].text).totals === 'object');

  const forged = await mcpCall(`${access1.slice(0, -2)}xx`);
  check('forged access token -> 401', forged.status === 401);

  // A structurally valid, correctly signed token whose exp is in the
  // past (built independently here, following the documented format).
  const b64u = (bytes) => Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey('raw', enc.encode(PASSWORD), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const derived = await crypto.subtle.sign('HMAC', baseKey, enc.encode('personal-vault-oauth-signkey-v1'));
  const signKey = await crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const pastBody = `pv1.${b64u(enc.encode(JSON.stringify({ v: 1, client_id: clientId, scope: 'vault', iat: 1000, exp: 2000 })))}`;
  const pastSig = await crypto.subtle.sign('HMAC', signKey, enc.encode(pastBody));
  check('expired access token -> 401', (await mcpCall(`${pastBody}.${b64u(pastSig)}`)).status === 401);

  const wrongKey = await mintAccessToken({ PANEL_PASSWORD: 'some other password' }, clientId);
  check('token signed under another password -> 401', (await mcpCall(wrongKey)).status === 401);
  const fresh = await mintAccessToken({ PANEL_PASSWORD: PASSWORD }, clientId);
  check('freshly minted token for this password works', (await mcpCall(fresh)).status === 200);
}

// ---- refresh rotation ----------------------------------------------------------------------
let refresh2;
{
  const res = await postForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: refresh1, client_id: clientId });
  check('refresh -> 200', res.status === 200);
  const body = await res.json();
  refresh2 = body.refresh_token;
  check('refresh rotates: new refresh token differs', !!refresh2 && refresh2 !== refresh1);
  check('refresh issues a working access token', (await mcpCall(body.access_token)).status === 200);

  const reuse = await postForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: refresh1, client_id: clientId });
  check('reusing the rotated-out refresh token -> 400 invalid_grant', reuse.status === 400
    && (await reuse.json()).error === 'invalid_grant');

  const familyKilled = await postForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: refresh2, client_id: clientId });
  check('reuse revokes the family: the newer refresh token is dead too', familyKilled.status === 400);

  const unknown = await postForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: 'pvr_doesnotexist', client_id: clientId });
  check('unknown refresh token -> 400 invalid_grant', unknown.status === 400
    && (await unknown.json()).error === 'invalid_grant');
}

// ---- password rotation kills OAuth credentials ----------------------------------------------
{
  // Full flow under PASSWORD, then the same credentials against an env
  // whose PANEL_PASSWORD differs (the rotation scenario).
  const flow = await runAuthorizeFlow(PASSWORD);
  const code = new URL(flow.consentRes.headers.get('location')).searchParams.get('code');
  const tokens = await (await exchange({ code, code_verifier: VERIFIER })).json();
  const rotatedEnv = { PANEL_PASSWORD: 'a brand new password', API_TOKEN: TOKEN, ASSETS: fakeAssets() };
  const stale = await worker.fetch(new Request(B + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  }), rotatedEnv);
  check('after password rotation the old access token -> 401', stale.status === 401);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
