'use strict';

const fs = require('fs');
const nodePath = require('path');
const { ArdpError } = require('../protocol/errors');

const MAX_ENTRIES = 5000;
const MAX_PATH = 1024;
const AT_ONCE = 48;
// the most of a file that is read or written in one go
const PIECE = 1024 * 1024;

const refuse = (code, text) => new ArdpError(code, text);

// a drive letter can be a network share that is switched off; it gets a moment, not a minute
const soon = (promise, ms) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);

// a folder on one of this computer's own disks, written out in full. nothing else is
// looked at: a network path would make this computer sign in to a server the caller picked
function normalise(target, platform = process.platform) {
  if (typeof target !== 'string' || !target || target.length > MAX_PATH || target.includes('\0')) throw refuse('denied', 'That is not a folder on this computer.');
  if (platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]/.test(target)) throw refuse('denied', 'That is not a folder on this computer.');
    const clean = nodePath.win32.normalize(target);
    // a second colon names a hidden stream of a file, not a folder
    if (!/^[A-Za-z]:\\/.test(clean) || clean.indexOf(':', 2) !== -1) throw refuse('denied', 'That is not a folder on this computer.');
    return clean.length > 3 ? clean.replace(/\\+$/, '') : clean;
  }
  if (!target.startsWith('/')) throw refuse('denied', 'That is not a folder on this computer.');
  const clean = nodePath.posix.normalize(target);
  return clean.length > 1 ? clean.replace(/\/+$/, '') : clean;
}

const failure = (err) => {
  if (err instanceof ArdpError) return err;
  if (err.code === 'ENOENT') return refuse('no_such_folder', 'That is not there any more.');
  if (err.code === 'EEXIST') return refuse('exists', 'Something with that name is already there.');
  if (err.code === 'ENOSPC') return refuse('no_room', 'That disk is full.');
  if (err.code === 'EISDIR') return refuse('not_a_file', 'That is a folder, not a file.');
  if (err.code === 'EXDEV') return refuse('other_disk', 'That is on another disk. Copy it instead.');
  if (err.code === 'EBUSY') return refuse('in_use', 'That is in use.');
  if (err.code === 'ENOTDIR') return refuse('not_a_folder', 'That is a file, not a folder.');
  if (err.code === 'EACCES' || err.code === 'EPERM') return refuse('not_allowed', 'That folder is closed to the account signed in there.');
  return refuse('unavailable', 'That folder could not be read.');
};

// where browsing starts: the drives on windows, the one root everywhere else
async function roots(platform = process.platform) {
  const sep = platform === 'win32' ? '\\' : '/';
  if (platform !== 'win32') return { path: '', parent: null, sep, entries: [{ name: '/', kind: 'drive', size: null, modified: null }], truncated: false };
  const found = await Promise.all(
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((letter) =>
      soon(
        fs.promises.access(`${letter}:\\`).then(
          () => letter,
          () => null,
        ),
        1500,
      ),
    ),
  );
  return { path: '', parent: null, sep, entries: found.filter(Boolean).map((letter) => ({ name: `${letter}:\\`, kind: 'drive', size: null, modified: null })), truncated: false };
}

async function describe(dir, entry) {
  const kind = entry.isSymbolicLink() ? 'link' : entry.isDirectory() ? 'folder' : entry.isFile() ? 'file' : 'other';
  try {
    const stat = await fs.promises.lstat(nodePath.join(dir, entry.name));
    return { name: entry.name, kind, size: kind === 'file' ? stat.size : null, modified: Math.round(stat.mtimeMs) };
  } catch {
    // some system files refuse even to be looked at; they are still there
    return { name: entry.name, kind, size: null, modified: null };
  }
}

// the names in one folder, with what is needed to draw a list of them. names only:
// nothing here opens a file or changes one
async function listFolder(target, { platform = process.platform, max = MAX_ENTRIES } = {}) {
  if (target === '' || target === undefined || target === null) return roots(platform);
  const sep = platform === 'win32' ? '\\' : '/';
  const path = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  try {
    const wanted = normalise(target, platform);
    // a link can lead anywhere, so where it really ends up is checked again
    const real = normalise(await fs.promises.realpath(wanted), platform);
    const dir = await fs.promises.opendir(real);
    const found = [];
    let truncated = false;
    try {
      for await (const entry of dir) {
        if (found.length >= max) {
          truncated = true;
          break;
        }
        found.push(entry);
      }
    } finally {
      await dir.close().catch(() => {});
    }

    const entries = [];
    for (let i = 0; i < found.length; i += AT_ONCE) {
      entries.push(...(await Promise.all(found.slice(i, i + AT_ONCE).map((entry) => describe(real, entry)))));
    }
    const rank = (e) => (e.kind === 'folder' ? 0 : 1);
    entries.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

    const up = path.dirname(real);
    return { path: real, parent: up === real ? '' : up, sep, entries, truncated };
  } catch (err) {
    throw failure(err);
  }
}

