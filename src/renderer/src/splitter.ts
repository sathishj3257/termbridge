/**
 * A drag handle: a thin strip with a resize cursor that lights up on hover and while dragged. It only reports where the
 * pointer is; the caller turns that into a size. A double-click puts the size back to its default.
 */
export interface SplitterHandlers {
  /** The pointer moved while dragging: at most once per animation frame, so the layout (and the terminals' refit) is not redone for every mouse event. */
  move(x: number, y: number): void
  /** The drag ended (the pointer was let go, or the drag was cancelled): the place to save and to give the keyboard back. */
  end(): void
  /** A double-click: back to the default size. */
  reset(): void
}

/**
 * `axis` is the direction the handle moves in: 'x' for a vertical strip (changes widths), 'y' for a horizontal one (changes heights).
 * While a drag is on, `body` has the class `dragging` (the cursor stays a resize cursor over everything, and a remote desktop's
 * native window steps out of the way so the pointer events keep coming to the page).
 */
export function makeSplitter(axis: 'x' | 'y', label: string, handlers: SplitterHandlers): HTMLElement {
  const el = document.createElement('div')
  el.className = `splitter splitter-${axis}`
  el.setAttribute('role', 'separator')
  el.setAttribute('aria-orientation', axis === 'x' ? 'vertical' : 'horizontal')
  el.setAttribute('aria-label', label)
  el.title = 'Drag to resize, double-click for the default size'

  let dragging = false
  let frame = 0
  let at = { x: 0, y: 0 }
  const flush = (): void => {
    if (!frame) return
    cancelAnimationFrame(frame)
    frame = 0
    handlers.move(at.x, at.y)
  }
  const stop = (): void => {
    if (!dragging) return
    flush()
    dragging = false
    el.classList.remove('drag')
    document.body.classList.remove('dragging', 'dragging-x', 'dragging-y')
    handlers.end()
  }

  // Not a focus change and not a text selection: the terminal keeps the keyboard.
  el.addEventListener('mousedown', (ev) => ev.preventDefault())
  el.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return
    ev.preventDefault()
    dragging = true
    at = { x: ev.clientX, y: ev.clientY }
    try {
      el.setPointerCapture(ev.pointerId)
    } catch {
      // The pointer is already gone: the drag simply ends at the next event.
    }
    el.classList.add('drag')
    document.body.classList.add('dragging', `dragging-${axis}`)
  })
  el.addEventListener('pointermove', (ev) => {
    if (!dragging) return
    at = { x: ev.clientX, y: ev.clientY }
    if (!frame) {
      frame = requestAnimationFrame(() => {
        frame = 0
        handlers.move(at.x, at.y)
      })
    }
  })
  el.addEventListener('pointerup', stop)
  el.addEventListener('pointercancel', stop)
  el.addEventListener('lostpointercapture', stop)
  el.addEventListener('dblclick', (ev) => {
    ev.preventDefault()
    handlers.reset()
  })
  return el
}
