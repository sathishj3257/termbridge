// Checks which local ports a clicked link makes TermBridge forward. Run: node scripts/links-test.mts
import { loopbackPorts } from '../src/renderer/src/links.ts'

const cases: [string, string, number[]][] = [
  ['encoded redirect_uri', 'https://auth.example.com/authorize?client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A38455%2Fcallback&state=1', [38455]],
  ['127.0.0.1 in parameter', 'https://a.example/auth?redirect_url=http%3A%2F%2F127.0.0.1%3A4000%2Fcb', [4000]],
  ['[::1] in parameter', 'https://a.example/auth?callback=http%3A%2F%2F%5B%3A%3A1%5D%3A5123%2Fcb', [5123]],
  ['direct localhost URL', 'http://localhost:8080/callback?code=abc', [8080]],
  ['direct 127.0.0.1 https', 'https://127.0.0.1:8443/', [8443]],
  ['direct [::1]', 'http://[::1]:3000/', [3000]],
  ['direct without port', 'http://localhost/callback', []],
  ['parameter without port', 'https://a.example/?return_to=http%3A%2F%2Flocalhost%2Fx', []],
  ['low port ignored', 'https://a.example/?redirect_uri=http%3A%2F%2Flocalhost%3A80%2Fcb', []],
  ['port 1023 ignored, 1024 kept', 'https://a.example/?a=http%3A%2F%2Flocalhost%3A1023&b=http%3A%2F%2Flocalhost%3A1024', [1024]],
  ['port above 65535 ignored', 'https://a.example/?a=http%3A%2F%2Flocalhost%3A70000', []],
  ['non-loopback ignored', 'https://a.example/?redirect_uri=https%3A%2F%2Fexample.com%3A9000%2Fcb', []],
  ['look-alike host ignored', 'https://a.example/?redirect_uri=http%3A%2F%2Flocalhost.evil.com%3A9000%2Fcb', []],
  ['non-http scheme ignored', 'https://a.example/?redirect_uri=ftp%3A%2F%2Flocalhost%3A9000', []],
  ['malformed URL', 'not a url at all', []],
  ['empty string', '', []],
  ['malformed escapes', 'https://a.example/?x=%E0%A4%A&y=http%3A%2F%2Flocalhost%3A9001', [9001]],
  ['duplicates collapse', 'http://localhost:7000/?redirect_uri=http%3A%2F%2Flocalhost%3A7000%2F&callback=http%3A%2F%2F127.0.0.1%3A7000', [7000]],
  ['two different ports', 'https://a.example/?a=http%3A%2F%2Flocalhost%3A7001&b=http%3A%2F%2Flocalhost%3A7002', [7001, 7002]],
  ['fragment query', 'https://a.example/cb#state=1&redirect_uri=http%3A%2F%2Flocalhost%3A6100%2Fcb', [6100]],
  ['fragment route with query', 'https://a.example/#/login?redirect=http%3A%2F%2Flocalhost%3A6200', [6200]],
  ['fragment without query', 'https://a.example/#section', []],
  ['one level of nesting only', 'https://a.example/?u=https%3A%2F%2Fb.example%2F%3Fr%3Dhttp%253A%252F%252Flocalhost%253A6300', []]
]

let failed = 0
for (const [name, url, want] of cases) {
  const got = loopbackPorts(url)
  const ok = got.length === want.length && want.every((p, i) => got[i] === p)
  if (!ok) {
    failed++
    console.log(`FAIL ${name}: wanted ${JSON.stringify(want)}, got ${JSON.stringify(got)}`)
  }
}
console.log(failed === 0 ? 'LINKS PASS' : 'LINKS FAIL')
process.exit(failed === 0 ? 0 : 1)
