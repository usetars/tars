/* eslint-disable @typescript-eslint/no-require-imports -- run by Node as they are */
'use strict';
/**
 * A trace store whose sessions all wait for the check of their branch, so the sweep a start runs has work for minutes.
 *
 *   node seed.cjs <compiled electron folder> <traces.db> <project> <branch> <head> <sessions>
 */
const path = require('path');
const [dist, file, project, branch, head, count] = process.argv.slice(2);
const { TraceStore } = require(path.join(dist, 'services', 'trace-store.js'));

const store = new TraceStore(file);
const start = Date.now() - 86_400_000;
for (let n = 0; n < Number(count); n++) {
  const traceId = `tr_startsafe${n}`;
  const at = start + n * 60_000;
  store.openTrace({ traceId, projectPath: project, agentId: 'seed', harness: 'qwen-code', endpointId: 'ep-000001', model: 'm', startedAt: at });
  store.setTurnWorkspace(traceId, at, {});
  store.setSurvival(traceId, [{ startedAt: at, changedLines: 1, survivedLines: 1, reverted: false }], 'session_end', at + 1000);
  store.endTrace(traceId, at + 2000, { branch, head });
}
// As text: Playwright sets FORCE_COLOR, and console.log colours a number.
console.log(String(store.workspaceToFinalize(100).length));
store.close();
