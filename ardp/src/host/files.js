'use strict';

const fs = require('fs');
const nodePath = require('path');
const { ArdpError } = require('../protocol/errors');

const MAX_ENTRIES = 5000;
const MAX_PATH = 1024;
const AT_ONCE = 48;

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
  if (err.code === 'ENOENT') return refuse('no_such_folder', 'That folder is not there any more.');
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

module.exports = { listFolder, normalise, MAX_ENTRIES };
