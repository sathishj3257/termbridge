// The helper programs (ptyhost.exe, serialhost.exe, rdphost.exe): what can be wrong with one, how a failed start is told apart, and the
// words the tab and the event log use. Pure (no Node, no Electron), so the quick test can run it.
//
// The event log gets FIXED words only (`helperLogLine`): the helper's folder is in the user's profile and never goes there.
// The tab itself may show the folder (`helperMessage`).

export type HelperId = 'ptyhost' | 'serialhost' | 'rdphost'

/** What each helper is for, in the words of the messages. */
export const HELPERS: Record<HelperId, { exe: string; what: string; log: string }> = {
  ptyhost: { exe: 'ptyhost.exe', what: 'Local terminals need', log: 'Local terminal helper' },
  serialhost: { exe: 'serialhost.exe', what: 'COM port tabs need', log: 'Serial port helper' },
  rdphost: { exe: 'rdphost.exe', what: 'Remote Desktop (RDP) tabs need', log: 'RDP helper' }
}

/**
 * What is wrong:
 * - `no-folder`: the helper's folder is not there at all (an incomplete install, only part of a zip extracted);
 * - `no-file`: the folder is there, the program is not (antivirus software often removes unsigned programs);
 * - `blocked`: the program is there but Windows or security software would not let it open or run (`code`: "225", "EPERM"...);
 * - `no-start`: the program is there but did not start, or ended at once (`detail`: what Windows said).
 */
export type HelperFault =
  | { kind: 'no-folder'; folder: string }
  | { kind: 'no-file'; folder: string }
  | { kind: 'blocked'; folder: string; code: string }
  | { kind: 'no-start'; folder: string; detail: string }

export type HelperKind = HelperFault['kind']

/**
 * Windows error numbers that mean "something refused to run it": 5 access denied, 225 the file contains a virus (antivirus), 1260 blocked by
 * a group policy / AppLocker, 4551 and 4552 blocked by WDAC or Smart App Control.
 */
const BLOCKED_NUMBERS = new Set([5, 225, 1260, 4551, 4552])
const BLOCKED_CODES = new Set(['EPERM', 'EACCES'])

/** What a number means, in the words of the blocked message. */
export function blockedReason(code: string): string {
  switch (code) {
    case '225':
      return 'Windows says the file contains a virus (error 225)'
    case '1260':
      return 'a group policy or AppLocker blocked it (error 1260)'
    case '4551':
    case '4552':
      return `Windows Defender Application Control or Smart App Control blocked it (error ${code})`
    case '5':
    case 'EPERM':
    case 'EACCES':
      return `access was denied (${code === '5' ? 'error 5' : code})`
    default:
      return `error ${code}`
  }
}

/** A code that is safe to put in the event log: short letters and digits only. */
export function tidyCode(code: string): string {
  return /^[A-Za-z0-9_]{1,12}$/.test(code) ? code : 'other'
}

/**
 * What a failed start of the program at `exe` was, from the error Node gave: its `code` ("EPERM", "ENOENT", "UNKNOWN"; or a Windows
 * error number), its `errno` and its message (which names the Windows error number on some systems).
 */
export function classifySpawnError(folder: string, code: unknown, errno?: unknown, message?: unknown): HelperFault {
  const name = typeof code === 'string' || typeof code === 'number' ? String(code).trim() : ''
  const asNumber = /^\d+$/.test(name) ? Number(name) : typeof errno === 'number' && errno > 0 ? errno : undefined
  if (asNumber !== undefined && BLOCKED_NUMBERS.has(asNumber)) return { kind: 'blocked', folder, code: String(asNumber) }
  if (BLOCKED_CODES.has(name)) return { kind: 'blocked', folder, code: name }
  if (name === 'ENOENT') return { kind: 'no-file', folder }
  const text = typeof message === 'string' ? message : ''
  // "Operation did not complete successfully because the file contains a virus or potentially unwanted software."
  if (/contains a virus|unwanted software/i.test(text)) return { kind: 'blocked', folder, code: '225' }
  const inText = /\b(?:error|code)\s*(\d{1,5})\b/i.exec(text)
  if (inText && BLOCKED_NUMBERS.has(Number(inText[1]))) return { kind: 'blocked', folder, code: inText[1]! }
  const detail = name && name !== 'UNKNOWN' ? name : text.replace(/^spawn\s+\S+\s*/i, '').trim()
  return { kind: 'no-start', folder, detail: detail.slice(0, 200) || 'unknown error' }
}

/** The fixed words for the event log: a category and, for a blocked helper, the error code. No folder, no program path. */
export function helperLogLine(id: HelperId, fault: HelperFault): string {
  const name = HELPERS[id].log
  switch (fault.kind) {
    case 'no-folder':
      return `${name} missing (folder absent)`
    case 'no-file':
      return `${name} missing (file absent)`
    case 'blocked':
      return `${name} blocked (${tidyCode(fault.code)})`
    default:
      return `${name} could not be started`
  }
}

/** What the tab says (lines separated by "\n"; the page turns them into terminal lines). The folder is named: it is the user's own screen. */
export function helperMessage(id: HelperId, fault: HelperFault): string {
  const { exe, what } = HELPERS[id]
  const intro = `${what} a small helper program, ${exe}, which should be in ${fault.folder}.`
  switch (fault.kind) {
    case 'no-folder':
      return `${intro} That folder is missing, so this copy of TermBridge looks incomplete (for example only part of the zip was extracted). Extract the whole zip again, or reinstall TermBridge.`
    case 'no-file':
      return `${intro} It is missing. Antivirus software often removes unsigned programs like it. Check your antivirus quarantine and allow it, or reinstall TermBridge.`
    case 'blocked':
      return `${intro} It is there, but Windows or your security software did not let it run: ${blockedReason(fault.code)}. Antivirus software, AppLocker, Smart App Control or a group policy can do this. Allow ${exe} (or its folder) in it, or ask your administrator.`
    default:
      return `${intro} It is there, but it could not be started (${fault.detail}). Try reinstalling TermBridge; if it keeps happening, check your antivirus or security software.`
  }
}

/** The test hook TERMBRIDGE_TEST_HELPER_SPAWN_ERROR: a code ("225", "EPERM", "UNKNOWN") to treat every start of a helper as failed with. */
export function forcedSpawnCode(env: Record<string, string | undefined>): string | undefined {
  const v = env['TERMBRIDGE_TEST_HELPER_SPAWN_ERROR']
  return v && v.trim() ? v.trim() : undefined
}
