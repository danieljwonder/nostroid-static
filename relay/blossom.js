import { verifyEvent } from 'nostr-tools/pure';

/**
 * Blossom media server (BUD-01, 02, 06, 11, 12, 13) over an R2-like bucket.
 * Isomorphic: no Cloudflare APIs. The bucket is injected (R2 in production, an in-memory map in tests).
 * All BUD constants live here so a spec change touches one file. BUDs are drafts (checked 2026-12-01).
 * Not implemented on purpose: GET /list (unrecommended), mirroring (POST /<sha256>, PUT /mirror; SSRF surface), media optimisation.
 */

export const AUTH_KIND = 24242; // BUD-11
export const SERVER_LIST_KIND = 10063; // BUD-03, published by authors, not handled here
export const BLOB_RE = /^\/([0-9a-f]{64})(\.[a-z0-9]{1,8})?$/;
export const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'Authorization, *',
  'access-control-expose-headers': 'Allow, X-Reason, Content-Length, Content-Range',
  'access-control-max-age': '86400'
};
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif', 'image/svg+xml': 'svg', 'video/mp4': 'mp4', 'video/webm': 'webm', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'application/pdf': 'pdf', 'text/plain': 'txt' };
const ALLOW_BLOB = 'GET, HEAD, PUT, DELETE, OPTIONS';
const ALLOW_UPLOAD = 'PUT, HEAD, OPTIONS';

const tag = (e, n) => (e.tags.find(t => t[0] === n) || [])[1];
const tags = (e, n) => e.tags.filter(t => t[0] === n).map(t => String(t[1] || '').toLowerCase());
const b64url = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const reply = (status, reason, headers = {}) => new Response(null, { status, headers: { ...CORS, ...(reason ? { 'x-reason': reason } : {}), ...headers } });
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...CORS } });
const tooLarge = max => `File too large. Max allowed size is ${Math.floor(max / 1048576)}MB.`;

/** Comma-separated hex pubkeys -> Set (lowercased, trimmed, empties dropped). */
export const parseAllowed = s => new Set(String(s || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean));

/** JSON { "<host>": ["<hex pubkey>", ...] } -> { host: Set }. Invalid JSON -> {}. */
export function parseHosts(s) {
  const out = {};
  if (!s) return out;
  try {
    for (const [h, pks] of Object.entries(JSON.parse(s))) if (Array.isArray(pks)) out[String(h).toLowerCase()] = new Set(pks.map(p => String(p).toLowerCase()));
  } catch {}
  return out;
}

/**
 * BUD-11: validate `Authorization: Nostr <base64url kind 24242 event>`.
 * Returns { ok: true, pubkey } or { ok: false, status, reason }.
 */
export function checkAuth(header, { verb, sha256, host, now, allowed, verify = verifyEvent }) {
  const fail = (status, reason) => ({ ok: false, status, reason });
  if (!header || !/^nostr\s+/i.test(header)) return fail(401, 'missing Nostr authorization');
  let e;
  try { e = JSON.parse(new TextDecoder().decode(b64url(header.replace(/^nostr\s+/i, '').trim()))); } catch { return fail(401, 'malformed authorization token'); }
  if (!e || e.kind !== AUTH_KIND || !Array.isArray(e.tags) || typeof e.pubkey !== 'string') return fail(401, 'invalid authorization event');
  let valid = false; try { valid = verify(e); } catch {}
  if (!valid) return fail(401, 'invalid authorization event');
  if (typeof e.created_at !== 'number' || e.created_at > now + 60) return fail(401, 'token created_at is in the future');
  const exp = Number(tag(e, 'expiration'));
  if (!exp || exp <= now) return fail(401, 'token expired or missing expiration');
  const t = tag(e, 't');
  if (t !== verb) return fail(401, `token is for "${t}", this endpoint needs "${verb}"`);
  const servers = tags(e, 'server');
  if (servers.length && !servers.includes(host)) return fail(401, 'token is scoped to another server');
  if (sha256 && !tags(e, 'x').includes(sha256)) return fail(401, 'token does not cover this blob (x tag)');
  if (!allowed.has(e.pubkey)) return fail(403, 'this server only stores blobs for its owner');
  return { ok: true, pubkey: e.pubkey };
}

export async function sha256Hex(buf) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map(b => b.toString(16).padStart(2, '0')).join('');
}

