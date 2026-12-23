import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { privatePath } from '../constants';
import { execFileHeldAsync } from '../core/held-exec';
import { posixQuote } from '../core/remote-launch';
import { writeSecretFileSync } from '../utils/secret-file';

/**
 * Linking a Linux machine to Tars (3.0.0, BAC-968 and BAC-881): one key per machine, a one-time line that works for ten
 * minutes, a fingerprint pinned after the user confirms it, and one act that revokes both sides.
 *
 * The private half, the public half and the machine's own known-hosts file live under ~/.tars-private/machines/<id>/,
 * 0600. Nothing is written in the user's own ssh settings: every connection gets Tars's key and Tars's known-hosts file.
 * The one-time secret and the private half never go into an error, a log or a command line. ssh is always called with an
 * argument list, never through a shell; the remote command is built with posixQuote and passed as one argument.
 *
 * All remote work goes through the small MachineTransport interface (connect, run, close), so a small server can
 * replace ssh later without touching the link, the pin or revoke.
 */

export const LINK_TTL_MS = 10 * 60 * 1000;
const VERSION = 1;
const ID = /^m-[a-f0-9]{16}$/;
const FINGERPRINT = /^SHA256:[A-Za-z0-9+/=_-]+$/;
const ADDRESS = /^(?:[A-Za-z0-9._-]+@)?(?:[A-Za-z0-9][A-Za-z0-9._-]*|\[[0-9A-Fa-f:.]+\])$/;
const NAME_BAD = /[\s'"`$;&|<>()\\\u0000-\u001f\u007f]/;

export interface MachineTarget {
  address: string;
  keyFile?: string;
  knownHostsFile?: string;
  fingerprint?: string;
}

export interface MachineRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The small interface a server can replace ssh behind: connect, run, close. */
export interface MachineTransport {
  /** Probes the machine's host-key fingerprint; with target.fingerprint, refuses a different one. */
  connect(target: MachineTarget): Promise<{ fingerprint: string; hostKey: string }>;
  /** Runs argv as an argument list on the machine, never through an interpolated shell string. */
  run(target: MachineTarget, argv: string[], input?: string): Promise<MachineRunResult>;
  close(target: MachineTarget): Promise<void>;
}

export interface MachineRecord {
  id: string;
  name: string;
  address: string;
  fingerprint: string;
  keyFile: string;
  knownHostsFile: string;
  linkedAt: string;
}

/** An agent that could not be stopped when its machine was revoked: named, with why it may still run there. */
export interface RevokeFailure {
  id: string;
  name: string;
  why: string;
}

export type RevokeResult =
  | {
    ok: true;
    id: string;
    name: string;
    agents: number;
    stopped: number;
    /** Agents that could not be stopped and may still run there; only with revoke(id, { anyway: true }). */
    failed?: RevokeFailure[];
    /** With anyway: true and failed agents, the sentence saying who may still run there and about the key line. */
    warning?: string;
    remote: 'removed' | 'left';
    removeLine?: string;
    error?: string;
  }
  | { ok: false; code: 'unknown_machine' | 'stop_failed'; error: string; failed?: RevokeFailure[] };

export interface MachineLinkOptions {
  dir: string;
  transport?: MachineTransport;
  now?: () => number;
  makeKey?: (id: string) => Promise<{ publicKey: string; privateKey: string }>;
  agentsOn?: (machineId: string) => string[];
  stopAgents?: (machineId: string) => Promise<{ stopped: number; failed: RevokeFailure[] }>;
}

interface PendingLink {
  id: string;
  name: string;
  publicKey: string;
  keyFile: string;
  publicKeyFile: string;
  knownHostsFile: string;
  secret: string;
  code: string;
  createdAt: number;
  expiresAt: number;
  bound?: { address: string; fingerprint: string; hostKey: string };
}

type Fail = { ok: false; code: string; error: string };
type Ok<T> = { ok: true } & T;

export class MachineLinkError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'MachineLinkError';
    this.code = code;
  }
}

export function parseMachineName(raw: unknown): { ok: true; name: string } | (Fail & { code: 'invalid_name' }) {
  if (typeof raw !== 'string' || raw.length < 1 || raw.length > 80 || raw.startsWith('-') || NAME_BAD.test(raw)) {
    return { ok: false, code: 'invalid_name', error: 'A machine name is 1 to 80 characters, with no space, quote, line break or leading dash.' };
  }
  return { ok: true, name: raw };
}

export function parseMachineAddress(raw: unknown): { ok: true; address: string } | (Fail & { code: 'invalid_address' }) {
  if (typeof raw !== 'string' || raw.length < 1 || raw.length > 200 || raw.startsWith('-') || !ADDRESS.test(raw)) {
    return { ok: false, code: 'invalid_address', error: 'The address is user@machine or a host name, with no space, quote, line break or leading dash.' };
  }
  const at = raw.indexOf('@');
  const user = at >= 0 ? raw.slice(0, at + 1) : '';
  const host = at >= 0 ? raw.slice(at + 1) : raw;
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return { ok: true, address: `${user}${bare}` };
}

