# TermBridge

A tabbed remote-access app for Windows: SSH, SFTP, RDP, VNC, Telnet, COM ports and local shells in one window, with a
built-in X11 display so remote Linux GUI apps open as normal windows.

## Download

Get the newest version from the [Releases page](https://github.com/sathishj3257/termbridge/releases/latest) (Windows 10 or 11, 64-bit):

- **TermBridge Setup** - the installer.
- **portable** - one exe, nothing to install.
- **win.zip** - extract the whole folder and run `TermBridge.exe`. Starts faster than the portable exe.

TermBridge is not code-signed yet, so Windows may show "Windows protected your PC - Unknown publisher". Only continue
(**More info > Run anyway**) if you downloaded it from this page. Some antivirus programs also remove its small helper
programs (`ptyhost.exe`, `rdphost.exe`, `serialhost.exe`); TermBridge tells you when one is missing or blocked.

**Check for updates** is in Settings and the command palette (Ctrl+K). It also looks once a day unless you turn that off.
It only asks GitHub for the newest version number; nothing is downloaded or installed by itself.

## What it does

- **Tabs and split view:** 1 to 4 sessions side by side; drag a tab onto the pane you want.
- **SSH:** passwords, keys (OpenSSH and PuTTY `.ppk`), jump hosts, port forwarding, X11.
- **Files:** an SFTP panel that follows the terminal's folder; edit a remote file in your own editor and saving uploads it.
- **Clickable paths and links** in the terminal.
- **RDP and VNC** tabs, and **recording a tab as a video** (MP4).
- **Import** from PuTTY, MobaXterm and mRemoteNG.
- **Saved passwords** are encrypted for your Windows account; password profiles share one sign-in between many hosts.
- Snippets, macros, session logs, timers, colour themes and session restore.

What changed in each version: [CHANGELOG.md](CHANGELOG.md).

## Problems and ideas

[Open an issue](https://github.com/sathishj3257/termbridge/issues/new/choose) (needs a free GitHub account). Issues are public:
leave out passwords, host names and anything private. For a security problem, use
[Report a vulnerability](https://github.com/sathishj3257/termbridge/security/advisories/new), which is private.

## Building it

Needs Windows, Node.js and an installed [VcXsrv](https://github.com/marchaesen/vcxsrv). Run `npm install`, `npm run vendor:x`, then `npm run dist`.

| Command | What it does |
|---|---|
| `npm run dev` | Run the app with live reload (F12 opens DevTools) |
| `npm run typecheck` | TypeScript check |
| `npm run smoke` | Build, then run the end-to-end test against a local fake SSH server |
| `node scripts/ppk-test.mts` | Test the PuTTY v3 key reader |
| `npm run vendor:x` | Copy the installed VcXsrv into `vendor/vcxsrv` so the installer bundles it |
| `npm run dist` | Build `dist/TermBridge Setup <ver>.exe` and the portable exe |

After a fresh `npm install`, run `node node_modules/electron/install.js` once if
`node_modules/electron/dist` is missing (npm may skip Electron's download script).

## Layout

- `src/main/ssh.ts` – SSH sessions, jump hosts, X11 forwarding, SFTP channel, local port forwards
- `src/renderer/src/desktop.ts` – VNC tabs (noVNC over IPC); the RDP view
- `src/main/xserver.ts` – starts VcXsrv with a per-run auth cookie
- `src/main/store.ts` – hosts, known host keys, secrets (Windows DPAPI), vault export/import
- `src/main/putty.ts` – PuTTY session import from the registry
- `src/main/ppk.ts` – reads PuTTY v3 `.ppk` private keys
- `src/main/sftp.ts` – file listing and transfers
- `src/renderer/src/main.ts` – tabs, terminal, copy/paste rules
- `src/renderer/src/links.ts` – finds local ports a clicked link redirects back to (for forwarding)
- `src/renderer/src/settings.ts` – saved UI settings, colour themes, function-key modes
- `src/renderer/src/menu.ts` – right-click menus
- `src/renderer/src/files.ts` – SFTP panel

## Keys

Only these are taken by the app; everything else (including Ctrl+A) goes to the remote host.

- Select text: copies. Hold Shift when the remote app uses the mouse. Alt+drag selects a column.
- Right-click: menu (copy, paste, text size, full screen, settings). Can be set to paste instead.
- Shift+Insert, Ctrl+Shift+V: paste. Ctrl+Shift+C: copy.
- Ctrl+Shift+Plus / Minus / 0, Ctrl+wheel: text size.
- F11: full screen (can be turned off in Settings so F11 reaches the remote host).
- Ctrl+click on a link: opens it in your browser. Sign-in links that return to localhost are forwarded to the remote host automatically; right-click, "Forward a port…" does the same for a port you name.
- Ctrl+Shift+B: host list. Ctrl+Shift+F: file panel.
- Split view button (or right-click menu): show 2, 3 or 4 sessions at once. Click a pane to focus it; click a tab to show it in the focused pane.
- Ctrl+Shift+Arrow keys: move focus between panes in split view.
- Ctrl+Tab / Ctrl+Shift+Tab: switch tabs. Ctrl+Shift+W: close tab.

Settings (gear button) also hold the function-key mode (Xterm, ESC[n~, Linux, Xterm R6, VT100+,
SCO), Home/End and Backspace codes, font, colours and cursor. Hosts can be grouped in folders:
set "Folder" on a host (use / for sub-folders) or right-click a host or folder.

## Licence

TermBridge is source-available under the [PolyForm Shield License 1.0.0](LICENSE.md).

- Free to use for anyone, including companies and at work, and free to change and share.
- Not allowed without permission: selling TermBridge, or offering a product that competes with it (including one built from its code).
- To sell it, build a commercial product from it, or for anything the licence does not allow, ask for a separate licence by
  [opening an issue](https://github.com/sathishj3257/termbridge/issues).

The parts TermBridge ships with (Electron, xterm.js, ssh2, noVNC, VcXsrv and others) keep their own licences.
Contributions are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md).
