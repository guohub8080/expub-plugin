/**
 * lib/weixin-mp/editor.ts —— 微信编辑器交互原语（DOM 锚点 / JSAPI 客户端 /
 * 代码锁引擎 / 正文读写），由 entrypoints/weixin-mp.content.ts 消费。
 *
 * 从原 wechat.content.ts 按功能拆出（2026-10-12）：本模块只管「怎么和编辑器
 * 打交道」，不涉及面板 UI（panel/）与封面逻辑（cover.ts）。
 *
 * 三层能力（由浅入深）：
 * 1. DOM 锚点与填充原语——标题/正文/摘要的查找（新版 ProseMirror + 旧版
 *    UEditor 双兜底）、受控字段赋值、源级替换；
 * 2. 编辑器 JSAPI 客户端——经 page-bridge.content.ts（主世界）中转
 *    window.__MP_Editor_JSAPI__.invoke（CustomEvent 往返，detail 为 JSON）；
 * 3. 正文写入双路线——JSAPI set_content 优先（走编辑器自身 PM 管线，无攻防），
 *    DOM 直写 + 代码锁回退（攻防架构，经 CDP 实测定型）。
 *
 * 关键实测结论（完整背景见 weixin-mp.content.ts 文件头与 AGENTS.md）：
 * - 世界隔离铁律：隔离世界看不见 __MP_Editor_JSAPI__，必经桥接层
 * - PM 视图同步会回滚外部 DOM 改动 → 回退路线需要代码锁三件套
 * - 换正文前必须先 disarmStrictLock，否则旧 canonical 会回滚新内容
 * - 编辑器分片异步初始化 → 操作前 waitForStableDoc
 */
import { delay } from 'es-toolkit'
import { isPlainObject, isString } from 'es-toolkit/predicate'
import { defaultTo } from 'es-toolkit/compat'
import {
  MP_INVOKE_EVENT,
  MP_RESULT_EVENT,
  type MpApiName,
  type MpResult,
} from '@lib/messages'

export interface MpInvokeOutcome {
  ok: boolean
  value?: unknown
  error?: string
}

// ── DOM 锚点与填充原语 ──

/** 给 textarea 赋值并触发框架事件（Vue/React 受控字段需要原生 setter） */
export function setNativeValue(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
    'value',
  )?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

/** 标题编辑器：新版 = 标题 ProseMirror；旧版 = #title textarea */
export function findTitleEditor(): HTMLElement | null {
  const pm = [...document.querySelectorAll<HTMLElement>('.ProseMirror[contenteditable="true"]')]
    .find(el => defaultTo(el.dataset.placeholder, '').includes('标题'))
  return defaultTo(pm, document.querySelector<HTMLElement>('#title'))
}

/** 正文编辑器：CDP 验证过的锚点 = 正文 ProseMirror（无 data-placeholder，
    class ProseMirror-hideselection）；兜底 = 可见的 contenteditable 中内容
    最多的那个（排除标题——正文永远文本最多） */
export function findBodyEditor(): HTMLElement | null {
  const title = findTitleEditor()
  const exact = document.querySelector<HTMLElement>('.ProseMirror:not([data-placeholder])')
  if (exact && exact !== title) return exact
  const candidates = [...document.querySelectorAll<HTMLElement>('[contenteditable="true"]')]
    .filter(el => el !== title && el.offsetParent !== null)
  if (candidates.length === 0) return null
  return defaultTo(
    candidates.sort((a, b) => defaultTo(b.textContent, '').length - defaultTo(a.textContent, '').length)[0],
    null,
  )
}

/** 摘要输入框：新版 = #js_description；旧版 = #digest */
export function findDigestEditor(): HTMLElement | null {
  return defaultTo(
    document.querySelector<HTMLElement>('#js_description'),
    document.querySelector<HTMLElement>('#digest'),
  )
}

/** 摘要可能藏在折叠区里：找不到输入框时点一下「摘要」标签展开 */
export async function tryExpandDigest() {
  if (findDigestEditor()) return
  const labels = [...document.querySelectorAll<HTMLElement>('label,span,div')]
  const digestLabel = labels.find(el => el.textContent?.trim() === '摘要')
  if (digestLabel) digestLabel.click()
  await delay(300)
}

