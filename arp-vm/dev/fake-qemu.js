'use strict';

// run like qemu: node fake-qemu.js ...the arguments qemu would get

const { startFake } = require('./fake');

const args = process.argv.slice(2);
const value = (flag) => args[args.indexOf(flag) + 1] || '';

if (process.env.FAKE_QEMU_FAIL) {
  console.error('qemu-system-x86_64: -drive file=disk.qcow2: Could not open the disk');
  process.exit(1);
}

// a computer whose hypervisor will not start, the way it is inside another vm
if (process.env.FAKE_QEMU_NO_HYPERVISOR && args.some((a, i) => args[i - 1] === '-accel' && a !== 'tcg')) {
  console.error('qemu-system: failed to initialize the hypervisor: HV_UNSUPPORTED');
  process.exit(1);
}

const display = Number(/:(\d+)/.exec(value('-vnc'))[1]);

// the line to the guest's helper, where qemu was told to put one
const line = /^(pipe|socket),id=agent,path=([^,]+)/.exec(args.find((a, i) => args[i - 1] === '-chardev' && a.includes('id=agent')) || '');
const agent =
  line && !process.env.FAKE_QEMU_NO_LINE
    ? { path: line[1] === 'pipe' ? `\\\\.\\pipe\\${line[2]}` : line[2], root: process.env.FAKE_QEMU_GUEST || '', system: process.env.FAKE_QEMU_GUEST_OS || 'alpine' }
    : null;

startFake({
  vnc: 5900 + display,
  stdio: true,
  locked: value('-vnc').includes('password=on'),
  width: Number(process.env.FAKE_QEMU_WIDTH) || 320,
  height: Number(process.env.FAKE_QEMU_HEIGHT) || 200,
  ignorePower: !!process.env.FAKE_QEMU_IGNORE_POWER,
  agent,
  onQuit: () => process.exit(0),
});
