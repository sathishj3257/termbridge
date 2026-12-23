// Writes winzips\TermBridge-<ver>-README.txt from a CHANGELOG.md section, for the versions given.
const fs = require('node:fs')
const path = require('node:path')
const [changelog, outDir, ...versions] = process.argv.slice(2)
const text = fs.readFileSync(changelog, 'utf8')
const sections = text.split(/^## /m).slice(1)
for (const v of versions) {
  const s = sections.find((x) => x.startsWith(v + ' '))
  if (!s) { console.error('no section for ' + v); process.exitCode = 1; continue }
  const [head, ...body] = s.trimEnd().split('\n')
  const plain = body.join('\n').replace(/\*\*/g, '').replace(/`/g, '').trim()
  const title = `TermBridge ${head}`
  const out = `${title}\r\n${'='.repeat(title.length)}\r\n\r\n${plain.replace(/\r?\n/g, '\r\n')}\r\n`
  const file = path.join(outDir, `TermBridge-${v}-README.txt`)
  fs.writeFileSync(file, out)
  console.log('wrote ' + file)
}