/** The short code the user compares on both screens; derived from the one-time secret without showing it. */
export function shortCode(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex').slice(0, 8).toUpperCase();
}

/** The short code as both screens show it: two groups of four. */
export function formatCode(code: string): string {
  return `${code.slice(0, 4)} ${code.slice(4)}`;
}

function sameCode(typed: string, expected: string): boolean {
  const clean = (s: string) => s.replace(/\s+/g, '').toUpperCase();
  return clean(typed) === clean(expected);
}

/** A line that downloads nothing: it decodes the script already inside it. */
export function linkCommand(script: string): string {
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  return `sh -c "$(echo ${b64} | base64 -d)"`;
}

export function decodeLinkCommand(command: string): string {
  const m = /^sh -c "\$\(echo ([A-Za-z0-9+/=]+) \| base64 -d\)"$/.exec(command);
  if (!m) throw new Error('not a Tars link command');
  return Buffer.from(m[1], 'base64').toString('utf8');
}

function linkScript(o: { id: string; publicKey: string; secret: string; code: string }): string {
  const marker = `tars-link-${o.id}`;
  return [
    'set -eu',
    'if [ "$(uname -s)" != "Linux" ]; then',
    "  echo 'Tars links Linux machines only. Run this line on the Linux machine.' >&2",
    '  exit 1',
    'fi',
    'umask 077',
    `PUBKEY=${posixQuote(o.publicKey)}`,
    `SECRET=${posixQuote(o.secret)}`,
    `CODE=${posixQuote(o.code)}`,
    `LINK_ID=${posixQuote(o.id)}`,
    `MARKER=${posixQuote(marker)}`,
    "EXPIRY=$(date -u -d '+10 minutes' '+%Y%m%d%H%M%SZ')",
    'mkdir -p "$HOME/.ssh"',
    'chmod 700 "$HOME/.ssh"',
    'touch "$HOME/.ssh/authorized_keys"',
    'chmod 600 "$HOME/.ssh/authorized_keys"',
    'if grep -qF "$MARKER" "$HOME/.ssh/authorized_keys" 2>/dev/null; then',
    '  grep -vF "$MARKER" "$HOME/.ssh/authorized_keys" > "$HOME/.ssh/authorized_keys.tars" || true',
    '  mv "$HOME/.ssh/authorized_keys.tars" "$HOME/.ssh/authorized_keys"',
    'fi',
    'printf \'%s\\n\' "restrict,pty,port-forwarding,expiry-time=\\"$EXPIRY\\" $PUBKEY $MARKER" >> "$HOME/.ssh/authorized_keys"',
    'mkdir -p "$HOME/.tars-link"',
    'chmod 700 "$HOME/.tars-link"',
    'printf \'%s\\n\' "$SECRET" > "$HOME/.tars-link/$LINK_ID.secret"',
    'chmod 600 "$HOME/.tars-link/$LINK_ID.secret"',
    'ACCOUNT=$(id -un)',
    'ADDRESS=$(hostname -f 2>/dev/null || hostname)',
    'printf \'%s@%s\\n\' "$ACCOUNT" "$ADDRESS"',
    'printf \'code: %s\\n\' "$CODE"',
    'if command -v ssh-keygen >/dev/null 2>&1; then',
    '  FP=""',
    '  for f in /etc/ssh/ssh_host_ed25519_key.pub /etc/ssh/ssh_host_ecdsa_key.pub /etc/ssh/ssh_host_rsa_key.pub; do',
    '    if [ -r "$f" ]; then',
    "      FP=$(ssh-keygen -lf \"$f\" 2>/dev/null | awk '{print $2}' || true)",
    '      if [ -n "$FP" ]; then break; fi',
    '    fi',
    '  done',
    '  if [ -z "$FP" ]; then',
    "    FP=$(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub 2>/dev/null | awk '{print $2}' || true)",
    '  fi',
    '  if [ -n "$FP" ]; then printf \'fingerprint: %s\\n\' "$FP"; fi',
    'fi',
    '',
  ].join('\n');
}

const REWRITE_SCRIPT = [
  'set -eu',
  'umask 077',
  'AK="$HOME/.ssh/authorized_keys"',
  '[ -f "$AK" ] || : > "$AK"',
  'grep -vF "$1" "$AK" > "$AK.tars-new" || true',
  'printf \'%s\\n\' "$2" >> "$AK.tars-new"',
  'chmod 600 "$AK.tars-new"',
  'mv "$AK.tars-new" "$AK"',
  '',
].join('\n');

