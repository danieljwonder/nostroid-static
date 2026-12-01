/**
 * Merge helpers for the relay setup page. Isomorphic, no network.
 * Kind 10002 (NIP-65 relay list) and kind 10063 (BUD-03 Blossom server list) are replaceable:
 * publishing one replaces the previous list, so these never drop what the user already had.
 */

export const RELAY_LIST_KIND = 10002;
export const SERVER_LIST_KIND = 10063;

/** Normalise a relay or server URL for comparison: lowercase host, no trailing slash. */
export function normUrl(u) {
  try {
    const x = new URL(String(u).trim());
    x.hostname = x.hostname.toLowerCase();
    return x.href.replace(/\/$/, '');
  } catch { return String(u).trim().toLowerCase().replace(/\/$/, ''); }
}

/** 10002: existing `r` tags (markers kept) + this relay without a marker (read + write). */
export function mergeRelayList(existing, relayUrl) {
  const tags = (existing?.tags || []).filter(t => t[0] === 'r' && t[1]);
  const want = normUrl(relayUrl);
  return tags.some(t => normUrl(t[1]) === want) ? tags : [...tags, ['r', relayUrl]];
}

/** 10063: this media server first (clients upload to the first entry), then the user's existing servers. */
export function mergeServerList(existing, mediaUrl) {
  const tags = (existing?.tags || []).filter(t => t[0] === 'server' && t[1]);
  const want = normUrl(mediaUrl);
  return [['server', mediaUrl], ...tags.filter(t => normUrl(t[1]) !== want)];
}

/** Write relays from a 10002: no marker or `write`. */
export function writeRelays(existing) {
  return (existing?.tags || []).filter(t => t[0] === 'r' && t[1] && (!t[2] || t[2] === 'write')).map(t => t[1]);
}

/** Dedupe a list of relay URLs by normalised form, keeping the first spelling. */
export function uniqueUrls(urls) {
  const seen = new Set(), out = [];
  for (const u of urls) { const n = normUrl(u); if (!seen.has(n)) { seen.add(n); out.push(u); } }
  return out;
}

/** Rows for display: [{ url, marker }] from a 10002, or [{ url }] from a 10063. */
export function listRows(existing, tagName) {
  return (existing?.tags || []).filter(t => t[0] === tagName && t[1]).map(t => ({ url: t[1], marker: t[2] || '' }));
}

/**
 * History import. Kinds are listed explicitly because some paid relays (nostr.wine) refuse an open
 * `authors` query as "auth-required" but answer when kinds are named.
 */
export const IMPORT_KINDS = [0, 1, 3, 5, 6, 7, 16, 1063, 1111, 1984, 9735, 10000, 10001, 10002, 10003, 10030, 10063, 30000, 30001, 30008, 30009, 30023, 30078, 30311, 34550];

/** Where to read history from: every relay in the user's 10002 (read and write) plus well-known indexes, minus this relay. */
export function importSources(relayList, thisRelay, index = []) {
  const own = (relayList?.tags || []).filter(t => t[0] === 'r' && t[1]).map(t => t[1]);
  const mine = normUrl(thisRelay);
  return uniqueUrls([...own, ...index]).filter(u => normUrl(u) !== mine);
}

/** { kind: count } for a summary line. */
export function kindSummary(events) {
  const out = {};
  for (const e of events) out[e.kind] = (out[e.kind] || 0) + 1;
  return out;
}

/** Oldest created_at in a page, for `until` paging; null when the page is empty. */
export const oldest = page => page.length ? Math.min(...page.map(e => e.created_at)) : null;

/** Public info the setup page needs, derived from the worker env. */
export function setupInfo(env, host, { parseAllowed, parseHosts }) {
  const hosts = env.BLOBS ? Object.keys(parseHosts(env.BLOSSOM_HOSTS)) : [];
  return {
    relay: `wss://${host}/`,
    name: env.RELAY_NAME || 'Nostroid Relay',
    description: env.RELAY_DESCRIPTION || 'A personal Nostr relay. Anyone can read; only the owner can write.',
    allowed: [...parseAllowed(env.ALLOWED_PUBKEYS)],
    media: hosts.length ? hosts.map(h => `https://${h}`) : env.BLOBS ? [`https://${host}`] : []
  };
}

/** Minimal HTML escape for the server-rendered placeholders. */
export const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Fill `{{NAME}}`-style placeholders in the page template, escaping every value. */
export function renderPage(template, vars) {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (_, k) => esc(vars[k] ?? ''));
}