/**
 * 源级替换：直接改 DOM（el.innerHTML = html），绕过编辑器的富文本消毒
 * 管线——与「复制 HTML 源码 → 第三方工具导入」同构；交互式 SVG 之类的
 * 原生标签原样落地。ProseMirror 有视图同步机制，可能回滚外部 DOM 改动：
 * 赋值后若内容被回滚（innerHTML 未变），自动改走粘贴路线。
 */
export function replaceSource(el: HTMLElement, html: string, { asText = false } = {}) {
  el.focus()
  if (asText) el.textContent = html
  else el.innerHTML = html
  // 普通 Event('input') PM 不认（视图同步会回滚）——必须是
  // InputEvent + inputType + change，与正文导入使用同一套写入原则
  el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertHTML', data: null }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  return true
}

// ── 编辑器 JSAPI 客户端（正文写入首选路线） ──
// 编辑器页面自带一个内部桥接对象：
//   window.__MP_Editor_JSAPI__.invoke({ apiName, apiParam, sucCb, errCb })
// 调用走编辑器自身的 ProseMirror 管线，文档状态一致——无视图同步攻防、
// 无需锁、保存读到的就是正确内容。该 API 内部且未文档化，微信改版可能
// 变——因此保留下面的 DOM + 代码锁回退。对象活在页面主世界，本隔离世界
// 脚本看不见，调用经 page-bridge.content.ts（另一条 world:"MAIN" 的
// content_scripts 条目）以 CustomEvent 中转，detail 为 JSON 字符串
// （跨世界安全的载荷形态）。

let mpRequestId = 0

export function invokeMpEditorApi(apiName: MpApiName, apiParam: Record<string, unknown> = {}, timeoutMs = 8000): Promise<MpInvokeOutcome> {
  return new Promise((resolve) => {
    const requestId = `expubgo-req-${Date.now()}-${++mpRequestId}`
    let settled = false
    const finish = (result: MpInvokeOutcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      document.removeEventListener(MP_RESULT_EVENT, onResult)
      resolve(result)
    }
    const onResult = (event: Event) => {
      let data: MpResult | undefined
      try { data = JSON.parse((event as CustomEvent<string>).detail) } catch { return }
      if (!data || data.requestId !== requestId) return
      finish(data.ok ? { ok: true, value: data.value } : { ok: false, error: data.error })
    }
    const timer = setTimeout(() => finish({ ok: false, error: `jsapi timeout: ${apiName}` }), timeoutMs)
    document.addEventListener(MP_RESULT_EVENT, onResult)
    try {
      document.dispatchEvent(new CustomEvent(MP_INVOKE_EVENT, {
        detail: JSON.stringify({ requestId, apiName, apiParam }),
      }))
    } catch (err) {
      finish({ ok: false, error: String((err as Error)?.message || err) })
    }
  })
}

/** 探测编辑器官方 API：仅当桥接层 + JSAPI 都活着、且新版编辑器报告就绪
    （{isReady, isNew}）时返回 true。超时刻意很短——探不到（桥接层缺失、
    旧编辑器、页面忙）只意味着「走回退路线」，不该卡住点击。 */
export async function editorJsapiReady(): Promise<boolean> {
  const probe = await invokeMpEditorApi('mp_editor_get_isready', {}, 3000)
  if (!probe.ok) return false
  const value = (probe.value || {}) as { isReady?: boolean; isNew?: boolean }
  return value.isReady !== false && value.isNew !== false
}

// ── 源替换引擎 —— 回退路线（攻防架构，经 CDP 实测定型） ──
// 仅当上面的编辑器 JSAPI 不可用时接管（旧编辑器、桥接层缺失、扩展重载后
// 页面未刷新）。单次直写必然被 ProseMirror 的视图同步回滚（InputEvent 也
// 无济于事）；保存管线读取的是 PM 文档。
// 可行做法 = 三件套组合：
//   1) 写入：innerHTML 直写 + InputEvent('input',{inputType:'insertHTML'}) + change
//   2) 代码锁 observer：盯 root 的父级（root 本体会被 PM 整个换掉），
//      平台刷新后重写目标源（0–3000ms 多级补写级联——PM 重绘是异步分批到的）
//   3) 保存钩子：capture 阶段拦截「保存/发表/预览」点击与 Cmd/Ctrl+S，
//      放行前抢先重写一次，让保存请求读到的正是我们的源（决定性一步）

