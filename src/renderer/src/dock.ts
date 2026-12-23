/**
 * The moving parts of a dockable panel (the host list, a tab's file panel): a grip that is dragged to the left or right drop zone
 * or anywhere else, the resize grip of a floating panel, and the "Dock left / Dock right / Float" menu. It only reports what the
 * user did; main.ts keeps the settings and paints the panels.
 */
import { clampFloatRect, dropZoneAt, dropZoneWidth, FLOAT_MIN_HEIGHT, FLOAT_MIN_WIDTH, type DockSide, type FloatRect } from '../../shared/dock'
import type { MenuItem } from './menu'

/** The pointer must move this far from where it went down before a press on the grip is a drag (a plain click on the grip does nothing). */
const DRAG_START = 5

export interface GripHandlers {
  /** The area whose left and right edges get the drop zones (the window for the host list, the tab's pane for its file panel). */
  area(): DOMRect
  /** Where the panel floats now (its saved rectangle): the size a dragged panel is shown with. */
  floatRect(): FloatRect
  /** Whether the panel is floating now: then it follows the pointer itself while it is dragged. */
  floating(): boolean
  /** A floating panel is being dragged to `rect` (not saved yet). */
  preview(rect: FloatRect): void
  /** The drag was cancelled (Esc, or the pointer was lost): put a previewed panel back. */
  restore(): void
  /** Let go over a drop zone: dock there. */
  dock(side: 'left' | 'right'): void
  /** Let go anywhere else: float at this rectangle. */
  float(rect: FloatRect): void
  /** The drag is over, however it ended: the place to give the keyboard back. */
  end(): void
}

const win = (): { w: number; h: number } => ({ w: window.innerWidth, h: window.innerHeight })

function cssRect(el: HTMLElement, r: { left: number; top: number; width: number; height: number }): void {
  el.style.left = `${Math.round(r.left)}px`
  el.style.top = `${Math.round(r.top)}px`
  el.style.width = `${Math.round(r.width)}px`
  el.style.height = `${Math.round(r.height)}px`
}

/**
 * Makes `grip` start a panel drag. While dragging, `body` has the classes `dragging` and `dragging-panel` (a remote desktop's
 * native window steps aside), the two drop zones show, and a dashed outline follows the pointer. Esc cancels.
 * A press on a button inside the grip is left alone.
 */
