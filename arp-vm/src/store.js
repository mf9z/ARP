'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { EventEmitter } = require('events');
const qemu = require('./qemu');
const { Vm } = require('./vm');

const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,31}$/;
const VARS = 'efi-vars.fd';
const GB = 1024 ** 3;

const slug = (name) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

// an installer has to be a real file on this computer, given by its full path
function installer(file) {
  const iso = String(file || '').trim();
  if (!iso) return '';
  const local = path.isAbsolute(iso) && !/^[\\/]{2}/.test(iso) && !iso.includes('://');
  let isFile = false;
  try {
    isFile = local && fs.statSync(iso).isFile();
  } catch {}
  if (!isFile) throw new Error('The installer file was not found.');
  return iso;
}

const busy = (vm) => new Error(`${vm.name} is being changed. Try again in a moment.`);

const within = (value, min, max, what) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${what} must be between ${min} and ${max}.`);
  return n;
};

// the vms on this machine: one folder each, holding vm.json and the disk
class VmStore extends EventEmitter {
  constructor(dir, { binary, launcher, makeDisk, growDisk, sizeDisk } = {}) {
    super();
    this.dir = dir;
    this.binary = binary === undefined ? qemu.findQemu(process.env.ARP_QEMU) : binary;
    this.launcher = launcher;
    this.makeDisk = makeDisk || ((file, gb) => this._qemuImg(['create', '-f', 'qcow2', file, `${gb}G`]));
    this.growDisk = growDisk || ((file, gb) => this._qemuImg(['resize', '-f', 'qcow2', file, `${gb}G`]));
    this.sizeDisk = sizeDisk || ((file) => this._diskGb(file));
    this.vms = new Map();
    this._load();
  }

  get available() {
    return !!(this.binary || this.launcher);
  }

  // the kinds of guest this computer's qemu can run
  get archs() {
    if (!this.binary) return this.launcher ? [...qemu.ARCHS] : [];
    return qemu.ARCHS.filter((arch) => this.binary.systems && this.binary.systems[arch]);
  }

  // a new vm is built like this computer when it can be, which is what runs fast
  get defaultArch() {
    return this.archs.includes(qemu.HOST) ? qemu.HOST : 'x86_64';
  }

  list() {
    return [...this.vms.values()];
  }

  get(id) {
    return this.vms.get(id) || null;
  }

  async create({ name, memory = 2048, cpus = 2, diskGb = 32, iso = '', arch = '' }) {
    if (!this.available) throw new Error('QEMU is not installed on this computer.');
    name = this._name(name);
    // the folder is named after the vm. where a renamed vm still has that folder, a number is added
    let id = slug(name);
    for (let n = 2; this.vms.has(id) || fs.existsSync(path.join(this.dir, id)); n++) id = `${slug(name)}-${n}`;
    memory = within(memory, 256, 262144, 'Memory');
    cpus = within(cpus, 1, 64, 'Processors');
    diskGb = within(diskGb, 1, 4096, 'Disk size');
    iso = installer(iso);
    arch = String(arch || this.defaultArch);
    if (!this.archs.includes(arch)) throw new Error('The QEMU on this computer cannot run that kind of virtual machine.');

    const home = path.join(this.dir, id);
    const config = { id, name, arch, memory, cpus, diskGb, iso, disk: path.join(home, 'disk.qcow2'), vars: '', created: new Date().toISOString() };
    fs.mkdirSync(home, { recursive: true });
    try {
      await this.makeDisk(config.disk, diskGb);
      // an arm guest keeps its firmware settings in a file of its own, started from qemu's blank one
      const blank = arch === 'aarch64' && this.binary && this.binary.firmware ? this.binary.firmware.vars : '';
      if (blank) {
        config.vars = path.join(home, VARS);
        fs.copyFileSync(blank, config.vars, fs.constants.COPYFILE_FICLONE);
      }
      this._save(config);
    } catch (err) {
      fs.rmSync(home, { recursive: true, force: true });
      throw err;
    }
    return this._add(config);
  }

  // changes a vm that is off: a running one would not notice. only what is named in
  // changes is touched, and nothing is written down unless all of it worked
  async update(id, changes = {}) {
    const vm = this.get(id);
    if (!vm) throw new Error('That virtual machine does not exist.');
    if (vm.held) throw busy(vm);
    if (vm.state !== 'stopped') throw new Error(`Shut ${vm.name} down first.`);
    const next = { ...vm.config };
    if (changes.name !== undefined) next.name = this._name(changes.name, id);
    if (changes.memory !== undefined) next.memory = within(changes.memory, 256, 262144, 'Memory');
    if (changes.cpus !== undefined) next.cpus = within(changes.cpus, 1, 64, 'Processors');
    if (changes.iso !== undefined) next.iso = installer(changes.iso);
    if (changes.diskGb !== undefined) {
      const wanted = within(changes.diskGb, 1, 4096, 'Disk size');
      // it must not be switched on while its disk is being worked on
      vm.held = true;
      try {
        next.diskGb = await this._grow(vm, wanted);
      } finally {
        vm.held = false;
      }
    }
    vm.config = next;
    this._save(next);
    this.emit('change');
    return vm;
  }

  // a name as it is kept. two vms cannot go by one, however it is capitalised or spaced
  _name(given, except) {
    const name = String(given || '').trim();
    if (!NAME.test(name)) throw new Error('Use up to 32 letters, digits, spaces, dots or dashes for the name.');
    if (this.list().some((vm) => vm.id !== except && slug(vm.name) === slug(name))) throw new Error('There is already a virtual machine with that name.');
    return name;
  }

  // a disk only ever gets bigger: making one smaller cuts off whatever the guest keeps at the end.
  // the disk itself is asked how big it is, whatever was written down
  async _grow(vm, wanted) {
    const now = (await this.sizeDisk(vm.config.disk).catch(() => 0)) || vm.config.diskGb || 0;
    if (wanted < now) throw new Error(`The disk is ${now} GB. It can be made bigger, not smaller.`);
    if (wanted > now) await this.growDisk(vm.config.disk, wanted);
    return wanted;
  }

  // a vm made before sizes were written down has its disk measured once
  async _measure(vm) {
    const gb = await this.sizeDisk(vm.config.disk).catch(() => 0);
    if (!gb || vm.config.diskGb || this.vms.get(vm.id) !== vm) return;
    vm.config = { ...vm.config, diskGb: gb };
    this._save(vm.config);
    this.emit('change');
  }

  // deletes the vm and its disk for good
  async remove(id) {
    const vm = this.get(id);
    if (!vm) return;
    if (vm.held) throw busy(vm);
    if (vm.state !== 'stopped') throw new Error(`Shut ${vm.name} down first.`);
    fs.rmSync(path.join(this.dir, id), { recursive: true, force: true });
    this.vms.delete(id);
    this.emit('change');
  }

  stopAll(options) {
    return Promise.all(this.list().map((vm) => vm.stop(options).catch(() => {})));
  }

  _load() {
    let entries = [];
    try {
      entries = fs.readdirSync(this.dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const saved = JSON.parse(fs.readFileSync(path.join(this.dir, entry.name, 'vm.json'), 'utf8'));
        if (!saved || saved.id !== entry.name || !NAME.test(String(saved.name))) continue;
        let iso = '';
        try {
          iso = installer(saved.iso);
        } catch {}
        // the disk is always the one in the vm's own folder, whatever the file says. so is the firmware's memory
        const vars = path.join(this.dir, entry.name, VARS);
        const vm = this._add({
          id: entry.name,
          name: String(saved.name),
          arch: saved.arch === 'aarch64' ? 'aarch64' : 'x86_64',
          vars: fs.existsSync(vars) ? vars : '',
          memory: within(saved.memory, 256, 262144, 'Memory'),
          cpus: within(saved.cpus, 1, 64, 'Processors'),
          diskGb: Number.isInteger(saved.diskGb) && saved.diskGb >= 1 && saved.diskGb <= 4096 ? saved.diskGb : 0,
          iso,
          disk: path.join(this.dir, entry.name, 'disk.qcow2'),
          created: String(saved.created || ''),
        });
        if (!vm.config.diskGb) this._measure(vm);
      } catch {}
    }
  }

  _add(config) {
    const vm = new Vm(config, { binary: this.binary, launcher: this.launcher });
    vm.on('state', () => this.emit('change'));
    this.vms.set(config.id, vm);
    this.emit('change');
    return vm;
  }

  _save(config) {
    fs.writeFileSync(path.join(this.dir, config.id, 'vm.json'), `${JSON.stringify(config, null, 2)}\n`);
  }

  _qemuImg(args) {
    return new Promise((resolve, reject) => {
      execFile(this.binary.img, args, { windowsHide: true }, (err, out, stderr) => {
        if (err) reject(new Error(String(stderr).trim().split(/\r?\n/).pop() || 'QEMU could not work on the disk.'));
        else resolve(String(out));
      });
    });
  }

  // how big the guest thinks its disk is, in whole gigabytes. 0 when there is no qemu to ask
  async _diskGb(file) {
    if (!this.binary) return 0;
    const bytes = Number(JSON.parse(await this._qemuImg(['info', '--output=json', '-f', 'qcow2', file]))['virtual-size']);
    return bytes > 0 ? Math.ceil(bytes / GB) : 0;
  }
}

module.exports = { VmStore };
