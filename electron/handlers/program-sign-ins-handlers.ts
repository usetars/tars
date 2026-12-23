import { host } from '../host/host';
import type { ProgramSignIns } from '../services/program-sign-ins';
import type { ProgramSignInId } from '../types';

/** The window's list of programs and their sign-ins (services/program-sign-ins.ts); `programs:changed` says each change. */
export function registerProgramSignInsHandlers(programs: ProgramSignIns): void {
  host().handle('programs:signIns', async () => programs.signIns());
  // Checked by refresh, which refuses a name that is no program.
  host().handle('programs:refresh', async (_event, id?: unknown) => programs.refresh((id ?? undefined) as ProgramSignInId | undefined));
}
