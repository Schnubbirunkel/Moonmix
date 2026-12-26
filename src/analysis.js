// Loudness (ITU-R BS.1770-4 / EBU R128), true peak, dynamics, spectrum and stereo image.
export const BANDS = [
  ['sub', 20, 60], ['bass', 60, 120], ['upper_bass', 120, 250], ['low_mid', 250, 500], ['mid', 500, 1000],
  ['high_mid', 1000, 2500], ['presence', 2500, 5000], ['sibilance', 5000, 9000], ['air', 9000, 20000],
];
const db = (p) => (p > 0 ? 10 * Math.log10(p) : -Infinity);
const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

function kWeight(fs) {
  let f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
  let K = Math.tan(Math.PI * f0 / fs);
  const Vh = 10 ** (G / 20), Vb = Vh ** 0.4996667741545416;
  let a0 = 1 + K / Q + K * K;
  const s1 = [(Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0];
  f0 = 38.13547087602444; Q = 0.5003270373238773; K = Math.tan(Math.PI * f0 / fs); a0 = 1 + K / Q + K * K;
  return [s1, [1, -2, 1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0]];
}

/** Mean K-weighted power per 100 ms step, summed over channels. */
function stepPowers(channels, fs) {
  const hop = Math.round(fs / 10), n = channels[0].length, steps = Math.floor(n / hop);
  const out = new Float64Array(steps), [p, q] = kWeight(fs);
  for (const x of channels) {
    let a1 = 0, a2 = 0, b1 = 0, b2 = 0;
    for (let s = 0, i = 0; s < steps; s++) {
      let sum = 0;
      for (const end = i + hop; i < end; i++) {
        const v = x[i], y = p[0] * v + a1;
        a1 = p[1] * v - p[3] * y + a2; a2 = p[2] * v - p[4] * y;
        const z = q[0] * y + b1;
        b1 = q[1] * y - q[3] * z + b2; b2 = q[2] * y - q[4] * z;
        sum += z * z;
      }
      out[s] += sum / hop;
    }
  }
  return out;
}
const LUFS = (p) => -0.691 + db(p);
function windows(steps, len) {
  const out = [];
  let sum = 0;
  for (let i = 0; i < steps.length; i++) {
    sum += steps[i];
    if (i >= len) sum -= steps[i - len];
    if (i >= len - 1) out.push(Math.max(0, sum) / len);
  }
  return out;
}
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
function gated(blocks, relative) {
  const abs = blocks.filter((p) => LUFS(p) > -70);
  if (!abs.length) return { value: -Infinity, kept: [] };
  const gate = LUFS(mean(abs)) + relative;
  const kept = abs.filter((p) => LUFS(p) > gate);
  return { value: LUFS(mean(kept)), kept };
}

const OS = 4, TAPS = 12;
const PHASES = Array.from({ length: OS - 1 }, (_, k) => Array.from({ length: TAPS }, (_, t) => {
  const d = t - TAPS / 2 + 1 - (k + 1) / OS, w = 0.5 + 0.5 * Math.cos(Math.PI * d / (TAPS / 2));
  return Math.sin(Math.PI * d) / (Math.PI * d) * w;
}));
function truePeak(channels, peak) {
  let max = peak;
  const near = peak * 0.6;
  for (const x of channels) for (let i = TAPS; i < x.length - TAPS; i++) {
    if (Math.abs(x[i]) < near) continue;
    for (const h of PHASES) {
      let v = 0;
      for (let t = 0; t < TAPS; t++) v += h[t] * x[i + t - TAPS / 2 + 1];
      v = Math.abs(v);
      if (v > max) max = v;
    }
  }
  return max;
}

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1, step = n / len;
    for (let k = 0; k < half; k++) {
      const wr = COS[k * step], wi = -SIN[k * step];
      for (let i = k; i < n; i += len) {
        const j = i + half, tr = re[j] * wr - im[j] * wi, ti = re[j] * wi + im[j] * wr;
        re[j] = re[i] - tr; im[j] = im[i] - ti; re[i] += tr; im[i] += ti;
      }
    }
  }
}
const N = 8192;
const COS = Float64Array.from({ length: N / 2 }, (_, i) => Math.cos(2 * Math.PI * i / N));
const SIN = Float64Array.from({ length: N / 2 }, (_, i) => Math.sin(2 * Math.PI * i / N));
const HANN = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));

