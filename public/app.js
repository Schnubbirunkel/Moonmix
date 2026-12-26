import { LANGUAGES } from './i18n.js';

// On the Mac the window itself is glass; see electron/main.js.
if (/Electron/.test(navigator.userAgent) && /Macintosh/.test(navigator.userAgent)) document.documentElement.classList.add('mac');
const $ = (s) => document.querySelector(s), token = $('meta[name=token]').content;
let state, lang = 'de', session, measured = new Map(), loadingRef = 0, measuring = false, moving = false;
const t = (k) => LANGUAGES[lang][k] ?? LANGUAGES.en[k] ?? k;
const fill = (key, values) => t(key).replace(/\{(\w)\}/g, (_, k) => values[k]);
const problem = (m) => { const key = Object.keys(LANGUAGES[lang]).find((k) => k === m || (/^[A-Z]/.test(k) && m.startsWith(k))); return key ? t(key) : m; };
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
async function api(method, name, data, headers = {}) {
  const raw = data instanceof Blob;
  const r = await fetch(`/api/${name}`, { method, headers: { 'x-moonmix': token, ...(raw ? {} : { 'content-type': 'application/json' }), ...headers }, body: method === 'GET' ? undefined : raw ? data : JSON.stringify(data ?? {}) });
  const out = await r.json();
  if (!r.ok) throw new Error(out.error);
  return out;
}
const fail = (e) => { add({ type: 'error', error: e.message }); };

