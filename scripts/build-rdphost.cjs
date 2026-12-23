// Builds vendor/rdphost/rdphost.exe, the helper that shows RDP sessions inside the window.
// Uses the C# compiler that ships with Windows (.NET Framework 4), so nothing has to be
// installed. Runs before `npm run dev`, the tests and packaging; it rebuilds only when the
// source is newer than the exe. `npm run vendor:rdp` (--force) rebuilds regardless.
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const src = path.join(root, 'native', 'rdphost', 'rdphost.cs')
const outDir = path.join(root, 'vendor', 'rdphost')
const exe = path.join(outDir, 'rdphost.exe')

if (process.platform !== 'win32') {
  console.log('rdphost: skipped (RDP tabs are Windows-only)')
  process.exit(0)
}
if (!process.argv.includes('--force') && fs.existsSync(exe) && fs.statSync(exe).mtimeMs >= fs.statSync(src).mtimeMs) {
  process.exit(0)
}

const windir = process.env['WINDIR'] || 'C:\\Windows'
const csc = ['Framework64', 'Framework']
  .map((dir) => path.join(windir, 'Microsoft.NET', dir, 'v4.0.30319', 'csc.exe'))
  .find((p) => fs.existsSync(p))
if (!csc) {
  console.error('Cannot build rdphost.exe: the .NET Framework 4 C# compiler (csc.exe) was not found under ' + windir)
  process.exit(1)
}

fs.mkdirSync(outDir, { recursive: true })
const r = spawnSync(
  csc,
  [
    '/nologo',
    '/target:winexe',
    '/platform:anycpu',
    '/optimize+',
    '/r:System.dll',
    '/r:System.Core.dll',
    '/r:System.Drawing.dll',
    '/r:System.Windows.Forms.dll',
    '/r:System.Web.Extensions.dll',
    '/r:Microsoft.CSharp.dll',
    `/out:${exe}`,
    src
  ],
  { stdio: 'inherit' }
)
if (r.status !== 0) {
  console.error('rdphost.exe failed to build.')
  process.exit(r.status ?? 1)
}
console.log(`Built ${path.relative(root, exe)}`)
