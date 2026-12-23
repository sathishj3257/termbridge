// The "Password profiles" manager: a list of profiles with New, Edit and Delete, and the small form to make or change one.
// The page never sees a profile's password: it can set, keep or clear it, and it learns only whether one is saved.

import type { Api, ProfileInfo } from '../../shared/types'

export interface ProfileManagerDeps {
  api: Api
  /** The profiles the page has loaded (kept fresh by the page's refresh). */
  profiles(): ProfileInfo[]
  /** Reloads hosts and profiles from the main process. */
  refresh(): Promise<void>
  /** A dialog closed: hand the keyboard back. */
  onClose(): void
}

export interface ProfileManager {
  open(): void
  /** Redraws the list when the dialog is open (the data changed). */
  render(): void
}

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

export function usedByText(n: number): string {
  return n === 0 ? 'not used' : `used by ${n} host${n === 1 ? '' : 's'}`
}

export function initProfileManager(deps: ProfileManagerDeps): ProfileManager {
  const dialog = el<HTMLDialogElement>('profiles-dialog')
  const editDialog = el<HTMLDialogElement>('profile-edit-dialog')
  const form = el<HTMLFormElement>('profile-form')
  const list = el('pf-list')
  let selected = ''
  let editing: ProfileInfo | undefined

  const field = (name: string): HTMLInputElement => form.elements.namedItem(name) as HTMLInputElement
  const current = (): ProfileInfo | undefined => deps.profiles().find((p) => p.id === selected)

  function render(): void {
    const profiles = deps.profiles()
    if (!profiles.some((p) => p.id === selected)) selected = ''
    list.replaceChildren()
    if (profiles.length) {
      const head = document.createElement('li')
      head.className = 'pf-head'
      for (const [cls, text] of [['pf-name', 'Name'], ['pf-user', 'User name'], ['pf-used', 'Used by']] as const) {
        const span = document.createElement('span')
        span.className = cls
        span.textContent = text
        head.append(span)
      }
      list.append(head)
    }
    for (const p of profiles) {
      const li = document.createElement('li')
      const row = document.createElement('button')
      row.type = 'button'
      row.className = 'pf-row'
      row.dataset['id'] = p.id
      row.classList.toggle('sel', p.id === selected)
      const name = document.createElement('span')
      name.className = 'pf-name'
      name.textContent = p.name
      const user = document.createElement('span')
      user.className = 'pf-user'
      user.textContent = p.username || '—'
      const used = document.createElement('span')
      used.className = 'pf-used'
      used.textContent = usedByText(p.usedBy)
      row.append(name, user, used)
      row.addEventListener('click', () => {
        selected = p.id
        render()
      })
      row.addEventListener('dblclick', () => openEdit(p))
      li.append(row)
      list.append(li)
    }
    el('pf-empty').hidden = profiles.length > 0
    el<HTMLButtonElement>('pf-edit').disabled = !selected
    el<HTMLButtonElement>('pf-delete').disabled = !selected
  }

  function openEdit(p?: ProfileInfo): void {
    editing = p
    el('profile-edit-title').textContent = p ? 'Edit password profile' : 'New password profile'
    form.reset()
    field('name').value = p?.name ?? ''
    field('username').value = p?.username ?? ''
    field('password').placeholder = p?.hasPassword ? 'Saved. Leave blank to keep it' : 'Leave blank to be asked each time'
    el('profile-clear-row').hidden = !p?.hasPassword
    el('profile-error').textContent = ''
    editDialog.showModal()
    field('name').focus()
    field('name').select()
  }

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const password = field('password').value
    const r = await deps.api.saveProfile({
      id: editing?.id,
      name: field('name').value,
      username: field('username').value,
      password: password || (field('clear').checked ? null : undefined)
    })
    if (!r.ok) {
      el('profile-error').textContent = r.message
      return
    }
    selected = r.id
    editDialog.close()
    await deps.refresh()
    render()
  })
  el('profile-cancel').addEventListener('click', () => editDialog.close())
  editDialog.addEventListener('close', () => {
    if (!dialog.open) deps.onClose()
  })

  el('pf-new').addEventListener('click', () => openEdit())
  el('pf-edit').addEventListener('click', () => {
    const p = current()
    if (p) openEdit(p)
  })
  el('pf-delete').addEventListener('click', async () => {
    const p = current()
    if (!p) return
    if (p.usedBy > 0 && !window.confirm(`Delete the profile "${p.name}"?\n\n${p.usedBy} host${p.usedBy === 1 ? '' : 's'} use it and will go back to their own saved sign-in.`)) return
    const cleared = await deps.api.deleteProfile(p.id)
    await deps.refresh()
    render()
    el('pf-status').textContent = cleared ? `Deleted. ${cleared} host${cleared === 1 ? ' is' : 's are'} back to their own sign-in.` : 'Deleted.'
  })
  el('pf-close').addEventListener('click', () => dialog.close())
  dialog.addEventListener('close', () => deps.onClose())

  return {
    open(): void {
      el('pf-status').textContent = ''
      render()
      if (!dialog.open) dialog.showModal()
    },
    render(): void {
      if (dialog.open) render()
    }
  }
}
