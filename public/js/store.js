import { api } from './api.js';
import { debounce } from './dom.js';
import { getBoard } from './core/boards.js';
import { resolveControls, getControlColor, setControlColor } from './core/project.js';
import { withBrightness, withSaturation, sameColor, isOff, rgbToHsv, hsvToRgb } from './core/color.js';

const LOCAL_KEY = 'rgbcs:v1';
const RETRY_MS = 5000;

/** The server (or the proxy in front of it) is away, e.g. while the container updates. */
const isOutage = (err) => err.status === 0 || (err.status >= 502 && err.status <= 504);

function loadLocal() {
  try {
    return JSON.parse(localStorage.getItem(LOCAL_KEY)) || {};
  } catch {
    return {};
  }
}

function saveLocal(patch) {
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify({ ...loadLocal(), ...patch }));
  } catch {
    // private mode or storage disabled: preferences just won't stick
  }
}

class History {
  constructor(limit = 200) {
    this.limit = limit;
    this.past = [];
    this.future = [];
  }
  record(snapshot) {
    this.past.push(snapshot);
    if (this.past.length > this.limit) this.past.shift();
    this.future = [];
  }
  clear() {
    this.past = [];
    this.future = [];
  }
}

const clone = (v) => structuredClone(v);

export class Store {
  constructor() {
    const local = loadLocal();
    this.listeners = new Map();
    this.info = null;
    this.settings = null;
    this.layout = null;
    this.controls = [];
    this.controlById = new Map();
    this.projects = [];
    this.project = null;
    this.status = 'unpublished';
    this.frameIndex = 0;
    this.selection = new Set();
    this.primary = null;
    this.tool = 'select';
    this.color = local.color || { r: 0, g: 0, b: 255 };
    this.keepBrightness = local.keepBrightness ?? true;
    this.recent = local.recent || [];
    this.schemeSort = local.schemeSort || 'recent';
    this.applyAll = false;
    this.playing = false;
    this.saveState = 'saved';
    this.history = new History();
    this.layoutHistory = new History(100);
    this.gesture = null;
    this.editVersion = 0;
    this.savedVersion = 0;
    this.layoutVersion = 0;
    this.savedLayoutVersion = 0;
    this.scheduleSave = debounce(() => this.unsaved && this.saveProject(), 700);
    this.scheduleLayoutSave = debounce(() => this.flushLayout(), 600);
  }

  // --- events ---------------------------------------------------------------

  on(topic, fn) {
    if (!this.listeners.has(topic)) this.listeners.set(topic, new Set());
    this.listeners.get(topic).add(fn);
    return () => this.listeners.get(topic).delete(fn);
  }

  emit(...topics) {
    for (const topic of topics) for (const fn of this.listeners.get(topic) || []) fn();
  }

  // --- loading --------------------------------------------------------------

  async boot() {
    const [info, settings, layout, projects] = await Promise.all([api.info(), api.settings(), api.layout(), api.projects()]);
    this.info = info;
    this.settings = settings;
    this.setLayout(layout, { save: false });
    this.projects = projects;
  }

  /** Re-read server facts (folders, permissions). Emits 'info' when something changed. */
  async refreshInfo() {
    const info = await api.info();
    const changed = JSON.stringify(info) !== JSON.stringify(this.info);
    this.info = info;
    if (changed) this.emit('info');
    return info;
  }

  get board() {
    return getBoard(this.layout?.board);
  }

  get frame() {
    return this.project?.frames[this.frameIndex] || null;
  }

  setLayout(layout, { save = true, record = false } = {}) {
    if (record && this.layout) this.layoutHistory.record(clone(this.layout));
    this.layout = layout;
    this.controls = resolveControls(layout);
    this.controlById = new Map(this.controls.map((c) => [c.id, c]));
    // Controls that were removed or lost their light can't stay selected.
    for (const id of [...this.selection]) if (!this.controlById.get(id)?.pins) this.selection.delete(id);
    if (!this.selection.has(this.primary)) this.primary = [...this.selection].at(-1) ?? null;
    if (save) {
      this.layoutVersion++;
      this.scheduleLayoutSave();
    }
    this.emit('layout');
  }

  /** The layout has edits the server doesn't have yet. */
  get layoutUnsaved() {
    return this.layoutVersion !== this.savedLayoutVersion;
  }