interface StrictLockState {
  enabled: boolean        // 是否已武装（从导入/清空起保持到保存）
  canonicalHtml: string | null // 目标源（清空 = 空壳 section）
  applying: boolean       // 自写进行中；observer 忽略
  lastApplyAt: number     // 最近写入时刻——定义写后观察静默窗（applying 在 observer 异步回调触发前就已复位，时间窗是兜底）
  writeCount: number      // 重写计数——防死循环熔断（PM 每轮规范化 DOM 字符串，严格比较会让攻防无限循环）
  observer: MutationObserver | null
  observedParent: Element | null
  saveHooked: boolean
  timers: ReturnType<typeof setTimeout>[]
  debounceTimer: ReturnType<typeof setTimeout> | 0
}

const strictLock: StrictLockState = {
  enabled: false,
  canonicalHtml: null,
  applying: false,
  lastApplyAt: 0,
  writeCount: 0,
  observer: null,
  observedParent: null,
  saveHooked: false,
  timers: [],
  debounceTimer: 0,
}

const LOCK_SILENCE_MS = 800   // 写后静默窗：窗口内的 observer 命中直接忽略
const LOCK_MAX_WRITES = 20    // 熔断：武装期间累计重写超限即停锁并告警

/**
 * 语义满足判断：PM 每轮规范化 DOM（属性/空白/自闭合标签），字符串严格
 * 相等永远不成立——严格比较会让攻防无限循环（用户要点很多次的根因）。
 * 改判「目标状态是否实质性达成」：
 * - 空壳目标（清空）：可见文本足够短即满足
 * - 内容目标（导入）：当前 HTML 包含 canonical 的签名切片、或长度接近即满足
 */
function lockSatisfied(currentHtml: string): boolean {
  const c = defaultTo(strictLock.canonicalHtml, '')
  if (currentHtml === c) return true
  const textLen = (s: string) => s.replace(/<[^>]+>/g, '').replace(/\s|\u00a0|<br\/?>/gi, '').length
  if (textLen(c) === 0) {
    // 空壳目标：足够空即可（PM 规范化可能产出 <p><br></p> 之类的等价形态）
    return textLen(currentHtml) < 20
  }
  // 内容目标：包含签名切片（取 canonical 中段，避开最易被改写的头部）
  const probe = c.length > 200 ? c.slice(80, 160) : c.slice(0, Math.min(60, c.length))
  if (probe && currentHtml.includes(probe)) return true
  return Math.abs(currentHtml.length - c.length) < Math.max(300, c.length * 0.05)
}

function applyHtmlToRoot(html: string): boolean {
  const root = findBodyEditor()
  if (!root) return false
  strictLock.applying = true
  strictLock.lastApplyAt = Date.now()
  strictLock.writeCount += 1
  try {
    // 不要 focus：聚焦触发 PM 的选区/焦点同步 → 立即重绘回滚刚写的内容
    //（「点一次不行、点两次行」的根因——第二次点击落在 PM 重绘后的安静期）
    root.innerHTML = html
    root.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertHTML', data: null }))
    root.dispatchEvent(new Event('change', { bubbles: true }))
  } finally {
    strictLock.applying = false
  }
  if (strictLock.writeCount > LOCK_MAX_WRITES) {
    console.warn('[expubgo] 代码锁熔断（回写超限，可能存在规范化抖动）——已停锁，保存前将不再自动重写')
    disarmStrictLock()
  }
  return true
}

