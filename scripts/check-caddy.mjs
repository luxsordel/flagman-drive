// Runs the stand's Caddyfile in the Caddy image the stand is built from, with a stub in place of
// the API, and checks what reaches the logs and the response headers. Docker must be running.
// Run from anywhere: `node scripts/check-caddy.mjs`.
//
// STAND_DOMAIN=localhost makes every site a *.localhost name, which Caddy serves with its own local
// CA instead of ACME, so the real config runs unchanged and nothing reaches Let's Encrypt.
// Docker is spawned directly with argument arrays: no shell, so it behaves the same from PowerShell
// and Git Bash, and Git Bash cannot rewrite the container paths.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('..', import.meta.url);
const caddyfile = fileURLToPath(new URL('infra/stand/web/Caddyfile', root));
const dockerfile = readFileSync(new URL('infra/stand/web/Dockerfile', root), 'utf8');
const image = /^FROM (caddy:\S+)/m.exec(dockerfile)?.[1];
if (image === undefined) fail('No `FROM caddy:<tag>` line in infra/stand/web/Dockerfile');

const name = `check-caddy-${process.pid}`;
const edge = `${name}-edge`;
const upstream = `${name}-upstream`;
// Values of the parameters the stand really sees: a client search, a card binding session and the
// signature of a link to a document photo. Any trace of the marker in a log line is a leak.
const marker = `leak${randomBytes(6).toString('hex')}`;
const query = ['search', 'session', 'X-Amz-Signature', 'code', 'token', 'cursor', 'user_id']
  .map((key) => `${key}=${marker}`)
  .join('&');

// The s3 stub closes the connection for one path, and a missing asset triggers a 404. Caddy writes
// those error responses itself, and they must carry the same headers as any other answer.
const pageCsp = "frame-ancestors 'none'";
// The API's answers carry personal data; the edge must pass its no-store on untouched, and its own
// error answers are not cached either (#220).
const noStore = 'no-store';
// index.html and the root files keep their names across releases, so the browser asks every time.
const page = 'no-cache';
const asset = 'public, max-age=31536000, immutable';
const cases = [
  { host: 'api.localhost', path: '/health', status: 200, cache: noStore },
  { host: 'api.localhost', path: '/rentals/current', status: 200, cache: noStore },
  { host: 'admin.localhost', path: '/admin/clients', status: 200, cache: noStore },
  { host: 'admin.localhost', path: '/admin/rentals', status: 200, cache: noStore },
  { host: 'admin.localhost', path: '/admin/support/fines', status: 200, cache: noStore },
  { host: 'admin.localhost', path: '/clients', status: 200, csp: pageCsp, cache: page },
  { host: 'admin.localhost', path: '/assets/index-abc123.js', status: 200, cache: asset },
  // Not index.html, and not with the asset's cache: either would stay a year under its name.
  { host: 'admin.localhost', path: '/assets/index-gone.js', status: 404, cache: noStore },
  // s3 serves only re-encoded photos, which need nothing from a CSP: it denies everything.
  {
    host: 's3.localhost',
    path: '/documents/photo.jpg',
    status: 200,
    csp: "default-src 'none'; frame-ancestors 'none'",
    exactCsp: true,
  },
  {
    host: 's3.localhost',
    path: '/documents/unavailable.jpg',
    status: 502,
    csp: "default-src 'none'; frame-ancestors 'none'",
    exactCsp: true,
    cache: noStore,
  },
  { host: 'app.localhost', path: '/cards/bind', status: 200, csp: pageCsp, cache: page },
  // A 200 can be the SPA fallback. Check the method and path seen by the API itself.
  ...[
    ['GET', '/me'],
    ['PATCH', '/me'],
    ['GET', '/payment-cards'],
    ['POST', '/rentals'],
    ['GET', '/me/notification-preferences'],
    ['POST', '/payment-cards/bindings'],
    // The test provider returns a page on the same origin; its form is outside OpenAPI.
    ['GET', '/fake-provider/cards'],
    ['POST', '/fake-provider/cards'],
    ['GET', '/rentals/current'],
    ['GET', '/kyc/application'],
    ['POST', '/kyc/application/submit'],
    ['GET', '/kyc/documents/selfie_with_license/url'],
    ['GET', '/support/incidents'],
    ['POST', '/support/incidents/48623e0c-ec8b-468a-8643-c8cb2ab5cf0a/photos'],
    ['GET', '/support/messages'],
    ['POST', '/support/messages/photos'],
    ['GET', '/support/unread'],
    ['GET', '/support/fines'],
    ['POST', '/support/fines/78646def-219d-4256-9438-99ac59be2e23/pay'],
  ].map(([method, path]) => ({ host: 'app.localhost', method, path, status: 200, cache: noStore })),
  ...[
    '/kyc/',
    '/kyc/upload',
    '/support/incident',
    '/menu',
    '/payment-cards-extra',
    '/rentals-old',
    '/fake-provider/cards/extra',
    '/fake-provider/cards-old',
    '/payments/webhooks/fake',
    '/kyc/application-old',
    '/support/messages-old',
    '/admin/clients',
    '/staff/auth',
  ].map((path) => ({ host: 'app.localhost', path, status: 200, csp: pageCsp, cache: page })),
  { host: 'app.localhost', path: '/maplibre-gl-worker.mjs', status: 200, cache: page },
  {
    host: 'app.localhost',
    path: '/_expo/static/js/web/entry-abc123.js',
    status: 200,
    cache: asset,
  },
];

