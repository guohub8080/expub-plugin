/**
 * lib/messages.ts —— 消息协议的单一事实源（类型 + 常量）。
 *
 * 这里承载三条通道：
 * 1. 与 expubgo 外壳的 postMessage 协议（**外部协议**：外壳构建「发送至插件」
 *    按钮并按此协议通信，改字段名/类型要两边同步并 bump protocolVersion）
 * 2. page-bridge.content.ts（主世界）与 wechat.content.ts（隔离世界）之间的
 *    CustomEvent 桥接协议 —— 本扩展内部使用（JSAPI 白名单转发）
 * 3. 方形封面预览探测（同为内部 CustomEvent，见文末）
 */

// ── 1. expubgo 外壳 ⇄ 扩展（window.postMessage，同源） ──

export const PROTOCOL_VERSION = 3

export const MSG_INJECT = 'expubgo-plugin-inject'
export const MSG_INJECT_ACK = 'expubgo-plugin-inject-ack'
export const MSG_HELLO = 'expubgo-plugin-hello'
export const MSG_HELLO_ACK = 'expubgo-plugin-hello-ack'

/** 外壳随载荷发来的封面信息（微信归一化裁剪模型）——键名与官方 JSAPI
 *  mp_editor_change_cover 的参数一一对应，插件侧原样透传即可；picCrop_* 缺失
 *  = 该比例按微信官方规则自动居中裁剪 */
export interface InjectCover {
  oriImgUrl: string
  picCrop_235_1?: number[]
  picCrop_1_1?: number[]
}

