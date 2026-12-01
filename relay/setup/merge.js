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
