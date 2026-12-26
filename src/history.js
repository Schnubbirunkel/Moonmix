// Every state the AI has passed through, from the untouched session to the finished master.
// The states themselves live in the DAW's undo history; this keeps the way to them.
export class History {
  constructor({ load = () => null, save = () => {} } = {}) { Object.assign(this, { load, save, key: undefined, points: [], pos: 0, ready: false }); }
  get tokens() { return this.points.map((p) => p.token); }
  store() { this.save({ key: this.key, points: this.points, pos: this.pos }); }
  /** Forget what is known about the DAW's state: the user may have worked in it. */
  release() { this.ready = false; }

  /** Line up with what the DAW shows now, including edits the user made by hand. */
  async begin(daw) {
    if (this.ready && this.daw === daw) return;
    const { id, session } = await daw.status(), key = `${daw.id}:${id ?? session}`;
    if (this.key !== key) {
      const kept = this.load();
      Object.assign(this, kept?.key === key && Array.isArray(kept.points) ? { points: kept.points, pos: kept.pos } : { points: [], pos: 0 }, { key });
    }
    if (this.points.length) {
      const { current, alive, between, below } = await daw.locate(this.tokens, this.pos);
      this.points = this.points.filter((p) => alive.includes(p.token));
      if (current !== undefined) this.pos = this.tokens.indexOf(current);
      else if (between) this.pos = Math.max(0, below === undefined ? Math.min(this.pos, this.points.length - 1) : this.tokens.indexOf(below));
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
    this.points.length = this.pos + 1;
    this.points.push({ token, kind: 'step', ...info });
    this.pos++;
    this.store();
  }
  async go(daw, index) {
    const target = this.points[index];
    if (!target) throw new Error('no_state');
    this.release();
    await this.begin(daw);
    const to = this.points.indexOf(target);
    if (to < 0) throw new Error('no_state');
    if (to !== this.pos) {
      await daw.restore(target.token);
      this.pos = to;
    }
    this.store();
  }
  /** Raw, mix and master: the mix ends where work on the master channel first began. */
  view() {
    const last = this.points.length - 1, first = this.points.findIndex((p) => p.master);
    const mix = first < 0 ? last : first - 1;
    return { pos: this.pos, points: this.points.map(({ token, ...p }) => p), marks: { raw: 0, mix: mix > 0 ? mix : null, master: first > 0 ? last : null } };
  }
}
