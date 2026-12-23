/**
 * Dragging a tab (from the tab bar) or a pane's handle onto a pane of the split view. While the pointer is down and moving, an overlay names every pane
 * and lights the one under the pointer; in a single pane the four edges are the drop zones (a tab let go there splits the pane). It only reports where
 * the user let go: main.ts decides what that does. Esc cancels, and so does letting go anywhere that is no pane (the tab bar, the host list...).
 */
import { cellAt, edgeZoneAt, type Box, type Edge } from '../../shared/pane-place'

/** The pointer must move this far from where it went down before a press is a drag (a plain click on a tab still activates it). */
const DRAG_START = 5

export type DropTarget = { kind: 'cell'; cell: number } | { kind: 'edge'; edge: Edge }

export interface PaneArea {
  box: Box
  /** The pane's name ("Bottom left"). */
  name: string
  /** Whether a tab is shown there: an empty pane is named but cannot be dropped on. */
  filled: boolean
}

export interface PaneDragHandlers {
  /** The panes of the layout in reading order; in a single pane just that one (its edges are the drop zones). */
  areas(): PaneArea[]
  /** The layout is a single pane: the edges are the drop zones. */
  single(): boolean
  /** The text next to the pointer (the tab's title). */
  label(): string
  /** What letting go over this pane would do, in words ("Show here", "Swap with Top right"); empty = nothing. */
  describeCell(cell: number): string
  /** What letting go over this edge of a single pane would do ("Split: tab on the left"); empty = nothing. */
  describeEdge(edge: Edge): string
  /** The drag really started (the pointer moved far enough): undo what the press itself did. */
  begin(): void
  /** Let go over a pane or an edge. */
  drop(target: DropTarget): void
  /** The drag is over however it ended: the place to give the keyboard back. */
  end(): void
}

const EDGES: Edge[] = ['left', 'right', 'top', 'bottom']
const EDGE_NAME: Record<Edge, string> = { left: 'Left', right: 'Right', top: 'Top', bottom: 'Bottom' }

function place(el: HTMLElement, b: Box): void {
  el.style.left = `${Math.round(b.left)}px`
  el.style.top = `${Math.round(b.top)}px`
  el.style.width = `${Math.round(b.width)}px`
  el.style.height = `${Math.round(b.height)}px`
}

/** The strip along one edge of `b` (the drop zone), and the half of `b` a tab dropped there would get (what the zone shows when lit). */
function edgeBoxes(b: Box, edge: Edge): { zone: Box; half: Box } {
  const w = b.width / 2
  const h = b.height / 2
  const qw = b.width * 0.25
  const qh = b.height * 0.25
  switch (edge) {
    case 'left':
      return { zone: { left: b.left, top: b.top, width: qw, height: b.height }, half: { left: b.left, top: b.top, width: w, height: b.height } }
    case 'right':
      return { zone: { left: b.left + b.width - qw, top: b.top, width: qw, height: b.height }, half: { left: b.left + w, top: b.top, width: w, height: b.height } }
    case 'top':
      return { zone: { left: b.left, top: b.top, width: b.width, height: qh }, half: { left: b.left, top: b.top, width: b.width, height: h } }
    default:
      return { zone: { left: b.left, top: b.top + b.height - qh, width: b.width, height: qh }, half: { left: b.left, top: b.top + h, width: b.width, height: h } }
  }
}

/**
 * Makes `source` start a pane drag. While dragging, `body` has the classes `dragging` and `dragging-pane` (a remote desktop's native window steps aside,
 * so the pointer events keep coming to the page). A press on a button inside `source` is left alone.
 */