// Stand-ins for the admin and app builds (infra/stand/web/Dockerfile): an index.html, a hashed
// asset where each bundler puts it, and the map worker the app copies to its root.
const builds = mkdtempSync(join(tmpdir(), 'check-caddy-'));
const buildFiles = {
  'admin/index.html': '<!doctype html>',
  'admin/assets/index-abc123.js': '',
  'app/index.html': '<!doctype html>',
  'app/maplibre-gl-worker.mjs': '',
  'app/_expo/static/js/web/entry-abc123.js': '',
};

// Body-size checks: the API's photo limit is 10 MiB (core/photos.py), so a 10 MiB POST must reach
// the upstream (status 200 from the stub). One byte over the Caddy ceiling (12 MiB + 1) must be
// rejected at the edge before it hits the upstream (status 413).
const bodyCases = [
  { size: 10 * 1024 * 1024, status: 200 },
  { size: 12582912 + 1, status: 413 },
];

function docker(args, { check = true } = {}) {
  const result = spawnSync('docker', args, { encoding: 'utf8' });
  if (result.error !== undefined) fail(`Cannot run docker: ${result.error.message}`);
  if (check && result.status !== 0) {
    fail(`docker ${args.join(' ')} failed:\n${result.stderr}`);
  }
  return result;
}

function fail(message) {
  console.error(`FAIL  ${message}`);
  process.exitCode = 1;
  throw new Error(message);
}

function req(port, ca, host, path, { method = 'GET', body, etag } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { host };
    if (body !== undefined) headers['content-length'] = String(Buffer.byteLength(body));
    if (typeof body === 'string') headers['content-type'] = 'application/x-www-form-urlencoded';
    if (etag !== undefined) headers['if-none-match'] = etag;
    const r = request(
      { method, host: '127.0.0.1', port, path, servername: host, headers, ca, timeout: 10000 },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res));
      },
    );
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}

function get(port, ca, host, path) {
  return req(port, ca, host, path);
}