const REMOVE_SCRIPT = [
  'set -eu',
  'AK="$HOME/.ssh/authorized_keys"',
  'if [ -f "$AK" ]; then',
  '  grep -vF "$1" "$AK" > "$AK.tars-new" || true',
  '  chmod 600 "$AK.tars-new"',
  '  mv "$AK.tars-new" "$AK"',
  'fi',
  'rm -f "$HOME/.tars-link/$2.secret"',
  '',
].join('\n');

function removeLineFor(id: string): string {
  const script = [
    'set -eu',
    `MARKER=${posixQuote(`tars-link-${id}`)}`,
    `LINK_ID=${posixQuote(id)}`,
    'AK="$HOME/.ssh/authorized_keys"',
    'if [ -f "$AK" ]; then',
    '  grep -vF "$MARKER" "$AK" > "$AK.tars-new" || true',
    '  chmod 600 "$AK.tars-new"',
    '  mv "$AK.tars-new" "$AK"',
    'fi',
    'rm -f "$HOME/.tars-link/$LINK_ID.secret"',
    '',
  ].join('\n');
  return linkCommand(script);
}

const readSecretArgv = (id: string): string[] => ['sh', '-c', 'cat "$HOME/.tars-link/$1.secret"', 'sh', id];
const deleteSecretArgv = (id: string): string[] => ['sh', '-c', 'rm -f "$HOME/.tars-link/$1.secret"', 'sh', id];
const rewriteArgv = (marker: string, line: string): string[] => ['sh', '-c', REWRITE_SCRIPT, 'sh', marker, line];
const removeArgv = (marker: string, id: string): string[] => ['sh', '-c', REMOVE_SCRIPT, 'sh', marker, id];

