import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as merge from '../relay/setup/merge.js';
import * as signers from '../relay/setup/signer.js';
import { npubEncode } from 'nostr-tools/nip19';

const pk = 'ab'.repeat(32), uri = `bunker://${pk}?relay=wss%3A%2F%2Ffixture.example`;
const tick = () => new Promise(r => setImmediate(r));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

class Element {
  constructor() { this.hidden = false; this.disabled = false; this.open = false; this.value = ''; this.children = []; this.events = {}; this.dataset = {}; this.text = ''; }
  set textContent(t) { this.text = t; this.children = []; }
  get textContent() { return this.text + this.children.map(c => c.textContent).join(''); }
  set innerHTML(t) { assert.equal(t, '', 'untrusted HTML must not be interpolated'); this.textContent = ''; }
  appendChild(el) { this.children.push(el); }
  querySelector(selector) { assert.equal(selector, 'pre'); return this.pre ??= new Element(); }
  addEventListener(name, handler) { this.events[name] = handler; }
  focus() { this.focused = true; }
  click() { if (!this.disabled) return this.events.click?.(); }
}

async function harness() {
  const html = fs.readFileSync(new URL('../relay/setup/page.html', import.meta.url), 'utf8');
  const ids = [...html.matchAll(/id="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  const els = Object.fromEntries(ids.map(id => [id, new Element()]));
  for (const id of ['connected', 'owner', 'media-card', 'not-owner', 'no-signer', 'relay-preview', 'media-preview']) els[id].hidden = true;
  for (const id of ['connect', 'bunker-connect', 'add-relay', 'set-media', 'import']) els[id].disabled = true;
  const store = new Map(), storage = { getItem: k => store.get(k) ?? null, setItem: (k,v) => store.set(k,v), removeItem: k => store.delete(k) };
  const fixture = { query: async () => [], published: [], close: 0, key: async () => pk, sign: async e => e };
  const document = { getElementById(id) { assert.ok(els[id], `missing DOM id: ${id}`); return els[id]; }, createElement: () => new Element() };
  const window = { sessionStorage: storage, nostr: { getPublicKey: () => fixture.key(), signEvent: e => fixture.sign(e) } };
  class Pool {
    querySync(...args) { return fixture.query(...args); }
    publish(relays, event) { fixture.published.push(event); return relays.map(() => Promise.resolve('ok')); }
  }
  const context = vm.createContext({ ...merge, ...signers, document, window, npubEncode, SimplePool: Pool, AbortController,
    nip07Signer: () => signers.nip07Signer(window),
    nip46Signer: async (input, options) => {
      signers.sessionClientKey(options.storage);
      return { kind: 'bunker', pubkey: () => fixture.key(), sign: e => fixture.sign(e), close: async () => { fixture.close++; } };
    },
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref(); return timer; },
    fetch: async () => ({ ok: true, json: async () => ({ allowed: [pk], relay: 'wss://fixture.example', media: ['https://media.example'] }) })
  });
  const source = fs.readFileSync(new URL('../relay/setup/app.js', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '');
  vm.runInContext(source + '\nglobalThis.api = { state, connect, connectBunker, disconnect, importHistory };', context);
  await tick();
  return { ...context.api, els, store, fixture };
}

for (const method of ['extension', 'bunker']) test(`${method}: disconnect resets UI, clears client key, and reconnects without reload`, async () => {
  const h = await harness();
  assert.equal(h.els['remote-signer'].open, false);
  assert.equal(h.els.connect.disabled, false);
  const connect = async () => { h.els['bunker-uri'].value = uri; await (method === 'bunker' ? h.connectBunker() : h.connect()); };
  await connect();
  assert.equal(h.state.pk, pk);
  assert.equal(h.els['connection-form'].hidden, true);
  assert.equal(h.els.connected.hidden, false);
  assert.equal(h.els.owner.hidden, false);
  if (method === 'bunker') assert.ok(h.store.has('nostroid-setup-client-sk'));
  h.els['relay-results'].textContent = 'old result';
  await h.els.disconnect.click();
  assert.equal(h.state.signer, null); assert.equal(h.state.pk, null);
  assert.equal(h.els.owner.hidden, true); assert.equal(h.els['connection-form'].hidden, false);
  assert.equal(h.els['relay-results'].textContent, ''); assert.equal(h.els.import.disabled, true);
  assert.equal(h.els['remote-signer'].open, false); assert.equal(h.els['bunker-uri'].value, '');
  assert.equal(h.store.size, 0);
  if (method === 'bunker') assert.equal(h.fixture.close, 1);
  await connect(); assert.equal(h.state.pk, pk);
});

test('disconnect while extension identity prompt is pending cannot restore the session', async () => {
  const h = await harness(), pending = deferred();
  h.fixture.key = () => pending.promise;
  const connecting = h.connect(); await tick();
  await h.disconnect(); pending.resolve(pk); await connecting;
  assert.equal(h.state.pk, null); assert.equal(h.els.owner.hidden, true); assert.equal(h.els.connected.hidden, true);
});

test('disconnect during relay lookup ignores stale results', async () => {
  const h = await harness(), pending = deferred();
  h.fixture.query = () => pending.promise;
  const connecting = h.connect(); await tick();
  await h.disconnect(); pending.resolve([{ kind: 10002, tags: [['r', 'wss://old.example']], created_at: 1 }]); await connecting;
  assert.equal(h.state.relayList, null); assert.equal(h.els.owner.hidden, true); assert.equal(h.els['add-relay'].disabled, true);
});

test('disconnect during signing prevents a returned signature from being published', async () => {
  const h = await harness(), pending = deferred();
  await h.connect(); h.fixture.sign = () => pending.promise;
  const signing = h.els['add-relay'].click(); await tick();
  await h.disconnect(); pending.resolve({ kind: 10002, tags: [] }); await signing;
  assert.equal(h.fixture.published.length, 0); assert.equal(h.els['relay-results'].textContent, '');
});

test('disconnect during history read prevents imports and stale UI', async () => {
  const h = await harness(), pending = deferred();
  await h.connect(); h.fixture.query = () => pending.promise;
  const importing = h.importHistory(); await tick();
  await h.disconnect(); pending.resolve([{ id: 'fixture', kind: 1, created_at: 1 }]); await importing;
  assert.equal(h.fixture.published.length, 0); assert.equal(h.els['import-status'].textContent, '');
});

test('client key clearing tolerates blocked browser storage', () => {
  assert.doesNotThrow(() => signers.clearClientKey({ removeItem() { throw new Error('blocked'); } }));
});