export function attachPaneDrag(source: HTMLElement, h: PaneDragHandlers): void {
  let down: { x: number; y: number; id: number } | null = null
  let dragging = false
  let layer: HTMLElement | null = null
  let chip: HTMLElement | null = null
  let cellEls: { el: HTMLElement; what: HTMLElement }[] = []
  let edgeEls: Partial<Record<Edge, { el: HTMLElement; what: HTMLElement; half: Box }>> = {}
  let target: DropTarget | null = null

  const show = (): void => {
    layer = document.createElement('div')
    layer.className = 'pane-drop-layer'
    const areas = h.areas()
    if (h.single()) {
      const area = areas[0]
      if (area) {
        for (const edge of EDGES) {
          const { zone, half } = edgeBoxes(area.box, edge)
          const el = document.createElement('div')
          el.className = `pane-drop edge ${edge}`
          const name = document.createElement('span')
          name.className = 'pane-drop-name'
          name.textContent = EDGE_NAME[edge]
          const what = document.createElement('span')
          what.className = 'pane-drop-what'
          el.append(name, what)
          place(el, zone)
          edgeEls[edge] = { el, what, half }
          layer.append(el)
        }
      }
    } else {
      cellEls = areas.map((a) => {
        const el = document.createElement('div')
        el.className = `pane-drop${a.filled ? '' : ' off'}`
        const name = document.createElement('span')
        name.className = 'pane-drop-name'
        name.textContent = a.name
        const what = document.createElement('span')
        what.className = 'pane-drop-what'
        el.append(name, what)
        place(el, a.box)
        layer!.append(el)
        return { el, what }
      })
    }
    chip = document.createElement('div')
    chip.className = 'pane-drag-chip'
    chip.textContent = h.label()
    layer.append(chip)
    document.body.append(layer)
  }

  const aim = (x: number, y: number): void => {
    if (chip) {
      chip.style.left = `${Math.round(x + 14)}px`
      chip.style.top = `${Math.round(y + 14)}px`
    }
    const areas = h.areas()
    target = null
    if (h.single()) {
      const area = areas[0]
      const edge = area ? edgeZoneAt(area.box, x, y) : null
      if (edge && h.describeEdge(edge)) target = { kind: 'edge', edge }
      for (const e of EDGES) {
        const z = edgeEls[e]
        if (!z) continue
        const hot = target?.kind === 'edge' && target.edge === e
        z.el.classList.toggle('hot', hot)
        // While one side is lit its half is shown alone: the other strips would only overlap it.
        z.el.classList.toggle('quiet', target !== null && !hot)
        z.what.textContent = hot ? h.describeEdge(e) : ''
        // A lit zone shows the half of the pane the tab would get.
        if (hot && area) place(z.el, z.half)
        else if (area) place(z.el, edgeBoxes(area.box, e).zone)
      }
    } else {
      const i = cellAt(
        areas.map((a) => a.box),
        x,
        y
      )
      if (i >= 0 && areas[i]!.filled && h.describeCell(i)) target = { kind: 'cell', cell: i }
      cellEls.forEach((c, n) => {
        const hot = target?.kind === 'cell' && target.cell === n
        c.el.classList.toggle('hot', hot)
        c.what.textContent = hot ? h.describeCell(n) : ''
      })
    }
  }

  const cleanup = (): void => {
    document.removeEventListener('keydown', onKey, true)
    layer?.remove()
    layer = chip = null
    cellEls = []
    edgeEls = {}
    target = null
    dragging = false
    document.body.classList.remove('dragging', 'dragging-pane')
    source.classList.remove('pane-dragged')
  }

  const cancel = (): void => {
    const was = dragging
    cleanup()
    // The press is still down until the pointer goes up; moves after this do nothing.
    if (down) down = { ...down, id: -1 }
    if (was) h.end()
  }

  function onKey(ev: KeyboardEvent): void {
    if (!dragging) return
    // The keyboard belongs to the drag while it lasts.
    ev.preventDefault()
    ev.stopPropagation()
    if (ev.key === 'Escape') cancel()
  }

  source.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || (ev.target as Element).closest('button')) return
    down = { x: ev.clientX, y: ev.clientY, id: ev.pointerId }
    // From the press on, the moves come here wherever the pointer goes (a tab is left behind within a few pixels).
    try {
      source.setPointerCapture(ev.pointerId)
    } catch {
      // The pointer is already gone: the press simply ends at the next event.
    }
  })
  source.addEventListener('pointermove', (ev) => {
    if (!down || down.id !== ev.pointerId) return
    if (!dragging) {
      if (Math.hypot(ev.clientX - down.x, ev.clientY - down.y) < DRAG_START) return
      dragging = true
      // First what the press did (a tab press activates the tab) is undone, so the panes are as they were before the user took hold.
      h.begin()
      document.body.classList.add('dragging', 'dragging-pane')
      source.classList.add('pane-dragged')
      show()
      document.addEventListener('keydown', onKey, true)
    }
    aim(ev.clientX, ev.clientY)
  })
  source.addEventListener('pointerup', (ev) => {
    if (!down || down.id !== ev.pointerId) {
      down = null
      return
    }
    const was = dragging
    down = null
    if (!was) return
    aim(ev.clientX, ev.clientY)
    const dropped = target
    cleanup()
    if (dropped) h.drop(dropped)
    h.end()
  })
  const lost = (): void => {
    // Lost without a pointer-up (the window lost the mouse): the drag is cancelled, not dropped.
    if (down && dragging) cancel()
    down = null
  }
  source.addEventListener('pointercancel', lost)
  source.addEventListener('lostpointercapture', lost)
}
