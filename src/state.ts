// A JSON state file: loaded once on start, written atomically when changed.

import { readFile, writeFile, rename } from 'node:fs/promises';
import { errFields, rootLog } from './log.ts';

const log = rootLog.child({ component: 'state' });

export class StateFile<T extends object> {
  /** set after changing `data`; the next autosave writes it */
  dirty = false;

  constructor(
    readonly file: string,
    public data: T,
  ) {}

  /** Merges the saved file over the defaults in `data`. Returns false if there was no file yet. */
  async load(): Promise<boolean> {
    try {
      this.data = { ...this.data, ...JSON.parse(await readFile(this.file, 'utf8')) };
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.error('state file unreadable', { file: this.file, ...errFields(e) });
        throw e;
      }
      log.info('no state file; starting fresh', { file: this.file });
      return false;
    }
  }

  /** Writes the file now. Saves run one at a time, since overlapping ones would share the .tmp file. */
  save(): Promise<void> {
    this.saving = this.saving.then(() => this.write());
    return this.saving;
  }

  private saving = Promise.resolve();

  private async write() {
    this.dirty = false;
    const started = Date.now();
    const tmp = `${this.file}.tmp`;
    try {
      const json = JSON.stringify(this.data);
      await writeFile(tmp, json);
      await rename(tmp, this.file);
      log.debug('state saved', { file: this.file, bytes: json.length, duration_ms: Date.now() - started });
    } catch (e) {
      this.dirty = true;
      log.error('saving state failed', { file: this.file, ...errFields(e) });
    }
  }

  /** Saves every few seconds while there are changes. Returns the timer, to clear on shutdown. */
  autosave(ms = 5000): ReturnType<typeof setInterval> {
    return setInterval(() => this.dirty && this.save(), ms);
  }
}