  /** Save the layout now if it changed. Problems are reported with 'layout-error', never thrown. */
  flushLayout(options) {
    this.scheduleLayoutSave.cancel();
    // One request at a time, so an older layout can't land on top of a newer one.
    this.layoutSaving = (this.layoutSaving || Promise.resolve()).then(() => this.layoutUnsaved && this.saveLayout(options));
    return this.layoutSaving;
  }

  async saveLayout({ retry = false } = {}) {
    clearTimeout(this.layoutRetry);
    const version = this.layoutVersion;
    try {
      await api.saveLayout(this.layout);
      this.savedLayoutVersion = version;
    } catch (err) {
      this.layoutError = err;
      if (!retry) this.emit('layout-error');
      if (isOutage(err)) this.layoutRetry = setTimeout(() => this.flushLayout({ retry: true }), RETRY_MS);
    }
  }

  undoLayout() {
    if (!this.layoutHistory.past.length) return;
    this.layoutHistory.future.push(clone(this.layout));
    this.setLayout(this.layoutHistory.past.pop());
  }

  redoLayout() {
    if (!this.layoutHistory.future.length) return;
    this.layoutHistory.past.push(clone(this.layout));
    this.setLayout(this.layoutHistory.future.pop());
  }

  async refreshProjects() {
    this.projects = await api.projects();
    // The open scheme's file may have been deleted or put back meanwhile.
    const open = this.projects.find((p) => p.id === this.project?.id);
    if (open && open.status !== this.status) {
      this.status = open.status;
      this.emit('status');
    }
    this.emit('projects');
  }

  // --- scheme list order -------------------------------------------------------

  setSchemeSort(mode) {
    this.schemeSort = mode;
    saveLocal({ schemeSort: mode });
    this.emit('projects');
  }

