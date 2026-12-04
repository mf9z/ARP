'use strict';

(async () => {
  const api = window.ardpFiles;
  const $ = (id) => document.getElementById(id);
  const body = document.body;

  $('min').addEventListener('click', () => api.window('minimize'));
  $('max').addEventListener('click', () => api.window('maximize'));
  $('close').addEventListener('click', () => api.window('close'));
  api.onWindow((w) => body.classList.toggle('inactive', !w.focused));

  const about = await api.about();
  document.title = about.title;
  $('window-title').textContent = about.title;

  // why something could not be done, in the words of the app rather than the other computer's
  const WHY = {
    denied: 'The other computer does not share its files. Someone there has to tick "Let them use the files on this computer" under This computer, and you need control of it.',
    busy: 'Something is still being copied or read. Try again in a moment.',
    timeout: 'The other computer did not answer. It may be running an older ARP.',
    no_such_folder: 'That is not there any more.',
    not_a_folder: 'That is a file, not a folder.',
    not_a_file: 'That is not a file.',
    not_allowed: 'That is closed to the account signed in there.',
    exists: 'Something with that name is already there.',
    bad_name: 'That name cannot be used there.',
    no_room: 'That disk is full.',
    other_disk: 'That is on another disk. Copy it instead.',
    in_use: 'That is in use.',
    no_agent:
      'The virtual machine is not answering about its files. It has to have finished starting, with the QEMU guest agent installed and running inside it. On Ubuntu: sudo apt install qemu-guest-agent. On Alpine: apk add qemu-guest-agent, then rc-update add qemu-guest-agent and rc-service qemu-guest-agent start.',
    no_channel: 'This virtual machine was started without a line to its files. Shut it down and start it again.',
    not_running: 'The virtual machine is not running.',
    guest_windows: 'The files inside a Windows virtual machine cannot be shown yet.',
    agent_locked: 'The guest agent inside the virtual machine is set up to refuse work on files.',
    bad_offset: 'The file changed while it was being copied.',
    too_many: 'That folder holds more than can be listed, so it was not copied.',
    too_deep: 'Those folders go deeper than can be copied.',
    stopped: 'Stopped. What was already copied is still there.',
    private: 'Private mode is on, so files are not shown.',
    closed: 'The session has ended.',
    lost: 'The connection was lost.',
    unavailable: 'That could not be done.',
  };
  const why = (result) => `${Object.hasOwn(WHY, result.error) ? WHY[result.error] : WHY.unavailable}${result.name ? ` (${plain(result.name)})` : ''}`;

  // a name is drawn as text and nothing else: nothing in it may rearrange the row
  const plain = (name) => name.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, '?');

  function size(bytes) {
    if (bytes === null) return '';
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let n = bytes / 1024;
    let u = 0;
    while (n >= 1024 && u < units.length - 1) {
      n /= 1024;
      u += 1;
    }
    return `${n >= 100 ? Math.round(n) : n.toFixed(1)} ${units[u]}`;
  }

  const when = (ms) => (ms === null ? '' : new Date(ms).toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }));
  const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

  function message(text) {
    $('message-text').textContent = text || '';
    $('message').hidden = !text;
  }

  // whichever list was used last is the one the buttons act on
  let active = 'right';
  let working = false;
  // what is being dragged from one of the lists, if anything
  let carried = null;
  const shelves = {};
  const other = (side) => (side === 'left' ? 'right' : 'left');

  function shelf(side) {
    const el = $(side);
    const rows = $(`${side}-list`);
    const me = { side, here: null, reading: false };
    $(`${side}-name`).textContent = about.names[side];

    const list = window.listbox(rows, buttons, (id) => enter(id));
    const entryAt = (id) => (me.here && id !== null ? me.here.entries[Number(id)] : null);
    // each computer says how its own paths are joined; a disk is already a whole path
    const inside = (name) => (me.here.path === '' ? name : me.here.path.endsWith(me.here.sep) ? me.here.path + name : me.here.path + me.here.sep + name);
    const holds = (entry) => !!entry && ['folder', 'drive', 'link'].includes(entry.kind);
    const takes = (entry) => !!entry && ['file', 'folder'].includes(entry.kind);

    function draw() {
      $(`${side}-path`).textContent = me.here.shown || me.here.path || 'Disks';
      $(`${side}-up`).disabled = me.here.parent === null;
      list.fill(
        me.here.entries.map((entry, i) => ({ id: String(i), name: plain(entry.label || entry.name), state: '' })),
        'This folder is empty.',
      );
      // the list box draws a name; the size, the date and the kind of thing are added here
      for (const row of rows.querySelectorAll('li[data-id]')) {
        const entry = me.here.entries[Number(row.dataset.id)];
        row.dataset.kind = entry.kind;
        row.draggable = takes(entry);
        const big = document.createElement('span');
        big.className = 'size';
        big.textContent = size(entry.size);
        const date = document.createElement('span');
        date.className = 'when';
        date.textContent = when(entry.modified);
        row.querySelector('.state').replaceChildren(big, date);
      }
      if (!working) status();
      buttons();
    }

    async function go(path) {
      if (me.reading) return false;
      me.reading = true;
      const listing = await api.list(side, path);
      me.reading = false;
      if (listing.error) {
        message(why(listing));
        // nothing to show yet: the buttons still have to know that
        buttons();
        return false;
      }
      me.here = listing;
      draw();
      return true;
    }

    function enter(id) {
      const entry = entryAt(id);
      if (holds(entry)) {
        message('');
        go(inside(entry.name));
      }
    }

    const up = () => {
      if (me.here && me.here.parent !== null) go(me.here.parent);
    };
    const again = () => go(me.here ? me.here.path : '');
    $(`${side}-up`).addEventListener('click', up);
    $(`${side}-refresh`).addEventListener('click', () => {
      message('');
      again();
    });
    const wake = () => {
      active = side;
      for (const name of ['left', 'right']) $(name).classList.toggle('active', name === side);
      buttons();
    };
    el.addEventListener('mousedown', wake);
    el.addEventListener('focusin', wake);

    // dragging: a row from this list, or files from the desktop, onto this list or a folder in it
    const landing = (e) => {
      const row = e.target.closest('li[data-id]');
      const entry = row ? entryAt(row.dataset.id) : null;
      const folder = holds(entry) && !(carried && carried.side === side && carried.path === inside(entry.name));
      return { row: folder ? row : null, path: folder ? inside(entry.name) : me.here ? me.here.path : '' };
    };
    const lit = (row) => {
      for (const li of rows.querySelectorAll('li.landing')) li.classList.remove('landing');
      if (row) row.classList.add('landing');
      el.classList.toggle('landing', row === undefined ? false : !row);
    };
    rows.addEventListener('dragstart', (e) => {
      const row = e.target.closest('li[data-id]');
      const entry = row ? entryAt(row.dataset.id) : null;
      if (!takes(entry) || working) return e.preventDefault();
      carried = { side, path: inside(entry.name), name: entry.name, kind: entry.kind };
      e.dataTransfer.effectAllowed = 'copyMove';
      e.dataTransfer.setData('text/plain', entry.label || entry.name);
      return undefined;
    });
    rows.addEventListener('dragend', () => {
      carried = null;
      for (const name of ['left', 'right']) shelves[name].lit(undefined);
    });
    el.addEventListener('dragover', (e) => {
      if (working || !me.here || (!carried && !e.dataTransfer.types.includes('Files'))) return;
      const spot = landing(e);
      // inside one list a thing can only be moved into a folder. across, it is copied
      if (carried && carried.side === side && !spot.row) return lit(undefined);
      if (!spot.path) return lit(undefined);
      e.preventDefault();
      e.dataTransfer.dropEffect = carried && carried.side === side ? 'move' : 'copy';
      lit(spot.row);
      return undefined;
    });
    el.addEventListener('dragleave', (e) => {
      if (!el.contains(e.relatedTarget)) lit(undefined);
    });
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      const spot = landing(e);
      lit(undefined);
      const what = carried;
      carried = null;
      if (working || !spot.path) return;
      if (!what) {
        if (e.dataTransfer.files.length) transfer(() => api.drop(e.dataTransfer.files, side, spot.path), side);
      } else if (what.side !== side) {
        transfer(() => api.copy({ from: what.side, to: side, folder: spot.path, items: [{ path: what.path, name: what.name, kind: what.kind }] }), side);
      } else if (spot.row) {
        act(side, 'rename', { path: what.path, to: spot.path.endsWith(me.here.sep) ? spot.path + what.name : spot.path + me.here.sep + what.name });
      }
    });

    return Object.assign(me, { list, go, again, up, enter, entryAt, inside, holds, takes, lit, selected: () => entryAt(list.selected) });
  }

  function status(text) {
    if (text) {
      $('status').textContent = text;
      return;
    }
    const here = shelves[active] && shelves[active].here;
    $('status').textContent = here ? `${count(here.entries.length, 'item')}${here.truncated ? ', and more that are not shown' : ''}` : '';
  }

  function buttons() {
    const mine = shelves[active];
    const theirs = shelves[other(active)];
    if (!mine || !theirs) return;
    const entry = mine.selected();
    const open = !!(mine.here && mine.here.path);
    const asking = !$('ask').hidden;
    $('new-folder').disabled = working || asking || !open;
    $('rename').disabled = working || asking || !open || !entry || entry.kind === 'drive';
    $('remove').disabled = working || asking || !open || !entry || entry.kind === 'drive';
    $('send').disabled = working || asking || !mine.takes(entry) || !open || !(theirs.here && theirs.here.path);
    $('send').textContent = active === 'left' ? 'Copy across →' : '← Copy across';
  }

  // a new folder, a new name, or something thrown away, in one of the lists
  async function act(side, op, args) {
    message('');
    const result = await api.act(side, op, args);
    if (result.error) message(why(result));
    else if (!result.cancelled) await shelves[side].again();
    return result;
  }

  // copying takes a while: the buttons wait, the status bar counts, Stop stops
  async function transfer(start, into) {
    if (working) return;
    working = true;
    message('');
    $('stop').hidden = false;
    status('Copying…');
    buttons();
    const result = await start();
    working = false;
    $('stop').hidden = true;
    await shelves[into].again();
    if (result.error) message(why(result));
    status(result.error ? undefined : `Copied ${count(result.files || 0, 'file')}, ${size(result.bytes || 0)}.`);
    buttons();
  }
  api.onProgress((tally) => {
    if (working && !tally.done) status(`Copying ${plain(tally.name || '')}… ${count(tally.files, 'file')}, ${size(tally.bytes)} so far`);
  });
  $('stop').addEventListener('click', () => api.stop());

  // a name is typed into a bar of the window's own
  let answer = null;
  function ask(label, value) {
    $('ask-label').textContent = label;
    $('ask-name').value = value;
    $('ask').hidden = false;
    buttons();
    $('ask-name').focus();
    const dot = value.lastIndexOf('.');
    $('ask-name').setSelectionRange(0, dot > 0 ? dot : value.length);
    return new Promise((resolve) => {
      answer = resolve;
    });
  }
  function answered(value) {
    $('ask').hidden = true;
    const resolve = answer;
    answer = null;
    buttons();
    if (resolve) resolve(value);
  }
  $('ask').addEventListener('submit', (e) => {
    e.preventDefault();
    answered($('ask-name').value.trim());
  });
  $('ask-cancel').addEventListener('click', () => answered(''));

  async function newFolder() {
    const mine = shelves[active];
    if ($('new-folder').disabled) return;
    const name = await ask(`New folder in ${about.names[mine.side]}:`, 'New folder');
    if (name) act(mine.side, 'mkdir', { path: mine.inside(name) });
  }
  async function rename() {
    const mine = shelves[active];
    const entry = mine.selected();
    if ($('rename').disabled || !entry) return;
    // a name private mode covers cannot be shown for changing
    if (entry.label) return message('That name is hidden while private mode is on, so it cannot be changed here.');
    const from = mine.inside(entry.name);
    const name = await ask(`New name for ${plain(entry.name)}:`, entry.name);
    if (name && name !== entry.name) act(mine.side, 'rename', { path: from, to: mine.inside(name) });
  }
  function remove() {
    const mine = shelves[active];
    const entry = mine.selected();
    if (!$('remove').disabled && entry) act(mine.side, 'remove', { path: mine.inside(entry.name), name: entry.label || entry.name });
  }
  function send() {
    const mine = shelves[active];
    const theirs = shelves[other(active)];
    const entry = mine.selected();
    if ($('send').disabled || !entry) return;
    transfer(() => api.copy({ from: mine.side, to: theirs.side, folder: theirs.here.path, items: [{ path: mine.inside(entry.name), name: entry.name, kind: entry.kind }] }), theirs.side);
  }
  $('new-folder').addEventListener('click', newFolder);
  $('rename').addEventListener('click', rename);
  $('remove').addEventListener('click', remove);
  $('send').addEventListener('click', send);

  window.addEventListener('keydown', (e) => {
    if (e.target === $('ask-name')) {
      if (e.key === 'Escape') answered('');
      return;
    }
    const mine = shelves[active];
    if (e.key === 'Backspace') mine.up();
    else if (e.key === 'F5') mine.again();
    else if (e.key === 'F2') rename();
    else if (e.key === 'Delete') remove();
    else return;
    e.preventDefault();
  });
  // a file dropped beside the lists must not replace the window with itself
  for (const event of ['dragover', 'drop']) {
    window.addEventListener(event, (e) => {
      if (e.defaultPrevented) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'none';
    });
  }

  shelves.left = shelf('left');
  shelves.right = shelf('right');
  $('right').classList.add('active');
  window.ardpShelves = shelves;
  await Promise.all([shelves.left.go(''), shelves.right.go('')]);
  status();
  buttons();
})();