/* ---------- Conversation ---------- */
function markdown(box, text) {
  box.replaceChildren();
  const inline = (parent, s) => { for (const part of s.split(/(\*\*[^*]+\*\*|`[^`]+`)/)) { if (part.startsWith('**') && part.length > 4) parent.append(el('strong', '', part.slice(2, -2))); else if (part.startsWith('`') && part.length > 2) parent.append(el('code', '', part.slice(1, -1))); else parent.append(part); } return parent; };
  let listBox, para;
  for (const line of text.split('\n')) {
    const item = /^\s*([-*•]|\d+[.)])\s+(.*)/.exec(line), head = /^#{1,6}\s+(.*)/.exec(line);
    if (item) { const tag = /\d/.test(item[1]) ? 'ol' : 'ul'; if (listBox?.localName !== tag) box.append(listBox = el(tag)); listBox.append(inline(el('li'), item[2])); para = undefined; continue; }
    listBox = undefined;
    if (head) { box.append(inline(el('h3'), head[1])); para = undefined; } else if (!line.trim()) para = undefined;
    else if (para) { para.append(el('br')); inline(para, line); } else box.append(para = inline(el('p'), line));
  }
}
function add(e) {
  const log = $('#log'), stick = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  log.querySelector('.hello')?.remove();
  let box;
  if (e.type === 'user') box = el('div', 'user', e.text);
  else if (e.type === 'text') { box = el('div', 'text'); box.raw = e.text; markdown(box, e.text); } else if (e.type === 'error') box = el('div', 'error', problem(e.error));
  else if (e.type === 'preset') {
    box = el('div', 'text');
    box.append(el('p', '', t('preset_done')));
    if (e.problems.length) { const items = el('ul'); items.append(...e.problems.map((p) => el('li', '', `${p.channel}, ${p.what}: ${problem(p.error)}`))); box.append(el('p', '', t('preset_problems')), items); }
  } else if (e.type === 'lost') box = el('div', 'tool', e.names.map((n) => fill('state_lost', { n })).join(' '));
  else if (e.type === 'stopped') box = el('div', 'tool', t('stopped'));
  else if (e.type === 'tool') {
    const open = [...log.querySelectorAll('.tool.start')].findLast((x) => x.name === e.name);
    box = open ?? el('div');
    box.name = e.name;
    box.className = `tool ${e.state}${e.writes ? ' writes' : ''}`;
    box.replaceChildren(el('span', '', [t(`t_${e.name}`), e.where].filter(Boolean).join(': ') + (e.error ? `. ${problem(e.error)}` : '')));
    if (open) return;
  } else return;
  log.append(box);
  if (stick || e.type === 'user') log.scrollTop = log.scrollHeight;
}
function onText(e) {
  const log = $('#log'), last = log.lastElementChild;
  if (e.fresh || !last?.classList.contains('text')) return add(e);
  const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  markdown(last, last.raw += e.text);
  if (stick) log.scrollTop = log.scrollHeight;
}

/* ---------- Session panel ---------- */
const num = (v, unit) => (v === null || v === undefined ? '–' : `${v.toLocaleString(lang, { maximumFractionDigits: 1 })} ${unit}`);
function drawSession() {
  $('#session-name').textContent = session?.name ?? t('no_session');
  $('#keep').hidden = !session;
  $('#session-info').textContent = session ? `${session.tempo} ${t('bpm')}, ${Math.floor(session.length_s / 60)}:${String(Math.round(session.length_s % 60)).padStart(2, '0')}${session.markers?.length ? `, ${session.markers.length} ${t(session.markers.length === 1 ? 'marker' : 'markers')}` : ''}` : '';
  $('#channels').replaceChildren(...(session?.channels ?? []).map((c) => {
    const m = measured.get(c.name), row = el('div', `channel ${c.kind}${c.mute ? ' off' : ''}`);
    row.append(el('b', '', c.name), el('span', 'num', m && !m.silent && !m.error ? `${num(m.lufs_integrated, 'LUFS')}${m.stale ? ` (${t('stale')})` : ''}` : ''));
    row.classList.toggle('stale', m?.stale === true);
    row.append(el('small', '', [`${t('fader')} ${num(c.gain_db, 'dB')}`, ...(c.inserts ?? []).map((i) => i.plugin)].join(' · ')));
    if (m?.band_balance_db) {
      const bars = el('div', 'bands');
      bars.title = Object.entries(m.band_balance_db).map(([k, v]) => `${k}: ${v} dB`).join('\n');
      for (const v of Object.values(m.band_balance_db)) { const b = el('i'); b.style.height = `${Math.max(2, 100 + (v ?? -99) * 2)}%`; bars.append(b); }
      row.append(bars);
    }
    return row;
  }));
}
async function loadSession() {
  const box = $('#status'), label = box.querySelector('span');
  label.textContent = t('loading');
  try {
    const got = await api('GET', 'session');
    session = got.session;
    if (!state.running && !moving) state.history = got.history;
    drawHistory();
    box.classList.add('ok');
    label.textContent = `${session.daw} ${t('connected')}`;
  } catch (e) { session = undefined; box.classList.remove('ok'); label.textContent = problem(e.message); }
  drawSession();
}

/* ---------- Dictating ---------- */
const LONGEST = 180, SILENT = 0.0005; // Seconds; the loudest level of an input nothing is plugged into.
let take; // The recording that runs, or the one being recognised.
const device = () => { try { return localStorage.getItem('microphone') ?? ''; } catch { return ''; } };
function drawSpeech() {
  const s = state.speech, mic = $('#mic'), secs = take?.started ? Math.floor((Date.now() - take.started) / 1000) : 0;
  mic.classList.toggle('live', Boolean(take?.started));
  mic.setAttribute('aria-pressed', Boolean(take?.started));
  mic.disabled = Boolean(take && !take.started);
  mic.querySelector('span').textContent = take?.started ? `${t('mic_stop')} ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}` : take ? t(take.busy ? 'mic_busy' : 'moving') : s.loading ? `${t('mic')} ${s.progress ?? 0} %` : t('mic');
  $('#mic-drop').hidden = !take?.started;
  $('#speech-text').textContent = fill('speech_text', { n: s.megabytes });
  $('#speech-progress').hidden = !s.loading;
  $('#speech-progress').value = s.progress ?? 0;
  $('#speech-note').textContent = s.loading ? fill('speech_loading', { p: s.progress ?? 0 }) : s.ready ? t('speech_done') : s.error ? t(s.error) : '';
  $('#speech-note').classList.toggle('bad', Boolean(s.error));
  $('#speech-load').hidden = s.ready || s.loading;
  $('#speech-later').textContent = t(s.loading || s.ready ? 'speech_hide' : 'later');
  $('#speech-state').textContent = t(s.ready ? 'speech_is_ready' : 'speech_is_missing');
  $('#speech-remove').hidden = !s.ready;
}
async function dictate() {
  if (take?.started) return take.recorder.stop();
  if (take) return;
  if (!state.speech.ready) { drawSpeech(); return $('#speech-dialog').showModal(); }
  const mine = (take = { chunks: [] });
  drawSpeech();
  try {
    const wish = { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true };
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { ...wish, ...(device() && { deviceId: { exact: device() } }) } }); } catch (e) {
      if (!device() || !['OverconstrainedError', 'NotFoundError'].includes(e.name)) throw e;
      stream = await navigator.mediaDevices.getUserMedia({ audio: wish }); // The chosen one is not connected.
    }
    api('POST', 'speech-warm').catch(() => {});
    mine.name = stream.getAudioTracks()[0].label;
    // Only for the level on the button. Without an output it stays clear of the interface the DAW is using.
    const context = new AudioContext({ sinkId: { type: 'none' } }), meter = context.createAnalyser(), wave = new Float32Array(meter.fftSize);
    context.createMediaStreamSource(stream).connect(meter);
    const recorder = (mine.recorder = new MediaRecorder(stream));
    const clock = setInterval(() => {
      meter.getFloatTimeDomainData(wave);
      const peak = wave.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
      $('#mic').style.setProperty('--level', Math.min(1, Math.sqrt(peak)).toFixed(2));
      drawSpeech();
      if (Date.now() - mine.started > LONGEST * 1000) recorder.stop();
    }, 100);
    recorder.ondataavailable = (e) => mine.chunks.push(e.data);
    recorder.onstop = () => { clearInterval(clock); for (const track of stream.getTracks()) track.stop(); void context.close(); void recognise(mine); };
    stream.getAudioTracks()[0].onended = () => { if (recorder.state !== 'inactive') recorder.stop(); }; // Unplugged.
    recorder.start();
    mine.started = Date.now();
  } catch (e) {
    take = undefined;
    add({ type: 'error', error: t({ NotAllowedError: state.platform === 'darwin' ? 'mic_blocked_mac' : 'mic_blocked', NotFoundError: 'mic_none' }[e.name] ?? 'mic_taken') });
  }
  drawSpeech();
}
async function recognise(mine) {
  mine.started = undefined; mine.busy = true;
  drawSpeech();
  try {
    if (mine.dropped) return;
    const audio = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(await new Blob(mine.chunks).arrayBuffer()), samples = audio.getChannelData(0);
    if (samples.every((v) => Math.abs(v) < SILENT)) throw new Error(fill('mic_silent', { n: mine.name }));
    const { text } = await api('POST', 'speech', new Blob([samples]));
    if (!text) throw new Error(t('mic_nothing'));
    // At the cursor, so that several takes and typing go together.
    const box = $('#text'), before = box.value.slice(0, box.selectionStart), after = box.value.slice(box.selectionEnd);
    box.setRangeText(`${before && !/\s$/.test(before) ? ' ' : ''}${text}${after && !/^\s/.test(after) ? ' ' : ''}`, box.selectionStart, box.selectionEnd, 'end');
    box.focus();
  } catch (e) { fail(e); } finally { take = undefined; drawSpeech(); }
}
async function drawMicrophones() {
  const list = $('#mic-device'), option = (value, text) => { const o = el('option', '', text); o.value = value; return o; };
  let found = [];
  try { found = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput' && d.deviceId && !['default', 'communications'].includes(d.deviceId)); } catch { /* Then only the default. */ }
  list.replaceChildren(option('', t('mic_default')), ...found.map((d, i) => option(d.deviceId, d.label || `${t('mic_device')} ${i + 1}`)));
  list.value = found.some((d) => d.deviceId === device()) ? device() : '';
}
$('#mic').onclick = dictate;
$('#mic-drop').onclick = () => { if (take?.started) { take.dropped = true; take.recorder.stop(); } };
$('#mic-device').onchange = (e) => { try { localStorage.setItem('microphone', e.target.value); } catch { /* Then it is the default next time. */ } };
$('#speech-later').onclick = () => $('#speech-dialog').close();
$('#speech-load').onclick = () => api('POST', 'speech-load').catch(fail);
$('#speech-remove').onclick = async () => { try { state = await api('POST', 'speech-remove'); drawSpeech(); } catch (e) { fail(e); } };

/* ---------- Everything else ---------- */
function draw() {
  const s = state.settings;
  lang = s.language || (navigator.language.startsWith('de') ? 'de' : 'en');
  document.documentElement.lang = lang;
  for (const e of document.querySelectorAll('[data-t]')) e.textContent = t(e.dataset.t);
  $('#status').title = t('refresh');
  $('#lang').textContent = lang === 'de' ? 'English' : 'Deutsch';
  $('#text').placeholder = t('placeholder');
  $('#provider').value = s.provider;
  $('#advise').checked = s.mode === 'advise';
  for (const b of $('#daw').children) { b.classList.toggle('on', b.dataset.daw === s.daw); b.setAttribute('aria-pressed', b.dataset.daw === s.daw); }
  const actions = ['check', 'mix', 'master', ...(state.references.length ? ['ref'] : [])].map((k) => { const b = el('button', '', t(`a_${k}`)); b.type = 'button'; b.onclick = () => send(t(`p_${k}`)); return b; });
  const fresh = el('button', 'quiet', t('new_chat'));
  fresh.type = 'button';
  fresh.onclick = async () => { try { state = await api('POST', 'new'); redraw(); } catch (e) { fail(e); } };
  $('#actions').replaceChildren(...actions, el('span', 'space'), fresh);
  $('#refs').replaceChildren(...state.references.map((r) => {
    const chip = el('span', '', `${r.name}, ${num(r.lufs_integrated, 'LUFS')}`), x = el('button', '', '×');
    x.setAttribute('aria-label', `${r.name}: ${t('cancel')}`);
    x.onclick = async () => { state = await api('POST', 'reference-remove', { name: r.name }); draw(); };
    chip.append(x);
    return chip;
  }), ...(loadingRef ? [el('span', '', t('analysing'))] : []));
  drawUpdate();
  drawSpeech();
  running();
}
function running() {
  $('#stop').hidden = !state.running;
  for (const b of document.querySelectorAll('#send, #actions button, #daw button, #provider, #advise, #measure, #open-settings')) b.disabled = state.running;
  $('#measure').disabled ||= measuring || moving;
  for (const b of $('#keep').children) b.disabled = state.running || measuring || moving;
  $('#use-preset').hidden = !state.presets.length;
  $('#send').disabled ||= moving;
  for (const b of $('#actions').children) if (b.localName === 'button') b.disabled ||= moving;
  drawHistory();
  $('#measure').textContent = t(measuring ? 'measuring' : 'measure');
}
function drawHistory() {
  const h = state.history, box = $('#history'), locked = state.running || moving;
  box.hidden = !(h?.points.length > 1 || h?.points.some((p) => p.saved));
  if (box.hidden) return;
  const last = h.points.length - 1;
  for (const b of $('#marks').children) {
    const at = h.marks[b.dataset.mark];
    b.disabled = locked || at === null;
    b.classList.toggle('on', at === h.pos);
    b.setAttribute('aria-pressed', at === h.pos);
    b.title = t(at === null ? `no_${b.dataset.mark}` : `${b.dataset.mark}_help`);
  }
  for (const b of document.querySelectorAll('.walk button')) b.disabled = locked || (['first', 'back'].includes(b.dataset.go) ? h.pos === 0 : h.pos === last);
  $('#where').textContent = moving ? t('moving') : `${h.pos} / ${last}`;
  $('#saved').replaceChildren(...h.points.flatMap((p, i) => {
    if (!p.saved) return [];
    const chip = el('span', i === h.pos ? 'on' : ''), go = el('button', '', p.saved), x = el('button', '', '×');
    go.disabled = x.disabled = locked;
    go.setAttribute('aria-pressed', i === h.pos);
    go.onclick = () => goTo(i);
    x.title = t('forget_state');
    x.setAttribute('aria-label', `${p.saved}: ${t('forget_state')}`);
    x.onclick = async () => { try { state.history = (await api('POST', 'forget-state', { name: p.saved })).history; drawHistory(); } catch (e) { fail(e); } };
    chip.append(go, x);
    return [chip];
  }));
  const ahead = savedAhead();
  $('#saved-note').textContent = ahead ? fill('saved_ahead', { n: ahead.saved }) : '';
  const items = [];
  let round;
  h.points.forEach((p, i) => {
    if (p.kind === 'step' && p.round !== round) { round = p.round; if (p.title) items.push(el('li', 'round', p.title)); }
    const b = el('button', i === h.pos ? 'now' : i > h.pos ? 'undone' : '', p.saved ? `★ ${p.saved}` : p.kind === 'raw' ? t('raw_point') : p.kind === 'hand' ? t('hand') : [t(`t_${p.tool}`), p.where].filter(Boolean).join(': '));
    b.disabled = locked;
    b.onclick = () => goTo(i);
    if (i === h.pos) b.setAttribute('aria-current', 'true');
    const li = el('li');
    li.append(b);
    items.push(li);
  });
  const steps = $('#steps'), top = steps.scrollTop;
  steps.replaceChildren(...items);
  steps.scrollTop = top;
}
/** The newest saved state after the one that is showing. New work from here would cut it off. */
const savedAhead = () => state.history?.points.findLast((p, i) => p.saved && i > state.history.pos);
/** Ask a question in a dialog; the answer is the value of the button. */
function ask(id) {
  const d = $(id);
  d.returnValue = 'cancel';
  d.showModal();
  return new Promise((r) => d.addEventListener('close', () => r(d.returnValue), { once: true }));
}
/** Before anything is changed from an earlier state: may the saved states after it go? */
async function clearWay() {
  const ahead = savedAhead();
  if (!ahead) return true;
  $('#lose-title').textContent = fill('lose_title', { n: ahead.saved });
  $('#lose-jump').textContent = fill('lose_jump', { n: ahead.saved });
  const answer = await ask('#lose-dialog');
  if (answer !== 'jump') return answer === 'anyway';
  await goTo(state.history.points.indexOf(ahead));
  return !savedAhead(); // If it did not work, the reason is in the conversation.
}

/* ---------- Presets ---------- */
const toggle = (text, checked) => { const row = el('label', 'check'), box = el('input'); box.type = 'checkbox'; box.checked = checked; row.append(box, el('span', '', text)); return [row, box]; };
async function savePreset() {
  await loadSession(); // The plug-ins as they are now.
  if (!session) return;
  const marks = state.history?.marks, boxes = [], mix = $('#preset-mix'), master = $('#preset-master');
  $('#preset-name').value = session.name;
  $('#preset-name').setAttribute('aria-label', t('save_name'));
  mix.checked = marks?.mix != null || marks?.master == null;
  master.checked = marks?.master != null || marks?.mix == null;
  const groups = session.channels.map((c) => {
    const items = c.inserts.filter((i) => !i.instrument).map((i) => { const [row, box] = toggle(i.plugin, true); boxes.push({ box, key: `${c.id}/${i.slot}` }); return row; });
    return { c, nodes: items.length ? [el('b', '', c.name), ...items] : [] };
  });
  const show = () => {
    const nodes = groups.filter(({ c }) => (c.kind === 'master' ? master : mix).checked).flatMap((g) => g.nodes);
    $('#preset-list').replaceChildren(...nodes);
    $('#preset-plugins').hidden = !nodes.length;
    $('#preset-dialog .main').disabled = !mix.checked && !master.checked;
  };
  mix.onchange = master.onchange = show;
  show();
  const answer = ask('#preset-dialog');
  $('#preset-name').select();
  if (await answer !== 'save') return;
  try { await api('POST', 'preset-save', { name: $('#preset-name').value, mix: mix.checked, master: master.checked, without: boxes.filter((b) => !b.box.checked).map((b) => b.key) }); } catch (e) { fail(e); }
}
async function usePreset() {
  const names = $('#use-name'), note = $('#use-note'), go = $('#use-go'), mix = $('#use-mix'), master = $('#use-master');
  let picks = [], turn = 0;
  const check = () => {
    const chosen = picks.map((p) => p.value).filter((v) => v && v !== 'new'), twice = mix.checked && new Set(chosen).size < chosen.length;
    $('#use-map').hidden = !mix.checked;
    note.textContent = twice ? t('preset_twice') : '';
    note.classList.toggle('bad', twice);
    go.disabled = twice || !(mix.checked || master.checked);
  };
  const show = async () => {
    const mine = ++turn;
    go.disabled = true; picks = [];
    $('#use-map').replaceChildren();
    note.classList.remove('bad'); note.textContent = t('loading');
    let plan;
    try { plan = await api('POST', 'preset-plan', { name: names.value }); } catch (e) { if (mine === turn) { note.classList.add('bad'); note.textContent = problem(e.message); $('#use-mix-row').hidden = $('#use-master-row').hidden = true; } return; }
    if (mine !== turn) return;
    const has = (kind) => plan.channels.some((c) => (c.kind === 'master') === kind);
    $('#use-mix-row').hidden = !(mix.checked = has(false));
    $('#use-master-row').hidden = !(master.checked = has(true));
    picks = plan.channels.map((c, i) => {
      if (c.kind === 'master') return { value: 'master' };
      const s = el('select'), option = (value, text) => { const o = el('option', '', text); o.value = value; s.append(o); };
      option('', t('preset_skip'));
      if (c.kind === 'bus') option('new', t('preset_new_bus'));
      for (const x of plan.targets) option(x.id, x.name);
      s.value = plan.map[i];
      s.onchange = check;
      const row = el('label');
      row.append(el('span', '', c.name), s, ...(c.plugins.length ? [el('small', '', c.plugins.join(' · '))] : []));
      $('#use-map').append(row);
      return s;
    });
    note.textContent = '';
    check();
  };
  const fillNames = () => { names.replaceChildren(...state.presets.map((p) => { const o = el('option', '', p.name); o.value = p.name; return o; })); };
  names.onchange = show;
  mix.onchange = master.onchange = check;
  $('#use-delete').textContent = t('preset_delete');
  $('#use-delete').onclick = async (e) => {
    // The second click deletes, so that a slip does not.
    if (e.target.dataset.sure !== names.value) { e.target.dataset.sure = names.value; e.target.textContent = t('preset_delete_sure'); return; }
    delete e.target.dataset.sure;
    e.target.textContent = t('preset_delete');
    try { state.presets = (await api('POST', 'preset-delete', { name: names.value })).presets; } catch (x) { note.textContent = problem(x.message); return; }
    running();
    if (!state.presets.length) return $('#use-dialog').close('cancel');
    fillNames(); void show();
  };
  names.addEventListener('change', () => { delete $('#use-delete').dataset.sure; $('#use-delete').textContent = t('preset_delete'); });
  names.setAttribute('aria-label', t('use_preset'));
  delete $('#use-delete').dataset.sure;
  fillNames();
  const answer = ask('#use-dialog');
  void show();
  if (await answer !== 'use' || !await clearWay()) return;
  try { await api('POST', 'preset-apply', { name: names.value, map: picks.map((p) => p.value), mix: mix.checked, master: master.checked }); } catch (e) { fail(e); }
}
async function saveState() {
  const names = state.history?.points.map((p) => p.saved) ?? [], field = $('#save-name');
  let name = t('my_state');
  for (let i = 2; names.includes(name); i++) name = `${t('my_state')} ${i}`;
  field.value = name;
  field.setAttribute('aria-label', t('save_name'));
  const answer = ask('#save-dialog');
  field.select();
  if (await answer !== 'save' || !field.value.trim()) return;
  moving = true; running();
  try { state.history = (await api('POST', 'save-state', { name: field.value })).history; } catch (e) { fail(e); }
  moving = false; running();
}
async function goTo(index) {
  if (moving || state.running || index === null) return;
  moving = true; running();
  try { await api('POST', 'goto', { index }); } catch (e) { fail(e); }
  moving = false; running();
}
function redraw() {
  draw(); // First, because it sets the language.
  drawLog();
}
function drawLog() {
  const log = $('#log');
  log.replaceChildren();
  state.log.forEach(add);
  if (!state.log.length) { const h = el('div', 'hello'); h.append(el('h2', '', t('hello_title')), el('p', '', t('hello'))); log.append(h); }
}
async function send(text) {
  if (!text.trim() || state.running || moving) return;
  if (state.settings.mode === 'edit' && !await clearWay()) return;
  try { await api('POST', 'chat', { text }); if ($('#text').value === text) $('#text').value = ''; } catch (e) { fail(e); }
}
async function save(changes) { try { state = await api('POST', 'settings', changes); redraw(); } catch (e) { fail(e); redraw(); } }

/** The browser decodes MP3, M4A, FLAC and the rest; the program gets plain 32-bit WAV. */
async function toWav(file) {
  let audio;
  try { audio = await new OfflineAudioContext(2, 1, 48000).decodeAudioData(await file.arrayBuffer()); } catch { throw new Error('decode'); }
  const n = audio.length, c = Math.min(2, audio.numberOfChannels), head = new DataView(new ArrayBuffer(44)), str = (o, s) => [...s].forEach((x, i) => head.setUint8(o + i, x.charCodeAt(0)));
  str(0, 'RIFF'); head.setUint32(4, 36 + n * c * 4, true); str(8, 'WAVEfmt '); head.setUint32(16, 16, true); head.setUint16(20, 3, true); head.setUint16(22, c, true);
  head.setUint32(24, 48000, true); head.setUint32(28, 48000 * c * 4, true); head.setUint16(32, c * 4, true); head.setUint16(34, 32, true); str(36, 'data'); head.setUint32(40, n * c * 4, true);
  const data = new Float32Array(n * c);
  for (let k = 0; k < c; k++) { const x = audio.getChannelData(k); for (let i = 0; i < n; i++) data[i * c + k] = x[i]; }
  return new Blob([head, data]);
}
async function addFiles(files) {
  for (const f of files) {
    loadingRef++; draw();
    try { state = await api('POST', 'reference', await toWav(f), { 'x-name': encodeURIComponent(f.name.replace(/\.[^.]+$/, '')) }); } catch (e) { fail(e); }
    loadingRef--; draw();
  }
}

$('#composer').onsubmit = (e) => { e.preventDefault(); void send($('#text').value); };
$('#text').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send($('#text').value); } };
$('#stop').onclick = () => api('POST', 'stop').catch(fail);
$('#attach').onclick = () => $('#file').click();
$('#file').onchange = async (e) => { const files = [...e.target.files]; e.target.value = ''; await addFiles(files); };
$('#provider').onchange = (e) => save({ provider: e.target.value });
$('#advise').onchange = (e) => save({ mode: e.target.checked ? 'advise' : 'edit' });
$('#lang').onclick = () => save({ language: lang === 'de' ? 'en' : 'de' }).then(loadSession);
$('#status').onclick = loadSession;
for (const b of $('#daw').children) b.onclick = async () => { measured.clear(); session = undefined; await save({ daw: b.dataset.daw }); await loadSession(); };
for (const b of $('#marks').children) b.onclick = () => goTo(state.history.marks[b.dataset.mark]);
for (const b of document.querySelectorAll('.walk button')) b.onclick = () => { const { pos, points } = state.history; void goTo({ first: 0, back: pos - 1, next: pos + 1, last: points.length - 1 }[b.dataset.go]); };
$('#save-state').onclick = saveState;
$('#save-preset').onclick = savePreset;
$('#use-preset').onclick = usePreset;
$('#measure').onclick = async () => { measuring = true; running(); try { await api('POST', 'measure'); } catch (e) { fail(e); } measuring = false; running(); };
let drags = 0;
const hasFiles = (e) => e.dataTransfer?.types.includes('Files');
addEventListener('dragenter', (e) => { if (hasFiles(e)) { drags++; $('#drop').hidden = false; } });
addEventListener('dragleave', (e) => { if (hasFiles(e) && --drags <= 0) { drags = 0; $('#drop').hidden = true; } });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => { e.preventDefault(); drags = 0; $('#drop').hidden = true; void addFiles([...e.dataTransfer.files]); });

