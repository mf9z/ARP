'use strict';

const files = require('../host/files');
const { ArdpError } = require('../protocol/errors');

// under what a connection takes in one message
const PIECE = 192 * 1024;
const MAX_DEPTH = 40;
const KINDS = ['folder', 'file', 'link', 'drive'];

const coded = (code) => new ArdpError(code);

// a name that is one step in a path and nothing more. a listing from another computer
// must not be able to say "..\\..\\somewhere else"
const step = (name) => typeof name === 'string' && !!name && name.length <= 255 && name !== '.' && name !== '..' && !/[\\/\0]/.test(name);

// a folder's contents as another computer reported them: data from the network
function tidyListing(raw) {
  if (!raw || typeof raw !== 'object') return { error: 'unavailable' };
  if (raw.error !== undefined) return { error: typeof raw.error === 'string' && /^[a-z_]{1,32}$/.test(raw.error) ? raw.error : 'unavailable' };
  const top = raw.path === '' || raw.path === undefined;
  const entries = (Array.isArray(raw.entries) ? raw.entries : [])
    .slice(0, 5000)
    // a disk is named by its whole path, "C:\\". everything else by one step
    .filter((e) => e && typeof e === 'object' && (top && e.kind === 'drive' ? typeof e.name === 'string' && !!e.name && e.name.length <= 255 : step(e.name)))
    .map((e) => ({
      name: e.name,
      kind: KINDS.includes(e.kind) ? e.kind : 'other',
      size: Number.isFinite(e.size) && e.size >= 0 ? e.size : null,
      modified: Number.isFinite(e.modified) ? e.modified : null,
    }));
  return {
    path: typeof raw.path === 'string' ? raw.path.slice(0, 1024) : '',
    parent: typeof raw.parent === 'string' ? raw.parent.slice(0, 1024) : null,
    sep: raw.sep === '\\' ? '\\' : '/',
    entries,
    truncated: raw.truncated === true,
  };
}

// places files can be. each answers the same few questions, so one window and one way
// of copying serve this computer, the one at the other end, and whatever comes next

// this computer's own disks
class LocalShelf {
  constructor({ trash } = {}) {
    this.name = 'This computer';
    this.trash = trash;
    this.bin = process.platform === 'darwin' ? 'It goes to the Trash.' : 'It goes to the Recycle Bin.';
  }

  list(path) {
    return files.listFolder(path);
  }

  read(path, offset, length) {
    return files.readPiece(path, offset, length);
  }

  write(path, offset, bytes) {
    return files.writePiece(path, offset, bytes);
  }

  mkdir(path) {
    return files.makeFolder(path);
  }

  rename(path, to) {
    return files.move(path, to);
  }

  // half a copied file is not worth keeping in the bin
  remove(path, { forGood = false } = {}) {
    return files.remove(path, { trash: forGood ? null : this.trash });
  }
}

// whatever a session is connected to: another computer, or a virtual machine. it may be
// gone by the time it is asked
class RemoteShelf {
  constructor(name, client, { bin = 'It goes to the Recycle Bin or Trash of that computer.' } = {}) {
    this.name = name;
    this.client = client;
    this.bin = bin;
  }

  _client() {
    const client = this.client();
    if (!client) throw coded('closed');
    return client;
  }

  async list(path) {
    const listing = tidyListing(await this._client().listFiles(path));
    if (listing.error) throw coded(listing.error);
    return listing;
  }

  read(path, offset, length) {
    return this._client().readFile(path, offset, length);
  }

  write(path, offset, bytes) {
    return this._client().writeFile(path, offset, bytes);
  }

  mkdir(path) {
    return this._client().fileDo('mkdir', { path });
  }

  rename(path, to) {
    return this._client().fileDo('rename', { path, to });
  }

  remove(path) {
    return this._client().fileDo('remove', { path });
  }
}

const join = (folder, sep, name) => (folder.endsWith(sep) ? folder + name : folder + sep + name);

// "notes.txt" becomes "notes (2).txt" where that name is taken. nothing is ever replaced
function freeName(name, kind, taken) {
  if (!taken.has(name.toLowerCase())) return name;
  const dot = kind === 'file' ? name.lastIndexOf('.') : -1;
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let n = 2; ; n++) {
    const next = `${stem} (${n})${ext}`;
    if (!taken.has(next.toLowerCase())) return next;
  }
}

// copies files and whole folders from one shelf into a folder of another, a piece at a
// time. resolves with how much was copied; an error says which name it stopped at
async function copy({ from, to, items, folder }, { stopped = () => false, progress = () => {} } = {}) {
  const tally = { files: 0, bytes: 0, name: '' };
  const check = () => {
    if (stopped()) throw coded('stopped');
  };

  async function file(source, dest, name) {
    tally.name = name;
    let offset = 0;
    let made = false;
    try {
      for (;;) {
        check();
        const piece = await from.read(source, offset, PIECE);
        if (piece.length || offset === 0) {
          await to.write(dest, offset, piece);
          made = true;
        }
        offset += piece.length;
        tally.bytes += piece.length;
        progress(tally);
        if (piece.length < PIECE) break;
      }
    } catch (err) {
      // half a file is worse than none. one that was already there is not ours to remove
      if (made) await to.remove(dest, { forGood: true }).catch(() => {});
      throw err;
    }
    tally.files += 1;
    progress(tally);
  }

  async function one(source, kind, dest, name, sep, depth) {
    check();
    if (!step(name)) throw coded('bad_name');
    if (kind === 'file') return file(source, dest, name);
    if (kind !== 'folder') return undefined;
    if (depth > MAX_DEPTH) throw coded('too_deep');
    tally.name = name;
    await to.mkdir(dest);
    const listing = await from.list(source);
    if (listing.truncated) throw coded('too_many');
    // links are left where they are: following one could go round for ever
    for (const entry of listing.entries) {
      if (entry.kind === 'file' || entry.kind === 'folder') await one(join(listing.path, listing.sep, entry.name), entry.kind, join(dest, sep, entry.name), entry.name, sep, depth + 1);
    }
    return undefined;
  }

  try {
    // listing the folder proves it is there, and says which names are taken in it
    const target = await to.list(folder);
    if (!target.path) throw coded('denied');
    const taken = new Set(target.entries.map((e) => e.name.toLowerCase()));
    for (const item of items) {
      const name = freeName(item.name, item.kind, taken);
      taken.add(name.toLowerCase());
      await one(item.path, item.kind, join(target.path, target.sep, name), name, target.sep, 0);
    }
  } catch (err) {
    err.at = tally.name;
    throw err;
  }
  return { files: tally.files, bytes: tally.bytes };
}

module.exports = { LocalShelf, RemoteShelf, copy, tidyListing, freeName, PIECE };
