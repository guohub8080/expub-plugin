/**
 * entrypoints/wechat.content.ts —— 微信编辑器侧的内容脚本（原 content-wechat.js，
 * 逻辑不变）。文件名遵循 WXT 约定 <name>.content.<ext>。
 *
 * 职责：把 ExPub 辅助面板嵌入编辑器左侧栏（#js_side_article_list，「新建内容」
 * 与「历史版本」之间的空隙）。「一键导入」读取 expubgo 侧「发送至插件」暂存
 * 进 browser.storage.local 的数据，按顺序填充 标题 / 摘要 / 正文。
 * 另含「方形封面（1:1）预览」：在大图封面下方插入只读预览卡（见文内该节
 * 注释——crop-hook / vue-state / 近似 三层降级，绝不写微信任何状态）。
 *
 * 新版编辑器 DOM（已验证，appmsg_edit_v2）：
 * - 标题：ProseMirror contenteditable（.ProseMirror[data-placeholder="请在这里输入标题"]）
 * - 正文：另一个 ProseMirror（无 data-placeholder，min-height ~570px）
 * - 摘要：#js_description textarea（name="digest"，Vue 受控，maxlength 120）
 * 旧版 UEditor 选择器（#title / #digest / .edui-body-container）保留作兜底。
 *
 * 正文填充策略（首选 → 回退）：
 * - 首选：编辑器自身的 JSAPI（window.__MP_Editor_JSAPI__，经主世界的
 *   page-bridge.content.ts 中转）——mp_editor_set_content 走编辑器的
 *   ProseMirror 管线，文档状态一致、无攻防、保存读到的就是正确内容
 * - 回退：源级 DOM 替换（el.innerHTML = html，绕过富文本消毒管线——交互式
 *   SVG 之类的原生标签原样落地）+ 代码锁 + 保存钩子；仅在 JSAPI 不可用时启用
 * - 标题：两种情况下都走源级替换（普通 contenteditable / textarea）
 * - 摘要 textarea：原生 setter 赋值 + 派发 input/change（触发 Vue 状态同步）
 */
import { browser } from 'wxt/browser'
import { delay } from 'es-toolkit'
import { isString, isNumber, isNotNil } from 'es-toolkit/predicate'
import { defaultTo, isArray } from 'es-toolkit/compat'
import {
  MP_INVOKE_EVENT,
  MP_RESULT_EVENT,
  COVER_QUERY_EVENT,
  COVER_RESULT_EVENT,
  COVER_UPDATED_EVENT,
  STORAGE_KEY_PENDING,
  type MpApiName,
  type MpResult,
  type PendingInject,
  type CoverProbe,
  type CoverQueryResult,
} from '@lib/messages'

interface MpInvokeOutcome {
  ok: boolean
  value?: unknown
  error?: string
}