/* ---------- Settings ---------- */
const dialog = $('#settings'), form = dialog.querySelector('form'), note = (id, text, good) => { const n = $(id); n.textContent = text; n.className = `note ${good ? 'good' : 'bad'}`; };
const values = () => {
  const f = form.elements, out = { reaperDir: f.reaperDir.value.trim(), claudeModel: f.claudeModel.value.trim(), agyModel: f.agyModel.value.trim(), openaiUrl: f.openaiUrl.value.trim(), openaiModel: f.openaiModel.value.trim(), openaiContext: Number(f.openaiContext.value) || 64, allowInstruments: f.allowInstruments.checked };
  if (f.openaiKey.value) out.openaiKey = f.openaiKey.value.trim();
  return out;
};
const INSTALL = {
  claude: ['curl -fsSL https://claude.ai/install.sh | bash', 'irm https://claude.ai/install.ps1 | iex'],
  agy: ['curl -fsSL https://antigravity.google/cli/install.sh | bash', 'irm https://antigravity.google/cli/install.ps1 | iex'],
};
/** Ready-made commands to install and sign in to a missing program. */
function drawCommands(box, missing) {
  const win = state.platform === 'win32', tool = box.dataset.tool;
  const line = (text) => {
    const row = el('div'), copy = el('button', '', t('copy'));
    copy.type = 'button';
    copy.onclick = async () => { try { await navigator.clipboard.writeText(text); } catch { getSelection().selectAllChildren(row.firstChild); document.execCommand('copy'); } copy.textContent = t('copied'); setTimeout(() => { copy.textContent = t('copy'); }, 1500); };
    row.append(el('code', '', text), copy);
    return row;
  };
  box.replaceChildren(...(missing ? [el('p', '', t(win ? 'step_win' : 'step_mac')), line(INSTALL[tool][win ? 1 : 0]), el('p', '', t('step_login'))] : []), login(tool));
}
function login(tool) {
  const b = el('button', '', t('login'));
  b.type = 'button';
  b.onclick = async () => {
    try { state = await api('GET', 'state'); drawSettings(); await api('POST', 'login', { tool }); say(t('login_open')); } catch (e) { say(problem(e.message)); }
    function say(text) { const box = $(`.command[data-tool=${tool}]`); box.querySelector('.said')?.remove(); box.append(el('p', 'said', text)); }
  };
  const row = el('div');
  row.append(b);
  return row;
}
function drawSettings() {
  const p = state.providers;
  drawCommands($('.command[data-tool=claude]'), !p.claude);
  drawCommands($('.command[data-tool=agy]'), !p.agy);
  $('#claude-help').textContent = t(p.claude ? 'claude_ok' : 'claude_missing');
  $('#gemini-help').textContent = t(!p.agy ? 'agy_missing' : p.agySetUp ? 'agy_ok' : 'agy_setup');
  $('#setup-gemini').textContent = t(p.agySetUp ? 'agy_off' : 'agy_on');
}
$('#open-settings').onclick = async () => {
  try { state = await api('GET', 'state'); } catch (e) { return fail(e); }
  const f = form.elements, s = state.settings;
  for (const k of ['reaperDir', 'claudeModel', 'agyModel', 'openaiUrl', 'openaiModel', 'openaiContext']) f[k].value = s[k];
  f.reaperDir.placeholder = state.reaperDir;
  f.openaiKey.value = ''; f.openaiKey.placeholder = s.hasOpenaiKey ? t('key_saved') : '';
  f.allowInstruments.checked = s.allowInstruments;
  $('#reaper-note').textContent = $('#models-note').textContent = $('#check-note').textContent = '';
  drawSettings();
  void drawMicrophones();
  dialog.returnValue = '';
  dialog.showModal();
};
dialog.onclose = () => { if (dialog.returnValue === 'save') void save(values()).then(loadSession); };
$('#setup-reaper').onclick = async () => { try { state = await api('POST', 'settings', { reaperDir: form.elements.reaperDir.value.trim() }); await api('POST', 'reaper'); note('#reaper-note', t('reaper_done'), true); } catch (e) { note('#reaper-note', problem(e.message)); } };
$('#setup-gemini').onclick = async () => { try { state = await api('POST', 'gemini', { on: !state.providers.agySetUp }); drawSettings(); } catch (e) { $('#gemini-help').textContent = e.message; } };
$('#load-models').onclick = async () => {
  try {
    const { openaiUrl, openaiKey } = values();
    state = await api('POST', 'settings', { openaiUrl, ...(openaiKey ? { openaiKey } : {}) });
    const { models } = await api('GET', 'models');
    $('#models').replaceChildren(...models.map((m) => { const o = el('option'); o.value = m; return o; }));
    if (!form.elements.openaiModel.value && models.length === 1) form.elements.openaiModel.value = models[0];
    note('#models-note', `${models.length} ${t('models_found')}`, true);
  } catch (e) { note('#models-note', problem(e.message)); }
};

