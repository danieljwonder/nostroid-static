import test from 'node:test';
import assert from 'node:assert/strict';
import { checkAuth, handleBlossom, sha256Hex, parseAllowed, parseHosts } from '../relay/blossom.js';
import { memoryBucket } from './bucket-adapter.js';
import { keypair, blossomToken } from './helpers.js';

const NOW = 2_000_000_000, HOST = 'media.example';
const ctx = (allowed, extra = {}) => ({ verb: 'upload', sha256: 'a'.repeat(64), host: HOST, now: NOW, allowed: new Set(allowed), ...extra });
const opts = (bucket, allowed, extra = {}) => ({ bucket, allowed: new Set(allowed), now: () => NOW, ...extra });
const req = (method, path, { headers = {}, body, host = HOST } = {}) => new Request(`https://${host}${path}`, { method, headers, body });
const bytes = new TextEncoder().encode('hello blossom').buffer;

test('checkAuth accepts a valid owner token and rejects everything else', () => {
  const me = keypair(), them = keypair();
  const good = blossomToken(me.sk, 'upload', { x: ['a'.repeat(64)] });
  assert.equal(checkAuth(good, ctx([me.pk])).pubkey, me.pk);
  assert.equal(checkAuth(undefined, ctx([me.pk])).status, 401);
  assert.equal(checkAuth('Bearer nope', ctx([me.pk])).status, 401);
  assert.equal(checkAuth(blossomToken(them.sk, 'upload', { x: ['a'.repeat(64)] }), ctx([me.pk])).status, 403);
  assert.match(checkAuth(blossomToken(me.sk, 'delete', { x: ['a'.repeat(64)] }), ctx([me.pk])).reason, /needs "upload"/);
  assert.match(checkAuth(blossomToken(me.sk, 'upload', { x: ['b'.repeat(64)] }), ctx([me.pk])).reason, /x tag/);
  assert.match(checkAuth(blossomToken(me.sk, 'upload', { x: ['a'.repeat(64)], exp: NOW - 1 }), ctx([me.pk])).reason, /expired/);
  assert.match(checkAuth(blossomToken(me.sk, 'upload', { x: ['a'.repeat(64)], created_at: NOW + 3600 }), ctx([me.pk])).reason, /future/);
  assert.match(checkAuth(blossomToken(me.sk, 'upload', { x: ['a'.repeat(64)], server: ['other.example'] }), ctx([me.pk])).reason, /another server/);
  assert.ok(checkAuth(blossomToken(me.sk, 'upload', { x: ['a'.repeat(64)], server: [HOST] }), ctx([me.pk])).ok);
  const tampered = good.slice(0, -4) + 'AAAA';
  assert.equal(checkAuth(tampered, ctx([me.pk])).status, 401);
  assert.equal(checkAuth('Nostr ' + Buffer.from('{"kind":1}').toString('base64url'), ctx([me.pk])).status, 401);
});

test('GET/HEAD/OPTIONS on /<sha256>; non-blossom paths return null', async () => {
  const bucket = memoryBucket();
  const hash = await sha256Hex(bytes);
  await bucket.put(hash, bytes, { httpMetadata: { contentType: 'text/plain' }, customMetadata: { pubkey: 'x'.repeat(64), uploaded: '1' } });
  const o = opts(bucket, []);
  assert.equal(await handleBlossom(req('GET', '/'), o), null);
  assert.equal(await handleBlossom(req('GET', '/_stats'), o), null);
  assert.equal(await handleBlossom(req('GET', '/' + 'f'.repeat(63)), o), null);
  const opt = await handleBlossom(req('OPTIONS', '/' + 'f'.repeat(64)), o);
  assert.equal(opt.status, 204);
  assert.equal(opt.headers.get('allow'), 'GET, HEAD, PUT, DELETE, OPTIONS');
  assert.equal(opt.headers.get('access-control-allow-methods'), opt.headers.get('allow'));
  assert.match(opt.headers.get('access-control-allow-headers'), /authorization/i);
  assert.equal((await handleBlossom(req('OPTIONS', '/upload'), o)).headers.get('allow'), 'PUT, HEAD, OPTIONS');
  const get = await handleBlossom(req('GET', `/${hash}.txt`), o);
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('content-type'), 'text/plain');
  assert.equal(get.headers.get('access-control-allow-origin'), '*');
  assert.match(get.headers.get('cache-control'), /immutable/);
  assert.equal(await get.text(), 'hello blossom');
  const head = await handleBlossom(req('HEAD', `/${hash}`), o);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '13');
  assert.equal(head.headers.get('accept-ranges'), 'bytes');
  assert.equal((await handleBlossom(req('GET', '/' + '0'.repeat(64)), o)).status, 404);
  assert.equal(get.headers.get('content-range'), null, 'no content-range on a full GET');
  const part = await handleBlossom(req('GET', `/${hash}`, { headers: { range: 'bytes=0-4' } }), o);
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 0-4/13');
  assert.equal(await part.text(), 'hello');
  assert.equal((await handleBlossom(req('PATCH', `/${hash}`), o)).status, 405);
});