/** 武装代码锁：写入目标源，并开始盯平台刷新 */
function armStrictLock(html: string) {
  disarmStrictLock()
  strictLock.enabled = true
  strictLock.canonicalHtml = html
  strictLock.writeCount = 0
  // 立即 + 密集补写：PM 重绘分多波（focus / transaction / idle 各来一波），
  // 每波过后各补一次
  for (const ms of [0, 200, 500, 1000, 1800, 3000]) {
    strictLock.timers.push(setTimeout(() => {
      if (!strictLock.enabled) return
      applyHtmlToRoot(strictLock.canonicalHtml!)
    }, ms))
  }
  ensureLockObserver()
  ensureSaveHook()
}

function ensureLockObserver() {
  const root = findBodyEditor()
  const parent = root?.parentElement
  if (!root || !parent) return
  if (strictLock.observer && strictLock.observedParent === parent) return
  strictLock.observer?.disconnect()
  strictLock.observedParent = parent
  strictLock.observer = new MutationObserver(() => {
    if (!strictLock.enabled || strictLock.applying) return
    // 静默窗：忽略自家刚完成的写入的观察回声
    if (Date.now() - strictLock.lastApplyAt < LOCK_SILENCE_MS) return
    const current = findBodyEditor()
    if (!current) return
    // 语义满足：目标状态已实质性达成（PM 规范化形态也算）——不重写
    if (lockSatisfied(current.innerHTML)) return
    // 去抖重写（600ms）：密集触发只调度一次
    clearTimeout(strictLock.debounceTimer)
    strictLock.debounceTimer = setTimeout(() => {
      if (!strictLock.enabled) return
      applyHtmlToRoot(strictLock.canonicalHtml!)
    }, 600)
  })
  // 只盯父级（subtree 仍覆盖 root 内部；root 本体会被 PM 整个换掉，
  // 只有父级看得见那件事）
  strictLock.observer.observe(parent, { childList: true, subtree: true })
}

function ensureSaveHook() {
  if (strictLock.saveHooked) return
  strictLock.saveHooked = true
  const onSaveIntent = (event: MouseEvent) => {
    if (!strictLock.enabled) return
    const control = (event.target as HTMLElement | null)?.closest?.("button, a, [role='button']")
    if (!control) return
    const label = String(control.textContent || '').replace(/\s+/g, '')
    if (!/^(保存|保存为草稿|保存草稿|发布|发表)$/.test(label)) return
    // 放行前先重写一次，让保存请求读到目标源
    strictLock.writeCount = 0 // 保存前重置熔断计数
    applyHtmlToRoot(strictLock.canonicalHtml!)
  }
  const onSaveShortcut = (event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's' && strictLock.enabled) {
      strictLock.writeCount = 0
      applyHtmlToRoot(strictLock.canonicalHtml!)
    }
  }
  document.addEventListener('click', onSaveIntent, true)
  document.addEventListener('keydown', onSaveShortcut, true)
}

/** 解锁：保存成功 / 用户显式干预后释放；且每次新写正文前必须先解——
    否则上一次导入的旧 canonical 会经 observer 把新内容回滚回去。 */
function disarmStrictLock() {
  strictLock.enabled = false
  strictLock.canonicalHtml = null
  for (const t of strictLock.timers) clearTimeout(t)
  strictLock.timers = []
  clearTimeout(strictLock.debounceTimer)
}

// ── 正文操作：JSAPI 优先，DOM + 锁回退 ──

/** 等编辑器完成分片异步初始化再动手（初始化中途写入会被后续灌入的分片
    淹没——已验证的坑）。信号：正文元素可见文本长度连续两次读数一致；
    约 3s 后放弃。 */
export async function waitForStableDoc(): Promise<boolean> {
  let prev = defaultTo(findBodyEditor()?.textContent?.length, -1)
  for (let i = 0; i < 10; i++) {
    await delay(300)
    const cur = defaultTo(findBodyEditor()?.textContent?.length, -1)
    if (cur === prev) return true
    prev = cur
  }
  return false
}

/** 清空正文：首选 = 编辑器 JSAPI set_content 写入最小空段落（走编辑器
    自身管线，文档即刻一致）；回退 = DOM 路线武装锁 + 空壳 section。 */
export async function clearBody(): Promise<'jsapi' | 'lock'> {
  disarmStrictLock()
  if (await editorJsapiReady()) {
    const result = await invokeMpEditorApi('mp_editor_set_content', { content: '<p><br/></p>' }, 8000)
    if (result.ok) return 'jsapi'
  }
  armStrictLock('<section><br/></section>')
  return 'lock'
}

