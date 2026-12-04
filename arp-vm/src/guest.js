'use strict';

const fs = require('fs');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const here = require('path');
const path = require('path').posix;

const MAX_LINE = 4 * 1024 * 1024;
const MAX_ENTRIES = 5000;
const PIECE = 1024 * 1024;

const refuse = (code, text) => Object.assign(new Error(text || code), { code });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// where the line to a guest's helper is, for one start of a vm. every start gets its own,
// under a name nobody could guess: a pipe on windows, a socket in a folder only this
// user can open elsewhere
function newLine(platform = process.platform) {
  const name = `arp-${crypto.randomBytes(12).toString('hex')}`;
  if (platform === 'win32') return { pipe: name, path: `\\\\.\\pipe\\${name}` };
  const dir = fs.mkdtempSync(here.join(os.tmpdir(), 'arp-'));
  const socket = here.join(dir, 'guest');
  return { socket, path: socket, dir };
}

function dropLine(line) {
  if (line && line.dir) fs.rmSync(line.dir, { recursive: true, force: true });
}

// qemu makes its end a moment after it starts, so this keeps trying for a while
async function reach(line, wait = 8000, given = () => false) {
  const end = Date.now() + wait;
  for (;;) {
    const stream = await new Promise((resolve) => {
      const socket = net.connect(line.path);
      socket.once('connect', () => resolve(socket));
      socket.once('error', () => resolve(null));
    });
    if (stream && !given()) return stream;
    if (stream) stream.destroy();
    if (given() || Date.now() > end) throw refuse('no_channel');
    await sleep(60);
  }
}

// the helper that runs inside a guest, qemu's guest agent: one json object per line, one
// question at a time, over a channel only arp holds. nothing answers until the guest has
// started and the agent is installed in it
class Agent {
  constructor(stream) {
    this.stream = stream;
    this.closed = false;
    this.text = '';
    this.waiter = null;
    this.synced = false;
    this.turn = Promise.resolve();
    stream.setEncoding('utf8');
    stream.on('data', (text) => this._feed(text));
    stream.on('error', () => this._end());
    stream.on('close', () => this._end());
  }

  // questions are asked one after another: an answer carries no name, only its place in line
  execute(command, args, wait = 15000) {
    const run = this.turn.catch(() => {}).then(() => this._ask(command, args, wait));
    this.turn = run;
    return run;
  }

  async _ask(command, args, wait) {
    if (this.closed) throw refuse('no_agent');
    if (!this.synced) await this._sync();
    return this._send({ execute: command, ...(args ? { arguments: args } : {}) }, wait, () => true);
  }

  // answers to questions nobody is waiting for any more are skipped up to this one
  async _sync() {
    const id = Math.floor(Math.random() * 0x7fffffff);
    await this._send({ execute: 'guest-sync', arguments: { id } }, 2500, (message) => message.return === id).catch(() => {
      throw refuse('no_agent');
    });
    this.synced = true;
  }

  _send(message, wait, mine) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        this.synced = false;
        reject(refuse('no_agent'));
      }, wait);
      this.waiter = { mine, resolve, reject, timer };
      this.stream.write(`${JSON.stringify(message)}\n`);
    });
  }

  _feed(text) {
    this.text += text;
    for (;;) {
      const end = this.text.indexOf('\n');
      if (end === -1) break;
      const line = this.text.slice(0, end).replace(/^\xff/, '').trim();
      this.text = this.text.slice(end + 1);
      if (line) this._line(line);
    }
    if (this.text.length > MAX_LINE) this._end();
  }

  _line(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const waiter = this.waiter;
    if (!waiter || !message || typeof message !== 'object' || !waiter.mine(message)) return;
    this.waiter = null;
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(refuse(/disabled|blocked/i.test(String(message.error.desc)) ? 'agent_locked' : 'unavailable', String(message.error.desc || '')));
    else waiter.resolve(message.return);
  }

  close() {
    this._end();
    this.stream.destroy();
  }

  _end() {
    if (this.closed) return;
    this.closed = true;
    const waiter = this.waiter;
    this.waiter = null;
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.reject(refuse('no_agent'));
    }
  }
}