// a name for something on a disk. what a system would refuse, or read as something else, is turned away
function leaf(name, platform = process.platform) {
  const bad = () => refuse('bad_name', 'That name cannot be used.');
  if (typeof name !== 'string' || !name || name.length > 255 || name === '.' || name === '..' || /[\0/]/.test(name)) throw bad();
  if (platform === 'win32' && (/[<>:"\\|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name))) throw bad();
  return name;
}

// where something is, or is about to be. its folder is followed to where that really is and
// its own name is taken as written, so a link is moved or removed itself, not what it leads to
async function place(target, platform) {
  const path = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  const wanted = normalise(target, platform);
  if (!path.basename(wanted) || path.dirname(wanted) === wanted) throw refuse('denied', 'A whole disk cannot be changed.');
  const name = leaf(path.basename(wanted), platform);
  const folder = normalise(await fs.promises.realpath(path.dirname(wanted)), platform);
  return path.join(folder, name);
}

const there = (file) =>
  fs.promises.lstat(file).then(
    () => true,
    () => false,
  );

async function makeFolder(target, { platform = process.platform } = {}) {
  try {
    const at = await place(target, platform);
    await fs.promises.mkdir(at);
    return { path: at };
  } catch (err) {
    throw failure(err);
  }
}

// a new name, another folder, or both. never onto something that is already there
async function move(from, to, { platform = process.platform } = {}) {
  try {
    const source = await place(from, platform);
    const target = await place(to, platform);
    // the same thing spelled in other capitals is a rename, where capitals do not tell names apart
    const same = source === target || (platform !== 'linux' && source.toLowerCase() === target.toLowerCase());
    if (!same && (await there(target))) throw refuse('exists', 'Something with that name is already there.');
    await fs.promises.rename(source, target);
    return { path: target };
  } catch (err) {
    throw failure(err);
  }
}

// with a bin to put it in, it can be taken out again. without one it is gone
async function remove(target, { platform = process.platform, trash } = {}) {
  try {
    const at = await place(target, platform);
    await fs.promises.lstat(at);
    if (trash) await trash(at);
    else await fs.promises.rm(at, { recursive: true });
    return {};
  } catch (err) {
    throw failure(err);
  }
}

const whole = (n, max) => Number.isInteger(n) && n >= 0 && n <= max;

// a piece of one file. fewer bytes than were asked for means that was the end of it
async function readPiece(target, offset, length, { platform = process.platform } = {}) {
  try {
    if (!whole(offset, Number.MAX_SAFE_INTEGER) || !whole(length, PIECE) || !length) throw refuse('denied', 'That is not a piece of a file.');
    const at = normalise(await fs.promises.realpath(normalise(target, platform)), platform);
    // looked at before it is opened: opening a pipe or a device would wait for ever
    if (!(await fs.promises.stat(at)).isFile()) throw refuse('not_a_file', 'That is not a file.');
    const handle = await fs.promises.open(at, 'r');
    try {
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch (err) {
    throw failure(err);
  }
}

// a file arrives in pieces, in order. the first one makes the file and never replaces one
// that is there; each later one goes exactly on the end of what has arrived
async function writePiece(target, offset, bytes, { platform = process.platform } = {}) {
  try {
    if (!whole(offset, Number.MAX_SAFE_INTEGER) || !Buffer.isBuffer(bytes) || bytes.length > PIECE) throw refuse('denied', 'That is not a piece of a file.');
    const at = await place(target, platform);
    const handle = await fs.promises.open(at, offset === 0 ? 'wx' : 'r+');
    try {
      if (offset !== 0) {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size !== offset) throw refuse('bad_offset', 'That file changed while it was being copied.');
      }
      if (bytes.length) await handle.write(bytes, 0, bytes.length, offset);
    } finally {
      await handle.close();
    }
    return { size: offset + bytes.length };
  } catch (err) {
    throw failure(err);
  }
}

// everything that can be done to files here, by name. the host and the window that shows
// this computer's own files both go through it
function work(op, args = {}, { platform = process.platform, trash } = {}) {
  switch (op) {
    case 'list':
      return listFolder(args.path, { platform });
    case 'read':
      return readPiece(args.path, args.offset, args.length, { platform });
    case 'write':
      return writePiece(args.path, args.offset, args.bytes, { platform });
    case 'mkdir':
      return makeFolder(args.path, { platform });
    case 'rename':
      return move(args.path, args.to, { platform });
    case 'remove':
      return remove(args.path, { platform, trash });
    default:
      return Promise.reject(refuse('denied', 'That cannot be done to a file.'));
  }
}

module.exports = { listFolder, normalise, leaf, makeFolder, move, remove, readPiece, writePiece, work, MAX_ENTRIES, PIECE };
