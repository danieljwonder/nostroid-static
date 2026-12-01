// Signer backends for the setup page. Both expose { kind, pubkey(), sign(event), close() }.
// The page only asks to sign kind 10002 and 10063; nothing else goes through here.
import { BunkerSigner, parseBunkerInput, BUNKER_REGEX } from 'nostr-tools/nip46';
import { generateSecretKey } from 'nostr-tools/pure';

export const ALLOWED_SIGN_KINDS = [10002, 10063];
const CLIENT_KEY = 'nostroid-setup-client-sk';
export function clearClientKey(storage) { try { storage?.removeItem(CLIENT_KEY); } catch {} }

export function nip07Signer(w = globalThis.window) {
  if (!w?.nostr) return null;
  return {
    kind: 'extension',
    pubkey: () => w.nostr.getPublicKey(),
    sign: e => { assertKind(e); return w.nostr.signEvent(e); },
    close: async () => {}
  };
}

/** Initial release deliberately accepts bunker:// only, without remote identity lookups. */
export const looksLikeBunker = s => BUNKER_REGEX.test(String(s).trim());

export function approvalUrl(value) {
  try { const u = new URL(value); return u.protocol === 'https:' ? u.href : null; } catch { return null; }
}

/** Client key in session storage; browser session restore may preserve it. */
export function sessionClientKey(storage) {
  const k = CLIENT_KEY;
  let have;
  try { have = storage?.getItem(k); } catch {}
  if (have && /^[0-9a-f]{64}$/.test(have)) return Uint8Array.from(have.match(/../g), h => parseInt(h, 16));
  const sk = generateSecretKey();
  try { storage?.setItem(k, [...sk].map(b => b.toString(16).padStart(2, '0')).join('')); } catch {}
  return sk;
}

export async function nip46Signer(input, { storage, pool, onauth, signal, appName = 'Nostroid setup' } = {}) {
  if (!looksLikeBunker(input)) throw new Error('not a valid bunker:// URI');
  const bp = await parseBunkerInput(String(input).trim());
  if (!bp || !/^[0-9a-f]{64}$/.test(bp.pubkey) || !bp.relays.length || !bp.relays.every(r => {
    try { return ['wss:', 'ws:'].includes(new URL(r).protocol); } catch { return false; }
  })) throw new Error('bunker:// URI needs a public key and at least one WebSocket relay');
  if (signal?.aborted) throw new Error('Connection cancelled');
  const sk = sessionClientKey(storage);
  const signer = BunkerSigner.fromBunker(sk, bp, { pool, onauth, timeout: 30000, authTimeout: 300000 });
  const cancel = () => { void signer.close(); };
  if (signal?.aborted) { await signer.close(); throw new Error('Connection cancelled'); }
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    await signer.connect({ name: appName });
    if (signal?.aborted) throw new Error('Connection cancelled');
  } catch (e) { await signer.close(); throw e; }
  finally { signal?.removeEventListener('abort', cancel); }
  return {
    kind: 'bunker',
    pubkey: () => signer.getPublicKey(),
    sign: e => { assertKind(e); return signer.signEvent(e); },
    close: () => signer.close()
  };
}

export function assertKind(e) {
  if (!ALLOWED_SIGN_KINDS.includes(e.kind)) throw new Error(`setup page will not sign kind ${e.kind}`);
}