/** 写入正文：首选 = 编辑器 JSAPI set_content（走编辑器自身管线的整体替换
    ——完全无攻防）；回退 = DOM 路线武装代码锁（直写 + 补写 + 保存钩子）。 */
/** writeBody 结果：route = 实际写入路线；jsapiError = JSAPI 在位但被明确
 *  拒绝时的错误原文（导入门禁——如「不允许导入非微信的xx」，2026-10-13
 *  实测曾被静默滑落到 DOM 回退被吞掉）。回退路线会绕过门禁，调用方必须
 *  如实展示此错误，不能装作没发生 */
export interface WriteBodyOutcome {
  route: 'jsapi' | 'lock'
  jsapiError?: string
}

export async function writeBody(html: string): Promise<WriteBodyOutcome> {
  disarmStrictLock()
  if (await editorJsapiReady()) {
    const result = await invokeMpEditorApi('mp_editor_set_content', { content: html }, 8000)
    if (result.ok) return { route: 'jsapi' }
    // JSAPI 在位但明确拒绝（≠ 不可用）：记录原文后仍走回退，错误交调用方展示
    console.warn('[ExPubPlugin][import] set_content 被拒，转 DOM+代码锁回退：', result.error)
    armStrictLock(html)
    return { route: 'lock', jsapiError: defaultTo(result.error, '未知错误') }
  }
  armStrictLock(html)
  return { route: 'lock' }
}

/** 读编辑器当前全部正文 HTML：JSAPI mp_editor_get_content 优先（与保存
 *  所见一致；返回值兼容 string / {content} / {html} 三种形状），回退正文
 *  根节点 innerHTML。「获取源码」与「保存并 diff」共用本原语。 */
export async function getEditorHtml(): Promise<string> {
  const ready = await editorJsapiReady()
  logDebug('read', 'editorJsapiReady =', ready)
  if (ready) {
    const result = await invokeMpEditorApi('mp_editor_get_content', {}, 8000)
    logDebug('read', 'get_content ok =', result.ok, 'value =', isString(result.value) ? `str(${result.value.length})` : JSON.stringify(defaultTo(result.value, '')).slice(0, 80))
    if (result.ok) {
      const value = result.value
      if (isString(value)) return value
      if (isPlainObject(value)) {
        const obj = value as Record<string, unknown>
        const candidate = defaultTo(obj.content, obj.html)
        if (isString(candidate)) return candidate
      }
    }
  }
  return defaultTo(findBodyEditor()?.innerHTML, '')
}

/** 带时间戳的日志：DevTools 默认不显示时间戳（要手动开设置），排查
 *  「哪一步卡了多久」靠自带 HH:MM:SS.mmm 前缀（2026-10-13 用户定则） */
export function logTs(scope: string, ...args: unknown[]): void {
  const now = new Date()
  const pad = (n: number, w: number): string => String(n).padStart(w, '0')
  const t = `${pad(now.getHours(), 2)}:${pad(now.getMinutes(), 2)}:${pad(now.getSeconds(), 2)}.${pad(now.getMilliseconds(), 3)}`
  console.info(`[ExPubPlugin][${t}]${scope !== '' ? `[${scope}]` : ''}`, ...args)
}

/** 开发模式（pnpm dev）专属详细痕迹：轮询读数 / toast 扫描候选 / 写入
 *  路线细节——生产构建 import.meta.env.DEV 被 Vite 替换为 false，调用
 *  变空操作整段消失（2026-10-13 dev 模式需求）。前缀带 -Dev 与生产
 *  区分（同日用户定则） */
export function logDebug(scope: string, ...args: unknown[]): void {
  if (!import.meta.env.DEV) return
  const now = new Date()
  const pad = (n: number, w: number): string => String(n).padStart(w, '0')
  const t = `${pad(now.getHours(), 2)}:${pad(now.getMinutes(), 2)}:${pad(now.getSeconds(), 2)}.${pad(now.getMilliseconds(), 3)}`
  console.info(`[ExPubPlugin-Dev][${t}][${scope}]`, ...args)
}

