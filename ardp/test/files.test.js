'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { listFolder, normalise } = require('../src/host/files');

const win = process.platform === 'win32';

// spelled the way the system spells it: a temp folder can be handed out by its short name
function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ardp-files-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a folder is listed with folders first, sizes and times', async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'zeta'));
  fs.mkdirSync(path.join(dir, 'Alpha'));
  fs.writeFileSync(path.join(dir, 'notes 10.txt'), 'x'.repeat(10));
  fs.writeFileSync(path.join(dir, 'notes 2.txt'), 'four');
  fs.writeFileSync(path.join(dir, 'beta.bin'), Buffer.alloc(2048));

  const listing = await listFolder(dir);
  assert.equal(listing.path, dir);
  assert.equal(listing.parent, path.dirname(dir));
  assert.equal(listing.sep, path.sep);
  assert.equal(listing.truncated, false);
  assert.deepEqual(listing.entries.map((e) => [e.name, e.kind, e.size]), [
    ['Alpha', 'folder', null],
    ['zeta', 'folder', null],
    ['beta.bin', 'file', 2048],
    ['notes 2.txt', 'file', 4],
    ['notes 10.txt', 'file', 10],
  ]);
  for (const entry of listing.entries) assert.ok(Math.abs(entry.modified - Date.now()) < 60000);

  // going up and back down ends in the same place, however the path was written
  const back = await listFolder(`${path.join(dir, 'zeta')}${path.sep}..${path.sep}.${path.sep}`);
  assert.equal(back.path, dir);
});

test('browsing starts at the disks of this computer', async () => {
  const top = await listFolder('');
  assert.equal(top.path, '');
  assert.equal(top.parent, null);
  assert.ok(top.entries.length >= 1 && top.entries.every((e) => e.kind === 'drive'));
  if (win) assert.ok(top.entries.some((e) => /^[A-Z]:\\$/.test(e.name)));
  else assert.deepEqual(top.entries.map((e) => e.name), ['/']);
  // each of them can be opened, and has nothing above it but the list of disks
  const first = await listFolder(top.entries[0].name);
  assert.equal(first.parent, '');
});

test('only a folder on this computer is ever looked at', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'file.txt'), 'x');
  const code = (target, options) =>
    listFolder(target, options).then(
      () => 'listed',
      (err) => err.code,
    );

  // another computer's share would make this one sign in to it
  for (const target of ['\\\\evil\\share', '//evil/share', '\\\\?\\C:\\', '\\\\.\\PhysicalDrive0', 'C:', 'relative\\folder', 'C:\\folder\\file.txt:stream', 'C:\\a\0b', `C:\\${'x'.repeat(2000)}`]) {
    assert.equal(await code(target, { platform: 'win32' }), 'denied', target);
  }
  for (const target of ['relative/folder', '~/secrets', 'C:\\Windows', '', undefined].slice(0, 3)) {
    assert.equal(await code(target, { platform: 'linux' }), 'denied', target);
  }
  for (const target of [42, {}, ['/'], true]) assert.equal(await code(target), 'denied');

  assert.equal(await code(path.join(dir, 'gone')), 'no_such_folder');
  assert.equal(await code(path.join(dir, 'file.txt')), 'not_a_folder');
});

test('paths are tidied the way the system would read them', () => {
  assert.equal(normalise('C:/Users/../Windows//System32/', 'win32'), 'C:\\Windows\\System32');
  assert.equal(normalise('c:\\', 'win32'), 'c:\\');
  assert.equal(normalise('C:\\..\\..\\', 'win32'), 'C:\\');
  assert.equal(normalise('/usr//local/../bin/', 'linux'), '/usr/bin');
  assert.equal(normalise('/../..', 'darwin'), '/');
});

test('a huge folder is cut off and says so', async (t) => {
  const dir = tempDir(t);
  for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(dir, `f${i}`), '');
  const listing = await listFolder(dir, { max: 12 });
  assert.equal(listing.entries.length, 12);
  assert.equal(listing.truncated, true);
});

test('a link is followed to where it really leads, and that place is checked too', async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'real'));
  fs.writeFileSync(path.join(dir, 'real', 'inside.txt'), 'x');
  try {
    fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'shortcut'), 'junction');
  } catch {
    t.skip('links cannot be made here');
    return;
  }
  const top = await listFolder(dir);
  assert.equal(top.entries.find((e) => e.name === 'shortcut').kind, 'link');
  const through = await listFolder(path.join(dir, 'shortcut'));
  assert.equal(through.path, path.join(dir, 'real'));
  assert.deepEqual(through.entries.map((e) => e.name), ['inside.txt']);
});