  /** Schemes in the order the sidebar shows them. */
  sortedProjects() {
    const list = this.projects.slice();
    const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    const recent = (a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt));
    switch (this.schemeSort) {
      case 'name':
        return list.sort((a, b) => byName(a, b) || recent(a, b));
      case 'file':
        return list.sort((a, b) => a.fileName.localeCompare(b.fileName, undefined, { numeric: true }) || byName(a, b));
      case 'published':
        return list.sort((a, b) => String(b.publishedAt || '').localeCompare(String(a.publishedAt || '')) || byName(a, b));
      case 'custom': {
        // Schemes made since the order was last arranged go on top.
        const order = new Map((this.settings?.schemeOrder || []).map((id, i) => [id, i]));
        return list.sort((a, b) => (order.get(a.id) ?? -1) - (order.get(b.id) ?? -1) || recent(a, b));
      }
      default:
        return list.sort(recent);
    }
  }

  /** Move a scheme to `toIndex` in the sidebar. Switches to the custom order; returns true if it wasn't already. */
  async moveScheme(id, toIndex) {
    const ids = this.sortedProjects().map((p) => p.id);
    const from = ids.indexOf(id);
    if (from < 0) return false;
    ids.splice(from, 1);
    ids.splice(Math.max(0, Math.min(ids.length, toIndex)), 0, id);
    const switched = this.schemeSort !== 'custom';
    this.settings = { ...this.settings, schemeOrder: ids };
    this.schemeSort = 'custom';
    saveLocal({ schemeSort: 'custom' });
    this.emit('projects');
    await this.saveSettings({ schemeOrder: ids });
    return switched;
  }

  /**
   * Switch to a scheme. With autosave off the caller has already asked whether
   * to save the current one; `discard` drops its unsaved edits.
   */
  async openProject(id, { discard = false } = {}) {
    // When schemes are clicked in quick succession only the last one opens.
    const request = (this.openRequest = {});
    if (this.project?.id === id) return;
    const { project, status } = await api.project(id);
    // After fetching, so edits made while waiting are saved too.
    if (!discard) await this.autoFlush();
    if (this.openRequest !== request) return;
    if (!discard && this.autosave && this.unsaved) throw this.saveError;
    this.setProject(project, status);
    saveLocal({ lastProject: id });
  }

  /** Load the open scheme again as the server has it, dropping local edits. */
  async reloadProject() {
    const { id } = this.project;
    const { project, status } = await api.project(id);
    if (this.project?.id === id) this.setProject(project, status);
  }

  closeProject() {
    this.openRequest = null;
    this.setProject(null, 'unpublished');
  }

  setProject(project, status) {
    this.scheduleSave.cancel();
    clearTimeout(this.saveRetry);
    this.project = project;
    this.status = status;
    this.frameIndex = 0;
    this.selection.clear();
    this.primary = null;
    this.gesture = null;
    this.history.clear();
    this.editVersion = this.savedVersion = 0;
    this.saveState = 'saved';
    this.emit('project', 'frame', 'selection', 'history', 'save', 'status');
  }

  get lastProjectId() {
    return loadLocal().lastProject;
  }

  // --- editing --------------------------------------------------------------

  snapshot() {
    return { frames: clone(this.project.frames), frameIndex: this.frameIndex };
  }

  beginGesture() {
    this.gesture = { recorded: false };
  }

  endGesture() {
    this.gesture = null;
  }

  /** Run fn(frames) as one undoable edit of the current scheme. */
  changeFrames(fn, { record = true } = {}) {
    if (!this.project) return;
    if (record && !(this.gesture && this.gesture.recorded)) {
      const snap = this.snapshot();
      this.history.record(snap);
      if (this.gesture) {
        this.gesture.recorded = true;
        this.gesture.base = snap.frames;
      }
    }
    fn(this.project.frames);
    // Listeners read the current frame, so it has to exist before they're told.
    this.frameIndex = Math.min(this.frameIndex, this.project.frames.length - 1);
    this.markDirty();
    this.emit('frame', 'history');
  }

  /** Frames an edit should touch: the current one, or all of them. */
  targetFrames() {
    return this.applyAll ? this.project.frames : [this.frame];
  }

  markDirty() {
    this.editVersion++;
    this.saveState = 'dirty';
    this.emit('save');
    if (this.autosave) this.scheduleSave();
  }

  undo() {
    if (!this.project || !this.history.past.length) return;
    this.history.future.push(this.snapshot());
    this.restore(this.history.past.pop());
  }

  redo() {
    if (!this.project || !this.history.future.length) return;
    this.history.past.push(this.snapshot());
    this.restore(this.history.future.pop());
  }

  restore(snap) {
    this.project.frames = snap.frames;
    this.frameIndex = Math.min(snap.frameIndex, snap.frames.length - 1);
    // Undo in the middle of a drag: the rest of the drag is a new edit.
    if (this.gesture) this.beginGesture();
    this.syncColorFromSelection();
    this.markDirty();
    this.emit('frame', 'project', 'history');
  }

  setMeta(patch) {
    Object.assign(this.project, patch);
    this.markDirty();
    this.emit('project');
  }

  setFrameIndex(i) {
    if (!this.project) return;
    const next = Math.max(0, Math.min(this.project.frames.length - 1, i));
    if (next === this.frameIndex) return;
    this.frameIndex = next;
    this.syncColorFromSelection();
    this.emit('frame');
  }

  colorOf(controlId, pins = this.frame?.pins) {
    const c = this.controlById.get(controlId);
    return c && pins ? getControlColor(pins, c.pins) : null;
  }

  // --- selection & colour -----------------------------------------------------

  select(ids, mode = 'replace') {
    const lit = ids.filter((id) => this.controlById.get(id)?.pins);
    if (mode === 'replace') this.selection = new Set(lit);
    else if (mode === 'add') lit.forEach((id) => this.selection.add(id));
    else if (mode === 'toggle') lit.forEach((id) => (this.selection.has(id) ? this.selection.delete(id) : this.selection.add(id)));
    if (lit.length && (mode !== 'toggle' || this.selection.has(lit.at(-1)))) this.primary = lit.at(-1);
    if (!this.selection.has(this.primary)) this.primary = [...this.selection].at(-1) ?? null;
    this.syncColorFromSelection();
    this.emit('selection');
  }

  syncColorFromSelection() {
    if (!this.primary) return;
    const rgb = this.colorOf(this.primary);
    if (rgb && !isOff(rgb)) this.setBrush({ r: rgb.r, g: rgb.g, b: rgb.b });
  }

  setBrush(rgb) {
    if (sameColor(rgb, this.color)) return;
    this.color = { r: rgb.r, g: rgb.g, b: rgb.b };
    saveLocal({ color: this.color });
    this.emit('color');
  }

  /**
   * Colour picked in the UI. With a selection it is applied straight away;
   * mode 'brightness' keeps each button's own hue; mode 'hue' turns each
   * button's own hue by `shift` degrees; mode 'saturation' sets each
   * button's saturation to `saturation` (0-1), keeping its own hue and
   * brightness (greys take `hue`).
   */
  applyColor(rgb, { mode = 'set', shift = 0, hue, saturation } = {}) {
    this.setBrush(rgb);
    if (!this.selection.size || !this.project) return;
    const ids = [...this.selection];
    const v = Math.max(rgb.r, rgb.g, rgb.b);
    const brush = rgbToHsv(rgb);
    hue ??= brush.h;
    saturation ??= brush.s;
    this.changeFrames(() => {
      // Brightness, hue and saturation drags work from the colours at the
      // start of the drag, so going down to 0 and back up doesn't lose each
      // button's own hue, and turning the hue doesn't pile up rounding errors.
      const base = this.gesture?.base;
      for (const frame of this.targetFrames()) {
        const source = base?.[this.project.frames.indexOf(frame)]?.pins || frame.pins;
        for (const id of ids) {
          const c = this.controlById.get(id);
          if (!c?.pins) continue;
          let next = rgb;
          if (mode === 'brightness') {
            const own = getControlColor(source, c.pins);
            next = withBrightness(isOff(own) ? rgb : own, v);
          } else if (mode === 'hue') {
            // Off, white and greys have no hue to turn, so they take the brush.
            const hsv = rgbToHsv(getControlColor(source, c.pins));
            if (hsv.v && hsv.s >= 0.05) next = hsvToRgb({ ...hsv, h: hsv.h + shift });
          } else if (mode === 'saturation') {
            // Off takes the brush; greys take the brush's hue.
            const own = getControlColor(source, c.pins);
            if (!isOff(own)) next = withSaturation(own, saturation, hue);
          }
          setControlColor(frame.pins, c.pins, next);
        }
      }
    });
  }

  paint(ids, rgb = this.color) {
    const targets = ids.filter((id) => this.controlById.get(id)?.pins);
    if (!targets.length || !this.project) return;
    const apply = (pins) => {
      for (const id of targets) setControlColor(pins, this.controlById.get(id).pins, rgb);
      return pins;
    };
    const needed = this.targetFrames().some((f) => apply(f.pins.slice()).some((v, i) => v !== f.pins[i]));
    if (!needed) return;
    this.changeFrames(() => this.targetFrames().forEach((f) => apply(f.pins)));
  }

  rememberColor(rgb = this.color) {
    if (isOff(rgb)) return;
    const color = { r: rgb.r, g: rgb.g, b: rgb.b };
    // Fine-tuning (a few degrees of hue, a notch of brightness) updates the
    // latest entry instead of filling the list with near-copies.
    const [latest, ...rest] = this.recent;
    const nudge = latest && Math.abs(latest.r - color.r) + Math.abs(latest.g - color.g) + Math.abs(latest.b - color.b) <= 24;
    const others = (nudge ? rest : this.recent).filter((c) => !sameColor(c, color));
    this.recent = [color, ...others].slice(0, 12);
    saveLocal({ recent: this.recent });
    this.emit('recent');
  }

  setKeepBrightness(on) {
    this.keepBrightness = on;
    saveLocal({ keepBrightness: on });
    this.emit('color');
  }

  setTool(tool) {
    if (this.tool === tool) return;
    this.previousTool = this.tool;
    this.tool = tool;
    this.emit('tool');
  }

  // --- saving -----------------------------------------------------------------

  async saveProject({ retry = false } = {}) {
    if (!this.project) return;
    if (this.saving) {
      this.saveAgain = true;
      return;
    }
    this.saving = true;
    clearTimeout(this.saveRetry);
    let conflict = false;
    const version = this.editVersion;
    const project = this.project;
    this.saveState = 'saving';
    this.emit('save');
    try {
      const res = await api.saveProject(project);
      if (this.project !== project) return;
      project.rev = res.project.rev;
      project.updatedAt = res.project.updatedAt;
      this.status = res.status;
      this.savedVersion = version;
      this.saveState = this.editVersion === version ? 'saved' : 'dirty';
      this.updateSummary(project, res.status);
      if (res.warnings?.length) this.lastWarnings = res.warnings;
      this.emit('save', 'status', 'warnings');
    } catch (err) {
      if (this.project !== project) return;
      conflict = err.code === 'conflict';
      this.saveState = 'error';
      this.saveError = err;
      this.emit('save');
      if (conflict) this.emit('conflict');
      else if (!retry) this.emit('error'); // a retry that fails again is no news
      if (this.autosave && isOutage(err)) this.saveRetry = setTimeout(() => this.unsaved && this.saveProject({ retry: true }), RETRY_MS);
    } finally {
      this.saving = false;
      const again = this.saveAgain || (this.autosave && this.saveState === 'dirty' && this.project === project);
      this.saveAgain = false;
      // After a conflict the user decides first.
      if (again && !conflict) this.scheduleSave();
    }
  }

  /** Saves the scheme on its own unless turned off in Settings; Save (Ctrl+S) always works. */
  get autosave() {
    return this.settings?.autosave !== false;
  }

  /** The open scheme has edits the server doesn't have yet. */
  get unsaved() {
    return Boolean(this.project) && this.editVersion !== this.savedVersion;
  }

  /** Save now if autosave is on (leaving the page, switching views); otherwise leave the edits alone. */
  async autoFlush() {
    if (this.autosave) await this.flushSave();
  }

  /** Drop the scheduled save and wait for one that's already on its way. */
  async settleSave() {
    this.scheduleSave.cancel();
    while (this.saving) await new Promise((r) => setTimeout(r, 50));
  }

  /** Save now, including edits made while saving. Leaves `unsaved` true if it failed. */
  async flushSave() {
    do {
      await this.settleSave();
      if (!this.unsaved) return;
      await this.saveProject();
    } while (this.unsaved && this.saveState !== 'error');
  }

  /** Save over whatever the server has, after a conflict. */
  async forceSave() {
    await this.settleSave();
    const project = this.project;
    const version = this.editVersion;
    const res = await api.saveProject({ ...project, rev: undefined }, true);
    if (this.project !== project) return;
    project.rev = res.project.rev;
    project.updatedAt = res.project.updatedAt;
    this.savedVersion = version;
    this.saveState = this.unsaved ? 'dirty' : 'saved';
    this.status = res.status;
    this.updateSummary(project, res.status);
    this.emit('save', 'status');
    if (this.unsaved && this.autosave) this.scheduleSave();
  }

  /** Stop treating the current edits as unsaved, right before switching to another scheme. */
  dropEdits() {
    this.scheduleSave.cancel();
    this.savedVersion = this.editVersion;
  }

  /**
   * Save the open scheme, as it is now, as a new scheme. Edits that haven't
   * been saved go to the copy only: the original stays as it was last saved.
   * Returns the server's reply; the caller opens the new scheme.
   */
  async saveAs({ name, fileName }) {
    await this.settleSave();
    const p = this.project;
    let res;
    try {
      res = await api.createProject({ name, fileName, board: p.board, frames: p.frames, notes: p.notes });
    } catch (err) {
      if (this.autosave && this.unsaved) this.scheduleSave(); // still the original's edits, then
      throw err;
    }
    // Switching away now neither saves the original's edits nor asks about them.
    if (this.project === p) this.dropEdits();
    this.projects.unshift({ ...res.project, status: res.status, thumb: res.project.frames[0].pins, frameCount: res.project.frames.length });
    this.emit('projects', 'save');
    return res;
  }

  updateSummary(project, status) {
    const summary = this.projects.find((p) => p.id === project.id);
    const next = {
      id: project.id,
      name: project.name,
      fileName: project.fileName,
      board: project.board,
      frameCount: project.frames.length,
      totalMs: project.frames.reduce((n, f) => n + f.ms, 0),
      updatedAt: project.updatedAt,
      publishedAt: project.publishedAt,
      status,
      thumb: project.frames[0].pins,
    };
    if (summary) Object.assign(summary, next);
    else this.projects.unshift(next);
    this.emit('projects');
  }

  async publish({ overwrite = false } = {}) {
    const project = this.project;
    await this.flushSave();
    if (this.project === project && this.unsaved) throw this.saveError;
    const res = await api.publish(project.id, overwrite);
    project.publishedAt = res.publishedAt;
    this.updateSummary(project, 'published');
    // Another scheme may have been opened while the file was being written.
    if (this.project === project) {
      this.status = 'published';
      this.emit('status');
    }
    return res;
  }

  /** Send only what changed, so settings changed in another browser stay as they are. */
  async saveSettings(patch) {
    this.settings = await api.saveSettings(patch);
    this.emit('settings', 'save');
    // Turning autosave back on catches up with edits made while it was off.
    if (patch.autosave && this.unsaved) this.scheduleSave();
  }
}

export const store = new Store();
