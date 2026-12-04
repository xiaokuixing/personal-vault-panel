// Offline test for the Worker password gate (src/worker.js): PANEL_PASSWORD
// login page + session cookie for humans, Bearer API_TOKEN for
// automations, fail-closed 503 when the secret is missing.
//
// Run: npm run test:auth

import worker, { sessionCookieValue } from '../src/worker.js';
import { GUIDE_MD } from '../src/guide.mjs';

let passed = 0;
let failed = 0;
function check(name, cond) {
  if (cond) { passed += 1; console.log(`ok   ${name}`); }
  else { failed += 1; console.log(`FAIL ${name}`); }
}

const PASSWORD = 'correct horse battery';
const TOKEN = 'test-api-token-0123456789abcdef';

function fakeAssets() {
  return {
    async fetch() {
      return new Response(new Blob(['<html>panel</html>']), { status: 200, headers: { etag: '"x"' } });
    },
  };
}
const env = { PANEL_PASSWORD: PASSWORD, API_TOKEN: TOKEN, ASSETS: fakeAssets() };
const B = 'https://panel.example';
const get = (path, headers = {}) => worker.fetch(new Request(B + path, { headers }), env);
const postForm = (path, fields, headers = {}) => worker.fetch(new Request(B + path, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
  body: new URLSearchParams(fields).toString(),
}), env);

// ---- fail closed: PANEL_PASSWORD missing --------------------------------
{
  const bare = { API_TOKEN: TOKEN, ASSETS: fakeAssets() };
  const page = await worker.fetch(new Request(B + '/'), bare);
  check('no secret: page -> 503', page.status === 503);
  const api = await worker.fetch(new Request(B + '/api/health'), bare);
  check('no secret: api -> 503', api.status === 503);
  check('no secret: api error mentions unset password', (await api.text()).includes('面板密码尚未设置'));
  const login = await worker.fetch(new Request(B + '/login'), bare);
  check('no secret: /login -> 503 too', login.status === 503);
}

// ---- API gate -------------------------------------------------------------
{
  const noCred = await get('/api/health');
  check('api without credentials -> 401', noCred.status === 401);
  check('api 401 is JSON error', ((await noCred.json()).error || '').includes('未登录'));
  const wrong = await get('/api/health', { authorization: 'Bearer wrong-token' });
  check('api with wrong bearer -> 401', wrong.status === 401);
  const right = await get('/api/health', { authorization: `Bearer ${TOKEN}` });
  check('api with bearer token -> 200', right.status === 200 && (await right.json()).ok === true);
}

// ---- API gate: MCP_TOKEN (owner's own token) is valid on /api/* too --------
// The MCP tools expose the same data surface as /api/*, so the owner's
// token is accepted at both doors; when the secret is unset it is just
// another wrong token.
{
  const MCP_TOKEN = 'owner-mcp-token-abcdef0123456789';
  const envMcp = { PANEL_PASSWORD: PASSWORD, API_TOKEN: TOKEN, MCP_TOKEN, ASSETS: fakeAssets() };
  const getMcp = (path, headers = {}) => worker.fetch(new Request(B + path, { headers }), envMcp);
  const viaMcp = await getMcp('/api/health', { authorization: `Bearer ${MCP_TOKEN}` });
  check('api with MCP_TOKEN bearer -> 200', viaMcp.status === 200 && (await viaMcp.json()).ok === true);
  const viaApi = await getMcp('/api/health', { authorization: `Bearer ${TOKEN}` });
  check('api with API_TOKEN still works when MCP_TOKEN is set', viaApi.status === 200);
  const wrong = await getMcp('/api/health', { authorization: 'Bearer neither-token' });
  check('api with wrong bearer still 401 when MCP_TOKEN is set', wrong.status === 401);
  const notSet = await get('/api/health', { authorization: `Bearer ${MCP_TOKEN}` });
  check('MCP_TOKEN value rejected when the secret is unset', notSet.status === 401);
}

// ---- page gate --------------------------------------------------------------
{
  const home = await get('/');
  check('page without cookie -> 302', home.status === 302);
  check('redirect target is /login', home.headers.get('location') === '/login');
  const forged = await get('/', { cookie: `pv_session=${'0'.repeat(64)}` });
  check('page with forged cookie -> 302', forged.status === 302 && forged.headers.get('location') === '/login');
  const login = await get('/login');
  check('GET /login -> 200', login.status === 200);
  const html = await login.text();
  check('login page has a password field', html.includes('type="password"') && html.includes('name="password"'));
}

// ---- login flow -------------------------------------------------------------
{
  const bad = await postForm('/login', { password: 'wrong' });
  check('login with wrong password -> 401', bad.status === 401);
  check('wrong password shows 密码不对', (await bad.text()).includes('密码不对'));
  check('wrong password sets no session cookie', !(bad.headers.get('set-cookie') || '').includes('pv_session=') || (bad.headers.get('set-cookie') || '').includes('pv_session=;'));

  const good = await postForm('/login', { password: PASSWORD });
  check('login with right password -> 302 to /', good.status === 302 && good.headers.get('location') === '/');
  const setCookie = good.headers.get('set-cookie') || '';
  const expected = await sessionCookieValue(PASSWORD);
  check('session cookie value is the HMAC', setCookie.includes(`pv_session=${expected}`));
  check('session cookie is HttpOnly', setCookie.includes('HttpOnly'));
  check('session cookie is Secure', setCookie.includes('Secure'));
  check('session cookie is SameSite=Lax', setCookie.includes('SameSite=Lax'));
  check('session cookie lasts 30 days', setCookie.includes('Max-Age=2592000'));

  const cookie = `pv_session=${expected}`;
  const home = await get('/', { cookie });
  check('page with session cookie -> 200', home.status === 200 && (await home.text()).includes('panel'));
  const api = await get('/api/health', { cookie });
  check('api with session cookie -> 200', api.status === 200);
  const loginAgain = await get('/login', { cookie });
  check('GET /login while logged in -> 302 to /', loginAgain.status === 302 && loginAgain.headers.get('location') === '/');

  const logout = await worker.fetch(new Request(B + '/logout', { method: 'POST', headers: { cookie } }), env);
  check('POST /logout -> 302 to /login', logout.status === 302 && logout.headers.get('location') === '/login');
  check('logout clears the cookie', (logout.headers.get('set-cookie') || '').includes('Max-Age=0'));
}

// ---- /api/guide: same gate as every /api/*, serves the guide text ---------
{
  const noCred = await get('/api/guide');
  check('/api/guide without credentials -> 401', noCred.status === 401);
  const withToken = await get('/api/guide', { authorization: `Bearer ${TOKEN}` });
  check('/api/guide with bearer token -> 200', withToken.status === 200);
  const guideBody = await withToken.json();
  check('/api/guide returns exactly the canonical guide text',
    guideBody.guide === GUIDE_MD && guideBody.guide.includes('仓库写入规范'));
  const cookie = `pv_session=${await sessionCookieValue(PASSWORD)}`;
  const withCookie = await get('/api/guide', { cookie });
  check('/api/guide with session cookie -> 200 (panel settings page reads it this way)', withCookie.status === 200);
}

// ---- password compare trims both sides --------------------------------------
{
  const padded = await postForm('/login', { password: `  ${PASSWORD}  ` });
  check('login trims surrounding spaces', padded.status === 302 && padded.headers.get('location') === '/');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