function fingerprintOfBlob(blob: Buffer): string {
  return `SHA256:${crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

function plainWords(err: unknown, fallback = 'the operation did not complete'): string {
  if (err instanceof MachineLinkError) return err.message;
  const e = err as { message?: string; stderr?: string; killed?: boolean } | undefined;
  if (e?.killed) return 'it did not answer in time';
  const raw = `${String(e?.stderr ?? '')}\n${String(e?.message ?? '')}`.toLowerCase();
  if (/fingerprint|host key verification|remote host identification/.test(raw)) {
    return 'the machine identity did not match the one Tars pinned';
  }
  if (/permission denied|publickey|authentication|no supported authentication/.test(raw)) {
    return 'the machine refused the key Tars made';
  }
  if (/no such file|not found|enoent/.test(raw)) {
    return 'a needed file is missing on the machine';
  }
  if (/connection refused|timed out|timeout|unreachable|no route|network|connection reset|broken pipe|closed by remote|did not answer/.test(raw)) {
    return 'the machine did not answer';
  }
  return fallback;
}

/** The default transport: ssh with Tars's own key and known-hosts file, and ssh-keyscan only to read the fingerprint. */
export function sshTransport(): MachineTransport {
  return {
    async connect(target) {
      const hostPart = target.address.includes('@') ? target.address.slice(target.address.lastIndexOf('@') + 1) : target.address;
      const scanHost = hostPart.startsWith('[') && hostPart.endsWith(']') ? hostPart.slice(1, -1) : hostPart;
      let stdout = '';
      try {
        const r = await execFileHeldAsync('ssh-keyscan', ['-T', '10', '-p', '22', scanHost], { timeout: 15_000 });
        stdout = r.stdout;
      } catch (err) {
        throw new MachineLinkError('connection_lost', `The machine at ${target.address} did not answer: ${plainWords(err, 'the machine did not answer')}.`);
      }
      const keys = stdout.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
      let picked: { fingerprint: string; hostKey: string } | undefined;
      for (const line of keys) {
        const parts = line.split(/\s+/);
        if (parts.length < 3) continue;
        const [, keyType, blob] = parts;
        const raw = Buffer.from(blob, 'base64');
        if (raw.length === 0) continue;
        const one = { fingerprint: fingerprintOfBlob(raw), hostKey: `${hostPart} ${keyType} ${blob}` };
        if (!picked || keyType === 'ssh-ed25519') picked = one;
      }
      if (!picked) throw new MachineLinkError('connection_lost', `The machine at ${target.address} did not answer with a readable identity.`);
      if (target.fingerprint && target.fingerprint !== picked.fingerprint) {
        throw new MachineLinkError(
          'fingerprint_mismatch',
          `The machine at ${target.address} answered with a different fingerprint (${picked.fingerprint}) than the one pinned (${target.fingerprint}).`,
        );
      }
      return picked;
    },

    async run(target, argv, input) {
      if (!target.keyFile || !target.knownHostsFile) {
        throw new MachineLinkError('no_key', 'This machine has no key of Tars\'s to use.');
      }
      const remote = argv.map(posixQuote).join(' ');
      const args = [
        '-T',
        '-F', process.platform === 'win32' ? 'NUL' : '/dev/null',
        '-i', target.keyFile,
        '-o', 'IdentitiesOnly=yes',
        '-o', 'IdentityAgent=none',
        '-o', 'BatchMode=yes',
        '-o', 'ForwardAgent=no',
        '-o', 'ForwardX11=no',
        '-o', 'ControlMaster=no',
        '-o', 'ControlPath=none',
        '-o', 'RemoteCommand=none',
        '-o', 'StrictHostKeyChecking=yes',
        '-o', `UserKnownHostsFile="${target.knownHostsFile}"`,
        '-o', `GlobalKnownHostsFile=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`,
        '-o', 'ServerAliveInterval=15',
        '-o', 'ServerAliveCountMax=3',
        '-o', 'ConnectTimeout=15',
        '--', target.address, remote,
      ];
      try {
        const r = await execFileHeldAsync('ssh', args, { timeout: 30_000, input });
        return { code: 0, stdout: r.stdout, stderr: r.stderr };
      } catch (err) {
        const e = err as { code?: number | string; killed?: boolean; stdout?: string; stderr?: string };
        const stderr = String(e?.stderr ?? '');
        if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(stderr)) {
          throw new MachineLinkError('fingerprint_mismatch', `The machine at ${target.address} answered with a different fingerprint than the one pinned.`);
        }
        if (e?.killed || e?.code === 255 || typeof e?.code === 'string') {
          throw new MachineLinkError('connection_lost', `The connection to ${target.address} was cut: ${plainWords(err, 'the machine did not answer')}.`);
        }
        return { code: typeof e?.code === 'number' ? e.code : 1, stdout: String(e?.stdout ?? ''), stderr };
      }
    },

    async close() {
      // Every ssh runs with ControlMaster=no: there is no shared connection to close.
    },
  };
}

async function sshKeygenKey(): Promise<{ publicKey: string; privateKey: string }> {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-machine-key-'));
  const keyPath = path.join(work, 'id_ed25519');
  try {
    await execFileHeldAsync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'tars-link', '-f', keyPath], { timeout: 15_000 });
    return {
      privateKey: fs.readFileSync(keyPath, 'utf8'),
      publicKey: fs.readFileSync(`${keyPath}.pub`, 'utf8').trim(),
    };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function readMachines(file: string): MachineRecord[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; machines?: unknown };
    if (!parsed || parsed.version !== VERSION || !Array.isArray(parsed.machines)) throw new Error('not a version 1 file');
    const out: MachineRecord[] = [];
    for (const entry of parsed.machines) {
      if (!entry || typeof entry !== 'object') continue;
      const m = entry as Partial<MachineRecord>;
      if (typeof m.id !== 'string' || !ID.test(m.id)) continue;
      if (parseMachineName(m.name).ok === false) continue;
      if (parseMachineAddress(m.address).ok === false) continue;
      if (typeof m.fingerprint !== 'string' || !FINGERPRINT.test(m.fingerprint)) continue;
      if (typeof m.keyFile !== 'string' || typeof m.knownHostsFile !== 'string') continue;
      if (typeof m.linkedAt !== 'string') continue;
      out.push({
        id: m.id, name: m.name as string, address: m.address as string, fingerprint: m.fingerprint,
        keyFile: m.keyFile, knownHostsFile: m.knownHostsFile, linkedAt: m.linkedAt,
      });
    }
    return out;
  } catch (err) {
    console.warn(`[machine-link] ${file} is not a file Tars can read (${err instanceof Error ? err.message : err}): no machine read from it`);
    return [];
  }
}

export function createMachineLinks(options: MachineLinkOptions) {
  const dir = options.dir;
  const transport = options.transport ?? sshTransport();
  const now = options.now ?? Date.now;
  const makeKey = options.makeKey ?? sshKeygenKey;
  const file = path.join(dir, 'machines.json');
  let machines = readMachines(file);
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !ID.test(entry.name) || machines.some((m) => m.id === entry.name)) continue;
      fs.rmSync(path.join(dir, entry.name), { recursive: true, force: true });
    }
  } catch { /* no machines folder yet */ }
  const pending = new Map<string, PendingLink>();
  const used = new Set<string>();
  const cancelled = new Set<string>();
  const expired = new Set<string>();

  const save = () => {
    writeSecretFileSync(file, `${JSON.stringify({ version: VERSION, machines }, null, 2)}\n`);
  };

  const keyDirOf = (id: string) => path.join(dir, id);
  const forgetKey = (id: string) => {
    if (machines.some((m) => m.id === id)) return;
    try { fs.rmSync(keyDirOf(id), { recursive: true, force: true }); } catch { /* already gone */ }
  };

  const expireOld = () => {
    const t = now();
    for (const [id, p] of [...pending]) {
      if (t >= p.expiresAt) {
        pending.delete(id);
        expired.add(id);
        forgetKey(id);
      }
    }
  };

  const pendingFailure = (id: string): Fail | undefined => {
    if (used.has(id)) return { ok: false, code: 'link_used', error: 'This link has already been used.' };
    if (cancelled.has(id)) return { ok: false, code: 'link_cancelled', error: 'This link was cancelled.' };
    if (expired.has(id)) return { ok: false, code: 'link_expired', error: 'This link has expired.' };
    return undefined;
  };

  const failOf = (err: unknown, fallback: string): Fail => {
    const e = err as { code?: string; message?: string } | undefined;
    const code = typeof e?.code === 'string' && e.code ? e.code : 'connection_lost';
    const msg = typeof e?.message === 'string' ? e.message : '';
    if (code === 'fingerprint_mismatch') {
      return { ok: false, code, error: /fingerprint/i.test(msg) ? msg : 'The machine answered with a different fingerprint than the one expected.' };
    }
    return { ok: false, code, error: msg && !/\bssh\b|ssh-|tmux|terminal/i.test(msg) ? msg : fallback };
  };

  const targetFor = (m: Pick<MachineRecord, 'address' | 'fingerprint' | 'keyFile' | 'knownHostsFile'>): MachineTarget => ({
    address: m.address, fingerprint: m.fingerprint, keyFile: m.keyFile, knownHostsFile: m.knownHostsFile,
  });

  const verifyTarget = async (m: Pick<MachineRecord, 'address' | 'fingerprint' | 'keyFile' | 'knownHostsFile'>) => {
    const r = await transport.connect(targetFor(m));
    if (r.fingerprint !== m.fingerprint) {
      throw new MachineLinkError(
        'fingerprint_mismatch',
        `The machine at ${m.address} answered with a different fingerprint (${r.fingerprint}) than the one pinned (${m.fingerprint}).`,
      );
    }
    return r;
  };

  const writeKnownHosts = (knownHostsFile: string, hostKey: string) => {
    if (!hostKey) return;
    fs.mkdirSync(path.dirname(knownHostsFile), { recursive: true, mode: 0o700 });
    writeSecretFileSync(knownHostsFile, `${hostKey}\n`);
  };

  const finishLinked = (p: PendingLink, machine: MachineRecord): Ok<{ machine: MachineRecord }> => {
    pending.delete(p.id);
    used.add(p.id);
    return { ok: true, machine };
  };

  return {
    /** Makes one key and one line for a new machine, valid once for ten minutes. */
    async begin(input: { name: unknown }): Promise<Ok<{ id: string; command: string; expiresAt: number }> | Fail> {
      const name = parseMachineName(input?.name);
      if (!name.ok) return name;
      expireOld();
      if (machines.some((m) => m.name === name.name) || [...pending.values()].some((p) => p.name === name.name)) {
        return { ok: false, code: 'duplicate_name', error: `A machine named ${name.name} is already linked or being linked.` };
      }
      const id = `m-${crypto.randomBytes(8).toString('hex')}`;
      let made: { publicKey: string; privateKey: string };
      try {
        made = await makeKey(id);
      } catch (err) {
        forgetKey(id);
        return { ok: false, code: 'key_failed', error: `Tars could not make a key for this machine: ${plainWords(err, 'the key could not be made')}.` };
      }
      const keyDir = keyDirOf(id);
      const keyFile = path.join(keyDir, 'id_ed25519');
      const publicKeyFile = path.join(keyDir, 'id_ed25519.pub');
      const knownHostsFile = path.join(keyDir, 'known_hosts');
      try {
        fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
        writeSecretFileSync(keyFile, made.privateKey);
        writeSecretFileSync(publicKeyFile, `${made.publicKey}\n`);
      } catch (err) {
        forgetKey(id);
        return { ok: false, code: 'key_failed', error: `Tars could not keep the key for this machine: ${plainWords(err, 'the key could not be saved')}.` };
      }
      const secret = crypto.randomBytes(16).toString('hex');
      const code = shortCode(secret);
      const createdAt = now();
      const expiresAt = createdAt + LINK_TTL_MS;
      pending.set(id, {
        id, name: name.name, publicKey: made.publicKey, keyFile, publicKeyFile, knownHostsFile, secret, code,
        createdAt, expiresAt,
      });
      return {
        ok: true, id, expiresAt,
        command: linkCommand(linkScript({ id, publicKey: made.publicKey, secret, code: formatCode(code) })),
      };
    },

    /** First connection: reads the machine's host-key fingerprint and changes nothing. */
    async probe(rawAddress: unknown): Promise<Ok<{ fingerprint: string }> | Fail> {
      const address = parseMachineAddress(rawAddress);
      if (!address.ok) return address;
      expireOld();
      try {
        const r = await transport.connect({ address: address.address });
        return { ok: true, fingerprint: r.fingerprint };
      } catch (err) {
        return failOf(err, `The machine at ${address.address} did not answer.`);
      }
    },

    /** After the user confirms the fingerprint: connects with Tars's key, reads the one-time secret and shows its code. */
    async inspect(input: { linkId: unknown; address: unknown; fingerprint: unknown }): Promise<Ok<{ fingerprint: string; code: string }> | Fail> {
      const address = parseMachineAddress(input?.address);
      if (!address.ok) return address;
      if (typeof input?.linkId !== 'string') return { ok: false, code: 'invalid_link', error: 'No link was named.' };
      if (typeof input?.fingerprint !== 'string' || !FINGERPRINT.test(input.fingerprint)) {
        return { ok: false, code: 'invalid_fingerprint', error: 'The machine fingerprint is missing or unreadable.' };
      }
      expireOld();
      const gone = pendingFailure(input.linkId);
      if (gone) return gone;
      const p = pending.get(input.linkId);
      if (!p) return { ok: false, code: 'link_unknown', error: 'This link is not one Tars is waiting for.' };
      if (now() >= p.expiresAt) {
        pending.delete(p.id);
        expired.add(p.id);
        forgetKey(p.id);
        return { ok: false, code: 'link_expired', error: 'This link has expired.' };
      }
      const target: MachineTarget = { address: address.address, fingerprint: input.fingerprint, keyFile: p.keyFile, knownHostsFile: p.knownHostsFile };
      let connected: { fingerprint: string; hostKey: string };
      try {
        connected = await transport.connect(target);
      } catch (err) {
        return failOf(err, `The machine at ${address.address} did not answer.`);
      }
      if (connected.fingerprint !== input.fingerprint) {
        return { ok: false, code: 'fingerprint_mismatch', error: `The machine at ${address.address} answered with a different fingerprint than the one shown.` };
      }
      writeKnownHosts(p.knownHostsFile, connected.hostKey);
      let secret: string;
      try {
        const rr = await transport.run(target, readSecretArgv(p.id));
        if (rr.code !== 0) {
          return { ok: false, code: 'secret_not_found', error: 'The machine has no secret for this link. Paste the line on the Linux machine first, then try again.' };
        }
        secret = rr.stdout.trim();
      } catch (err) {
        return failOf(err, 'The connection to the machine was cut while Tars read the link secret.');
      }
      if (secret.length !== p.secret.length || !crypto.timingSafeEqual(Buffer.from(secret), Buffer.from(p.secret))) {
        return { ok: false, code: 'link_mismatch', error: 'The machine answered with a different secret: this is not the machine that received this line.' };
      }
      p.bound = { address: address.address, fingerprint: connected.fingerprint, hostKey: connected.hostKey };
      return { ok: true, fingerprint: connected.fingerprint, code: formatCode(shortCode(secret)) };
    },

    /** After the user confirms both codes match: compares, removes the expiry, deletes the secret, pins the machine. */
    async complete(input: { linkId: unknown; address: unknown; fingerprint: unknown; code: unknown }): Promise<Ok<{ machine: MachineRecord }> | Fail> {
      const address = parseMachineAddress(input?.address);
      if (!address.ok) return address;
      if (typeof input?.linkId !== 'string') return { ok: false, code: 'invalid_link', error: 'No link was named.' };
      if (typeof input?.fingerprint !== 'string' || !FINGERPRINT.test(input.fingerprint)) {
        return { ok: false, code: 'invalid_fingerprint', error: 'The machine fingerprint is missing or unreadable.' };
      }
      if (typeof input?.code !== 'string' || !input.code.trim()) {
        return { ok: false, code: 'invalid_code', error: 'The code shown on the machine is missing.' };
      }
      expireOld();
      const gone = pendingFailure(input.linkId);
      if (gone) return gone;
      const p = pending.get(input.linkId);
      if (!p) return { ok: false, code: 'link_unknown', error: 'This link is not one Tars is waiting for.' };
      if (now() >= p.expiresAt) {
        pending.delete(p.id);
        expired.add(p.id);
        forgetKey(p.id);
        return { ok: false, code: 'link_expired', error: 'This link has expired.' };
      }
      if (p.bound && (address.address !== p.bound.address || input.fingerprint !== p.bound.fingerprint)) {
        return {
          ok: false, code: 'link_mismatch',
          error: 'This is not the machine you confirmed: its address or fingerprint changed since Tars inspected it. Inspect the link again and confirm the new machine.',
        };
      }
      const existing = machines.find((m) => m.id === p.id);
      if (!existing && machines.some((m) => m.name === p.name)) {
        return { ok: false, code: 'duplicate_name', error: `A machine named ${p.name} is already linked.` };
      }
      if (!existing && machines.some((m) => m.address === address.address)) {
        return { ok: false, code: 'already_linked', error: `A machine at ${address.address} is already linked.` };
      }
      const target: MachineTarget = { address: address.address, fingerprint: input.fingerprint, keyFile: p.keyFile, knownHostsFile: p.knownHostsFile };
      let connected: { fingerprint: string; hostKey: string };
      try {
        connected = await transport.connect(target);
      } catch (err) {
        return failOf(err, `The machine at ${address.address} did not answer.`);
      }
      if (connected.fingerprint !== input.fingerprint) {
        return { ok: false, code: 'fingerprint_mismatch', error: `The machine at ${address.address} answered with a different fingerprint than the one shown.` };
      }
      writeKnownHosts(p.knownHostsFile, connected.hostKey);

      let secret: string | undefined;
      try {
        const rr = await transport.run(target, readSecretArgv(p.id));
        if (rr.code === 0) secret = rr.stdout.trim();
      } catch (err) {
        return failOf(err, 'The connection to the machine was cut while Tars checked the link secret.');
      }
      if (secret === undefined && !existing) {
        return { ok: false, code: 'secret_not_found', error: 'The machine has no secret for this link any more. Make a new line and paste it there.' };
      }
      if (secret !== undefined) {
        if (secret.length !== p.secret.length || !crypto.timingSafeEqual(Buffer.from(secret), Buffer.from(p.secret))) {
          return { ok: false, code: 'link_mismatch', error: 'The machine answered with a different secret: this is not the machine that received this line.' };
        }
        if (!sameCode(input.code, shortCode(secret))) {
          return { ok: false, code: 'codes_did_not_match', error: 'Codes did not match.' };
        }
      } else if (!sameCode(input.code, p.code)) {
        return { ok: false, code: 'codes_did_not_match', error: 'Codes did not match.' };
      }

      const marker = `tars-link-${p.id}`;
      const line = `restrict,pty,port-forwarding ${p.publicKey} ${marker}`;
      try {
        const rr = await transport.run(target, rewriteArgv(marker, line));
        if (rr.code !== 0) {
          return { ok: false, code: 'remote_command_failed', error: `The machine did not accept the linked key: ${plainWords({ stderr: rr.stderr }, 'the machine did not accept it')}.` };
        }
      } catch (err) {
        return failOf(err, 'The connection to the machine was cut before the linked key was written.');
      }

      const machine: MachineRecord = existing ?? {
        id: p.id, name: p.name, address: address.address, fingerprint: connected.fingerprint,
        keyFile: p.keyFile, knownHostsFile: p.knownHostsFile, linkedAt: new Date(now()).toISOString(),
      };
      machines = [...machines.filter((m) => m.id !== machine.id), machine];
      save();

      let deleted: MachineRunResult;
      try {
        deleted = await transport.run(target, deleteSecretArgv(p.id));
      } catch (err) {
        return failOf(err, 'The machine was linked, but the connection was cut before its one-time secret was removed.');
      }
      if (deleted.code !== 0) {
        return { ok: false, code: 'remote_command_failed', error: 'The machine was linked, but its one-time secret could not be removed there. Try again.' };
      }
      return finishLinked(p, machine);
    },

    /** Forgets a pending line and removes its key. A used, expired or already cancelled line returns false. */
    cancel(rawId: unknown): boolean {
      if (typeof rawId !== 'string') return false;
      expireOld();
      if (!pending.has(rawId)) return false;
      pending.delete(rawId);
      cancelled.add(rawId);
      forgetKey(rawId);
      return true;
    },

    list(): MachineRecord[] {
      return machines.map((m) => ({ ...m }));
    },

    get(id: string): MachineRecord | undefined {
      const m = machines.find((x) => x.id === id);
      return m ? { ...m } : undefined;
    },

    countAgents(id: string): number {
      return options.agentsOn?.(id).length ?? 0;
    },

    /** Renames a linked machine, refusing a name another machine already carries. */
    rename(id: string, rawName: unknown): Ok<{ machine: MachineRecord }> | Fail {
      const name = parseMachineName(rawName);
      if (!name.ok) return name;
      const m = machines.find((x) => x.id === id);
      if (!m) return { ok: false, code: 'unknown_machine', error: 'No machine is linked under this id.' };
      if (machines.some((x) => x.id !== id && x.name === name.name)) {
        return { ok: false, code: 'duplicate_name', error: `A machine named ${name.name} is already linked.` };
      }
      const updated = { ...m, name: name.name };
      machines = machines.map((x) => (x.id === id ? updated : x));
      save();
      return { ok: true, machine: { ...updated } };
    },

    /**
     * One act: stops the agents there, removes the key on both sides, deletes the pinned fingerprint and private half.
     * A stop that fails deletes nothing and names the agents that could not be stopped; the owner may revoke anyway,
     * which revokes on Tars's side and says who may still run there and that the key line may still be on the machine.
     */
    async revoke(id: string, opts: { anyway?: boolean } = {}): Promise<RevokeResult> {
      const m = machines.find((x) => x.id === id);
      if (!m) return { ok: false, code: 'unknown_machine', error: 'No machine is linked under this id.' };
      const agents = options.agentsOn?.(id) ?? [];
      let stopped = 0;
      let failed: RevokeFailure[] = [];
      if (agents.length) {
        if (!options.stopAgents) {
          failed = agents.map((agentId) => ({ id: agentId, name: agentId, why: 'its agents must be stopped before the machine is revoked' }));
        } else {
          try {
            const r = await options.stopAgents(id);
            stopped = r.stopped;
            failed = r.failed ?? [];
          } catch (err) {
            const why = err instanceof Error && err.message ? err.message : String(err);
            failed = agents.map((agentId) => ({ id: agentId, name: agentId, why }));
          }
        }
      }
      if (failed.length && !opts.anyway) {
        const named = failed.map((f) => `${f.name} (${f.why})`).join(', ');
        return {
          ok: false, code: 'stop_failed', failed,
          error: `Could not stop ${named}. The machine was not revoked; try again, or revoke anyway.`,
        };
      }
      const target = targetFor(m);
      let remote: 'removed' | 'left' = 'removed';
      let removeLine: string | undefined;
      let error: string | undefined;
      try {
        await verifyTarget(m);
        const rr = await transport.run(target, removeArgv(`tars-link-${id}`, id));
        if (rr.code !== 0) {
          remote = 'left';
          error = `The machine refused to remove the key: ${plainWords({ stderr: rr.stderr }, 'the machine refused')}.`;
          removeLine = removeLineFor(id);
        }
      } catch (err) {
        remote = 'left';
        error = plainWords(err, 'the machine did not answer');
        removeLine = removeLineFor(id);
      }
      machines = machines.filter((x) => x.id !== id);
      save();
      pending.delete(id);
      forgetKey(id);
      try { await transport.close(target); } catch { /* nothing left to close */ }
      const warning = failed.length
        ? `The machine was revoked on this computer. ${failed.map((f) => `${f.name} (${f.why})`).join(', ')} could not be stopped and may still run on ${m.name}.${remote === 'left' ? ' The key line may still be on that machine.' : ''}`
        : undefined;
      return {
        ok: true, id, name: m.name, agents: agents.length, stopped, remote,
        ...(failed.length ? { failed } : {}),
        ...(warning ? { warning } : {}),
        ...(removeLine ? { removeLine } : {}),
        ...(error ? { error } : {}),
      };
    },

    /** The three methods the rest of Tars uses, whatever runs the connection. */
    async connect(id: string): Promise<{ fingerprint: string }> {
      const m = machines.find((x) => x.id === id);
      if (!m) throw new MachineLinkError('unknown_machine', 'No machine is linked under this id.');
      const r = await verifyTarget(m);
      return { fingerprint: r.fingerprint };
    },

    async run(id: string, argv: string[], input?: string): Promise<MachineRunResult> {
      const m = machines.find((x) => x.id === id);
      if (!m) throw new MachineLinkError('unknown_machine', 'No machine is linked under this id.');
      await verifyTarget(m);
      return transport.run(targetFor(m), argv, input);
    },

    async close(id: string): Promise<void> {
      const m = machines.find((x) => x.id === id);
      if (!m) return;
      await transport.close(targetFor(m));
    },
  };
}

export type MachineLinks = ReturnType<typeof createMachineLinks>;

const processLinks = new Map<string, { links: MachineLinks; options: MachineLinkOptions }>();

/**
 * The one for the process: linked machines under ~/.tars-private/machines, reached with Tars's own key. The window's
 * handlers and the placement bridge share this instance, so a machine linked after Tars started is seen at once and a
 * pending link's key is never mistaken for an orphan. Options given on a later call (the handlers' agentsOn and
 * stopAgents) are attached to the same instance.
 */
export function defaultMachineLinks(extra: Partial<MachineLinkOptions> = {}): MachineLinks {
  const dir = extra.dir ?? privatePath('machines');
  const existing = processLinks.get(dir);
  if (existing) {
    if (extra.agentsOn) existing.options.agentsOn = extra.agentsOn;
    if (extra.stopAgents) existing.options.stopAgents = extra.stopAgents;
    return existing.links;
  }
  const options: MachineLinkOptions = { dir, transport: sshTransport(), ...extra };
  const links = createMachineLinks(options);
  processLinks.set(dir, { links, options });
  return links;
}
