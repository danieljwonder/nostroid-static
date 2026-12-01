import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mergeRelayList, mergeServerList, writeRelays, setupInfo, renderPage, normUrl, uniqueUrls, listRows, importSources, kindSummary, oldest, IMPORT_KINDS } from '../relay/setup/merge.js';
import { parseAllowed, parseHosts } from '../relay/blossom.js';

const ev = tags => ({ tags });

test('mergeRelayList keeps markers, adds this relay once, no duplicate on re-run', () => {
  assert.deepEqual(mergeRelayList(null, 'wss://relay.example/'), [['r', 'wss://relay.example/']]);
  const existing = ev([['r', 'wss://a.example'], ['r', 'wss://b.example', 'read'], ['p', 'junk']]);
  const merged = mergeRelayList(existing, 'wss://relay.example/');
  assert.deepEqual(merged, [['r', 'wss://a.example'], ['r', 'wss://b.example', 'read'], ['r', 'wss://relay.example/']]);
  assert.deepEqual(mergeRelayList(ev(merged), 'wss://RELAY.example'), merged, 'case and slash-insensitive dedupe');
});

test('mergeServerList puts this server first and drops its duplicate', () => {
  assert.deepEqual(mergeServerList(null, 'https://media.example'), [['server', 'https://media.example']]);
  const existing = ev([['server', 'https://cdn.other'], ['server', 'https://media.example/']]);
  assert.deepEqual(mergeServerList(existing, 'https://media.example'), [['server', 'https://media.example'], ['server', 'https://cdn.other']]);
});

test('writeRelays: no marker or write; normUrl', () => {
  assert.deepEqual(writeRelays(ev([['r', 'wss://a'], ['r', 'wss://b', 'read'], ['r', 'wss://c', 'write']])), ['wss://a', 'wss://c']);
  assert.deepEqual(writeRelays(null), []);
  assert.equal(normUrl('WSS://Relay.Example/'), 'wss://relay.example');
});

test('uniqueUrls dedupes trailing-slash and case variants (publish targets never repeat a relay)', () => {
  assert.deepEqual(uniqueUrls(['wss://relay.example/', 'wss://a', 'wss://relay.example', 'wss://A/']), ['wss://relay.example/', 'wss://a']);
});

test('listRows exposes url + marker for display', () => {
  assert.deepEqual(listRows(ev([['r', 'wss://a'], ['r', 'wss://b', 'read'], ['x', 'no']]), 'r'), [{ url: 'wss://a', marker: '' }, { url: 'wss://b', marker: 'read' }]);
  assert.deepEqual(listRows(null, 'server'), []);
});

test('import: sources are the user relays plus indexes minus this relay; summary and paging helpers', () => {
  const list = ev([['r', 'wss://a'], ['r', 'wss://b', 'read'], ['r', 'wss://relay.example/']]);
  assert.deepEqual(importSources(list, 'wss://relay.example', ['wss://index', 'wss://A/']), ['wss://a', 'wss://b', 'wss://index']);
  assert.deepEqual(importSources(null, 'wss://relay.example', ['wss://index']), ['wss://index']);
  assert.deepEqual(kindSummary([{ kind: 1 }, { kind: 7 }, { kind: 1 }]), { 1: 2, 7: 1 });
  assert.equal(oldest([{ created_at: 5 }, { created_at: 3 }]), 3);
  assert.equal(oldest([]), null);
  assert.ok(IMPORT_KINDS.includes(1) && IMPORT_KINDS.includes(7) && IMPORT_KINDS.includes(5) && IMPORT_KINDS.includes(30023), 'notes, reactions, deletions, articles');
});

test('setupInfo derives public info from env; media only when BLOBS is bound', () => {
  const deps = { parseAllowed, parseHosts };
  const base = { ALLOWED_PUBKEYS: 'AB,cd', RELAY_NAME: 'R' };
  assert.deepEqual(setupInfo(base, 'relay.example', deps), { relay: 'wss://relay.example/', name: 'R', description: 'A personal Nostr relay. Anyone can read; only the owner can write.', allowed: ['ab', 'cd'], media: [] });
  assert.deepEqual(setupInfo({ ...base, BLOBS: {}, BLOSSOM_HOSTS: '{"media.a":["ab"],"media.b":["cd"]}' }, 'relay.example', deps).media, ['https://media.a', 'https://media.b']);
  assert.deepEqual(setupInfo({ ...base, BLOBS: {} }, 'relay.example', deps).media, ['https://relay.example']);
});

test('renderPage escapes every placeholder and fills the template', () => {
  const html = fs.readFileSync(new URL('../relay/setup/page.html', import.meta.url), 'utf8');
  const out = renderPage(html, { NAME: 'My <relay> & "co"', DESCRIPTION: "it's", WSS: 'wss://r.example/', APP_VERSION: 'fixture123' });
  assert.ok(out.includes('<title>My &lt;relay&gt; &amp; &quot;co&quot;</title>'));
  assert.ok(out.includes('it&#39;s'));
  assert.ok(out.includes('<code id="wss">wss://r.example/</code>'));
  assert.ok(!/\{\{[A-Z_]+\}\}/.test(out), 'no placeholders left');
  assert.ok(out.includes('<script src="/_setup.js?v=fixture123" defer></script>'));
});
