// Lightweight local vector index — no model, no network.
// Text is turned into a hashed bag-of-words vector (feature hashing) and
// compared with cosine similarity. Good enough to retrieve relevant files /
// chat turns for the agent, and works fully offline.

const DIM = 256;

function tokenize(text) {
  const s = String(text || '').toLowerCase();
  const out = [];
  const re = /[a-z0-9_]+/g;
  let m;
  while ((m = re.exec(s))) {
    const w = m[0];
    if (w.length > 40) out.push(w.slice(0, 40));
    else if (w.length > 1) out.push(w);
  }
  // CJK: individual chars + bigrams, so Chinese queries still match.
  const cjk = s.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || [];
  for (let i = 0; i < cjk.length; i++) {
    out.push(cjk[i]);
    if (i + 1 < cjk.length) out.push(cjk[i] + cjk[i + 1]);
  }
  return out;
}

function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function embed(text) {
  const v = new Float32Array(DIM);
  const counts = new Map();
  for (const w of tokenize(text)) counts.set(w, (counts.get(w) || 0) + 1);
  for (const [w, c] of counts) {
    const h = hash(w);
    const weight = 1 + Math.log(c);
    v[h % DIM] += weight;
    v[(h >>> 8) % DIM] -= weight * 0.5;
    v[(h >>> 16) % DIM] += weight * 0.25;
  }
  let norm = 0;
  for (let i = 0; i < DIM; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < DIM; i++) v[i] /= norm;
  return v;
}

export function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < DIM; i++) s += a[i] * b[i];
  return s;
}

function snippet(text, query, width = 160) {
  const src = String(text || '').replace(/\s+/g, ' ').trim();
  if (!src) return '';
  const terms = tokenize(query).filter(t => t.length > 1).slice(0, 8);
  let at = -1;
  for (const t of terms) {
    const i = src.toLowerCase().indexOf(t.toLowerCase());
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  if (at < 0) at = 0;
  const start = Math.max(0, at - Math.floor(width / 3));
  return (start > 0 ? '…' : '') + src.slice(start, start + width) + (start + width < src.length ? '…' : '');
}

export class ContextIndex {
  constructor() {
    this.docs = [];
    this.byId = new Map();
  }

  add(id, text, meta = {}) {
    const body = String(text || '');
    if (!body.trim()) return;
    const doc = {
      id,
      text: body.slice(0, 12000),
      vec: embed(body.slice(0, 12000)),
      meta
    };
    if (this.byId.has(id)) {
      const i = this.docs.findIndex(d => d.id === id);
      if (i >= 0) this.docs[i] = doc;
    } else {
      this.docs.push(doc);
    }
    this.byId.set(id, doc);
  }

  remove(id) {
    const i = this.docs.findIndex(d => d.id === id);
    if (i >= 0) this.docs.splice(i, 1);
    this.byId.delete(id);
  }

  clear() {
    this.docs = [];
    this.byId.clear();
  }

  get size() { return this.docs.length; }

  search(query, topK = 6) {
    const qv = embed(query);
    return this.docs
      .map(d => ({ doc: d, score: cosine(qv, d.vec) }))
      .filter(x => x.score > 0.02)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)
      .map(x => ({
        id: x.doc.id,
        score: x.score,
        snippet: snippet(x.doc.text, query),
        meta: x.doc.meta
      }));
  }
}