export interface SaveTriggerResult {
  /** 'saved' 捕获成功类提示 / 'clicked' 点了但未捕获任何提示 / 'no-button'
   *  没有保存控件 / 'rejected' 微信弹出拒绝类提示（字数超限、内容不合规
   *  等——原文在 toast 字段，2026-10-13 实测「正文不得超过xxx字」曾被漏掉） */
  outcome: 'saved' | 'clicked' | 'no-button' | 'rejected'
  /** 捕获到的提示原文（成功或拒绝类） */
  toast: string
  /** 保存窗口内捕获的全部提示原文（含非判定项——图片保存失败等资产迁移
   *  警告。2026-10-13 实测：data:URI 背景图在保存时弹「图片保存失败」，
   *  不是保存被拒但操作者可见，属于要记录的异常信号） */
  notes: string[]
}

/** 触发微信自己的「保存为草稿」：查找可见的保存控件点下去（与代码锁保存
 *  钩子同一套文案匹配；刻意排除「发布/发表」——那是另一条管线），等待
 *  完成信号 = 新弹出的提示文本。提示扫描面：toast/msg/dialog/error/warn
 *  类可见元素（拒绝类提示常走 dialog 或 error 容器，只扫 toast 会漏——
 *  用户实锤微信报「正文不得超过xxx字」插件没记录），与点击前已存在的
 *  提示集比对只认新出现的。 */
