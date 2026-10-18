/**
 * entrypoints/bake-pane.ts —— Elements 面板「CSS 烘焙」侧栏页（无列名页，
 * 由 devtools.ts 经 setPage 挂载；构建到产物根 /bake-pane.html）。
 *
 * 功能（v1）：选中节点 → 烘焙子树全部计算样式为行内 style（零变量、零嵌套、
 * 零外部规则，纯 <div style="..."> 形态），输出 Markdown：
 *   # 烘焙结果 —— 内联后的完整 HTML（代码块）
 *   # 丢失说明 —— 伪元素等不可内联项逐条列出（直接说清，不静默丢）
 *
 * 两种烘焙模式：
 *   - diff（默认）：与「隔离 iframe 里同标签裸元素」的浏览器默认求差，只
 *     烘焙不同项（v1.3——旧版基准挂被检页面 body 下，页面 reset / 全局
 *     规则 / body 继承渗进基准，吃掉该烘焙的零值和继承值；横排 ltr 的
 *     逻辑属性长腿与物理属性等价，剔除防同值双写）
 *   - whitelist：只烘焙常用视觉属性白名单——语义明确、可预期
 *
 * 开关（默认态先保证「贴哪都一样」）：物化伪元素（开）、尺寸自适应（开）、
 * 保留 CSS 类名（关——样式已全内联，类名不承载任何样式，剥离省体积且防
 * 目标环境同名类意外命中；勾选后保留作溯源/调试）。
 *
 * 实现：核心烘焙函数序列化后经 chrome.devtools.inspectedWindow.eval 在被检
 * 页面里执行（$0 = Elements 当前选中节点，命令行 API 默认可用），返回纯 JSON
 * 数据；Markdown 拼装在本页做。烘焙用 getComputedStyle——变量/继承/层叠在
 * 取值瞬间全部消解，这正是「计算值即最终值」的红利。
 *
 * 已知边界（都会写进丢失说明，不静默）：
 * - 伪元素 ::before/::after 无内联挂载点——默认物化为真实元素（可关）
 * - CSS 变量解析为具体值（预期行为，说明而非丢失）
 * - 动画/过渡定格当前帧；媒体查询只剩当前视口的值
 * - 尺寸只剩解析后的绝对像素：百分比 / max-width / vw 声明无法还原
 *   （computed style 天生只有已用值）。「尺寸自适应」开关（v1.2，默认开）
 *   用布局启发式尽力恢复语义：满宽元素（border-box 宽 ≈ 父级内容宽）
 *   width 改写为 100% 且以原宽降级为 max-width 保底（窄容器收缩、宽容器
 *   封顶——原宽多来自祖先约束，元素自身计算样式里无 max-width 可烤）、
 *   内容驱动高度（内容高 ≈ 子元素外高之和）放开 height 定格、内容驱动
 *   宽度（定格值 == 放开 auto 后的自然宽，v1.7）删除 width 定格——后者
 *   定格的只是「文本 × 源页面字体」的度量快照，预览机缺该字体时 fallback
 *   字体量宽一丝就把行尾元素挤掉行（有道登录页协议行实锤）；识别不到的
 *   （margin 折叠 / 叶子元素 / 绝对定位等）维持像素定格并如实计数——
 *   宁可定格也不误放，放开错 = 布局塌陷。
 * - 换行敏感样式（white-space: preserve / pre-wrap 系）：会把 DOM 源码
 *   换行渲染成真实断行——产物单行序列化时无感，但编辑器格式化/微信导入
 *   重排插入的换行会让行内元素（表情 img 等）集体掉行（v1.4 实测复现）。
 *   预检文本节点：无换行/连续空格 → 剔除该类样式（渲染零差异、免疫格
 *   式化）；有 → 如实烘焙并提示产物怕格式化。
 * - 资产内联（v1.5，「内联字体/动画」开关，借鉴 CSS Used 的「按使用回
 *   捞」思路、以 CSSOM 零解析实现）：产物用到的自定义字体名/动画名 →
 *   页面侧 CSSOM 枚举 @font-face/@keyframes（跨域表读不了、href 上报）→
 *   面板侧扩展代理抓跨域表补全（host_permissions 全量，CSS Used 原版
 *   只有 tabs 权限读不全，此处反超）+ 字体文件转 base64 → <style> 注入
 *   产物根节点。字体图标从「如实标注会空白」变为「真的渲染」；微信导入
 *   仍会剥 <style>（编辑器内依旧空白，丢失说明如实写明）。
 * - 规则级输出（v1.6，「复制规则 CSS」+「复制 HTML(类名)」，完全覆盖
 *   CSS Used 的核心能力）：伪类剥离匹配（:hover 等动态伪类当前必为
 *   false，剥离后 matches/querySelector 测命中、保留选择器原文含伪元素
 *   形态）+ @media/@supports 包装保留（响应式不丢）+ @import 递归 +
 *   按使用回捞 @keyframes/@font-face（原始 src 地址）+ 出处注释。两处
 *   反超原版：跨域表由扩展代理抓取后喂进 about:blank 沙箱 iframe 用真
 *   实 CSSOM/选择器引擎匹配（原版只有 tabs 权限读不全）；与计算值烘焙
 *   同屏双轨——规则级管「还原度」（本地/合并单文件），计算值管「可移植」
 *   （微信编辑器剥 <style>/class，只有行内样式能活）。
 * - 内容驱动宽度放开（v1.7，fluid ③）：width 定格值 == 临时放开 auto 后
 *   的自然宽（content 口径）且无任何声明来源的元素，删除 width 定格。
 *   定格的只是「文本 × 源页面字体」的度量快照，预览机缺该字体（如有道
 *   登录页的微软雅黑）时 fallback 字体量宽一丝就把行尾元素挤掉行。实测
 *   放行判据：flex 分配/grow 所得、图标空盒（auto=0）、有 width 声明的
 *   元素全部自然排除。顺带修复：whitelist 全量烤出的「max-width: none」
 *   默认值噪音会挡掉满宽分支的 max-width 保底（hasMaxWidth 只认真值）。
 */
import { isNil, isNotNil, isPlainObject } from 'es-toolkit/predicate'
import { defaultTo } from 'es-toolkit/compat'

// ── chrome.devtools 最小环境类型（本页跑在 DevTools 上下文）──
interface InspectedWindowNamespace {
  eval(expression: string, callback: (result: unknown, error?: { value?: string }) => void): void
}
declare const chrome: { devtools: { inspectedWindow: InspectedWindowNamespace } }

/** 常用视觉属性白名单（kebab-case；whitelist 模式只烘焙这些） */
const WHITELIST_PROPS: string[] = [
  'display', 'position', 'top', 'right', 'bottom', 'left', 'z-index', 'float', 'clear',
  'box-sizing', 'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height',
  'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'overflow', 'overflow-x', 'overflow-y',
  'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
  'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
  'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
  'border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius',
  'flex-direction', 'flex-wrap', 'flex-grow', 'flex-shrink', 'flex-basis', 'order',
  'grid-template-columns', 'grid-template-rows', 'grid-column', 'grid-row',
  'column-gap', 'row-gap', 'gap',
  'justify-content', 'align-items', 'align-self', 'align-content', 'justify-items', 'justify-self',
  'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing',
  'text-align', 'text-decoration-line', 'text-decoration-color', 'text-decoration-style',
  'text-transform', 'white-space', 'word-break', 'word-spacing', 'text-indent', 'direction',
  'color', 'background-color', 'background-image', 'background-size', 'background-position', 'background-repeat',
  'box-shadow', 'opacity', 'visibility', 'cursor', 'vertical-align', 'object-fit',
  'transform', 'transform-origin', 'filter', 'clip-path',
  'list-style-type', 'list-style-position', 'content',
]

/** 烘焙产物（从被检页面 eval 回传的纯 JSON） */
interface FontFaceInfo { family: string; src: string }
interface KeyframesInfo { name: string; cssText: string }
interface BakeResult {
  error?: string
  html?: string
  losses?: string[]
  elements?: number
  /** 产物元素用到的自定义字体名（面板侧按名回捞 @font-face） */
  usedFonts?: string[]
  /** 产物元素用到的动画名（面板侧按名回捞 @keyframes） */
  usedAnimations?: string[]
  /** 规则级输出：保留类名的完整 HTML（「复制 HTML(类名)」配对用） */
  htmlWithClasses?: string
  /** 规则级输出：同源可读样式表中命中选择器的规则文本（覆盖 CSS Used 核心；
    *  跨域表由面板沙箱 iframe 代理补全） */
  ruleCss?: string[]
  /** 页面同源可读的全部 @font-face（src 已解析为绝对地址） */
  fontFaces?: FontFaceInfo[]
  /** 页面同源可读的全部 @keyframes 原文 */
  keyframes?: KeyframesInfo[]
  /** 同源策略读不了的跨域样式表 href（面板侧扩展代理抓取补全） */
  blockedSheets?: string[]
}