/* ---------- Updates ---------- */
const sheet = $('#update-dialog');
/** Release notes hold German, a line, then English, each with a part about installing that is not needed here. */
function ownNotes(text) {
  const parts = text.replace(/\r/g, '').split(/\n---+\n/), own = parts[lang === 'de' ? 0 : 1] ?? parts[0];
  return own.split(/\n\*\*Install(?:ieren)?\*\*/)[0].split('\n').filter((l) => !/^(##? |!\[)/.test(l)).join('\n').trim();
}
function drawUpdate() {
  const u = state.update, ready = Boolean(u?.latest), working = ['downloading', 'installing'].includes(u?.status);
  $('#version').hidden = !u;
  if (!u) return;
  $('#version-text').textContent = fill('update_version', { v: u.version });
  $('#update').hidden = !ready;
  if (!ready) return;
  $('#update').textContent = u.status === 'downloading' ? `${t('update')} ${u.progress} %` : `${t('update')} ${u.latest}`;
  $('#update-title').textContent = fill('update_title', { v: u.latest });
  markdown($('#update-notes'), ownNotes(u.notes));
  $('#update-progress').hidden = !working;
  if (u.status === 'installing') $('#update-progress').removeAttribute('value'); else $('#update-progress').value = u.progress ?? 0;
  const text = u.status === 'downloading' ? fill('update_loading', { p: u.progress }) : u.status === 'installing' ? t('update_installing') : u.error ? problem(u.error) : t('update_restart');
  $('#update-note').textContent = text;
  $('#update-note').classList.toggle('bad', Boolean(u.error) && !working);
  $('#update-now').disabled = working;
}
$('#update').onclick = () => { drawUpdate(); sheet.showModal(); };
$('#update-later').onclick = () => sheet.close();
$('#update-now').onclick = async () => { try { await api('POST', 'update'); } catch (e) { state.update.error = e.message; drawUpdate(); } };
$('#check-update').onclick = async () => {
  const button = $('#check-update'), box = $('#check-note');
  button.disabled = true; box.className = 'note'; box.textContent = t('update_checking');
  try {
    state.update = (await api('POST', 'update-check')).update;
    drawUpdate();
    if (state.update.latest) { box.textContent = ''; sheet.showModal(); } else note('#check-note', t('update_current'), true);
  } catch (e) { note('#check-note', problem(e.message)); }
  button.disabled = false;
};
// The conversation runs behind the glass of the input field, so it needs to know its height.
new ResizeObserver(() => {
  const log = $('#log'), end = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  $('#chat').style.setProperty('--dock', `${$('#dock').offsetHeight}px`);
  if (end) log.scrollTop = log.scrollHeight;
}).observe($('#dock'));

/* ---------- Start ---------- */
state = await api('GET', 'state');
redraw();
void loadSession();
let refresh;
const events = new EventSource(`/api/events?token=${token}`);
events.onmessage = ({ data }) => {
  const e = JSON.parse(data);
  if (e.type === 'chat') { state.log = e.log; drawLog(); measured.clear(); drawSession(); } else if (e.type === 'presets') { state.presets = e.presets; running(); } else if (e.type === 'speech') { state.speech = e.speech; drawSpeech(); } else if (e.type === 'update') { state.update = e.update; drawUpdate(); } else if (e.type === 'text') { state.log.push(e); onText(e); } else if (e.type === 'running') { state.running = e.running; if (e.history) state.history = e.history; running(); } else if (e.type === 'measured') { for (const r of e.rows) measured.set(r.name, r); drawSession(); } else if (e.type === 'session_changed') { state.history = e.history; drawHistory(); for (const m of measured.values()) m.stale = true; clearTimeout(refresh); refresh = setTimeout(loadSession, 1200); } else add(e);
};
let lost = false;
events.onerror = () => { lost = true; };
events.onopen = async () => { if (lost) { lost = false; state = await api('GET', 'state'); redraw(); void loadSession(); } };