export async function triggerWeixinMpSave(timeoutMs = 20000, baselineHtml?: string): Promise<SaveTriggerResult> {
  const labelOf = (el: Element): string => String(defaultTo(el.textContent, '')).replace(/\s+/g, '')
  const isVisible = (el: Element): boolean => (el as HTMLElement).offsetParent !== null
  const scanToasts = (): string[] => {
    const nodes = document.querySelectorAll<HTMLElement>(
      '[class*="toast" i], [class*="msg" i], [class*="dialog" i], [class*="error" i], [class*="warn" i], [class*="tips" i]',
    )
    const seen = new Set<string>()
    return [...nodes]
      .filter(isVisible)
      .map((el) => defaultTo(el.textContent, '').trim().slice(0, 300))
      .filter((t) => t.length >= 2 && t.length <= 300 && !seen.has(t) && seen.add(t) === undefined)
  }
  const existed = new Set(scanToasts())
  // 精确匹配优先；保存刚发生后微信会把按钮短暂置成其他状态/文案，精确
  // 匹配可能落空——回退：以「保存」开头且短文案，排除发布类
  // 可见的优先；顶栏优化把原生保存按钮 display:none 后 isVisible 会漏掉它——回退到
  // 全量按钮（.click() 对隐藏元素照样生效），排除插件自建 DOM（自绘横条的「保存」也在
  // 匹配集里，不排会自点回环；插件 DOM 一律 expubgo- 前缀，2026-10-15）
  const isPluginOwned = (el: HTMLElement) => el.closest('[id^="expubgo-"]') != null
  const matchSaveBtn = (btns: HTMLElement[]) =>
    defaultTo(
      btns.find((el) => /^(保存为草稿|保存草稿|保存)$/.test(labelOf(el))),
      btns.find((el) => {
        const label = labelOf(el)
        return label.startsWith('保存') && label.length <= 6 && !/发布|发表|素材/.test(label)
      }),
    )
  const visibleButtons = [...document.querySelectorAll<HTMLElement>("button, a, [role='button']")]
    .filter((el) => isVisible(el))
  const allButtons = [...document.querySelectorAll<HTMLElement>("button, a, [role='button']")]
    .filter((el) => !isPluginOwned(el))
  const btn = defaultTo(matchSaveBtn(visibleButtons), matchSaveBtn(allButtons))
  if (btn == null) {
    console.warn('[ExPubPlugin][save] 未找到保存按钮；当前全量按钮：', allButtons
      .map((el) => labelOf(el)).filter((l) => l !== '').slice(0, 30).join(' | '))
    return { outcome: 'no-button', toast: '', notes: [] }
  }
  // 埋点（2026-10-16 用户排查「导入+设封面后还是不行」）：命中按钮的身份/
  // 可见性/所在容器。⚠ 点击是 DOM 级 .click()（把 click 事件直接派发给按钮
  // 元素、触发微信自绑的原生 handler），与按钮位置无关；隐藏元素照样派发
  logDebug('save', '保存控件命中: <' + btn.tagName.toLowerCase() + (btn.id ? '#' + btn.id : '') + '>'
    + ' label=' + labelOf(btn)
    + ' 可见=' + (btn.offsetParent !== null ? '✓' : '✗（隐藏，.click() 照常派发）')
    + ' 所在=' + (btn.closest('#expubgo-top-bar') != null ? '自绘横条槽位（真钮搬家处）' : btn.closest('#bottom_main') != null ? '原生底栏' : '其它'))
  btn.click()
  console.info('[ExPubPlugin][save] 已点击保存控件：', labelOf(btn))
  // 内容早退（2026-10-13 实测：保存成功常无任何提示，纯等 toast 会傻等
  // 满 20s 超时）：传了基线（导入后现态）就并行监视内容——变化且下一轮
  // 仍稳定 = 保存完成；连续 8 轮（约 3.2s）无变化也早退（保存无改动或
  // 未执行，交给导入日志的金丝雀判定），不再干等超时
  const useContent = baselineHtml !== undefined && baselineHtml !== ''
  const allNotes: string[] = []
  let lastChanged = ''
  let unchangedStreak = 0
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    await delay(400)
    const scanned = scanToasts()
    logDebug('save', `poll +${Date.now() - started}ms 候选 ${scanned.length} 条`, ...scanned.slice(0, 3))
    const freshList = scanned.filter((t) => !existed.has(t))
    for (const fresh of freshList) {
      existed.add(fresh) // 消费掉，下一轮不重复计
      allNotes.push(fresh)
      logDebug('save', '提示原文：', fresh)
    }
    // 主判定取第一条匹配的（成功/拒绝），不匹配的留在 notes
    const primary = defaultTo(
      freshList.find((t) => /成功|已保存/.test(t)),
      freshList.find((t) => /失败|不得|超过|超限|不能|请先|请输入|错误|限制|太大|太长|过长|过多|敏感|违规/.test(t)),
    )
    if (primary != null && primary === freshList[0]) {
      await delay(800) // 提示出现后留时间让保存管线收尾
      if (/成功|已保存/.test(primary)) return { outcome: 'saved', toast: primary, notes: allNotes }
      return { outcome: 'rejected', toast: primary, notes: allNotes }
    }
    if (useContent) {
      const cur = await getEditorHtml()
      if (cur !== '' && cur !== baselineHtml) {
        if (cur === lastChanged) {
          logTs('save', `内容早退：+${Date.now() - started}ms 内容已变化且稳定（微信保存成功常无提示）`)
          // 晚到提示捕获窗：图片保存失败等资产迁移警告常在内容变化之后才弹
          // ——早退一走 toast 扫描就停了，晚到的全部漏掉（2026-10-13 实测
          // data:URI 背景图的「图片保存失败」提示就是这样丢的）。多等 2 秒
          // 做两轮终扫，不拖总时长但给警告一个被看到的窗口
          for (let late = 0; late < 4; late++) {
            await delay(500)
            const lateList = scanToasts().filter((t) => !existed.has(t))
            for (const lt of lateList) {
              existed.add(lt)
              allNotes.push(lt)
              logDebug('save', '晚到提示：', lt)
            }
          }
          return { outcome: 'saved', toast: '（内容变化判定——微信保存成功常无任何提示）', notes: allNotes }
        }
        lastChanged = cur
      } else {
        unchangedStreak += 1
        if (unchangedStreak >= 8) {
          logTs('save', `内容早退：+${Date.now() - started}ms 连续 8 轮无变化（保存无改动或未执行，以导入日志判定为准）`)
          return { outcome: 'clicked', toast: '（约 3 秒无内容变化——保存可能无改动或未执行，以导入日志判定为准）', notes: allNotes }
        }
      }
    }
  }
  return { outcome: 'clicked', toast: '', notes: allNotes }
}
