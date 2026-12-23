// Builds vendor/ptyhost/ptyhost.exe, the helper that runs local shells (cmd, PowerShell, Git Bash, WSL) in a
// Windows pseudo-console for local terminal tabs. Same approach as build-rdphost.cjs: the C# compiler that ships
// with Windows (.NET Framework 4), so nothing has to be installed and no native Node module is needed.
// Runs before `npm run dev`, the tests and packaging; it rebuilds only when the source is newer than the exe.
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const src = path.join(root, 'native', 'ptyhost', 'ptyhost.cs')
const outDir = path.join(root, 'vendor', 'ptyhost')
const exe = path.join(outDir, 'ptyhost.exe')

if (process.platform !== 'win32') {
  console.log('ptyhost: skipped (local terminals are Windows-only)')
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
  console.error('Cannot build ptyhost.exe: the .NET Framework 4 C# compiler (csc.exe) was not found under ' + windir)
  process.exit(1)
}

fs.mkdirSync(outDir, { recursive: true })
// winexe: no console window of its own; the pipes it is started with are its stdin and stdout.
const r = spawnSync(csc, ['/nologo', '/target:winexe', '/platform:anycpu', '/optimize+', '/r:System.dll', `/out:${exe}`, src], { stdio: 'inherit' })
if (r.status !== 0) {
  console.error('ptyhost.exe failed to build.')
  process.exit(r.status ?? 1)
}
console.log(`Built ${path.relative(root, exe)}`)
