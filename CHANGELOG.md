# TermBridge - what changed

Newest first.

## 0.32.0 (23 Dec 2026) - Import from mRemoteNG

- **Import mRemoteNG connections:** a new button under the host list (and in the command palette). It finds mRemoteNG's own
  `confCons.xml`, or you pick the file (portable installs, or an XML export).
- SSH, RDP, VNC and Telnet connections come in with their folders. A user name, password, domain or port that a connection takes
  from its folder is filled in. Other types (HTTP, RAW, Rlogin, PowerShell...) are skipped, and the summary counts them.
- **Saved passwords** can be imported too: tick "Also import saved passwords" (off by default). If the file has a master password,
  TermBridge asks for it and does not keep it. Files encrypted with Serpent, Twofish or EAX come in without passwords.
- **Event log without names:** host names, user names, addresses, key file names and host key fingerprints are no longer written
  to the event log, so it is safer to attach to a bug report. Sessions appear as "Session 1", "Session 2"... Lines written by older versions
  can still hold names.
- **Check for updates** (Settings, or Ctrl+K) now finds new versions, because TermBridge is public on GitHub.

Not tested: a real mRemoteNG file with saved passwords (values made by mRemoteNG itself were checked), and mRemoteNG's CSV export
is not supported.

## 0.31.0 (19 Dec 2026) - Sharper recordings; links open once

- **Much sharper video recordings:** the video quality now grows with the size of the tab (it was fixed and far too low for a
  full-HD desktop, so small text came out blocky). Recordings use the better H.264 "High" profile. At 1080p, Medium now keeps small
  text clean.
- **New "Best" quality** for when every detail matters. Settings shows roughly how many MB a minute each quality can use
  (Low 18, Medium 36, High 70, Best 130 at full HD); a mostly still screen uses far less (about 6-16 MB a minute in tests).
- Larger tabs are no longer shrunk to 1080p: Medium records up to 1440p, High and Best up to 4K.
- Terminal recordings draw the text at double resolution on small terminals and HiDPI screens, so it stays crisp.
- **A link no longer opens twice:** inside Codex (and other programs that open links themselves through TermBridge's link relay),
  a Ctrl+click could open the page once from TermBridge and once from the program. The same link is now opened only once
  within a few seconds; clicking it again later still opens it.

Not tested: a real moving RDP desktop, a real HiDPI screen, PCs without a hardware video encoder (they look a bit softer),
playback in Teams/WhatsApp.

## 0.30.0 (18 Dec 2026) - Click file paths and links in the terminal

- **File paths in SSH terminals are now links:** full paths (`/root/x`), `~/x`, and relative paths (`./x`, `src/app.ts`) worked out
  from the terminal's current folder. Paths in backticks or quotes work, and so does a line number on the end (`app.ts:42`,
  `:42:7`, `#L42`). Only paths that really exist on the server are underlined (checked over SFTP when you point at the line).
- **Links written by programs like the Codex CLI** (OSC 8 hyperlinks) now work: web links open in the browser, file links act
  like the paths above.
- **Ctrl+click:** a folder moves the file panel there; a file opens with **Edit locally** in your editor (saving uploads it back),
  at the line number for VS Code, Cursor, VSCodium, Notepad++ and Sublime; a web link opens in the browser as before. A plain click
  is still a normal terminal click, so selecting text works as usual.
- **Hover hint:** "Ctrl+click to open the folder / edit the file / open".
- **Right-click on a link:** Open, Copy path/link, Show in file panel, and Go to this folder in the terminal.
- **Local terminals:** Windows paths (`C:\…`) are links too: a folder opens in Explorer, a file in your editor (or shown in
  Explorer if no editor is set). A click never runs a program.
- **Safety:** with no editor set, Edit locally no longer hands programs and scripts (.exe, .bat, .ps1, .lnk, .sh, .py, .js …)
  to Windows to open, since that would run them; it asks you to set an editor in Settings instead.
