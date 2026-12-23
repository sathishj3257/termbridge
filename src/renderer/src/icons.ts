import type { HostInfo } from '../../shared/types'

const SVG = 'http://www.w3.org/2000/svg'

/** A small line icon; `paths` holds one or more path strings separated by "|". */
export function icon(paths: string, cls = '', size = 14): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg')
  const attrs: Record<string, string> = {
    viewBox: '0 0 16 16',
    width: String(size),
    height: String(size),
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.4',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true'
  }
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v)
  if (cls) svg.setAttribute('class', cls)
  for (const d of paths.split('|')) {
    const p = document.createElementNS(SVG, 'path')
    p.setAttribute('d', d)
    svg.append(p)
  }
  return svg
}

export const ICON_CHEVRON = 'M6 3.5 10.5 8 6 12.5'
export const ICON_FOLDER = 'M1.8 4.2c0-.6.4-1 1-1h3l1.4 1.6h6c.6 0 1 .4 1 1v6c0 .6-.4 1-1 1H2.8c-.6 0-1-.4-1-1z'
export const ICON_TERMINAL = 'M1.8 3.2h12.4v9.6H1.8z|M4.2 6.2 6.4 8 4.2 9.8|M8 10h3.4'
export const ICON_DESKTOP = 'M1.8 2.8h12.4v8.2H1.8z|M5.6 13.4h4.8|M8 11v2.4'

/** The icons a saved connection can wear. Each stays inside the 16x16 box with a small margin. */
export const ICONS: Record<string, { label: string; paths: string }> = {
  terminal: { label: 'Terminal', paths: ICON_TERMINAL },
  desktop: { label: 'Desktop', paths: ICON_DESKTOP },
  windows: {
    label: 'Windows',
    paths: 'M2 3.2l5.2-.7v4.6H2z|M8.8 2.3 14 1.6v5.5H8.8z|M2 8.9h5.2v4.6L2 12.8z|M8.8 8.9H14v5.5l-5.2-.7z'
  },
  // A gear: a recognisable penguin does not survive at 14px.
  linux: {
    label: 'Linux',
    paths:
      'M8 5.6a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 0 0 0-4.8z|M8 1.8v2|M8 12.2v2|M1.8 8h2|M12.2 8h2|M3.6 3.6l1.4 1.4|M11 11l1.4 1.4|M12.4 3.6 11 5|M5 11l-1.4 1.4'
  },
  server: {
    label: 'Server',
    paths: 'M2 2.5h12v4.2H2z|M2 9.3h12v4.2H2z|M4.6 4.6h.01|M4.6 11.4h.01|M8 4.6h4|M8 11.4h4'
  },
  database: {
    label: 'Database',
    paths: 'M2.8 4c0-1.1 2.3-2 5.2-2s5.2.9 5.2 2-2.3 2-5.2 2-5.2-.9-5.2-2z|M2.8 4v8c0 1.1 2.3 2 5.2 2s5.2-.9 5.2-2V4|M2.8 8c0 1.1 2.3 2 5.2 2s5.2-.9 5.2-2'
  },
  cloud: { label: 'Cloud', paths: 'M4.6 12.8a3 3 0 0 1-.4-5.97 4 4 0 0 1 7.6-.5A3.2 3.2 0 0 1 11.6 12.8z' },
  network: {
    label: 'Network',
    paths:
      'M8 1.8a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 0 0 0-3.4z|M3.5 10.8a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 0 0 0-3.4z|M12.5 10.8a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 0 0 0-3.4z|M8 5.2v3H3.5v2.6|M8 8.2h4.5v2.6'
  },
  router: { label: 'Router', paths: 'M2 9h12v4.5H2z|M4.5 9 3.2 3|M11.5 9 12.8 3|M5 11.3h.01|M7.6 11.3h.01' },
  chip: {
    label: 'Embedded',
    paths: 'M4.5 4.5h7v7h-7z|M6.5 2v2.5|M9.5 2v2.5|M6.5 11.5V14|M9.5 11.5V14|M2 6.5h2.5|M2 9.5h2.5|M11.5 6.5H14|M11.5 9.5H14'
  },
  container: { label: 'Container', paths: 'M8 1.8 13.8 4.9v6.2L8 14.2 2.2 11.1V4.9z|M2.2 4.9 8 8l5.8-3.1|M8 8v6.2' },
  globe: {
    label: 'Web',
    paths: 'M8 1.8a6.2 6.2 0 1 0 0 12.4A6.2 6.2 0 0 0 8 1.8z|M1.8 8h12.4|M8 1.8c1.8 1.7 2.6 3.8 2.6 6.2S9.8 12.5 8 14.2C6.2 12.5 5.4 10.4 5.4 8S6.2 3.5 8 1.8z'
  },
  lock: { label: 'Secure', paths: 'M3.5 7.2h9v6.6h-9z|M5.5 7.2V5a2.5 2.5 0 0 1 5 0v2.2|M8 9.6v1.6' },
  home: { label: 'Home', paths: 'M1.8 7.6 8 2l6.2 5.6|M3.4 6.6v7.2h9.2V6.6|M6.6 13.8V9.6h2.8v4.2' },
  star: { label: 'Favourite', paths: 'M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.5l-3.8 2.1.7-4.3-3.1-3 4.3-.6z' },
  code: { label: 'Code', paths: 'M5.4 4.4 1.8 8l3.6 3.6|M10.6 4.4 14.2 8l-3.6 3.6|M9.2 2.8 6.8 13.2' }
}

/** The colours a saved connection can wear, picked to read well on the dark chrome. Keep in step with COLOR_IDS in the main process's store.ts. */
export const COLORS: Record<string, { label: string; value: string }> = {
  red: { label: 'Red', value: '#f07070' },
  orange: { label: 'Orange', value: '#f0a050' },
  yellow: { label: 'Yellow', value: '#e8cc5a' },
  green: { label: 'Green', value: '#62c87e' },
  teal: { label: 'Teal', value: '#4fc4c4' },
  blue: { label: 'Blue', value: '#5ea2f2' },
  purple: { label: 'Purple', value: '#a98af2' },
  pink: { label: 'Pink', value: '#e682bf' }
}

/** The CSS colour of a host's chosen colour id, or undefined when it has none (or an unknown one). */
export function colorValue(id: string | undefined): string | undefined {
  return id ? COLORS[id]?.value : undefined
}

/** The icon id a type uses when none is chosen. */
export function defaultIconId(protocol: string | undefined): string {
  return protocol === 'rdp' ? 'windows' : protocol === 'vnc' ? 'desktop' : 'terminal'
}

/** The icon id to show for a host: the chosen one, or the default for its type. */
export function iconFor(h: Pick<HostInfo, 'icon' | 'protocol'>): string {
  return h.icon && ICONS[h.icon] ? h.icon : defaultIconId(h.protocol)
}

/** The icon element for a host, tagged with its id (data-icon) so it can be told apart. */
export function hostIcon(h: Pick<HostInfo, 'icon' | 'protocol' | 'color'>, cls = ''): SVGSVGElement {
  const id = iconFor(h)
  const svg = icon(ICONS[id]!.paths, cls)
  svg.dataset['icon'] = id
  const color = colorValue(h.color)
  if (color) svg.style.color = color
  return svg
}