export function attachGrip(grip: HTMLElement, h: GripHandlers): void {
  let down: { x: number; y: number; id: number } | null = null
  let dragging = false
  let zones: HTMLElement | null = null
  let zoneEls: { left: HTMLElement; right: HTMLElement } | null = null
  let ghost: HTMLElement | null = null
  let offset = { x: 20, y: 12 }
  let side: 'left' | 'right' | null = null

  const rectAt = (x: number, y: number): FloatRect => {
    const f = h.floatRect()
    const { w, h: hh } = win()
    return clampFloatRect({ x: x - offset.x, y: y - offset.y, width: f.width, height: f.height }, w, hh)
  }

  const showZones = (): void => {
    const a = h.area()
    const zw = dropZoneWidth(a.width)
    zones = document.createElement('div')
    zones.className = 'dock-zones'
    const mk = (cls: 'left' | 'right', text: string): HTMLElement => {
      const z = document.createElement('div')
      z.className = `dock-zone ${cls}`
      z.textContent = text
      z.style.top = `${Math.round(a.top)}px`
      z.style.height = `${Math.round(a.height)}px`
      z.style.width = `${zw}px`
      z.style.left = `${Math.round(cls === 'left' ? a.left : a.right - zw)}px`
      return z
    }
    zoneEls = { left: mk('left', 'Dock left'), right: mk('right', 'Dock right') }
    zones.append(zoneEls.left, zoneEls.right)
    ghost = document.createElement('div')
    ghost.className = 'dock-ghost'
    ghost.hidden = h.floating()
    zones.append(ghost)
    document.body.append(zones)
  }

  const cleanup = (): void => {
    document.removeEventListener('keydown', onKey, true)
    zones?.remove()
    zones = zoneEls = ghost = null
    side = null
    dragging = false
    document.body.classList.remove('dragging', 'dragging-panel')
    grip.classList.remove('drag')
  }

  const onKey = (ev: KeyboardEvent): void => {
    if (!dragging) return
    // The keyboard belongs to the drag while it lasts.
    ev.preventDefault()
    ev.stopPropagation()
    if (ev.key !== 'Escape') return
    cancel()
  }

  /** Drag over without a drop: whatever was previewed goes back. */
  const cancel = (): void => {
    const was = dragging
    cleanup()
    // The press is still down until the pointer goes up; moves after this do nothing.
    if (down) down = { ...down, id: -1 }
    if (was) {
      h.restore()
      h.end()
    }
  }

  const move = (x: number, y: number): void => {
    const a = h.area()
    side = y >= a.top && y <= a.bottom ? dropZoneAt(x, a.left, a.width) : null
    zoneEls?.left.classList.toggle('hot', side === 'left')
    zoneEls?.right.classList.toggle('hot', side === 'right')
    const r = rectAt(x, y)
    if (h.floating()) h.preview(r)
    else if (ghost) {
      ghost.hidden = side !== null
      cssRect(ghost, { left: r.x, top: r.y, width: r.width, height: r.height })
    }
  }

  grip.addEventListener('mousedown', (ev) => {
    if ((ev.target as Element).closest('button')) return
    // Not a focus change and not a text selection: the terminal keeps the keyboard.
    ev.preventDefault()
  })
  grip.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || (ev.target as Element).closest('button')) return
    down = { x: ev.clientX, y: ev.clientY, id: ev.pointerId }
    try {
      grip.setPointerCapture(ev.pointerId)
    } catch {
      // The pointer is already gone: the press simply ends at the next event.
    }
  })
  grip.addEventListener('pointermove', (ev) => {
    if (!down || down.id !== ev.pointerId) return
    if (!dragging) {
      if (Math.hypot(ev.clientX - down.x, ev.clientY - down.y) < DRAG_START) return
      dragging = true
      const own = grip.closest<HTMLElement>('#sidebar, .files') ?? grip
      const pr = own.getBoundingClientRect()
      const f = h.floatRect()
      // Keeps the grabbed spot of the grip under the pointer, within the size the panel will float at.
      offset = { x: Math.min(Math.max(down.x - pr.left, 12), Math.max(12, f.width - 12)), y: Math.min(Math.max(down.y - pr.top, 8), 40) }
      document.body.classList.add('dragging', 'dragging-panel')
      grip.classList.add('drag')
      showZones()
      document.addEventListener('keydown', onKey, true)
    }
    move(ev.clientX, ev.clientY)
  })
  const up = (ev: PointerEvent): void => {
    if (!down || down.id !== ev.pointerId) {
      down = null
      return
    }
    const wasDragging = dragging
    down = null
    if (!wasDragging) return
    const target = side
    const r = rectAt(ev.clientX, ev.clientY)
    cleanup()
    if (target) h.dock(target)
    else h.float(r)
    h.end()
  }
  grip.addEventListener('pointerup', up)
  grip.addEventListener('pointercancel', () => {
    if (down && dragging) cancel()
    down = null
  })
  grip.addEventListener('lostpointercapture', () => {
    // Lost without a pointer-up (the window lost the mouse): the drag is cancelled, not dropped.
    if (down && dragging) cancel()
    down = null
  })
}

export interface ResizeHandlers {
  /** The panel's rectangle now. */
  rect(): FloatRect
  preview(rect: FloatRect): void
  /** The resize ended: save this rectangle. */
  commit(rect: FloatRect): void
  end(): void
}

