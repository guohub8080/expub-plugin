/**
 * entrypoints/wechat.content.ts —— 微信编辑器侧的内容脚本（原 content-wechat.js，
 * 逻辑不变）。文件名遵循 WXT 约定 <name>.content.<ext>。
 *
 * 职责：把 ExPub 辅助面板嵌入编辑器左侧栏（#js_side_article_list，「新建内容」
 * 与「历史版本」之间的空隙）。「一键导入」读取 expubgo 侧「发送至插件」暂存
 * 进 browser.storage.local 的数据，按顺序填充 标题 / 摘要 / 正文。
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
import { defaultTo } from 'es-toolkit/compat'
import {
  MP_INVOKE_EVENT,
  MP_RESULT_EVENT,
  STORAGE_KEY_PENDING,
  type MpApiName,
  type MpResult,
  type PendingInject,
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
      btn: HTMLButtonElement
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
      panel.style.padding = '14px'
      panel.style.fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
      panel.style.fontSize = '12px'
      panel.style.color = '#333'

      // 头部行：图标（expubgo logo）+ ExPubGo微信助手
      const header = document.createElement('div')
      header.style.cssText = `display:flex;align-items:center;gap:6px;font-weight:600;font-size:13px;color:#333;margin-bottom:4px;`
      header.innerHTML = `
        <svg width="16" height="16" viewBox="0 0 595.3 596.1" xmlns="http://www.w3.org/2000/svg" style="flex-shrink:0;">
          <path fill="#fff" d="M297.6,20.3L51.6,162.3v284.1l246,142,246-142V162.3L297.6,20.3Z"/>
          <path fill="#1976D2" d="M106.3,225.4v189.4l164,94.7v-189.4l-164-94.7ZM243,51.8l54.7-31.6,246,142v31.6l-218.7,126.3v189.4s164-94.7,164-94.7v-63.1l-109.3,63.1v-63.1l164-94.7v189.4s-246,142-246,142L51.6,446.4V162.3l27.3-15.8,218.7,126.3,164-94.7L243,51.8Z"/>
          <polygon fill="#4DD0E1" points="79 146.5 297.6 20.3 297.6 272.8 79 146.5"/>
        </svg>
        ExPubGo微信助手
      `

      // 状态区（暂存文章信息 / 导入结果）
      const status = document.createElement('div')
      status.style.cssText = `color:#1976D2;font-size:12px;line-height:1.6;margin-bottom:12px;min-height:32px;word-break:break-all;`
      status.textContent = '读取暂存数据…'

      // 按钮行：底部右侧三个——清空编辑器 / 取消暂存（白底次级）+ 一键导入
      //（主按钮）；无数据时主按钮灰置
      const btnRow = document.createElement('div')
      btnRow.style.cssText = `display:flex;justify-content:flex-end;align-items:center;gap:8px;`

      const mkSecondaryBtn = (text: string) => {
        const b = document.createElement('button')
        b.type = 'button'
        b.textContent = text
        b.style.cssText = `
          display:inline-flex;align-items:center;justify-content:center;
          height:36px;padding:0 18px;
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
      btnClear.style.marginRight = 'auto' // auto 外边距把它钉在左侧，行内其余仍右对齐
      const btnCancel = mkSecondaryBtn('取消暂存')

      const btn = document.createElement('button')
      btn.type = 'button'
      btn.textContent = '一键导入'
      btn.style.cssText = `
        display:inline-flex;align-items:center;justify-content:center;
        height:36px;padding:0 18px;
        border:none;border-radius:4px;
        background:#e7e7eb;color:#aaa;font-size:13px;font-weight:500;
        cursor:not-allowed;font-family:inherit;line-height:1;
        transition:background .2s;
      `
      btn.disabled = true
      btn.onmouseenter = () => { if (!btn.disabled) btn.style.background = '#06ad56' }
      btn.onmouseleave = () => { if (!btn.disabled) btn.style.background = '#07c160' }
      btnRow.appendChild(btnClear)
      btnRow.appendChild(btnCancel)
      btnRow.appendChild(btn)

      panel.appendChild(header)
      panel.appendChild(status)
      panel.appendChild(btnRow)
      return { panel, status, btn, btnClear, btnCancel }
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

    async function refreshStatus(status: HTMLDivElement, btn: HTMLButtonElement | null) {
      const { pendingInject } = await browser.storage.local.get(STORAGE_KEY_PENDING) as { pendingInject?: PendingInject }
      if (pendingInject) {
        const age = Math.floor((Date.now() - pendingInject.timestamp) / 1000)
        const ageStr = age < 60 ? `${age}秒前` : `${Math.floor(age / 60)}分钟前`
        const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
        status.innerHTML = `<span style="display:inline-block;margin-top:6px;padding:2px 10px;border-radius:999px;background:#1565C0;color:#fff;font-size:12px;font-weight:500;line-height:1.4;vertical-align:1px;">就绪</span> <strong style="color:#1565C0;font-size:13px;">${esc(defaultTo(pendingInject.title?.slice(0, 16), ''))}</strong><span style="display:block;color:#aaa;font-size:11px;margin-top:6px;">${ageStr}前已暂存至插件</span>`
        if (btn) setBtnEnabled(btn, true)
      } else {
        status.textContent = '暂无暂存数据'
        if (btn) setBtnEnabled(btn, false)
      }
    }

    /** 清空编辑器：抹掉标题、正文、摘要——正文走与导入相同的 JSAPI 优先
        引擎，标题/摘要走相同 DOM 原语 */
    async function doClearEditor(status: HTMLDivElement) {
      try {
        // 分片初始化未稳时动手会被还在灌入的分片淹没（已验证的坑）
        if (!(await waitForStableDoc())) {
          status.textContent = '编辑器仍在初始化（内容分片加载中），稍等几秒再点'
          status.style.color = '#C62828'
          return
        }
        const cleared: string[] = []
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
        status.innerHTML = `已清空：${cleared.join('、') || '无可清区域'}`
        status.style.color = '#1976D2'
        // 3 秒后恢复状态区的常规显示（暂存胶囊 / 「无数据」）
        setTimeout(() => void refreshStatus(status, null), 3000)
      } catch (err) {
        console.error('[expubgo-clear]', err)
        status.textContent = `清空失败：${(err as Error).message}`
        status.style.color = '#C62828'
      }
    }

    /** 取消暂存：只清除插件内部的 pendingInject；编辑器当前内容不动 */
    async function doCancelPending(status: HTMLDivElement, btn: HTMLButtonElement) {
      try {
        await browser.storage.local.remove(STORAGE_KEY_PENDING)
        // 先让按钮/状态落定（storage 事件也会触发一次刷新），再写操作反馈文案
        await refreshStatus(status, btn)
        status.textContent = '已取消暂存（编辑器内容未动）'
        status.style.color = '#1976D2'
        // 3 秒后恢复状态区的常规显示（暂存胶囊 / 「无数据」）
        setTimeout(() => void refreshStatus(status, null), 3000)
      } catch (err) {
        console.error('[expubgo-cancel]', err)
        status.textContent = `取消失败：${(err as Error).message}`
        status.style.color = '#C62828'
      }
    }

    async function doImport(btn: HTMLButtonElement, status: HTMLDivElement) {
      const original = btn.textContent
      try {
        btn.textContent = '导入中…'
        btn.disabled = true

        const { pendingInject } = await browser.storage.local.get(STORAGE_KEY_PENDING) as { pendingInject?: PendingInject }
        if (!pendingInject) {
          status.textContent = '没有暂存数据：请先在 expubgo 点「发送至插件」'
          status.style.color = '#C62828'
          btn.textContent = original
          btn.disabled = false
          return
        }

        const { title, subtitle, html } = pendingInject
        const filled: string[] = []
        const missed: string[] = []

        // 初始化稳定检查（分片加载中途动手会被淹没）
        if (!(await waitForStableDoc())) {
          status.textContent = '编辑器仍在初始化（内容分片加载中），稍等几秒再点'
          status.style.color = '#C62828'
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

        // 暂存刻意保留：不自动清除——文章可反复导入/比对；「取消暂存」
        // 按钮才是显式清除

        const missedTip = missed.length ? `<br><span style="color:#C62828;">未填充：${missed.join('、')}</span>` : ''
        status.innerHTML = `已导入${filled.join('、')}${missedTip}`
        status.style.color = '#2E7D32'
        btn.textContent = '✓ 已导入'
        btn.style.background = '#2E7D32'

        setTimeout(() => {
          btn.textContent = original
          btn.disabled = false
          void refreshStatus(status, btn)
        }, 3000)
      } catch (err) {
        console.error('[expubgo-import]', err)
        status.textContent = `导入失败：${(err as Error).message}`
        status.style.color = '#C62828'
        btn.textContent = original
        btn.disabled = false
      }
    }

    /** 插入面板：侧栏 js_side_article_list，「新建内容」（#add_appmsg_container）
        与「历史版本」（remain_modify_count / js_editor_history_bar）之间的空隙 */
    let panelRefs: PanelRefs | null = null // storage 变化时直接刷新，免去 DOM 查询

    function mountPanel() {
      const sideList = document.querySelector('#js_side_article_list')
      if (!sideList) return
      if (document.getElementById(EXPUB_PANEL_ID)) return
      const { panel, status, btn, btnClear, btnCancel } = createSidePanel()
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
      btnCancel.onclick = () => void doCancelPending(status, btn)
      panelRefs = { panel, status, btn }
      void refreshStatus(status, btn)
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
      const { panel, status, btn } = panelRefs
      void refreshStatus(status, btn)
      if (change.newValue) {
        // 新数据到达：边框绿色闪烁两下
        panel.style.transition = 'box-shadow .4s'
        panel.style.boxShadow = '0 0 0 3px rgba(7, 193, 96, .55)'
        setTimeout(() => (panel.style.boxShadow = '0 0 0 3px rgba(7, 193, 96, .2)'), 400)
        setTimeout(() => (panel.style.boxShadow = '0 0 0 3px rgba(7, 193, 96, .55)'), 800)
        setTimeout(() => (panel.style.boxShadow = 'none'), 1200)
      }
    })

    // ── 启动：微信页面异步渲染；持续观察，容器出现即挂载面板，重渲染把它
    //    移除后再挂回去 ──

    const mountObserver = new MutationObserver(() => mountPanel())
    mountObserver.observe(document.body, { childList: true, subtree: true })
    mountPanel()
  },
})
