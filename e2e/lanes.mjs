/**
 * Several specs at once in one run: `npx playwright test --workers=4`, on Linux.
 *
 * Each of Playwright's workers is a lane and plays whole spec files. A spec owns its sandbox, so four things only are
 * shared: the ports, the screen, the runner's home folder and `next dev`. A lane has ports of its own (e2e/ports.mjs,
 * through laneOffset) and a screen of its own, an Xvfb with the window manager when there is one (e2e/lane-screens.mjs):
 * on a shared screen, the window opened last takes the focus, and there is one clipboard. Its home folder is its own too,
 * empty, for the tools a spec starts itself: a live spec, which reads the runner's own installs there, is played with one
 * lane. The page server is one for all, warmed before the first spec.
 *
 * One lane, the default, changes nothing: no port moves, no screen or home is made. macOS and Windows have one screen for
 * everybody, so more than one lane is refused there, and so is a Linux without Xvfb.
 *
 * The config loads this file, so nothing the global setup imports may import it: Playwright then hands the setup the
 * module without its exports ("does not provide an export named", 1.62.1, 23/12). The setup reads the step from the
 * config's metadata.
 */

/** Further apart than the lowest and the highest port of the suites (31301 to 32056). */
export const LANE_STEP = 800;

/** What a lane adds to every port of its apps. Down, never up: Linux hands out 32768 and above by itself. */
export function laneOffset(lane) {
  return lane === 0 ? 0 : -LANE_STEP * lane;
}

/** This process's lane: Playwright numbers its workers from 0, and a worker takes the number of the one it replaces. */
export function laneOf(env = process.env) {
  return Number(env.TEST_PARALLEL_INDEX) || 0;
}

/** The X display of this process's lane, or the one it was given. */
export function laneScreen(env = process.env) {
  return env.E2E_LANE_SCREENS?.split(',')[laneOf(env)] ?? env.DISPLAY;
}

/** The home folder of this process's lane, or the one it was given. */
export function laneHome(env = process.env) {
  return env.E2E_LANE_HOMES ? `${env.E2E_LANE_HOMES}/${laneOf(env)}` : env.HOME;
}
