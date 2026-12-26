// LUNA over its local WebSocket, through Universal Audio's LUNA Builder SDK.
import { join } from 'node:path';
import { Luna } from '../../vendor/luna-sdk/index.js';
import { seekDisplay } from '../params.js';

const ORIGIN = '00000000000000000000000000000000';
const SKIP_TRACKS = new Set(['click', 'count_in', 'video', 'midi_matrix']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (v, d = 1) => (typeof v === 'number' ? Math.round(v * 10 ** d) / 10 ** d : null);
const clampPan = (v) => Math.max(-100, Math.min(100, v));

const GUARD = 0.02; // Seconds.
/** The value of an automation curve at a tick, or undefined if there is none. */
function curve(points, tick) {
  const next = points.findIndex((p) => p.tick >= tick);
  if (next <= 0) return (points[0] && next === 0 ? points[0] : points.at(-1))?.value;
  const a = points[next - 1], b = points[next];
  return a.value + (b.value - a.value) * ((tick - a.tick) / (b.tick - a.tick));
}

export class LunaDaw {
  id = 'luna';
  label = 'LUNA';
  marksAnywhere = true; // A checkpoint only reads where the undo history stands.
  /** `connect` is replaced by the demo and the tests. */
  constructor({ connect } = {}) {
    this.open = connect ?? (() => Luna.connect({ requestTimeoutMs: 20_000, log: () => {} }));
  }

  async client() {
    if (this.luna && this.luna.status.value !== 'closed') return this.luna;
    this.opening ??= (async () => {
      try {
        let timer;
        const luna = await Promise.race([this.open(), new Promise((_, no) => { timer = setTimeout(() => no(new Error('timeout')), 6000); })]).finally(() => clearTimeout(timer));
        this.luna = luna;
        return luna;
      } catch {
        throw new Error('LUNA is not reachable. Start LUNA 3.1.4 or newer on this computer and open a session.');
      } finally { this.opening = undefined; }
    })();
    return this.opening;
  }
  async session() {
    const luna = await this.client();
    try {
      const s = await luna.session();
      await s.ready();
      return s;
    } catch (e) {
      if (/NoSession|no session/i.test(`${e.name} ${e.message}`)) throw new Error('LUNA is running, but no session is open.');
      if (/timeout|closed|disconnect/i.test(`${e.name} ${e.message}`)) { this.luna?.close().catch(() => {}); this.luna = undefined; }
      throw e;
    }
  }
  async status() { const s = await this.session(); return { session: s.name.value, id: s.uid }; }
  async close() { await this.luna?.close().catch(() => {}); this.luna = undefined; }

  channels(s) {
    const tracks = s.tracks.items.filter((t) => !SKIP_TRACKS.has(t.trackType.value));
    const buses = s.buses.items.filter((b) => b.isMaster || b.isFolder || b.busType.value === 'aux');
    return [...tracks, ...buses].sort((a, b) => (a.isMaster ? 1 : 0) - (b.isMaster ? 1 : 0) || (a.order.value ?? 0) - (b.order.value ?? 0));
  }
  async channel(id) {
    const s = await this.session(), c = this.channels(s).find((x) => x.id === id);
    if (!c) throw new Error(`No channel ${id}`);
    return { s, c };
  }
  async slot(id, slotId) {
    const { s, c } = await this.channel(id);
    await c.effects.load();
    const slot = c.effects.byId(slotId);
    if (!slot || slot.isEmpty) throw new Error(`${c.name.value} has no plug-in in slot "${slotId}"`);
    await slot.controls.load();
    return { s, c, slot };
  }

  async overview() {
    const s = await this.session(), luna = this.luna;
    await Promise.all([s.musical.ready(), s.markers.load?.(), luna.plugins.load()]);
    const list = this.channels(s), t = s.musical.timeline;
    const channels = await Promise.all(list.map(async (c) => {
      await Promise.all([c.loadStrip(), c.effects.load(), c.outputs.load()]);
      const sends = c.outputs.items.filter((o) => o.isSend && o.assigned);
      await Promise.all(sends.map((o) => Promise.all([o.controls.load(), o.loadDestinations()])));
      const [pl, pr] = c.main.pans.map((p) => clampPan(Math.round((p.normalized.value ?? 0.5) * 200 - 100)));
      return {
        id: c.id, name: c.name.value, kind: c.isMaster ? 'master' : c.isFolder ? 'folder' : c.busType ? 'bus' : c.trackType.value,
        stereo: c.stemFormat.value !== 'mono', folder: c.folderUid.value ?? null,
        gain_db: round(c.gain.real.value), ...(pr === undefined ? { pan: pl } : { pan_left: pl, pan_right: pr }),
        mute: c.mute.on, solo: c.solo.on, automation: c.automationMode.value,
        output: c.main.destination.value?.name ?? null,
        inserts: c.effects.items.filter((e) => !e.isEmpty && !/^(record_fx|midi)/.test(e.id)).map((e) => ({
          slot: e.id, plugin: e.pluginName.value || luna.plugins.byId(e.pluginId.value)?.name.value || e.pluginId.value,
          preset: e.presetName.value || undefined, bypassed: e.bypassed.value === true, instrument: e.id === 'instrument', error: e.pluginError.value || undefined,
        })),
        sends: sends.map((o) => ({ id: o.id, to: o.destination.value?.name, to_id: o.busUid.value, gain_db: round(o.gain.real.value), pre_fader: o.preFader.on, mute: o.mute.on })),
      };
    }));
    // The song ends where the last clip on an active lane ends.
    let end = 0;
    await Promise.all(s.tracks.items.map(async (track) => {
      const lane = s.playlistFor(track);
      if (!lane) return;
      await lane.clips.load();
      for (const clip of lane.clips.items) if (!clip.muted.value) end = Math.max(end, clip.stop.value ?? 0);
    }));
    return {
      daw: this.label, name: s.name.value, tempo: round(s.transport.tempo.value ?? t.tempoAt(0)), length_s: round(t.seconds(end), 2),
      markers: (s.markers.sorted ?? []).map((m, i) => ({ name: m.name.value || `#${i + 1}`, sec: round(t.seconds(m.location.value), 2), bar: t.barBeat(m.location.value).bar })),
      channels,
    };
  }
  async barToSec(bar) {
    const s = await this.session();
    await s.musical.ready();
    return s.musical.timeline.seconds(s.musical.timeline.tickAt({ bar }));
  }

  async setMix(changes, label) {
    const s = await this.session(), all = this.channels(s);
    const plan = changes.map((ch) => ({ ch, c: all.find((x) => x.id === ch.id) }));
    await Promise.all(plan.map(({ c }) => c.loadStrip()));
    await s.transaction(label, async () => {
      for (const { ch, c } of plan) {
        if (ch.gain_db !== undefined) await c.gain.real.set(ch.gain_db);
        const pans = c.main.pans, put = (p, v) => p.normalized.set((clampPan(v) + 100) / 200);
        if (pans.length === 1) {
          if (ch.pan !== undefined) await put(pans[0], ch.pan);
        } else if (ch.pan !== undefined) {
          await put(pans[0], -100 + 2 * Math.max(0, ch.pan));
          await put(pans[1], 100 + 2 * Math.min(0, ch.pan));
        } else {
          if (ch.pan_left !== undefined) await put(pans[0], ch.pan_left);
          if (ch.pan_right !== undefined) await put(pans[1], ch.pan_right);
        }
        if (ch.mute !== undefined) await c.mute.real.set(ch.mute);
        if (ch.solo !== undefined) await c.solo.real.set(ch.solo);
      }
    });
    await this.luna.settled();
  }

  async createBus(name, label) {
    const s = await this.session();
    const bus = await s.newBus({ name, stemFormat: 'stereo' });
    return { id: bus.id };
  }
  async routeOutput(id, busId) {
    const { c } = await this.channel(id);
    await c.main.loadDestinations();
    await c.main.retarget(busId, 'Moonmix: Output');
  }
  async setSend(id, busId, o, label) {
    const { s, c } = await this.channel(id);
    await c.outputs.load();
    const sends = c.outputs.items.filter((x) => x.isSend).sort((a, b) => a.index - b.index);
    let send = sends.find((x) => x.busUid.value === busId);
    if (o.remove) { if (send) await send.unassign(); return; }
    const isNew = !send;
    send ??= sends.find((x) => !x.assigned);
    if (!send) throw new Error('All 8 sends of this channel are in use');
    if (isNew) await send.assign(busId);
    await send.controls.load();
    await s.transaction(label, async () => {
      if (o.gain_db !== undefined) await send.gain.real.set(o.gain_db);
      if (o.pre_fader !== undefined) await send.preFader.real.set(o.pre_fader);
      if (o.mute !== undefined) await send.mute.real.set(o.mute);
      else if (isNew) await send.mute.real.set(false);
    });
  }

  async listPlugins({ search, category, instruments, channelId, slot } = {}) {
    const s = await this.session();
    const rows = await this.luna.plugins.query({
      ...(search ? { search } : {}), ...(category ? { categories: [category] } : {}),
      insertType: instruments ? 'instrument' : slot ?? 'effect_0', sessionUid: s.uid, ...(channelId ? { channelUid: channelId } : {}),
    });
    return rows.map((p) => ({ id: p.pluginId, name: p.name, maker: p.manufacturer, categories: p.categories }));
  }
  async insertPlugin(id, pluginId, { slot, preset } = {}) {
    const { c } = await this.channel(id);
    await c.effects.load();
    const target = slot ? c.effects.byId(slot) : c.effectSlots.find((e) => e.isEmpty);
    if (!target) throw new Error(slot ? `No slot "${slot}" here` : 'All 8 insert slots are in use');
    // Swapping a loaded plug-in in place can crash LUNA 3.1.3: never do it.
    if (!target.isEmpty) throw new Error(`Slot "${target.id}" is in use. Remove the plug-in first or use a free slot.`);
    let presetUid;
    if (preset) {
      presetUid = (await this.luna.presets.find(pluginId, preset))?.uid;
      if (!presetUid) throw new Error(`No preset "${preset}" for this plug-in`);
    }
    await target.setPlugin(pluginId, { timeoutMs: 45_000, ...(presetUid ? { presetUid, presetName: preset } : {}) });
    return { slot: target.id };
  }
  async removePlugin(id, slotId) {
    const { slot } = await this.slot(id, slotId);
    await slot.clear();
    await Luna.settle(() => slot.isEmpty, 'remove plug-in', { refresh: () => slot.reload?.() });
    await sleep(1500); // Gives LUNA time before a new plug-in goes into the same slot.
  }
  async bypassPlugin(id, slotId, bypassed) { await (await this.slot(id, slotId)).slot.setBypassed(bypassed); }
  async movePlugin(id, slotId, to) {
    const { c, slot } = await this.slot(id, slotId);
    const target = c.effects.byId(to);
    if (!target) throw new Error(`No slot "${to}" here`);
    if (!target.isEmpty) throw new Error(`Slot "${to}" is in use`);
    await slot.moveTo(target);
  }

  async params(id, slotId) {
    const { slot } = await this.slot(id, slotId);
    return slot.params.map((p) => ({
      id: p.id, name: p.name.value, value: p.displayOrValue.value, normalized: round(p.normalized.value, 4),
      ...(p.discrete.value && p.displayValues.value?.length && p.displayValues.value.length <= 24 ? { choices: p.displayValues.value } : {}),
    }));
  }
  async setParams(id, slotId, changes) {
    const { slot } = await this.slot(id, slotId), out = [];
    for (const ch of changes) {
      const p = slot.params.find((x) => x.id === ch.id);
      const probe = async (n) => {
        await p.normalized.set(n);
        await this.luna.settled();
        await p.reload({ children: false, commands: false, flatvalue: true });
        return p.displayOrValue.value;
      };
      const before = { n: p.normalized.value, text: p.displayOrValue.value };
      let result;
      p.begin(); // One touch around the search, so it is one undo step.
      try {
        if (ch.normalized !== undefined) result = { normalized: ch.normalized, display: await probe(ch.normalized), exact: true };
        else {
          const choice = p.discrete.value ? (p.displayValues.value ?? []).findIndex((v) => v.toLowerCase() === String(ch.to).trim().toLowerCase()) : -1;
          if (choice >= 0) {
            await p.real.set(p.realValues.value[choice]);
            await this.luna.settled();
            result = { display: p.displayOrValue.value, exact: true };
          } else {
            result = await seekDisplay(ch.to, probe);
            if (result.normalized === null) result.display = await probe(before.n);
          }
        }
      } catch (e) {
        await p.normalized.set(before.n).catch(() => {});
        throw e;
      } finally { p.end(); }
      out.push({ param: p.name.value, before: before.text, now: result.display, ...(result.exact ? {} : { warning: result.normalized === null ? 'value not found, left unchanged' : 'closest value the plug-in allows' }) });
    }
    return out;
  }
  /** LUNA hands out no whole plug-in states, so a saved plug-in is the position of all its controls. */
  async savePlugin(id, slotId) {
    const { slot } = await this.slot(id, slotId);
    return { pluginId: slot.pluginId.value, bypassed: slot.bypassed.value === true, values: Object.fromEntries(slot.params.map((p) => [p.id, p.normalized.value]).filter(([, v]) => typeof v === 'number')) };
  }
  async loadPlugin(id, saved, slotId) {
    if (!slotId) {
      await this.client();
      await this.luna.plugins.load();
      if (!this.luna.plugins.byId(saved.pluginId)) throw new Error('not_installed');
      slotId = (await this.insertPlugin(id, saved.pluginId, /^effect_/.test(saved.slot ?? 'effect_') ? {} : { slot: saved.slot })).slot;
    }
    const { s, slot } = await this.slot(id, slotId);
    // Twice, because some controls only accept their value once another one is set.
    for (let i = 0; i < 2; i++) {
      const open = slot.params.filter((p) => Math.abs((saved.values[p.id] ?? p.normalized.value) - p.normalized.value) > 1e-4);
      if (!open.length) break;
      await s.transaction('Moonmix: Preset', async () => { for (const p of open) await p.normalized.set(saved.values[p.id]); });
      await this.luna.settled();
    }
    if (slot.bypassed.value !== saved.bypassed) await slot.setBypassed(saved.bypassed);
    return { slot: slotId };
  }
  async presets(id, slotId, search) {
    const { slot } = await this.slot(id, slotId);
    const rows = await this.luna.presets.query({ pluginId: slot.pluginId.value, ...(search ? { search } : {}), withTags: true, limit: 60 });
    return rows.map((p) => ({ name: p.name, tags: p.tags }));
  }
  async loadPreset(id, slotId, name) {
    const { slot } = await this.slot(id, slotId), preset = await this.luna.presets.find(slot.pluginId.value, name);
    if (!preset) throw new Error(`No preset "${name}"`);
    await slot.loadPreset(preset.uid);
  }

  /** The controls behind an automation target: two for the pan of a stereo channel. */
  async automated(id, target) {
    const { s, c } = await this.channel(id);
    await Promise.all([s.musical.ready(), c.loadStrip()]);
    if (target.what === 'gain') return { s, c, controls: [c.gain] };
    if (target.what === 'pan') return { s, c, controls: c.main.pans };
    const { slot } = await this.slot(id, target.slot);
    return { s, c, controls: slot.params.filter((p) => p.id === target.param) };
  }
  async writeAutomation(id, target, points) {
    const { s, c, controls } = await this.automated(id, target);
    for (const [i, control] of controls.entries()) {
      // LUNA stores its own units. The fader's are dB; for the rest, ask the control itself.
      const native = async (v) => {
        if (target.what === 'gain') return v;
        const pan = controls.length < 2 ? v : i === 0 ? -100 + 2 * Math.max(0, v) : 100 + 2 * Math.min(0, v);
        await control.normalized.set(target.what === 'pan' ? (clampPan(pan) + 100) / 200 : Math.max(0, Math.min(1, v)));
        await this.luna.settled();
        await control.reload({ children: false, commands: false, flatvalue: true });
        return control.value.value;
      };
      const now = target.what === 'gain' ? control.real.value : control.value.value;
      const before = control.normalized.value, pts = [];
      if (target.what !== 'gain') control.begin();
      try {
        for (const p of points) pts.push({ tick: Math.round(s.musical.timeline.tickAtSeconds(p.sec)), value: await native(p.value) });
      } finally {
        if (target.what !== 'gain') { await control.normalized.set(before); control.end(); }
      }
      await control.automation.load();
      // A curve goes on level beyond its last points, so the old value is pinned down on both sides: only the span changes.
      if (pts.length > 1) {
        const old = control.automation.breakpoints, tick = (sec) => Math.round(s.musical.timeline.tickAtSeconds(sec));
        const start = tick(Math.max(0, points[0].sec - GUARD)), stop = tick(points.at(-1).sec + GUARD);
        const left = curve(old, start) ?? now, right = curve(old, stop) ?? now;
        if (start < pts[0].tick) pts.unshift({ tick: start, value: left });
        if (stop > pts.at(-1).tick) pts.push({ tick: stop, value: right });
      }
      await control.automation.insert(pts, { startTick: pts[0].tick, stopTick: pts.at(-1).tick });
    }
    if (c.automationMode.value === 'off') await c.setAutomationMode('read');
  }
  async clearAutomation(id, target) {
    for (const control of (await this.automated(id, target)).controls) {
      await control.automation.load();
      const all = control.automation.breakpoints;
      if (all.length) await control.automation.clear(all[0].tick, all.at(-1).tick);
    }
  }

  async render({ ids, point = 'post_pan', startSec, stopSec, dir }) {
    const s = await this.session();
    await s.musical.ready();
    if (s.transport.playing.value) await s.transport.stop();
    const t = s.musical.timeline, files = ids.map((_, i) => join(dir, `${i}.wav`));
    const { render } = await s.bounce({
      channelUids: ids, outputPaths: files, recordPoint: point, name: 'Moonmix',
      range: { startTick: Math.round(t.tickAtSeconds(startSec)), stopTick: Math.round(t.tickAtSeconds(stopSec)) },
    });
    await render.done(3600_000);
    return files;
  }

  async checkpoint() {
    const s = await this.session();
    await this.luna.settled();
    await sleep(350); // LUNA records a control change shortly after the touch ends.
    return s.undoUid.value ?? ORIGIN;
  }
  /** Which of these states the undo history still holds, and which one is showing. */
  async locate(tokens) {
    const s = await this.session();
    await this.luna.settled();
    await sleep(350);
    await s.undoHistory.load();
    await s.undoHistory.membersReady();
    const row = (uid) => s.undoHistory.byId(uid)?.rowid.value, now = s.undoUid.value ?? ORIGIN, here = row(now);
    const alive = tokens.filter((t) => row(t) !== undefined);
    if (tokens.includes(now)) return { alive, current: now };
    return { alive, between: alive.some((t) => row(t) > here), below: alive.findLast((t) => row(t) <= here) };
  }
  async restore(token) { await (await this.session()).undoTo(token); }
}