/** 外壳随 MSG_INJECT 发来的文章载荷 */
export interface InjectPayload {
  title?: string
  subtitle?: string
  html: string
  articleId?: string
  /** v3：封面信息（外壳配置了封面且校验通过时携带） */
  cover?: InjectCover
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
  /** v3：封面信息（可选；一键导入时经 mp_editor_change_cover 写入编辑器） */
  cover?: InjectCover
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
  | 'mp_editor_change_cover'

export const MP_ALLOWED_APIS: ReadonlySet<MpApiName> = new Set<MpApiName>([
  'mp_editor_get_isready',
  'mp_editor_get_content',
  'mp_editor_set_content',
  // 官方文档化接口（MP Editor JS 拓展）：设置文章封面。参数 oriImgUrl 必填
  //（封面原图 http 链接，示例为 mmbiz 域）；picCrop_235_1 / picCrop_1_1 裁剪
  // 坐标可选，**不传 = 微信按默认规则自动居中裁剪两个比例**——这正是
  // 「注入微信图链 + 自动按要求裁剪」的官方支持路径。暂仅图文消息草稿可用。
  'mp_editor_change_cover',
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

// ── 3. 方形封面（1:1）预览探测（隔离世界 → 主世界，CustomEvent，detail = JSON 字符串） ──
// 微信编辑器界面只显示 2.35:1 大图封面；1:1 方图在编辑期**没有独立 URL 可读**
//（GitHub 全站搜索 + HAR 实证：数据模型 = 原图 + 裁剪坐标，真方图 URL 是用户
// 在裁剪弹窗点「确定」时由 /cgi-bin/cropimage?action=crop_multi 服务端现场生成、
// 只存于编辑器内存，保存草稿时才随请求体提交）。因此主世界桥接层提供两条
// **只读**探测路径，按可信度降级：
//   a) crop-hook：document_start 起 hook fetch/XHR，捕获 crop_multi 响应里的
//      result[1].cdnurl —— 微信亲手生成的真 1:1 图（用户本会话裁过封面才有）
//   b) vue-state：沿 #js_cover_area 遍历元素 __vue__ 状态，找 picCrop_1_1 /
//      oriImgUrl / cdn_1_1_url 等键（坐标 + 原图 → 隔离世界做同款几何渲染）
// 两路都空时由 wechat.content.ts 降级为「大图居中裁剪」近似预览。

export const COVER_QUERY_EVENT = 'expubgo-cover-query'
export const COVER_RESULT_EVENT = 'expubgo-cover-result'
/** crop-hook 捕到新的 crop_multi 响应时由主世界主动广播（无载荷）——
    弥补竞态：裁剪响应可能晚于大图预览的 DOM 变化到达，光靠 DOM observer
    会停在旧方图上，收到本事件即补一次同步 */
export const COVER_UPDATED_EVENT = 'expubgo-cover-updated'

/** 页面错误转发（2026-10-16）：**隔离世界收不到主世界的 uncaught error /
    unhandledrejection**（抢救钩子在隔离世界挂了两个监听却零触发的实锤），
    page-bridge 在主世界监听后经本事件转发回隔离世界，detail 为 JSON
    {kind:'error'|'reject', msg}。生产也生效——渲染崩塌抢救依赖它 */
export const RENDER_ERROR_EVENT = 'expubgo-render-error'
/** dev 专属 console 采集（2026-10-16 用户需求：面板 dev 按钮「复制全部
    console」）：page-bridge 在主世界包装 console.{log,info,warn,error,debug}
    逐条转发，detail 为 JSON {level, text}。仅 import.meta.env.DEV 下包装，
    生产构建整段消除 */
export const CONSOLE_TAP_EVENT = 'expubgo-console-tap'
/** 批次弹窗流程信号（2026-10-16，生产也生效）：批次弹窗（新建/切换）是
    **无头**的——itemShowType:0 无可视 DOM，一切 DOM 级探测失明；唯一痕迹
    是 `__editor_batch_dialogs__: dialog has displayed` 的 console 日志，且
    **先于 onOk 渲染 70-200ms**（16:10 日志实测）。page-bridge 嗅探 console
    命中即广播本事件（无载荷），隔离世界据此先软还原 + 延长静默保持 */
export const BATCH_FLOW_EVENT = 'expubgo-batch-flow'
/** 预览链接捕获（2026-10-17，生产也生效）：编辑器「预览」弹窗（扫码模式）打开
 *  时页面自己会发 GET /cgi-bin/previewdraft?action=scan 创建扫码会话，响应 JSON
 *  的 redirect_url 即二维码内容——实测与二维码解码结果逐字相同，且在普通浏览器
 *  直接打开就是文章预览页（「此为临时预览链接，将在短期内失效」，无需扫码/
 *  发微信消息）。page-bridge hook 捕获后广播，detail 为 JSON {url}，隔离世界
 *  在弹窗里注入「打开链接/复制链接」两钮（panel.ts） */
export const PREVIEW_URL_EVENT = 'expubgo-preview-url'
/** dev 专属 console 缓冲拉取（2026-10-16）：面板「复制全部 console」按需向
    page-bridge 拉主世界权威缓冲——主世界从 document_start（先于页面脚本）
    就在记录，面板侧缓冲起点晚（document_idle 挂载）会丢加载期日志；请求带
    requestId，应答 CONSOLE_PULL_RESULT_EVENT，detail JSON
    {requestId, lines: string[]}（行已带时间戳前缀） */
export const CONSOLE_PULL_EVENT = 'expubgo-console-pull'
export const CONSOLE_PULL_RESULT_EVENT = 'expubgo-console-pull-result'

export interface CoverQuery {
  requestId: string
}

/** 探测结果：source 标明数据来自哪一层（可信度 crop-hook > vue-state > none） */
export interface CoverProbe {
  source: 'crop-hook' | 'vue-state' | 'none'
  /** crop-hook：微信服务端生成的 1:1 方图 URL */
  squareUrl?: string
  /** crop-hook：顺带缓存的 2.35:1 图 URL */
  wideUrl?: string
  /** vue-state：捞到的疑似封面状态对象（浅拷贝，只保留 string/number/array 值） */
  vueMatches?: Record<string, unknown>[]
}

export interface CoverQueryResult extends CoverProbe {
  requestId: string
}
