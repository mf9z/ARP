'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { app, BrowserWindow, ipcMain, Menu, Tray, dialog, clipboard, protocol, net, shell, session, nativeImage, powerSaveBlocker } = require('electron');
const product = require('ardp/src/common/product');
const { parseAddress, formatAddress, isLoopback } = require('ardp/src/common/address');
const { describe } = require('ardp/src/common/messages');
const permissions = require('ardp/src/app/host/permissions');
const { scrubber, deep } = require('ardp/src/common/privacy');
const { ArdpClient } = require('ardp/src/client/client');
const { Config } = require('ardp/src/app/config');
const { HostService } = require('ardp/src/app/host-service');
const { Session } = require('ardp/src/app/session');
const { Encoder } = require('ardp/src/app/host/encoder');
const { VmService } = require('./vm-service');

const argv = process.argv.slice(1);
// started at sign-in the app stays out of the way. windows passes a flag for that, a mac has to be asked
let hiddenStart = null;
const startedHidden = () => {
  if (hiddenStart === null) hiddenStart = argv.includes('--hidden') || (process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin === true);
  return hiddenStart;
};
// --selftest-vm tests the vm path with a stand-in for qemu, without ever showing a window
// the self-tests exist only when run from source, never in an installed copy
const quiet = !app.isPackaged && argv.includes('--selftest-vm');
const selftest = quiet || (!app.isPackaged && argv.includes('--selftest'));
// --check is for trying a built copy: it starts the way it would for a person, says
// what works and quits. it keeps to a throwaway profile and shows nothing
const checking = argv.includes('--check');
if (quiet) process.env.ARP_FAKE_QEMU = '1';

const ARDP = path.dirname(require.resolve('ardp/package.json'));
const KIT = path.join(ARDP, 'src', 'app', 'ui');
const icon = (size) => path.join(ARDP, 'assets', 'icons', `icon-${size}.png`);
const MAX_RECENT = 10;
const ASK_SECONDS = 30;

// the windows this app can open. the remote desktop one belongs to ardp
const WINDOWS = {
  home: { file: path.join(__dirname, 'ui', 'home.html'), preload: path.join(__dirname, 'preload', 'home.js'), width: 400, title: product.arp.name },
  rdp: { file: path.join(KIT, 'launcher.html'), preload: path.join(ARDP, 'src', 'app', 'preload', 'launcher.js'), width: 432, title: product.ardp.name },
  vms: { file: path.join(__dirname, 'ui', 'vms.html'), preload: path.join(__dirname, 'preload', 'vms.js'), width: 500, title: 'Virtual machines' },
};

// lets this app's pages use ardp's stylesheet, logo and scripts wherever ardp is installed
protocol.registerSchemesAsPrivileged([{ scheme: 'ardp-ui', privileges: { standard: true, secure: true } }]);

if (selftest) app.setPath('userData', require('./selftest').profileDir());
if (checking) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'arp-check-'));
  app.setPath('userData', scratch);
  process.on('exit', () => {
    try {
      fs.rmSync(scratch, { recursive: true, force: true });
    } catch {}
  });
}

if (!selftest && !checking && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  main();
}