/**
 * 烘焙函数本体（序列化后在被检页面执行；自包含、零外部依赖）。
 * whitelist 由调用方序列化注入（函数 toString 后参数原样保留，编译不影响）。
 */
function bakeInPage(mode: 'diff' | 'whitelist', whitelist: string[], materialize: boolean, fluid: boolean, keepClass: boolean, matcher: (root: Element, rule: CSSStyleRule) => string[], collectCss: (doc: Document, root: Element, matcher: (root: Element, rule: CSSStyleRule) => string[]) => string[]): BakeResult {
  // $0 = DevTools 命令行 API（inspectedWindow.eval 上下文默认可用）
  const selected = (globalThis as { $0?: Element }).$0
  if (!selected || selected.nodeType !== 1) {
    return { error: '请先在 Elements 面板选中一个元素' }
  }

  /** camelCase → kebab-case（diff 模式枚举出的索引名是 camel） */
  const kebab = (name: string): string => name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)

  /** 逻辑属性长腿名（*-inline-start / block-size / border-inline-* 等）：
      horizontal-tb + ltr 下与物理属性完全等价（inline-start=left、
      block-start=top），而计算样式会把两套全部枚举 → 同一值重复内联两份
      （padding-left 与 padding-inline-start 并存），纯噪音。物理属性通用
      性更好，横排 ltr 元素的逻辑长腿一律剔除；竖排/rtl 保留双写（物理值
      随书写方向变化，不能互替） */
  const LOGICAL_PROP_RE = /^(?:min-|max-)?(?:inline|block)-size$|^(?:inset|margin|padding|scroll-margin|scroll-padding)-(?:inline|block)-(?:start|end)$|^border-(?:inline|block)(?:-(?:start|end))?-(?:width|style|color)$|^border-(?:start|end)-(?:start|end)-radius$/

  /** 同标签裸元素的默认计算值缓存（diff 模式求差基准） */
  const defaultsCache = new Map<string, Map<string, string>>()

  /** 系统字体栈关键词——font-family 含这些词的视为「随处可用」；不含的
      视为自定义字体（icon font / web font），离开原页面大概率不渲染 */
  const SYSTEM_FONT_RE = /^(inherit|initial|unset|revert|revert-layer)$|system-ui|sans-serif|serif|monospace|cursive|fantasy|^-apple-system|^\.?SF|^Segoe UI|^Roboto|^Helvetica|^Arial|^「|^Courier|^Georgia|^Times|^Verdana|^PingFang|^Hiragino|^Microsoft YaHei|^Heiti|^SimSun|^SimHei|^Noto Sans/i

  /** 检测元素的 font-family 是否含非系统字体；返回字体名（不含引号）或 null */
  const customFontOf = (cs: CSSStyleDeclaration): string | null => {
    const ff = cs.getPropertyValue('font-family')
    if (ff === '' || SYSTEM_FONT_RE.test(ff)) return null
    // 提取第一个非系统字体名（可能是 icon font 如 woo / iconfont）
    const first = ff.split(',')[0]?.trim().replace(/^['"]|['"]$/g, '').replace(/\\?['"]/g, '')
    if (first == null || first === '' || SYSTEM_FONT_RE.test(first)) return null
    return first
  }
  /** 隔离基准 iframe（懒创建，烘焙结束移除）：about:blank 空文档没有页面
      CSS、没有页面继承链，裸元素在里面测出来的才是「真浏览器默认」。旧版
      直接挂在被检页面 document.body 下测基准，页面全局样式全渗进去：
      · reset 类规则（* { margin:0 }）把 p 的 1em、ul 的 40px 默认在基准
        里归零 → 源元素同为 0 被判「相等」跳过 → 贴进微信后 UA 默认还魂，
        冒出不该有的 margin/padding；
      · body 继承（font/color/line-height）同理吃掉该烘焙的继承值；
      · * { box-sizing:border-box } 这类全局规则让 border-box 在基准里
        「等于默认」被跳过，产物按 content-box 布局直接变形。
      隔离后这些值统统与真默认不同 → 正确入列（包括显式的 0 值——行内
      0 值压得过任何目标环境的全局样式）。visibility:hidden + 0 尺寸而不
      是 display:none：保住真实文档的样式计算路径。
      对象包装而非裸 let：赋值发生在下方闭包里，裸 let 会被 TS 控制流
      收窄成 never（闭包内赋值对函数体末尾的收窄不可见） */
  const defaultsProbe: { frame: HTMLIFrameElement | null } = { frame: null }

  const defaultsFor = (tag: string): Map<string, string> => {
    const cached = defaultsCache.get(tag)
    if (cached) return cached
    if (defaultsProbe.frame == null) {
      const frame = document.createElement('iframe')
      frame.setAttribute('data-expubgo', 'bake-defaults-probe')
      frame.style.cssText = 'position:fixed;left:-9999px;top:0;width:0;height:0;border:0;visibility:hidden;'
      document.documentElement.appendChild(frame)
      defaultsProbe.frame = frame
    }
    const doc = defaultsProbe.frame.contentDocument
    const map = new Map<string, string>()
    // iframe 文档拿不到（极端环境）→ 空表：diff 退化为全量烘焙，
    // 宁可冗余也不漏——漏 = 贴进目标环境缺样式
    if (doc != null && doc.body != null) {
      const bare = doc.createElement(tag)
      doc.body.appendChild(bare)
      const cs = getComputedStyle(bare)
      for (let i = 0; i < cs.length; i++) {
        const name = cs[i]
        if (name == null || name.startsWith('--')) continue
        map.set(name, cs.getPropertyValue(name))
      }
      bare.remove()
    }
    defaultsCache.set(tag, map)
    return map
  }

  /** 元素的人类可读描述（标签 + id/class/序号，丢失说明里指认用） */
  const describe = (el: Element, index: number): string => {
    const id = el.id ? `#${el.id}` : ''
    const cls = el.classList.length > 0 ? `.${[...el.classList].slice(0, 2).join('.')}` : ''
    return `<${el.tagName.toLowerCase()}${id}${cls}>（第 ${index} 个）`
  }

  const clone = selected.cloneNode(true) as Element
  const originals = [selected, ...selected.querySelectorAll('*')]
  const clones = [clone, ...clone.querySelectorAll('*')]
  const losses: string[] = []

  // ── 注释清理 ──
  // 烘焙产物是纯净快照：HTML 注释（构建工具的条件注释、sourceMappingURL、
  // 开发期备注等）一律剔除——它们在静态快照里毫无作用还可能泄露内部信息。
  // 递归遍历 clone 全部子树，nodeType 8（COMMENT_NODE）即删
  {
    let commentCount = 0
    const walk = (parent: Node) => {
      const children = [...parent.childNodes]
      for (const child of children) {
        if (child.nodeType === 8) {
          parent.removeChild(child)
          commentCount += 1
          continue
        }
        if (child.nodeType === 1) walk(child)
      }
    }
    walk(clone)
    if (commentCount > 0) losses.push(`HTML 注释：已清理 ${commentCount} 条（静态快照里无用）`)
  }

  // ── 尺寸自适应计数（fluid 开启时在主循环里累计，循环后汇总入丢失说明）──
  let fullWidthCount = 0
  let autoHeightCount = 0
  let autoWidthCount = 0
  /** 计算值里的 "18px" / "normal" → 数字（normal 等非像素值按 0 算） */
  const pxOf = (v: string): number => {
    const n = parseFloat(v)
    return Number.isNaN(n) ? 0 : n
  }

  // ── 「width 有声明来源」元素集（fluid ③ 用，全局一次）──
  // 内容驱动宽度放开的护栏：CSS 规则或内联 style 里明确声明了 width /
  // inline-size 的元素，其定格值承载设计意图（图标盒、定宽栏），换字体
  // 环境也该保持——永不放开。只有「谁都没声明过 width、计算值纯是内容
  // 度量快照」的元素才允许放开。判定走 CSSOM：声明了 width 的规则若命中
  // 子树，把命中的元素收进集合（与 collectRuleCss 同一套伪类剥离探测）
  const declaredWidthEls = new Set<Element>()
  if (fluid) {
    // 内联 style 属性里的 width 声明
    const inlineRe = /(?:^|;)\s*(?:width|inline-size)\s*:/i
    selected.querySelectorAll('[style]').forEach((el) => {
      if (inlineRe.test(el.getAttribute('style') ?? '')) declaredWidthEls.add(el)
    })
    // CSSOM：声明了 width 的规则 → 命中子树的元素
    const stripPseudo = (sel: string): string =>
      sel
        .replace(/::[a-z-]+(\([^()]*\))?/g, '')
        .replace(/\(\s*:[a-z-]+(?:\([^()]*\))?\s*\)/g, '(*)')
        .replace(/::?(?:hover|active|focus|focus-within|focus-visible|visited|link|target|checked|disabled|enabled)\b/g, '')
    const walkRules = (rules: CSSRuleList): void => {
      for (const rule of rules) {
        if (rule instanceof CSSStyleRule) {
          if (rule.style.width !== '' || rule.style.inlineSize !== '') {
            for (const raw of rule.selectorText.split(',')) {
              const probe = stripPseudo(raw).trim()
              if (probe === '') continue
              try {
                if (selected.matches(probe)) declaredWidthEls.add(selected)
                selected.querySelectorAll(probe).forEach((el) => declaredWidthEls.add(el))
              } catch {
                // 剥离后仍非法的选择器（容错写法）放弃
              }
            }
          }
        } else if (rule instanceof CSSMediaRule || rule instanceof CSSSupportsRule) {
          walkRules(rule.cssRules)
        } else if (rule instanceof CSSImportRule) {
          if (rule.styleSheet != null) walkRules(rule.styleSheet.cssRules)
        } else {
          const nested = (rule as { cssRules?: CSSRuleList | null }).cssRules
          if (nested != null) walkRules(nested) // @layer 等容器剥壳
        }
      }
    }
    for (const sheet of document.styleSheets) {
      let rules: CSSRuleList | undefined
      try {
        rules = sheet.cssRules // 跨域样式表抛 SecurityError——面板侧沙箱补全，此处跳过
      } catch {
        continue
      }
      walkRules(rules)
    }
  }

  // ── 换行敏感文本预检（全局一次）──
  // white-space-collapse: preserve（= pre-wrap 的折叠半边）会把 DOM 源码里
  // 的换行符渲染成真实断行。产物 DOM 本身不含换行（outerHTML 单行序列化，
  // 微博等 JS 渲染页的换行都是 <br> 元素），但保存文件的编辑器格式化、微信
  // 导入时的 HTML 重排都会在元素之间插入换行——preserve 一旦烘焙进去，行
  // 内元素（表情 img 等）全部掉行。实测复现：文字与 <img> 之间插一个 \n
  // 即断行。只有文本节点真含换行/连续空格时才保留 pre-wrap 语义（此时它
  // 承载真实内容）；否则跳过，渲染零差异、彻底免疫格式化
  let sensitiveWhitespace = false
  {
    const walker = document.createTreeWalker(selected, NodeFilter.SHOW_TEXT)
    let textNode = walker.nextNode()
    while (textNode != null) {
      if (/[\n\t]| {2}/.test(textNode.nodeValue ?? '')) {
        sensitiveWhitespace = true
        break
      }
      textNode = walker.nextNode()
    }
  }
  /** 换行敏感的 white-space 值（preserve-spaces 不在内——它保留空格但
      折叠换行，本来就免疫格式化，如实烘焙） */
  const NEWLINE_SENSITIVE_RE = /^white-space(?:-collapse)?: (?:preserve|preserve-breaks|pre|pre-wrap|pre-line|break-spaces)$/
  let droppedWhitespaceCount = 0

  /** 自定义字体/动画使用清单（主循环收集，回传面板按名回捞） */
  const usedFontsSet = new Set<string>()
  const usedAnimationsSet = new Set<string>()

  originals.forEach((orig, i) => {
    const target = clones[i]
    if (target == null) return

    // ── 交互属性剥离 ──
    // 链接：烘焙产物是静态快照（微信/邮件场景链接不可点也无意义），href
    // 一律剥掉——<a> 保留标签和样式，变成纯展示文本；点击行为记入丢失说明
    if (target.tagName === 'A') {
      if (target.hasAttribute('href')) {
        target.removeAttribute('href')
        if (!/链接（href）/.test(losses[losses.length - 1] ?? '')) {
          losses.push(`链接（href）：已全部剥离——${describe(orig, i)} 等元素的 <a> 变为纯文本，点击行为不可用`)
        }
      }
    }
    // 图片来源保留：src / srcset / alt 是内容本身，绝不动（用户明确要求）
    const cs = getComputedStyle(orig)
    // 字体/动画使用清单：供面板侧按名回捞 @font-face / @keyframes
    const usedFont = customFontOf(cs)
    if (usedFont != null) usedFontsSet.add(usedFont)
    for (const animName of cs.getPropertyValue('animation-name').split(',')) {
      const n = animName.trim()
      if (n !== '' && n !== 'none') usedAnimationsSet.add(n)
    }
    const decls: string[] = []
    if (mode === 'whitelist') {
      for (const prop of whitelist) {
        const value = cs.getPropertyValue(prop)
        if (value !== '') decls.push(`${prop}: ${value}`)
      }
    } else {
      const defaults = defaultsFor(orig.tagName)
      // 横排 ltr：逻辑属性长腿与物理属性等价，剔除防同值双写
      const ltrHorizontal =
        cs.getPropertyValue('writing-mode') === 'horizontal-tb' &&
        cs.getPropertyValue('direction') === 'ltr'
      for (let j = 0; j < cs.length; j++) {
        const camel = cs[j]
        if (camel == null || camel.startsWith('--')) continue // 变量走解析，不按变量形态内联
        const kebabName = kebab(camel)
        if (ltrHorizontal && LOGICAL_PROP_RE.test(kebabName)) continue
        const value = cs.getPropertyValue(camel)
        if (value === '' || value === defaults.get(camel)) continue
        decls.push(`${kebabName}: ${value}`)
      }
    }
    // ── 换行敏感样式剔除（预检无敏感文本时）──
    if (!sensitiveWhitespace) {
      for (let d = decls.length - 1; d >= 0; d--) {
        if (NEWLINE_SENSITIVE_RE.test(decls[d] ?? '')) {
          decls.splice(d, 1)
          droppedWhitespaceCount += 1
        }
      }
    }
    // ── 根节点定位残影中和（仅 i === 0）──
    // 选中虚拟滚动容器/吸顶壳时，根节点带着源页面的滚动机械：微博时间线
    // 实测 position:absolute + bottom:22766px + transform:matrix(1,0,0,1,
    // 0,17800)——原样烘焙 = 产物整体被平移 17800px 出视口，预览全空白。
    // 中和规则：absolute/fixed → relative（保住子树里 absolute 元素的定位
    // 上下文）；top/right/bottom/left 偏移剥除（relative 下 bottom 会反向
    // 推，同样是灾难）；纯平移 transform（无旋转缩放的 matrix/translate）
    // 与 will-change 剥除；设计性 transform（rotate/scale/matrix3d）保留
    if (i === 0) {
      let neutralized = 0
      for (let d = decls.length - 1; d >= 0; d--) {
        const decl = decls[d] ?? ''
        if (/^position: (absolute|fixed)$/.test(decl)) {
          decls[d] = 'position: relative'
          neutralized += 1
          continue
        }
        if (/^(top|right|bottom|left): /.test(decl)) {
          decls.splice(d, 1)
          neutralized += 1
          continue
        }
        if (/^will-change: /.test(decl)) {
          decls.splice(d, 1)
          continue
        }
        if (/^transform: (matrix\(1, 0, 0, 1, [^,]+, [^()]+\)|translate\([^()]+\))$/.test(decl)) {
          decls.splice(d, 1)
          neutralized += 1
        }
      }
      if (neutralized > 0) {
        losses.push(`根节点定位残影：已中和 ${neutralized} 处——源页面的滚动机械（虚拟列表 position:absolute + top/bottom 偏移 + 整体平移 transform），原样烘焙会把内容平移出视口导致预览空白；position 改 relative 保住子元素定位上下文，纯平移 transform 剥除，设计性 rotate/scale 保留`)
      }
    }
    // ── 尺寸语义恢复（fluid 开启时）──
    // computed style 只有解析后的绝对像素，百分比 / max-width / auto 高度
    // 在取值瞬间即消失。三条布局启发式恢复「不该定格」的尺寸：
    //   ① 满宽（border-box 宽 ≈ 父级内容宽，常规流）→ width/inline-size
    //      的像素值改写为 100%，贴进目标容器后随栏宽伸缩；
    //   ② 内容驱动高度（内容高 ≈ 常规流子元素外高之和；行向 flex 取最大）
    //      → 放开 height/block-size 定格，目标环境换行变化不被像素卡死；
    //   ③ 内容驱动宽度（width 定格值 == 临时放开 auto 后的自然宽）→ 删除
    //      width 定格，目标环境字体度量差异不再挤掉行（v1.7 有道案）。
    // 识别不到的（margin 折叠、叶子元素、绝对定位填充等）维持像素定格：
    // 宁可定格也不误放——放开错 = 布局塌陷，定格错 = 只是僵硬。
    if (fluid) {
      const pos = cs.getPropertyValue('position')
      const rect = orig.getBoundingClientRect()
      // ① 满宽判定：rect 是 border-box 宽，父级内容宽 = 父 rect 依次减
      // 边框和内边距（全用 rect/计算值，避开 clientWidth 的整数取整误差）
      if (rect.width >= 2 && (pos === 'static' || pos === 'relative')) {
        const parent = orig.parentElement
        if (parent != null) {
          const parentRect = parent.getBoundingClientRect()
          const pcs2 = getComputedStyle(parent)
          const pDisp = pcs2.display
          // 表格行内单元格的「满宽」来自表格轨道分配，转 100% 反而扭曲列宽；
          // 收缩到内容的父级（inline-block/float/fit-content/绝对定位——
          // 绝对定位默认也是 shrink-wrap）里「子宽 == 父宽」是收缩结果而非
          // 「子级填满」，改写 100% 是误判（E2E 实测：字体缺失图标宽 0 时
          // 数字 span 恰好撑满收缩后的父级，被误改成 100%+max-width）
          const parentShrinkWrap =
            /inline-(block|flex|grid)/.test(pDisp) ||
            pcs2.getPropertyValue('float') !== 'none' ||
            /content\)$/.test(pcs2.getPropertyValue('width')) ||
            pcs2.getPropertyValue('position') === 'absolute' ||
            pcs2.getPropertyValue('position') === 'fixed'
          if (parentRect.width >= 2 && pcs2.display !== 'table-row' && pcs2.display !== 'table-row-group' && !parentShrinkWrap) {
            const parentContentW = parentRect.width
              - pxOf(pcs2.borderLeftWidth) - pxOf(pcs2.borderRightWidth)
              - pxOf(pcs2.paddingLeft) - pxOf(pcs2.paddingRight)
            if (Math.abs(rect.width - parentContentW) < 1) {
              // 已有 max-width 声明（源元素自带）则尊重，不重复不覆盖；
              // 「max-width: none」是 whitelist 全量烤出的默认值噪音（diff
              // 模式下与默认相同会被滤掉），不算声明——否则满宽保底永远被
              // 它挡掉，宽容器里产物会无限铺开（v1.7 有道案实测）
              const hasMaxWidth = decls.some((d) => /^max-width: (?!none)/.test(d ?? ''))
              for (let d = 0; d < decls.length; d++) {
                const m = /^(width|inline-size): ([\d.]+)px$/.exec(decls[d] ?? '')
                if (m != null) {
                  // 注意：本函数序列化后在被检页面执行，禁用模块作用域的
                  // defaultTo 等（裸空值判断，序列化安全）
                  decls[d] = `${m[1] != null ? m[1] : 'width'}: 100%`
                  fullWidthCount += 1
                  // 满宽的已用值多半来自祖先的 max-width/定宽（本元素计算
                  // 样式里 max-width 是 none，无声明可烤）——改成 100% 后
                  // 这个体量数字的唯一载体就没了，宽容器里会无限铺开。
                  // 降级为 max-width 保底：窄容器 100% 收缩（自适应），
                  // 宽容器封顶在原宽（保体量）。竖排/rtl 的 inline-size
                  // 改写不配 max-width（逻辑轴与物理宽不对应）
                  if (m[1] === 'width' && !hasMaxWidth && m[2] != null) {
                    decls.push(`max-width: ${m[2]}px`)
                  }
                }
              }
            }
          }
        }
      }
      // ③ 内容驱动宽度：width 定格值与「临时放开成 auto 后的自然宽」相等
      // 的元素——定格只是拍了内容度量的快照（文本长度 + 当前字体度量），
      // 换字体环境必失真（实测：有道登录页协议行 label 定格 294px，预览机
      // 无微软雅黑、fallback 字体量宽一丝，《隐私政策》链接被挤掉行）。
      // 放开判据用「自然宽度 == 定格值」逐一实测：不等说明宽度来自声明 /
      // flex 分配 / shrink 压缩 / 图标空盒，放开即改变布局——一律保持定格
      // （含 natural=0 的纯背景图标盒：定格 32px ≠ auto 0px，天然被排除）。
      // 有 width 声明来源（declaredWidthEls）的尊重设计意图，永不放开；
      // 替换元素（img/iframe/input 等）原生尺寸语义，同永不放开
      if (!declaredWidthEls.has(orig)) {
        const wIdx = decls.findIndex((d) => /^(width|inline-size): [\d.]+px$/.test(d ?? ''))
        if (wIdx >= 0) {
          const REPLACED_RE = /^(?:img|iframe|video|canvas|input|select|textarea|button|embed|object|svg)$/i
          const frozenW = pxOf(/^[\w-]+: ([\d.]+)px$/.exec(decls[wIdx] ?? '')?.[1] ?? '0')
          if (!REPLACED_RE.test(orig.tagName) && frozenW >= 2) {
            const self = orig as HTMLElement
            const savedW = self.style.width
            self.style.width = 'auto'
            const naturalRect = orig.getBoundingClientRect().width
            self.style.width = savedW
            // decls 的 width 值是 content-box 口径（getComputedStyle 语义），
            // 自然宽的 rect 是 border-box——差自身的 border+padding，换算对齐
            const naturalContent = naturalRect
              - pxOf(cs.borderLeftWidth) - pxOf(cs.borderRightWidth)
              - pxOf(cs.paddingLeft) - pxOf(cs.paddingRight)
            if (Math.abs(naturalContent - frozenW) < 1) {
              decls.splice(wIdx, 1)
              autoWidthCount += 1
            }
          }
        }
      }
      // ② 内容驱动高度：只看有元素子节点的容器——叶子元素的精确高度常见
      // 于图标/头像盒（width=height 的方块），误放会塌陷，维持定格
      const disp = cs.getPropertyValue('display')
      if (orig.children.length > 0 && disp !== 'none') {
        let sum = 0
        let maxH = 0
        let counted = 0
        for (const child of orig.children) {
          const ccs = getComputedStyle(child)
          if (ccs.display === 'none' || ccs.position === 'absolute' || ccs.position === 'fixed') continue
          const outer = child.getBoundingClientRect().height + pxOf(ccs.marginTop) + pxOf(ccs.marginBottom)
          sum += outer
          if (outer > maxH) maxH = outer
          counted += 1
        }
        if (counted > 0) {
          const colFlow = disp === 'grid' || (disp === 'flex' && cs.getPropertyValue('flex-direction').startsWith('column'))
          const rowFlow = disp === 'flex' && !colFlow
          // 行向 flex 容器内容高 = 最高子元素外高（flex 内 margin 不折叠）；
          // 列向 flex / grid 还要计入行间距
          let aggregate = rowFlow ? maxH : sum
          if (colFlow) aggregate += pxOf(cs.getPropertyValue('row-gap')) * (counted - 1)
          const contentH = rect.height
            - pxOf(cs.borderTopWidth) - pxOf(cs.borderBottomWidth)
            - pxOf(cs.paddingTop) - pxOf(cs.paddingBottom)
          if (Math.abs(contentH - aggregate) < 1) {
            for (let d = decls.length - 1; d >= 0; d--) {
              if (/^(height|block-size): /.test(decls[d] ?? '')) {
                decls.splice(d, 1)
                autoHeightCount += 1
              }
            }
          }
        }
      }
    }
    // href 剥离已在循环开头处理；这里只写样式
    if (target != null && decls.length > 0) {
      target.setAttribute('style', decls.join('; '))
    }
  })

  // ── 尺寸自适应汇总（计数在主循环里累计）──
  if (fluid) {
    if (fullWidthCount > 0) {
      losses.push(`尺寸自适应：${fullWidthCount} 处满宽元素 width 已改写为 100%，并以原宽为 max-width 保底（窄容器随栏宽收缩、宽容器不超原体量——原宽多来自祖先的 max-width/定宽，不在元素自身计算样式里）`)
    }
    if (autoHeightCount > 0) {
      losses.push(`尺寸自适应：${autoHeightCount} 处内容驱动的容器已放开 height 定格（目标环境换行变化不被像素卡死；margin 折叠等识别不到的维持定格）`)
    }
    if (autoWidthCount > 0) {
      losses.push(`尺寸自适应：${autoWidthCount} 处内容驱动的宽度已放开定格（定格值 = 文本内容 × 源页面字体的度量快照，换字体环境必然失真——放开后随目标环境字体自然收缩；有 width 声明来源的、flex 分配/压缩所得的、图标空盒全部实测排除，维持定格）`)
    }
  }

  // ── 换行敏感样式处理汇总 ──
  if (!sensitiveWhitespace && droppedWhitespaceCount > 0) {
    losses.push(`换行敏感样式（white-space: preserve/pre-wrap 系）：已剔除 ${droppedWhitespaceCount} 处——产物文本节点不含换行/连续空格（微博等 JS 渲染页的换行都是 <br> 元素），pre-wrap 语义只会把编辑器格式化/微信导入 HTML 重排时插入的换行变成真实断行（行内表情掉行即此）；剔除后渲染零差异，且彻底免疫格式化`)
  }
  if (sensitiveWhitespace) {
    losses.push('检测到文本节点含换行/连续空格：white-space: preserve 系已如实烘焙（承载真实内容）——但注意产物对 HTML 格式化敏感，编辑器格式化/微信重排插入的换行会改变排版，建议保持单行')
  }

  // ── 规则级输出配对 HTML：类名剥离前定格 ──
  // 含全部内联样式、保留类名、不含物化伪元素（规则 CSS 只认识原始结构）。
  // 「复制 HTML(类名)」与「复制规则 CSS」成对使用
  const htmlWithClasses = clone.outerHTML

  // ── CSS 类名剥离（keepClass 关闭时）──
  // 产物是纯行内样式的自包含快照，类名不承载任何样式——留着只增加体积，
  // 且可能撞上目标环境自己的同名类（微信/expubgo 的 CSS 意外命中）。
  // 勾选「保留类名」则原样保留（溯源/调试用）。丢失说明里的元素指认
  // （describe）读的是原树，不受剥离影响
  if (!keepClass) {
    let classCount = 0
    for (const el of clones) {
      if (el.hasAttribute('class')) {
        el.removeAttribute('class')
        classCount += 1
      }
    }
    if (classCount > 0) {
      losses.push(`CSS 类名：已剥离 ${classCount} 处（样式已全部内联，类名不承载样式；勾选「保留类名」可保留作溯源）`)
    }
  }

  // ── 伪元素物化（materialize 开启时）──
  // 区分依据 = computed content 值（浏览器自己的判定标准）：
  //   - none / normal → 伪元素没生成盒子，跳过
  //   - ""（空字符串）→ 功能型：盒子在干活但没插内容（clearfix / 装饰盒 /
  //     形状）→ 物化为空元素，样式照烘焙（含 clear——`<div style="clear:both">`
  //     布局照样成立）
  //   - "文本" → 内容型（插入可见文字）→ 物化为带文本的真实元素
  //   - url(...) → 内容型（插入图片）→ 物化为 <img>
  //   - 其余（counter()/attr() 引用）→ 无法物化，如实记入丢失说明
  // 标签选择：computed display 块级 → <div>；行内 → <span>（<img> 除外）
  // 插入位置：::before → 首个子节点前；::after → 末尾
  if (materialize) {
    const BLOCK_DISPLAYS = new Set(['block', 'flex', 'grid', 'table', 'list-item', 'flow-root', 'table-row', 'table-cell', 'table-caption'])
    let contentCount = 0
    let utilityCount = 0
    const unsupported: string[] = []
  originals.forEach((orig, i) => {
    const target = clones[i]
    if (target == null) return
    // 字体图标检测：font-family 含非系统字体（如微博 woo / iconfont）时，
    // 即使样式全部内联，离开原页面字体文件不跟随 → PUA 字符渲染为空白。
    // 逐元素如实记录，让用户知道哪里会缺图标
    const iconFont = customFontOf(getComputedStyle(orig))
    if (iconFont != null) {
      if (!/字体图标/.test(losses[losses.length - 1] ?? '')) {
        losses.push(`字体图标：${iconFont} 等自定义字体的元素（如 ${describe(orig, i)}）——font-family 已内联但字体文件不随产物走，离开原页面图标渲染为空白；需手动替换为 SVG/图片`)
      }
    }
    for (const pseudo of ['::before', '::after']) {
        const pcs = getComputedStyle(orig, pseudo)
        const c = pcs.getPropertyValue('content')
        if (c === '' || c === 'none' || c === 'normal') continue // 伪元素不存在
        if (pcs.getPropertyValue('display') === 'none') continue
        // 收集该伪元素的全部计算样式（与主循环同模式；content 本身不进
        // 内联——真实元素没有 content 属性，内容已物化为文本/图片）
        const pseudoDecls: string[] = []
        if (mode === 'whitelist') {
          for (const prop of whitelist) {
            if (prop === 'content') continue
            const v = pcs.getPropertyValue(prop)
            if (v !== '') pseudoDecls.push(`${prop}: ${v}`)
          }
        } else {
          const defaults = defaultsFor('span')
          // 与主循环同规则：横排 ltr 剔除逻辑长腿
          const ltrHorizontal =
            pcs.getPropertyValue('writing-mode') === 'horizontal-tb' &&
            pcs.getPropertyValue('direction') === 'ltr'
          for (let j = 0; j < pcs.length; j++) {
            const camel = pcs[j]
            if (camel == null || camel.startsWith('--') || camel === 'content') continue
            if (ltrHorizontal && LOGICAL_PROP_RE.test(kebab(camel))) continue
            const v = pcs.getPropertyValue(camel)
            if (v === '' || v === defaults.get(camel)) continue
            pseudoDecls.push(`${kebab(camel)}: ${v}`)
          }
        }
        const display = pcs.getPropertyValue('display')
        // 物化元素的样式同样剔除换行敏感项（物化文本无换行，同主循环理由）
        if (!sensitiveWhitespace) {
          for (let d = pseudoDecls.length - 1; d >= 0; d--) {
            if (NEWLINE_SENSITIVE_RE.test(pseudoDecls[d] ?? '')) {
              pseudoDecls.splice(d, 1)
              droppedWhitespaceCount += 1
            }
          }
        }
        let mat: Element
        if (c.startsWith('url(')) {
          // 内容型·图片：url(...) → <img>（最接近替换元素的原始行为）
          const um = /url\((['"]?)(.*?)\1\)/.exec(c)
          mat = document.createElement('img')
          if (um != null && um[2] != null) (mat as HTMLImageElement).src = um[2]
          contentCount += 1
        } else if (c.startsWith('"') || c.startsWith("'")) {
          // 内容型·文本：物化为带文本的真实元素（去掉 content 的引号）
          mat = document.createElement(BLOCK_DISPLAYS.has(display) ? 'div' : 'span')
          mat.textContent = c.slice(1, -1)
          contentCount += 1
        } else if (c === '""' || c === "''") {
          // 功能型：空盒子（clearfix / 装饰 / 形状）——样式含 clear 即保布局
          mat = document.createElement(BLOCK_DISPLAYS.has(display) ? 'div' : 'span')
          utilityCount += 1
        } else {
          unsupported.push(`${describe(orig, i)} 的 ${pseudo}（content: ${c.slice(0, 30)}）——counter()/attr() 引用无法物化`)
          continue
        }
        if (pseudoDecls.length > 0) mat.setAttribute('style', pseudoDecls.join('; '))
        if (pseudo === '::before') target.insertBefore(mat, target.firstChild)
        else target.appendChild(mat)
      }
    })
    if (contentCount > 0 || utilityCount > 0) {
      losses.push(`伪元素物化：内容型 ${contentCount} 个（文本/图片已转真实元素）、功能型 ${utilityCount} 个（clearfix/装饰盒已转带样式空元素）`)
    }
    losses.push(...unsupported)
  } else {
    // 未开启物化：退回 v1 行为——逐条列出伪元素丢失（直接说，不静默）
    originals.forEach((orig, i) => {
      for (const pseudo of ['::before', '::after']) {
        const pcs = getComputedStyle(orig, pseudo)
        const c = pcs.getPropertyValue('content')
        if (c !== 'none' && c !== '""' && c !== '' && c !== 'normal') {
          losses.push(`${describe(orig, i)} 的 ${pseudo}（content: ${c.slice(0, 40)}）——伪元素无内联挂载点，未烘焙（可勾选「物化伪元素」）`)
        }
      }
    })
  }

  // 基准探测 iframe 用完即删（不动被检页面的 DOM）
  if (defaultsProbe.frame != null) defaultsProbe.frame.remove()

  // ── 资源清单收集（借鉴 CSS Used「按使用回捞」思路；CSSOM 零解析依赖）──
  // 枚举页面全部 @font-face / @keyframes，src 相对地址按所在样式表解析成
  // 绝对地址回传。跨域样式表同源策略读不了（cssRules 抛 SecurityError），
  // href 上报给面板由扩展代理抓取补全——host_permissions 全量，覆盖面反超
  // 只有 tabs 权限的 CSS Used 原版
  const fontFaces: FontFaceInfo[] = []
  const keyframesFound: KeyframesInfo[] = []
  const blockedSheets: string[] = []
  const walkRules = (rules: CSSRuleList): void => {
    for (const rule of rules) {
      if (rule instanceof CSSFontFaceRule) {
        const family = rule.style.getPropertyValue('font-family').replace(/^['"]|['"]$/g, '').trim()
        const sheetHref = rule.parentStyleSheet != null ? rule.parentStyleSheet.href : null
        const base = sheetHref != null ? sheetHref : document.baseURI
        const urls: string[] = []
        for (const um of rule.style.getPropertyValue('src').matchAll(/url\((['"]?)([^'")]+)\1\)/g)) {
          const raw = um[2]
          if (raw == null) continue
          try { urls.push(new URL(raw, base).href) } catch { urls.push(raw) }
        }
        if (family !== '' && urls.length > 0) fontFaces.push({ family, src: urls.join(', ') })
      } else if (rule instanceof CSSKeyframesRule) {
        keyframesFound.push({ name: rule.name, cssText: rule.cssText })
      } else if (rule instanceof CSSImportRule) {
        if (rule.styleSheet != null) walkRules(rule.styleSheet.cssRules)
      } else {
        // @media / @supports / @layer 等容器规则递归下钻
        const nested = (rule as { cssRules?: CSSRuleList | null }).cssRules
        if (nested != null) walkRules(nested)
      }
    }
  }
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      walkRules(sheet.cssRules)
    } catch {
      if (sheet.href != null && !blockedSheets.includes(sheet.href)) blockedSheets.push(sheet.href)
    }
  }

  // ── 规则级收集（同源可读表；跨域表 href 已上报，面板沙箱补全）──
  const ruleCss = collectCss(document, selected, matcher)

  return {
    html: clone.outerHTML,
    losses,
    elements: originals.length,
    usedFonts: [...usedFontsSet],
    usedAnimations: [...usedAnimationsSet],
    fontFaces,
    keyframes: keyframesFound,
    blockedSheets,
    htmlWithClasses,
    ruleCss,
  }
}

/** 最近一次烘焙的纯 HTML（「复制行内HTML」按钮用；与 Markdown 输出分离） */
let lastBakedHtml = ''

/** 最近一次 Markdown 报告全文（复制后在输出区回显用） */
let lastMarkdown = ''

/** 最近一次烘焙的完整结果（「复制规则 CSS」/「复制 HTML(类名)」用——
 *  规则级输出要点按需补全跨域表，需要 blockedSheets/fontFaces 等全量数据） */
let lastRuleData: BakeResult | null = null

// ── 资产内联辅助（本节跑在扩展页上下文，host_permissions 全量、无 CORS 阻碍）──

/** 字体文件扩展名 → data URI MIME */
const FONT_MIME: Record<string, string> = {
  woff2: 'font/woff2',
  woff: 'font/woff',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  svg: 'image/svg+xml',
}

/** 单字体文件内联体积上限——中文字库动辄十几 MB，防产物爆炸 */
const FONT_MAX_BYTES = 4 * 1024 * 1024

/** 抓取字体文件转 base64（0x8000 一段拼接，躲开参数个数上限） */
async function fetchFontAsBase64(url: string): Promise<{ b64: string; bytes: number } | null> {
  try {
    const resp = await fetch(url)
    if (!resp.ok) return null
    const bytes = new Uint8Array(await resp.arrayBuffer())
    let bin = ''
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    }
    return { b64: btoa(bin), bytes: bytes.length }
  } catch {
    return null
  }
}

/** 字体名归一化（去引号 + 小写） */
const normalizeFamily = (name: string): string => name.replace(/^['"]|['"]$/g, '').trim().toLowerCase()

/** 按使用回捞 @font-face 并把字体文件转 base64（借鉴 CSS Used 思路；加强
 *  点：跨域样式表由扩展代理抓取补全 + base64 内联成真自包含） */
async function buildFontFaceCss(data: BakeResult): Promise<{ css: string; count: number; kb: number; skipped: string[] }> {
  const faces = [...defaultTo(data.fontFaces, [])]
  // 跨域样式表：页面读不了的部分由扩展代理抓原文，正则补抽 @font-face
  // （@font-face 块内无嵌套花括号，正则安全；@keyframes 有嵌套，不做正则抽取）
  for (const href of defaultTo(data.blockedSheets, [])) {
    try {
      const sheetText = await (await fetch(href)).text()
      for (const blockMatch of sheetText.matchAll(/@font-face\s*\{[^}]*\}/g)) {
        const block = blockMatch[0]
        const family = /font-family\s*:\s*(['"]?)([^;'"}]+)\1/.exec(block)?.[2]
        const urls: string[] = []
        for (const um of block.matchAll(/url\((['"]?)([^'")]+)\1\)/g)) {
          const raw = um[2]
          if (raw == null) continue
          try { urls.push(new URL(raw, href).href) } catch { urls.push(raw) }
        }
        if (family != null && family.trim() !== '' && urls.length > 0) {
          faces.push({ family: family.trim(), src: urls.join(', ') })
        }
      }
    } catch {
      // 抓不到的表靠丢失说明兜底
    }
  }
  const needed = new Set(defaultTo(data.usedFonts, []).map(normalizeFamily))
  const cssParts: string[] = []
  const skipped: string[] = []
  const done = new Set<string>()
  let totalBytes = 0
  for (const face of faces) {
    const key = normalizeFamily(face.family)
    if (!needed.has(key) || done.has(key)) continue
    done.add(key)
    const urls = face.src.split(',').map((s) => s.trim()).filter((s) => s !== '')
    // 优先 woff2（体积最小、Chrome 全支持）
    const pick = defaultTo(urls.find((u) => /\.woff2(\?|$)/i.test(u)), urls[0])
    if (pick == null || pick === '') continue
    const fetched = await fetchFontAsBase64(pick)
    if (fetched == null) {
      skipped.push(`${face.family}（抓取失败）`)
      continue
    }
    if (fetched.bytes > FONT_MAX_BYTES) {
      skipped.push(`${face.family}（${Math.round(fetched.bytes / 1024)} KB 超 4MB 上限）`)
      continue
    }
    totalBytes += fetched.bytes
    const ext = defaultTo(/\.([a-z0-9]+)(?:\?|$)/i.exec(pick)?.[1]?.toLowerCase(), 'woff2')
    cssParts.push(
      `@font-face{font-family:'${face.family.replace(/['\\]/g, '')}';src:url(data:${defaultTo(FONT_MIME[ext], 'font/woff2')};base64,${fetched.b64}) format('${ext}')}`
    )
  }
  return { css: cssParts.join('\n'), count: cssParts.length, kb: Math.round(totalBytes / 1024), skipped }
}

/** 按使用回捞 @keyframes（computed animation-name 精确匹配，大小写不敏感兜底） */
function buildKeyframesCss(data: BakeResult): { css: string; count: number; missing: string[] } {
  const byName = new Map(defaultTo(data.keyframes, []).map((k) => [k.name, k]))
  const parts: string[] = []
  const missing: string[] = []
  for (const name of defaultTo(data.usedAnimations, [])) {
    const k = defaultTo(byName.get(name), [...byName.values()].find((x) => x.name.toLowerCase() === name.toLowerCase()))
    if (k != null) parts.push(k.cssText)
    else missing.push(name)
  }
  return { css: parts.join('\n'), count: parts.length, missing }
}

/** 把资产 <style> 注入产物根节点首位（DOMParser 操作——style 属性值里可含
 *  「>」，字符串手术不安全） */
function injectStyleBlock(html: string, css: string): string {
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const root = doc.body.firstElementChild
    if (root == null) return html
    const style = doc.createElement('style')
    style.setAttribute('data-expubgo', 'baked-assets')
    style.textContent = css
    root.insertBefore(style, root.firstChild)
    return root.outerHTML
  } catch {
    return html
  }
}

// ── 规则级输出（v1.6，覆盖 CSS Used 的核心能力）──
// 这两个函数经 toString 序列化注入被检页面 eval，同时在面板沙箱 iframe 里
// 直接调用——单源双用。体内禁用模块作用域依赖（裸空值判断，序列化安全）。

/** 构建规则匹配器（对齐 CSS Used 的伪类剥离匹配）：伪元素剥后测宿主元素，
 *  动态伪类（:hover 等）当前必为 false——剥离后再 matches/querySelector，
 *  命中的选择器原文保留（含 ::before 等伪元素形态） */
const buildRuleMatcher = (doc: Document): ((root: Element, rule: CSSStyleRule) => string[]) => {
  const DYNAMIC_PSEUDO_RE =
    /::?(?:hover|active|focus|focus-within|focus-visible|visited|link|target|checked|disabled|enabled|placeholder-shown|required|optional|read-only|read-write|valid|invalid|in-range|out-of-range|default|indeterminate|fullscreen|playing|paused|loading|autofill|defined)\b/g
  return (root: Element, rule: CSSStyleRule): string[] => {
    const matched: string[] = []
    for (const raw of rule.selectorText.split(',')) {
      const sel = raw.trim()
      if (sel === '') continue
      let probe = sel.replace(/::[a-z-]+(\([^()]*\))?/g, '') // 伪元素：测宿主
      probe = probe.replace(/\(\s*:[a-z-]+(?:\([^()]*\))?\s*\)/g, '(*)') // :not(:hover) → :not(*)（对齐 CSS Used）
      probe = probe.replace(DYNAMIC_PSEUDO_RE, '') // 裸动态伪类直接剥
      if (probe.trim() === '') continue
      try {
        if (doc.body == null) break
        if (root.matches(probe) || root.querySelector(probe) != null) matched.push(sel)
      } catch {
        // 剥离后仍非法的选择器（容错写法）放弃
      }
    }
    return matched
  }
}

/** 规则级 CSS 收集器：命中选择器的规则 + @media/@supports 包装保留（响应式
 *  行为不丢）+ @import 递归。产物只含纯 CSS 规则，不带任何注释标记。跨域
 *  表抛 SecurityError 跳过——由面板沙箱 iframe 代理补全（扩展
 *  host_permissions，此处反超 CSS Used） */
const collectRuleCss = (
  doc: Document,
  root: Element,
  matcher: (root: Element, rule: CSSStyleRule) => string[]
): string[] => {
  const walk = (rules: CSSRuleList): string[] => {
    const parts: string[] = []
    for (const rule of rules) {
      if (rule instanceof CSSStyleRule) {
        const sels = matcher(root, rule)
        if (sels.length > 0) parts.push(`${sels.join(', ')}{${rule.style.cssText}}`)
      } else if (rule instanceof CSSMediaRule) {
        const inner = walk(rule.cssRules)
        if (inner.length > 0) parts.push(`@media ${rule.conditionText}{${inner.join('')}}`)
      } else if (rule instanceof CSSSupportsRule) {
        const inner = walk(rule.cssRules)
        if (inner.length > 0) parts.push(`@supports ${rule.conditionText}{${inner.join('')}}`)
      } else if (rule instanceof CSSImportRule) {
        if (rule.styleSheet != null) parts.push(...walk(rule.styleSheet.cssRules))
      } else {
        const nested = (rule as { cssRules?: CSSRuleList | null }).cssRules
        if (nested != null) parts.push(...walk(nested)) // @layer 等容器剥壳展平
      }
    }
    return parts
  }
  const parts: string[] = []
  for (const sheet of Array.from(doc.styleSheets)) {
    let rules: CSSRuleList
    try {
      rules = sheet.cssRules
    } catch {
      continue // 跨域表：面板侧另行处理
    }
    parts.push(...walk(rules))
  }
  return parts
}

/** 规则级输出的 @font-face 段：只带用到的字体、保留原始 src 地址（区别于
 *  资产内联模式的 base64——规则模式对齐 CSS Used 的产物形态） */
function buildFontFaceUrlsCss(data: BakeResult): string {
  const needed = new Set(defaultTo(data.usedFonts, []).map(normalizeFamily))
  const parts: string[] = []
  const done = new Set<string>()
  for (const face of defaultTo(data.fontFaces, [])) {
    const key = normalizeFamily(face.family)
    if (!needed.has(key) || done.has(key)) continue
    done.add(key)
    parts.push(`@font-face{font-family:'${face.family.replace(/['\\]/g, '')}';src:${face.src}}`)
  }
  return parts.join('\n')
}

/** 跨域样式表补全：扩展代理抓原文（含一层 @import 跟进）→ 喂进 about:blank
 *  沙箱 iframe（同源可读、真实 CSSOM/选择器引擎，不做正则解析）→ 同一
 *  收集器跑匹配。CSS Used 原版只有 tabs 权限做不到这一步 */
async function completeBlockedRuleCss(data: BakeResult, htmlWithClasses: string): Promise<{ css: string; sheets: number; failed: number }> {
  const hrefs = defaultTo(data.blockedSheets, [])
  if (hrefs.length === 0 || htmlWithClasses === '') return { css: '', sheets: 0, failed: 0 }
  const fetched: string[] = []
  let failed = 0
  for (const href of hrefs) {
    try {
      let text = await (await fetch(href)).text()
      const imports = [...text.matchAll(/@import\s+(?:url\(\s*)?['"]?([^'")\s]+)/g)]
      for (const impMatch of imports.slice(0, 8)) {
        const imp = impMatch[1]
        if (imp == null) continue
        try {
          text += '\n' + await (await fetch(new URL(imp, href).href)).text()
        } catch {
          // 单个 @import 失败不影响整表
        }
      }
      fetched.push(text)
    } catch {
      failed += 1
    }
  }
  if (fetched.length === 0) return { css: '', sheets: 0, failed }
  const iframe = document.createElement('iframe')
  iframe.setAttribute('data-expubgo', 'rule-css-sandbox')
  iframe.style.cssText = 'position:fixed;left:-9999px;top:0;width:0;height:0;border:0;visibility:hidden;'
  document.body.appendChild(iframe)
  try {
    const idoc = iframe.contentDocument
    if (idoc == null || idoc.body == null) return { css: '', sheets: 0, failed }
    idoc.body.innerHTML = htmlWithClasses
    const style = idoc.createElement('style')
    style.textContent = fetched.join('\n')
    idoc.head.appendChild(style)
    const rootEl = idoc.body.firstElementChild
    if (rootEl == null) return { css: '', sheets: 0, failed }
    const parts = collectRuleCss(idoc, rootEl, buildRuleMatcher(idoc))
    if (parts.length === 0) return { css: '', sheets: fetched.length, failed }
    return { css: parts.join('\n'), sheets: fetched.length, failed }
  } finally {
    iframe.remove()
  }
}

/** 页面上下文 UI：模式选择 + 烘焙按钮 + 双复制（Markdown / 纯 DOM）。
 *  本页是扩展自己的独立文档（非注入宿主页），样式集中 <style> 类名——
 *  微信侧栏那条「全内联」规矩是为切断宿主样式渗入，这里不存在该问题 */
function render() {
  document.documentElement.style.cssText = 'font-size:12px;'
  document.body.style.cssText = `
    margin:0; padding:10px 12px 8px; font-family:system-ui,-apple-system,sans-serif; font-size:12px;
    color:#1f2328; background:#fff; display:flex; flex-direction:column; height:100vh; box-sizing:border-box;
  `
  const style = document.createElement('style')
  style.textContent = `
    .bar { display:flex; gap:6px 14px; align-items:center; flex-wrap:wrap; margin-bottom:10px;
           padding:8px 10px; background:#f6f8fa; border:1px solid #eaeef2; border-radius:6px; }
    .bar label { display:flex; align-items:center; gap:4px; cursor:pointer; user-select:none; color:#3b424d; }
    .bar input { margin:0; }
    .sep { flex:1; }
    button { padding:4px 12px; border-radius:4px; border:1px solid #d0d7de; background:#fff;
             color:#24292f; font-size:12px; cursor:pointer;
             transition:background .15s, border-color .15s, opacity .15s; }
    button:hover:not(:disabled) { background:#f0f2f4; }
    button:disabled { opacity:.45; cursor:not-allowed; }
    #bake { font-weight:600; }
    #out { width:100%; flex:1; min-height:120px; resize:vertical; box-sizing:border-box;
           font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:11px; line-height:1.6;
           border:1px solid #d0d7de; border-radius:6px; padding:8px; color:#24292f;
           background:#fff; outline:none; }
    #out:focus { border-color:#8c959f; }
    #out::placeholder { color:#9aa3ad; }
    #hint { color:#6e7781; font-size:11px; margin-top:6px; min-height:14px; }
  `
  document.head.appendChild(style)
  document.body.innerHTML = `
    <div class="bar">
      <label title="只烘焙与浏览器默认不同的属性——产物最小（推荐）"><input type="radio" name="mode" value="diff" checked /> 最小差异</label>
      <label title="只烘焙常用视觉属性白名单——语义明确、条目可预期"><input type="radio" name="mode" value="whitelist" /> 白名单精简</label>
      <label title="::before/::after 物化成真实元素（文本/图片/装饰盒）；关闭则只在丢失说明里列出"><input type="checkbox" id="materialize" checked /> 物化伪元素</label>
      <label title="满宽容器改写为 width:100% + 原宽 max-width 保底；内容驱动的高度/宽度放开像素定格（宽度以「自然宽 == 定格值」实测放行，字体环境差异不再挤掉行）——窄容器收缩、宽容器不越界"><input type="checkbox" id="fluid" checked /> 尺寸自适应</label>
      <label title="默认剥离类名（产物自包含、防目标环境同名类误命中）；勾选保留作溯源"><input type="checkbox" id="keep-class" /> 保留类名</label>
      <label title="用到的自定义字体抓取转 base64、@keyframes 按名回捞，注入产物内 <style>——本地预览图标/动画真渲染；微信导入会剥 <style>，编辑器内仍空白"><input type="checkbox" id="inline-assets" checked /> 内联字体/动画</label>
      <span class="sep"></span>
      <button id="bake" title="对 Elements 选中节点烘焙：子树全部计算样式内联成行内 style（自包含快照）">烘焙</button>
      <button id="copy" disabled title="完整报告 = HTML + 丢失说明（带不走的东西与自动处理清单）——存档 / 审阅 / 排查用">复制Markdown</button>
      <button id="copy-dom" disabled title="纯 HTML：全部样式已内联进各元素的 style 属性、类名已剥；「内联字体/动画」开启时根节点首位会多一个内嵌 <style>（base64 字体/动画，微信导入时被剥、不影响行内样式）——贴微信的即用形态">复制行内HTML</button>
      <button id="copy-rule-css" disabled title="纯 CSS 文本（无 HTML）：命中选择器的原始规则，含伪元素规则、@media 包装、用到的 @keyframes/@font-face 与出处注释——贴进能放 <style> 的环境，须与「复制带类名HTML」配对">复制CSS规则</button>
      <button id="copy-html-classes" disabled title="HTML：保留 class（CSS 规则的选择器挂载点）+ 全部内联样式兜底、不含物化伪元素——与「复制CSS规则」配对使用">复制带类名HTML</button>
    </div>
    <textarea id="out" readonly placeholder="烘焙结果（Markdown）将出现在这里……"></textarea>
    <div id="hint"></div>
  `
  const out = document.getElementById('out') as HTMLTextAreaElement
  const hint = document.getElementById('hint') as HTMLDivElement
  const copyBtn = document.getElementById('copy') as HTMLButtonElement
  const copyDomBtn = document.getElementById('copy-dom') as HTMLButtonElement
  const ruleCssBtn = document.getElementById('copy-rule-css') as HTMLButtonElement
  const copyHtmlBtn = document.getElementById('copy-html-classes') as HTMLButtonElement

  document.getElementById('bake')!.onclick = () => {
    const modeInput = document.querySelector('input[name=mode]:checked') as HTMLInputElement | null
    const mode = (modeInput?.value === 'whitelist' ? 'whitelist' : 'diff') as 'diff' | 'whitelist'
    const materialize = (document.getElementById('materialize') as HTMLInputElement).checked
    const fluid = (document.getElementById('fluid') as HTMLInputElement).checked
    const keepClass = (document.getElementById('keep-class') as HTMLInputElement).checked
    const inlineAssets = (document.getElementById('inline-assets') as HTMLInputElement).checked
    hint.textContent = '烘焙中…'
    // 烘焙函数 toString 序列化 + 模式/白名单/物化/尺寸自适应/保留类名开关
    // 作参数注入（编译后参数原样保留）
    const expression = `(${bakeInPage.toString()}).call(null, ${JSON.stringify(mode)}, ${JSON.stringify(WHITELIST_PROPS)}, ${materialize}, ${fluid}, ${keepClass}, (${buildRuleMatcher.toString()})(document), ${collectRuleCss.toString()})`
    chrome.devtools.inspectedWindow.eval(expression, async (result, error) => {
      if (isNotNil(error) || isNil(result) || !isPlainObject(result)) {
        hint.textContent = `执行失败：${defaultTo(error?.value, '未知错误')}`
        return
      }
      const data = result as BakeResult
      if (data.error != null) {
        hint.textContent = data.error
        return
      }
      let html = defaultTo(data.html, '')
      let losses = [...defaultTo(data.losses, [])]
      // ── 资产内联：字体转 base64 + @keyframes 回捞，<style> 注入产物根 ──
      const usedFontCount = defaultTo(data.usedFonts, []).length
      const usedAnimCount = defaultTo(data.usedAnimations, []).length
      let animInlined = false
      if (inlineAssets && (usedFontCount > 0 || usedAnimCount > 0)) {
        hint.textContent = '正在内联字体/动画资源…'
        const fontRes = usedFontCount > 0
          ? await buildFontFaceCss(data)
          : { css: '', count: 0, kb: 0, skipped: [] as string[] }
        const animRes = usedAnimCount > 0
          ? buildKeyframesCss(data)
          : { css: '', count: 0, missing: [] as string[] }
        const assetCss = [fontRes.css, animRes.css].filter((s) => s !== '').join('\n')
        if (assetCss !== '') {
          html = injectStyleBlock(html, assetCss)
          if (fontRes.count > 0) {
            // 页面侧「会空白」的标注升级为「已内联」
            losses = losses.filter((l) => !l.startsWith('字体图标：'))
            losses.push(`字体图标：${fontRes.count} 个自定义字体已 base64 内联（共 ${fontRes.kb} KB）——本地预览/单文件图标完整渲染；微信导入会剥 <style>，编辑器内仍为空白`)
          }
          if (animRes.count > 0) {
            animInlined = true
            losses.push(`动画：${animRes.count} 条 @keyframes 已内联——本地预览继续播放（微信导入会剥 <style>，定格）`)
          }
          if (defaultTo(data.blockedSheets, []).length > 0) {
            losses.push(`跨域样式表：${defaultTo(data.blockedSheets, []).length} 张已由扩展代理抓取补全（页面同源策略读不到的部分）`)
          }
        }
        if (fontRes.skipped.length > 0) losses.push(`字体内联失败/超限：${fontRes.skipped.join('、')}`)
        if (animRes.missing.length > 0) losses.push(`动画 @keyframes 未找到：${animRes.missing.join('、')}——维持定格`)
      }
      const lossSection = losses.length > 0
        ? losses.map((l) => `- ${l}`).join('\n')
        : '- 无伪元素样式丢失'
      out.value = [
        '# 烘焙结果',
        '',
        `（${data.elements} 个元素 · ${mode === 'diff' ? '最小差异' : '白名单精简'}模式）`,
        '',
        '```html',
        html,
        '```',
        '',
        '# 丢失说明',
        '',
        lossSection,
        '- CSS 变量已解析为具体值（var() 不再存在，预期行为）',
        ...(animInlined ? [] : ['- 动画/过渡定格当前帧；媒体查询只剩当前视口的值']),
        ...(mode === 'diff'
          ? ['- diff 基准为真浏览器默认（隔离 iframe 测量）——源页面的 reset/全局样式/继承不再吃掉零值与继承值，显式 0 值可压制目标环境的默认样式']
          : []),
        ...(fluid
          ? ['- 尺寸：百分比 / max-width / vw 无法从计算样式还原——满宽已尽力转 100% 并以原宽为 max-width 保底，其余维持像素定格']
          : []),
      ].join('\n')
      lastMarkdown = out.value
      lastBakedHtml = html
      lastRuleData = data
      copyBtn.disabled = false
      copyDomBtn.disabled = false
      ruleCssBtn.disabled = false
      copyHtmlBtn.disabled = false
      hint.textContent = `完成：${data.elements} 个元素已内联`
    })
  }

  /** 剪贴板双路复制（navigator.clipboard 优先，execCommand 回退） */
  async function writeClipboard(text: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;'
        document.body.appendChild(ta)
        ta.select()
        document.execCommand('copy')
        ta.remove()
        return true
      } catch {
        return false
      }
    }
  }

  copyBtn.onclick = async () => {
    const ok = await writeClipboard(lastMarkdown)
    out.value = lastMarkdown
    hint.textContent = ok ? '已复制 Markdown 到剪贴板——输出区现在显示的就是剪贴板内容' : '复制失败（页面失去焦点？）'
  }

  copyDomBtn.onclick = async () => {
    // 产物 = 纯 HTML 本体：全部样式已内联进 style 属性、类名已剥；「内联
    // 字体/动画」开启时根节点首位会多一个 <style> 块（base64 字体/动画），
    // 微信导入时会被剥掉、不影响行内样式——即贴微信的即用形态
    const ok = await writeClipboard(lastBakedHtml)
    out.value = lastBakedHtml
    hint.textContent = ok ? '已复制行内 HTML——输出区现在显示的就是剪贴板内容' : '复制失败（页面失去焦点？）'
  }

  /** 「复制CSS规则」：CSS Used 等价物 + 两处反超——跨域表扩展代理补全、
   *  伪类剥离匹配对齐。产物 = 纯 CSS 规则：命中规则（含 @media/@supports
   *  包装）+ 用到的 @keyframes + 用到的 @font-face，零注释 */
  ruleCssBtn.onclick = async () => {
    if (lastRuleData == null) return
    hint.textContent = '正在收集规则级 CSS…'
    const data = lastRuleData
    const sections: string[] = []
    const readable = defaultTo(data.ruleCss, []).join('\n')
    if (readable !== '') sections.push(readable)
    const blocked = await completeBlockedRuleCss(data, defaultTo(data.htmlWithClasses, ''))
    if (blocked.css !== '') sections.push(blocked.css)
    const anim = buildKeyframesCss(data)
    if (anim.css !== '') sections.push(anim.css)
    const ff = buildFontFaceUrlsCss(data)
    if (ff !== '') sections.push(ff)
    const css = sections.join('\n')
    const failNote = blocked.failed > 0 ? `（${blocked.failed} 张跨域表抓取失败）` : ''
    const ok = await writeClipboard(css)
    out.value = css
    hint.textContent = ok
      ? `已复制 CSS 规则（${css !== '' ? css.split('{').length - 1 : 0} 条）——输出区现在显示的就是剪贴板内容${failNote}`
      : '复制失败（页面失去焦点？）'
  }

  copyHtmlBtn.onclick = async () => {
    // 与 CSS 规则配对的 HTML：保留类名（选择器挂载点）、含全部内联样式
    // （规则没覆盖到的元素仍有兜底）、不含物化伪元素（原始结构）
    const htmlWithClasses = lastRuleData != null ? defaultTo(lastRuleData.htmlWithClasses, '') : ''
    const ok = await writeClipboard(htmlWithClasses)
    out.value = htmlWithClasses
    hint.textContent = ok ? '已复制带类名 HTML（CSS 规则的配对）——输出区现在显示的就是剪贴板内容' : '复制失败（页面失去焦点？）'
  }
}

render()