export default defineContentScript({
  matches: ['*://mp.weixin.qq.com/*'],
  runAt: 'document_idle',
  main() {
    // ── 填充原语 ──

    /** 给 textarea 赋值并触发框架事件（Vue/React 受控字段需要原生 setter） */
    function setNativeValue(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
      const setter = Object.getOwnPropertyDescriptor(
        el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
        'value',
      )?.set
      setter?.call(el, value)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    }

    /** 标题编辑器：新版 = 标题 ProseMirror；旧版 = #title textarea */
    function findTitleEditor(): HTMLElement | null {
      const pm = [...document.querySelectorAll<HTMLElement>('.ProseMirror[contenteditable="true"]')]
        .find(el => (el.dataset.placeholder ?? '').includes('标题'))
      return pm ?? document.querySelector<HTMLElement>('#title')
    }

    /** 正文编辑器：CDP 验证过的锚点 = 正文 ProseMirror（无 data-placeholder，
        class ProseMirror-hideselection）；兜底 = 可见的 contenteditable 中内容
        最多的那个（排除标题——正文永远文本最多） */
    function findBodyEditor(): HTMLElement | null {
      const title = findTitleEditor()
      const exact = document.querySelector<HTMLElement>('.ProseMirror:not([data-placeholder])')
      if (exact && exact !== title) return exact
      const candidates = [...document.querySelectorAll<HTMLElement>('[contenteditable="true"]')]
        .filter(el => el !== title && el.offsetParent !== null)
      if (candidates.length === 0) return null
      return candidates.sort((a, b) => (b.textContent ?? '').length - (a.textContent ?? '').length)[0] ?? null
    }

    /** 摘要输入框：新版 = #js_description；旧版 = #digest */
    function findDigestEditor(): HTMLElement | null {
      return document.querySelector<HTMLElement>('#js_description') ?? document.querySelector<HTMLElement>('#digest')
    }

    /** 摘要可能藏在折叠区里：找不到输入框时点一下「摘要」标签展开 */
    async function tryExpandDigest() {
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
    function replaceSource(el: HTMLElement, html: string, { asText = false } = {}) {
      el.focus()
      if (asText) el.textContent = html
      else el.innerHTML = html
      // 普通 Event('input') PM 不认（视图同步会回滚）——必须是
      // InputEvent + inputType + change，与正文导入使用同一套写入原则
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertHTML', data: null }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    }

    // ── 编辑器 JSAPI 通道（正文写入首选路线） ──
    // 编辑器页面自带一个内部桥接对象：
    //   window.__MP_Editor_JSAPI__.invoke({ apiName, apiParam, sucCb, errCb })
    // 调用走编辑器自身的 ProseMirror 管线，文档状态一致——无视图同步攻防、
    // 无需锁、保存读到的就是正确内容。该 API 内部且未文档化，微信改版可能
    // 变——因此保留下面的 DOM + 代码锁回退。对象活在页面主世界，本隔离世界
    // 脚本看不见，调用经 page-bridge.content.ts（另一条 world:"MAIN" 的
    // content_scripts 条目）以 CustomEvent 中转，detail 为 JSON 字符串
    // （跨世界安全的载荷形态）。

    let mpRequestId = 0

    function invokeMpEditorApi(apiName: MpApiName, apiParam: Record<string, unknown> = {}, timeoutMs = 8000): Promise<MpInvokeOutcome> {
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
    async function editorJsapiReady(): Promise<boolean> {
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
      const c = strictLock.canonicalHtml ?? ''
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
    async function waitForStableDoc(): Promise<boolean> {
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
    async function clearBody(): Promise<'jsapi' | 'lock'> {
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
    async function writeBody(html: string): Promise<'jsapi' | 'lock'> {
      disarmStrictLock()
      if (await editorJsapiReady()) {
        const result = await invokeMpEditorApi('mp_editor_set_content', { content: html }, 8000)
        if (result.ok) return 'jsapi'
      }
      armStrictLock(html)
      return 'lock'
    }

    // ── 侧栏内嵌面板（js_side_article_list：「新建内容」与「历史版本」之间） ──
    // 全内联样式自绘；不复用微信任何 class（复用会被其上下文样式污染）；
    // 观感对齐侧栏卡片。

    const EXPUB_PANEL_ID = 'expubgo-side-panel'

    interface PanelRefs {
      panel: HTMLDivElement
      status: HTMLDivElement
      snapshotText: HTMLDivElement
      titleText: HTMLDivElement
      subtitleText: HTMLDivElement
      btn: HTMLButtonElement
      btnClear: HTMLButtonElement
      btnGetSource: HTMLButtonElement
      btnClearPending: HTMLButtonElement
      bigShot: HTMLDivElement
      smallShot: HTMLDivElement
      bigEmpty: HTMLSpanElement
      smallEmpty: HTMLSpanElement
    }

    function createSidePanel() {
      const panel = document.createElement('div')
      panel.id = EXPUB_PANEL_ID
      // 先 all:unset 切断微信全局样式渗入，再逐项写自己的样式
      //（硬编码，不依赖微信任何 class）
      panel.style.all = 'unset'
      panel.style.display = 'block'
      panel.style.boxSizing = 'border-box'
      panel.style.margin = '12px 0 0'
      panel.style.background = '#fff'
      panel.style.border = '1px solid #e7e7eb'
      panel.style.borderRadius = '4px'
      panel.style.padding = '10px'
      panel.style.fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
      panel.style.fontSize = '12px'
      panel.style.color = '#333'

      // 头部行：左 = 图标 + 微信草稿箱；右 = 「清空」= 清空暂存区（≠ 操作列
      // 里的「清空编辑器」——前者只抹 pendingInject，编辑器内容不动）。
      // 头部与正文以灰色分界线隔开
      const header = document.createElement('div')
      // 间距栅格统一 10px 基准：面板 padding、块间距、块内 gap 全部 10px
      header.style.cssText = `display:flex;align-items:center;gap:6px;font-weight:600;font-size:13px;color:#333;margin:0 -10px 10px;padding:0 10px 10px;border-bottom:1px solid #e7e7eb;`
      header.innerHTML = `
        <svg width="16" height="16" viewBox="0 0 595.3 596.1" xmlns="http://www.w3.org/2000/svg" style="flex-shrink:0;">
          <path fill="#fff" d="M297.6,20.3L51.6,162.3v284.1l246,142,246-142V162.3L297.6,20.3Z"/>
          <path fill="#1976D2" d="M106.3,225.4v189.4l164,94.7v-189.4l-164-94.7ZM243,51.8l54.7-31.6,246,142v31.6l-218.7,126.3v189.4s164-94.7,164-94.7v-63.1l-109.3,63.1v-63.1l164-94.7v189.4s-246,142-246,142L51.6,446.4V162.3l27.3-15.8,218.7,126.3,164-94.7L243,51.8Z"/>
          <polygon fill="#4DD0E1" points="79 146.5 297.6 20.3 297.6 272.8 79 146.5"/>
        </svg>
        <span>微信草稿箱</span>
      `
      const btnClearPending = document.createElement('button')
      btnClearPending.type = 'button'
      btnClearPending.textContent = '清空'
      btnClearPending.title = '清空暂存区（编辑器内容不动）'
      btnClearPending.style.cssText = `
        margin-left:auto;border:none;background:none;padding:3px 8px;
        font-size:11px;color:#999;font-weight:400;font-family:inherit;
        line-height:1;cursor:pointer;border-radius:4px;transition:color .2s;
      `
      btnClearPending.onmouseenter = () => { btnClearPending.style.color = '#fa5151' }
      btnClearPending.onmouseleave = () => { btnClearPending.style.color = '#999' }
      header.appendChild(btnClearPending)

      // 操作反馈区（导入/清空结果文案，由各操作流程自管，refreshStatus 不碰）。
      // 放在面板底部：反馈出现时不挤压上方的快照（标题/副标题/封面）
      const status = document.createElement('div')
      status.style.cssText = `color:#1976D2;font-size:12px;line-height:1.6;margin-top:0;min-height:0;word-break:break-all;`
      setFeedback(status, '')

      // 快照文字区：标题 + 副标题（pendingInject 定格，与封面快照同语义；
      // 各最多两行省略，无暂存时整块隐藏）
      const mkClampText = (fontSize: number, color: string, weight: number) => {
        const el = document.createElement('div')
        el.style.cssText = `display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;font-size:${fontSize}px;line-height:1.5;color:${color};font-weight:${weight};word-break:break-all;`
        return el
      }
      const snapshotText = document.createElement('div')
      // 标题/副标题块（封面行之下，整宽）：初始 display:none，有文字时置 flex。
      // 块间距 10px；标题→副标题刻意收紧到 5px（半格，视觉成组）
      snapshotText.style.cssText = `flex-direction:column;margin-bottom:10px;display:none;`
      const titleText = mkClampText(13, '#333', 600)
      const subtitleText = mkClampText(11, '#999', 400)
      subtitleText.style.marginTop = '5px'

      // 封面快照（零文字标注）：大图 2.35:1 + 小图 1:1 **等高并排**。等高由
      // 算术保证：行宽 W、行高 H 满足 2.35H + H + gap(10px) = W，故小图宽
      // 直接取 calc((100% - 10px)/3.35)（= H），大图 flex:1 吃剩余（= 2.35H），
      // 两图比例恒成立、高度恒相等。数据 = 暂存快照（pendingInject.cover 在
      // expubgo 发送那一刻定格；渲染在 refreshStatus）。无封面=居中灰字占位
      const mkShot = (extra: string) => {
        const el = document.createElement('div')
        el.style.cssText = `display:flex;align-items:center;justify-content:center;${extra}background:#f2f2f2 no-repeat;border-radius:3px;border:1px solid #eee;`
        const empty = document.createElement('span')
        empty.style.cssText = `font-size:11px;color:#bbb;`
        empty.textContent = '无封面'
        el.appendChild(empty)
        return { el, empty }
      }
      const big = mkShot(`flex:1;min-width:0;aspect-ratio:2.35/1;`)
      const bigShot = big.el
      const bigEmpty = big.empty
      const small = mkShot(`flex-shrink:0;width:calc((100% - 10px)/3.35);aspect-ratio:1/1;`)
      const smallShot = small.el
      const smallEmpty = small.empty

      // 按钮行：同一行，清空编辑器自然宽度**靠左**、一键导入自然宽度靠右
      //（space-between 拉开两端，都不拉伸）
      const mkSecondaryBtn = (text: string) => {
        const b = document.createElement('button')
        b.type = 'button'
        b.textContent = text
        b.style.cssText = `
          display:inline-flex;align-items:center;justify-content:center;
          flex-shrink:0;height:34px;padding:0 14px;
          border:1px solid #dcdcdc;border-radius:4px;
          background:#fff;color:#666;font-size:13px;font-weight:500;
          cursor:pointer;font-family:inherit;line-height:1;
          transition:border-color .2s,color .2s;
        `
        b.onmouseenter = () => { b.style.borderColor = '#07c160'; b.style.color = '#07c160' }
        b.onmouseleave = () => { b.style.borderColor = '#dcdcdc'; b.style.color = '#666' }
        return b
      }
      const btnClear = mkSecondaryBtn('清空编辑器')
      // 获取源码 = 反向通道：把编辑器**此刻**的真实内容整体拷到剪贴板。
      // 场景是保存后微信可能改写样式（规范化），需要把「微信现在实际有的」
      // HTML 取回来比对/回填 expubgo——刻意无视暂存与导入历史，只读现态
      const btnGetSource = mkSecondaryBtn('获取源码')
      btnGetSource.title = '复制编辑器当前全部 HTML 到剪贴板（无视暂存，只读编辑器现态）'

      const btn = document.createElement('button')
      btn.type = 'button'
      btn.textContent = '一键导入'
      btn.style.cssText = `
        display:inline-flex;align-items:center;justify-content:center;
        flex-shrink:0;height:34px;padding:0 18px;
        border:none;border-radius:4px;
        background:#e7e7eb;color:#aaa;font-size:13px;font-weight:500;
        cursor:not-allowed;font-family:inherit;line-height:1;
        transition:background .2s;
      `
      btn.disabled = true
      btn.onmouseenter = () => { if (!btn.disabled) btn.style.background = '#06ad56' }
      btn.onmouseleave = () => { if (!btn.disabled) btn.style.background = '#07c160' }

      // 正文装配：封面行（大图 + 小图等高并排）→ 标题/副标题 → 按钮列
      //（清空编辑器上 / 一键导入下）→ 操作反馈
      const coverRow = document.createElement('div')
      coverRow.style.cssText = `display:flex;gap:10px;align-items:stretch;margin-bottom:10px;`
      coverRow.appendChild(bigShot)
      coverRow.appendChild(smallShot)

      snapshotText.appendChild(titleText)
      snapshotText.appendChild(subtitleText)

      const buttonRow = document.createElement('div')
      // 左簇 = 获取源码 + 清空编辑器（自然宽、gap 成组），一键导入 margin-left:auto 靠右
      buttonRow.style.cssText = `display:flex;gap:10px;align-items:stretch;`
      btn.style.marginLeft = 'auto'
      buttonRow.appendChild(btnGetSource)
      buttonRow.appendChild(btnClear)
      buttonRow.appendChild(btn)

      panel.appendChild(header)
      panel.appendChild(coverRow)
      panel.appendChild(snapshotText)
      panel.appendChild(buttonRow)
      panel.appendChild(status)
      return { panel, status, snapshotText, titleText, subtitleText, btn, btnClear, btnGetSource, btnClearPending, bigShot, smallShot, bigEmpty, smallEmpty }
    }

    /** 操作反馈统一写入口：有文案 = 与按钮行拉开 10px；清空 = 连 margin 一起
     *  收掉——否则空的反馈区留着 margin，和面板 padding-bottom 叠成双倍底距 */
    function setFeedback(status: HTMLDivElement, msg: string, color = '#1976D2', asHtml = false) {
      if (asHtml) status.innerHTML = msg
      else status.textContent = msg
      status.style.color = color
      status.style.marginTop = msg ? '10px' : '0'
    }

    /** 切换按钮可用态：有暂存 = 微信绿可点；无 = 灰置 */
    function setBtnEnabled(btn: HTMLButtonElement, enabled: boolean) {
      btn.disabled = !enabled
      if (enabled) {
        btn.style.background = '#07c160'
        btn.style.color = '#fff'
        btn.style.cursor = 'pointer'
      } else {
        btn.style.background = '#e7e7eb'
        btn.style.color = '#aaa'
        btn.style.cursor = 'not-allowed'
      }
    }

    /** 刷新快照（标题/副标题/封面）+ 导入按钮可用态 + 头部「清空」按钮显隐。
        全部只依赖 storage 里的 pendingInject——快照在 expubgo 发送那一刻定格，
        编辑器后续怎么改都与这里无关；操作反馈区（status）由各操作流程自管 */
    async function refreshStatus(btn: HTMLButtonElement | null) {
      const { pendingInject } = await browser.storage.local.get(STORAGE_KEY_PENDING) as { pendingInject?: PendingInject }
      if (pendingInject) {
        // 头部「清空」= 清空暂存区，只在有暂存时有意义
        if (panelRefs) panelRefs.btnClearPending.style.display = ''
        // 快照文字：标题（两行省略）+ 副标题（两行省略）——textContent 赋值天然防注入
        if (panelRefs) {
          panelRefs.titleText.textContent = pendingInject.title ?? ''
          panelRefs.subtitleText.textContent = pendingInject.subtitle ?? ''
          const hasText = (pendingInject.title ?? '') !== '' || (pendingInject.subtitle ?? '') !== ''
          panelRefs.snapshotText.style.display = hasText ? 'flex' : 'none'
        }
        const age = Math.floor((Date.now() - pendingInject.timestamp) / 1000)
        const ageStr = age < 60 ? `${age}秒前` : `${Math.floor(age / 60)}分钟前`
        console.info(`[expubgo-panel] 暂存就绪：《${pendingInject.title ?? ''}》· ${ageStr}前`)
        // 封面快照：pendingInject.cover 的归一化坐标 + 原图本地渲染（与微信
        // crop 几何一致；坐标缺失 = 官方默认居中）。无封面 = 居中灰字占位
        if (panelRefs) {
          const cover = pendingInject.cover
          if (cover?.oriImgUrl) {
            const bigCrop = normalizeCrop(cover.picCrop_235_1)
            const smallCrop = normalizeCrop(cover.picCrop_1_1)
            applyCropBackground(panelRefs.bigShot, cover.oriImgUrl, bigCrop)
            applyCropBackground(panelRefs.smallShot, cover.oriImgUrl, smallCrop)
            panelRefs.bigEmpty.style.display = 'none'
            panelRefs.smallEmpty.style.display = 'none'
            // 任一比例坐标缺失 + 组合图：快照与导入行为对齐（缺哪个补哪个，
            // 已声明的尊重原值）——异步探测 AR 后渲染，防错位守卫：仅当面板
            // 仍显示同一张图时才覆盖
            if (!isNotNil(bigCrop) || !isNotNil(smallCrop)) {
              const url = cover.oriImgUrl
              void probeImageAspect(url).then((ar) => {
                const combined = isNotNil(ar) ? combinedCoverCrops(ar) : null
                if (!isNotNil(combined) || !panelRefs) return
                if (!panelRefs.bigShot.style.backgroundImage.includes(url.slice(0, 60))) return
                applyCropBackground(panelRefs.bigShot, url, isNotNil(bigCrop) ? bigCrop : combined.big)
                applyCropBackground(panelRefs.smallShot, url, isNotNil(smallCrop) ? smallCrop : combined.small)
              })
            }
          } else {
            panelRefs.bigShot.style.backgroundImage = 'none'
            panelRefs.smallShot.style.backgroundImage = 'none'
            panelRefs.bigEmpty.style.display = ''
            panelRefs.smallEmpty.style.display = ''
          }
        }
        if (btn) setBtnEnabled(btn, true)
      } else {
        if (panelRefs) {
          panelRefs.btnClearPending.style.display = 'none'
          panelRefs.snapshotText.style.display = 'none'
          panelRefs.bigShot.style.backgroundImage = 'none'
          panelRefs.smallShot.style.backgroundImage = 'none'
          panelRefs.bigEmpty.style.display = ''
          panelRefs.smallEmpty.style.display = ''
        }
        if (btn) setBtnEnabled(btn, false)
      }
    }

    /** 数一下当前可见的 weui-desktop 弹窗（用于「点击后是否新弹了确认框」
        的前后对比——只确认由我们自己触发的弹窗，绝不误点既有弹窗） */
    function visibleDialogCount(): number {
      return [...document.querySelectorAll<HTMLElement>('.weui-desktop-dialog__wrapper, .weui-desktop-dialog')]
        .filter(el => el.offsetParent !== null).length
    }

    /**
     * 尽力移除封面。事实背景（查证结论，2026-10）：微信编辑器**不提供移除
     * 封面的入口**——官方仅支持替换/裁剪（hover 只有「修改」「换一张」），
     * JSAPI 也只有 change_cover 无 remove，全网自动化项目均未找到删除控件。
     * 策略 = 尽力探测 + 如实报告：
     * - 没设封面 → 视为已清（removed）
     * - 找到疑似移除控件（class 线索或「删除/移除/清除封面」文案）→ 点击；
     *   若因此**新弹出**确认框则点其主按钮；以大图预览 URL 消失判成功
     * - 找不到/没生效 → not-found / failed（调用方如实展示；残留封面会被
     *   下次「一键导入」的 change_cover 直接覆盖，主流工作流里无害）
     */
    async function tryClearCover(): Promise<'removed' | 'not-found' | 'failed'> {
      const coverArea = document.querySelector('#js_cover_area')
      if (!coverArea) return 'not-found'
      const bigPreview = coverArea.querySelector<HTMLElement>('.js_cover_preview_new')
      if (!bigPreview || !extractBgUrl(bigPreview)) return 'removed' // 本来就没封面

      // 候选控件：class 线索（js_del_cover 等未见实证，防御性枚举）+ 精确文案匹配
      const byText = [...coverArea.querySelectorAll<HTMLElement>('a, button, span, div')]
        .find(el => /删除封面|移除封面|清除封面/.test((el.textContent ?? '').replace(/\s+/g, '')))
      const del = byText
        ?? coverArea.querySelector<HTMLElement>('.js_del_cover, .js_delCover, .js_delete_cover, .js_remove_cover')
      if (!del) return 'not-found'

      const dialogsBefore = visibleDialogCount()
      del.click()
      await delay(600)
      // 仅当**我们的点击**新弹出了确认框才点其主按钮
      if (visibleDialogCount() > dialogsBefore) {
        const confirmBtn = [...document.querySelectorAll<HTMLElement>(
          '.weui-desktop-dialog__wrapper .weui-desktop-btn_primary, .weui-desktop-dialog .weui-desktop-btn_primary',
        )].filter(el => el.offsetParent !== null).pop()
        confirmBtn?.click()
        await delay(600)
      }
      const stillThere = extractBgUrl(document.querySelector('#js_cover_area .js_cover_preview_new'))
      console.info('[expubgo-clear] 封面移除探测：点击了候选控件，结果 =', stillThere ? '未生效' : '已移除')
      return stillThere ? 'failed' : 'removed'
    }

    /** 清空编辑器：抹掉标题、正文、摘要、封面——正文走与导入相同的 JSAPI 优先
        引擎，标题/摘要走相同 DOM 原语，封面尽力移除（微信无删除入口，如实报告） */
    async function doClearEditor(status: HTMLDivElement) {
      try {
        // 分片初始化未稳时动手会被还在灌入的分片淹没（已验证的坑）
        if (!(await waitForStableDoc())) {
          setFeedback(status, '编辑器仍在初始化（内容分片加载中），稍等几秒再点', '#C62828')
          return
        }
        const cleared: string[] = []
        let coverNote = ''
        // 1. 先正文：JSAPI set_content 一步到位走编辑器自身管线
        //   （回退：DOM 路线锁 + 空壳）
        await clearBody()
        cleared.push('正文')
        // 2. 标题（同一套源替换原语）
        const titleEl = findTitleEditor()
        if (titleEl) {
          if (titleEl.tagName === 'TEXTAREA') setNativeValue(titleEl as HTMLTextAreaElement, '')
          else replaceSource(titleEl, '', { asText: true })
          cleared.push('标题')
        }
        // 3. 摘要（可能藏在折叠区；展开等待放最后）
        await tryExpandDigest()
        const digestEl = findDigestEditor()
        if (digestEl) {
          setNativeValue(digestEl as HTMLTextAreaElement, '')
          cleared.push('摘要')
        }
        // 4. 封面（尽力而为 + 如实报告；详见 tryClearCover 注释）
        const coverOutcome = await tryClearCover()
        if (coverOutcome === 'removed') cleared.push('封面')
        else if (coverOutcome === 'not-found') {
          coverNote = '<br><span style="color:#B26A00;">封面未能移除：微信编辑器无删除入口（仅支持换图）；下次一键导入会直接覆盖</span>'
        } else {
          coverNote = '<br><span style="color:#B26A00;">封面移除未生效（已尝试），可手动换图或等下次导入覆盖</span>'
        }
        setFeedback(status, `已清空：${cleared.join('、') || '无可清区域'}${coverNote}`, '#1976D2', true)
        // 封面若被移除，方图预览同步隐藏（sync 内部自判有无封面）
        if (coverOutcome === 'removed') void syncSquarePreview()
        // 反馈自清（暂存胶囊/封面快照是独立区域，不受影响）
        setTimeout(() => { setFeedback(status, '') }, 3000)
      } catch (err) {
        console.error('[expubgo-clear]', err)
        setFeedback(status, `清空失败：${(err as Error).message}`, '#C62828')
      }
    }

    /** 取消暂存：只清除插件内部的 pendingInject；编辑器当前内容不动 */
    async function doCancelPending(status: HTMLDivElement, btn: HTMLButtonElement) {
      try {
        await browser.storage.local.remove(STORAGE_KEY_PENDING)
        // 先让胶囊/快照/按钮落定（storage 事件也会触发一次刷新），再写反馈
        await refreshStatus(btn)
        setFeedback(status, '已取消暂存（编辑器内容未动）', '#1976D2')
        setTimeout(() => { setFeedback(status, '') }, 3000)
      } catch (err) {
        console.error('[expubgo-cancel]', err)
        setFeedback(status, `取消失败：${(err as Error).message}`, '#C62828')
      }
    }

    async function doImport(btn: HTMLButtonElement, status: HTMLDivElement) {
      const original = btn.textContent
      try {
        btn.textContent = '导入中…'
        btn.disabled = true

        const { pendingInject } = await browser.storage.local.get(STORAGE_KEY_PENDING) as { pendingInject?: PendingInject }
        if (!pendingInject) {
          setFeedback(status, '没有暂存数据：请先在 expubgo 点「发送至插件」', '#C62828')
          btn.textContent = original
          btn.disabled = false
          return
        }

        const { title, subtitle, html } = pendingInject
        const filled: string[] = []
        const missed: string[] = []

        // 初始化稳定检查（分片加载中途动手会被淹没）
        if (!(await waitForStableDoc())) {
          setFeedback(status, '编辑器仍在初始化（内容分片加载中），稍等几秒再点', '#C62828')
          btn.textContent = original
          btn.disabled = false
          return
        }

        // 1. 先正文：JSAPI set_content = 走编辑器自身管线的整体替换
        //   （回退：DOM 路线直写 + 代码锁）
        if (html) {
          await writeBody(html)
          filled.push('正文')
        } else {
          missed.push('正文')
        }

        // 2. 标题（ProseMirror 或旧版 #title）——同一套源替换原语
        const titleEl = findTitleEditor()
        if (titleEl && title) {
          if (titleEl.tagName === 'TEXTAREA') {
            setNativeValue(titleEl as HTMLTextAreaElement, title)
          } else {
            replaceSource(titleEl, title, { asText: true })
          }
          filled.push('标题')
        } else {
          missed.push('标题')
        }

        // 3. 摘要（#js_description 或旧版 #digest；可能藏在折叠区，展开等待放最后）
        await tryExpandDigest()
        const digestEl = findDigestEditor()
        if (digestEl && subtitle) {
          setNativeValue(digestEl as HTMLTextAreaElement, subtitle.slice(0, 120))
          filled.push('摘要')
        } else if (subtitle) {
          missed.push('摘要')
        }

        // 4. 封面（v3 载荷，外壳配置了封面才携带）：官方 JSAPI mp_editor_change_cover
        //    ——picCrop_* 为微信归一化坐标原样透传，缺失的比例按官方规则居中裁剪。
        //    域名护栏（纵深防御，外壳侧 coverUrlValid 已把一道）：仅微信图床可进 JSAPI
        if (pendingInject.cover?.oriImgUrl) {
          const c = pendingInject.cover
          let coverUrlOk = false
          try {
            const u = new URL(c.oriImgUrl)
            coverUrlOk = (u.protocol === 'http:' || u.protocol === 'https:')
              && (u.hostname === 'qpic.cn' || u.hostname.endsWith('.qpic.cn'))
          } catch { /* 非法 URL——按未通过处理 */ }
          if (!coverUrlOk) {
            missed.push('封面（非微信图床链接，已跳过）')
          } else {
            const coverParam: Record<string, unknown> = { oriImgUrl: c.oriImgUrl }
            if (isNotNil(c.picCrop_235_1)) coverParam.picCrop_235_1 = c.picCrop_235_1
            if (isNotNil(c.picCrop_1_1)) coverParam.picCrop_1_1 = c.picCrop_1_1
            // 任一比例坐标缺失就探测（载荷可只带一半坐标，如只带 picCrop_235_1
            // 主图没裁次图；组合图 AR≈3.35 的官方居中默认会裁到拼接缝，缺哪个
            // 补哪个——已声明的坐标一律尊重不覆盖。探测失败则缺的保持缺失 =
            // 微信官方居中，不阻断导入）
            if (!isNotNil(c.picCrop_235_1) || !isNotNil(c.picCrop_1_1)) {
              const ar = await probeImageAspect(c.oriImgUrl)
              const combined = isNotNil(ar) ? combinedCoverCrops(ar) : null
              if (isNotNil(combined)) {
                if (!isNotNil(coverParam.picCrop_235_1)) coverParam.picCrop_235_1 = combined.big
                if (!isNotNil(coverParam.picCrop_1_1)) coverParam.picCrop_1_1 = combined.small
                console.info('[expubgo-import] 组合封面图智能默认补齐缺失坐标（AR=', ar, '）')
              }
            }
            const coverResult = await invokeMpEditorApi('mp_editor_change_cover', coverParam, 10000)
            if (coverResult.ok) {
              filled.push('封面')
              setTimeout(() => void syncSquarePreview(), 800)
            } else {
              missed.push(`封面（${defaultTo(coverResult.error, '未知错误')}）`)
            }
          }
        }

        // 暂存刻意保留：不自动清除——文章可反复导入/比对；「取消暂存」
        // 按钮才是显式清除

        const missedTip = missed.length ? `<br><span style="color:#C62828;">未填充：${missed.join('、')}</span>` : ''
        setFeedback(status, `已导入${filled.join('、')}${missedTip}`, '#2E7D32', true)
        btn.textContent = '✓ 已导入'
        btn.style.background = '#2E7D32'

        setTimeout(() => {
          btn.textContent = original
          btn.disabled = false
          setFeedback(status, '')
          void refreshStatus(btn)
        }, 3000)
      } catch (err) {
        console.error('[expubgo-import]', err)
        setFeedback(status, `导入失败：${(err as Error).message}`, '#C62828')
        btn.textContent = original
        btn.disabled = false
      }
    }

    /** 复制文本到剪贴板：优先 navigator.clipboard（面板按钮点击自带用户激活），
     *  回退 execCommand + 离屏 textarea（旧环境/权限受限场景） */
    async function copyToClipboard(text: string): Promise<boolean> {
      try {
        await navigator.clipboard.writeText(text)
        return true
      } catch { /* 权限/焦点不满足——走回退 */ }
      try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;'
        document.body.appendChild(ta)
        ta.focus()
        ta.select()
        const ok = document.execCommand('copy')
        ta.remove()
        return ok
      } catch {
        return false
      }
    }

    /** 获取源码（反向通道）：无视暂存与导入历史，把编辑器**此刻**的全部
     *  HTML 复制到剪贴板。场景：保存后微信可能改写样式，点一下把「微信现在
     *  实际有的」取回来。首选 mp_editor_get_content（走编辑器自身管线，与
     *  保存所见一致；返回值兼容 string / {content} / {html} 三种形状），
     *  JSAPI 不可用回退正文根节点 innerHTML。 */
    async function doGetSourceHtml(status: HTMLDivElement) {
      try {
        setFeedback(status, '正在读取编辑器当前内容…', '#1976D2')
        // 初始化未稳时读取会拿到半截内容（与写入同理的坑）
        if (!(await waitForStableDoc())) {
          setFeedback(status, '编辑器仍在初始化，稍等几秒再点', '#C62828')
          return
        }
        let html = ''
        if (await editorJsapiReady()) {
          const result = await invokeMpEditorApi('mp_editor_get_content', {}, 8000)
          if (result.ok) {
            const value = result.value
            if (isString(value)) html = value
            else if (value && typeof value === 'object') {
              const obj = value as Record<string, unknown>
              const candidate = defaultTo(obj.content, obj.html)
              if (isString(candidate)) html = candidate
            }
          }
        }
        if (!html) {
          const root = findBodyEditor()
          html = defaultTo(root?.innerHTML, '')
        }
        const textLen = html.replace(/<[^>]+>/g, '').trim().length
        if (!html || (textLen === 0 && !html.includes('<img'))) {
          setFeedback(status, '编辑器当前为空，无可获取的源码', '#C62828')
          setTimeout(() => { setFeedback(status, '') }, 3000)
          return
        }
        const copied = await copyToClipboard(html)
        if (copied) {
          const sizeText = html.length >= 10000
            ? `约 ${(html.length / 10000).toFixed(1)} 万字符`
            : `${html.length} 字符`
          setFeedback(status, `✓ 源码已复制到剪贴板（${sizeText}）`, '#2E7D32')
          console.info('[expubgo-source] 已复制编辑器现态 HTML', `${html.length} 字符`)
        } else {
          setFeedback(status, '剪贴板写入失败（页面失去焦点？重试一次）', '#C62828')
        }
        setTimeout(() => { setFeedback(status, '') }, 3000)
      } catch (err) {
        console.error('[expubgo-source]', err)
        setFeedback(status, `获取源码失败：${(err as Error).message}`, '#C62828')
        setTimeout(() => { setFeedback(status, '') }, 3000)
      }
    }

    /** 插入面板：侧栏 js_side_article_list，「新建内容」（#add_appmsg_container）
        与「历史版本」（remain_modify_count / js_editor_history_bar）之间的空隙 */
    let panelRefs: PanelRefs | null = null // storage 变化时直接刷新，免去 DOM 查询

    function mountPanel() {
      const sideList = document.querySelector('#js_side_article_list')
      if (!sideList) return
      if (document.getElementById(EXPUB_PANEL_ID)) return
      const { panel, status, snapshotText, titleText, subtitleText, btn, btnClear, btnGetSource, btnClearPending, bigShot, smallShot, bigEmpty, smallEmpty } = createSidePanel()
      // 宽度对齐侧栏原生卡片（实测坑：all:unset 后的块级面板默认占满容器
      // 宽，比卡片宽一圈、戳出侧栏挡住相邻区域）——读「新建内容」卡片的
      // 实际宽度跟随；读不到时退回保守固定值
      const siblingCard = sideList.querySelector('#add_appmsg_container') ?? sideList.firstElementChild
      const cardWidth = siblingCard ? Math.round(siblingCard.getBoundingClientRect().width) : 0
      panel.style.width = `${cardWidth > 0 ? cardWidth : 216}px`
      panel.style.maxWidth = '100%'
      // 插入锚点：remain_modify_count（历史区上方的间隔条）之前；找不到就
      // 追加到侧栏末尾
      const anchor = sideList.querySelector('.remain_modify_count') ?? sideList.querySelector('#js_editor_history_bar')?.parentElement
      if (anchor && anchor.parentElement === sideList) {
        sideList.insertBefore(panel, anchor)
      } else {
        sideList.appendChild(panel)
      }
      btn.onclick = () => void doImport(btn, status)
      btnClear.onclick = () => void doClearEditor(status)
      btnGetSource.onclick = () => void doGetSourceHtml(status)
      // 头部右上角「清空」= 清空暂存区（只抹 pendingInject，编辑器内容不动）
      btnClearPending.onclick = () => void doCancelPending(status, panelRefs?.btn ?? btn)
      panelRefs = { panel, status, snapshotText, titleText, subtitleText, btn, btnClear, btnGetSource, btnClearPending, bigShot, smallShot, bigEmpty, smallEmpty }
      void refreshStatus(btn)
    }

    /**
     * storage 变化实时联动：expubgo 侧「发送至插件」写入 pendingInject 的那
     * 一刻，本页面（编辑器）无需刷新即可感知——面板状态自动刷新并伴随边框
     * 高亮脉冲；消费（remove）后状态回落到「无」。
     */
    browser.storage.onChanged.addListener((changes, area) => {
      const change = changes[STORAGE_KEY_PENDING]
      if (area !== 'local' || !change) return
      if (!panelRefs || !document.getElementById(EXPUB_PANEL_ID)) return
      const { panel, btn } = panelRefs
      void refreshStatus(btn)
      if (change.newValue) {
        // 新数据到达：边框绿色闪烁两下
        panel.style.transition = 'box-shadow .4s'
        panel.style.boxShadow = '0 0 0 3px rgba(7, 193, 96, .55)'
        setTimeout(() => (panel.style.boxShadow = '0 0 0 3px rgba(7, 193, 96, .2)'), 400)
        setTimeout(() => (panel.style.boxShadow = '0 0 0 3px rgba(7, 193, 96, .55)'), 800)
        setTimeout(() => (panel.style.boxShadow = 'none'), 1200)
      }
    })

    // ── 方形封面（1:1）预览 —— 纯只读 DOM 注入（大图封面正下方） ──
    // 微信编辑器界面只显示 2.35:1 大图封面；次条/转发场景用的 1:1 方图在编辑期
    // **没有独立 URL**（数据模型 = 原图 + 裁剪坐标，证据链见 @lib/messages
    // 第 3 节）。本预览按三层降级还原，全程只读、绝不写微信任何状态：
    //   1. crop-hook：主世界捕获的微信真方图 URL（用户本会话确认过裁剪才有）
    //   2. vue-state：picCrop_1_1 坐标 + 原图 → 与微信服务端 crop_multi 同款
    //      几何运算本地渲染（像素级一致）
    //   3. 近似：大图预览图（其本身已是 2.35 裁剪版）居中裁剪，徽标注明「近似」
    // 仅在头条图文（#js_cover_area 带 setting-group__cover_primary）注入——
    // 次要图文微信自己会显示方图；预览卡挂在「封面和摘要」组内
    // content_main 的紧后兄弟（大图与摘要之下、组卡片之内、原创声明之上）。
    // 徽标颜色标明数据可信度（绿>蓝>琥珀）。

    const SQUARE_PREVIEW_ID = 'expubgo-square-cover-preview'

    interface SquarePreviewRefs {
      card: HTMLDivElement
      shot: HTMLDivElement
      badge: HTMLSpanElement
    }

    let squareRefs: SquarePreviewRefs | null = null

    function createSquarePreviewCard(): SquarePreviewRefs {
      const card = document.createElement('div')
      card.id = SQUARE_PREVIEW_ID
      // all:unset 切断微信样式渗入（与侧栏面板同规约），再逐项写回需要的。
      // 垂直堆叠布局：标题行 → 方图独立一行 → 说明文字——方图绝不与文字
      // 挤一排；width:100% 保证在块级上下文里独占大图封面下方的整行
      card.style.cssText = `
        all:unset; display:flex; flex-direction:column; align-items:flex-start;
        box-sizing:border-box; width:100%;
        margin-top:12px; padding:12px; gap:8px;
        background:#fafafa; border:1px dashed #e0e0e0; border-radius:4px;
        font-family:-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        color:#333;
      `
      const titleRow = document.createElement('div')
      titleRow.style.cssText = `display:flex; align-items:center; gap:6px; flex-wrap:wrap;`
      const title = document.createElement('span')
      title.textContent = '方形封面预览（1:1）'
      title.style.cssText = `font-size:12px; font-weight:600; color:#333;`
      const badge = document.createElement('span')
      badge.style.cssText = `font-size:10px; line-height:1; padding:3px 7px; border-radius:999px; background:#e8f5e9; color:#07c160; white-space:nowrap;`
      const shot = document.createElement('div')
      shot.style.cssText = `width:120px; height:120px; flex-shrink:0; background:#eee no-repeat; border-radius:3px;`
      const note = document.createElement('span')
      note.style.cssText = `font-size:11px; line-height:1.6; color:#999;`
      note.textContent = '次条 / 转发等场景展示的小图 · 仅供预览，不修改任何数据'
      titleRow.appendChild(title)
      titleRow.appendChild(badge)
      card.appendChild(titleRow)
      card.appendChild(shot)
      card.appendChild(note)
      return { card, shot, badge }
    }

    let coverQuerySeq = 0

    /** 向主世界桥接层发起封面探测（CustomEvent 往返；超时/无应答即探测失败） */
    function queryCoverProbe(timeoutMs = 2000): Promise<CoverProbe> {
      return new Promise((resolve) => {
        const requestId = `expubgo-cover-${Date.now()}-${++coverQuerySeq}`
        let settled = false
        const finish = (result: CoverProbe) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          document.removeEventListener(COVER_RESULT_EVENT, onResult)
          resolve(result)
        }
        const onResult = (event: Event) => {
          let data: CoverQueryResult | undefined
          try { data = JSON.parse((event as CustomEvent<string>).detail) } catch { return }
          if (!data || data.requestId !== requestId) return
          finish({
            source: data.source,
            squareUrl: data.squareUrl,
            wideUrl: data.wideUrl,
            vueMatches: data.vueMatches,
          })
        }
        const timer = setTimeout(() => finish({ source: 'none' }), timeoutMs)
        document.addEventListener(COVER_RESULT_EVENT, onResult)
        try {
          document.dispatchEvent(new CustomEvent(COVER_QUERY_EVENT, { detail: JSON.stringify({ requestId }) }))
        } catch {
          finish({ source: 'none' })
        }
      })
    }

    /** 从大图预览元素取 background-image URL（inline style 优先，computed 兜底） */
    function extractBgUrl(el: Element | null): string {
      const urlRe = /url\((['"]?)(.*?)\1\)/
      const inline = defaultTo(el?.getAttribute('style'), '')
      let m = inline.match(urlRe)
      if (m) return defaultTo(m[2], '')
      if (el) {
        m = getComputedStyle(el).backgroundImage.match(urlRe)
        if (m) return defaultTo(m[2], '')
      }
      return ''
    }

    // ── 组合封面图智能默认（与 expubgo ActionPanel 同源约定）──
    // 契约按载荷陈述（与上游内容方案无关——frontmatter 只是 MDX 方案的实现
    // 细节，别的方案没有它）：载荷可只带 cover.oriImgUrl 而缺裁剪坐标，也可只
    // 带一半（picCrop_235_1 / picCrop_1_1 任一）。组合封面图（主图 2.35:1 +
    // 次图 1:1 横向合并共用高度 → AR = 3.35）按官方居中默认裁会裁到两张图的
    // 拼接缝——正确裁法是主图取最左段、次图取最右段（宽度比 2.35 : 1）。
    // 上游（expubgo 裁剪编辑器）可能已落这套坐标，但没展开裁剪区的载荷不含
    // 坐标直达本插件——所以插件侧要会自己算、缺哪个补哪个（已声明的尊重不
    // 覆盖；±0.03 容差、mainFrac = 2.35/3.35，与 expubgo coverDefaultCrop
    // 一字不差）。
    const COVER_COMBINED_AR = 2.35 + 1

    /** 探测原图宽高比（mmbiz 直链；防盗链由 DNR 规则兜底，页面上下文可加载） */
    function probeImageAspect(url: string, timeoutMs = 6000): Promise<number | null> {
      return new Promise((resolve) => {
        const img = new Image()
        let settled = false
        const finish = (v: number | null) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(v)
        }
        const timer = setTimeout(() => finish(null), timeoutMs)
        img.onload = () => finish(img.naturalWidth > 0 && img.naturalHeight > 0 ? img.naturalWidth / img.naturalHeight : null)
        img.onerror = () => finish(null)
        img.src = url
      })
    }

    /** 组合图（AR≈3.35）默认裁法：主图左段 [0, mainFrac]、次图右段 [mainFrac, 1]。
     *  非组合图返回 null（保持坐标缺失 = 微信官方居中默认，不显式发坐标） */
    function combinedCoverCrops(ar: number): {
      big: [number, number, number, number]
      small: [number, number, number, number]
    } | null {
      if (Math.abs(ar - COVER_COMBINED_AR) >= 0.03) return null
      const mainFrac = 2.35 / COVER_COMBINED_AR
      return { big: [0, 0, mainFrac, 1], small: [mainFrac, 0, 1, 1] }
    }

    /** 把「原图 + 归一化裁剪矩形」渲染进正方形容器——与微信服务端 crop_multi
        同款几何：坐标是 0-1 占比，background-size 放大到 1/占比，位置把矩形
        左上角对到容器左上角。crop 缺失时按官方默认规则（居中最大正方形）。 */
    function applyCropBackground(node: HTMLDivElement, url: string, crop?: number[]) {
      node.style.backgroundImage = `url("${url}")`
      if (crop && crop.length === 4) {
        // 已过 normalizeCrop 校验（长度 4、全数字）；缺省值仅安抚类型系统的
        // noUncheckedIndexedAccess，正常路径不会取到默认值
        const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = crop
        const wFrac = Math.min(Math.max(x2 - x1, 1e-4), 1)
        const hFrac = Math.min(Math.max(y2 - y1, 1e-4), 1)
        node.style.backgroundSize = `${100 / wFrac}% ${100 / hFrac}%`
        // 占比 ≥ 1（整轴全选）时分母为 0——位置钉在 0%
        const posX = wFrac >= 1 ? 0 : (x1 / (1 - wFrac)) * 100
        const posY = hFrac >= 1 ? 0 : (y1 / (1 - hFrac)) * 100
        node.style.backgroundPosition = `${posX}% ${posY}%`
      } else {
        node.style.backgroundSize = 'cover'
        node.style.backgroundPosition = 'center'
      }
    }

    /** 校验 crop 值：长度 4、全数字、坐标落在 0-1 邻域 */
    function normalizeCrop(value: unknown): number[] | undefined {
      if (!isArray(value) || value.length !== 4) return void 0
      const nums = value.filter(isNumber)
      if (nums.length !== 4) return void 0
      return nums.every(n => n >= -0.001 && n <= 1.001) ? nums : void 0
    }

    const strOf = (obj: Record<string, unknown>, ...keys: string[]): string => {
      for (const key of keys) {
        const value = obj[key]
        if (isString(value) && value.length > 0) return value
      }
      return ''
    }

    /** 从 vue-state 探测结果里挑可用的渲染数据（优先级：已生成方图 URL >
        原图+坐标 > 原图 > 2.35 宽图） */
    function pickVueCover(probe: CoverProbe): {
      url: string
      crop?: number[]
      kind: 'square-url' | 'origin-crop' | 'origin-center' | 'wide'
    } | null {
      const matches = defaultTo(probe.vueMatches, [])
      for (const match of matches) {
        const square = strOf(match, 'cdn_1_1_url', 'cdn_1_1')
        if (square) return { url: square, kind: 'square-url' }
        const origin = strOf(match, 'oriImgUrl', 'cdn_url_back')
        const crop = normalizeCrop(match['picCrop_1_1'])
        if (origin && crop) return { url: origin, crop, kind: 'origin-crop' }
        if (origin) return { url: origin, kind: 'origin-center' }
        const wide = strOf(match, 'cdn_url', 'cdnUrl')
        if (wide) return { url: wide, kind: 'wide' }
      }
      return null
    }

    function renderSquarePreview(
      refs: SquarePreviewRefs,
      render: { url: string; crop?: number[]; label: string; tone: 'green' | 'blue' | 'amber' },
    ) {
      applyCropBackground(refs.shot, render.url, render.crop)
      const tone = render.tone === 'green'
        ? { bg: '#e8f5e9', fg: '#07c160' }
        : render.tone === 'blue' ? { bg: '#e3f0fb', fg: '#1976D2' } : { bg: '#fdf3e3', fg: '#B26A00' }
      refs.badge.textContent = render.label
      refs.badge.style.background = tone.bg
      refs.badge.style.color = tone.fg
    }

    /** 确保预览卡挂载。位置（实测坑：content_main 是 flex 行容器，塞在它
        内部会被横向挤成一行）：**上移一层**挂在 #js_cover_description_area
        （「封面和摘要」组）下、.setting-group__content_main 的紧后兄弟——
        组内是正常块级流，width:100% 独占整行；微信重渲染冲掉时由 observer
        触发的 sync 兜底重挂 */
    function ensureSquarePreviewMounted(): SquarePreviewRefs | null {
      const coverArea = document.querySelector('#js_cover_area')
      if (!coverArea) return null
      const group = coverArea.closest('#js_cover_description_area')
      const host = defaultTo(group, coverArea.parentElement)
      if (!host) return null
      if (squareRefs && document.getElementById(SQUARE_PREVIEW_ID)) return squareRefs
      document.getElementById(SQUARE_PREVIEW_ID)?.remove()
      squareRefs = createSquarePreviewCard()
      const contentMain = host.querySelector(':scope > .setting-group__content_main')
      if (contentMain) contentMain.after(squareRefs.card)
      else host.appendChild(squareRefs.card)
      return squareRefs
    }

    function removeSquarePreview() {
      document.getElementById(SQUARE_PREVIEW_ID)?.remove()
      squareRefs = null
    }

    interface SquareRender {
      url: string
      crop?: number[]
      label: string
      tone: 'green' | 'blue' | 'amber'
    }

    /** 三层探测决策（crop-hook 真图 > vue-state 坐标/URL > 大图近似居中），
        返回渲染数据——编辑器内嵌方图预览卡与侧栏面板「小图」镜像共用同源 */
    async function computeSquareRender(bigUrl: string): Promise<SquareRender> {
      const probe = await queryCoverProbe()
      console.info('[expubgo-cover] 探测来源:', probe.source)
      // 1. 微信亲手生成的真方图（用户本会话在裁剪弹窗确认过）
      if (probe.source === 'crop-hook' && isString(probe.squareUrl) && probe.squareUrl.length > 0) {
        return { url: probe.squareUrl, label: '微信生成方图', tone: 'green' }
      }
      // 2. Vue 状态：方图 URL / 坐标还原 / 原图居中 / 宽图近似
      const picked = pickVueCover(probe)
      if (picked) {
        if (picked.kind === 'square-url') return { url: picked.url, label: '微信方图（草稿数据）', tone: 'green' }
        if (picked.kind === 'origin-crop') return { url: picked.url, crop: picked.crop, label: '按 1:1 裁剪坐标还原', tone: 'blue' }
        if (picked.kind === 'origin-center') return { url: picked.url, label: '原图居中裁剪（默认规则）', tone: 'blue' }
        return { url: picked.url, label: '近似（2.35 图居中）', tone: 'amber' }
      }
      // 3. 降级：大图预览图（本身已是 2.35 裁剪版）居中裁剪近似
      return { url: bigUrl, label: '近似（2.35 图居中）', tone: 'amber' }
    }

    async function syncSquarePreview() {
      try {
        const coverArea = document.querySelector('#js_cover_area')
        // 编辑器内嵌方图卡：仅头条图文模式注入（次要图文微信自显方图），
        // 且要求已设封面（大图预览有 URL）。侧栏面板的封面快照与此无关
        //（快照只随 storage 的 pendingInject 变化，见 refreshStatus）
        if (!coverArea || !coverArea.classList.contains('setting-group__cover_primary')) {
          removeSquarePreview()
          return
        }
        const bigUrl = extractBgUrl(coverArea.querySelector('.js_cover_preview_new'))
        if (!bigUrl) {
          removeSquarePreview()
          return
        }
        const refs = ensureSquarePreviewMounted()
        if (!refs) return
        renderSquarePreview(refs, await computeSquareRender(bigUrl))
      } catch (err) {
        console.warn('[expubgo-cover]', err)
        removeSquarePreview()
      }
    }

    // 封面区内部变化（选图/换图/样式刷新）→ 去抖 400ms 重新探测渲染。
    // 注意预览卡插在 #js_cover_area **外部**（其后兄弟），自家增删不会触发
    // 这只 observer，无自激励循环；body 级 mountObserver 负责封面区本身
    // 出现/被重建时重新挂监听（见文件末尾启动段）。
    let squareSyncTimer: ReturnType<typeof setTimeout> | 0 = 0
    const squareObserver = new MutationObserver(() => {
      clearTimeout(squareSyncTimer)
      squareSyncTimer = setTimeout(() => void syncSquarePreview(), 400)
    })
    let squareWatchTarget: Element | null = null

    function watchSquarePreview() {
      const area = document.querySelector('#js_cover_area')
      if (!area || squareWatchTarget === area) return
      squareWatchTarget = area
      squareObserver.disconnect()
      squareObserver.observe(area, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] })
      void syncSquarePreview()
    }

    // crop-hook 捕到新裁剪时主世界主动广播（COVER_UPDATED_EVENT）→ 补一次
    // 同步：弥补「裁剪响应晚于大图 DOM 变化」的竞态（否则预览停在旧方图）
    document.addEventListener(COVER_UPDATED_EVENT, () => {
      clearTimeout(squareSyncTimer)
      squareSyncTimer = setTimeout(() => void syncSquarePreview(), 300)
    })

    // ── 启动：微信页面异步渲染；持续观察，容器出现即挂载面板，重渲染把它
    //    移除后再挂回去 ──

    const mountObserver = new MutationObserver(() => {
      mountPanel()
      watchSquarePreview()
    })
    mountObserver.observe(document.body, { childList: true, subtree: true })
    mountPanel()
    watchSquarePreview()
  },
})
