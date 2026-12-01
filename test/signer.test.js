import { generateSecretKey, getPublicKey, finalizeEvent, verifyEvent } from 'nostr-tools/pure';
import { getConversationKey, encrypt, decrypt } from 'nostr-tools/nip44';
import test from 'node:test';
import assert from 'node:assert/strict';
import { nip07Signer, nip46Signer, looksLikeBunker, sessionClientKey, assertKind, ALLOWED_SIGN_KINDS, approvalUrl, clearClientKey } from '../relay/setup/signer.js';

test('nip07Signer wraps window.nostr and refuses kinds outside the setup scope', async () => {
  assert.equal(nip07Signer({}), null);
  const calls = [];
  const w = { nostr: { getPublicKey: async () => 'ab', signEvent: async e => { calls.push(e.kind); return { ...e, sig: 'x' }; } } };
  const s = nip07Signer(w);
  assert.equal(s.kind, 'extension');
  assert.equal(await s.pubkey(), 'ab');
  assert.equal((await s.sign({ kind: 10063, tags: [], content: '' })).sig, 'x');
  await assert.rejects(async () => s.sign({ kind: 1, tags: [], content: 'note' }), /will not sign kind 1/);
  assert.deepEqual(calls, [10063], 'the refused kind never reached the extension');
  assert.deepEqual(ALLOWED_SIGN_KINDS, [10002, 10063]);
  assert.throws(() => assertKind({ kind: 5 }), /kind 5/);
});

test('looksLikeBunker accepts bunker:// only, rejects junk', () => {
  assert.ok(looksLikeBunker('bunker://' + 'a'.repeat(64) + '?relay=wss%3A%2F%2Fr.example'));
  assert.ok(!looksLikeBunker('  me@example.com '));
  assert.ok(!looksLikeBunker('nsec1abc'));
  assert.ok(!looksLikeBunker('wss://relay.example'));
  assert.ok(!looksLikeBunker(''));
});

test('sessionClientKey is stable within a storage and fresh without one', () => {
  const store = new Map();
  const storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const a = sessionClientKey(storage), b = sessionClientKey(storage);
  assert.equal(Buffer.from(a).toString('hex'), Buffer.from(b).toString('hex'));
  assert.equal(a.length, 32);
  const c = sessionClientKey(null), d = sessionClientKey(null);
  assert.notEqual(Buffer.from(c).toString('hex'), Buffer.from(d).toString('hex'));
  assert.equal(sessionClientKey({ getItem() { throw Error('blocked'); } }).length, 32);
});

// Real NIP-44 encrypted RPC and Schnorr signatures, isolated in memory. No public test traffic.
function bunkerFixture(reject = false) {
  const remote = generateSecretKey(), owner = generateSecretKey();
  const remotePk = getPublicKey(remote), ownerPk = getPublicKey(owner);
  let handler, closed = 0;
  const calls = [];
  const pool = {
    subscribe(relays, filter, options) {
      assert.deepEqual(relays, ['wss://bunker.example']);
      assert.deepEqual(filter.authors, [remotePk]);
      handler = options.onevent;
      return { close() { closed++; } };
    },
    publish(relays, event) {
      assert.ok(verifyEvent(event));
      assert.equal(event.kind, 24133);
      const key = getConversationKey(remote, event.pubkey);
      const request = JSON.parse(decrypt(event.content, key));
      calls.push(request.method);
      if (reject) return [Promise.reject(Error('denied'))];
      let result;
      if (request.method === 'connect') result = 'ack';
      else if (request.method === 'get_public_key') result = ownerPk;
      else if (request.method === 'sign_event') result = JSON.stringify(finalizeEvent(JSON.parse(request.params[0]), owner));
      else throw Error('unexpected RPC');
      const response = finalizeEvent({ kind: 24133, created_at: 1, tags: [['p', event.pubkey]], content: encrypt(JSON.stringify({ id: request.id, result }), key) }, remote);
      queueMicrotask(() => handler(response));
      return [Promise.resolve('ok')];
    }
  };
  return { pool, calls, ownerPk, uri: `bunker://${remotePk}?relay=wss%3A%2F%2Fbunker.example&secret=fixture`, closed: () => closed };
}

test('bunker completes encrypted handshake, resolves owner distinct from bunker, signs both lists and enforces scope', async () => {
  const f = bunkerFixture();
  const s = await nip46Signer(f.uri, { pool: f.pool });
  assert.equal(await s.pubkey(), f.ownerPk);
  for (const kind of ALLOWED_SIGN_KINDS) {
    const e = await s.sign({ kind, created_at: 1, content: '', tags: [] });
    assert.ok(verifyEvent(e)); assert.equal(e.pubkey, f.ownerPk); assert.equal(e.kind, kind);
  }
  assert.throws(() => s.sign({ kind: 1 }), /will not sign/);
  assert.deepEqual(f.calls, ['connect', 'get_public_key', 'sign_event', 'sign_event']);
  await s.close(); assert.equal(f.closed(), 1);
});

test('failed bunker connection closes subscription; malformed pointers do not contact relays', async () => {
  const f = bunkerFixture(true);
  await assert.rejects(nip46Signer(f.uri, { pool: f.pool }), /denied/);
  assert.equal(f.closed(), 1);
  await assert.rejects(nip46Signer('bunker://' + 'ab'.repeat(32)), /at least one/);
});

test('cancelling an encrypted bunker handshake closes its subscription', async () => {
  const f = bunkerFixture(), controller = new AbortController();
  // Accept the encrypted request but never answer: mirrors an approval prompt left open.
  f.pool.publish = () => [Promise.resolve('ok')];
  const connecting = nip46Signer(f.uri, { pool: f.pool, signal: controller.signal });
  const rejected = assert.rejects(connecting, /closed|cancelled/);
  await new Promise(r => setImmediate(r));
  controller.abort(); await rejected;
  assert.equal(f.closed(), 1);
});

test('approval URLs only accept HTTPS, not script/data URLs', () => {
  assert.equal(approvalUrl('https://signer.example/approve'), 'https://signer.example/approve');
  for (const value of ['javascript:alert(1)', 'data:text/html,foo', 'http://x', 'junk']) assert.equal(approvalUrl(value), null);
});
