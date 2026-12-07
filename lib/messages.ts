/**
 * lib/messages.ts —— 插件消息词汇表。
 *
 * 1. 与 expubgo 外壳的 postMessage 协议（外部协议）单一事实源在
 *    @guohub8080/expub-tool/protocol：消息名 / PROTOCOL_VERSION / 载荷类型
 *    全部从 tool re-export，插件不再手抄一份（v4：expub-plugin-*）
 * 2. page-bridge.content.ts（主世界）与 weixin-mp.content.ts（隔离世界）之间的
 *    CustomEvent 桥接协议 —— 本扩展内部使用（JSAPI 白名单转发）
 * 3. 方形封面预览探测（同为内部 CustomEvent，见文末）
 */

// ── 1. expubgo 外壳 ⇄ 扩展（window.postMessage，同源）：直接复用 tool 协议 ──

import {
  PROTOCOL_VERSION,
  MSG_PLUGIN_INJECT as MSG_INJECT,
  MSG_PLUGIN_INJECT_ACK as MSG_INJECT_ACK,
  MSG_PLUGIN_HELLO as MSG_HELLO,
  MSG_PLUGIN_HELLO_ACK as MSG_HELLO_ACK,
  type I_InjectCover as InjectCover,
  type I_InjectPayload as InjectPayload,
  type I_InjectMessage as InjectMessage,
  type I_InjectAck as InjectAck,
  type I_HelloAck as HelloAck,
} from '@guohub8080/expub-tool/protocol'

export { PROTOCOL_VERSION, MSG_INJECT, MSG_INJECT_ACK, MSG_HELLO, MSG_HELLO_ACK }
export type { InjectCover, InjectPayload, InjectMessage, InjectAck, HelloAck }

/** 探测请求形状（tool 侧无独立类型：hello 是 reqId 配对的极简消息） */
export interface HelloMessage {
  type: typeof MSG_HELLO
  reqId: string | number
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
// 两路都空时由 weixin-mp.content.ts 降级为「大图居中裁剪」近似预览。
// **2026-12-07 现场修正（ego 实测）**：上面「没有独立 URL 可读」不成立——编辑器
// 内存里就存着成品 URL（见 CoverTruth），此前 b) 的深搜深度不够、在真页面上
// 零命中，才一直读到空。b) 现由 page-bridge 的 readEditorCoverTruth 按已验证
// 路径供数，三种来源的应答都带 truth 字段。

export const COVER_QUERY_EVENT = 'expubgo-cover-query'
export const COVER_RESULT_EVENT = 'expubgo-cover-result'
/** crop-hook 捕到新的 crop_multi 响应时由主世界主动广播（无载荷）——
    弥补竞态：裁剪响应可能晚于大图预览的 DOM 变化到达，光靠 DOM observer
    会停在旧方图上，收到本事件即补一次同步 */
export const COVER_UPDATED_EVENT = 'expubgo-cover-updated'
/** 封面裁剪请求在途信号（2026-12-07，生产也生效）：page-bridge 的 XHR/fetch
 *  钩子在 cropimage?action=crop_multi **发出前**广播 {phase:'start'}，在响应
 *  到达（load）或失败（error/abort/timeout/fetch reject）后广播 {phase:'end'}。
 *  微信的 coverChange（写封面数据 + 刷主图 DOM）在这个请求的**响应之后**才
 *  跑，而它刷 DOM 用的是初始化时缓存的 #js_appmsg_editor.find()——配置区在
 *  挂栏里就找不到。隔离世界据此在请求在途期间把配置区钉在原生位（见
 *  createSidePanel 的「封面流程在途闸门」） */
export const COVER_FLOW_EVENT = 'expubgo-cover-flow'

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

/** 编辑器里的封面真值（2026-12-07 ego 现场实证，含一次读错后的更正）：**活数据在
 *  「当前文章控制器」的数据模型里**——控制器挂在文章卡片（.js_appmsg_item，当前
 *  篇带 .current 类）的 jQuery data 上，键名 article，模型即 ctrl.data
 *  （get/set/getData/setData）。由 page-bridge（主世界）只读取出。
 *  ⚠ `#js_side_article_list.__vue__.$data.ueditor.appmsg_data.multi_item[i]`
 *  **不是活数据**——它是初始化时的快照，换封面后不变（实测：换完封面后快照
 *  仍是旧图、控制器模型已是新图）。URL 字段**全是服务端裁好的成品**（实测
 *  原图 1280×1809 → 2.35 成品 951×404、1:1 成品 1280×1279）——渲染时
 *  background-size:cover 铺满即可，不能再套裁剪坐标（那是二次裁剪） */
export interface CoverTruth {
  /** 2.35:1 主图成品（cdn_url；微信显示时把域名 mmbiz.qlogo.cn 换成
   *  mmbiz.qpic.cn，路径相同——比较图片身份不能比域名） */
  cdnUrl: string
  /** 2.35:1 成品的另一字段（cdn_235_1_url；可能为空串） */
  cdn235Url: string
  /** 1:1 方图成品（cdn_1_1_url；可能为空串——从未裁剪确认时） */
  cdn11Url: string
  /** 原图（cdn_url_back） */
  originUrl: string
  /** crop_list_percent 里 2.35_1 的归一化坐标 [x1,y1,x2,y2]（2026-12-07 实测：
   *  原图尺寸 × 坐标 = 成品尺寸，逐项吻合）；该比例未裁（全零）或缺失时不带。
   *  ⚠ 成品 URL 已是裁剪结果——这几个坐标只用于「拿原图自行还原」的场合，
   *  渲染成品 URL 时不能再套（二次裁剪） */
  crop235?: number[]
  /** crop_list_percent 里 1_1 的归一化坐标，规则同 crop235 */
  crop11?: number[]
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
  /** 草稿真值（三种来源下都尽量带上；编辑器未就绪/页面改版取不到则缺省） */
  truth?: CoverTruth
}

export interface CoverQueryResult extends CoverProbe {
  requestId: string
}
