// A small, strict XML reader for files from outside (the mRemoteNG importer). Pure: no Electron, no disk, no dependency.
// It reads elements, attributes and text, the five built-in entities and numeric character references, and skips comments,
// processing instructions and CDATA markers. There is NO DTD support at all: a DOCTYPE (or any other "<!" declaration) is refused,
// so there are no custom or external entities and nothing expands. Size, depth and element count are capped; scanning is linear.

export interface XmlElement {
  /** The tag name as written, prefix included ("mrng:Connections"). */
  name: string
  attrs: Map<string, string>
  children: XmlElement[]
  /** The element's own text (not that of its children). */
  text: string
}

export type XmlProblem = 'dtd' | 'malformed' | 'too deep' | 'too large'

export class XmlError extends Error {
  readonly problem: XmlProblem
  constructor(problem: XmlProblem) {
    // Fixed words only: never a piece of the file.
    super(`XML: ${problem}`)
    this.problem = problem
  }
}

export const XML_MAX_DEPTH = 100
export const XML_MAX_ELEMENTS = 100_000
const MAX_ATTRIBUTES = 500

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }

function unescape(text: string): string {
  if (!text.includes('&')) return text
  const parts = text.split('&')
  let out = parts[0]!
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i]!
    const end = part.indexOf(';')
    if (end < 1 || end > 10) throw new XmlError('malformed')
    const name = part.slice(0, end)
    let value: string
    const num = /^#(?:x([0-9a-fA-F]{1,6})|([0-9]{1,7}))$/.exec(name)
    if (num) {
      const code = num[1] ? parseInt(num[1], 16) : parseInt(num[2]!, 10)
      if (code > 0x10ffff) throw new XmlError('malformed')
      value = String.fromCodePoint(code)
    } else if (Object.hasOwn(ENTITIES, name)) value = ENTITIES[name]!
    else throw new XmlError('malformed')
    out += value + part.slice(end + 1)
  }
  return out
}

/** The document's root element. Throws XmlError. */
export function parseXml(source: string): XmlElement {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source
  const open = /<([^\s"'<>/=!?]{1,200})/y
  const attribute = /\s+([^\s"'<>/=]{1,200})\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y
  const openEnd = /\s*(\/?)>/y
  const close = /<\/([^\s"'<>/=]{1,200})\s*>/y
  const stack: XmlElement[] = []
  let root: XmlElement | undefined
  let count = 0
  let at = 0

  const skipPast = (marker: string, from: number): number => {
    const end = text.indexOf(marker, from)
    if (end < 0) throw new XmlError('malformed')
    return end + marker.length
  }
  const addText = (raw: string): void => {
    const top = stack[stack.length - 1]
    if (top) top.text += raw
    else if (raw.trim()) throw new XmlError('malformed')
  }

  while (at < text.length) {
    const lt = text.indexOf('<', at)
    if (lt < 0) {
      addText(unescape(text.slice(at)))
      break
    }
    if (lt > at) addText(unescape(text.slice(at, lt)))
    at = lt
    if (text.startsWith('<!--', at)) at = skipPast('-->', at + 4)
    else if (text.startsWith('<![CDATA[', at)) {
      const end = skipPast(']]>', at + 9)
      addText(text.slice(at + 9, end - 3))
      at = end
    } else if (text.startsWith('<!', at)) throw new XmlError('dtd')
    else if (text.startsWith('<?', at)) at = skipPast('?>', at + 2)
    else if (text.startsWith('</', at)) {
      close.lastIndex = at
      const m = close.exec(text)
      const top = stack.pop()
      if (!m || !top || top.name !== m[1]) throw new XmlError('malformed')
      at = close.lastIndex
    } else {
      open.lastIndex = at
      const m = open.exec(text)
      if (!m) throw new XmlError('malformed')
      const element: XmlElement = { name: m[1]!, attrs: new Map(), children: [], text: '' }
      at = open.lastIndex
      for (;;) {
        attribute.lastIndex = at
        const a = attribute.exec(text)
        if (!a) break
        if (element.attrs.size >= MAX_ATTRIBUTES || element.attrs.has(a[1]!)) throw new XmlError('malformed')
        element.attrs.set(a[1]!, unescape(a[2] ?? a[3] ?? ''))
        at = attribute.lastIndex
      }
      openEnd.lastIndex = at
      const end = openEnd.exec(text)
      if (!end) throw new XmlError('malformed')
      at = openEnd.lastIndex
      if (++count > XML_MAX_ELEMENTS) throw new XmlError('too large')
      const parent = stack[stack.length - 1]
      if (parent) parent.children.push(element)
      else if (root) throw new XmlError('malformed')
      else root = element
      if (!end[1]) {
        if (stack.length >= XML_MAX_DEPTH) throw new XmlError('too deep')
        stack.push(element)
      }
    }
  }
  if (!root || stack.length) throw new XmlError('malformed')
  return root
}
