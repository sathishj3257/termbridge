// The title shown on a tab. Pure, so the quick test can check it without Electron.
//
// Three sources, strongest first: a title the user typed for this one tab ("Rename tab…"), the host's
// own "Tab title" (host editor), the host's name. Nothing here is ever written to the event log.

/** A title is cut to this many characters (a tab ellipsizes long text anyway; this keeps files and tooltips sane). */
export const TAB_TITLE_MAX = 80

/** Every control character (line breaks and tabs too), DEL and the C1 range: one line of plain text. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g

/**
 * A title as it may be kept: control characters removed, trimmed, at most TAB_TITLE_MAX characters
 * (counted as whole characters, so an emoji is never cut in half). Anything that is not text gives ''.
 */
export function tidyTabTitle(value: unknown): string {
  if (typeof value !== 'string') return ''
  const text = value.replace(CONTROL, '').trim()
  return Array.from(text).slice(0, TAB_TITLE_MAX).join('').trim()
}

/** What a tab shows: its own title if it has one, else the host's Tab title, else the host name. */
export function tabTitleOf(own: unknown, host: { name: string; tabTitle?: string }): string {
  return tidyTabTitle(own) || tidyTabTitle(host.tabTitle) || host.name
}
