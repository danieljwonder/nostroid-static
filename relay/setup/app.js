// Relay setup page: NIP-07 or NIP-46. Reads lists, merges, asks the signer, publishes.
import { SimplePool } from 'nostr-tools/pool';
import { npubEncode } from 'nostr-tools/nip19';
import { nip07Signer, nip46Signer, looksLikeBunker, approvalUrl, clearClientKey } from './signer.js';
import { mergeRelayList, mergeServerList, writeRelays, uniqueUrls, listRows, importSources, kindSummary, oldest, IMPORT_KINDS, RELAY_LIST_KIND, SERVER_LIST_KIND } from './merge.js';

const $ = id => document.getElementById(id);
const INDEX_RELAYS = ['wss://purplepag.es', 'wss://nos.lol', 'wss://relay.damus.io', 'wss://relay.primal.net'];
const FALLBACK_PUBLISH = ['wss://nos.lol', 'wss://relay.damus.io', 'wss://relay.primal.net'];
const pool = new SimplePool();
const state = { info: null, pk: null, signer: null, relayList: null, serverList: null, epoch: 0, pending: null };

const withTimeout = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${label}: timed out`)), ms))]);
const short = u => u.replace(/^wss?:\/\//, '').replace(/\/$/, '');
const newest = evs => evs.reduce((a, b) => (!a || b.created_at > a.created_at || (b.created_at === a.created_at && b.id < a.id)) ? b : a, null);

async function loadInfo() {
  const response = await fetch('/.well-known/nostroid.json', { cache: 'no-store' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  state.info = await response.json();
  enableConnect();
  $('status').textContent = '';
}

async function fetchLists(epoch = state.epoch) {
  const relays = [...new Set([state.info.relay, ...INDEX_RELAYS])];
  const evs = await withTimeout(pool.querySync(relays, { kinds: [RELAY_LIST_KIND, SERVER_LIST_KIND], authors: [state.pk] }, { maxWait: 5000 }), 7000, 'relay lookup').catch(() => []);
  if (epoch !== state.epoch) return false;
  state.relayList = newest(evs.filter(e => e.kind === RELAY_LIST_KIND));
  state.serverList = newest(evs.filter(e => e.kind === SERVER_LIST_KIND));
  return true;
}

function renderList(el, rows, highlight) {
  el.innerHTML = '';
  for (const { url, marker } of rows) {
    const li = document.createElement('li');
    li.textContent = `${short(url)}${marker ? ` (${marker})` : ''}`;
    if (highlight(url)) li.className = 'mine';
    el.appendChild(li);
  }
}

function renderCurrent() {
  const r = state.relayList, rows = listRows(r, 'r');
  const has = r && mergeRelayList(r, state.info.relay).length === rows.length;
  $('relay-current').textContent = r ? `Current list: ${rows.length} relays, this one ${has ? 'included' : 'missing'}.` : 'No relay list found for your key yet.';
  renderList($('relay-list'), rows, u => normUrlSame(u, state.info.relay));
  $('add-relay').disabled = false;
  $('add-relay').textContent = has ? 'Re-publish my relay list' : 'Add this relay to my relay list';
  if (state.info.media.length) {
    $('media-card').hidden = false;
    const s = state.serverList, srows = listRows(s, 'server');
    const first = srows[0] && normUrlSame(srows[0].url, state.info.media[0]);
    $('media-current').textContent = s ? `Current: ${srows.length} server${srows.length === 1 ? '' : 's'}${first ? ', this one first' : ''}.` : 'No media server list found for your key yet.';
    renderList($('media-list'), srows, u => normUrlSame(u, state.info.media[0]));
    $('set-media').disabled = false;
    $('set-media').textContent = first ? 'Re-publish my media servers' : `Set ${short(state.info.media[0])} as my media server`;
  }
}

const normUrlSame = (a, b) => uniqueUrls([a, b]).length === 1;

function publishTargets() {
  const own = writeRelays(state.relayList);
  return uniqueUrls([state.info.relay, ...(own.length ? own : FALLBACK_PUBLISH)]);
}

async function signAndPublish(kind, tags, previewEl, resultsEl, btn) {
  if (!state.signer || !state.pk || btn.disabled) return;
  const epoch = state.epoch, signer = state.signer;
  btn.disabled = true;
  const unsigned = { kind, created_at: Math.floor(Date.now() / 1000), tags, content: '', pubkey: state.pk };
  previewEl.hidden = false; previewEl.open = true; previewEl.querySelector('pre').textContent = JSON.stringify(unsigned, null, 2);
  resultsEl.innerHTML = '';
  let signed;
  try { signed = await signer.sign(unsigned); } catch (e) { if (epoch !== state.epoch) return; const li = document.createElement('li'); li.className = 'err'; li.textContent = `Signing cancelled: ${e.message || e}`; resultsEl.appendChild(li); btn.disabled = false; return; }
  if (epoch !== state.epoch) return;
  const targets = publishTargets();
  for (const url of targets) { const li = document.createElement('li'); li.dataset.url = url; li.textContent = `${short(url)}: sending…`; resultsEl.appendChild(li); }
  const pubs = pool.publish(targets, signed);
  await Promise.all(pubs.map((p, i) => withTimeout(p, 8000, short(targets[i])).then(
    () => { if (epoch !== state.epoch) return; const li = resultsEl.children[i]; li.className = 'ok'; li.textContent = `${short(targets[i])}: accepted`; },
    err => { if (epoch !== state.epoch) return; const li = resultsEl.children[i]; li.className = 'err'; li.textContent = `${short(targets[i])}: ${String(err.message || err).replace(/^.*?: /, '')}`; })));
  if (epoch === state.epoch && await fetchLists(epoch)) renderCurrent();
}

// Pull every event by this key from one relay, newest first, paging with `until` until a page adds nothing.
async function pullAll(url, seen, epoch) {
  let until = Math.floor(Date.now() / 1000) + 60, got = 0;
  for (let i = 0; i < 80; i++) {
    if (epoch !== state.epoch) return { got, error: 'cancelled' };
    const page = await withTimeout(pool.querySync([url], { authors: [state.pk], kinds: IMPORT_KINDS, until, limit: 500 }, { maxWait: 8000 }), 12000, short(url)).catch(() => null);
    if (epoch !== state.epoch) return { got, error: 'cancelled' };
    if (page === null) return { got, error: 'no answer' };
    let fresh = 0;
    for (const e of page) if (!seen.has(e.id)) { seen.set(e.id, e); fresh++; }
    got += page.length;
    if (!fresh) break;
    until = oldest(page);
  }
  return { got };
}

async function importHistory() {
  if (!state.pk || $('import').disabled) return;
  const epoch = state.epoch;
  const btn = $('import'), status = $('import-status'), out = $('import-results');
  btn.disabled = true; out.innerHTML = '';
  const sources = importSources(state.relayList, state.info.relay, INDEX_RELAYS);
  const seen = new Map();
  for (const url of sources) {
    status.textContent = `Reading ${short(url)}…`;
    if (epoch !== state.epoch) return;
    const r = await pullAll(url, seen, epoch);
    if (epoch !== state.epoch) return;
    const li = document.createElement('li'); li.className = r.error ? 'err' : 'ok';
    li.textContent = `${short(url)}: ${r.error || `${r.got} events`} (${seen.size} unique so far)`; out.appendChild(li);
  }
  const events = [...seen.values()].sort((a, b) => a.created_at - b.created_at);
  if (!events.length) { status.textContent = 'Nothing found for your key on those relays.'; btn.disabled = false; return; }
  const tally = { stored: 0, had: 0, older: 0, deleted: 0, failed: 0 };
  for (let i = 0; i < events.length; i++) {
    if (epoch !== state.epoch) return;
    status.textContent = `Storing ${i + 1} of ${events.length}…`;
    try {
      const msg = await withTimeout(pool.publish([state.info.relay], events[i])[0], 8000, 'store');
      if (/duplicate/.test(msg || '')) tally.had++; else tally.stored++;
    } catch (e) { const m = String(e); if (/newer version/.test(m)) tally.older++; else if (/deleted/.test(m)) tally.deleted++; else tally.failed++; }
  }
  if (epoch !== state.epoch) return;
  const kinds = kindSummary(events);
  status.textContent = `Done: ${tally.stored} stored, ${tally.had} already here, ${tally.older} superseded, ${tally.deleted} deleted by you, ${tally.failed} failed.`;
  const li = document.createElement('li'); li.textContent = `By kind: ${Object.entries(kinds).map(([k, n]) => `${k}×${n}`).join(', ')}`; out.appendChild(li);
  btn.disabled = false;
}

function storage() { try { return window.sessionStorage; } catch { return undefined; } }
function enableConnect() { $('connect').disabled = !state.info; $('bunker-connect').disabled = !state.info; }

function beginConnect() {
  const epoch = ++state.epoch;
  state.pending = new AbortController();
  $('connect').disabled = true; $('bunker-connect').disabled = true;
  $('connected').hidden = false;
  $('connected-identity').textContent = 'Connecting…';
  $('disconnect').textContent = 'Cancel';
  return epoch;
}

async function disconnect(message) {
  const signer = state.signer;
  ++state.epoch; // Invalidate every outstanding lookup, signature, and import continuation first.
  state.pending?.abort(); state.pending = null;
  state.signer = null; state.pk = null; state.relayList = null; state.serverList = null;
  clearClientKey(storage());
  $('owner').hidden = true; $('not-owner').hidden = true; $('media-card').hidden = true;
  $('connected').hidden = true; $('connected-identity').textContent = '';
  $('connection-form').hidden = false; $('remote-signer').open = false;
  $('bunker-uri').value = ''; $('no-signer').hidden = true;
  for (const id of ['relay-list', 'media-list', 'relay-results', 'media-results', 'import-results', 'import-status']) $(id).textContent = '';
  for (const id of ['relay-preview', 'media-preview']) { $(id).hidden = true; $(id).open = false; $(id).querySelector('pre').textContent = ''; }
  for (const id of ['relay-current', 'media-current']) $(id).textContent = 'Checking…';
  for (const id of ['add-relay', 'set-media', 'import']) $(id).disabled = true;
  enableConnect();
  $('status').textContent = message || (signer?.kind === 'bunker'
    ? 'Disconnected. Browser client key cleared. Bunker authorisation must be revoked on your signer.'
    : 'Disconnected from this page. Extension site permissions are managed in your extension.');
  $('connect').focus();
  try { await signer?.close(); } catch { /* Local state and client key are cleared even if transport cleanup fails. */ }
}

async function finishConnect(signer, epoch) {
  if (epoch !== state.epoch) { await signer.close(); return; }
  state.signer = signer;
  const pk = await withTimeout(signer.pubkey(), 300000, 'signer');
  if (epoch !== state.epoch) { await signer.close(); return; }
  const identity = npubEncode(pk);
  state.pk = pk; state.pending = null;
  $('connected-identity').textContent = `Connected · ${identity.slice(0, 16)}… · ${signer.kind === 'bunker' ? 'Bunker' : 'Browser extension'}`;
  $('disconnect').textContent = 'Disconnect';
  $('connection-form').hidden = true; $('remote-signer').open = false;
  $('status').textContent = '';
  if (!state.info.allowed.includes(pk)) { $('not-owner').hidden = false; return; }
  $('owner').hidden = false;
  if (await fetchLists(epoch) && epoch === state.epoch) { renderCurrent(); $('import').disabled = false; }
}

async function connect() {
  if ($('connect').disabled || state.pk) return;
  const s = nip07Signer();
  if (!s) { $('no-signer').hidden = false; $('status').textContent = ''; return; }
  const epoch = beginConnect();
  $('status').textContent = 'Waiting for your extension…';
  try { await finishConnect(s, epoch); }
  catch (e) { if (epoch === state.epoch) await disconnect(`Could not connect: ${e.message || e}`); }
}

async function connectBunker() {
  if ($('bunker-connect').disabled || state.pk) return;
  const input = $('bunker-uri').value.trim();
  if (!looksLikeBunker(input)) { $('status').textContent = 'Paste a bunker:// URI with its relay address.'; return; }
  const epoch = beginConnect(), signal = state.pending.signal;
  $('status').textContent = 'Connecting to your bunker… approve this page there if it asks.';
  try {
    const s = await nip46Signer(input, { storage: storage(), pool, signal, onauth: value => {
      if (epoch !== state.epoch) return;
      const status = $('status'), url = approvalUrl(value);
      status.textContent = url ? 'Your bunker wants confirmation: ' : 'Your bunker returned an unsafe approval URL. Check it on your signer.';
      if (url) { const a = document.createElement('a'); a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = 'Open approval page'; status.appendChild(a); }
    } });
    if (epoch !== state.epoch) { await s.close(); return; }
    $('bunker-uri').value = '';
    await finishConnect(s, epoch);
  } catch (e) { if (epoch === state.epoch) await disconnect(`Bunker connection failed: ${e.message || e}`); }
}

$('disconnect').addEventListener('click', () => disconnect());
$('connect').addEventListener('click', connect);
$('bunker-connect').addEventListener('click', connectBunker);
$('bunker-uri').addEventListener('keydown', e => { if (e.key === 'Enter') connectBunker(); });
$('import').addEventListener('click', importHistory);
$('add-relay').addEventListener('click', () => signAndPublish(RELAY_LIST_KIND, mergeRelayList(state.relayList, state.info.relay), $('relay-preview'), $('relay-results'), $('add-relay')));
$('set-media').addEventListener('click', () => signAndPublish(SERVER_LIST_KIND, mergeServerList(state.serverList, state.info.media[0]), $('media-preview'), $('media-results'), $('set-media')));
loadInfo().catch(e => { $('status').textContent = `Could not load relay info: ${e.message}`; });