test('files are copied in pieces, made, renamed and thrown away', async (t) => {
  const { work, PIECE } = require('../src/host/files');
  const dir = tempDir(t);
  const file = path.join(dir, 'movie.bin');
  const code = (promise) =>
    promise.then(
      () => 'done',
      (err) => err.code,
    );

  // in: the first piece makes the file, each later one goes exactly on the end
  assert.deepEqual(await work('write', { path: file, offset: 0, bytes: Buffer.from('hello ') }), { size: 6 });
  assert.deepEqual(await work('write', { path: file, offset: 6, bytes: Buffer.from('world') }), { size: 11 });
  assert.equal(fs.readFileSync(file, 'utf8'), 'hello world');
  assert.equal(await code(work('write', { path: file, offset: 0, bytes: Buffer.from('again') })), 'exists', 'a file that is there is never replaced');
  assert.equal(await code(work('write', { path: file, offset: 3, bytes: Buffer.from('x') })), 'bad_offset');
  assert.equal(await code(work('write', { path: file, offset: 11, bytes: Buffer.alloc(PIECE + 1) })), 'denied');
  assert.equal(await code(work('write', { path: path.join(dir, 'gone', 'x.txt'), offset: 0, bytes: Buffer.alloc(0) })), 'no_such_folder');
  await work('write', { path: path.join(dir, 'empty.txt'), offset: 0, bytes: Buffer.alloc(0) });
  assert.equal(fs.statSync(path.join(dir, 'empty.txt')).size, 0);

  // out: a short piece is the end
  assert.equal((await work('read', { path: file, offset: 0, length: 5 })).toString(), 'hello');
  assert.equal((await work('read', { path: file, offset: 6, length: 100 })).toString(), 'world');
  assert.equal((await work('read', { path: file, offset: 11, length: 100 })).length, 0);
  assert.equal(await code(work('read', { path: dir, offset: 0, length: 10 })), 'not_a_file');
  assert.equal(await code(work('read', { path: file, offset: 0, length: PIECE + 1 })), 'denied');
  assert.equal(await code(work('read', { path: file, offset: -1, length: 10 })), 'denied');

  // folders and names
  assert.deepEqual(await work('mkdir', { path: path.join(dir, 'Projects') }), { path: path.join(dir, 'Projects') });
  assert.equal(await code(work('mkdir', { path: path.join(dir, 'Projects') })), 'exists');
  await work('rename', { path: file, to: path.join(dir, 'Projects', 'film.bin') });
  assert.ok(!fs.existsSync(file) && fs.existsSync(path.join(dir, 'Projects', 'film.bin')));
  assert.equal(await code(work('rename', { path: path.join(dir, 'empty.txt'), to: path.join(dir, 'Projects') })), 'exists', 'never onto something that is there');
  await work('rename', { path: path.join(dir, 'empty.txt'), to: path.join(dir, 'Empty.txt') });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['Empty.txt', 'Projects']);

  // names a system would read as something else
  for (const name of ['what?.txt', 'trailing.', 'trailing ', 'NUL', 'com1.txt', 'a<b', 'tab\there']) {
    assert.equal(await code(work('mkdir', { path: `C:\\folder\\${name}` }, { platform: 'win32' })), 'bad_name', name);
  }
  assert.equal(await code(work('mkdir', { path: 'C:\\folder\\x:stream' }, { platform: 'win32' })), 'denied');
  for (const target of ['\\\\evil\\share\\x', 'C:\\', 'relative.txt']) {
    assert.equal(await code(work('remove', { path: target }, { platform: 'win32' })), 'denied', target);
    assert.equal(await code(work('write', { path: target, offset: 0, bytes: Buffer.alloc(0) }, { platform: 'win32' })), 'denied', target);
  }
  assert.equal(await code(work('format', { path: dir })), 'denied');

  // thrown away: into the bin where there is one, for good where there is not
  const binned = [];
  await work('remove', { path: path.join(dir, 'Empty.txt') }, { trash: async (at) => binned.push(at) });
  assert.deepEqual(binned, [path.join(dir, 'Empty.txt')]);
  assert.ok(fs.existsSync(path.join(dir, 'Empty.txt')));
  await work('remove', { path: path.join(dir, 'Projects') });
  assert.ok(!fs.existsSync(path.join(dir, 'Projects')));
  assert.equal(await code(work('remove', { path: path.join(dir, 'Projects') })), 'no_such_folder');
});

test('a link is removed itself, not what it leads to', async (t) => {
  const { work } = require('../src/host/files');
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'real'));
  fs.writeFileSync(path.join(dir, 'real', 'keep.txt'), 'x');
  try {
    fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'shortcut'), 'junction');
  } catch {
    t.skip('links cannot be made here');
    return;
  }
  await work('remove', { path: path.join(dir, 'shortcut') });
  assert.ok(!fs.existsSync(path.join(dir, 'shortcut')));
  assert.ok(fs.existsSync(path.join(dir, 'real', 'keep.txt')));
});
