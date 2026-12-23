// Runs before packaging. The installer must carry its own X server (VcXsrv), but that copy
// lives in vendor/, which is not in git. Without this check a build from a fresh clone
// succeeds and then shows "X server (VcXsrv) not found" on every PC it is installed on.
const fs = require('node:fs')
const path = require('node:path')

const dest = path.join(__dirname, '..', 'vendor', 'vcxsrv')
if (fs.existsSync(path.join(dest, 'vcxsrv.exe'))) process.exit(0)

const installed = [process.env['ProgramFiles'], process.env['ProgramFiles(x86)']]
  .filter(Boolean)
  .map((dir) => path.join(dir, 'VcXsrv'))
  .find((dir) => fs.existsSync(path.join(dir, 'vcxsrv.exe')))

if (!installed) {
  console.error(
    [
      '',
      'Cannot build the installer: no X server to bundle.',
      'vendor/vcxsrv is missing and VcXsrv is not installed on this PC.',
      'Install it once, then build again:',
      '  winget install --id marha.VcXsrv --source winget',
      ''
    ].join('\n')
  )
  process.exit(1)
}

console.log(`Copying VcXsrv from ${installed} to vendor/vcxsrv`)
fs.cpSync(installed, dest, { recursive: true })
