'use strict';

// a stand-in for qemu: a vnc server showing a test picture and a qmp server,
// so everything above them can be tested without a real vm

const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { ByteQueue } = require('../src/bytes');
const { answer } = require('../src/rfb');

function picture(width, height, tick = 0) {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      data[i] = (x * 255) / width;
      data[i + 1] = (y * 255) / height;
      data[i + 2] = (tick * 8) & 255;
    }
  }
  return data;
}

function rect(x, y, width, height, encoding, data) {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(x, 0);
  head.writeUInt16BE(y, 2);
  head.writeUInt16BE(width, 4);
  head.writeUInt16BE(height, 6);
  head.writeInt32BE(encoding, 8);
  return data ? Buffer.concat([head, data]) : head;
}

function update(rects) {
  const head = Buffer.alloc(4);
  head.writeUInt16BE(rects.length, 2);
  return Buffer.concat([head, ...rects]);
}

function startVnc(state, port) {
  const server = net.createServer((socket) => {
    const queue = new ByteQueue();
    let stage = 'version';
    let challenge = null;
    let tick = 0;
    socket.setNoDelay(true);
    socket.on('error', () => {});
    socket.write('RFB 003.008\n');

    const messages = {
      0: () => queue.take(20),
      2: () => {
        const head = queue.peek(4);
        if (!head) return null;
        const b = queue.take(4 + head.readUInt16BE(2) * 4);
        if (!b) return null;
        const wanted = [];
        for (let i = 4; i < b.length; i += 4) wanted.push(b.readInt32BE(i));
        state.encodings = wanted;
        if (state.extKeys && wanted.includes(-258)) socket.write(update([rect(0, 0, state.width, state.height, -258)]));
        return b;
      },
      3: () => {
        const b = queue.take(10);
        if (!b) return null;
        state.requests += 1;
        if (state.resizeTo) {
          Object.assign(state, state.resizeTo, { resizeTo: null });
          socket.write(update([rect(0, 0, state.width, state.height, -223)]));
        } else if (b[1] === 0) {
          socket.write(update([rect(0, 0, state.width, state.height, 0, picture(state.width, state.height, tick))]));
        } else {
          // something always moves, like a blinking cursor would
          tick += 1;
          const x = (tick * 4) % (state.width - 16);
          setTimeout(() => {
            if (!socket.destroyed) socket.write(update([rect(x, 8, 16, 16, 0, Buffer.alloc(16 * 16 * 4, 200))]));
          }, 5);
        }
        return b;
      },
      4: () => {
        const b = queue.take(8);
        if (b) state.events.push({ t: 'key', down: b[1] === 1, keysym: b.readUInt32BE(4) });
        return b;
      },
      5: () => {
        const b = queue.take(6);
        if (b) state.events.push({ t: 'pointer', mask: b[1], x: b.readUInt16BE(2), y: b.readUInt16BE(4) });
        return b;
      },
      255: () => {
        const b = queue.take(12);
        if (b) state.events.push({ t: 'xkey', down: b.readUInt16BE(2) === 1, keysym: b.readUInt32BE(4), code: b.readUInt32BE(8) });
        return b;
      },
    };

    socket.on('data', (chunk) => {
      queue.push(chunk);
      for (;;) {
        if (stage === 'version') {
          if (!queue.take(12)) return;
          socket.write(Buffer.from([1, state.locked ? 2 : 1]));
          stage = 'security';
        } else if (stage === 'security') {
          if (!queue.take(1)) return;
          if (state.locked) {
            challenge = crypto.randomBytes(16);
            socket.write(challenge);
            stage = 'answer';
          } else {
            socket.write(Buffer.alloc(4));
            stage = 'init';
          }
        } else if (stage === 'answer') {
          const got = queue.take(16);
          if (!got) return;
          if (state.password && got.equals(answer(state.password, challenge))) {
            socket.write(Buffer.alloc(4));
            stage = 'init';
          } else {
            const why = Buffer.from('Authentication failed');
            const head = Buffer.alloc(8);
            head.writeUInt32BE(1, 0);
            head.writeUInt32BE(why.length, 4);
            socket.end(Buffer.concat([head, why]));
            return;
          }
        } else if (stage === 'init') {
          if (!queue.take(1)) return;
          const name = Buffer.from(state.name);
          const init = Buffer.alloc(24);
          init.writeUInt16BE(state.width, 0);
          init.writeUInt16BE(state.height, 2);
          init.writeUInt32BE(name.length, 20);
          socket.write(Buffer.concat([init, name]));
          stage = 'run';
        } else {
          const type = queue.peek(1);
          if (!type) return;
          const handler = messages[type[0]];
          if (!handler) {
            socket.destroy();
            return;
          }
          if (!handler()) return;
        }
      }
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

// the control channel, over any pair of streams: a socket in tests, stdin and stdout when run like qemu
function serveQmp(state, input, output, { onQuit } = {}) {
  {
    let text = '';
    input.setEncoding('utf8');
    const send = (object) => output.write(`${JSON.stringify(object)}\r\n`);
    send({ QMP: { version: { qemu: { major: 9, minor: 0, micro: 0 } }, capabilities: [] } });

    const commands = {
      qmp_capabilities: () => ({}),
      'query-status': () => ({ status: 'running', running: true }),
      system_reset: () => {
        state.resets += 1;
        send({ event: 'RESET', data: { guest: false } });
        return {};
      },
      system_powerdown: () => {
        if (!state.ignorePower) {
          send({ event: 'SHUTDOWN', data: { guest: true } });
          setTimeout(() => onQuit && onQuit(), 30);
        }
        return {};
      },
      quit: () => {
        setTimeout(() => onQuit && onQuit(), 10);
        return {};
      },
      set_password: (args) => {
        if (args.protocol === 'vnc') state.password = String(args.password);
        return {};
      },
      'x-fake-events': () => state.events.splice(0),
      'x-fake-state': () => ({ requests: state.requests, encodings: state.encodings, resets: state.resets, argv: process.argv.slice(2) }),
      'x-fake-resize': (args) => {
        state.resizeTo = { width: args.width, height: args.height };
        return {};
      },
    };

    input.on('data', (chunk) => {
      text += chunk;
      for (;;) {
        const end = text.indexOf('\n');
        if (end === -1) return;
        const line = text.slice(0, end).trim();
        text = text.slice(end + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        const run = commands[message.execute];
        if (run) send({ return: run(message.arguments || {}), id: message.id });
        else send({ error: { class: 'CommandNotFound', desc: `The command ${message.execute} has not been found` }, id: message.id });
      }
    });
  }
}

// the helper a guest runs, with a folder standing in for the guest's whole disk. with no
// folder it is a guest that has no helper: the line is there and nothing ever answers
function serveAgent(stream, { root, system = 'alpine' } = {}) {
  let text = '';
  let next = 1000;
  const handles = new Map();
  const jobs = new Map();
  stream.setEncoding('utf8');
  stream.on('error', () => {});
  const inside = (file) => path.join(root, ...String(file).split('/').filter(Boolean));
  const stat = (file) => fs.lstatSync(inside(file), { throwIfNoEntry: false });
  const folder = (file) => !!stat(file) && stat(file).isDirectory();
  const kind = (s) => (s.isSymbolicLink() ? 'symbolic link' : s.isDirectory() ? 'directory' : s.isFile() ? (s.size ? 'regular file' : 'regular empty file') : 'socket');
  const open = (handle) => {
    if (!handles.has(handle)) throw new Error('handle not found');
    return handles.get(handle);
  };

  // what the shell scripts in src/guest.js do, done by hand: [how it ended, what it printed]
  const scripts = {
    'arp-list': ([dir]) => {
      if (!stat(dir)) return [2, ''];
      if (!folder(dir)) return [20, ''];
      const lines = [dir];
      for (const name of fs.readdirSync(inside(dir))) {
        const s = stat(path.posix.join(dir, name));
        lines.push(`${kind(s)}|${s.size}|${Math.floor(s.mtimeMs / 1000)}|${name}`);
      }
      return [0, `${lines.join('\n')}\n`];
    },
    'arp-create': ([file]) => {
      if (stat(file)) return [17, ''];
      if (!folder(path.posix.dirname(file))) return [2, ''];
      fs.writeFileSync(inside(file), '');
      return [0, ''];
    },
    'arp-mkdir': ([dir]) => {
      if (stat(dir)) return [17, ''];
      if (!folder(path.posix.dirname(dir))) return [2, ''];
      fs.mkdirSync(inside(dir));
      return [0, ''];
    },
    'arp-rename': ([from, to]) => {
      if (!stat(from)) return [2, ''];
      if (stat(to)) return [17, ''];
      fs.renameSync(inside(from), inside(to));
      return [0, ''];
    },
    'arp-remove': ([file]) => {
      if (!stat(file)) return [2, ''];
      fs.rmSync(inside(file), { recursive: true, force: true });
      return [0, ''];
    },
    'arp-kind': ([file]) => (!stat(file) ? [2, ''] : stat(file).isFile() ? [0, ''] : [21, '']),
  };

  const commands = {
    'guest-sync': (args) => args.id,
    'guest-get-osinfo': () => ({ id: system, name: 'Fake guest' }),
    'guest-file-open': (args) => {
      const fd = fs.openSync(inside(args.path), args.mode === 'a' ? 'a' : 'r');
      handles.set(++next, { fd, at: 0 });
      return next;
    },
    'guest-file-seek': (args) => {
      const file = open(args.handle);
      file.at = (args.whence === 2 ? fs.fstatSync(file.fd).size : args.whence === 1 ? file.at : 0) + args.offset;
      return { position: file.at, eof: false };
    },
    'guest-file-read': (args) => {
      const file = open(args.handle);
      const bytes = Buffer.alloc(args.count || 4096);
      const got = fs.readSync(file.fd, bytes, 0, bytes.length, file.at);
      file.at += got;
      return { count: got, 'buf-b64': bytes.subarray(0, got).toString('base64'), eof: got < bytes.length };
    },
    'guest-file-write': (args) => {
      const bytes = Buffer.from(args['buf-b64'], 'base64');
      fs.writeSync(open(args.handle).fd, bytes);
      return { count: bytes.length, eof: false };
    },
    'guest-file-flush': () => ({}),
    'guest-file-close': (args) => {
      fs.closeSync(open(args.handle).fd);
      handles.delete(args.handle);
      return {};
    },
    'guest-exec': (args) => {
      const run = scripts[(args.arg || [])[2]];
      const [code, out] = run ? run(args.arg.slice(3)) : [127, ''];
      jobs.set(++next, { code, out });
      return { pid: next };
    },
    'guest-exec-status': (args) => {
      const job = jobs.get(args.pid);
      jobs.delete(args.pid);
      return { exited: true, exitcode: job.code, 'out-data': Buffer.from(job.out).toString('base64') };
    },
  };

  stream.on('close', () => {
    for (const file of handles.values()) fs.closeSync(file.fd);
  });
  stream.on('data', (chunk) => {
    if (!root) return;
    text += chunk;
    for (;;) {
      const end = text.indexOf('\n');
      if (end === -1) return;
      const line = text.slice(0, end).trim();
      text = text.slice(end + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      let reply;
      try {
        const run = commands[message.execute];
        if (!run) throw new Error(`The command ${message.execute} has not been found`);
        reply = { return: run(message.arguments || {}) };
      } catch (err) {
        reply = { error: { class: 'GenericError', desc: err.message } };
      }
      stream.write(`${JSON.stringify(reply)}\n`);
    }
  });
}

function startAgent(where, guest) {
  const server = net.createServer((socket) => serveAgent(socket, guest));
  return new Promise((resolve) => server.listen(where, () => resolve(server)));
}

function startQmp(state, port, options) {
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    serveQmp(state, socket, socket, options);
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

async function startFake({ vnc = 0, qmp = 0, stdio = false, locked = false, width = 320, height = 200, extKeys = true, ignorePower = false, agent = null, onQuit } = {}) {
  const state = { width, height, name: 'fake', extKeys, ignorePower, locked, password: '', events: [], encodings: [], requests: 0, resets: 0, resizeTo: null };
  const vncServer = await startVnc(state, vnc);
  if (agent) await startAgent(agent.path, agent);
  if (stdio) {
    serveQmp(state, process.stdin, process.stdout, { onQuit });
    return { state, vncPort: vncServer.address().port };
  }
  const qmpServer = await startQmp(state, qmp, { onQuit });
  return {
    state,
    vncPort: vncServer.address().port,
    qmpPort: qmpServer.address().port,
    close() {
      vncServer.close();
      qmpServer.close();
    },
  };
}

module.exports = { startFake, serveAgent };
