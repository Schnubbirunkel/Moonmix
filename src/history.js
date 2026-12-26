// Every state the AI has passed through, from the untouched session to the finished master.
// The states themselves live in the DAW's undo history; this keeps the way to them.
export class History {
  constructor({ load = () => null, save = () => {}, onLost = () => {} } = {}) { Object.assign(this, { load, save, onLost, key: undefined, points: [], pos: 0, ready: false }); }
  get tokens() { return this.points.map((p) => p.token); }
  store() { this.save({ key: this.key, points: this.points, pos: this.pos }); }
  /** Replace the list of states and say so if the user's own saved ones are gone. */
  keep(points) {
    const lost = this.points.filter((p) => p.saved && !points.includes(p)).map((p) => p.saved);
    this.points = points;
    if (lost.length) this.onLost(lost);
  }
  /** Forget what is known about the DAW's state: the user may have worked in it. */
  release() { this.ready = false; }

  /** Does the DAW still show one of the states we just had, though the song has a new name? */
  async same(daw) {
    if (!daw.pathIsId || this.daw !== daw || !this.points.length) return false;
    return (await daw.locate(this.tokens, this.pos)).current !== undefined;
  }

  /** Line up with what the DAW shows now, including edits the user made by hand. */
  async begin(daw) {
    if (this.ready && this.daw === daw) return;
    const { id, session } = await daw.status(), key = `${daw.id}:${id ?? session}`;
    if (this.key !== key) {
      const kept = this.load(key) ?? (await this.same(daw) ? { key, points: this.points, pos: this.pos } : null);
      Object.assign(this, kept?.key === key && Array.isArray(kept.points) ? { points: kept.points, pos: kept.pos } : { points: [], pos: 0 }, { key });
    }
    this.off = false; // Showing something between two known states, after undo in the DAW?
    if (this.points.length) {
      const { current, alive, between, below } = await daw.locate(this.tokens, this.pos);
      this.keep(this.points.filter((p) => alive.includes(p.token)));
      if (current !== undefined) this.pos = this.tokens.indexOf(current);
      else if (between) {
        this.pos = Math.max(0, below === undefined ? Math.min(this.pos, this.points.length - 1) : this.tokens.indexOf(below));
        this.off = true;
      }
      else if (this.points.length) {
        this.points.push({ token: await daw.checkpoint(), kind: 'hand' });
        this.pos = this.points.length - 1;
      }
    }
    if (!this.points.length) { this.points = [{ token: await daw.checkpoint(), kind: 'raw' }]; this.pos = 0; }
    this.daw = daw; this.ready = true;
    this.store();
  }
  /** Note the state after a change. Whatever had been undone before is gone, as in the DAW. */
  async add(daw, info) {
    const token = await daw.checkpoint();
    if (token === this.points[this.pos]?.token) return;
    this.keep(this.points.slice(0, this.pos + 1));
    this.off = false;
    this.points.push({ token, kind: 'step', ...info });
    this.pos++;
    this.store();
  }
  /** Keep what the DAW shows now, with everything the user changed by hand, under a name. */
  async name(daw, name) {
    this.release();
    await this.begin(daw);
    if (this.off) {
      // In REAPER a new mark here would cut off everything that can still be redone.
      if (!daw.marksAnywhere) throw new Error('save_between');
      this.points.splice(++this.pos, 0, { token: await daw.checkpoint(), kind: 'hand' });
      this.off = false;
    }
    for (const p of this.points) if (p.saved === name) delete p.saved;
    this.points[this.pos].saved = name;
    this.store();
  }
  unname(name) {
    for (const p of this.points) if (p.saved === name) delete p.saved;
    this.store();
  }
  async go(daw, index) {
    const target = this.points[index];
    if (!target) throw new Error('no_state');
    this.release();
    await this.begin(daw);
    const to = this.points.indexOf(target);
    if (to < 0) throw new Error('no_state');
    if (to !== this.pos || this.off) {
      await daw.restore(target.token);
      this.pos = to;
      this.off = false;
    }
    this.store();
  }
  /**
   * Raw, mix and master: the mix ends where work on the master channel first began.
   * Once the user has saved states of their own, mix and master mean the AI's last work.
   */
  view() {
    const own = this.points.some((p) => p.saved), last = own ? this.points.findLastIndex((p) => p.kind === 'step') : this.points.length - 1, first = this.points.findIndex((p) => p.master);
    const mix = first < 0 ? last : first - 1;
    return { pos: this.pos, points: this.points.map(({ token, ...p }) => p), marks: { raw: 0, mix: mix > 0 ? mix : null, master: first > 0 ? last : null } };
  }
}
