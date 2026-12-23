/* eslint-disable @typescript-eslint/no-require-imports -- run by Node as it is */
'use strict';
/**
 * Seeds a HOME with `chats` chats and about `mb` MB of transcripts for the
 * message search bench (__tests__/electron/message-search-main-thread.test.ts):
 *
 *   node seed.cjs <home> <chats> <mb> <work-dir>
 *
 * Every chat has one session of about mb / chats MB of user lines. Every
 * chat's first line holds `weeklydigest` (a word in 200 messages); chat 0 and
 * chat 100 also hold `v3needleword` (two hits). The chats are of ten projects,
 * each a tree of 1,500 folders with a `.env` in one of them, whose value chat
 * 1's first line says after `envneedleword`. Writes chats.json and
 * summary.json into the work directory and prints the summary.
 */
const fs = require('fs');
const path = require('path');

const [home, chatsRaw, mbRaw, workDir] = process.argv.slice(2);
const chatsCount = Number(chatsRaw);
const totalBytes = Math.round(Number(mbRaw) * 1024 * 1024);
const AT = '2026-12-22T10:00:00.000Z';

const PROJECTS = 10;
const FOLDERS = 1500;
const ENV_VALUE = 'Bench5Env8Value';
const projects = Array.from({ length: PROJECTS }, (_, p) => {
  const dir = path.join(home, `project-${p}`);
  for (let i = 0; i < FOLDERS; i += 1) fs.mkdirSync(path.join(dir, `pkg-${i % 30}`, `part-${i}`), { recursive: true });
  fs.writeFileSync(path.join(dir, 'pkg-7', 'part-7', '.env'), `BENCH_VALUE_${p}=${ENV_VALUE}\n`);
  const transcripts = path.join(home, '.claude', 'projects', fs.realpathSync(dir).replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(transcripts, { recursive: true });
  return { dir, transcripts };
});
fs.mkdirSync(workDir, { recursive: true });

const words = ('alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu '
  + 'deployment release review budget planning status report checklist meeting notes followup milestone deadline').split(' ');

let seed = 0x2f6e2b1;
const next = () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed;
};
const sentence = (n) => {
  const parts = [];
  for (let i = 0; i < n; i += 1) parts.push(words[next() % words.length]);
  return parts.join(' ');
};

const perChat = Math.floor(totalBytes / chatsCount);
const chats = [];
let bytes = 0;
let lineNo = 0;
let chat0Transcript = '';
let chat0Session = '';

for (let c = 0; c < chatsCount; c += 1) {
  const project = projects[c % PROJECTS];
  const sessionId = `b0000000-0000-4000-8000-${String(c).padStart(12, '0')}`;
  if (c === 0) {
    chat0Transcript = path.join(project.transcripts, `${sessionId}.jsonl`);
    chat0Session = sessionId;
  }
  const file = path.join(project.transcripts, `${sessionId}.jsonl`);
  const fd = fs.openSync(file, 'w');
  let written = 0;
  let chunk = '';
  let k = 0;
  while (written < perChat) {
    let text = `${sentence(70)} ${sentence(30)}`;
    if (k === 0) text = `weeklydigest ${text}`;
    if (k === 0 && c === 1) text = `envneedleword ${ENV_VALUE} ${text}`;
    if (k === 5 && (c === 0 || c === 100)) text = `v3needleword ${text}`;
    lineNo += 1;
    const line = `${JSON.stringify({
      type: 'user',
      uuid: `00000000-0000-4000-8000-${String(lineNo).padStart(12, '0')}`,
      timestamp: AT,
      sessionId,
      message: { role: 'user', content: text },
    })}\n`;
    chunk += line;
    written += Buffer.byteLength(line);
    if (chunk.length >= 256 * 1024) {
      fs.writeSync(fd, chunk);
      bytes += Buffer.byteLength(chunk);
      chunk = '';
    }
    k += 1;
  }
  if (chunk) {
    fs.writeSync(fd, chunk);
    bytes += Buffer.byteLength(chunk);
  }
  fs.closeSync(fd);
  chats.push({
    id: `chat-${String(c).padStart(3, '0')}`,
    projectPath: project.dir,
    number: c + 1,
    title: `Chat ${c}`,
    titleSource: 'user',
    runnerId: 'lead',
    sessionIds: [sessionId],
    pinned: false,
    snoozedUntil: null,
    settledAt: null,
    inbox: c === 0,
    createdAt: AT,
    updatedAt: AT,
    lastActivityAt: AT,
  });
}

const chatsFile = path.join(workDir, 'chats.json');
fs.writeFileSync(chatsFile, JSON.stringify(chats));
const summary = { chats: chatsCount, bytes, envValue: ENV_VALUE, chat0Session, chat0Transcript, chatsFile };
fs.writeFileSync(path.join(workDir, 'summary.json'), JSON.stringify(summary));
process.stdout.write(JSON.stringify(summary));
