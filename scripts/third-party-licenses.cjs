// Writes THIRD-PARTY-LICENSES.txt (next to package.json; electron-builder ships it next to the exe, see electron-builder.yml).
// Run by `npm run dist` and `npm run smoke`. Reads node_modules only; nothing is downloaded.
//
// Lists the production dependencies (package.json "dependencies" and, below them, each package's own dependencies that are installed),
// each with its licence field and the text of its LICENSE file; Electron's own LICENSE and a pointer to the Chromium licence page;
// and VcXsrv (vendor/vcxsrv), whose files carry no licence of its own: see the section text.
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const LICENSE_FILE = /^(licen[cs]e|licen[cs]ing|copying|notice)(\.|$|-)/i

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n').trim()
  } catch {
    return undefined
  }
}

/** The licence files at the top of a package folder (LICENSE, LICENSE.md, COPYING, NOTICE...). */
function licenceTexts(dir) {
  let names = []
  try {
    names = fs.readdirSync(dir).filter((n) => LICENSE_FILE.test(n) && fs.statSync(path.join(dir, n)).isFile())
  } catch {
    return []
  }
  return names.sort().map((n) => ({ name: n, text: readText(path.join(dir, n)) })).filter((t) => t.text)
}

/** Walks the production dependency tree from node_modules (like Node would resolve it). */
function collect() {
  const found = new Map()
  const visit = (name, fromDir) => {
    let dir = fromDir
    let folder
    for (;;) {
      const candidate = path.join(dir, 'node_modules', name)
      if (fs.existsSync(path.join(candidate, 'package.json'))) {
        folder = candidate
        break
      }
      const up = path.dirname(dir)
      if (up === dir) break
      dir = up
    }
    if (!folder) return // an optional dependency that is not installed
    const info = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'))
    const key = `${info.name}@${info.version}`
    if (found.has(key)) return
    found.set(key, { folder, info })
    for (const dep of Object.keys({ ...info.dependencies, ...info.optionalDependencies })) visit(dep, folder)
  }
  for (const dep of Object.keys(pkg.dependencies ?? {})) visit(dep, root)
  return [...found.values()].sort((a, b) => a.info.name.localeCompare(b.info.name))
}

function licenceField(info) {
  if (typeof info.license === 'string') return info.license
  if (info.license && info.license.type) return info.license.type
  if (Array.isArray(info.licenses)) return info.licenses.map((l) => l.type).join(' OR ')
  return 'see its licence text'
}

const rule = '='.repeat(78)
const out = []
out.push(
  'TermBridge third-party licences',
  '',
  `TermBridge ${pkg.version} is licensed under the PolyForm Shield License 1.0.0 (LICENSE.md).`,
  'It contains and uses the software below, each under its own licence. This file is generated at build time',
  'from the installed packages (scripts/third-party-licenses.cjs).',
  ''
)

const packages = collect()
out.push(rule, 'Packages bundled in the app', rule, '')
for (const { folder, info } of packages) {
  out.push(`${info.name} ${info.version}`, `  Licence: ${licenceField(info)}`)
  if (info.homepage || (info.repository && (info.repository.url || info.repository))) {
    out.push(`  Source: ${info.homepage || info.repository.url || info.repository}`)
  }
  const texts = licenceTexts(folder)
  if (!texts.length) out.push('  (no licence file in the package; the licence named above applies)')
  for (const t of texts) out.push('', `  --- ${t.name} ---`, ...t.text.split('\n').map((l) => (l ? '  ' + l : '')))
  out.push('')
}

// Electron
out.push(rule, 'Electron and Chromium', rule, '')
const electronDir = path.join(root, 'node_modules', 'electron')
let electronVersion = ''
try {
  electronVersion = JSON.parse(fs.readFileSync(path.join(electronDir, 'package.json'), 'utf8')).version
} catch {
  // Not installed here.
}
out.push(`Electron ${electronVersion}`.trim(), '')
const electronLicence = readText(path.join(electronDir, 'dist', 'LICENSE')) ?? licenceTexts(electronDir)[0]?.text
if (electronLicence) out.push(...electronLicence.split('\n').map((l) => (l ? '  ' + l : '')), '')
out.push(
  'Electron includes Chromium, Node.js and many other open-source components. Their licences are in',
  'LICENSES.chromium.html (and LICENSE.electron.txt), which sit next to TermBridge.exe in the installed folder.',
  ''
)

// VcXsrv
out.push(rule, 'VcXsrv (the X server TermBridge starts for X11 forwarding)', rule, '')
const vcx = path.join(root, 'vendor', 'vcxsrv')
if (fs.existsSync(path.join(vcx, 'vcxsrv.exe'))) {
  out.push(
    'TermBridge ships an unmodified copy of VcXsrv in the "vcxsrv" folder (resources\\vcxsrv) and starts it as a separate program.',
    'VcXsrv is free software by Marc Haesen and contributors, built from the X.Org server and other projects.',
    'Its SourceForge project page names the GNU General Public License version 3 for VcXsrv as a whole; most of the X.Org',
    'code in it is under MIT/X11-style licences. The copy shipped here carries no licence file of its own for the program',
    '(only the files listed below, which belong to parts of it). Its source code is available from',
    'https://sourceforge.net/projects/vcxsrv/ (and https://github.com/marchaesen/vcxsrv): you may ask for it there.',
    ''
  )
  const walk = (dir, depth) => {
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = path.join(dir, e.name)
      if (e.isFile() && LICENSE_FILE.test(e.name)) {
        const text = readText(p)
        if (text) out.push(`--- ${path.relative(vcx, p).replace(/\\/g, '/')} ---`, ...text.split('\n'), '')
      } else if (e.isDirectory() && depth < 3) walk(p, depth + 1)
    }
  }
  walk(vcx, 0)
  out.push(
    'plink.exe in that folder is PuTTY\'s command-line connection tool (MIT licence, Copyright Simon Tatham and contributors,',
    'https://www.chiark.greenend.org.uk/~sgtatham/putty/).',
    ''
  )
} else {
  out.push('(VcXsrv was not in vendor/vcxsrv when this file was made.)', 'Source: https://sourceforge.net/projects/vcxsrv/', '')
}

fs.writeFileSync(path.join(root, 'THIRD-PARTY-LICENSES.txt'), out.join('\n').replace(/\n/g, '\r\n'))
console.log(`THIRD-PARTY-LICENSES.txt: ${packages.length} packages`)
