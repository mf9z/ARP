# arp-vm

**Virtual machines for ARP, on QEMU.**

A VM shows up on a host as one more thing you can connect to, next to its
desktop. Same protocol, same session window.

This is the part that runs the VMs. It has no UI of its own: [ardp](../ardp)
carries their screen, and [arp-launcher](../arp-launcher) has the window that
manages them.

## Needs

[QEMU](https://www.qemu.org/download/) on the computer that runs the VMs:
`qemu-system-x86_64` and `qemu-img`, on the `PATH` or in the usual install
folder (Homebrew's, on a Mac). Set `ARP_QEMU` to point somewhere else. With
`qemu-system-aarch64` and its UEFI firmware next to them, which the usual
installs include, ARM guests work too. Nothing is needed on the
computers that only connect.

## How it works

1. A VM is a folder with a `vm.json` and a qcow2 disk made by `qemu-img`.
   While it is off its name, memory, processors and installer can be changed
   and its disk can be grown. The folder keeps the name it was made with.
2. Starting one runs QEMU with no window of its own. Control goes over pipes
   only ARP holds, so there is no control port for anything else to find. The
   screen listens on this computer only, behind a random password set at
   every start.
3. `VmDisplay` reads the screen from there and hands changed rectangles to
   ardp, which encodes them like a desktop.
4. Mouse and keys arrive as ardp input events and go into the guest: absolute
   pointer positions and physical key scancodes, so the guest's own keyboard
   layout decides what is typed.
5. Every start also gives the guest a private line (a virtio serial port) to
   ARP, for the QEMU guest agent. Through it ARP reads and changes the files
   inside the guest.

## Files inside a VM

**Files** in a VM's session window shows the inside of its disk next to your
own computer: browse, copy both ways, drag and drop, make folders, rename,
move and delete, the same window a connected computer gets.

ARP does not open the disk file. It asks a helper inside the running guest,
the QEMU guest agent, so the guest has to be started, and the agent installed
in it once:

| guest  | run inside it |
|--------|---------------|
| Ubuntu, Debian | `sudo apt install qemu-guest-agent`, then restart the VM |
| Alpine | `apk add qemu-guest-agent`, `rc-update add qemu-guest-agent`, `rc-service qemu-guest-agent start` |

A VM that was already running when ARP was updated has to be shut down and
started again to get the line.

- Linux guests only. A Windows guest answers that it is not supported yet.
- The agent runs as root in the guest, so every file in it can be reached.
  What you copy in belongs to whoever owns the folder it lands in.
- What you delete in a guest is gone for good. There is no bin to reach.
- The line is a named pipe on Windows and a socket in a private folder
  elsewhere, with a new random name at every start. It is not a network
  port, and the guest cannot use it to reach this computer: ARP asks, the
  guest only answers.
- Someone connected from another computer gets at a VM's files only with
  control, and only while this computer shares its own files.
- If QEMU will not start with the line, the VM is started without it and
  **Files** says so.
5. Shut down presses the guest's power button. If it ignores that for 30
   seconds it is switched off.

## Two kinds of guest

| guest           | machine | starts from | fast on |
|-----------------|---------|-------------|---------|
| PC (`x86_64`)   | q35, IDE disk and CD, VGA | BIOS | Intel and AMD computers |
| ARM (`aarch64`) | virt, virtio disk, USB CD, keyboard and pointer, virtio display | UEFI; what it saves is kept in the VM's folder | Apple silicon Macs |

A guest runs at full speed only on a computer built like it: through WHPX on
Windows, HVF on a Mac, KVM on Linux. The other kind is emulated, which works
and is slow. If the fast way refuses to start, as it does inside another VM,
the guest is started again emulated instead of failing. A new VM is the kind that is fast here unless you say otherwise.

## Use

```js
const { VmStore } = require('arp-vm');

const store = new VmStore('/path/to/vms');
const vm = await store.create({ name: 'Ubuntu', memory: 4096, cpus: 2, diskGb: 64, iso: '/isos/ubuntu.iso' });   // arch: 'aarch64' or 'x86_64'
await vm.start();

const display = await vm.display();
display.on('rect', ({ x, y, width, height, data }) => {});   // b g r x pixels
display.on('frame', () => {});                                // an update is complete
display.refresh();
display.input({ t: 'key', code: 'Enter', down: true });

await vm.stop();
await store.update(vm.id, { memory: 8192, diskGb: 128, iso: '' });   // only while it is off; a disk only grows
```

## Development

```sh
npm test -w arp-vm
```

The tests don't need QEMU. `dev/fake-qemu.js` stands in for it: it takes the
same arguments, serves a test picture as the VM's screen and answers the
control socket. `ARP_FAKE_QEMU=1` makes the app use it too.

Against the real thing, from the repo root (no window is shown, the guest's
screen is saved as png):

```sh
npx electron arp-launcher/scripts/real-vm-check.js --iso some.iso --type root
npx electron arp-launcher/scripts/real-vm-check.js --arch aarch64 --type ver    # an arm guest, as far as its firmware
npx electron arp-launcher/scripts/vm-check.js --real
```

## Limits

- Tested on Windows with QEMU 11: a PC guest running Alpine Linux, and an ARM
  guest as far as its firmware's shell. On a Mac an ARM guest has been booted
  that far too, emulated; HVF, the fast way there, is untried.
- Without hardware acceleration guests are slow. On Windows that means turning
  on the "Windows Hypervisor Platform" feature; QEMU falls back to plain
  emulation when it is off.

- No TPM, so Windows 11 will not install without its usual workarounds.
- No sound and no clipboard between the guest and you.
- Files inside a VM have been tested against a stand-in for the guest agent
  and with the real QEMU as far as opening the line. They have not yet been
  tried against a real agent in a real guest.
- A guest can reach network services that listen only on this computer
  (127.0.0.1) through its own gateway address; that is how QEMU's built-in
  networking works. ARP's own listeners all need a secret, other programs'
  may not. Treat a VM running something you don't trust accordingly.
- An installer image is always attached as a plain disc image, so a file that
  is really a QEMU disk pointing at other files on this computer gets nowhere.
- If the app is killed, its VMs keep running until you end the QEMU processes.