function main() {
  let config;
  let hostService;
  let vms;
  let tray = null;
  let dialing = null;
  let choosing = null;
  let quitting = false;
  const windows = {};
  const sessions = new Set();

  // is that address this computer?
  const thisComputer = (host) => {
    const name = String(host).toLowerCase();
    if (isLoopback(name) || name === os.hostname().toLowerCase()) return true;
    return Object.values(os.networkInterfaces())
      .flat()
      .some((a) => a && a.address.toLowerCase() === name);
  };

  const clientInfo = () => ({ name: os.hostname().replace(/\.local$/i, ''), platform: process.platform, version: app.getVersion() });
  const running = () => vms.state().vms.filter((vm) => vm.state === 'running' || vm.state === 'starting');
  const busy = () => config.data.host.enabled || vms.state().vms.some((vm) => vm.state !== 'stopped');

  // private mode, for when the screen is being shared: no address, computer name, code
  // or account name reaches any window. what a window must still be able to refer to
  // gets a stand-in, and everything else on its way out is scrubbed
  const hiding = () => !!(config && config.data.app.privateMode);
  const scrub = scrubber(() => (hostService ? [hostService.code, hostService.localCode] : []));
  const shown = (payload) => (hiding() ? deep(payload, scrub) : payload);
  const told = (reason, where) => describe(reason, hiding() ? 'The computer' : where);

  // saved computers keep a number of their own, so they can be named without their address
  function recents() {
    const client = config.data.client;
    const list = (Array.isArray(client.recent) ? client.recent : []).filter((r) => r && typeof r.address === 'string');
    const used = new Set();
    let dirty = !Array.isArray(client.recent) || list.length !== client.recent.length;
    for (const r of list) {
      if (Number.isInteger(r.n) && r.n > 0 && !used.has(r.n)) {
        used.add(r.n);
        continue;
      }
      let n = 1;
      while (used.has(n) || list.some((other) => other !== r && other.n === n)) n += 1;
      r.n = n;
      used.add(n);
      dirty = true;
    }
    if (dirty) {
      client.recent = list;
      config.save();
    }
    return list;
  }
  const alias = (r) => `Saved computer ${r.n}`;
  const unalias = (text) => {
    const match = /^Saved computer (\d+)$/.exec(String(text || '').trim());
    const saved = match && recents().find((r) => r.n === Number(match[1]));
    return saved ? saved.address : text;
  };

  function hostView() {
    const state = hostService.state();
    // a window only needs to know whether a computer can be remembered, not what it is known by
    const host = {
      ...state,
      sessions: state.sessions.map(({ identity, ...s }) => ({ ...s, known: !!identity })),
      operators: state.operators.map(({ identity, ...o }) => o),
    };
    if (!hiding()) return host;
    return {
      ...host,
      hidden: true,
      name: 'Hidden',
      code: host.code ? 'Hidden' : '',
      addresses: host.addresses.length ? ['Hidden'] : [],
      fingerprint: 'Hidden',
      sessions: host.sessions.map((s, i) => ({ ...s, name: `Computer ${i + 1}`, address: '' })),
      operators: host.operators.map((o, i) => ({ ...o, name: `Operator ${i + 1}` })),
    };
  }

  // a name as the other computer gave it, made safe to put in a sentence
  const plain = (name) =>
    String(name || '')
      .replace(/[^\x20-\x7e\u00a0-\u200d\u2010-\u2027\u2030-\u2065\u2070-\uffff]/g, '')
      .slice(0, 40);

  function vmsView() {
    const state = vms.state();
    if (!hiding()) return state;
    // an installer's folder carries the account name
    return { ...state, private: true, vms: state.vms.map((vm) => ({ ...vm, iso: vm.iso ? path.basename(vm.iso) : '' })) };
  }

  const trust = {
    get: (id) => {
      const known = config.data.client.known;
      return known && typeof known === 'object' ? known[id] : undefined;
    },
    set: (id, fingerprint) => {
      const client = config.data.client;
      if (!client.known || typeof client.known !== 'object' || Array.isArray(client.known)) client.known = {};
      if (client.known[id] === fingerprint) return;
      client.known[id] = fingerprint;
      config.save();
    },
    changed: async ({ id, presented, name }) => {
      const hide = hiding();
      const { response } = await ask(windows.rdp, {
        type: 'warning',
        message: hide ? 'The identity of that computer has changed.' : `The identity of ${id} has changed.`,
        detail:
          `${hide ? 'It' : `"${name}"`} is presenting a different identity than the last time you connected to this address.\n\n` +
          'That is expected if ARP was reinstalled on that computer. Otherwise another machine may be answering in its place.' +
          (hide ? '' : `\n\nNew fingerprint: ${presented.slice(0, 47)}…`),
        buttons: ['Connect anyway', 'Cancel'],
      });
      return response === 0;
    },
  };

  function ask(parent, options) {
    const full = { title: product.arp.name, defaultId: 1, cancelId: 1, noLink: true, ...options };
    return parent && !parent.isDestroyed() && parent.isVisible() ? dialog.showMessageBox(parent, full) : dialog.showMessageBox(full);
  }

  // someone at this computer says yes or no to an incoming connection
  async function approve(who, signal) {
    if (quiet) return true;
    const hide = hiding();
    const what = who.kind === 'vm' ? `the virtual machine "${hide ? scrub(who.sourceName) : who.sourceName}"` : 'this computer';
    const name = plain(who.name);
    // only a computer that showed an identity of its own can be known again later
    const rememberable = !!who.identity;
    // operators are never asked about, so a question under an operator's name is someone else
    const posing = !!name && hostService.operators.list().some((o) => o.name.toLowerCase() === name.toLowerCase());
    const { response, checkboxChecked } = await ask(null, {
      type: 'question',
      // the name is whatever the caller says it is, so it is shown as a quote after the address
      message: `${hide ? 'Another computer' : `A computer at ${who.address}${name ? ` calling itself "${name}"` : ''}`} wants to ${who.viewOnly ? 'watch' : 'use'} ${what}.`,
      detail: `They already entered the access code. If nobody answers in ${ASK_SECONDS} seconds the answer is no.${hide ? '\n\nPrivate mode is on, so who is asking is not shown.' : ''}${posing ? `\n\nCareful: one of your Operators is called "${hide ? 'that' : name}" too, but this is a different computer.` : ''}`,
      buttons: ['Allow', 'Deny'],
      ...(rememberable ? { checkboxLabel: 'Make it an Operator: do not ask again when this computer connects', checkboxChecked: false } : {}),
      signal: AbortSignal.any([signal, AbortSignal.timeout(ASK_SECONDS * 1000)]),
    });
    if (response === 0 && checkboxChecked && rememberable) hostService.makeOperator(who.identity, who.name);
    return response === 0;
  }

  function open(name) {
    const existing = windows[name];
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      if (!quiet) {
        existing.show();
        existing.focus();
      }
      return existing;
    }
    const spec = WINDOWS[name];
    const win = new BrowserWindow({
      width: spec.width,
      height: 420,
      useContentSize: true,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
      frame: false,
      backgroundColor: '#f0f0f0',
      title: spec.title,
      icon: icon(256),
      webPreferences: { preload: spec.preload, contextIsolation: true, sandbox: true, spellcheck: false },
    });
    windows[name] = win;
    win.removeMenu();
    win.loadFile(spec.file);

    // shown once the page has sized itself. started at sign-in it stays in the tray
    win.ardpReveal = () => {
      if (win.isDestroyed() || win.isVisible() || win.ardpRevealed) return;
      win.ardpRevealed = true;
      if (!quiet && !checking && !(name === 'home' && startedHidden() && busy())) win.show();
    };
    win.once('ready-to-show', () => setTimeout(win.ardpReveal, 1500));

    const pushState = () => {
      if (!win.isDestroyed()) win.webContents.send('window:state', { maximized: false, fullscreen: false, focused: win.isFocused() });
    };
    win.on('focus', pushState);
    win.on('blur', pushState);
    // coming back from system settings, where a permission may just have been given
    if (name === 'rdp' && process.platform === 'darwin') win.on('focus', () => send('rdp', 'host:state', hostView()));
    win.on('closed', () => {
      if (windows[name] === win) windows[name] = null;
    });
    return win;
  }

  function send(name, channel, payload) {
    const win = windows[name];
    if (win && !win.isDestroyed()) win.webContents.send(channel, shown(payload));
  }

  function homeState() {
    const host = hostService.state();
    const all = vms.state();
    return {
      product: product.arp,
      version: app.getVersion(),
      privateMode: hiding(),
      host: { enabled: host.enabled, listening: host.listening, error: host.error, connected: host.sessions.filter((s) => s.streaming).length },
      vms: { available: all.available, total: all.vms.length, running: running().length },
    };
  }

  function rdpState() {
    const client = config.data.client;
    const hide = hiding();
    return {
      product: { name: product.ardp.name, meaning: product.ardp.meaning, family: product.arp },
      version: app.getVersion(),
      platform: process.platform,
      packaged: app.isPackaged,
      startAtLogin: !!config.data.app.startAtLogin,
      defaultPort: product.defaultPort,
      private: hide,
      host: hostView(),
      localVms: running().map((vm) => ({ id: vm.id, name: vm.name })),
      client: {
        recent: recents().map((r) => ({ address: hide ? alias(r) : r.address, name: hide ? '' : r.name || '', hasCode: !!r.code, n: r.n })),
        quality: client.quality,
        viewOnly: !!client.viewOnly,
        fullScreen: !!client.fullScreen,
      },
    };
  }

  function changed() {
    send('home', 'home:state', homeState());
    send('rdp', 'host:state', hostView());
    send('rdp', 'local-vms', rdpState().localVms);
    send('vms', 'vm:state', vmsView());
    refreshTray();
    stayAwake();
  }

  // a computer that is being used from elsewhere, or runs a vm, must not doze off under it
  let awake = null;
  function stayAwake() {
    const needed = hostService.state().sessions.some((s) => s.streaming) || running().length > 0;
    if (needed && awake === null) awake = powerSaveBlocker.start('prevent-app-suspension');
    else if (!needed && awake !== null) {
      powerSaveBlocker.stop(awake);
      awake = null;
    }
  }

  // in the tray while this computer is reachable or runs a vm, so that is never invisible
  function refreshTray() {
    if (!busy()) {
      if (tray) tray.destroy();
      tray = null;
      return;
    }
    if (!tray) {
      const small = process.platform === 'darwin';
      const image = nativeImage.createFromPath(icon(small ? 16 : 32));
      // the menu bar is drawn at twice the size on a retina screen
      if (small) image.addRepresentation({ scaleFactor: 2, buffer: nativeImage.createFromPath(icon(32)).toPNG() });
      tray = new Tray(image);
      tray.on('click', () => open('home'));
    }
    const host = hostService.state();
    const watching = host.sessions.filter((s) => s.streaming).length;
    const notes = [];
    if (host.enabled) notes.push(watching ? `${watching} connected` : 'accepting connections');
    if (running().length) notes.push(`${running().length} virtual machine${running().length === 1 ? '' : 's'} running`);
    tray.setToolTip(`${product.arp.name} - ${notes.join(', ')}`);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: `Open ${product.arp.name}`, click: () => open('home') },
        { label: 'Remote desktop', click: () => open('rdp') },
        { label: 'Virtual machines', click: () => open('vms') },
        { type: 'separator' },
        { label: 'Allow remote connections', type: 'checkbox', checked: host.enabled, click: (item) => hostService.setEnabled(item.checked) },
        { label: 'Disconnect everyone', enabled: host.sessions.length > 0, click: () => hostService.disconnect() },
        { type: 'separator' },
        { label: 'Exit', click: () => app.quit() },
      ]),
    );
  }

  async function remember(target, name, code, keepCode) {
    const client = config.data.client;
    const address = formatAddress(target) + (target.source ? `/${target.source}` : '');
    const old = recents().find((r) => r.address === address);
    const rest = recents().filter((r) => r !== old);
    const entry = { address, name, n: old ? old.n : 0 };
    if (keepCode) entry.code = await config.seal(code);
    client.recent = [entry, ...rest].slice(0, MAX_RECENT);
    recents();
    config.save();
  }

  async function savedCode(address) {
    const list = Array.isArray(config.data.client.recent) ? config.data.client.recent : [];
    const entry = list.find((r) => r && r.address === address);
    return entry ? config.unseal(entry.code) : null;
  }

  async function connect(request, { local = false } = {}) {
    const target = parseAddress(unalias(request.address));
    if (!target) return { ok: false, field: 'address', text: 'Type the address of the other computer, for example 192.168.1.20.' };
    const where = formatAddress(target);
    const address = where + (target.source ? `/${target.source}` : '');

    let code = String(request.code || '').trim();
    if (!code) code = (await savedCode(address)) || '';
    if (!code) return { ok: false, field: 'code', text: 'Type the access code shown in ARP on the other computer.' };

    const options = {
      quality: ['low', 'balanced', 'high'].includes(request.quality) ? request.quality : 'balanced',
      viewOnly: !!request.viewOnly,
      fullScreen: !!request.fullScreen,
    };
    if (!local) {
      Object.assign(config.data.client, options);
      config.save();
      options.watchFirst = thisComputer(target.host);
    }

    const dial = async () => {
      const client = new ArdpClient({ host: target.host, port: target.port, accessCode: code, info: clientInfo(), trust: local ? null : trust, identity: hostService.identity });
      dialing = client;
      try {
        await client.connect();
        return client;
      } finally {
        if (dialing === client) dialing = null;
      }
    };

    let client;
    try {
      client = await dial();
    } catch (err) {
      if (err.code === 'cancelled') return { ok: false, cancelled: true };
      const field = err.code === 'auth_failed' ? 'code' : ['refused', 'unreachable', 'not_found', 'bad_protocol'].includes(err.code) ? 'address' : null;
      return { ok: false, code: err.code, field, text: told(err, where) };
    }

    const start = async () => {
      if (!local) {
        await remember(target, client.remote.name, code, !!request.remember);
        send('rdp', 'launcher:state', rdpState());
      }
      startSession({ target, client, dial, options, local });
      return { ok: true };
    };

    // the other computer has a vm running: ask whether to open that or the pc itself
    const live = (s) => s.kind === 'vm' && (s.state === 'running' || s.state === 'starting');
    if (!target.source && client.sources.some(live)) {
      if (choosing) choosing.client.abort();
      choosing = { client, target, start };
      const sources = client.sources.slice(0, 32).map((s) => ({
        id: String(s.id),
        kind: s.kind === 'vm' ? 'vm' : 'desktop',
        // the pc's own entry is named after the computer
        name: s.kind !== 'vm' && hiding() ? 'The computer' : String(s.name || ''),
        state: s.state ? String(s.state) : '',
      }));
      // the pc first, then what is running, then the rest
      const rank = (s) => (s.kind !== 'vm' ? 0 : live(s) ? 1 : 2);
      return { ok: false, choose: { name: hiding() ? 'The other computer' : client.remote.name, sources: sources.sort((a, b) => rank(a) - rank(b)) } };
    }
    return start();
  }

  async function choose(id) {
    const pending = choosing;
    choosing = null;
    if (!pending) return { ok: false, cancelled: true };
    if (typeof id !== 'string' || !pending.client.sources.some((s) => String(s.id) === id)) {
      pending.client.abort();
      return { ok: false, cancelled: true };
    }
    pending.target.source = id;
    return pending.start();
  }

  async function openVm(id) {
    const port = await hostService.localPort();
    return connect({ address: `127.0.0.1:${port}/vm:${id}`, code: hostService.localCode, quality: 'high' }, { local: true });
  }

  function startSession({ target, client, dial, options, local }) {
    const session = new Session({ target, client, redial: dial, options, local, quiet, icon: icon(256), privacy: { on: hiding, scrub } });
    sessions.add(session);
    // like mstsc, the connect window steps aside for a remote session and comes back after
    const rdp = windows.rdp;
    const stepAside = !local && rdp && !rdp.isDestroyed() && rdp.isVisible();
    if (stepAside) rdp.hide();
    session.on('closed', () => {
      sessions.delete(session);
      if (quitting) return;
      if (stepAside && !rdp.isDestroyed()) {
        rdp.show();
        send('rdp', 'launcher:state', rdpState());
      } else if (BrowserWindow.getAllWindows().every((w) => !w.isVisible()) && !quiet) {
        open('home');
      }
    });
  }

  function registerIpc() {
    // every channel answers only to the window it belongs to. a window showing
    // another computer's picture must never be able to ask for the access code
    const OWNERS = [
      ['home:', ['home']],
      ['vm:open', ['vms', 'rdp']],
      ['vm:', ['vms']],
      ['launcher:', ['rdp']],
      ['host:', ['rdp']],
      ['app:', ['rdp']],
    ];
    const guard = (channel, fn) => {
      const owners = OWNERS.find(([prefix]) => channel.startsWith(prefix))[1];
      return (event, ...args) => {
        const ok = owners.some((name) => {
          const win = windows[name];
          return win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame && event.senderFrame.parent === null;
        });
        return ok ? fn(event, ...args) : undefined;
      };
    };
    // whatever a window asked for comes back through the same scrubbing as what it is sent
    const handle = (channel, fn) => ipcMain.handle(channel, guard(channel, async (...args) => shown(await fn(...args))));
    const listen = (channel, fn) => ipcMain.on(channel, guard(channel, fn));

    ipcMain.on('window:action', (event, action) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win) return;
      if (action === 'minimize') win.minimize();
      else if (action === 'maximize' && win.isMaximizable()) win.isMaximized() ? win.unmaximize() : win.maximize();
      else if (action === 'fullscreen' && win.isFullScreenable()) win.setFullScreen(!win.isFullScreen());
      else if (action === 'close') win.close();
    });
    ipcMain.on('launcher:fit', (event, height) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win || !Number.isFinite(height) || win.isResizable()) return;
      const [width] = win.getContentSize();
      win.setContentSize(width, Math.max(160, Math.min(900, Math.round(height))));
      if (win.ardpReveal) win.ardpReveal();
    });

    handle('home:state', () => homeState());
    handle('home:private', (_e, on) => {
      config.data.app.privateMode = on === true;
      config.save();
      // every open window is told again, so nothing shown a moment ago is left on screen
      changed();
      send('rdp', 'launcher:state', rdpState());
      for (const session of sessions) session.refresh();
      return homeState();
    });
    listen('home:open', (_e, name) => {
      if (name === 'rdp' || name === 'vms') open(name);
    });

    listen('home:get-qemu', () => shell.openExternal('https://www.qemu.org/download/'));

    handle('launcher:state', () => rdpState());
    handle('launcher:connect', (_e, request) => connect(request || {}));
    listen('launcher:cancel', () => {
      if (dialing) dialing.abort();
    });
    handle('launcher:choose', (_e, id) => choose(id));
    handle('launcher:forget', (_e, address) => {
      const gone = unalias(address);
      config.data.client.recent = recents().filter((r) => r.address !== gone);
      config.save();
      return rdpState();
    });

    handle('host:set', async (_e, change) => {
      try {
        if (typeof change.enabled === 'boolean') await hostService.setEnabled(change.enabled);
        if (typeof change.allowControl === 'boolean') hostService.setAllowControl(change.allowControl);
        if (change.allowFiles === false) hostService.setAllowFiles(false);
        if (change.allowFiles === true && !hostService.state().allowFiles) {
          const { response } = quiet
            ? { response: 0 }
            : await ask(windows.rdp, {
                type: 'warning',
                message: 'Let connected computers use the files on this computer?',
                detail:
                  'A computer that has control will be able to look through every folder this account can, copy files out and in, rename them and delete them, without anything showing on this screen. What it deletes goes to the Recycle Bin or Trash.',
                buttons: ['Let them', 'Cancel'],
              });
          if (response === 0) hostService.setAllowFiles(true);
        }
        if (change.askFirst === true) hostService.setAskFirst(true);
        if (change.askFirst === false && hostService.state().askFirst) {
          // lowering the guard is confirmed here, where a web page cannot click
          const { response } = await ask(windows.rdp, {
            type: 'warning',
            message: 'Let computers connect without asking?',
            detail: 'Anyone with the access code will be able to use this computer without a question on this screen first.',
            buttons: ['Stop asking', 'Keep asking'],
          });
          if (response === 0) hostService.setAskFirst(false);
        }
        if (change.port !== undefined) await hostService.setPort(Number(change.port));
        return { ok: true, host: hostView() };
      } catch (err) {
        return { ok: false, text: err.message, host: hostView() };
      }
    });
    handle('host:new-code', async () => {
      await hostService.newCode();
      return hostView();
    });
    listen('host:disconnect', (_e, id) => hostService.disconnect(Number.isInteger(id) ? id : undefined));
    listen('host:allow', (_e, what) => permissions.request(what === 'control' ? 'control' : 'screen'));

    // making a connected computer an operator is a standing invitation, so it is
    // confirmed here, where a web page cannot click
    handle('host:operator', async (_e, id) => {
      const session = hostService.state().sessions.find((s) => s.id === id);
      if (!session || !session.identity || session.operator) return hostView();
      if (!quiet) {
        const name = plain(session.name);
        const { response } = await ask(windows.rdp, {
          type: 'warning',
          message: `Make ${hiding() || !name ? 'this computer' : `"${name}"`} an Operator?`,
          detail: 'From now on it can connect to this computer without anyone here being asked. It still needs the access code. You can take this back under Operators.',
          buttons: ['Make Operator', 'Cancel'],
        });
        if (response !== 0) return hostView();
      }
      hostService.makeOperator(session.identity, session.name);
      return hostView();
    });
    handle('host:forget-operator', (_e, tag) => {
      hostService.removeOperator(String(tag));
      return hostView();
    });

    let pickedIso = null;
    const withIso = (spec) => (pickedIso && spec.iso === pickedIso.name ? { ...spec, iso: pickedIso.file } : spec);
    const vmCall = async (run) => {
      try {
        await run();
        return { ok: true, vms: vmsView() };
      } catch (err) {
        return { ok: false, text: err.message, vms: vmsView() };
      }
    };
    handle('vm:state', () => vmsView());
    handle('vm:create', (_e, spec) => vmCall(() => vms.create(withIso(spec || {}))));
    handle('vm:update', (_e, id, changes) => vmCall(() => vms.update(String(id), withIso(changes && typeof changes === 'object' ? changes : {}))));
    handle('vm:start', (_e, id) => vmCall(() => vms.start(id)));
    handle('vm:stop', (_e, id, force) => vmCall(() => vms.stop(id, force === true)));
    handle('vm:remove', async (_e, id) => {
      const vm = vms.state().vms.find((v) => v.id === id);
      if (!vm) return { ok: false, vms: vmsView() };
      const { response } = await ask(windows.vms, {
        type: 'warning',
        message: `Delete "${vm.name}" and its disk?`,
        detail: 'Everything stored inside the virtual machine is lost. This cannot be undone.',
        buttons: ['Delete', 'Cancel'],
      });
      if (response !== 0) return { ok: false, cancelled: true, vms: vmsView() };
      return vmCall(() => vms.remove(id));
    });
    handle('vm:open', async (_e, id) => {
      try {
        return await openVm(String(id));
      } catch (err) {
        return { ok: false, text: err.message };
      }
    });
    handle('vm:browse', async () => {
      const picked = await dialog.showOpenDialog(windows.vms, {
        title: 'Choose an installer',
        filters: [{ name: 'Disc images', extensions: ['iso', 'img'] }],
        properties: ['openFile'],
      });
      if (picked.canceled) return '';
      if (!hiding()) return picked.filePaths[0];
      // the page gets the file's name only, and the folder is put back when the vm is made
      pickedIso = { name: scrub(path.basename(picked.filePaths[0])), file: picked.filePaths[0] };
      return pickedIso.name;
    });

    // copied here rather than in the page, so the page never has to hold what it is not showing
    listen('host:copy', (_e, what) => {
      const host = hostService.state();
      if (what === 'code' && host.code) clipboard.writeText(host.code);
      else if (what === 'address' && host.addresses[0]) clipboard.writeText(host.port === product.defaultPort ? host.addresses[0] : `${host.addresses[0]}:${host.port}`);
    });
    handle('app:start-at-login', (_e, on) => {
      config.data.app.startAtLogin = !!on;
      config.save();
      if (app.isPackaged) app.setLoginItemSettings(process.platform === 'darwin' ? { openAtLogin: !!on } : { openAtLogin: !!on, args: ['--hidden'] });
      return !!on;
    });
  }

  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });
  app.on('second-instance', () => open('home'));
  app.on('activate', () => open('home'));
  app.on('window-all-closed', () => {
    if (!config || !busy()) app.quit();
  });
  // running vms get a proper shutdown before the app goes away
  let vmsDown = false;
  app.on('before-quit', (event) => {
    quitting = true;
    if (vmsDown || !vms || !vms.state().vms.some((vm) => vm.state !== 'stopped')) return;
    event.preventDefault();
    vms.shutdown().finally(() => {
      vmsDown = true;
      app.quit();
    });
  });
  app.on('will-quit', () => {
    if (hostService) hostService.shutdown().catch(() => {});
  });

  app.whenReady().then(async () => {
    if (process.platform === 'darwin') {
      Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
    } else {
      Menu.setApplicationMenu(null);
    }
    if (process.platform === 'win32') app.setAppUserModelId('app.arp.desktop');

    // nothing may use a camera, microphone, screen or anything else, except the
    // hidden windows that capture a screen for a session
    const mayCapture = (contents, permission) => (permission === 'media' || permission === 'display-capture') && !!contents && Encoder.capturing.has(contents);
    session.defaultSession.setPermissionRequestHandler((contents, permission, done) => done(mayCapture(contents, permission)));
    session.defaultSession.setPermissionCheckHandler((contents, permission) => mayCapture(contents, permission));

    protocol.handle('ardp-ui', (request) => net.fetch(pathToFileURL(path.join(KIT, path.basename(new URL(request.url).pathname))).toString()));

    const dir = app.getPath('userData');
    config = new Config(dir);
    vms = new VmService({ dir, allowControl: () => config.data.host.allowControl !== false, allowFiles: () => config.data.host.allowFiles === true });
    hostService = new HostService({ config, dir, version: app.getVersion(), extraSources: () => vms.sources(), approve, bin: !selftest });
    registerIpc();
    try {
      await hostService.init();
    } catch (err) {
      dialog.showErrorBox(product.arp.name, `ARP could not start.\n\n${err.message}`);
      app.exit(1);
      return;
    }
    hostService.on('change', changed);
    vms.on('change', changed);
    refreshTray();
    open('home');

    if (selftest) require('./selftest')[quiet ? 'runQuiet' : 'run']({ app, hostService, vms, open, sessions });
    if (checking) {
      windows.home.webContents.once('did-finish-load', () => {
        const allowed = permissions.status();
        console.log(`arp ${app.getVersion()} started on ${process.platform} ${process.arch}: input ${hostService.input ? 'loaded' : 'missing'}, screen recording ${allowed.screen ? 'allowed' : 'not allowed'}, qemu ${vms.state().available ? 'found' : 'not found'}`);
        app.exit(0);
      });
    }
  });
}