function spectrum(channels, fs) {
  const [L, R = L] = channels, frames = Math.floor(L.length / N), stride = Math.max(1, Math.ceil(frames / 1500));
  const mid = new Float64Array(BANDS.length), side = new Float64Array(BANDS.length);
  const re = new Float64Array(N), im = new Float64Array(N);
  const band = Int8Array.from({ length: N / 2 }, (_, k) => BANDS.findIndex(([, lo, hi]) => k * fs / N >= lo && k * fs / N < hi));
  for (let f = 0; f < frames; f += stride) {
    // Mid in the real part, side in the imaginary part: one transform for both.
    for (let i = 0, o = f * N; i < N; i++, o++) { re[i] = (L[o] + R[o]) / 2 * HANN[i]; im[i] = (L[o] - R[o]) / 2 * HANN[i]; }
    fft(re, im);
    for (let k = 1; k < N / 2; k++) {
      const b = band[k];
      if (b < 0) continue;
      const m = N - k, a = re[k] + re[m], c = im[k] - im[m], d = im[k] + im[m], e = re[m] - re[k];
      mid[b] += a * a + c * c; side[b] += d * d + e * e;
    }
  }
  const total = mid.reduce((s, v) => s + v, 0) + side.reduce((s, v) => s + v, 0);
  const balance = {}, width = {};
  BANDS.forEach(([name], i) => {
    const p = mid[i] + side[i];
    balance[name] = total > 0 ? r1(Math.max(-99, db(p / total))) : null;
    width[name] = p > 0 ? Math.round(100 * side[i] / p) : 0;
  });
  return { balance, width, side: total > 0 ? Math.round(100 * side.reduce((s, v) => s + v, 0) / total) : 0 };
}

export function analyze({ channels, sampleRate }, { timeline = false } = {}) {
  const [L, R] = channels, n = L.length;
  let peak = 0, over = 0, sum = 0, ll = 0, rr = 0, lr = 0;
  for (const x of channels) for (let i = 0; i < n; i++) {
    const a = Math.abs(x[i]);
    if (a > peak) peak = a;
    if (a >= 1) over++;
    sum += a * a;
  }
  if (R) for (let i = 0; i < n; i++) { ll += L[i] * L[i]; rr += R[i] * R[i]; lr += L[i] * R[i]; }
  const duration = r1(n / sampleRate);
  if (!(peak > 1e-5)) return { silent: true, duration_s: duration };
  const steps = stepPowers(channels, sampleRate), momentary = windows(steps, 4), shortTerm = windows(steps, 30);
  // R128 blocks overlap by 75 %: every 100 ms step starts one.
  const integrated = gated(momentary, -10).value;
  const lra = gated(shortTerm, -20).kept.map(LUFS).sort((a, b) => a - b);
  const tp = truePeak(channels, peak), rms = db(sum / (n * channels.length));
  const active = momentary.filter((p) => LUFS(p) > integrated - 20);
  const spec = spectrum(channels, sampleRate);
  const result = {
    duration_s: duration,
    lufs_integrated: r1(integrated),
    lufs_short_term_max: shortTerm.length ? r1(LUFS(shortTerm.reduce((a, b) => Math.max(a, b), 0))) : null,
    loudness_range_lu: lra.length > 1 ? r1(lra[Math.floor(lra.length * 0.95)] - lra[Math.floor(lra.length * 0.1)]) : null,
    true_peak_dbtp: r1(20 * Math.log10(tp)),
    rms_db: r1(rms),
    crest_db: r1(20 * Math.log10(peak) - rms),
    active_percent: momentary.length ? Math.round(100 * active.length / momentary.length) : 100,
    band_balance_db: spec.balance,
  };
  if (over) result.samples_over_0dbfs = over;
  if (R) Object.assign(result, { correlation: ll && rr ? r2(lr / Math.sqrt(ll * rr)) : 0, left_minus_right_db: Math.max(-99, Math.min(99, r1(db(ll / rr)) ?? (ll > rr ? 99 : -99))), side_percent: spec.side, band_width_percent: spec.width });
  if (timeline) {
    const size = Math.max(10, Math.ceil(steps.length / 24)), points = [];
    for (let i = 0; i < steps.length; i += size) points.push({ sec: r1(i / 10), lufs: r1(Math.max(-70, LUFS(mean([...steps.slice(i, i + size)])))) });
    result.loudness_over_time = points;
  }
  return result;
}

/** What to change in `mix` to come closer to `ref`; positive = the mix needs more. */
export function compare(mix, ref) {
  const d = (k) => (mix[k] == null || ref[k] == null ? null : r1(ref[k] - mix[k]));
  const bands = {}, width = {};
  for (const [b] of BANDS) {
    if (mix.band_balance_db?.[b] != null && ref.band_balance_db?.[b] != null) bands[b] = r1(ref.band_balance_db[b] - mix.band_balance_db[b]);
    if (mix.band_width_percent && ref.band_width_percent) width[b] = ref.band_width_percent[b] - mix.band_width_percent[b];
  }
  return {
    meaning: 'reference minus mix. Positive: the mix needs more of it. Band values are relative to each song\'s own total level, so loudness does not distort them.',
    loudness_lu: d('lufs_integrated'), loudness_range_lu: d('loudness_range_lu'), crest_db: d('crest_db'), true_peak_db: d('true_peak_dbtp'),
    band_balance_db: bands, band_width_percent: width, side_percent: mix.side_percent == null || ref.side_percent == null ? null : ref.side_percent - mix.side_percent,
  };
}
