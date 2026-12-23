// The parts of noVNC's RFB class that TermBridge uses. noVNC ships no type definitions.
declare module '@novnc/novnc' {
  export interface RfbCredentials {
    username?: string
    password?: string
    target?: string
  }

  /** What noVNC needs from its transport: a WebSocket, or anything shaped like one. */
  export interface RawChannel {
    binaryType: string
    protocol: string
    readyState: number
    onopen: (() => void) | null
    onclose: ((ev: { code: number; reason: string }) => void) | null
    onerror: ((ev: unknown) => void) | null
    onmessage: ((ev: { data: ArrayBuffer | Uint8Array }) => void) | null
    send(data: ArrayBuffer | Uint8Array): void
    close(): void
  }

  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, urlOrChannel: string | RawChannel, options?: { shared?: boolean; credentials?: RfbCredentials })
    viewOnly: boolean
    focusOnClick: boolean
    clipViewport: boolean
    scaleViewport: boolean
    resizeSession: boolean
    showDotCursor: boolean
    background: string
    qualityLevel: number
    compressionLevel: number
    disconnect(): void
    sendCredentials(credentials: RfbCredentials): void
    approveServer(): void
    sendCtrlAltDel(): void
    sendKey(keysym: number, code: string | null, down?: boolean): void
    focus(options?: FocusOptions): void
    blur(): void
    clipboardPasteFrom(text: string): void
  }
}