function blobHeaders(obj) {
  return { ...CORS, 'content-type': obj.httpMetadata?.contentType || 'application/octet-stream', 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=31536000, immutable', ...(obj.httpEtag ? { etag: obj.httpEtag } : {}) };
}

/** True when this path belongs to Blossom (used by the worker for edge caching). */
export const isBlobPath = pathname => BLOB_RE.test(pathname);

/**
 * Handle one request. Returns null for paths Blossom does not own.
 * opts: { bucket, allowed: Set<hex>, hosts?: { host: Set<hex> }, now?, maxBytes?, verify? }
 * When `hosts[host]` exists it replaces `allowed` for uploads through that host, so each author's media hostname only mints URLs for their key.
 */
export async function handleBlossom(request, { bucket, allowed, hosts = {}, now = () => Math.floor(Date.now() / 1000), maxBytes = DEFAULT_MAX_BYTES, verify }) {
  const url = new URL(request.url);
  const host = url.host.toLowerCase();
  const m = url.pathname.match(BLOB_RE);
  const isUpload = url.pathname === '/upload';
  if (!m && !isUpload) return null;
  const method = request.method.toUpperCase();
  const allow = isUpload ? ALLOW_UPLOAD : ALLOW_BLOB;
  if (method === 'OPTIONS') return reply(204, '', { allow, 'access-control-allow-methods': allow });
  const writers = hosts[host] || allowed;
  const auth = (verb, sha256) => checkAuth(request.headers.get('authorization'), { verb, sha256, host, now: now(), allowed: writers, verify });

  if (isUpload) {
    if (method === 'HEAD') return preflight();
    if (method === 'PUT') return store(null);
    return reply(405, '', { allow });
  }
  const hash = m[1];
  if (method === 'GET' || method === 'HEAD') {
    // Only ask the bucket for a range when the client sent one: R2 reports `range` for the whole object otherwise.
    const ranged = method === 'GET' && request.headers.has('range');
    // HEAD also uses get(): a Response with a null body loses its content-length at the edge, while a body on a HEAD request is discarded by the runtime and the headers survive.
    const obj = await bucket.get(hash, ranged ? { range: request.headers } : undefined);
    if (!obj) return reply(404, 'blob not found');
    const headers = blobHeaders(obj);
    if (ranged && obj.range) {
      const end = obj.range.offset + obj.range.length - 1;
      headers['content-range'] = `bytes ${obj.range.offset}-${end}/${obj.size}`;
      headers['content-length'] = String(obj.range.length);
      return new Response(obj.body, { status: 206, headers });
    }
    headers['content-length'] = String(obj.size);
    return new Response(obj.body, { status: 200, headers });
  }
  if (method === 'PUT') {
    if (url.searchParams.has('url')) return reply(400, 'remote sources are not accepted on PUT');
    return store(hash);
  }
  if (method === 'DELETE') {
    const a = auth('delete', hash);
    if (!a.ok) return reply(a.status, a.reason);
    const obj = await bucket.head(hash);
    if (!obj) return reply(404, 'blob not found');
    if (obj.customMetadata?.pubkey !== a.pubkey) return reply(403, 'only the uploader can delete this blob');
    await bucket.delete(hash);
    return reply(204);
  }
  return reply(405, '', { allow });

  // BUD-06
  function preflight() {
    const sha = String(request.headers.get('x-sha-256') || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha)) return reply(400, 'X-SHA-256 must be a lowercase hex sha256');
    const len = Number(request.headers.get('x-content-length'));
    if (!len) return reply(411, 'X-Content-Length is required');
    if (len > maxBytes) return reply(413, tooLarge(maxBytes));
    const a = auth('upload', sha);
    if (!a.ok) return reply(a.status, a.reason);
    return reply(200);
  }

  // BUD-02 (PUT /upload) and BUD-13 (PUT /<sha256>)
  async function store(expected) {
    const declared = Number(request.headers.get('content-length'));
    if (declared > maxBytes) return reply(413, tooLarge(maxBytes));
    const buf = await request.arrayBuffer();
    if (buf.byteLength === 0) return reply(400, 'empty body');
    if (buf.byteLength > maxBytes) return reply(413, tooLarge(maxBytes));
    const sha = await sha256Hex(buf);
    if (expected && sha !== expected) return reply(409, 'body sha256 does not match the path');
    const a = auth('upload', sha);
    if (!a.ok) return reply(a.status, a.reason);
    const type = (request.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim().toLowerCase() || 'application/octet-stream';
    const existing = await bucket.head(sha);
    const uploaded = existing ? Number(existing.customMetadata?.uploaded) || now() : now();
    if (!existing) await bucket.put(sha, buf, { httpMetadata: { contentType: type }, customMetadata: { pubkey: a.pubkey, uploaded: String(uploaded) } });
    const t = existing ? existing.httpMetadata?.contentType || type : type;
    const ext = EXT[t] ? `.${EXT[t]}` : '';
    return json(existing ? 200 : 201, { url: `https://${host}/${sha}${ext}`, sha256: sha, size: existing ? existing.size : buf.byteLength, type: t, uploaded });
  }
}
