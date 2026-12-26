// Setting a plug-in parameter to what its display should read ("-18 dB", "2.5 kHz", "4:1").
const SCALE = { k: 1000, khz: 1000, hz: 1, ms: 1, s: 1000, sec: 1000, us: 0.001, 'µs': 0.001 };
export function parseDisplay(text) {
  if (typeof text === 'number') return text;
  const s = String(text ?? '').trim().replace(/[−–]/g, '-').toLowerCase();
  if (/^-\s*(inf|∞)/.test(s)) return -1e6;
  if (/^\+?\s*(inf|∞)/.test(s)) return 1e6;
  const pan = /^(l|r)\s*(\d+(?:\.\d+)?)$/.exec(s);
  if (pan) return (pan[1] === 'l' ? -1 : 1) * Number(pan[2]);
  if (/^\d+\s*\/\s*\d/.test(s)) return null; // A note length such as 1/8 is a name, not a number.
  const m = /^([+-]?\s*\d*[.,]?\d+)\s*([a-zµ]*)/.exec(s);
  if (!m) return null;
  const n = Number(m[1].replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n * (SCALE[m[2]] ?? 1) : null;
}

/**
 * Find the normalized value whose display matches `target`. `probe(n)` writes n and returns the
 * display text. Bisects, and scans first when the display does not run in one direction.
 */
export async function seekDisplay(target, probe) {
  const want = parseDisplay(target);
  if (want === null) {
    const text = String(target).trim().toLowerCase();
    let last, partial;
    for (let i = 0; i <= 100; i++) {
      const shown = String(await probe(i / 100)).trim();
      if (shown.toLowerCase() === text) return { normalized: i / 100, display: shown, exact: true };
      if (partial === undefined && shown.toLowerCase().includes(text)) partial = i / 100;
      last = shown;
    }
    if (partial !== undefined) return { normalized: partial, display: await probe(partial), exact: true };
    return { normalized: null, display: last, exact: false };
  }
  const at = async (n) => { const display = await probe(n); return { n, display, v: parseDisplay(display) }; };
  const close = (p) => p.v !== null && Math.abs(p.v - want) <= Math.max(Math.abs(want) < 1 ? 0.01 : 0.05, Math.abs(want) * 0.01);
  let lo = await at(0), hi = await at(1), best;
  const keep = (p) => { if (p.v !== null && (!best || Math.abs(p.v - want) < Math.abs(best.v - want))) best = p; return p; };
  keep(lo); keep(hi);
  const between = (a, b) => a.v !== null && b.v !== null && (a.v - want) * (b.v - want) <= 0;
  const bisect = async (a, b) => {
    for (let i = 0; i < 14 && !close(best); i++) {
      const m = keep(await at((a.n + b.n) / 2));
      if (m.v === null) break;
      if (between(a, m)) b = m; else a = m;
    }
  };
  if (between(lo, hi)) await bisect(lo, hi);
  if (!best || !close(best)) {
    let prev = lo;
    for (let i = 1; i <= 32 && !(best && close(best)); i++) {
      const p = keep(await at(i / 32));
      if (between(prev, p)) await bisect(prev, p);
      prev = p;
    }
  }
  if (!best) return { normalized: null, display: lo.display, exact: false };
  return { normalized: best.n, display: await probe(best.n), exact: close(best) };
}