- **Privacy:** the event log no longer records which website a link went to.

Not tested: a real Codex CLI, editors actually jumping to the line (only their command lines are checked), clicking a path in a
real local terminal, servers with SFTP turned off.

## 0.29.0 (18 Dec 2026) - Record a tab as a video

- **Record video:** right-click a tab › **Record video…**, press **Ctrl+Alt+R**, use the record button in the toolbar or the
  command palette. The tab shows a red **REC 0:42** marker, and the pane has **Pause** and **Stop** buttons (RDP tabs: tab marker
  and toolbar button only, because the remote desktop window covers the pane).
- When you stop, the video is saved automatically to **Videos\TermBridge Recordings** as an MP4 file (plays in Teams, WhatsApp,
  email), named after the tab and the time. A bar then offers **Show in folder** and **Open**. No sound is recorded.
- Works for **VNC**, **RDP** and **terminal** tabs (SSH, local, Telnet, COM port). The recording keeps filming that tab even when you
  switch to another tab - it never records other tabs, other programs or your screen.
- RDP: while a hidden RDP tab is being recorded, its window is moved off-screen instead of hidden so Windows keeps sending pictures.
  If TermBridge is minimised, the RDP recording holds its last frame until you restore it.
- Closing the tab or losing the connection stops and saves the recording. The video is written to disk every second, so a long
  recording doesn't fill memory.
- Settings › **Video recording**: folder, quality (Low/Medium/High), frames per second (10/15/30) and stop after (default 2 hours).
  A notice warns when the disk holding the recordings is low on space.
- Terminal recordings redraw the terminal text themselves: ligatures and the selection highlight are not shown, and the cursor is
  always visible.

Not tested: a real RDP desktop with moving content (only the connecting screen), quitting the app mid-recording, a full disk,
playing the files in Teams or WhatsApp, 4K at 30 fps.

## 0.28.0 (11 Dec 2026) - Choose which pane a tab goes in; clearer helper errors

- **Drag a tab onto a pane:** while you drag a tab from the tab bar, every pane shows its name (Top left, Right…) and the one under
  the pointer lights up, saying "Show here instead of …" or "Swap with …". Let go to put the tab there. If the tab was already in
  another pane, the two swap. Esc, or letting go over the tab bar or host list, cancels. A plain click still just switches tabs.
- **Split by dropping on an edge:** with a single pane, drop a tab on the left, right, top or bottom edge to split in two with the
  tab on that side.
- **Right-click a tab › Show in pane:** lists the panes by position, with the current one ticked (in a single pane it offers the
  four sides).
- **Command palette:** "Move current tab to pane: …" for each pane.
- **Keyboard:** Ctrl+Alt+1 to 4 puts the current tab in pane 1 to 4 (left to right, top to bottom). AltGr keys still type.
- **Swap two panes:** hover near the top of a pane to see a small handle with the tab's name; drag it onto another pane.
- Where tabs are placed is kept in session restore.
- **"ptyhost.exe is missing" now explains itself:** a local terminal, COM port or RDP tab that can't start its helper program now
  says whether the helper's folder is missing (incomplete extract), the file is missing (often removed by antivirus - check its
  quarantine), or it is there but was blocked (antivirus, group policy/AppLocker or Smart App Control), and names the folder.
  An **Open the folder** button appears in the tab; Enter tries again. The event log only records which kind of problem it was.

Not tested: a real antivirus quarantine (simulated), dragging over VNC/RDP panes by hand. Over an RDP pane use the tab drag or
the menu; the pane handle is hidden under the remote desktop window.

## 0.27.0 (11 Dec 2026) - File panel follows the terminal

- **Follow terminal folder:** a new button in the file panel's header (on by default). When you `cd` in an SSH terminal, the file
  panel moves to that folder. You can still browse the panel by hand; it catches up the next time the terminal changes folder.
  Default in Settings › Session restore ("File panel follows the terminal folder").
