<div align="center">

<img src="assets/icons/icon-128.png" width="96" alt="">

# ardp

**Aesthetic Remote Desktop Protocol. Use another computer like you're sitting at it.**

A session is a title bar and the other desktop. That's the whole window.

[![Last Commit](https://img.shields.io/github/last-commit/mf9z/ARP)](https://github.com/mf9z/ARP/commits/main)
[![Stars](https://img.shields.io/github/stars/mf9z/ARP?style=flat)](https://github.com/mf9z/ARP/stargazers)

![Windows](https://img.shields.io/badge/Windows-0078D6?logo=windows&logoColor=white)
![macOS](https://img.shields.io/badge/macOS-000000?logo=apple&logoColor=white)
![Electron](https://img.shields.io/badge/Electron-47848F?logo=electron&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-339933?logo=nodedotjs&logoColor=white)

</div>

```
┌──────────────────────────────────────────────────────────────┐
│ studio-pc - 192.168.1.20 - ARDP                   ─   □   ✕  │
├──────────────────────────────────────────────────────────────┤
│                                                              │
│                                                              │
│                 the other computer's desktop                 │
│                                                              │
│                                                              │
└──────────────────────────────────────────────────────────────┘
```

The remote desktop part of [ARP](..), the Aesthetic Remote Protocol. It carries
the screen, keyboard and mouse.

## Install

ardp is a library plus its windows. The app that runs it is
[arp-launcher](../arp-launcher); from the repo root:

```sh
npm install
npm start
```

## Use

Both computers run the same app.

1. On the computer you want to reach, open **This computer** and tick
   **Allow remote connections**. It shows an address and an access code.
2. On the one you're sitting at, type both and press **Connect**. Leave
   **Click and control with my mouse and keyboard** ticked to use that
   computer, or untick it to only watch.

```
192.168.1.20            default port 7389
192.168.1.20:7400       a different port
studio-pc               a name works too
```

| in a session        | what it does |
|---------------------|--------------|
| **Take control**    | the button in the title bar. Click it to use your mouse and keyboard on the other computer; it turns blue and reads **Controlling**. Click again to go back to watching |
| **Files**           | the button next to it. Opens a file manager with this computer on the left and the other one on the right, to copy between them and to rename, move and delete |
| click the penguin   | window menu: full screen, view only, switch display, send the Windows key, disconnect |
| `Ctrl+Alt+Enter`    | full screen. The title bar hides; rest the pointer on the top edge to get it back |
| copy / paste        | text copied on one side can be pasted on the other |

### Asking first

With **Ask me before someone connects** ticked (it is by default), the computer
being connected to shows who is asking and waits for **Allow** or **Deny**. No
answer in 30 seconds counts as no. Untick it to reach a computer nobody is
sitting at.

### Files

**Files** in a session's title bar opens a window with two lists: this
computer on the left, the one you are connected to on the right.

| to                         | do this |
|----------------------------|---------|
| go into a folder           | double-click it, or Enter. **Up** or Backspace goes out, F5 reads it again |
| copy to the other side     | pick files or folders and press **Copy across**, or drag them over |
| copy in from your desktop  | drop the files on either list |
| move within one side       | drag onto a folder in the same list |
| make a folder, rename      | **New folder**, **Rename** or F2 |
| delete                     | **Delete** or the Delete key. You are asked first |

A copy never replaces anything: where the name is taken the new one becomes
`name (2)`. Whole folders go across with what is in them; links are left
out. **Stop** ends a copy and keeps what already arrived. What you delete goes
to the Recycle Bin or Trash of the computer it was on.

It is off on every computer until someone there ticks **Let them use the
files on this computer** under **This computer** and confirms it, and it needs
control of that computer as well. Unlike the pointer, working with files
shows nothing on the other computer's screen, so its list of connected
computers says **looked at files**, **copied files** or **changed files** next
to anyone who did. Network shares are not reachable, only that computer's own
disks. In private mode it still works: the account name in a path and the
names of computers are covered, and such a name cannot be renamed.

Connected to a virtual machine, the right side is the inside of that VM. A VM
on your own computer needs no switch. From another computer it follows the
same switch as that computer's own files. What is deleted in a VM is gone for
good. See [arp-vm](../arp-vm#files-inside-a-vm) for what the guest needs.

### Operators

An Operator is a computer that was let in once and is not asked about again.
It connects, reconnects, switches display and takes control without anyone at
the other end clicking anything. It still needs the access code.

| to | do this on the computer being connected to |
|----|--------------------------------------------|
| make one while answering | tick **Make it an Operator** in the allow / deny question |
| make one that is connected | **This computer**, then **Make operator** next to it, and confirm |
| take it back | **This computer > Operators > Remove**. What it has open ends at once, and it is asked about again the next time |

Someone already controlling that computer can press those buttons too, so you
can make yourself an Operator from where you are sitting.

### Virtual machines

If the other computer has a virtual machine running you're asked which to
open, the main PC or the VM. You can also type `192.168.1.20/vm:name`, which
switches the VM on if it is off. That name is the one the VM was made with,
in small letters with dashes; renaming the VM later does not change it. A VM running on this computer is listed under
**Running on this computer** with an **Open** button. A VM's window menu gets
**Send Ctrl+Alt+Del**, **Restart** and **Shut down**.

While a computer accepts connections the app stays in the tray. Windows asks
about the firewall the first time; to connect over the internet, forward the
port or use a VPN.

## How it works

1. The host captures a display and encodes it as H.264 on the GPU. Without one
   it falls back to software H.264, then VP8.
2. Frames travel over a single TLS connection. The client decodes them and
   draws straight to a canvas.
3. The client acknowledges every frame it shows. If frames start piling up the
   host stops encoding and lowers the bitrate instead of falling behind.
4. Mouse and keys go back as physical keys and 0 to 1 coordinates, and the
   host plays them into its desktop.

Frames are only sent when the screen changes. A still screen gets a few extra
passes so text ends up sharp. The wire format is in
[docs/PROTOCOL.md](docs/PROTOCOL.md).

## Security

- Everything is inside TLS. The host's certificate is made on first run.
- Both sides prove they know the access code, and the proof is tied to the
  certificate the client saw and to that one TLS session, so it can't be
  relayed by someone in the middle, not even with a stolen copy of the host's key.
- A host's identity is remembered. If it changes you're asked before going on.
- Five wrong codes lock that address out, for longer each time.
- Someone at the host gets to allow or deny each connection, unless that is switched off.
- Files are a separate permission that is off by default, is confirmed in a
  system dialog, only ever works for a computer that has control, and can be
  taken back in the middle of a session. With it the other computer can read,
  add, rename, move and delete what the signed-in account can, so give it the
  way you would hand over the keyboard. It never replaces a file, deletes go
  to the bin, any path that is not on the computer's own disks is refused,
  and the host shows who looked, copied or changed.
- Every computer connects with a certificate of its own, and an Operator is
  remembered by that certificate's fingerprint, not by its name or address. It
  cannot be borrowed without the private key, which is kept in the OS
  credential store. Making an Operator is confirmed in a system dialog, and
  the list is capped at 32.
- Hosting is off until you turn it on. **New** replaces the code and
  disconnects everyone using the old one.
- Saved codes and the host's private key are encrypted with the OS credential
  store.
- A connection only goes one way. You see and steer the computer you connected
  to; it can never see, steer or open anything on yours through that
  connection. If it tries, the connection is dropped.
- View only is enforced on your side, whatever the other computer claims, and
  the clipboard is only shared while you control and the session window is in
  front.
- In private mode the app does the hiding, not the page: a window is sent
  "Saved computer 2" or "Hidden" in place of an address, a name or a code,
  and every other piece of text passes through a scrubber on the way.
- Each window can only call the parts of the app that belong to it. A window
  showing another computer's picture cannot read the access code or change
  settings.
- What the other computer says went wrong is never taken at its word: its
  reason has to be one of ARDP's own, and its text is shown as one short plain
  line or not at all.
- A failure on the host is reported without its folder names, account name or
  addresses. The name a client gives itself is stripped of anything that could
  change how the line it appears in reads, and the allow / deny question says
  so when a stranger uses the name of one of your Operators.
- The built app cannot be started as a plain script runner, debugged from
  outside or pointed at other code, and it checks its own files before running
  them. On a Mac it runs with the hardened runtime. Together that stops another
  program on the computer from borrowing the app's screen recording and
  accessibility permissions.
- Wrong codes, connections and questions are counted per address, and a whole
  IPv6 /64 is one address, so the lockout cannot be dodged by changing the end
  of the address.
- Strangers get a few kilobytes and 15 seconds; one address cannot take every
  connection slot.

## Limits

- No sound yet.
- The Windows key, `Alt+Tab` and `Ctrl+Alt+Del` stay on the computer you're
  sitting at. The window menu can send the Windows key.
- It runs as a normal app, so it can't see or control UAC prompts or the lock
  screen. Someone has to be signed in on the host.
- Connecting to the same computer starts out watching, because the pointer
  would chase its own picture. Move the window where you want it, then press
  **Take control**.
- On a Mac the host needs Screen Recording and Accessibility permission.
  **This computer** says which one is missing and has a button for each. Until
  Accessibility is given, sessions to that Mac only watch.
- While you control another computer from a Mac, `Cmd+Q`, `Cmd+W` and `Cmd+H`
  go to it. `Cmd+Tab` and `Cmd+Space` stay with macOS.
- On a Mac it has only been run by the automated checks, not used day to day.

## Development

```sh
npm test -w ardp                                # protocol tests
node ardp/scripts/bench.js                      # what the protocol costs, over loopback
npx electron ardp/scripts/capture-check.js      # which video encoder this machine picks
npx electron ardp/scripts/make-icons.js         # rebuild the icons from assets/ardp.svg
```

| path            | what's in it |
|-----------------|--------------|
| `src/protocol`  | framing, messages, access code proof |
| `src/host`      | the host, flow control, the `Source` interface |
| `src/client`    | the client |
| `src/app`       | the Electron side: the remote desktop window, the session window, capture, input |
| `docs`          | the wire protocol |

## Sources

The host doesn't talk to a desktop directly, it talks to a `Source`
(`src/host/source.js`). The desktop is one (`src/app/host/desktop-source.js`).
A virtual machine is another (`frame-source.js`, fed by [arp-vm](../arp-vm)):
same encoder, same protocol, same session window.