test('upload via /upload and /<sha256>, idempotent, auth enforced', async () => {
  const me = keypair(), them = keypair();
  const bucket = memoryBucket();
  const o = opts(bucket, [me.pk]);
  const hash = await sha256Hex(bytes);
  const tok = blossomToken(me.sk, 'upload', { x: [hash] });
  const r1 = await handleBlossom(req('PUT', '/upload', { headers: { authorization: tok, 'content-type': 'text/plain', 'content-length': '13' }, body: bytes }), o);
  assert.equal(r1.status, 201);
  const d = await r1.json();
  assert.equal(d.sha256, hash); assert.equal(d.size, 13); assert.equal(d.type, 'text/plain'); assert.equal(d.uploaded, NOW);
  assert.equal(d.url, `https://${HOST}/${hash}.txt`);
  const r2 = await handleBlossom(req('PUT', `/${hash}`, { headers: { authorization: tok, 'content-type': 'text/plain' }, body: bytes }), o);
  assert.equal(r2.status, 200, 'already stored');
  assert.equal(bucket.size(), 1);
  const r3 = await handleBlossom(req('PUT', '/' + '0'.repeat(64), { headers: { authorization: tok }, body: bytes }), o);
  assert.equal(r3.status, 409); assert.equal(bucket.size(), 1);
  assert.equal((await handleBlossom(req('PUT', `/${hash}?url=https://x`, { headers: { authorization: tok }, body: bytes }), o)).status, 400);
  assert.equal((await handleBlossom(req('PUT', '/upload', { body: bytes }), o)).status, 401);
  assert.equal((await handleBlossom(req('PUT', '/upload', { headers: { authorization: blossomToken(them.sk, 'upload', { x: [hash] }) }, body: bytes }), o)).status, 403);
  const bad = await handleBlossom(req('PUT', '/upload', { headers: { authorization: blossomToken(me.sk, 'upload', { x: ['1'.repeat(64)] }) }, body: bytes }), o);
  assert.equal(bad.status, 401); assert.match(bad.headers.get('x-reason'), /x tag/);
  assert.equal((await handleBlossom(req('PUT', '/upload', { headers: { authorization: tok }, body: new ArrayBuffer(0) }), o)).status, 400);
  // unknown type: no extension in the url, octet-stream fallback
  const other = new TextEncoder().encode('blob two').buffer;
  const h2 = await sha256Hex(other);
  const r4 = await handleBlossom(req('PUT', '/upload', { headers: { authorization: blossomToken(me.sk, 'upload', { x: [h2] }), 'content-type': 'application/x-weird' }, body: other }), o);
  assert.equal((await r4.json()).url, `https://${HOST}/${h2}`);
});

test('HEAD /upload pre-flight and size cap', async () => {
  const me = keypair();
  const o = { ...opts(memoryBucket(), [me.pk]), maxBytes: 10 };
  const hash = await sha256Hex(bytes);
  const tok = blossomToken(me.sk, 'upload', { x: [hash] });
  assert.equal((await handleBlossom(req('HEAD', '/upload', { headers: { authorization: tok, 'x-sha-256': hash, 'x-content-length': '13' } }), o)).status, 413);
  assert.equal((await handleBlossom(req('HEAD', '/upload', { headers: { authorization: tok, 'x-sha-256': hash, 'x-content-length': '5' } }), o)).status, 200);
  assert.equal((await handleBlossom(req('HEAD', '/upload', { headers: { authorization: tok, 'x-sha-256': 'zz' } }), o)).status, 400);
  assert.equal((await handleBlossom(req('HEAD', '/upload', { headers: { authorization: tok, 'x-sha-256': hash } }), o)).status, 411);
  assert.equal((await handleBlossom(req('HEAD', '/upload', { headers: { 'x-sha-256': hash, 'x-content-length': '5' } }), o)).status, 401);
  const big = await handleBlossom(req('PUT', '/upload', { headers: { authorization: tok, 'content-length': '13' }, body: bytes }), o);
  assert.equal(big.status, 413); assert.equal(o.bucket.size(), 0);
  const sneaky = await handleBlossom(req('PUT', '/upload', { headers: { authorization: tok }, body: bytes }), o); // no content-length
  assert.equal(sneaky.status, 413); assert.equal(o.bucket.size(), 0);
});

