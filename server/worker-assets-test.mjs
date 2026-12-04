// Offline test for the Worker's static-asset Content-Type fix-up
// (src/worker.js). Workers Assets responses arrive without a
// Content-Type header in production; the Worker fills one in from the
// file extension. An SVG <img> is the case that visibly broke (the
// sidebar logo), so it is covered explicitly here.
//
// Run: npm run test:worker

import worker, { contentTypeForPath, withAssetContentType, sessionCookieValue } from '../src/worker.js';

let passed = 0;
let failed = 0;
function check(name, cond) {
  if (cond) { passed += 1; console.log(`ok   ${name}`); }
  else { failed += 1; console.log(`FAIL ${name}`); }
}

// A response with NO content-type, like the assets layer returns.
// (A Blob body keeps undici from inventing a text/plain type.)
function typeless(body = 'x') {
  return new Response(new Blob([body]), { status: 200, headers: { etag: '"abc"', 'cache-control': 'public, max-age=60' } });
}

// ---- contentTypeForPath -------------------------------------------------
check('.svg -> image/svg+xml', contentTypeForPath('/logo.svg') === 'image/svg+xml');
check('.png -> image/png', contentTypeForPath('/favicon-32.png') === 'image/png');
check('.html -> text/html', (contentTypeForPath('/index.html') || '').startsWith('text/html'));
check('/ (directory) -> text/html', (contentTypeForPath('/') || '').startsWith('text/html'));
check('.css -> text/css', (contentTypeForPath('/style.css') || '').startsWith('text/css'));
check('.js -> javascript', (contentTypeForPath('/app.js') || '').includes('javascript'));
check('.woff2 -> font/woff2', contentTypeForPath('/fonts/x.woff2') === 'font/woff2');
check('unknown extension -> null', contentTypeForPath('/file.bin') === null);
check('no extension -> null', contentTypeForPath('/LICENSE') === null);
check('extension is case-insensitive', contentTypeForPath('/LOGO.SVG') === 'image/svg+xml');

// ---- withAssetContentType ----------------------------------------------
{
  const res = withAssetContentType(typeless('<svg/>'), '/logo.svg');
  check('missing type filled for svg', res.headers.get('content-type') === 'image/svg+xml');
  check('other headers preserved', res.headers.get('etag') === '"abc"' && (res.headers.get('cache-control') || '').includes('max-age=60'));
  check('status preserved', res.status === 200);
}
{
  const res = withAssetContentType(typeless('x'), '/file.bin');
  check('unknown extension left typeless', res.headers.get('content-type') === null);
}
{
  const typed = new Response('body', { status: 201, headers: { 'content-type': 'text/custom' } });
  const res = withAssetContentType(typed, '/logo.svg');
  check('existing content-type wins', res.headers.get('content-type') === 'text/custom' && res.status === 201);
}

// ---- end-to-end through the Worker fetch handler ------------------------
// (The password gate is up in these envs, so asset requests carry a
// valid session cookie — see server/worker-auth-test.mjs for the gate
// itself.)
{
  const env = {
    PANEL_PASSWORD: 'test-password',
    ASSETS: {
      async fetch(request) {
        const p = new URL(request.url).pathname;
        if (p === '/logo.svg') return typeless('<svg xmlns="http://www.w3.org/2000/svg"/>');
        if (p === '/favicon-32.png') return typeless('PNG');
        return typeless('<html></html>');
      },
    },
  };
  const cookie = `pv_session=${await sessionCookieValue('test-password')}`;
  const authed = (path) => new Request(`https://panel.example${path}`, { headers: { cookie } });
  const logo = await worker.fetch(authed('/logo.svg'), env);
  check('worker serves /logo.svg as image/svg+xml', logo.headers.get('content-type') === 'image/svg+xml');
  check('worker /logo.svg body intact', (await logo.text()).includes('<svg'));
  const png = await worker.fetch(authed('/favicon-32.png'), env);
  check('worker serves /favicon-32.png as image/png', png.headers.get('content-type') === 'image/png');
  const home = await worker.fetch(authed('/'), env);
  check('worker serves / as text/html', (home.headers.get('content-type') || '').startsWith('text/html'));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