- **No .bashrc changes needed:** after you log in, TermBridge checks (quietly, on a separate channel) whether your shell is bash or
  zsh, and if so sets up folder reporting for that session only. You don't see the line, it isn't saved in your shell history, and
  keys you type meanwhile aren't lost. Nothing is changed on the server. A folder-reporting line you already have in .bashrc keeps working.
- Other shells (sh, ksh, fish…) and network devices (switches, routers) get nothing typed into them; the follow button then shows
  that this shell doesn't report its folder.
- Per host: **Report the terminal folder automatically** (Use the Settings default / Yes / No) in the host editor.
- If you SSH from the terminal on to another machine, following pauses ("the terminal is on another machine") and resumes when you
  come back.
- **Go to this folder in the terminal:** right-click a folder (or empty space for the current folder) in the file panel to `cd` the
  terminal there.

Not tested: zsh (not available on the build PC), real servers and real network devices (tested against a test server).

## 0.26.0 (11 Dec 2026) - Save errors you can't miss; current tab highlight

- **Edit locally, failed saves:** when a file you edited can't be saved back to the server, a pop-up now says so and why:
  no permission, the server is out of disk space or quota, the file system is read-only, the file or folder is gone, or the
  server's own message. Your changes stay safe in the local copy. Buttons: **Retry**, **Save to another folder…** (e.g. your
  home folder on the server), **Show local copy** (opens Explorer at it) and **Close**. One pop-up per file; it comes back only
  when you save again. The status line in the file panel stays as well.
- **Saving can no longer damage the server file:** the new content is written to a temporary file next to it and only replaces
  the original when the whole write worked, keeping the file's permissions. Where that isn't possible (a folder you can't write
  to, a file owned by another user, a symlink or hard-linked file) it writes in place as before; if that fails part-way the
  pop-up warns that the server file may be incomplete.
- If the local copy can't be written when the file is first opened (local disk full, no permission), that is a pop-up too.
- The event log no longer records edited file names or host names.
- **Current tab highlight** (Settings › Tabs): **Subtle** (the old look), **Bold** (new default: thicker coloured bar, tinted
  tab, bold title, other tabs dimmed) or **Strong** (whole tab filled). Highlight colour: automatic or your own.
  **Outline the focused pane in split view** (on by default).

Not tested: a real server with a full disk or read-only folder (tested against a test server that fakes those errors).

## 0.25.0 (6 Dec 2026) - Telnet and COM port tabs

- **Telnet:** New › Type **Telnet**: host, port (23), user name and password (password profiles work too). If a user name and
  password are saved, TermBridge types them at the `login:` and `Password:` prompts (once, in the first 30 seconds). The window size is
  sent to the server and updated when you resize. "Enter sends" can be CR LF (default), CR, or CR NUL for picky devices.
  The editor warns that Telnet sends passwords unencrypted. `telnet://host:port` in the host filter or the palette connects straight away.
- **COM port (serial):** New › Type **COM port (serial)**: pick the port (the list shows the ports on this PC; Refresh updates it, or
  type e.g. COM7), speed (300 to 921600 or your own), data bits, parity, stop bits, flow control (none, RTS/CTS, XON/XOFF),
  what Enter sends (CR default) and local echo. Right-click the tab (or use the palette) for **Send Break**, DTR and RTS on/off, and
  Clear screen. Unplugging the cable shows `[Port closed: device removed]`; press Enter to open it again. A port another program has
  open says so ("COM3 is in use by another program").
- Both work with split view, moving tabs to other windows, typing in several tabs, snippets, macros, find, logging, colours and
  session restore. They have no file panel.
- On a Telnet tab with a saved password, keys typed in the first second or so (while it signs in) are ignored.

Not tested: a real COM port (none free on the build PC; tested with a built-in loopback) and real Telnet devices (tested against a
fake server). Not included yet: importing Telnet/serial sessions from PuTTY or MobaXterm, XMODEM/ZMODEM file transfer.

