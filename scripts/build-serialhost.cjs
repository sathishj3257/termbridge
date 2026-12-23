// Builds vendor/serialhost/serialhost.exe, the helper that opens COM ports for serial tabs and lists the ports of this PC.
// Same approach as build-ptyhost.cjs: the C# compiler that ships with Windows (.NET Framework 4), so nothing has to be installed
// and no native Node module is needed (System.IO.Ports and System.Management are part of the framework).
// Runs before `npm run dev`, the tests and packaging; it rebuilds only when the source is newer than the exe.
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const src = path.join(root, 'native', 'serialhost', 'serialhost.cs')
const outDir = path.join(root, 'vendor', 'serialhost')
const exe = path.join(outDir, 'serialhost.exe')

if (process.platform !== 'win32') {
  console.log('serialhost: skipped (COM port tabs are Windows-only)')
  process.exit(0)
}
if (!process.argv.includes('--force') && fs.existsSync(exe) && fs.statSync(exe).mtimeMs >= fs.statSync(src).mtimeMs) {
  process.exit(0)
}

const windir = process.env['WINDIR'] || 'C:\Windows'
const csc = ['Framework64', 'Framework']
  .map((dir) => path.join(windir, 'Microsoft.NET', dir, 'v4.0.30319', 'csc.exe'))
  .find((p) => fs.existsSync(p))
if (!csc) {
  console.error('Cannot build serialhost.exe: the .NET Framework 4 C# compiler (csc.exe) was not found under ' + windir)
  process.exit(1)
}

fs.mkdirSync(outDir, { recursive: true })
// winexe: no console window of its own; the pipes it is started with are its stdin and stdout.
const r = spawnSync(csc, ['/nologo', '/target:winexe', '/platform:anycpu', '/optimize+', '/r:System.dll', '/r:System.Management.dll', `/out:${exe}`, src], { stdio: 'inherit' })
if (r.status !== 0) {
  console.error('serialhost.exe failed to build.')
  process.exit(r.status ?? 1)
}
console.log(`Built ${path.relative(root, exe)}`)
