// The "sftp.edit.saveErrors" section of scripts/smoke.cjs (0.26.0): saving an edited remote file must never damage the server's copy,
// and a failed save is a pop-up. Run by smoke.cjs inside its app, in the tab it opened for the edit-locally checks, against the fake
// SFTP server (the real sftp-server with the fault layer `fault`, see sftpProxy in smoke.cjs).
// Never shown: real dialogs. The app records what it would have shown in globalThis.__termbridgeSaveErrors and answers from
// TERMBRIDGE_TEST_SAVE_ERROR (retry|other|show|close, or a comma list), TERMBRIDGE_TEST_SAVE_FOLDER and a hook.
module.exports = {
  async saveErrors(t) {
    const { js, waitFor, sleep, fs, path, os, profile, remoteDir, fault, rowFor, localsOf, status, saveLikeEditor, remoteOf, events, q, shotDir } = t
    const se = { ok: false }
    const prevConflict = process.env.TERMBRIDGE_TEST_CONFLICT
    const g = globalThis
    const boxes = () => (g.__termbridgeSaveErrors ??= [])
    const saveBoxes = () => boxes().filter((b) => b.kind === 'save-error')
    const reset = () => {
      fault.denyOpen = null
      fault.denyTemp = false
      fault.readOnly = false
      fault.noSpaceAfter = -1
      fault.noSpaceCode = 14
      fault.noPosixRename = false
      fault.log.length = 0
      delete process.env.TERMBRIDGE_TEST_SAVE_ERROR_HOLD_MS
      process.env.TERMBRIDGE_TEST_SAVE_ERROR = 'close'
      delete process.env.TERMBRIDGE_TEST_SAVE_FOLDER
      g.__termbridgeSaveErrorHook = undefined
    }
    reset()
    const names = ['se-perm', 'se-retry', 'se-space', 'se-space4', 'se-fb', 'se-fb2', 'se-ro', 'se-other', 'se-rename', 'se-local', 'se-stack'].map((n) => n + '.txt')
    const ORIG = (n) => `zq-se-orig-${n}-` + 'o'.repeat(20000)
    const BIG = (c) => c.repeat(120000)
    for (const n of names) fs.writeFileSync(remoteOf(n), ORIG(n))
    await js(`document.querySelector('.term.active .files-bar button[title="Refresh"]').click()`)
    await waitFor(() => js(`[...document.querySelectorAll('.term.active .files-list li')].some(li => li.textContent.includes('se-stack.txt'))`), 15000, 'save-error test listing')
    const open = async (n) => {
      await js(`${rowFor(n)}.querySelector('button[title="Edit locally"]').click()`)
      await waitFor(() => localsOf(n).length === 1, 10000, `local copy of ${n}`)
      return localsOf(n)[0]
    }
    const stray = () => fs.readdirSync(remoteDir).filter((f) => /\.tb-[0-9a-f]+\.(tmp|bak)$/.test(f))
    const read = (n) => fs.readFileSync(remoteOf(n), 'utf8')
    const hostOk = (b, n) => b.title.startsWith(`Couldn't save ${n} to `) && b.title.length > `Couldn't save ${n} to `.length
    const SAFE = 'Your changes are safe in the local copy.'

    // 1. Permission denied: the pop-up says so, the server's file is untouched, a second identical save does not pop up again, a new one does.
    {
      const n = 'se-perm.txt'
      const local = await open(n)
      fault.denyOpen = /se-perm\.txt$/
      const before = saveBoxes().length
      saveLikeEditor(local, 'zq-perm-1')
      await waitFor(() => saveBoxes().length === before + 1, 10000, 'permission pop-up')
      const b = saveBoxes().at(-1)
      se.permissionText = hostOk(b, n) && b.message === "You don't have permission to write this file on the server." && b.detail === SAFE && JSON.stringify(b.buttons) === JSON.stringify(['Retry', 'Save to another folder…', 'Show local copy', 'Close'])
      se.permissionUnchanged = read(n) === ORIG(n) && stray().length === 0
      se.permissionStatus = (await status()).includes('Upload of se-perm.txt failed')
      saveLikeEditor(local, 'zq-perm-1')
      await sleep(1800)
      se.noRepop = saveBoxes().length === before + 1
      saveLikeEditor(local, 'zq-perm-2')
      await waitFor(() => saveBoxes().length === before + 2, 10000, 'second permission pop-up (new content)')
      se.newContentPopsAgain = true
      // Only one pop-up at a time: with the box held open, a save that fails meanwhile does not stack another.
      process.env.TERMBRIDGE_TEST_SAVE_ERROR_HOLD_MS = '2500'
      const n0 = saveBoxes().length
      saveLikeEditor(local, 'zq-perm-3')
      await waitFor(() => saveBoxes().length === n0 + 1, 10000, 'held pop-up')
      saveLikeEditor(local, 'zq-perm-4')
      await sleep(1800)
      se.oneAtATime = saveBoxes().length === n0 + 1
      await sleep(1200) // the held box is answered (Close)
      delete process.env.TERMBRIDGE_TEST_SAVE_ERROR_HOLD_MS
      // "Show local copy" opens Explorer on the local file (recorded, not opened); then the box comes back and Close ends it.
      process.env.TERMBRIDGE_TEST_SAVE_ERROR = 'show,close'
      const n1 = saveBoxes().length
      saveLikeEditor(local, 'zq-perm-5')
      await waitFor(() => saveBoxes().length === n1 + 2, 10000, 'show, then the box again')
      se.showLocal = (g.__termbridgeShown ?? []).includes(local) && saveBoxes().at(-1).answer === 'close'
      process.env.TERMBRIDGE_TEST_SAVE_ERROR = 'close'
      // Back to the downloaded content: nothing left to upload (the edit must not stay pending).
      fault.denyOpen = null
      saveLikeEditor(local, ORIG(n))
      await sleep(900)
      se.permissionClean = read(n) === ORIG(n)
    }

    // 2. Retry after the condition is cleared uploads (the first pop-up's answer is Retry; the fault is lifted while it is "open").
    {
      const n = 'se-retry.txt'
      const local = await open(n)
      fault.denyOpen = /se-retry\.txt$/
      process.env.TERMBRIDGE_TEST_SAVE_ERROR = 'retry'
      const before = saveBoxes().length
      g.__termbridgeSaveErrorHook = (b) => {
        if (b.kind === 'save-error') fault.denyOpen = null
        return undefined
      }
      saveLikeEditor(local, 'zq-retry-new')
      await waitFor(() => read(n) === 'zq-retry-new', 15000, 'Retry uploads')
      se.retryUploads = saveBoxes().length === before + 1 && (await status()).startsWith('Uploaded se-retry.txt')
      reset()
    }

    // 3. No space in the middle of the write: the safe method leaves the server's file as it was (no truncation), and no temporary file stays.
    for (const [n, code] of [['se-space.txt', 14], ['se-space4.txt', 4]]) {
      const local = await open(n)
      fault.noSpaceAfter = 40000
      fault.noSpaceCode = code
      const before = saveBoxes().length
      saveLikeEditor(local, BIG('N'))
      await waitFor(() => saveBoxes().length === before + 1, 15000, `no-space pop-up (${code})`)
      const b = saveBoxes().at(-1)
      await sleep(300)
      se[`space${code}`] = hostOk(b, n) && b.message === 'The server is out of disk space (or your quota is full).' && b.detail === SAFE && read(n) === ORIG(n) && stray().length === 0 && fault.log.some((l) => l.op === 'open' && /\.tb-[0-9a-f]+\.tmp$/.test(l.path))
      // Space is back: Retry works (and the file is replaced in one step).
      reset()
      process.env.TERMBRIDGE_TEST_SAVE_ERROR = 'retry'
      const again = saveBoxes().length
      // Pop-up again is not wanted: the retry goes through. Trigger it by saving once more with new content.
      saveLikeEditor(local, BIG('M'))
      await waitFor(() => read(n) === BIG('M'), 15000, `upload after space is back (${code})`)
      se[`space${code}Then`] = saveBoxes().length === again
      reset()
    }

    // 4. The folder does not let us create the temporary file but the file is writable: written in place, it works.
    {
      const n = 'se-fb.txt'
      const local = await open(n)
      fault.denyTemp = true
      const before = saveBoxes().length
      saveLikeEditor(local, 'zq-fallback-ok')
      await waitFor(() => read(n) === 'zq-fallback-ok', 15000, 'in-place fallback upload')
      await sleep(300)
      se.fallbackWorks = saveBoxes().length === before && (await events()).some((ev) => ev.source === 'edit' && ev.message === 'Uploaded an edited file (written in place: folder)') && stray().length === 0
      // ...and when that in-place write dies half way, the pop-up warns that the server's file may be incomplete.
      const n2 = 'se-fb2.txt'
      const local2 = await open(n2)
      fault.noSpaceAfter = 40000
      const b2 = saveBoxes().length
      saveLikeEditor(local2, BIG('P'))
      await waitFor(() => saveBoxes().length === b2 + 1, 15000, 'incomplete-file pop-up')
      const b = saveBoxes().at(-1)
      se.incompleteWarning = b.message === 'The server is out of disk space (or your quota is full).' && b.detail === `${SAFE}\n\nThe file on the server may now be incomplete.` && read(n2) !== ORIG(n2)
      reset()
      // Put it right: saving again (new content) goes up (the server's file has changed size, so the conflict question is answered "overwrite").
      process.env.TERMBRIDGE_TEST_CONFLICT = 'overwrite'
      saveLikeEditor(local2, 'zq-fb2-restored')
      await waitFor(() => read(n2) === 'zq-fb2-restored', 15000, 'se-fb2.txt restored')
      process.env.TERMBRIDGE_TEST_CONFLICT = prevConflict
      reset()
    }

    // 5. Read-only file system.
    {
      const n = 'se-ro.txt'
      const local = await open(n)
      fault.readOnly = true
      const before = saveBoxes().length
      saveLikeEditor(local, 'zq-readonly-new')
      await waitFor(() => saveBoxes().length === before + 1, 10000, 'read-only pop-up')
      const b = saveBoxes().at(-1)
      se.readOnly = b.message === "The server's file system is read-only." && b.detail === SAFE && read(n) === ORIG(n) && stray().length === 0
      reset()
      saveLikeEditor(local, ORIG(n))
      await sleep(900)
    }

    // 6. The file was deleted on the server meanwhile: "no longer exists" (the conflict question is answered "overwrite" so the save is tried).
    {
      const n = 'se-stack.txt'
      const local = await open(n)
      process.env.TERMBRIDGE_TEST_CONFLICT = 'overwrite'
      fs.rmSync(remoteOf(n))
      const before = saveBoxes().length
      saveLikeEditor(local, 'zq-gone-new')
      await waitFor(() => saveBoxes().length === before + 1, 10000, 'file-gone pop-up')
      const b = saveBoxes().at(-1)
      se.fileGone = b.message === 'The file or its folder no longer exists on the server.' && !fs.existsSync(remoteOf(n)) && stray().length === 0
      // Put it back so the edit can finish: the next save goes up.
      fs.writeFileSync(remoteOf(n), 'zq-back')
      saveLikeEditor(local, 'zq-gone-new-2')
      await waitFor(() => read(n) === 'zq-gone-new-2', 10000, 'gone file back')
      process.env.TERMBRIDGE_TEST_CONFLICT = prevConflict
    }

    // 7. "Save to another folder…": the content lands in the folder, the original is untouched, and the edit keeps watching the original.
    {
      const n = 'se-other.txt'
      const local = await open(n)
      fault.denyOpen = /se-other\.txt$/
      fs.mkdirSync(path.join(remoteDir, 'saved-here'), { recursive: true })
      process.env.TERMBRIDGE_TEST_SAVE_ERROR = 'other'
      process.env.TERMBRIDGE_TEST_SAVE_FOLDER = 'saved-here' // relative: from the home folder on the server
      const before = boxes().length
      saveLikeEditor(local, 'zq-elsewhere')
      await waitFor(() => boxes().some((b, i) => i >= before && b.kind === 'saved-elsewhere'), 15000, 'saved elsewhere report')
      const mine = boxes().slice(before)
      const ask = mine.find((b) => b.kind === 'folder')
      const done = mine.find((b) => b.kind === 'saved-elsewhere')
      se.elsewhereLands = fs.existsSync(path.join(remoteDir, 'saved-here', n)) && fs.readFileSync(path.join(remoteDir, 'saved-here', n), 'utf8') === 'zq-elsewhere' && read(n) === ORIG(n)
      // (the fake server's own view of the folder: /tmp/termbridge-smoke-xxx/remote)
      const norm = (p) => p.split('\\').join('/').toLowerCase().replace(/^\/([a-z]):?\//, '$1:/').replace(/\/+$/, '')
      se.elsewhereDefaultHome = !!ask && norm(ask.folderDefault).endsWith('/' + path.basename(profile).toLowerCase() + '/remote')
      se.elsewhereReport = !!done && done.message.includes('se-other.txt') && done.message.includes('saved-here') && stray().length === 0
      // The edit still watches the original path: once it can be written, the next save goes there.
      reset()
      saveLikeEditor(local, 'zq-original-again')
      await waitFor(() => read(n) === 'zq-original-again', 15000, 'original path still watched')
      se.elsewhereKeepsWatching = fs.readFileSync(path.join(remoteDir, 'saved-here', n), 'utf8') === 'zq-elsewhere'
    }

    // 8. A server without posix-rename: a plain rename (or move aside, then rename) still replaces the file; nothing is left behind.
    {
      const n = 'se-rename.txt'
      const local = await open(n)
      fault.noPosixRename = true
      fault.log.length = 0
      const before = saveBoxes().length
      saveLikeEditor(local, 'zq-plain-rename')
      await waitFor(() => read(n) === 'zq-plain-rename', 15000, 'plain rename upload')
      await sleep(300)
      se.plainRename = saveBoxes().length === before && stray().length === 0
      se.posixAdvertised = fault.log.some((l) => l.op === 'ext' && l.name === 'posix-rename@openssh.com')
      se.renameLog = fault.log.filter((l) => l.op !== 'open')
      reset()
      // With posix-rename (the normal case) the replacement is one request.
      saveLikeEditor(local, 'zq-posix-rename')
      await waitFor(() => read(n) === 'zq-posix-rename', 15000, 'posix-rename upload')
      se.posixRename = fault.log.some((l) => (l.op === 'ext' && l.name === 'posix-rename@openssh.com') || l.op === 'rename') && stray().length === 0
    }

    // 9. The local copy cannot be written when the file is first downloaded: a pop-up, not only the status line.
    {
      const n = 'se-local.txt'
      const blocker = path.join(profile, 'not-a-folder.txt')
      fs.writeFileSync(blocker, 'x')
      process.env.TERMBRIDGE_TEST_EDIT_ROOT = path.join(blocker, 'edits')
      const before = boxes().length
      await js(`${rowFor(n)}.querySelector('button[title="Edit locally"]').click()`)
      await waitFor(() => boxes().length > before, 10000, 'local-copy pop-up')
      const b = boxes().at(-1)
      se.localCopy = b.kind === 'local-error' && b.title === "Couldn't open se-local.txt for editing" && /folder for local copies/.test(b.message) && localsOf(n).length === 0
      delete process.env.TERMBRIDGE_TEST_EDIT_ROOT
    }

    // The event log: fixed wording and categories only. No file names, host names, paths or user names.
    {
      const lines = (await events()).filter((ev) => ev.source === 'edit').map((ev) => ev.message)
      const all = lines.join('\n')
      se.logWording = lines.some((l) => l === 'Upload of an edited file failed (permission denied)') && lines.some((l) => l === 'Upload of an edited file failed (no space or quota)') && lines.some((l) => l === 'Upload of an edited file failed (read-only file system)') && lines.some((l) => l === 'Upload of an edited file failed (file or folder gone)') && lines.some((l) => l === 'Upload of an edited file failed (no space or quota, written in place)')
      await sleep(200)
      const logs = path.join(profile, 'logs')
      const text = fs.readdirSync(logs).map((f) => fs.readFileSync(path.join(logs, f), 'utf8')).join('')
      const hostName = 'smoke box'
      se.logClean = !/se-[a-z0-9]+\.txt/.test(all) && !/se-[a-z0-9]+\.txt/.test(text) && !all.includes(hostName) && !all.includes(remoteDir) && !all.includes(os.tmpdir()) && !all.toLowerCase().includes('tester') && !/\.tb-/.test(text)
    }

    if (shotDir) {
      fs.mkdirSync(shotDir, { recursive: true })
      // The native pop-up cannot be captured: its recorded text is saved next to the screenshots.
      fs.writeFileSync(path.join(shotDir, 'save-error-popup-text.json'), JSON.stringify(boxes(), null, 2))
    }
    reset()
    se.ok = !!(se.permissionText && se.permissionUnchanged && se.permissionStatus && se.noRepop && se.newContentPopsAgain && se.oneAtATime && se.showLocal && se.retryUploads && se.space14 && se.space14Then && se.space4 && se.space4Then && se.fallbackWorks && se.incompleteWarning && se.readOnly && se.fileGone && se.elsewhereLands && se.elsewhereDefaultHome && se.elsewhereReport && se.elsewhereKeepsWatching && se.plainRename && se.posixRename && se.permissionClean && se.localCopy && se.logWording && se.logClean)
    return se
  }
}