## 0.24.0 (6 Dec 2026) - Command palette, update check, licence

- **Command palette:** press **Ctrl+K** (or Ctrl+Shift+P) anywhere and type a few letters. It searches hosts (with their folders:
  `lab db` finds Lab/Build › db-server-01), open tabs (also in other windows), snippets, macros, local shells and about 45 commands
  (split view, file panel, rename tab, password profiles, settings, imports…). Arrow keys and Enter run it; Esc closes it and the
  keyboard goes back to your tab. Typing `user@host` offers to connect. Things you use often move up.
  Ctrl+K can be turned off in Settings if a program in the terminal needs it.
- **Ctrl+Shift+P now opens the palette**, not the snippet menu. The Snippets toolbar button still opens the snippet menu.
- **Check for updates:** once a day TermBridge asks GitHub whether a newer version is out and shows a bar with What's new,
  Download (opens the release page) and Skip this version. Also in Settings and the palette ("Check for updates"). It can be turned
  off in Settings. Nothing is installed automatically. Until the GitHub project is public it says "Couldn't check for updates".
- **About box:** shows the licence (PolyForm Shield 1.0.0), with buttons for the licence text, the third-party licences, and a link to
  ask for a commercial licence (GitHub issues). The email address is no longer shown.
- `LICENSE.md` and `THIRD-PARTY-LICENSES.txt` (Electron, xterm.js, ssh2, noVNC, VcXsrv and the rest) now come with the app.

Not tested: the update check against the real GitHub (the project is private for now).

## 0.23.0 (5 Dec 2026) - Local terminal tabs

Shells on this PC open as tabs next to your SSH tabs.

- The **+** button at the top right lists the shells found on this PC: PowerShell 7 (if installed), Windows PowerShell,
  Command Prompt, Git Bash (if installed) and each WSL distribution. **Ctrl+Shift+T** opens your default shell
  (Settings › Local terminals).
- Save one as a host: **New** › Type **Local terminal (this PC)**, pick the Shell (or Custom: any program and arguments) and an
  optional Start folder. Name, icon, colour, folder, tab title, Run after login and terminal colours/font work as for SSH hosts.
- Works like an SSH tab: split view, moving the tab to its own window (the shell keeps running), typing in several tabs
  (Ctrl+Shift+M), find, logging, snippets, rename, colours.
- Session restore reopens local tabs; Git Bash and WSL tabs go back to the folder they were in (PowerShell and Command Prompt
  start in their start folder).
- When the shell exits, the tab shows `[Process exited with code N]`; press Enter to start it again. Closing a tab ends the shell
  and everything it started.
- A Custom host that came in an imported vault file asks before it runs its program the first time (shows the program, arguments
  and folder). Hosts you create on this PC don't ask.
- Not on local tabs: the file panel and the X display.
- The licence is now PolyForm Shield 1.0.0: free to use for anyone, including at work; selling it or a competing product needs
  a separate licence (ask through GitHub issues). See LICENSE.md.

Not tested: PowerShell 7 (not installed on the build PC; only its detection is tested); vim/htop in WSL by hand.

## 0.22.0 (4 Dec 2026) - Password profiles

One user name and password shared by many hosts.

- **Password profiles…** (bottom of the host list) opens the manager: New, Edit, Delete. A profile has a name, an optional user name
  (leave it empty for VNC) and a password. The list shows how many hosts use each profile.