test('DELETE only by the uploader', async () => {
  const me = keypair(), other = keypair();
  const bucket = memoryBucket();
  const o = opts(bucket, [me.pk, other.pk]);
  const hash = await sha256Hex(bytes);
  await handleBlossom(req('PUT', '/upload', { headers: { authorization: blossomToken(me.sk, 'upload', { x: [hash] }) }, body: bytes }), o);
  assert.equal((await handleBlossom(req('DELETE', `/${hash}`), o)).status, 401);
  assert.equal((await handleBlossom(req('DELETE', `/${hash}`, { headers: { authorization: blossomToken(other.sk, 'delete', { x: [hash] }) } }), o)).status, 403);
  assert.equal((await handleBlossom(req('DELETE', `/${hash}`, { headers: { authorization: blossomToken(me.sk, 'upload', { x: [hash] }) } }), o)).status, 401, 'verb must be delete');
  assert.equal((await handleBlossom(req('DELETE', `/${hash}`, { headers: { authorization: blossomToken(me.sk, 'delete', { x: [hash] }) } }), o)).status, 204);
  assert.equal((await handleBlossom(req('GET', `/${hash}`), o)).status, 404);
  assert.equal((await handleBlossom(req('DELETE', `/${hash}`, { headers: { authorization: blossomToken(me.sk, 'delete', { x: [hash] }) } }), o)).status, 404);
});

test('per-host writer lists: a hostname only mints URLs for its own author', async () => {
  const a = keypair(), b = keypair();
  const bucket = memoryBucket();
  const o = opts(bucket, [a.pk, b.pk], { hosts: parseHosts(JSON.stringify({ 'media.a.example': [a.pk], 'media.b.example': [b.pk] })) });
  const hash = await sha256Hex(bytes);
  const put = (sk, host) => handleBlossom(req('PUT', '/upload', { host, headers: { authorization: blossomToken(sk, 'upload', { x: [hash] }), 'content-type': 'text/plain' }, body: bytes }), o);
  assert.equal((await put(b.sk, 'media.a.example')).status, 403);
  const ok = await put(a.sk, 'media.a.example');
  assert.equal(ok.status, 201);
  assert.equal((await ok.json()).url, `https://media.a.example/${hash}.txt`);
  assert.equal((await put(b.sk, 'media.b.example')).status, 200, 'same bytes, b\'s host, already stored');
  assert.equal((await put(b.sk, 'unlisted.example')).status, 200, 'unlisted host falls back to ALLOWED_PUBKEYS');
  // the blob answers at any host
  assert.equal((await handleBlossom(req('GET', `/${hash}`, { host: 'media.b.example' }), o)).status, 200);
  // pre-flight honours the same per-host rule
  assert.equal((await handleBlossom(req('HEAD', '/upload', { host: 'media.a.example', headers: { authorization: blossomToken(b.sk, 'upload', { x: [hash] }), 'x-sha-256': hash, 'x-content-length': '13' } }), o)).status, 403);
});

test('parseAllowed and parseHosts normalise input and tolerate junk', () => {
  assert.deepEqual([...parseAllowed(' AB ,cd,,')], ['ab', 'cd']);
  assert.deepEqual([...parseAllowed(undefined)], []);
  assert.deepEqual(parseHosts('not json'), {});
  assert.deepEqual(parseHosts(''), {});
  const h = parseHosts('{"Media.X":["AB"],"bad":"no"}');
  assert.deepEqual([...h['media.x']], ['ab']);
  assert.equal(h.bad, undefined);
});
