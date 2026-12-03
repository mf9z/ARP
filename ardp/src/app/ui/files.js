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

  // why a folder could not be shown, in the words of the app rather than the other computer's
  const WHY = {
    denied: 'The other computer does not show its files. Someone there has to tick "Let them see the files on this computer" under This computer, and you need control of it.',
    busy: 'The other computer is still reading the last folder. Try again in a moment.',
    timeout: 'The other computer did not answer. It may be running an older ARP that has no file list.',
    no_such_folder: 'That folder is not there any more.',
    not_a_folder: 'That is a file, not a folder.',
    not_allowed: 'That folder is closed to the account signed in on the other computer.',
    private: 'Private mode is on, so folders are not shown.',
    closed: 'The session has ended.',
    lost: 'The connection was lost.',
    unavailable: 'That folder could not be read.',
  };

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

  let here = null;
  let reading = false;

  const list = window.listbox(
    $('file-list'),
    () => {},
    (id) => enter(id),
  );

  function message(text) {
    $('message-text').textContent = text || '';
    $('message').hidden = !text;
  }

  function draw() {
    $('path').textContent = here.path || 'Disks';
    $('up').disabled = here.parent === null;
    list.fill(
      here.entries.map((entry, i) => ({ id: String(i), name: plain(entry.name), state: '' })),
      'This folder is empty.',
    );
    // the list box draws a name; the size, the date and the kind of thing are added here
    for (const row of $('file-list').querySelectorAll('li[data-id]')) {
      const entry = here.entries[Number(row.dataset.id)];
      row.dataset.kind = entry.kind;
      const big = document.createElement('span');
      big.className = 'size';
      big.textContent = size(entry.size);
      const date = document.createElement('span');
      date.className = 'when';
      date.textContent = when(entry.modified);
      row.querySelector('.state').replaceChildren(big, date);
    }
    const count = here.entries.length;
    $('status').textContent = `${count} ${count === 1 ? 'item' : 'items'}${here.truncated ? ', and more that are not shown' : ''}`;
  }

  async function go(path) {
    if (reading) return;
    reading = true;
    $('status').textContent = 'Reading…';
    const listing = await api.list(path);
    reading = false;
    if (listing.error) {
      message(Object.hasOwn(WHY, listing.error) ? WHY[listing.error] : WHY.unavailable);
      $('status').textContent = here ? `${here.entries.length} items` : '';
      return;
    }
    message('');
    here = listing;
    draw();
    $('file-list').focus();
  }

  function enter(id) {
    const entry = here && here.entries[Number(id)];
    if (!entry || !['folder', 'drive', 'link'].includes(entry.kind)) return;
    // the other computer says how its paths are joined; a disk is already a whole path
    const inside = here.path === '' ? entry.name : here.path.endsWith(here.sep) ? here.path + entry.name : here.path + here.sep + entry.name;
    go(inside);
  }

  const up = () => {
    if (here && here.parent !== null) go(here.parent);
  };
  $('up').addEventListener('click', up);
  $('refresh').addEventListener('click', () => go(here ? here.path : ''));
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Backspace') {
      e.preventDefault();
      up();
    } else if (e.key === 'F5') {
      e.preventDefault();
      go(here ? here.path : '');
    }
  });

  go('');
})();