// what the guest's own shell is asked to do. the first word after the script names the
// job, the rest are its paths; a script ends with a number that says how it went
const there = (n) => `{ [ -e "$${n}" ] || [ -L "$${n}" ]; }`;
// a new thing belongs to whoever owns the folder it is put in, not to the agent's root
const owned = 'chown "$(stat -c %u:%g -- "$(dirname -- "$1")")" -- "$1"';
const SCRIPTS = {
  list: `cd -- "$1" 2>/dev/null || { [ -e "$1" ] && exit 20; exit 2; }
pwd -P
n=0
for f in * .[!.]* ..?*; do
  { [ -e "$f" ] || [ -L "$f" ]; } || continue
  n=$((n+1)); [ "$n" -gt ${MAX_ENTRIES} ] && { echo more; break; }
  stat -c '%F|%s|%Y|%n' -- "$f" 2>/dev/null
done
exit 0`,
  create: `${there(1)} && exit 17; [ -d "$(dirname -- "$1")" ] || exit 2; : > "$1" || exit 13; ${owned}; exit 0`,
  mkdir: `${there(1)} && exit 17; [ -d "$(dirname -- "$1")" ] || exit 2; mkdir -- "$1" || exit 13; ${owned}; exit 0`,
  rename: `${there(1)} || exit 2; ${there(2)} && exit 17; mv -- "$1" "$2" || exit 13; exit 0`,
  remove: `${there(1)} || exit 2; rm -rf -- "$1" || exit 13; exit 0`,
  kind: `[ -f "$1" ] && exit 0; ${there(1)} && exit 21; exit 2`,
};
const WENT = { 2: 'no_such_folder', 13: 'not_allowed', 17: 'exists', 20: 'not_a_folder', 21: 'not_a_file' };

// a full path inside the guest, tidied. the guest is its own computer: nothing here can
// name a file on the computer that runs it
function tidy(target) {
  if (typeof target !== 'string' || !target.startsWith('/') || target.length > 1024 || target.includes('\0')) throw refuse('denied');
  const clean = path.normalize(target);
  return clean.length > 1 ? clean.replace(/\/+$/, '') : clean;
}

// something to make, move or remove has to be below the top: the root itself stays
function below(target) {
  const clean = tidy(target);
  if (clean === '/') throw refuse('denied');
  return clean;
}

const whole = (n, max) => Number.isInteger(n) && n >= 0 && n <= max;

// the files inside a running guest, through its agent. the same questions a computer's own
// disks answer, so the same window shows them
class GuestFiles {
  constructor(agent) {
    this.agent = agent;
    this.system = '';
  }

  async work(op, args = {}) {
    if (!this.agent || this.agent.closed) throw refuse('no_agent');
    if (!this.system) {
      const info = await this.agent.execute('guest-get-osinfo').catch((err) => {
        if (err.code === 'no_agent') throw err;
        return {};
      });
      this.system = String((info && info.id) || 'linux');
    }
    // a windows guest has no shell of this kind to ask
    if (this.system === 'mswindows') throw refuse('guest_windows');
    switch (op) {
      case 'list':
        return this.list(args.path);
      case 'read':
        return this.read(args.path, args.offset, args.length);
      case 'write':
        return this.write(args.path, args.offset, args.bytes);
      case 'mkdir':
        await this._shell('mkdir', [below(args.path)]);
        return { path: below(args.path) };
      case 'rename':
        await this._shell('rename', [below(args.path), below(args.to)], 120000);
        return { path: below(args.to) };
      case 'remove':
        // a guest has no bin that arp knows of: this is for good
        await this._shell('remove', [below(args.path)], 120000);
        return {};
      default:
        throw refuse('denied');
    }
  }

