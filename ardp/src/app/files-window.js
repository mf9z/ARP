'use strict';

const fs = require('fs');
const path = require('path');
const { BrowserWindow, dialog } = require('electron');
const { ArdpError } = require('../protocol/errors');
const { copy } = require('./shelves');

const SIDES = ['left', 'right'];
const text = (value, max = 1024) => (typeof value === 'string' ? value.slice(0, max) : '');
const reason = (err) => (err && typeof err.code === 'string' && /^[a-z_]{1,32}$/.test(err.code) ? err.code : 'unavailable');

// a window with two lists of files side by side: look through either, change either, and
// copy between them. the left one is this computer; what the right one is, is up to
// whoever opens it. shut() says why nothing may be shown just now, or nothing. mask()
// covers what private mode keeps off the screen
function openFiles({ parent, icon, quiet, title, shelves, shut = () => '', mask = (text) => text }) {
  const win = new BrowserWindow({
    width: 900,
    height: 540,
    minWidth: 660,
    minHeight: 320,
    show: false,
    frame: false,
    backgroundColor: '#f0f0f0',
    title: title(),
    icon,
    parent,
    fullscreenable: false,
    webPreferences: { preload: path.join(__dirname, 'preload', 'files.js'), contextIsolation: true, sandbox: true, spellcheck: false },
  });
  win.removeMenu();
  const ipc = win.webContents.ipc;
  let job = null;

  const shelf = (side) => {
    if (!SIDES.includes(side)) throw new ArdpError('denied');
    return shelves[side];
  };
  // every answer to the page is either what was asked for or a short word for why not
  const attempt = async (run) => {
    const why = shut();
    if (why) return { error: why };
    try {
      return (await run()) || {};
    } catch (err) {
      return { error: reason(err), name: text(err && err.at, 255) };
    }
  };

  const last = (full) => full.slice(Math.max(full.lastIndexOf('/'), full.lastIndexOf('\\')) + 1);

  // what a list shows in private mode: the same folders, with the account name in a path,
  // a computer's name and anything shaped like an address covered. the page keeps the
  // real names to work with, and draws these in their place
  const dressed = (listing) => {
    if (!listing || !Array.isArray(listing.entries)) return listing;
    const { path: folder, sep } = listing;
    const used = new Set();
    const entries = listing.entries.map((entry) => {
      if (!folder) return entry;
      const full = folder.endsWith(sep) ? folder + entry.name : folder + sep + entry.name;
      const masked = mask(full);
      const covered = masked === full ? entry.name : masked.slice(masked.lastIndexOf(sep) + 1);
      if (covered === entry.name) return entry;
      // two covered names in one folder still have to be told apart
      let label = covered;
      for (let n = 2; used.has(label); n++) label = `${covered} (${n})`;
      used.add(label);
      return { ...entry, label };
    });
    return { ...listing, entries, shown: mask(folder) };
  };

  const run = async (from, to, items, folder) => {
    if (job) throw new ArdpError('busy');
    job = { stopped: false };
    const mine = job;
    // something picked under a covered name is talked about under that name
    const covered = new Map();
    for (const item of items) {
      const masked = mask(item.path);
      if (masked !== item.path) covered.set(item.name, last(masked));
    }
    const named = (name) => covered.get(name) || mask(name || '');
    let told = 0;
    const tell = (state, always) => {
      if (win.isDestroyed() || (!always && Date.now() - told < 120)) return;
      told = Date.now();
      win.webContents.send('files:progress', state);
    };
    try {
      return await copy({ from, to, items, folder }, { stopped: () => mine.stopped || win.isDestroyed() || !!shut(), progress: (tally) => tell({ ...tally, name: named(tally.name) }) });
    } catch (err) {
      if (err && typeof err.at === 'string') err.at = named(err.at);
      throw err;
    } finally {
      job = null;
      tell({ done: true }, true);
    }
  };

  ipc.handle('files:about', () => ({ title: title(), names: { left: shelves.left.name, right: shelves.right.name } }));
  ipc.handle('files:list', (_e, side, target) => attempt(async () => dressed(await shelf(side).list(text(target)))));
  ipc.handle('files:act', (_e, side, op, args) =>
    attempt(async () => {
      const where = shelf(side);
      const given = args && typeof args === 'object' ? args : {};
      if (op === 'mkdir') return where.mkdir(text(given.path));
      if (op === 'rename') return where.rename(text(given.path), text(given.to));
      if (op !== 'remove') throw new ArdpError('denied');
      if (!quiet) {
        const { response } = await dialog.showMessageBox(win, {
          type: 'warning',
          message: `Delete "${text(given.name, 80) || 'this'}"${where === shelves.left ? '' : ` on ${where.name}`}?`,
          detail: where.bin,
          buttons: ['Delete', 'Cancel'],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
        });
        if (response !== 0) return { cancelled: true };
      }
      return where.remove(text(given.path));
    }),
  );
  ipc.handle('files:copy', (_e, order) =>
    attempt(() => {
      const given = order && typeof order === 'object' ? order : {};
      const items = (Array.isArray(given.items) ? given.items : [])
        .slice(0, 500)
        .filter((item) => item && typeof item === 'object' && ['file', 'folder'].includes(item.kind))
        .map((item) => ({ path: text(item.path), name: text(item.name, 255), kind: item.kind }));
      if (!items.length || given.from === given.to) throw new ArdpError('denied');
      return run(shelf(given.from), shelf(given.to), items, text(given.folder));
    }),
  );
  // things dragged in from this computer's own desktop
  ipc.handle('files:drop', (_e, dropped, side, folder) =>
    attempt(async () => {
      const items = [];
      for (const file of (Array.isArray(dropped) ? dropped : []).slice(0, 500)) {
        const stat = await fs.promises.lstat(text(file)).catch(() => null);
        if (stat && (stat.isFile() || stat.isDirectory())) items.push({ path: text(file), name: path.basename(text(file)), kind: stat.isDirectory() ? 'folder' : 'file' });
      }
      if (!items.length) throw new ArdpError('unavailable');
      return run(shelves.left, shelf(side), items, text(folder));
    }),
  );
  ipc.on('files:stop', () => {
    if (job) job.stopped = true;
  });

  const state = () => {
    if (!win.isDestroyed()) win.webContents.send('window:state', { maximized: win.isMaximized(), fullscreen: false, focused: win.isFocused() });
  };
  for (const event of ['focus', 'blur', 'maximize', 'unmaximize']) win.on(event, state);
  if (!quiet) win.once('ready-to-show', () => win.show());
  win.loadFile(path.join(__dirname, 'ui', 'files.html'));
  return win;
}

module.exports = { openFiles };
