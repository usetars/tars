// Le code du build lui-meme, pour un dossier personnel : ecrit ~/.tars comme un demarrage de Tars, et imprime les lignes de
// commande que ses fournisseurs composent. HOME est celui du cas. electron est une doublure : seuls les chemins d'app servent.
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Le build est en CommonJS.
const require = createRequire(import.meta.url);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const app = { isPackaged: false, getAppPath: () => repo, getPath: () => process.env.HOME, getVersion: () => require(path.join(repo, 'package.json')).version, getName: () => 'Tars', on() {}, once() {}, whenReady: () => new Promise(() => {}) };
const any = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : any), apply: () => any, construct: () => any });
const load = Module._load;
Module._load = function (id, ...rest) { return id === 'electron' ? new Proxy({}, { get: (_t, k) => (k === 'app' ? app : k === '__esModule' ? false : any) }) : load.call(this, id, ...rest); };
const say = console.log; console.log = console.warn = () => {};
const dist = p => require(path.join(repo, 'electron', 'dist', p));
if (process.argv[2] === 'start') dist('utils/index.js').ensureAgentInstructions();
const { getProvider } = dist('providers/index.js');
const { posixWords } = dist('platform/posix-words.js');
const line = (id, more) => posixWords(getProvider(id).buildInteractiveCommand({ binaryPath: 'BIN', prompt: 'Say OK', permissionMode: 'bypass', workingDir: process.argv[3], agentId: 'a1', ...more }));
say(JSON.stringify({ claudeWorker: line('claude', {}), claudeLead: line('claude', { orchestratorMode: true }), codex: line('codex', {}), qwen: line('qwen-code', {}) }));
process.exit(0);