  async list(target) {
    if (target === '' || target === undefined || target === null) return { path: '', parent: null, sep: '/', entries: [{ name: '/', kind: 'drive', size: null, modified: null }], truncated: false };
    const lines = (await this._shell('list', [tidy(target)])).split('\n');
    const real = lines.shift() || tidy(target);
    const entries = [];
    let truncated = false;
    for (const line of lines) {
      if (line === 'more') truncated = true;
      const found = /^([^|]*)\|(\d+)\|(\d+)\|(.+)$/.exec(line);
      // a name with a line break in it does not come through whole, and is left out
      if (!found || found[4].includes('/')) continue;
      const kind = found[1].startsWith('regular') ? 'file' : found[1] === 'directory' ? 'folder' : found[1] === 'symbolic link' ? 'link' : 'other';
      entries.push({ name: found[4], kind, size: kind === 'file' ? Number(found[2]) : null, modified: Number(found[3]) * 1000 });
    }
    const rank = (e) => (e.kind === 'folder' ? 0 : 1);
    entries.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    return { path: real, parent: real === '/' ? '' : path.dirname(real), sep: '/', entries, truncated };
  }

  async read(target, offset, length) {
    if (!whole(offset, Number.MAX_SAFE_INTEGER) || !whole(length, PIECE) || !length) throw refuse('denied');
    const file = tidy(target);
    await this._shell('kind', [file]);
    const handle = await this.agent.execute('guest-file-open', { path: file, mode: 'r' });
    try {
      if (offset) await this.agent.execute('guest-file-seek', { handle, offset, whence: 0 });
      const parts = [];
      let got = 0;
      while (got < length) {
        const piece = await this.agent.execute('guest-file-read', { handle, count: length - got });
        const bytes = Buffer.from(String(piece['buf-b64'] || ''), 'base64');
        parts.push(bytes);
        got += bytes.length;
        if (piece.eof || !bytes.length) break;
      }
      return Buffer.concat(parts);
    } finally {
      await this.agent.execute('guest-file-close', { handle }).catch(() => {});
    }
  }

  // the first piece makes the file and never replaces one. later ones go exactly on the end
  async write(target, offset, bytes) {
    if (!whole(offset, Number.MAX_SAFE_INTEGER) || !Buffer.isBuffer(bytes) || bytes.length > PIECE) throw refuse('denied');
    const file = below(target);
    if (offset === 0) await this._shell('create', [file]);
    if (!bytes.length) return { size: offset };
    const handle = await this.agent.execute('guest-file-open', { path: file, mode: 'a' });
    try {
      const end = await this.agent.execute('guest-file-seek', { handle, offset: 0, whence: 2 });
      if (end.position !== offset) throw refuse('bad_offset');
      let sent = 0;
      while (sent < bytes.length) {
        const wrote = await this.agent.execute('guest-file-write', { handle, 'buf-b64': bytes.subarray(sent).toString('base64') }, 60000);
        if (!wrote.count) throw refuse('no_room');
        sent += wrote.count;
      }
      await this.agent.execute('guest-file-flush', { handle });
    } finally {
      await this.agent.execute('guest-file-close', { handle }).catch(() => {});
    }
    return { size: offset + bytes.length };
  }

  // runs one of the scripts in the guest and waits for it. resolves with what it printed
  async _shell(job, args, wait = 30000) {
    const started = await this.agent.execute('guest-exec', { path: '/bin/sh', arg: ['-c', SCRIPTS[job], `arp-${job}`, ...args], 'capture-output': true });
    const end = Date.now() + wait;
    for (;;) {
      const status = await this.agent.execute('guest-exec-status', { pid: started.pid });
      if (status.exited) {
        if (status.exitcode === 0) return Buffer.from(String(status['out-data'] || ''), 'base64').toString('utf8');
        const said = Buffer.from(String(status['err-data'] || ''), 'base64').toString('utf8');
        if (/No space left/i.test(said)) throw refuse('no_room');
        throw refuse(WENT[status.exitcode] || 'unavailable', said.trim().split('\n').pop());
      }
      if (Date.now() > end) throw refuse('timeout');
      await sleep(40);
    }
  }
}

module.exports = { Agent, GuestFiles, SCRIPTS, tidy, newLine, dropLine, reach };
