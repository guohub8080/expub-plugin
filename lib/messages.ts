/**
 * lib/messages.ts — the extension's message protocol, single source of truth.
 *
 * Two channels live here:
 * 1. postMessage protocol with the expubgo SHELL (external project — the shell
 *    builds the 发送至插件 button and speaks this protocol; renaming any of
 *    these breaks the integration, bump protocolVersion on both sides together)
 * 2. CustomEvent bridge protocol between page-bridge.content.ts (MAIN world)
 *    and wechat.content.ts (isolated world) — internal to this extension
 */

// ── 1. expubgo shell ⇄ extension (window.postMessage, same-origin) ──

export const PROTOCOL_VERSION = 2

export const MSG_INJECT = 'expubgo-plugin-inject'
export const MSG_INJECT_ACK = 'expubgo-plugin-inject-ack'
export const MSG_HELLO = 'expubgo-plugin-hello'
export const MSG_HELLO_ACK = 'expubgo-plugin-hello-ack'

/** Article payload the expubgo shell sends with MSG_INJECT */
export interface InjectPayload {
  title?: string
  subtitle?: string
  html: string
  articleId?: string
  timestamp?: number
}

export interface InjectMessage {
  type: typeof MSG_INJECT
  reqId: string | number
  payload: InjectPayload
}

export interface InjectAck {
  type: typeof MSG_INJECT_ACK
  reqId: string | number
  ok: boolean
  error?: string
}

export interface HelloMessage {
  type: typeof MSG_HELLO
  reqId: string | number
}

export interface HelloAck {
  type: typeof MSG_HELLO_ACK
  reqId: string | number
  protocolVersion: number
  /** '' when the content-script instance is orphaned (extension reloaded, page not refreshed) */
  extVersion: string
}

/** What gets staged in chrome.storage.local under STORAGE_KEY_PENDING */
export interface PendingInject {
  title: string
  subtitle: string
  html: string
  articleId: string
  source: 'expubgo'
  timestamp: number
}

export const STORAGE_KEY_PENDING = 'pendingInject'

// ── 2. MAIN-world bridge (CustomEvent on document, detail = JSON string) ──
// "mp" = mp.weixin.qq.com (WeChat's MP platform domain), matching the
// __MP_Editor_JSAPI__ naming of the editor's internal bridge being proxied.

export const MP_INVOKE_EVENT = 'expubgo-mp-invoke'
export const MP_RESULT_EVENT = 'expubgo-mp-result'

/** Fixed allowlist of editor JSAPI calls the bridge forwards */
export type MpApiName =
  | 'mp_editor_get_isready'
  | 'mp_editor_get_content'
  | 'mp_editor_set_content'

export const MP_ALLOWED_APIS: ReadonlySet<MpApiName> = new Set<MpApiName>([
  'mp_editor_get_isready',
  'mp_editor_get_content',
  'mp_editor_set_content',
])

export interface MpInvokeRequest {
  requestId: string
  apiName: MpApiName
  apiParam?: Record<string, unknown>
}

export interface MpResult {
  requestId: string
  ok: boolean
  value?: unknown
  error?: string
}