/** The grip at the bottom-right corner of a floating panel; dragging it changes the panel's size (never past the window, never under the minimum). */
export function makeResizeGrip(h: ResizeHandlers): HTMLElement {
  const el = document.createElement('div')
  el.className = 'float-resize'
  el.title = 'Drag to resize'
  el.setAttribute('role', 'separator')
  el.setAttribute('aria-label', 'Resize the floating panel')
  let start: { x: number; y: number; rect: FloatRect } | null = null
  let current: FloatRect | null = null
  const finish = (save: boolean): void => {
    if (!start) return
    const r = current
    start = current = null
    el.classList.remove('drag')
    document.body.classList.remove('dragging', 'dragging-panel', 'dragging-resize')
    if (save && r) h.commit(r)
    h.end()
  }
  el.addEventListener('mousedown', (ev) => ev.preventDefault())
  el.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return
    ev.preventDefault()
    start = { x: ev.clientX, y: ev.clientY, rect: h.rect() }
    current = start.rect
    try {
      el.setPointerCapture(ev.pointerId)
    } catch {
      // The pointer is already gone.
    }
    el.classList.add('drag')
    document.body.classList.add('dragging', 'dragging-panel', 'dragging-resize')
  })
  el.addEventListener('pointermove', (ev) => {
    if (!start) return
    const { w, h: hh } = win()
    const r = start.rect
    // The size follows the pointer by the same distance it moved; the position stays (the window edge stops it).
    // The window edge stops the size; the top left corner stays where it was.
    const width = Math.min(Math.max(r.width + (ev.clientX - start.x), FLOAT_MIN_WIDTH), Math.max(FLOAT_MIN_WIDTH, w - r.x))
    const height = Math.min(Math.max(r.height + (ev.clientY - start.y), FLOAT_MIN_HEIGHT), Math.max(FLOAT_MIN_HEIGHT, hh - r.y))
    current = { x: r.x, y: r.y, width: Math.round(width), height: Math.round(height) }
    h.preview(current)
  })
  el.addEventListener('pointerup', () => finish(true))
  el.addEventListener('pointercancel', () => finish(false))
  el.addEventListener('lostpointercapture', () => finish(false))
  return el
}

/** The "Dock left / Dock right / Float" entries, with a tick on where the panel is now. */
export function dockMenuItems(side: DockSide, set: (to: DockSide) => void): MenuItem[] {
  return [
    { label: 'Dock left', checked: side === 'left', action: () => set('left') },
    { label: 'Dock right', checked: side === 'right', action: () => set('right') },
    { label: 'Float', checked: side === 'float', action: () => set('float') }
  ]
}

/** A small button with three dots that opens the dock menu of a panel. */
export function makeDockButton(label: string, open: (x: number, y: number) => void): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'tool dock-btn'
  b.title = `${label}: dock left, dock right or float`
  b.setAttribute('aria-label', label)
  b.textContent = '⋮'
  b.addEventListener('click', () => {
    const r = b.getBoundingClientRect()
    open(r.left, r.bottom + 2)
  })
  return b
}

/** Puts the panel's rectangle in its style (floating); with null it goes back to the stylesheet's size (and its place in the stack). */
export function setFloatStyle(el: HTMLElement, r: FloatRect | null): void {
  for (const p of ['left', 'top', 'width', 'height'] as const) el.style.removeProperty(p)
  if (r) cssRect(el, { left: r.x, top: r.y, width: r.width, height: r.height })
  else el.style.removeProperty('z-index')
}

let raised: HTMLElement | null = null

/** Two floating panels can overlap: a press anywhere on one brings it above the other (still under menus and dialogs). */
export function raiseOnPress(el: HTMLElement, floating: () => boolean): void {
  el.addEventListener(
    'pointerdown',
    () => {
      if (!floating() || raised === el) return
      raised?.style.removeProperty('z-index')
      el.style.zIndex = '45'
      raised = el
    },
    true
  )
}
