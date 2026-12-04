'use strict';

const tls = require('tls');
const { EventEmitter } = require('events');
const wire = require('../protocol/wire');
const auth = require('../protocol/auth');
const input = require('../protocol/input');
const { Channel } = require('../protocol/channel');
const { ArdpError } = require('../protocol/errors');
const { FlowControl } = require('./flow');
const { isLoopback } = require('../common/address');
const { scrubber } = require('../common/privacy');

const { T } = wire;

const HANDSHAKE_TIMEOUT = 15000;
const MAX_CONNECTIONS = 16;
const MAX_PER_ADDRESS = 4;
const IDLE_AFTER_AUTH = 120000;
// a stranger gets a few kilobytes; a client with the code gets room for a clipboard
const LIMIT_STRANGER = 4096;
const LIMIT_CLIENT = 4 * 1024 * 1024;
const MAX_CLIPBOARD = 1024 * 1024;
const FAILURES_BEFORE_LOCK = 5;

const tidyAddress = (address) => String(address || '').replace(/^::ffff:/i, '');

// who an address is when it comes to counting. one ipv6 customer holds 2^64 addresses,
// so the wrong codes, the connections and the questions of a whole /64 are counted together
function network(address) {
  const text = String(address || '').toLowerCase().split('%')[0];
  if (!text.includes(':')) return text;
  const [head, tail] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = text.includes('::') ? [...left, ...new Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return `${groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

// a name the other side gave itself ends up in lists and questions on this screen.
// nothing in it may change how the line around it reads
const label = (text, max) =>
  String(text || '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
    .slice(0, max);

// a client is told what failed, not what this computer's folders, user or addresses are called
const scrub = scrubber();
const telling = (code, message) => (code === 'internal' ? 'Something went wrong on the other computer.' : scrub(String(message || '')).slice(0, 300));

// a client may show a certificate of its own. that it holds the key is proved by tls
// itself, so the fingerprint is something to know this client by the next time
function identityOf(socket) {
  try {
    const cert = socket.getPeerCertificate(true);
    return cert && cert.raw ? auth.fingerprintOf(cert.raw) : '';
  } catch {
    return '';
  }
}
const b64 = (text, min, max) => {
  if (typeof text !== 'string' || text.length > 512) return null;
  const buf = Buffer.from(text, 'base64');
  return buf.length >= min && buf.length <= max ? buf : null;
};

class ArdpHost extends EventEmitter {
  constructor({ identity, info, credential, sources, approve, trusted, lockout = true, local = false }) {
    super();
    this.approve = approve || null;
    // says whether a client is let in without the question, so nobody is told to wait for nothing
    this.trusted = trusted || null;
    this.lockout = lockout;
    this.local = local;
    this._asking = new Set();
    this.identity = identity;
    this.info = info;
    this.credential = credential;
    this.sources = typeof sources === 'function' ? sources : () => sources;
    this.server = null;
    this.connections = new Set();
    this.sessions = new Set();
    this._failures = new Map();
    this._nextId = 1;
  }

  get listening() {
    return !!this.server;
  }

  listen(port, address) {
    if (this.server) return Promise.reject(new Error('already listening'));
    return new Promise((resolve, reject) => {
      const server = tls.createServer(
        // the client's certificate is asked for, not judged: it is self-signed like ours
        { key: this.identity.key, cert: this.identity.cert, ALPNProtocols: [wire.ALPN], minVersion: 'TLSv1.2', handshakeTimeout: 10000, requestCert: true, rejectUnauthorized: false },
        (socket) => this._accept(socket),
      );
      server.on('tlsClientError', () => {});
      server.once('error', reject);
      server.listen(port, address || undefined, () => {
        server.removeListener('error', reject);
        server.on('error', (err) => this.emit('error', err));
        this.server = server;
        resolve(server.address());
      });
    });
  }

  close() {
    const server = this.server;
    this.server = null;
    for (const session of [...this.connections]) session.end('host_stopped');
    if (!server) return Promise.resolve();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  list() {
    return [...this.sessions].map((s) => s.summary());
  }

  disconnect(id, reason = 'kicked') {
    for (const session of [...this.connections]) {
      if (id === undefined || session.id === id) session.end(reason);
    }
  }

  // everything one computer has open here, whichever address it came from
  disconnectIdentity(identity, reason = 'kicked') {
    const wanted = auth.normaliseFingerprint(identity);
    if (!wanted) return;
    for (const session of [...this.connections]) {
      if (auth.normaliseFingerprint(session.clientIdentity) === wanted) session.end(reason);
    }
  }

  _accept(socket) {
    const from = network(tidyAddress(socket.remoteAddress));
    const sameAddress = [...this.connections].filter((s) => s.net === from).length;
    // one address cannot take every slot
    if (this.connections.size >= MAX_CONNECTIONS || (!this.local && sameAddress >= MAX_PER_ADDRESS)) {
      socket.destroy();
      return;
    }
    const session = new HostSession(this, socket);
    this.connections.add(session);
  }

  _lockedFor(address, now = Date.now()) {
    if (!this.lockout) return 0;
    const entry = this._failures.get(network(address));
    return entry && entry.until > now ? entry.until - now : 0;
  }

  _recordFailure(address, now = Date.now()) {
    for (const [key, entry] of this._failures) {
      if (now - entry.last > 60 * 60 * 1000) this._failures.delete(key);
    }
    const from = network(address);
    const entry = this._failures.get(from) || { count: 0, until: 0, last: now };
    entry.count += 1;
    entry.last = now;
    if (entry.count >= FAILURES_BEFORE_LOCK) {
      const step = entry.count - FAILURES_BEFORE_LOCK;
      entry.until = now + Math.min(10 * 60 * 1000, 30000 * 2 ** step);
    }
    this._failures.set(from, entry);
  }

  _recordSuccess(address) {
    this._failures.delete(network(address));
  }
}

class HostSession {
  constructor(host, socket) {
    this.host = host;
    this.id = host._nextId++;
    this.address = tidyAddress(socket.remoteAddress);
    this.loopback = isLoopback(this.address);
    this.net = network(this.address);
    this.clientIdentity = identityOf(socket);
    this.client = { name: '', platform: '', version: '' };
    this.since = Date.now();
    this.state = 'hello';
    this.stream = null;
    this.flow = null;
    this.seq = 0;
    this._opening = false;
    this._asking = null;
    this._flowTimer = null;
    this._auth = null;
    this._listing = false;
    this._listedAt = 0;
    // the most that was done with this computer's files: looked, copied or changed
    this.fileUse = '';

    this.socket = socket;
    this.channel = new Channel(socket, { limit: LIMIT_STRANGER });
    this.channel.on('message', (type, payload) => this._onMessage(type, payload));
    this.channel.on('close', () => this._cleanup());
    this._deadline = setTimeout(() => this.channel.fail('timeout', 'The handshake took too long.'), HANDSHAKE_TIMEOUT);
  }

  summary() {
    return {
      id: this.id,
      address: this.address,
      identity: this.clientIdentity,
      name: this.client.name,
      platform: this.client.platform,
      since: this.since,
      streaming: !!this.stream,
      control: !!(this.stream && this.stream.info.control),
      source: this.stream ? this.stream.info.source : null,
      // looking through folders leaves no trace on the screen, so it is noted here
      files: this.fileUse,
    };
  }

  end(reason) {
    if (this.channel.closed) return;
    this.channel.sendJson(T.CLOSE, { reason });
    this.channel.end();
  }

  _onMessage(type, payload) {
    try {
      switch (this.state) {
        case 'hello':
          return this._hello(type, payload);
        case 'auth':
          return this._authenticate(type, payload);
        default:
          return this._ready(type, payload);
      }
    } catch (err) {
      this._fail(err.code === 'bad_protocol' ? 'bad_protocol' : 'internal', err.message);
    }
  }

  _fail(code, message) {
    this.channel.fail(code, telling(code, message));
  }

  _hello(type, payload) {
    if (type !== T.HELLO) throw new wire.ProtocolError('expected HELLO');
    const msg = wire.parseJson(payload);
    if (msg.v !== wire.VERSION) {
      this.channel.fail('version', `This computer speaks ARDP version ${wire.VERSION}.`);
      return;
    }
    const clientNonce = b64(msg.nonce, 16, 64);
    if (!clientNonce) throw new wire.ProtocolError('bad nonce');

    const client = msg.client && typeof msg.client === 'object' ? msg.client : {};
    this.client = {
      name: label(client.name, 64),
      platform: label(client.platform, 16),
      version: label(client.version, 16),
    };

    const credential = this.host.credential();
    if (!credential) {
      this.channel.fail('host_disabled', 'This computer is not accepting connections.');
      return;
    }
    const locked = this.host._lockedFor(this.address);
    if (locked > 0) {
      this.channel.fail('rate_limited', `Too many wrong access codes. Try again in ${Math.ceil(locked / 1000)} seconds.`);
      return;
    }

    const hostNonce = auth.randomNonce();
    const binding = auth.sessionBinding(this.socket);
    this._auth = { key: credential.key, ctx: { clientNonce, hostNonce, fingerprint: this.host.identity.fingerprint, binding } };
    this.state = 'auth';
    this.channel.sendJson(T.CHALLENGE, {
      v: wire.VERSION,
      host: this.host.info,
      nonce: hostNonce.toString('base64'),
      salt: credential.salt.toString('base64'),
      kdf: auth.KDF,
    });
  }

  _authenticate(type, payload) {
    if (type !== T.AUTH) throw new wire.ProtocolError('expected AUTH');
    const msg = wire.parseJson(payload);
    const given = b64(msg.proof, 32, 32);
    const { key, ctx } = this._auth;
    this._auth = null;

    if (!given || !auth.safeEqual(given, auth.clientProof(key, ctx))) {
      this.host._recordFailure(this.address);
      this.host.emit('auth-failed', this.address);
      this.channel.fail('auth_failed', 'The access code is not correct.');
      return;
    }

    this.host._recordSuccess(this.address);
    clearTimeout(this._deadline);
    this.state = 'ready';
    this.host.sessions.add(this);
    this.channel.setLimit(LIMIT_CLIENT);
    // connected is not the same as doing something: open a source or go
    this._deadline = setTimeout(() => this.end('timeout'), IDLE_AFTER_AUTH);
    this.channel.sendJson(T.WELCOME, {
      proof: auth.hostProof(key, ctx).toString('base64'),
      sources: this.host.sources().map((s) => s.describe()),
    });
    this.host.emit('session', this.summary());
  }

  _ready(type, payload) {
    if (wire.FROM_HOST.has(type)) throw new wire.ProtocolError('a client cannot act as the host');
    switch (type) {
      case T.OPEN:
        this._open(wire.parseJson(payload)).catch((err) => {
          this._fail(err.code === 'bad_protocol' ? 'bad_protocol' : 'internal', err.message);
        });
        return;
      case T.CLOSE:
        this.channel.end();
        return;
      case T.INPUT: {
        if (!this.stream || !this.stream.info.control) return;
        const event = input.sanitise(wire.parseJson(payload));
        if (event) this.stream.input(event);
        return;
      }
      case T.VIDEO_ACK:
        if (this.flow) this.flow.onAck(wire.parseJson(payload).seq);
        return;
      case T.VIDEO_KEY:
        if (this.stream) this.stream.requestKeyframe();
        return;
      case T.CLIPBOARD: {
        if (!this.stream || !this.stream.info.control) return;
        const { text } = wire.parseJson(payload);
        if (typeof text === 'string' && text.length <= MAX_CLIPBOARD) this.stream.clipboard(text);
        return;
      }
      case T.ACTION: {
        if (!this.stream || !this.stream.info.control) return;
        const { action } = wire.parseJson(payload);
        if (typeof action === 'string' && action.length <= 32) this.stream.action(action);
        return;
      }
      case T.FILES:
        this._files(wire.parseJson(payload)).catch(() => {});
        return;
      case T.FILE_DO: {
        const msg = wire.parseJson(payload);
        const op = ['read', 'mkdir', 'rename', 'remove'].includes(msg.op) ? msg.op : '';
        this._fileWork(msg.id, op, { path: msg.path, to: msg.to, offset: msg.offset, length: msg.length }).catch(() => {});
        return;
      }
      case T.FILE_PUT: {
        const { id, ...piece } = wire.unpackFilePut(payload);
        this._fileWork(id, 'write', piece).catch(() => {});
        return;
      }
      // unknown types are skipped so newer clients still work
      default:
        return;
    }
  }

  // a client that has control may look through this computer's folders: names only,
  // one folder at a time, and only where the source says it may
  async _files(msg) {
    const id = Number.isInteger(msg.id) && msg.id >= 0 && msg.id <= 0x7fffffff ? msg.id : 0;
    const reply = (body) => {
      if (!this.channel.closed) this.channel.sendJson(T.FILE_LIST, { id, ...body });
    };
    const stream = this.stream;
    if (!stream || !stream.info.control || typeof stream.files !== 'function') return reply({ error: 'denied' });
    if (this._listing) return reply({ error: 'busy' });
    this._listing = true;
    try {
      // one at a time and never in a tight loop: a disk is slower than a network
      const pause = 40 - (Date.now() - this._listedAt);
      if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
      const listing = await stream.files(typeof msg.path === 'string' ? msg.path : '');
      this._listedAt = Date.now();
      reply(listing);
      this._used('looked');
    } catch (err) {
      this._listedAt = Date.now();
      reply({ error: err instanceof ArdpError && /^[a-z_]{1,32}$/.test(err.code) ? err.code : 'unavailable' });
    } finally {
      this._listing = false;
    }
  }

  // one piece of work on this computer's files: a piece of a file out or in, a new folder,
  // a new name, something thrown away. the same rules as looking, and it is noted the same way
  async _fileWork(id, op, args) {
    id = Number.isInteger(id) && id >= 0 && id <= 0x7fffffff ? id : 0;
    const done = (body) => {
      if (!this.channel.closed) this.channel.sendJson(T.FILE_DONE, { id, ...body });
    };
    const stream = this.stream;
    if (!op || !stream || !stream.info.control || typeof stream.file !== 'function') return done({ error: 'denied' });
    if (this._listing) return done({ error: 'busy' });
    this._listing = true;
    try {
      const result = await stream.file(op, args);
      if (this.channel.closed) return;
      if (op === 'read') this.channel.send(T.FILE_DATA, wire.packFileData(id, Buffer.isBuffer(result) ? result : Buffer.alloc(0)));
      else done(result && typeof result.path === 'string' ? { path: result.path } : {});
      this._used(op === 'read' ? 'copied' : 'changed');
    } catch (err) {
      done({ error: err instanceof ArdpError && /^[a-z_]{1,32}$/.test(err.code) ? err.code : 'unavailable' });
    } finally {
      this._listing = false;
    }
  }

  _used(how) {
    const rank = ['', 'looked', 'copied', 'changed'];
    if (rank.indexOf(how) <= rank.indexOf(this.fileUse)) return;
    this.fileUse = how;
    this.host.emit('stream', this.summary());
  }

  async _open(msg) {
    if (this.stream || this._opening) throw new wire.ProtocolError('a source is already open');
    this._opening = true;
    clearTimeout(this._deadline);
    try {
      const sources = this.host.sources();
      const wanted = typeof msg.source === 'string' ? msg.source : null;
      const source = wanted ? sources.find((s) => s.describe().id === wanted) : sources[0];
      if (!source) throw new ArdpError('no_source', 'That computer or virtual machine is not available.');

      // someone at this computer gets to say yes or no first
      const about = source.describe();
      const who = { address: this.address, identity: this.clientIdentity, name: this.client.name, source: about.id, kind: about.kind, sourceName: about.name, viewOnly: msg.viewOnly === true };
      if (this.host.approve && !(this.host.trusted && this.host.trusted(who))) {
        // one question per address at a time, so the screen cannot be flooded with them
        if (this.host._asking.has(this.net)) throw new ArdpError('denied', 'The other computer is already being asked.');
        this.host._asking.add(this.net);
        this._asking = new AbortController();
        this.channel.sendJson(T.WAIT, { for: 'approval' });
        const allowed = await this.host.approve(who, this._asking.signal);
        this._asking = null;
        this.host._asking.delete(this.net);
        if (this.channel.closed) return;
        if (!allowed) {
          // a no counts like a wrong code, so asking again and again locks the address out
          this.host._recordFailure(this.address);
          throw new ArdpError('denied', 'The other computer did not allow the connection.');
        }
      }

      const stream = await source.open({
        peer: { address: this.address, name: this.client.name, loopback: this.loopback, local: this.host.local },
        display: msg.display === undefined ? null : msg.display,
        codecs: Array.isArray(msg.codecs) ? msg.codecs.filter((c) => typeof c === 'string').slice(0, 16) : [],
        quality: ['low', 'balanced', 'high'].includes(msg.quality) ? msg.quality : 'balanced',
        viewOnly: msg.viewOnly === true,
      });
      if (this.channel.closed) {
        stream.close();
        return;
      }

      this.stream = stream;
      this.flow = new FlowControl({
        fps: stream.fps,
        bitrate: stream.bitrate.start,
        minBitrate: stream.bitrate.min,
        maxBitrate: stream.bitrate.max,
      });

      stream.on('config', (config) => this.channel.sendJson(T.VIDEO_CONFIG, config));
      stream.on('frame', (meta, data) => {
        if (this.channel.closed) return;
        this.seq += 1;
        this.channel.sendVideoFrame({ key: meta.key, seq: this.seq, timestamp: meta.timestamp }, data);
        this.flow.onSent(this.seq);
      });
      stream.on('clipboard', (text) => this.channel.sendJson(T.CLIPBOARD, { text }));
      stream.on('end', (reason) => this.end(reason || 'source_ended'));

      this.channel.sendJson(T.OPENED, stream.info);
      stream.start();

      this._flowTimer = setInterval(() => {
        const change = this.flow.tick(this.channel.buffered);
        if (change) stream.tune(change);
      }, 250);
      this.host.emit('stream', this.summary());
    } catch (err) {
      const code = err instanceof ArdpError ? err.code : 'internal';
      this._fail(code, err.message);
    } finally {
      this._opening = false;
    }
  }

  _cleanup() {
    clearTimeout(this._deadline);
    if (this._asking) {
      this._asking.abort();
      this.host._asking.delete(this.net);
    }
    clearInterval(this._flowTimer);
    if (this.stream) {
      const stream = this.stream;
      this.stream = null;
      stream.removeAllListeners();
      stream.on('error', () => {});
      try {
        stream.close();
      } catch {}
    }
    this.host.connections.delete(this);
    if (this.host.sessions.delete(this)) this.host.emit('session-end', this.summary());
  }
}

module.exports = { ArdpHost, network };
