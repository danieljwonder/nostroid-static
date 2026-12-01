// Minimal R2Bucket stand-in for tests: head/get/put/delete with httpMetadata, customMetadata and byte ranges.
export function memoryBucket() {
  const m = new Map();
  const meta = (k, v) => ({ key: k, size: v.body.byteLength, httpMetadata: v.httpMetadata, customMetadata: v.customMetadata, httpEtag: `"${k.slice(0, 16)}"` });
  return {
    async head(k) { const v = m.get(k); return v ? meta(k, v) : null; },
    async get(k, opts = {}) {
      const v = m.get(k); if (!v) return null;
      let body = v.body, range;
      const r = opts.range instanceof Headers ? opts.range.get('range') : null;
      const mm = r && r.match(/^bytes=(\d+)-(\d*)$/);
      // Like R2: when a Headers object is passed without a Range header, `range` still describes the whole object.
      if (opts.range instanceof Headers && !mm) range = { offset: 0, length: body.byteLength };
      if (mm) {
        const s = Number(mm[1]); const e = mm[2] === '' ? body.byteLength - 1 : Math.min(Number(mm[2]), body.byteLength - 1);
        body = body.slice(s, e + 1); range = { offset: s, length: e - s + 1 };
      }
      return { ...meta(k, v), body, range };
    },
    async put(k, body, o = {}) { m.set(k, { body, httpMetadata: o.httpMetadata || {}, customMetadata: o.customMetadata || {} }); },
    async delete(k) { m.delete(k); },
    size() { return m.size; }
  };
}
