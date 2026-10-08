/**
 * lib/messages.ts —— 消息协议的单一事实源（类型 + 常量）。
 *
 * 这里承载两条通道：
 * 1. 与 expubgo 外壳的 postMessage 协议（**外部协议**：外壳构建「发送至插件」
 *    按钮并按此协议通信，改字段名/类型要两边同步并 bump protocolVersion）
 * 2. page-bridge.content.ts（主世界）与 wechat.content.ts（隔离世界）之间的
 *    CustomEvent 桥接协议 —— 本扩展内部使用
 */

// ── 1. expubgo 外壳 ⇄ 扩展（window.postMessage，同源） ──

export const PROTOCOL_VERSION = 2

export const MSG_INJECT = 'expubgo-plugin-inject'
export const MSG_INJECT_ACK = 'expubgo-plugin-inject-ack'
export const MSG_HELLO = 'expubgo-plugin-hello'
export const MSG_HELLO_ACK = 'expubgo-plugin-hello-ack'

/** 外壳随 MSG_INJECT 发来的文章载荷 */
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
  /** 内容脚本实例已孤儿化（扩展重载后页面未刷新）时为 '' */
  extVersion: string
}

/** 以 STORAGE_KEY_PENDING 为键暂存进 browser.storage.local 的数据 */
export interface PendingInject {
  title: string
  subtitle: string
  html: string
  articleId: string
  source: 'expubgo'
  timestamp: number
}

export const STORAGE_KEY_PENDING = 'pendingInject'

// ── 2. 主世界桥接（document 上的 CustomEvent，detail = JSON 字符串） ──
// 「mp」= mp.weixin.qq.com（微信公众平台的域名前缀），与被代理的编辑器内部
// 桥接对象 __MP_Editor_JSAPI__ 的命名一脉相承。

export const MP_INVOKE_EVENT = 'expubgo-mp-invoke'
export const MP_RESULT_EVENT = 'expubgo-mp-result'

/** 桥接层放行的编辑器 JSAPI 调用白名单 */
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