async function run() {
  for (const [path, content] of Object.entries(buildFiles)) {
    const file = join(builds, path);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, content);
  }
  docker(['network', 'create', name]);
  // Use a Node.js stub rather than `caddy respond` so the server actually reads (drains) the request
  // body. Caddy's request_body max_size limit is only enforced when the upstream consumes the body;
  // `caddy respond` ignores it entirely, so the 413 case would never fire.
  const stubScript =
    "require('http').createServer((req,res)=>{" +
    "const url=new URL(req.url,'http://api');" +
    "const card=url.pathname==='/fake-provider/cards';" +
    "let form='';req.on('data',chunk=>{if(card) form+=chunk});" +
    "req.on('end',()=>{" +
    "const params=req.method==='POST'?new URLSearchParams(form):url.searchParams;" +
    `if(card && params.get('session')!=='${marker}') {res.writeHead(400);res.end();return;}` +
    'res.writeHead(200,{' +
    // The edge must drop this header (-Server in the Caddyfile), even when the API sends one.
    "'Server':'upstream'," +
    "'X-Test-Route':req.method+' '+req.url.split('?')[0]," +
    // The API sets these itself (core/middleware.py): the edge must replace them, not add a copy.
    "'Strict-Transport-Security':'max-age=63072000; includeSubDomains'," +
    "'X-Content-Type-Options':'nosniff'," +
    "'Referrer-Policy':'no-referrer'," +
    "'Cache-Control':'no-store'" +
    '});' +
    "res.end('ok')" +
    '});' +
    '}).listen(8000);' +
    "require('http').createServer((req,res)=>{" +
    "if(req.url.startsWith('/documents/unavailable.jpg')) return req.socket.destroy();" +
    "res.end('photo')" +
    '}).listen(8333)';
  docker([
    'run',
    '--detach',
    '--name',
    upstream,
    '--network',
    name,
    '--network-alias',
    'api',
    '--network-alias',
    'seaweedfs',
    'node:lts-alpine',
    'node',
    '-e',
    stubScript,
  ]);
  docker([
    'run',
    '--detach',
    '--name',
    edge,
    '--network',
    name,
    '--publish',
    '127.0.0.1::443',
    '--env',
    'STAND_DOMAIN=localhost',
    '--env',
    'ACME_EMAIL=check@example.invalid',
    '--mount',
    `type=bind,source=${caddyfile},target=/etc/caddy/Caddyfile,readonly`,
    '--mount',
    `type=bind,source=${join(builds, 'admin')},target=/srv/admin,readonly`,
    '--mount',
    `type=bind,source=${join(builds, 'app')},target=/srv/app,readonly`,
    image,
  ]);
  const port = Number(docker(['port', edge, '443/tcp']).stdout.trim().split(':').pop());

  // The local CA and the certificates appear a moment after start.
  let ca;
  for (let attempt = 0; ca === undefined; attempt += 1) {
    if (attempt === 60) fail(`Caddy did not start:\n${docker(['logs', edge]).stderr}`);
    await sleep(500);
    const result = docker(['exec', edge, 'cat', '/data/caddy/pki/authorities/local/root.crt'], {
      check: false,
    });
    if (result.status !== 0) continue;
    try {
      await get(port, result.stdout, cases[0].host, cases[0].path);
      ca = result.stdout;
    } catch {
      // The certificate for the site is not issued yet.
    }
  }

  const problems = [];
  const expected = {
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  };
  for (const { host, path, method, status, csp, exactCsp, cache } of cases) {
    const cardPost = method === 'POST' && path === '/fake-provider/cards';
    const res = cardPost
      ? await req(port, ca, host, path, { method, body: `session=${marker}` })
      : await req(port, ca, host, `${path}?${query}`, { method });
    const where = `${method ?? 'GET'} ${host}${path}`;
    if (res.statusCode !== status) problems.push(`${where}: status ${res.statusCode}`);
    if (method !== undefined && res.headers['x-test-route'] !== `${method} ${path}`) {
      problems.push(`${where}: API did not receive the original method and path`);
    }
    if (csp === pageCsp && !res.headers['content-type']?.startsWith('text/html')) {
      problems.push(`${where}: expected the SPA HTML`);
    }
    const web = host === 'admin.localhost' || host === 'app.localhost';
    const isolation = {
      // Photos on s3 are embedded by both sites. External map sources need not opt in to COEP.
      'cross-origin-resource-policy': host === 's3.localhost' ? undefined : 'same-origin',
      'cross-origin-opener-policy': web ? 'same-origin' : undefined,
      'cross-origin-embedder-policy': undefined,
      'permissions-policy': web
        ? 'camera=(self), geolocation=(self), microphone=(), display-capture=()'
        : undefined,
    };
    for (const [header, value] of Object.entries({ ...expected, ...isolation })) {
      if (res.headers[header] !== value) {
        problems.push(`${where}: ${header} is ${res.headers[header]}`);
      }
    }
    if (res.headers.server !== undefined) {
      problems.push(`${where}: Server header ${res.headers.server}`);
    }
    if (csp !== undefined) {
      const actual = res.headers['content-security-policy'];
      const matches = exactCsp ? actual === csp : actual?.includes(csp) === true;
      if (!matches) problems.push(`${where}: content-security-policy is ${actual}`);
    }
    if (cache !== undefined && res.headers['cache-control'] !== cache) {
      problems.push(`${where}: cache-control is ${res.headers['cache-control']}`);
    }
    if (cache === page) {
      const { etag } = res.headers;
      if (etag === undefined) {
        problems.push(`${where}: no ETag for revalidation`);
      } else {
        const revalidated = await req(port, ca, host, `${path}?${query}`, { etag });
        if (revalidated.statusCode !== 304 || revalidated.headers['cache-control'] !== page) {
          problems.push(
            `${where}: revalidation returned ${revalidated.statusCode} with ${revalidated.headers['cache-control']}`,
          );
        }
      }
    }
  }

  // handle_errors catches every error these requests cause, so none of them reaches the default
  // log and the lines below cannot show a broken filter there. The adapted config can.
  const adapted = JSON.parse(
    docker(['exec', edge, 'caddy', 'adapt', '--config', '/etc/caddy/Caddyfile']).stdout,
  );
  const requiredFields = {
    'request>remote_ip': { filter: 'delete' },
    'request>client_ip': { filter: 'delete' },
    'request>headers': { filter: 'delete' },
    // Caddy leaves an empty replacement out of the JSON.
    'request>uri': { filter: 'regexp', regexp: '[?].*', value: undefined },
  };
  const configuredLogs = adapted.logging?.logs ?? {};
  if (configuredLogs.default === undefined) problems.push('no default log in the config');
  for (const [logName, log] of Object.entries(configuredLogs)) {
    const fields = log.encoder?.format === 'filter' ? (log.encoder.fields ?? {}) : {};
    for (const [field, filter] of Object.entries(requiredFields)) {
      const actual = fields[field] ?? {};
      const same = Object.entries(filter).every(([key, value]) => actual[key] === value);
      if (!same) problems.push(`log ${logName}: ${field} filter is ${JSON.stringify(actual)}`);
    }
  }

  // Caddy logs to stderr; a short pause lets the last access line arrive.
  await sleep(500);
  const logs = docker(['logs', edge]);
  const lines = `${logs.stdout}\n${logs.stderr}`.split('\n').filter((line) => line.trim() !== '');
  for (const line of lines) {
    if (line.includes(marker)) problems.push('query or form value in the log');
  }

  const entries = lines
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.request !== undefined);
  // A missing log line must not count as successful query redaction.
  for (const { host, path, method = 'GET' } of cases) {
    const logged = entries.some(
      (e) =>
        e.logger.startsWith('http.log.access') &&
        e.request.host === host &&
        e.request.method === method &&
        e.request.uri === path,
    );
    if (!logged) problems.push(`${method} ${host}${path}: no access log line with the bare path`);
  }
  // Caddy logs an error its error route handled at debug level only, so the route puts the cause
  // on the access line (log_append); without it a dead s3 upstream would leave no trace.
  const s3Access = entries.find(
    (e) =>
      e.request.host === 's3.localhost' &&
      e.request.uri === '/documents/unavailable.jpg' &&
      e.logger.startsWith('http.log.access'),
  );
  if (typeof s3Access?.error !== 'string' || s3Access.error === '') {
    problems.push('s3.localhost: the access line has no error cause');
  }
  for (const { logger, request: logged, resp_headers: respHeaders } of entries) {
    const where = `${logger} ${logged.host}`;
    // The path stays: it is what the logs are for.
    const paths = cases.filter((item) => item.host === logged.host).map((item) => item.path);
    if (!paths.includes(logged.uri)) problems.push(`${where}: logged uri ${logged.uri}`);
    for (const field of ['remote_ip', 'client_ip', 'headers']) {
      if (field in logged) problems.push(`${where}: request>${field} is logged`);
    }
    if (respHeaders !== undefined) problems.push(`${where}: resp_headers are logged`);
  }

  for (const { size, status } of bodyCases) {
    const body = Buffer.alloc(size);
    const res = await req(port, ca, 'api.localhost', '/rentals/current', { method: 'POST', body });
    if (res.statusCode !== status) {
      problems.push(`body ${size} bytes: status ${res.statusCode}, expected ${status}`);
    }
    if (res.headers['cache-control'] !== noStore) {
      problems.push(`body ${size} bytes: cache-control is ${res.headers['cache-control']}`);
    }
  }

  if (problems.length > 0) fail(`${problems.join('\n      ')}`);
  console.log(
    `ok    ${image}: ${cases.length} requests, headers on errors too, cache rules, paths logged, query strings dropped, every log filtered, ${bodyCases.length} body-size checks`,
  );
}

try {
  await run();
} catch (error) {
  if (process.exitCode !== 1) {
    console.error(`FAIL  ${error.message}`);
    process.exitCode = 1;
  }
} finally {
  docker(['rm', '--force', edge, upstream], { check: false });
  docker(['network', 'rm', name], { check: false });
  rmSync(builds, { recursive: true, force: true });
}
