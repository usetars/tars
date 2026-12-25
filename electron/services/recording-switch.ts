import * as fs from 'fs';
import { writeSecretFileSync } from '../utils/secret-file';

/**
 * The owner's recording switch, as the sessions need it: when it was last turned off and on, and which agents have
 * begun a new conversation since. A conversation carries its whole past in every request, so one that lived while
 * recording was off is not recorded after it is on again: only a new one is (traces-runtime.ts). Kept over a restart.
 * An install whose switch was never seen to move has no file, and nothing of this applies to it.
 */

interface Kept {
  /** When recording was last turned off, as Tars saw it; unknown when it was off since before this file. */
  offAt?: number;
  /** When it was last turned on. */
  onAt?: number;
  /** The agents whose conversation began since, and when. */
  began: Record<string, number>;
  /** The agents taken out of recording on their own (the owner's list of pairs), whose conversation went on without it. */
  left: Record<string, number>;
}

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const times = (v: unknown): Record<string, number> =>
  Object.fromEntries(Object.entries(v && typeof v === 'object' ? v : {}).filter((e): e is [string, number] => isTime(e[1])));

export class RecordingSwitch {
  private kept: Kept = { began: {}, left: {} };
  private was: boolean | undefined;
  private unsaved = false;
  /** How many times recording was turned off or on in this run: what was asked before one is not written after it. */
  changes = 0;

  constructor(private readonly file: string, private readonly now: () => number = Date.now) {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      // No file: never moved. One that is there and cannot be read says recording was off, no more.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.kept.onAt = now();
      return;
    }
    try {
      const v = JSON.parse(text) as Partial<Kept>;
      this.kept = { ...(isTime(v.offAt) ? { offAt: v.offAt } : {}), ...(isTime(v.onAt) ? { onAt: v.onAt } : {}), began: times(v.began), left: times(v.left) };
    } catch {
      this.kept.onAt = now();
    }
  }

  /** The switch as it is now, told at the start, at each change of the settings and every two seconds. */
  note(on: boolean): 'off' | 'on' | undefined {
    const first = this.was === undefined;
    // At the start: against what the file says, since the settings may have changed while Tars was closed.
    const before = this.was ?? !(isTime(this.kept.offAt) && !(isTime(this.kept.onAt) && this.kept.onAt >= this.kept.offAt));
    this.was = on;
    if (on === before || (first && !on && this.kept.onAt === undefined && this.kept.offAt === undefined)) {
      if (this.unsaved) this.save();
      return undefined;
    }
    this.changes++;
    if (on) this.kept = { ...this.kept, onAt: this.now(), began: {} };
    else this.kept = { offAt: this.now(), began: {}, left: {} };
    this.save();
    return on ? 'on' : 'off';
  }

  /** When recording was last turned off, when Tars knows. */
  offAt(): number | undefined {
    return this.kept.offAt;
  }

  /** Whether this agent's conversation may hold what was said while it was not recorded: only a new one is recorded. */
  needsNew(agentId: string): boolean {
    return agentId in this.kept.left || (this.kept.onAt !== undefined && !(agentId in this.kept.began));
  }

  /** A new conversation of this agent began, recorded from its first request. */
  began(agentId: string): void {
    delete this.kept.left[agentId];
    this.kept.began[agentId] = this.now();
    this.save();
  }

  /** This agent's session stopped being recorded, recording itself still on. */
  left(agentId: string): void {
    delete this.kept.began[agentId];
    this.kept.left[agentId] = this.now();
    this.save();
  }

  private save(): void {
    try {
      writeSecretFileSync(this.file, JSON.stringify(this.kept));
      this.unsaved = false;
    } catch (err) {
      if (!this.unsaved) console.error(`[traces] the time recording was turned off or on was not written (${(err as Error).message}): tried again`);
      this.unsaved = true;
    }
  }
}
