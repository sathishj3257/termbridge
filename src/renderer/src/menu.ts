export interface MenuItem {
  label?: string
  /** Shortcut shown at the right edge. */
  hint?: string
  disabled?: boolean
  checked?: boolean
  separator?: boolean
  action?: () => void
  /** A sub-menu, opened beside the row when it is hovered or clicked (one level). The row itself does nothing else. */
  submenu?: MenuItem[]
}

let closeCurrent: (() => void) | undefined

/** Shows a pop-up menu at a screen position. `onClose` runs however the menu is dismissed. */
export function showMenu(x: number, y: number, items: MenuItem[], onClose?: () => void): void {
  closeCurrent?.()
  const menu = document.createElement('div')
  menu.className = 'menu'
  menu.setAttribute('role', 'menu')

  let child: HTMLElement | undefined
  const closeChild = (): void => {
    child?.remove()
    child = undefined
  }
  const close = (): void => {
    if (closeCurrent !== close) return
    closeCurrent = undefined
    closeChild()
    menu.remove()
    document.removeEventListener('mousedown', onDown, true)
    document.removeEventListener('keydown', onKey, true)
    window.removeEventListener('blur', close)
    window.removeEventListener('resize', close)
    onClose?.()
  }
  const onDown = (ev: MouseEvent): void => {
    if (!menu.contains(ev.target as Node) && !child?.contains(ev.target as Node)) close()
  }
  const onKey = (ev: KeyboardEvent): void => {
    // The menu owns the keyboard while open, so nothing leaks into the terminal.
    ev.preventDefault()
    ev.stopPropagation()
    if (ev.key === 'Escape') close()
  }

  const place = (el: HTMLElement, x: number, y: number): void => {
    const r = el.getBoundingClientRect()
    el.style.left = `${Math.max(4, Math.min(x, window.innerWidth - r.width - 4))}px`
    el.style.top = `${Math.max(4, Math.min(y, window.innerHeight - r.height - 4))}px`
  }

  /** One level of rows into `into`; `sub` is true for a sub-menu (its rows close the whole menu and have no sub-menus of their own). */
  const fill = (into: HTMLElement, list: MenuItem[], sub: boolean): void => {
    for (const item of list) {
      if (item.separator) {
        into.append(document.createElement('hr'))
        continue
      }
      const row = document.createElement('button')
      row.type = 'button'
      row.setAttribute('role', 'menuitem')
      row.disabled = !!item.disabled
      const mark = document.createElement('span')
      mark.className = 'mark'
      mark.textContent = item.checked ? '✓' : ''
      const label = document.createElement('span')
      label.className = 'label'
      label.textContent = item.label ?? ''
      const hint = document.createElement('span')
      hint.className = 'hint'
      hint.textContent = item.submenu && !sub ? '▸' : (item.hint ?? '')
      row.append(mark, label, hint)
      if (item.submenu && !sub) {
        const open = (): void => {
          closeChild()
          const el = document.createElement('div')
          el.className = 'menu submenu'
          el.setAttribute('role', 'menu')
          fill(el, item.submenu!, true)
          document.body.append(el)
          child = el
          const r = row.getBoundingClientRect()
          const w = el.getBoundingClientRect().width
          // Beside the row, on the left of the menu when there is no room on the right.
          place(el, r.right + w + 4 > window.innerWidth ? menu.getBoundingClientRect().left - w - 2 : r.right - 2, r.top - 4)
        }
        row.addEventListener('mouseenter', open)
        row.addEventListener('click', open)
      } else {
        if (!sub) row.addEventListener('mouseenter', closeChild)
        row.addEventListener('click', () => {
          close()
          item.action?.()
        })
      }
      into.append(row)
    }
  }
  fill(menu, items, false)

  document.body.append(menu)
  place(menu, x, y)

  closeCurrent = close
  document.addEventListener('mousedown', onDown, true)
  document.addEventListener('keydown', onKey, true)
  window.addEventListener('blur', close)
  window.addEventListener('resize', close)
}
