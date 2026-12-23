import fs from 'node:fs'
import path from 'node:path'
import { decodeMobaFile } from '../shared/moba'

const MAX_BYTES = 32 * 1024 * 1024

/** Where an installed MobaXterm keeps its settings: %APPDATA%\MobaXterm and <Documents>\MobaXterm (also the profile's Documents). Only files that exist. */
export function installedMobaFiles(appData: string, documents: string[]): string[] {
  const all = [path.join(appData, 'MobaXterm', 'MobaXterm.ini'), ...documents.map((d) => path.join(d, 'MobaXterm', 'MobaXterm.ini'))]
  const seen = new Set<string>()
  const found: string[] = []
  for (const file of all) {
    const key = path.resolve(file).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    try {
      if (fs.statSync(file).isFile()) found.push(file)
    } catch {
      // Not there.
    }
  }
  return found
}

/** The text of a settings or exported-sessions file (UTF-8 or Windows ANSI). Throws when it cannot be read or is far too big. */
export function readMobaText(file: string): string {
  const stat = fs.statSync(file)
  if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('not a settings file')
  return decodeMobaFile(fs.readFileSync(file))
}