- In the host editor, **Sign in with** picks "This host's own user name and password" or a profile. With a profile chosen, the host's
  User name and Password boxes are greyed out (a profile without a user name leaves the host's User name box usable).
- Existing hosts: right-click a host, or a folder (all hosts inside, including sub-folders), and choose **Password profile ▸**.
- Change a profile's password once and every host that uses it picks it up.
- When a server refuses a saved password, TermBridge asks for another and retries. Tick the box to keep it: it is saved to the profile
  (or to the host), and only after the server accepts it, so a typo never overwrites a shared password.
- Deleting a profile puts its hosts back on their own saved sign-in (it asks first and says how many).
- Vault export and import carry the profiles; importing the same file twice does not create duplicates.
- The old "Sign in with" (password / key) is now called **Sign-in method**.

Not tested: signing in with a profile on a real VNC or RDP server (only on the built-in test servers).

## 0.21.1 (2 Dec 2026) - Reopening a file picks up server changes

- Opening a file again from the file panel now checks the server first. If it changed there, the new version is downloaded over
  your local copy ("Reloaded … from the server"); unchanged files open straight away.
- If the file changed on the server **and** you have edits not uploaded yet, it asks: use the server's version, keep my copy, or cancel.
- If the file was deleted on the server, it says so and leaves your local copy alone.

## 0.21.0 (2 Dec 2026) - Move folders; import from MobaXterm

- Move a folder into another folder: drag it in the host list, or right-click › **Move to folder…**. A folder with the same name
  there is merged.
- **Import MobaXterm sessions** (bottom of the host list): reads your MobaXterm sessions and imports SSH, RDP and VNC ones with their
  folders. A summary shows what will be imported and what is skipped; options to put them in a "MobaXterm" folder and to skip
  ones already here. Passwords are not imported.

Not tested: a real MobaXterm.ini (MobaXterm is not installed on the build PC).

## 0.20.0 (2 Dec 2026) - Dock the panels

- The host list and the file panel can each sit on the left or the right, or float as a window you move and resize anywhere.
- The installer and exe now carry publisher details (Sathish J) in Properties › Details. Windows' blue "unknown publisher" warning
  stays until the app is code-signed: unblock the zip (right-click › Properties › Unblock) before extracting to avoid it.

## 0.19.0 (2 Dec 2026) - Panel and tab colours

- Settings: own background and text colours for the host list and for the file panel.
- Right-click a tab › **Tab colours…**: colours for that one open tab, overriding the host's and the global ones.

## 0.18.0 (2 Dec 2026) - Focus, resizing, sorting

- Clicking a tab puts the keyboard straight into it: no extra click before typing.
- Drag the edges to resize the host list, the file panel and the split panes; sizes are remembered.
- The file panel sorts by name, size or modified date: click a column heading (click again to reverse).

## 0.17.0 (25 Nov 2026) - Tab titles

- Right-click a tab › **Rename tab…** sets its title.
- Host editor: **Tab title**, a default title for every tab of that host (empty = the host name).

## Earlier versions

- **0.16.0** (24 Nov): adjustable toolbar size, button labels, icon size and menu font size.
- **0.15.0** (24 Nov): terminal colour and font dialogs, global and per host; the whole window follows the colours.
- **0.14.0** (24 Nov): type in several tabs at once (Ctrl+Shift+M); per-host "Run after login" commands.
- **0.13.0** (24 Nov): session restore - reopen the last tabs, split layout, detached windows and working folders.
- **0.12.1** (23 Nov): pop-up box when a timer ends; reminder time survives a restart.
- **0.12.0** (23 Nov): weekly timesheet from the timers.
- **0.11.0** (23 Nov): timers - stopwatches, countdowns with alarm, Pomodoro.
- **0.10.1** (22 Nov): host-key and sign-in questions no longer time out; zip build; About box.
- **0.10.0** (21 Nov): macros - record keystrokes in an SSH tab and replay them.
- **0.9.x** (21 Nov): edit remote files locally from the file panel; move a tab to its own window (Ctrl+Shift+D).
- **0.8.x** (17-21 Nov): host colours, quick connect from the host filter, find in terminal, copy all output, reset terminal,
  send signal, snippets, session logging; Shift+drag copies inside full-screen programs.
- **0.7.0** (17 Nov): host folders and icons.
