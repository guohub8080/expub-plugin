/**
 * 被检页面侧执行的烘焙引擎（经 .toString() 序列化后由 inspectedWindow.eval 运行）。
 *
 * 注意：本文件内导出给 eval 的函数必须保持完全自包含、零模块作用域闭包依赖，
 * 因此函数体内的空值判断使用原生语法（序列化安全区）。
 */
import type { I_BakeOptions, I_BakeResult, I_FontFaceInfo, I_KeyframesInfo } from './types'

/** 常用视觉属性白名单（kebab-case；whitelist 模式只烘焙这些） */
export const WHITELIST_PROPS: string[] = [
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
  'fill', 'stroke', 'stroke-width',
]

export type T_RuleMatcher = (
  root: Element,
  detachedRoot: Element,
  rule: CSSStyleRule,
  stats: { rewritten: number },
) => string[]

export type T_RuleCollector = (
  doc: Document,
  root: Element,
  detachedRoot: Element,
  matcher: T_RuleMatcher,
  stats: { rewritten: number },
  baseFallback?: string,
) => {
  rules: string[]
  layerOrders: string[]
  propertyRules: string[]
}

/**
 * 构建规则匹配器（SnipCSS 级高还原：伪类剥离 + 外部祖先选择器自动锚定改写）。
 *
 * - 动态伪类（:hover/:focus 等）当前为 false，剥离后探测匹配并保留原始伪类选择器；
 * - 若选择器在原页面命中但脱离外部祖先（detachedRoot）后失配（例如 `body.dark .card h2`），
 *   自动裁切外部祖先前缀并锚定到 `.expub-snip-root`，彻底解决脱离原页面后样式丢失。
 */
export function buildRuleMatcher(doc: Document): T_RuleMatcher {
  const DYNAMIC_PSEUDO_RE =
    /::?(?:hover|active|focus|focus-within|focus-visible|visited|link|target|checked|disabled|enabled|placeholder-shown|required|optional|read-only|read-write|valid|invalid|in-range|out-of-range|default|indeterminate|fullscreen|playing|paused|loading|autofill|defined)\b/g

  const toProbe = (sel: string): string => {
    let probe = sel.replace(/::[a-z-]+(\([^()]*\))?/gi, '')
    probe = probe.replace(/\(\s*:[a-z-]+(?:\([^()]*\))?\s*\)/gi, '(*)')
    probe = probe.replace(DYNAMIC_PSEUDO_RE, '')
    return probe.trim()
  }

  /** 按顶层空白或组合子（> + ~）拆分选择器链，忽略括号/方括号内的空格 */
  const splitSelectorTokens = (sel: string): { parts: string[]; seps: string[] } => {
    const parts: string[] = []
    const seps: string[] = []
    let depthParen = 0
    let depthBracket = 0
    let quote = ''
    let buf = ''
    let sepBuf = ''
    let inSep = false
    for (let i = 0; i < sel.length; i++) {
      const ch = sel[i]!
      if (quote !== '') {
        buf += ch
        if (ch === '\\' && i + 1 < sel.length) {
          i += 1
          buf += sel[i]!
        } else if (ch === quote) {
          quote = ''
        }
        continue
      }
      if (ch === '"' || ch === "'") {
        if (inSep && buf !== '') {
          parts.push(buf)
          seps.push(sepBuf)
          buf = ''
          sepBuf = ''
          inSep = false
        }
        quote = ch
        buf += ch
        continue
      }
      if (ch === '(') depthParen += 1
      else if (ch === ')' && depthParen > 0) depthParen -= 1
      else if (ch === '[') depthBracket += 1
      else if (ch === ']' && depthBracket > 0) depthBracket -= 1

      if (depthParen === 0 && depthBracket === 0 && (ch === ' ' || ch === '\t' || ch === '\n' || ch === '>' || ch === '+' || ch === '~')) {
        if (buf !== '') {
          inSep = true
          sepBuf += ch
        }
        continue
      }
      if (inSep) {
        parts.push(buf)
        seps.push(sepBuf.trim() === '' ? ' ' : ` ${sepBuf.trim()} `)
        buf = ''
        sepBuf = ''
        inSep = false
      }
      buf += ch
    }
    if (buf !== '') parts.push(buf)
    return { parts, seps }
  }

  const rewriteExternalSelector = (sel: string, detachedRoot: Element): string | null => {
    const { parts, seps } = splitSelectorTokens(sel)
    if (parts.length <= 1) return null
    // 从左向右依次裁掉外部祖先段，保留能在独立子树内命中的最长后缀
    for (let start = 1; start < parts.length; start++) {
      let suffix = parts[start]!
      for (let k = start; k < parts.length - 1; k++) {
        suffix += (seps[k] != null ? seps[k] : ' ') + parts[k + 1]!
      }
      const suffixProbe = toProbe(suffix)
      if (suffixProbe === '') continue
      try {
        if (detachedRoot.matches(suffixProbe)) {
          // 命中根本身：用 .expub-snip-root 锚定，既保优先级又不污染外部同名标签
          const firstSep = seps[start - 1]
          if (firstSep != null && firstSep.includes('>')) {
            return `.expub-snip-root${suffix.startsWith('.') || suffix.startsWith('[') || suffix.startsWith(':') ? suffix : ''}`
          }
          return suffix
        }
        if (detachedRoot.querySelector(suffixProbe) != null) {
          return `.expub-snip-root ${suffix}`
        }
      } catch {
        // 忽略非法探针继续尝试更短后缀
      }
    }
    return null
  }

  return (root: Element, detachedRoot: Element, rule: CSSStyleRule, stats: { rewritten: number }): string[] => {
    if (doc.body == null) return []
    const matched: string[] = []
    for (const raw of rule.selectorText.split(',')) {
      const sel = raw.trim()
      if (sel === '') continue
      const probe = toProbe(sel)
      if (probe === '') continue
      try {
        const hitLive = root.matches(probe) || root.querySelector(probe) != null
        if (!hitLive) continue
        const hitDetached = detachedRoot.matches(probe) || detachedRoot.querySelector(probe) != null
        if (hitDetached) {
          matched.push(sel)
        } else {
          const rewritten = rewriteExternalSelector(sel, detachedRoot)
          if (rewritten != null) {
            matched.push(rewritten)
            stats.rewritten += 1
          } else {
            // 兜底保留原选择器（万一属于全局 html/body reset 等规则）
            matched.push(sel)
          }
        }
      } catch {
        // 剥离后仍非法的选择器跳过
      }
    }
    return matched
  }
}

/**
 * 规则级 CSS 收集器（保留 @layer 声明序与块级优先级、@media/@supports、@property，并将规则内相对 url() 绝对化）。
 */
export function collectRuleCss(
  doc: Document,
  root: Element,
  detachedRoot: Element,
  matcher: T_RuleMatcher,
  stats: { rewritten: number },
  baseFallback?: string,
): { rules: string[]; layerOrders: string[]; propertyRules: string[] } {
  const absolutizeUrls = (cssText: string, base: string): string => {
    if (!cssText.includes('url(')) return cssText
    return cssText.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (full, q: string, rawUrl: string) => {
      const trimmed = rawUrl.trim()
      if (trimmed === '' || /^(?:data:|blob:|https?:|#|\/\/)/i.test(trimmed)) return full
      try {
        const abs = new URL(trimmed, base).href
        const quote = q !== '' ? q : '"'
        return `url(${quote}${abs}${quote})`
      } catch {
        return full
      }
    })
  }

  const layerOrders: string[] = []
  const propertyRules: string[] = []

  const walk = (rules: CSSRuleList, sheetBase: string): string[] => {
    const parts: string[] = []
    for (const rule of rules) {
      const ctorName = rule.constructor != null ? rule.constructor.name : ''
      if (rule instanceof CSSStyleRule) {
        const sels = matcher(root, detachedRoot, rule, stats)
        if (sels.length > 0) {
          const body = absolutizeUrls(rule.style.cssText, sheetBase)
          if (body.trim() !== '') parts.push(`${sels.join(', ')} { ${body} }`)
        }
      } else if (rule instanceof CSSMediaRule) {
        const inner = walk(rule.cssRules, sheetBase)
        if (inner.length > 0) parts.push(`@media ${rule.conditionText} {\n  ${inner.join('\n  ')}\n}`)
      } else if (rule instanceof CSSSupportsRule) {
        const inner = walk(rule.cssRules, sheetBase)
        if (inner.length > 0) parts.push(`@supports ${rule.conditionText} {\n  ${inner.join('\n  ')}\n}`)
      } else if (rule instanceof CSSImportRule) {
        if (rule.styleSheet != null) {
          const impBase = rule.styleSheet.href != null ? rule.styleSheet.href : sheetBase
          parts.push(...walk(rule.styleSheet.cssRules, impBase))
        }
      } else if (ctorName === 'CSSLayerStatementRule') {
        if (rule.cssText != null && rule.cssText.trim() !== '') {
          layerOrders.push(rule.cssText.trim())
        }
      } else if (ctorName === 'CSSLayerBlockRule') {
        const layerRule = rule as unknown as { name?: string; cssRules?: CSSRuleList | null }
        if (layerRule.cssRules != null) {
          const inner = walk(layerRule.cssRules, sheetBase)
          if (inner.length > 0) {
            const lname = layerRule.name != null && layerRule.name !== '' ? ` ${layerRule.name}` : ''
            parts.push(`@layer${lname} {\n  ${inner.join('\n  ')}\n}`)
          }
        }
      } else if (ctorName === 'CSSPropertyRule') {
        if (rule.cssText != null && rule.cssText.trim() !== '') {
          propertyRules.push(rule.cssText.trim())
        }
      } else {
        const nested = (rule as { cssRules?: CSSRuleList | null }).cssRules
        if (nested != null) parts.push(...walk(nested, sheetBase))
      }
    }
    return parts
  }

  const allRules: string[] = []
  const fallbackBase = baseFallback != null && baseFallback !== '' ? baseFallback : doc.baseURI
  for (const sheet of Array.from(doc.styleSheets)) {
    let rules: CSSRuleList
    try {
      rules = sheet.cssRules
    } catch {
      continue
    }
    const base = sheet.href != null && sheet.href !== '' ? sheet.href : fallbackBase
    allRules.push(...walk(rules, base))
  }
  return { rules: allRules, layerOrders, propertyRules }
}

/**
 * 烘焙函数本体（序列化后在被检页面执行；自包含、零外部模块依赖）。
 */
export function bakeInPage(
  options: I_BakeOptions,
  matcher: T_RuleMatcher,
  collectCss: T_RuleCollector,
): I_BakeResult {
  const {
    mode,
    whitelist,
    isMaterialize,
    isFluid,
    isKeepClass,
    isFillTransparentBg,
    isConvertModernColor,
    isWechatMode,
  } = options

  const selected = (globalThis as { $0?: Element }).$0
  if (!selected || selected.nodeType !== 1) {
    return { error: '请先在 Elements 面板选中一个元素' }
  }

  const kebab = (name: string): string => name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)
  const pxOf = (v: string): number => {
    const n = parseFloat(v)
    return Number.isNaN(n) ? 0 : n
  }

  const LOGICAL_PROP_RE = /^(?:min-|max-)?(?:inline|block)-size$|^(?:inset|margin|padding|scroll-margin|scroll-padding)-(?:inline|block)-(?:start|end)$|^border-(?:inline|block)(?:-(?:start|end))?-(?:width|style|color)$|^border-(?:start|end)-(?:start|end)-radius$/
  const SYSTEM_FONT_RE = /^(inherit|initial|unset|revert|revert-layer)$|system-ui|sans-serif|serif|monospace|cursive|fantasy|^-apple-system|^\.?SF|^Segoe UI|^Roboto|^Helvetica|^Arial|^「|^Courier|^Georgia|^Times|^Verdana|^PingFang|^Hiragino|^Microsoft YaHei|^Heiti|^SimSun|^SimHei|^Noto Sans/i
  const SVG_NS = 'http://www.w3.org/2000/svg'
  const MODERN_COLOR_RE = /\b(?:oklch|oklab|lab|lch|color)\([^()]+\)/gi

  /** 把现代色域函数（oklch/oklab/color()）经 1×1 Canvas2D 精确换算成通用 sRGB rgb()/rgba() */
  const colorCanvasProbe: { ctx: CanvasRenderingContext2D | null; cache: Map<string, string> } = {
    ctx: null,
    cache: new Map<string, string>(),
  }
  const convertColorTokenToSrgb = (token: string): string => {
    const hit = colorCanvasProbe.cache.get(token)
    if (hit != null) return hit
    if (colorCanvasProbe.ctx == null) {
      const c = document.createElement('canvas')
      c.width = 1
      c.height = 1
      colorCanvasProbe.ctx = c.getContext('2d', { willReadFrequently: true })
    }
    const ctx = colorCanvasProbe.ctx
    if (ctx == null) return token
    try {
      ctx.clearRect(0, 0, 1, 1)
      ctx.fillStyle = '#000000'
      ctx.fillStyle = token
      ctx.fillRect(0, 0, 1, 1)
      const d = ctx.getImageData(0, 0, 1, 1).data
      const r = d[0] != null ? d[0] : 0
      const g = d[1] != null ? d[1] : 0
      const b = d[2] != null ? d[2] : 0
      const a = d[3] != null ? d[3] : 255
      const out = a >= 255
        ? `rgb(${r}, ${g}, ${b})`
        : `rgba(${r}, ${g}, ${b}, ${Number((a / 255).toFixed(3))})`
      colorCanvasProbe.cache.set(token, out)
      return out
    } catch {
      return token
    }
  }
  const normalizeColorValue = (value: string): string => {
    if (!isConvertModernColor || !MODERN_COLOR_RE.test(value)) return value
    MODERN_COLOR_RE.lastIndex = 0
    return value.replace(MODERN_COLOR_RE, (m) => convertColorTokenToSrgb(m))
  }

  /** 将 CSS 值里的相对 url(...) 解析为绝对地址 */
  const absolutizeCssUrls = (value: string, base: string): { value: string; changed: number } => {
    if (!value.includes('url(')) return { value, changed: 0 }
    let changed = 0
    const next = value.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (full, q: string, rawUrl: string) => {
      const trimmed = rawUrl.trim()
      if (trimmed === '' || /^(?:data:|blob:|https?:|#|\/\/)/i.test(trimmed)) return full
      try {
        const abs = new URL(trimmed, base).href
        changed += 1
        const quote = q !== '' ? q : '"'
        return `url(${quote}${abs}${quote})`
      } catch {
        return full
      }
    })
    return { value: next, changed }
  }

  const customFontOf = (cs: CSSStyleDeclaration): string | null => {
    const ff = cs.getPropertyValue('font-family')
    if (ff === '' || SYSTEM_FONT_RE.test(ff)) return null
    const first = ff.split(',')[0]?.trim().replace(/^['"]|['"]$/g, '').replace(/\\?['"]/g, '')
    if (first == null || first === '' || SYSTEM_FONT_RE.test(first)) return null
    return first
  }

  /** 沿祖先链寻找首个不透明有效背景色（供深色页面透明组件兜底） */
  const findEffectiveBg = (el: Element | null): string => {
    let cur: Element | null = el
    while (cur != null) {
      const bg = getComputedStyle(cur).getPropertyValue('background-color')
      if (bg !== '' && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') {
        const alphaMatch = /rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)|\/\s*([\d.]+)\s*\)/.exec(bg)
        const alphaStr = alphaMatch != null ? (alphaMatch[1] != null ? alphaMatch[1] : alphaMatch[2]) : null
        if (alphaStr == null || parseFloat(alphaStr) > 0.05) {
          return normalizeColorValue(bg)
        }
      }
      cur = cur.parentElement
    }
    return ''
  }

  /** 隔离基准 iframe：区分 HTML 命名空间与 SVG 命名空间（修复旧版 SVG 用 HTML 基准失真） */
  const defaultsCache = new Map<string, Map<string, string>>()
  const defaultsProbe: { frame: HTMLIFrameElement | null } = { frame: null }
  const defaultsFor = (tag: string, isSvg: boolean): Map<string, string> => {
    const cacheKey = `${isSvg ? 'svg:' : 'html:'}${tag.toLowerCase()}`
    const cached = defaultsCache.get(cacheKey)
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
    if (doc != null && doc.body != null) {
      let host: Element | null = null
      let bare: Element
      if (isSvg) {
        if (tag.toLowerCase() === 'svg') {
          bare = doc.createElementNS(SVG_NS, 'svg')
          doc.body.appendChild(bare)
        } else {
          host = doc.createElementNS(SVG_NS, 'svg')
          bare = doc.createElementNS(SVG_NS, tag.toLowerCase())
          host.appendChild(bare)
          doc.body.appendChild(host)
        }
      } else {
        bare = doc.createElement(tag)
        doc.body.appendChild(bare)
      }
      const cs = getComputedStyle(bare)
      for (let i = 0; i < cs.length; i++) {
        const name = cs[i]
        if (name == null || name.startsWith('--')) continue
        map.set(name, cs.getPropertyValue(name))
      }
      if (host != null) host.remove()
      else bare.remove()
    }
    defaultsCache.set(cacheKey, map)
    return map
  }

  const describe = (el: Element, index: number): string => {
    const id = el.id ? `#${el.id}` : ''
    const cls = el.classList.length > 0 ? `.${[...el.classList].slice(0, 2).join('.')}` : ''
    return `<${el.tagName.toLowerCase()}${id}${cls}>（第 ${index} 个）`
  }

  /** 解析 CSS content 字符串里的转义序列（如 \e601、\2022、\"、\\）并兼容 CSS3 alt-text 语法（"x" / "alt"） */
  const decodeCssContent = (raw: string): { kind: 'none' | 'empty' | 'text' | 'url' | 'unsupported'; text?: string; url?: string } => {
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed === 'none' || trimmed === 'normal') return { kind: 'none' }
    // 去掉 CSS3 alt text 部分（如 `"" / ""` 或 `"★" / "star"`）
    const slashSplit = trimmed.replace(/\s+\/\s+(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*')\s*$/, '').trim()
    if (slashSplit === '""' || slashSplit === "''") return { kind: 'empty' }
    if (slashSplit.startsWith('url(')) {
      const um = /url\(\s*(['"]?)(.*?)\1\s*\)/.exec(slashSplit)
      if (um != null && um[2] != null) return { kind: 'url', url: um[2] }
    }
    // 单个或多个相邻引号串（如 "\e600" 或 "a" "b"）
    if (/^(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*')(?:\s+(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'))*$/.test(slashSplit)) {
      let decoded = ''
      const strRe = /"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'/g
      let m = strRe.exec(slashSplit)
      while (m != null) {
        const body = m[1] != null ? m[1] : (m[2] != null ? m[2] : '')
        decoded += body.replace(/\\([0-9a-fA-F]{1,6})\s?|\\(.)/g, (_all, hex: string | undefined, ch: string | undefined) => {
          if (hex != null) {
            const cp = parseInt(hex, 16)
            return Number.isNaN(cp) ? '' : String.fromCodePoint(cp)
          }
          return ch != null ? ch : ''
        })
        m = strRe.exec(slashSplit)
      }
      return decoded === '' ? { kind: 'empty' } : { kind: 'text', text: decoded }
    }
    return { kind: 'unsupported' }
  }

  /** 剔除 currentColor 引发的幽灵冗余属性 + 4 边等价长腿折叠为简写（大幅瘦身且零视觉损失） */
  const compactDecls = (
    rawDecls: Array<[string, string]>,
    cs: CSSStyleDeclaration,
    counters: { ghostSkipped: number; shorthandCollapsed: number },
  ): string[] => {
    const colorVal = cs.getPropertyValue('color')
    const outlineStyle = cs.getPropertyValue('outline-style')
    const outlineWidth = cs.getPropertyValue('outline-width')
    const columnRuleStyle = cs.getPropertyValue('column-rule-style')
    const columnRuleWidth = cs.getPropertyValue('column-rule-width')
    const rowRuleStyle = cs.getPropertyValue('row-rule-style')
    const rowRuleWidth = cs.getPropertyValue('row-rule-width')
    const textDecoLine = cs.getPropertyValue('text-decoration-line')
    const strokeW = cs.getPropertyValue('-webkit-text-stroke-width')
    const transformVal = cs.getPropertyValue('transform')
    const perspectiveVal = cs.getPropertyValue('perspective')
    const borderSideStyle: Record<string, string> = {
      top: cs.getPropertyValue('border-top-style'),
      right: cs.getPropertyValue('border-right-style'),
      bottom: cs.getPropertyValue('border-bottom-style'),
      left: cs.getPropertyValue('border-left-style'),
    }
    const borderSideWidth: Record<string, string> = {
      top: cs.getPropertyValue('border-top-width'),
      right: cs.getPropertyValue('border-right-width'),
      bottom: cs.getPropertyValue('border-bottom-width'),
      left: cs.getPropertyValue('border-left-width'),
    }

    const map = new Map<string, string>()
    for (const [prop, rawVal] of rawDecls) {
      // 跳过浏览器内部元数据、flex 初始值噪音与无视觉效果的幽灵属性
      if (
        prop === '-webkit-locale' ||
        prop === '-webkit-tap-highlight-color' ||
        prop === 'text-size-adjust' ||
        prop === 'color-scheme' ||
        prop === 'text-autospace' ||
        prop === 'dynamic-range-limit' ||
        prop === '-webkit-box-align' ||
        prop === '-webkit-box-pack' ||
        prop === '-webkit-box-flex' ||
        prop === '-webkit-box-direction' ||
        prop === '-webkit-text-decorations-in-effect'
      ) {
        counters.ghostSkipped += 1; continue
      }
      // 裸 iframe 探针非 flex/grid 子项，min-width/min-height 报 0px；flex/grid 子项报初始值 auto，实属无效噪音
      if ((prop === 'min-width' || prop === 'min-height') && rawVal === 'auto') {
        counters.ghostSkipped += 1; continue
      }
      // Chrome 将 white-space: nowrap 拆成 text-wrap-mode: nowrap；降回通用 white-space: nowrap 兼容旧版微信 WebView
      if (prop === 'text-wrap-mode') {
        if (rawVal === 'nowrap' && !map.has('white-space')) {
          map.set('white-space', 'nowrap')
        } else {
          counters.ghostSkipped += 1
        }
        continue
      }
      if (prop === 'transform-origin' && (transformVal === 'none' || transformVal === '')) {
        counters.ghostSkipped += 1; continue
      }
      if (prop === 'perspective-origin' && (perspectiveVal === 'none' || perspectiveVal === '')) {
        counters.ghostSkipped += 1; continue
      }
      if (prop === 'outline-color' || prop === 'outline-width' || prop === 'outline-style' || prop === 'outline-offset') {
        if (outlineStyle === 'none' || outlineWidth === '0px') { counters.ghostSkipped += 1; continue }
      }
      if (prop === 'column-rule-color' || prop === 'column-rule-width' || prop === 'column-rule-style') {
        if (columnRuleStyle === 'none' || columnRuleWidth === '0px') { counters.ghostSkipped += 1; continue }
      }
      if (prop === 'row-rule-color' || prop === 'row-rule-width' || prop === 'row-rule-style') {
        if (rowRuleStyle === 'none' || rowRuleStyle === '' || rowRuleWidth === '0px') { counters.ghostSkipped += 1; continue }
      }
      if (prop === 'text-decoration-color' || prop === 'text-decoration-style' || prop === 'text-decoration-thickness') {
        if (textDecoLine === 'none') { counters.ghostSkipped += 1; continue }
      }
      if (prop === '-webkit-text-fill-color' || prop === 'caret-color' || prop === 'text-emphasis-color') {
        if (rawVal === colorVal) { counters.ghostSkipped += 1; continue }
      }
      if (prop === '-webkit-text-stroke-color') {
        if (strokeW === '0px' || strokeW === '') { counters.ghostSkipped += 1; continue }
      }
      // Tailwind v4 全局 `* { border: 0 solid var(--border) }` 会令所有元素带 border-style: solid + border-width: 0px；
      // 若不连同 width===0px 一并剔除，只烤出 border-style: solid 离开 Tailwind reset 后会变成 3px 粗边框！
      const bMatch = /^border-(top|right|bottom|left)-(width|style|color)$/.exec(prop)
      if (bMatch != null) {
        const side = bMatch[1]!
        if (borderSideStyle[side] === 'none' || borderSideWidth[side] === '0px') {
          counters.ghostSkipped += 1
          continue
        }
      }
      map.set(prop, normalizeColorValue(rawVal))
    }

    // 4 边简写折叠（margin / padding / border-radius / 四边完全一致的 border）
    const collapseFourSide = (shorthand: string, keys: [string, string, string, string]) => {
      const [k0, k1, k2, k3] = keys
      if (!map.has(k0) || !map.has(k1) || !map.has(k2) || !map.has(k3)) return
      const v0 = map.get(k0)!
      const v1 = map.get(k1)!
      const v2 = map.get(k2)!
      const v3 = map.get(k3)!
      let compact: string
      if (v0 === v1 && v1 === v2 && v2 === v3) compact = v0
      else if (v0 === v2 && v1 === v3) compact = `${v0} ${v1}`
      else if (v1 === v3) compact = `${v0} ${v1} ${v2}`
      else compact = `${v0} ${v1} ${v2} ${v3}`
      map.delete(k0); map.delete(k1); map.delete(k2); map.delete(k3)
      map.set(shorthand, compact)
      counters.shorthandCollapsed += 1
    }
    collapseFourSide('margin', ['margin-top', 'margin-right', 'margin-bottom', 'margin-left'])
    collapseFourSide('padding', ['padding-top', 'padding-right', 'padding-bottom', 'padding-left'])
    collapseFourSide('border-radius', [
      'border-top-left-radius', 'border-top-right-radius',
      'border-bottom-right-radius', 'border-bottom-left-radius',
    ])

    // column-gap + row-gap 相等时折叠为单条 gap（微信存活白名单支持 gap）
    const cGap = map.get('column-gap')
    const rGap = map.get('row-gap')
    if (cGap != null && rGap != null && cGap === rGap) {
      map.delete('column-gap')
      map.delete('row-gap')
      map.set('gap', cGap)
      counters.shorthandCollapsed += 1
    }

    // 若四边 border-*-width/style/color 都存在且四边完全相同 → 合并为单条 border；否则逐边折叠为 border-{side}
    const bw = [map.get('border-top-width'), map.get('border-right-width'), map.get('border-bottom-width'), map.get('border-left-width')]
    const bs = [map.get('border-top-style'), map.get('border-right-style'), map.get('border-bottom-style'), map.get('border-left-style')]
    const bc = [map.get('border-top-color'), map.get('border-right-color'), map.get('border-bottom-color'), map.get('border-left-color')]
    if (
      bw[0] != null && bw.every((x) => x === bw[0]) &&
      bs[0] != null && bs.every((x) => x === bs[0]) &&
      bc[0] != null && bc.every((x) => x === bc[0])
    ) {
      for (const side of ['top', 'right', 'bottom', 'left']) {
        map.delete(`border-${side}-width`)
        map.delete(`border-${side}-style`)
        map.delete(`border-${side}-color`)
      }
      map.set('border', `${bw[0]} ${bs[0]} ${bc[0]}`)
      counters.shorthandCollapsed += 1
    } else {
      for (const side of ['top', 'right', 'bottom', 'left']) {
        const sw = map.get(`border-${side}-width`)
        const ss = map.get(`border-${side}-style`)
        const sc = map.get(`border-${side}-color`)
        if (sw != null && ss != null && sc != null) {
          map.delete(`border-${side}-width`)
          map.delete(`border-${side}-style`)
          map.delete(`border-${side}-color`)
          map.set(`border-${side}`, `${sw} ${ss} ${sc}`)
          counters.shorthandCollapsed += 1
        }
      }
    }

    const out: string[] = []
    for (const [k, v] of map.entries()) out.push(`${k}: ${v}`)
    return out
  }

  const losses: string[] = []
  const stats = {
    inlinedSvgUseCount: 0,
    resolvedUrlCount: 0,
    canvasSnapshotCount: 0,
    ghostPropSkippedCount: 0,
    shorthandCollapsedCount: 0,
    rewrittenSelectorCount: 0,
    wechatTagConvertedCount: 0,
    wechatEmptyFixedCount: 0,
    wechatDataBgStrippedCount: 0,
    wechatPositionMarginCount: 0,
    wechatPositionGridCount: 0,
    wechatPositionWarnCount: 0,
    wechatSvgGradFallbackCount: 0,
    wechatBorderAbsorbedCount: 0,
    wechatFlexIsolatedCount: 0,
    wechatHiddenRemovedCount: 0,
  }

  // ── 构建高保真基础克隆（供「纯净规则版」与「行内烘焙版」共同派生） ──
  const cleanClone = selected.cloneNode(true) as Element
  const originals = [selected, ...selected.querySelectorAll('*')]
  const cleanClones = [cleanClone, ...cleanClone.querySelectorAll('*')]

  // 1) 剥离 <script>/<noscript> 与 HTML 注释；同步表单实时值；绝对化相对 URL；内联 SVG <use>；快照 <canvas>
  const toRemoveClean: Node[] = []
  const stripCommentsAndScripts = (parent: Node) => {
    for (const child of [...parent.childNodes]) {
      if (child.nodeType === 8) {
        toRemoveClean.push(child)
        continue
      }
      if (child.nodeType === 1) {
        const tag = (child as Element).tagName.toLowerCase()
        if (tag === 'script' || tag === 'noscript') {
          toRemoveClean.push(child)
          continue
        }
        stripCommentsAndScripts(child)
      }
    }
  }
  stripCommentsAndScripts(cleanClone)

  originals.forEach((orig, i) => {
    const target = cleanClones[i]
    if (target == null) return
    const tag = orig.tagName.toLowerCase()

    // 绝对化 <img> / <source> / <video poster>
    if (tag === 'img') {
      const imgOrig = orig as HTMLImageElement
      const bestSrc = imgOrig.currentSrc !== '' ? imgOrig.currentSrc : imgOrig.src
      const rawAttr = target.getAttribute('src')
      if (bestSrc !== '' && bestSrc !== rawAttr) {
        target.setAttribute('src', bestSrc)
        stats.resolvedUrlCount += 1
      }
      if (target.hasAttribute('srcset')) {
        // currentSrc 已选定最适配资源，剥除可能含相对路径的 srcset 防 404
        target.removeAttribute('srcset')
      }
    } else if (tag === 'source') {
      const srcAttr = target.getAttribute('src')
      if (srcAttr != null && srcAttr !== '' && !/^(?:data:|blob:|https?:)/i.test(srcAttr)) {
        try {
          target.setAttribute('src', new URL(srcAttr, document.baseURI).href)
          stats.resolvedUrlCount += 1
        } catch { /* ignore */ }
      }
    } else if (tag === 'video') {
      const poster = target.getAttribute('poster')
      if (poster != null && poster !== '' && !/^(?:data:|blob:|https?:)/i.test(poster)) {
        try {
          target.setAttribute('poster', new URL(poster, document.baseURI).href)
          stats.resolvedUrlCount += 1
        } catch { /* ignore */ }
      }
    } else if (tag === 'input') {
      const inp = orig as HTMLInputElement
      if (inp.type === 'checkbox' || inp.type === 'radio') {
        if (inp.checked) target.setAttribute('checked', '')
        else target.removeAttribute('checked')
      } else if (inp.type !== 'password' && inp.value !== '') {
        target.setAttribute('value', inp.value)
      }
    } else if (tag === 'textarea') {
      target.textContent = (orig as HTMLTextAreaElement).value
    } else if (tag === 'option') {
      if ((orig as HTMLOptionElement).selected) target.setAttribute('selected', '')
      else target.removeAttribute('selected')
    } else if (tag === 'canvas') {
      try {
        const dataUrl = (orig as HTMLCanvasElement).toDataURL('image/png')
        if (dataUrl !== '' && dataUrl !== 'data:,') {
          const img = document.createElement('img')
          img.src = dataUrl
          if (target.hasAttribute('class')) img.setAttribute('class', target.getAttribute('class')!)
          if (target.hasAttribute('style')) img.setAttribute('style', target.getAttribute('style')!)
          const r = orig.getBoundingClientRect()
          if (r.width > 0 && r.height > 0) {
            img.width = Math.round(r.width)
            img.height = Math.round(r.height)
          }
          target.replaceWith(img)
          cleanClones[i] = img
          stats.canvasSnapshotCount += 1
        }
      } catch {
        // 跨域 tainted canvas 保持原样
      }
    }

    // 绝对化元素原有行内 style 中的相对 url(...)
    const rawStyle = target.getAttribute('style')
    if (rawStyle != null && rawStyle.includes('url(')) {
      const absRes = absolutizeCssUrls(rawStyle, document.baseURI)
      if (absRes.changed > 0) {
        target.setAttribute('style', absRes.value)
        stats.resolvedUrlCount += absRes.changed
      }
    }
  })

  for (const n of toRemoveClean) {
    if (n.parentNode != null) n.parentNode.removeChild(n)
  }

  // 内联外部 SVG <use href="#symbolId">（在 cleanClone 上执行，规则版与行内版双受益！）
  const inlineSvgUses = (rootEl: Element) => {
    const uses = [...rootEl.querySelectorAll('use')]
    for (const useEl of uses) {
      const href = useEl.getAttribute('href') != null
        ? useEl.getAttribute('href')
        : useEl.getAttributeNS('http://www.w3.org/1999/xlink', 'href')
      if (href == null || !href.startsWith('#')) continue
      const symId = href.slice(1)
      if (symId === '') continue
      // 若 symbol 已在子树内部则无需内联
      if (rootEl.querySelector(`[id="${CSS.escape(symId)}"]`) != null) continue
      const refEl = document.getElementById(symId)
      if (refEl == null) continue
      const parentSvg = useEl.closest('svg')
      if (refEl.tagName.toLowerCase() === 'symbol') {
        const vb = refEl.getAttribute('viewBox')
        if (parentSvg != null && vb != null && !parentSvg.hasAttribute('viewBox')) {
          parentSvg.setAttribute('viewBox', vb)
        }
        const g = document.createElementNS(SVG_NS, 'g')
        for (const attr of [...useEl.attributes]) {
          if (attr.name === 'href' || attr.name === 'xlink:href') continue
          g.setAttribute(attr.name, attr.value)
        }
        for (const child of [...refEl.childNodes]) {
          g.appendChild(child.cloneNode(true))
        }
        useEl.replaceWith(g)
        stats.inlinedSvgUseCount += 1
      } else {
        const clonedRef = refEl.cloneNode(true) as Element
        clonedRef.removeAttribute('id')
        useEl.replaceWith(clonedRef)
        stats.inlinedSvgUseCount += 1
      }
    }
  }
  inlineSvgUses(cleanClone)

  if (stats.inlinedSvgUseCount > 0) {
    losses.push(`SVG 图标内联：已将 ${stats.inlinedSvgUseCount} 处外部 <use href="#..."> 符号内联进子树（脱离原页面图标不再空白）`)
  }
  if (stats.resolvedUrlCount > 0) {
    losses.push(`资源地址绝对化：已将 ${stats.resolvedUrlCount} 处相对图片/背景 URL 解析为绝对地址`)
  }
  if (stats.canvasSnapshotCount > 0) {
    losses.push(`Canvas 快照：已将 ${stats.canvasSnapshotCount} 个 <canvas> 固化为 PNG 图像`)
  }

  // ── 规则级配对纯净 HTML（定格于行内烘焙之前，不混入计算值行内样式，完整保留 :hover/@media！）──
  // 关键修复：若选中节点是虚拟滚动容器（如微博 .wbpro-scroller-item）或吸顶元素，
  // 必须在 ruleRootClone 自身内联 style 与规则末尾中和其 position:absolute/fixed、
  // top/right/bottom/left、纯平移 transform/translate，否则在「预览1:1原貌」或
  // 「复制单文件HTML」里整块会被直接甩出视口！
  const detachedForRuleMatch = cleanClone.cloneNode(true) as Element
  const ruleRootClone = cleanClone.cloneNode(true) as Element
  ruleRootClone.classList.add('expub-snip-root')

  const rootCs = getComputedStyle(selected)
  const rootRect = selected.getBoundingClientRect()
  const rootPos = rootCs.getPropertyValue('position')
  const rootTransform = rootCs.getPropertyValue('transform')
  const rootTranslate = rootCs.getPropertyValue('translate')
  const isPureTranslateTransform = (val: string): boolean =>
    /^matrix\(1,\s*0,\s*0,\s*1,\s*[^,]+,\s*[^()]+\)$/.test(val) ||
    /^matrix3d\(1,\s*0,\s*0,\s*0,\s*0,\s*1,\s*0,\s*0,\s*0,\s*0,\s*1,\s*0,\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*1\)$/.test(val) ||
    /^translate(?:3d|X|Y)?\([^()]+\)$/i.test(val)
  const isRootVirtualOffset =
    rootPos === 'absolute' ||
    rootPos === 'fixed' ||
    (rootTransform !== '' && rootTransform !== 'none' && isPureTranslateTransform(rootTransform)) ||
    (rootTranslate !== '' && rootTranslate !== 'none')

  // 清理 ruleRootClone 自身 inline style 里的虚拟滚动偏移属性
  if (isRootVirtualOffset) {
    const rawRootStyle = ruleRootClone.getAttribute('style')
    if (rawRootStyle != null && rawRootStyle.trim() !== '') {
      const cleanedParts = rawRootStyle
        .split(';')
        .map((s) => s.trim())
        .filter((s) => {
          if (s === '') return false
          const prop = s.split(':')[0]?.trim().toLowerCase() || ''
          if (prop === 'position' || prop === 'top' || prop === 'right' || prop === 'bottom' || prop === 'left' || prop === 'inset' || prop === 'translate' || prop === 'will-change') {
            return false
          }
          if (prop === 'transform') {
            const val = s.slice(s.indexOf(':') + 1).trim()
            if (isPureTranslateTransform(val)) return false
          }
          return true
        })
      if (cleanedParts.length > 0) ruleRootClone.setAttribute('style', cleanedParts.join('; '))
      else ruleRootClone.removeAttribute('style')
    }
  }
  const htmlClean = ruleRootClone.outerHTML

  // ── 有效透明背景检测 ──
  const rootBgSelf = rootCs.getPropertyValue('background-color')
  const isRootTransparent = rootBgSelf === '' || rootBgSelf === 'transparent' || rootBgSelf === 'rgba(0, 0, 0, 0)'
  const effectiveBg = isRootTransparent ? findEffectiveBg(selected.parentElement) : normalizeColorValue(rootBgSelf)

  // ── 原页面 html 根字号（确保 3.25rem 等 rem 单位与原站 1:1 对齐）──
  const docElCs = getComputedStyle(document.documentElement)
  const docRootFontSize = docElCs.getPropertyValue('font-size')

  // ── 规则级根节点继承基线（祖先继承来的字体/颜色/字号/行高/box-sizing）──
  const inheritedProps = [
    'font-family', 'font-size', 'font-weight', 'font-style', 'line-height',
    'letter-spacing', 'color', 'text-align', 'direction', 'box-sizing',
    '-webkit-font-smoothing',
  ]
  const rootInheritedDecls: string[] = []
  for (const prop of inheritedProps) {
    const val = rootCs.getPropertyValue(prop)
    if (val !== '') rootInheritedDecls.push(`${prop}: ${val}`)
  }
  const rootInheritedCss = `.expub-snip-root { ${rootInheritedDecls.join('; ')} }`

  // ── 规则级根节点中和规则（追加于规则 CSS 末尾，彻底压制 .wbpro-scroller-item 等虚拟滚动位偏与全屏撑爆）──
  const rootNeutralizeDecls: string[] = []
  if (isRootVirtualOffset) {
    if (rootPos === 'absolute' || rootPos === 'fixed') {
      rootNeutralizeDecls.push('position: relative !important')
    }
    rootNeutralizeDecls.push(
      'top: auto !important',
      'right: auto !important',
      'bottom: auto !important',
      'left: auto !important',
      'inset: auto !important',
      'margin-left: auto !important',
      'margin-right: auto !important',
    )
    if (rootTransform !== '' && rootTransform !== 'none' && isPureTranslateTransform(rootTransform)) {
      rootNeutralizeDecls.push('transform: none !important')
    }
    if (rootTranslate !== '' && rootTranslate !== 'none') {
      rootNeutralizeDecls.push('translate: none !important')
    }
  }
  if (rootRect.width >= 20 && rootRect.width < window.innerWidth - 40) {
    rootNeutralizeDecls.push(`max-width: ${Math.round(rootRect.width)}px`)
  }
  const rootNeutralizeCss = rootNeutralizeDecls.length > 0
    ? `.expub-snip-root { ${rootNeutralizeDecls.join('; ')}; }`
    : ''

  // ── 规则级 CSS 收集（带外部祖先选择器改写、@layer 保留、@property 收集）──
  const rewriteCounter = { rewritten: 0 }
  const ruleCollected = collectCss(document, selected, detachedForRuleMatch, matcher, rewriteCounter, document.baseURI)
  stats.rewrittenSelectorCount = rewriteCounter.rewritten

  // ── 收集选中子树用到的 CSS 自定义变量（--*）真值（SnipCSS / Tailwind v4 关键修复）──
  const varNameSet = new Set<string>()
  const extractVarNames = (cssChunk: string) => {
    const re = /var\(\s*(--[a-zA-Z0-9_-]+)/g
    let m = re.exec(cssChunk)
    while (m != null) {
      if (m[1] != null) varNameSet.add(m[1])
      m = re.exec(cssChunk)
    }
  }
  for (const r of ruleCollected.rules) extractVarNames(r)
  const rootRawStyle = selected.getAttribute('style')
  if (rootRawStyle != null) extractVarNames(rootRawStyle)
  const resolvedVarLines: string[] = []
  for (const varName of varNameSet) {
    let val = rootCs.getPropertyValue(varName).trim()
    if (val === '') val = docElCs.getPropertyValue(varName).trim()
    if (val !== '') {
      resolvedVarLines.push(`  ${varName}: ${val};`)
    }
  }
  const resolvedVarsCss = resolvedVarLines.length > 0
    ? `:root, .expub-snip-root {\n${resolvedVarLines.join('\n')}\n}`
    : ''

  // ── 开始行内 HTML 烘焙（基于原始结构克隆，与 cleanClone 隔离，确保 originals 与 clones 索引对齐）──
  const clone = selected.cloneNode(true) as Element
  const clones = [clone, ...clone.querySelectorAll('*')]

  // 先在 inline clone 上做与 cleanClone 相同的 URL 绝对化、表单值同步、canvas 快照与去注释/脚本
  // （暂不移除元素节点以保持 originals/clones 下标一一对应，最后再清理注释与脚本）
  originals.forEach((orig, i) => {
    const target = clones[i]
    if (target == null) return
    const tag = orig.tagName.toLowerCase()
    if (tag === 'img') {
      const imgOrig = orig as HTMLImageElement
      const bestSrc = imgOrig.currentSrc !== '' ? imgOrig.currentSrc : imgOrig.src
      if (bestSrc !== '') target.setAttribute('src', bestSrc)
      target.removeAttribute('srcset')
    } else if (tag === 'source') {
      const srcAttr = target.getAttribute('src')
      if (srcAttr != null && srcAttr !== '' && !/^(?:data:|blob:|https?:)/i.test(srcAttr)) {
        try { target.setAttribute('src', new URL(srcAttr, document.baseURI).href) } catch { /* ignore */ }
      }
    } else if (tag === 'input') {
      const inp = orig as HTMLInputElement
      if (inp.type === 'checkbox' || inp.type === 'radio') {
        if (inp.checked) target.setAttribute('checked', '')
        else target.removeAttribute('checked')
      } else if (inp.type !== 'password' && inp.value !== '') {
        target.setAttribute('value', inp.value)
      }
    } else if (tag === 'textarea') {
      target.textContent = (orig as HTMLTextAreaElement).value
    } else if (tag === 'option') {
      if ((orig as HTMLOptionElement).selected) target.setAttribute('selected', '')
      else target.removeAttribute('selected')
    }
  })

  // ── 尺寸自适应护栏：显式 width / 相对 width(%|calc) / auto margin 元素集 ──
  let fullWidthCount = 0
  let autoHeightCount = 0
  let autoWidthCount = 0
  const declaredWidthEls = new Set<Element>()
  const relativeWidthEls = new Set<Element>()
  const autoMarginLeftEls = new Set<Element>()
  const autoMarginRightEls = new Set<Element>()
  if (isFluid) {
    const inlineRe = /(?:^|;)\s*(?:width|inline-size)\s*:\s*([^;]+)/i
    const inlineMlAutoRe = /(?:^|;)\s*margin-left\s*:\s*auto\b/i
    const inlineMrAutoRe = /(?:^|;)\s*margin-right\s*:\s*auto\b/i
    const checkInlineFluid = (el: Element) => {
      const st = el.getAttribute('style') ?? ''
      const wm = inlineRe.exec(st)
      if (wm != null) {
        declaredWidthEls.add(el)
        if (/%|calc\(/i.test(wm[1] ?? '')) relativeWidthEls.add(el)
      }
      if (inlineMlAutoRe.test(st)) autoMarginLeftEls.add(el)
      if (inlineMrAutoRe.test(st)) autoMarginRightEls.add(el)
    }
    checkInlineFluid(selected)
    selected.querySelectorAll('[style]').forEach(checkInlineFluid)
    const stripPseudo = (sel: string): string =>
      sel
        .replace(/::[a-z-]+(\([^()]*\))?/g, '')
        .replace(/\(\s*:[a-z-]+(?:\([^()]*\))?\s*\)/g, '(*)')
        .replace(/::?(?:hover|active|focus|focus-within|focus-visible|visited|link|target|checked|disabled|enabled)\b/g, '')
    const walkWidthRules = (rules: CSSRuleList): void => {
      for (const rule of rules) {
        if (rule instanceof CSSStyleRule) {
          const wVal = rule.style.width !== '' ? rule.style.width : rule.style.inlineSize
          const mlAuto = rule.style.marginLeft === 'auto'
          const mrAuto = rule.style.marginRight === 'auto'
          if (wVal !== '' || mlAuto || mrAuto) {
            const isRelW = wVal !== '' && /%|calc\(/i.test(wVal)
            for (const raw of rule.selectorText.split(',')) {
              const probe = stripPseudo(raw).trim()
              if (probe === '') continue
              try {
                const apply = (el: Element) => {
                  if (wVal !== '') {
                    declaredWidthEls.add(el)
                    if (isRelW) relativeWidthEls.add(el)
                  }
                  if (mlAuto) autoMarginLeftEls.add(el)
                  if (mrAuto) autoMarginRightEls.add(el)
                }
                if (selected.matches(probe)) apply(selected)
                selected.querySelectorAll(probe).forEach(apply)
              } catch { /* ignore */ }
            }
          }
        } else if (rule instanceof CSSMediaRule || rule instanceof CSSSupportsRule) {
          walkWidthRules(rule.cssRules)
        } else if (rule instanceof CSSImportRule) {
          if (rule.styleSheet != null) walkWidthRules(rule.styleSheet.cssRules)
        } else {
          const nested = (rule as { cssRules?: CSSRuleList | null }).cssRules
          if (nested != null) walkWidthRules(nested)
        }
      }
    }
    for (const sheet of document.styleSheets) {
      try { walkWidthRules(sheet.cssRules) } catch { continue }
    }
  }

  // ── 换行敏感文本预检 ──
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
  const NEWLINE_SENSITIVE_RE = /^white-space(?:-collapse)?$/
  const NEWLINE_SENSITIVE_VAL_RE = /^(?:preserve|preserve-breaks|pre|pre-wrap|pre-line|break-spaces)$/
  let droppedWhitespaceCount = 0

  const usedFontsSet = new Set<string>()
  const usedAnimationsSet = new Set<string>()
  const compactCounters = { ghostSkipped: 0, shorthandCollapsed: 0 }
  type T_LiveBox = { w: number; h: number; pt: number; pr: number; pb: number; pl: number; bt: number; bb: number; cx: number; cy: number }
  const cloneBoxMap = new WeakMap<Element, T_LiveBox>()

  // ── 继承去重与 SVG 几何瘦身表（避免 55 个后代重复 250 字符 font-family 与 <path> 重复 d:path(...)）──
  const SVG_GEOM_TAGS = new Set([
    'path', 'rect', 'circle', 'ellipse', 'line', 'polygon', 'polyline',
    'defs', 'clippath', 'mask', 'lineargradient', 'radialgradient', 'stop',
  ])
  const SVG_GEOM_ATTR_PROPS = new Set(['d', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y'])
  const SVG_GEOM_SKIP_TEXT_RE = /^(?:font-|text-|line-height$|letter-spacing$|word-spacing$|white-space|word-break$|overflow-wrap$|cursor$|color$|direction$|writing-mode$)/
  const SAFE_INHERITED_PROPS = new Set([
    'font-family', 'font-size', 'font-weight', 'font-style', 'line-height',
    'letter-spacing', 'word-spacing', 'color', 'text-align', 'text-transform',
    'direction', 'white-space', 'word-break', 'overflow-wrap', 'visibility',
  ])
  const NEUTRAL_INHERIT_TAGS = new Set([
    'div', 'section', 'span', 'img', 'header', 'nav', 'main', 'article',
    'aside', 'footer', 'figure', 'figcaption', 'svg', 'g', 'tspan',
  ])
  const WECHAT_LOWERED_NEUTRAL_TAGS = new Set([
    'button', 'a', 'label', 'summary', 'form', 'fieldset', 'legend',
    'dialog', 'dl', 'dt', 'dd', 'address', 'hgroup', 'search',
  ])

  originals.forEach((orig, i) => {
    const target = clones[i]
    if (target == null) return

    if (target.tagName === 'A' && target.hasAttribute('href')) {
      target.removeAttribute('href')
      if (!losses.some((l) => l.startsWith('链接（href）：'))) {
        losses.push(`链接（href）：已全部剥离——${describe(orig, i)} 等元素的 <a> 变为纯文本（单文件复现版仍保留原链接）`)
      }
    }

    const cs = getComputedStyle(orig)
    const origRect = orig.getBoundingClientRect()
    cloneBoxMap.set(target, {
      w: origRect.width,
      h: origRect.height,
      pt: pxOf(cs.paddingTop),
      pr: pxOf(cs.paddingRight),
      pb: pxOf(cs.paddingBottom),
      pl: pxOf(cs.paddingLeft),
      bt: pxOf(cs.borderTopWidth),
      bb: pxOf(cs.borderBottomWidth),
      cx: origRect.left + origRect.width / 2,
      cy: origRect.top + origRect.height / 2,
    })
    const parentCs = i > 0 && orig.parentElement != null ? getComputedStyle(orig.parentElement) : null
    const tagLower = orig.tagName.toLowerCase()
    const isSvg = orig instanceof SVGElement
    const isSvgGeom = isSvg && SVG_GEOM_TAGS.has(tagLower)
    const isNeutralInherit =
      NEUTRAL_INHERIT_TAGS.has(tagLower) ||
      (isWechatMode && WECHAT_LOWERED_NEUTRAL_TAGS.has(tagLower))
    const usedFont = customFontOf(cs)
    if (usedFont != null) usedFontsSet.add(usedFont)
    for (const animName of cs.getPropertyValue('animation-name').split(',')) {
      const n = animName.trim()
      if (n !== '' && n !== 'none') usedAnimationsSet.add(n)
    }

    const rawDecls: Array<[string, string]> = []
    if (mode === 'whitelist') {
      for (const prop of whitelist) {
        const value = cs.getPropertyValue(prop)
        if (value !== '') rawDecls.push([prop, value])
      }
    } else {
      const defaults = defaultsFor(orig.tagName, isSvg)
      const ltrHorizontal =
        cs.getPropertyValue('writing-mode') === 'horizontal-tb' &&
        cs.getPropertyValue('direction') === 'ltr'
      // 根节点在微信模式下强制写入核心继承防火墙属性，防止微信 .rich_media_content (17px/#333) 渗入
      const rootFirewallProps = i === 0 && isWechatMode && !isSvg
        ? new Set(['font-family', 'font-size', 'color', 'line-height'])
        : null
      for (let j = 0; j < cs.length; j++) {
        const camel = cs[j]
        if (camel == null || camel.startsWith('--')) continue
        const kebabName = kebab(camel)
        if (ltrHorizontal && LOGICAL_PROP_RE.test(kebabName)) continue
        const value = cs.getPropertyValue(camel)
        if (value === '') continue
        const isFirewall = rootFirewallProps != null && rootFirewallProps.has(kebabName)
        if (!isFirewall && value === defaults.get(camel)) continue

        // 1) 非文本 SVG 几何元素：跳过与属性重复的 d/cx/cy/r/fill-rule/clip-rule 及全部 HTML 排版噪音
        if (isSvgGeom) {
          if (SVG_GEOM_ATTR_PROPS.has(kebabName) && orig.hasAttribute(kebabName)) {
            compactCounters.ghostSkipped += 1
            continue
          }
          if ((kebabName === 'fill-rule' || kebabName === 'clip-rule') && orig.getAttribute(kebabName) === value) {
            compactCounters.ghostSkipped += 1
            continue
          }
          if (SVG_GEOM_SKIP_TEXT_RE.test(kebabName) || kebabName === 'box-sizing') {
            compactCounters.ghostSkipped += 1
            continue
          }
          if (kebabName === 'fill' && !orig.hasAttribute('fill') && parentCs != null && value === parentCs.getPropertyValue('fill')) {
            compactCounters.ghostSkipped += 1
            continue
          }
          if (kebabName === 'stroke' && !orig.hasAttribute('stroke') && parentCs != null && value === parentCs.getPropertyValue('stroke')) {
            compactCounters.ghostSkipped += 1
            continue
          }
        }

        // 2) 中性容器子节点：与直接父元素完全一致的可继承排版属性直接省略（天然继承根节点防火墙）
        if (i > 0 && parentCs != null && isNeutralInherit && SAFE_INHERITED_PROPS.has(kebabName)) {
          if (value === parentCs.getPropertyValue(camel)) {
            compactCounters.ghostSkipped += 1
            continue
          }
        }
        // <img> 不渲染文本，跳过其多余字体/行高/颜色声明
        if (tagLower === 'img' && SAFE_INHERITED_PROPS.has(kebabName) && kebabName !== 'visibility') {
          compactCounters.ghostSkipped += 1
          continue
        }

        rawDecls.push([kebabName, value])
      }
    }

    // <svg fill="currentColor"> 将属性固化为当前计算出的绝对色值，防止跨宿主 color 变化
    if (isSvg && tagLower === 'svg' && target.getAttribute('fill') === 'currentColor') {
      const bakedFill = normalizeColorValue(cs.getPropertyValue('fill'))
      if (bakedFill !== '' && bakedFill !== 'none') {
        target.setAttribute('fill', bakedFill)
      }
    }

    // 相对 url(...) 绝对化 & 换行敏感样式剔除
    const filteredDecls: Array<[string, string]> = []
    for (const [k, rawV] of rawDecls) {
      if (!sensitiveWhitespace && NEWLINE_SENSITIVE_RE.test(k) && NEWLINE_SENSITIVE_VAL_RE.test(rawV)) {
        droppedWhitespaceCount += 1
        continue
      }
      const abs = absolutizeCssUrls(rawV, document.baseURI)
      filteredDecls.push([k, abs.value])
    }

    // 幽灵属性剥离 + 4 边简写折叠 + 现代色域转 sRGB
    const decls = compactDecls(filteredDecls, cs, compactCounters)

    // 根节点定位残影中和 & 透明背景补底（仅 i === 0）
    if (i === 0) {
      let neutralized = 0
      let isRootTranslateStripped = false
      const isRootPosStretched =
        (rootPos === 'absolute' || rootPos === 'fixed') &&
        rootCs.getPropertyValue('top') !== 'auto' &&
        rootCs.getPropertyValue('bottom') !== 'auto'
      for (let d = decls.length - 1; d >= 0; d--) {
        const decl = decls[d] ?? ''
        if (/^position: (absolute|fixed)$/.test(decl)) {
          decls[d] = 'position: relative'
          neutralized += 1
          continue
        }
        if (/^(top|right|bottom|left|inset(?:-(?:block|inline)(?:-(?:start|end))?)?): /.test(decl)) {
          decls.splice(d, 1)
          neutralized += 1
          continue
        }
        if (/^(will-change|translate): /.test(decl)) {
          decls.splice(d, 1)
          neutralized += 1
          continue
        }
        if (/^transform: /.test(decl)) {
          const tv = decl.replace(/^transform:\s*/, '').trim()
          if (isPureTranslateTransform(tv)) {
            decls.splice(d, 1)
            neutralized += 1
            isRootTranslateStripped = true
          }
        }
      }
      if (isRootTranslateStripped) {
        for (let d = decls.length - 1; d >= 0; d--) {
          if (/^transform-origin: /.test(decls[d] ?? '')) decls.splice(d, 1)
        }
      }
      if (isRootPosStretched) {
        for (let d = decls.length - 1; d >= 0; d--) {
          if (/^(height|block-size): /.test(decls[d] ?? '')) decls.splice(d, 1)
        }
      }
      if (neutralized > 0) {
        losses.push(`根节点定位残影：已中和 ${neutralized} 处（absolute/fixed → relative，剥除滚动偏移与纯平移）`)
      }
      if (isFillTransparentBg && isRootTransparent && effectiveBg !== '') {
        decls.push(`background-color: ${effectiveBg}`)
        losses.push(`透明背景补底：根节点原为透明，已按祖先有效底色补全 background-color: ${effectiveBg}`)
      }
      // 根节点水平居中 margin（如宽屏上的 margin: 0 auto 烤成 margin-left: 160px; margin-right: 160px）
      // 贴进 677px 微信正文会向右严重偏移——还原为 auto 居中
      if (isFluid) {
        const mlPx = pxOf(cs.marginLeft)
        const mrPx = pxOf(cs.marginRight)
        if (mlPx >= 16 && Math.abs(mlPx - mrPx) <= 2) {
          for (let d = decls.length - 1; d >= 0; d--) {
            if (/^margin-(left|right): /.test(decls[d] ?? '')) decls.splice(d, 1)
          }
          // 若已被折叠为单条 margin，拆分保留上下、左右改 auto
          const mIdx = decls.findIndex((d) => /^margin: /.test(d ?? ''))
          if (mIdx >= 0) {
            const mt = cs.marginTop
            const mb = cs.marginBottom
            decls[mIdx] = mt === mb ? `margin: ${mt} auto` : `margin: ${mt} auto ${mb} auto`
          } else {
            decls.push('margin-left: auto', 'margin-right: auto')
          }
        }
      }
    }

    // 尺寸自适应启发式（fluid）
    if (isFluid) {
      const pos = cs.getPropertyValue('position')
      const rect = orig.getBoundingClientRect()
      if (rect.width >= 2 && (pos === 'static' || pos === 'relative')) {
        const parent = orig.parentElement
        if (parent != null) {
          const parentRect = parent.getBoundingClientRect()
          const pcs2 = getComputedStyle(parent)
          const pDisp = pcs2.display
          const grandParent = parent.parentElement
          const gpcs = grandParent != null ? getComputedStyle(grandParent) : null
          const isParentFlexItemShrink =
            gpcs != null &&
            (gpcs.display === 'flex' || gpcs.display === 'inline-flex') &&
            pcs2.getPropertyValue('flex-grow') === '0' &&
            !declaredWidthEls.has(parent)
          const parentShrinkWrap =
            /inline-(block|flex|grid)/.test(pDisp) ||
            pcs2.getPropertyValue('float') !== 'none' ||
            /content\)$/.test(pcs2.getPropertyValue('width')) ||
            pcs2.getPropertyValue('position') === 'absolute' ||
            pcs2.getPropertyValue('position') === 'fixed' ||
            isParentFlexItemShrink
          // 若当前元素本身带显式固定像素宽度声明（如 w-[180px]，排除 width:100% 等相对宽）且父级无显式宽度，
          // 不能把它改成 100%——否则父级靠它撑开、它又靠父级 100%，双方循环塌陷成 0px！
          const isSelfFixedAnchoringParent =
            declaredWidthEls.has(orig) && !relativeWidthEls.has(orig) && !declaredWidthEls.has(parent)
          if (parentRect.width >= 2 && pcs2.display !== 'table-row' && pcs2.display !== 'table-row-group' && !parentShrinkWrap && !isSelfFixedAnchoringParent) {
            const parentContentW = parentRect.width
              - pxOf(pcs2.borderLeftWidth) - pxOf(pcs2.borderRightWidth)
              - pxOf(pcs2.paddingLeft) - pxOf(pcs2.paddingRight)
            if (Math.abs(rect.width - parentContentW) < 1) {
              const hasMaxWidth = decls.some((d) => /^max-width: (?!none)/.test(d ?? ''))
              for (let d = 0; d < decls.length; d++) {
                const m = /^(width|inline-size): ([\d.]+)px$/.exec(decls[d] ?? '')
                if (m != null) {
                  decls[d] = `${m[1] != null ? m[1] : 'width'}: 100%`
                  fullWidthCount += 1
                  // 仅在根节点 (i === 0) 追加 max-width 保底；内层满宽子节点保持纯 100%，避免宽屏卡片被原站列宽截断
                  if (i === 0 && m[1] === 'width' && !hasMaxWidth && m[2] != null) {
                    decls.push(`max-width: ${m[2]}px`)
                  }
                }
              }
            }
          }
          // 水平 Flex 弹性子项：若原 CSS 写了 flex-grow>0 或百分比/calc 宽度，放开烘焙死像素宽，改为 flex-grow:1 + min-width:0
          const isRowFlexParent =
            (pDisp === 'flex' || pDisp === 'inline-flex') &&
            !pcs2.getPropertyValue('flex-direction').startsWith('column')
          if (i > 0 && isRowFlexParent) {
            const flexGrowNum = parseFloat(cs.getPropertyValue('flex-grow'))
            const isFlexFillItem =
              (!Number.isNaN(flexGrowNum) && flexGrowNum > 0) ||
              (relativeWidthEls.has(orig) && cs.getPropertyValue('flex-shrink') !== '0')
            if (isFlexFillItem) {
              const fwIdx = decls.findIndex((d) => /^(width|inline-size): [\d.]+px$/.test(d ?? ''))
              if (fwIdx >= 0) {
                decls.splice(fwIdx, 1)
                if ((Number.isNaN(flexGrowNum) || flexGrowNum === 0) && !decls.some((d) => /^flex-grow: /.test(d ?? ''))) {
                  decls.push('flex-grow: 1')
                }
                if (!decls.some((d) => /^min-width: /.test(d ?? ''))) {
                  decls.push('min-width: 0px')
                }
                autoWidthCount += 1
              }
            }
          }
        }
      }
      // 还原被 getComputedStyle 烤死成像素的 margin-left: auto / margin-right: auto（例如 Flex 右对齐按钮组）
      if (i > 0 && (autoMarginLeftEls.has(orig) || autoMarginRightEls.has(orig))) {
        const restoreAutoMargin = (side: 'left' | 'right') => {
          const singleIdx = decls.findIndex((d) => d.startsWith(`margin-${side}: `))
          if (singleIdx >= 0) {
            decls[singleIdx] = `margin-${side}: auto`
            return
          }
          const shortIdx = decls.findIndex((d) => d.startsWith('margin: '))
          if (shortIdx >= 0) {
            const mt = cs.marginTop
            const mr = side === 'right' || autoMarginRightEls.has(orig) ? 'auto' : cs.marginRight
            const mb = cs.marginBottom
            const ml = side === 'left' || autoMarginLeftEls.has(orig) ? 'auto' : cs.marginLeft
            decls[shortIdx] = `margin: ${mt} ${mr} ${mb} ${ml}`
          } else {
            decls.push(`margin-${side}: auto`)
          }
        }
        if (autoMarginLeftEls.has(orig)) restoreAutoMargin('left')
        if (autoMarginRightEls.has(orig)) restoreAutoMargin('right')
      }
      if (!declaredWidthEls.has(orig)) {
        const wIdx = decls.findIndex((d) => /^(width|inline-size): [\d.]+px$/.test(d ?? ''))
        if (wIdx >= 0) {
          const REPLACED_RE = /^(?:img|iframe|video|canvas|input|select|textarea|embed|object|svg)$/i
          const frozenW = pxOf(/^[\w-]+: ([\d.]+)px$/.exec(decls[wIdx] ?? '')?.[1] ?? '0')
          if (!REPLACED_RE.test(orig.tagName) && frozenW >= 2) {
            const self = orig as HTMLElement
            const savedW = self.style.width
            self.style.width = 'auto'
            const naturalRect = orig.getBoundingClientRect().width
            self.style.width = savedW
            const naturalContent = naturalRect
              - pxOf(cs.borderLeftWidth) - pxOf(cs.borderRightWidth)
              - pxOf(cs.paddingLeft) - pxOf(cs.paddingRight)
            // 修复 border-box 元素（如按钮/胶囊/Tailwind 节点）getComputedStyle().width 为含 padding+border 的外宽
            const naturalTarget = cs.boxSizing === 'border-box' ? naturalRect : naturalContent
            if (Math.abs(naturalTarget - frozenW) < 1) {
              decls.splice(wIdx, 1)
              autoWidthCount += 1
            }
          }
        }
      }
      const disp = cs.getPropertyValue('display')
      // ④ 等宽 Grid 轨道自适应：getComputedStyle 把 repeat(3, 1fr) 烤死成 "340px 340px 340px"，
      // 贴进窄容器（如微信文章正文）会撑出横向滚动条；检测到 ≥2 列等宽像素轨道时转回 repeat(N, minmax(0, 1fr))
      if (disp === 'grid' || disp === 'inline-grid') {
        const gIdx = decls.findIndex((d) => /^grid-template-columns: /.test(d ?? ''))
        if (gIdx >= 0) {
          const trackStr = (decls[gIdx] ?? '').replace(/^grid-template-columns:\s*/, '').trim()
          const tokens = trackStr.split(/\s+/)
          if (tokens.length >= 2 && tokens.every((t) => /^[\d.]+px$/.test(t))) {
            const firstPx = pxOf(tokens[0]!)
            if (firstPx >= 20 && tokens.every((t) => Math.abs(pxOf(t) - firstPx) <= 1.5)) {
              decls[gIdx] = `grid-template-columns: repeat(${tokens.length}, minmax(0, 1fr))`
            }
          }
        }
      }
      if (!isSvg && orig.children.length > 0 && disp !== 'none') {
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

    if (decls.length > 0) {
      target.setAttribute('style', decls.join('; '))
    }

    // Canvas 在样式烤完后再替换成 <img>（保留刚刚烘焙好的全部行内样式）
    if (orig.tagName.toLowerCase() === 'canvas') {
      try {
        const dataUrl = (orig as HTMLCanvasElement).toDataURL('image/png')
        if (dataUrl !== '' && dataUrl !== 'data:,') {
          const img = document.createElement('img')
          img.src = dataUrl
          if (target.hasAttribute('style')) img.setAttribute('style', target.getAttribute('style')!)
          target.replaceWith(img)
          clones[i] = img
        }
      } catch { /* ignore tainted */ }
    }
  })

  stats.ghostPropSkippedCount = compactCounters.ghostSkipped
  stats.shorthandCollapsedCount = compactCounters.shorthandCollapsed

  if (compactCounters.ghostSkipped > 0 || compactCounters.shorthandCollapsed > 0) {
    losses.push(`行内瘦身：剔除 ${compactCounters.ghostSkipped} 条无效 currentColor 幽灵属性，折叠 ${compactCounters.shorthandCollapsed} 组 4 边简写`)
  }
  if (isFluid) {
    if (fullWidthCount > 0) losses.push(`尺寸自适应：${fullWidthCount} 处满宽元素 width → 100% + max-width 保底`)
    if (autoHeightCount > 0) losses.push(`尺寸自适应：${autoHeightCount} 处内容驱动容器放开 height 定格`)
    if (autoWidthCount > 0) losses.push(`尺寸自适应：${autoWidthCount} 处内容驱动元素放开 width 定格`)
  }
  if (!sensitiveWhitespace && droppedWhitespaceCount > 0) {
    losses.push(`换行敏感样式：已剔除 ${droppedWhitespaceCount} 处无实际换行文本的 preserve/pre-wrap（免疫格式化掉行）`)
  } else if (sensitiveWhitespace) {
    losses.push('检测到文本节点含换行/连续空格：white-space: preserve 系已保留，建议保持单行')
  }

  // 类名剥离（仅影响行内版；htmlClean 始终保留完整类名）
  if (!isKeepClass) {
    let classCount = 0
    for (const el of clones) {
      if (el.hasAttribute('class')) {
        el.removeAttribute('class')
        classCount += 1
      }
    }
    if (classCount > 0) {
      losses.push(`CSS 类名：行内版已剥离 ${classCount} 处（规则复现版仍完整保留类名）`)
    }
  }

  // ── 伪元素物化 & 伪元素字体/动画回捞（修复旧版漏掉 ::before 图标字体的致命缺口！）──
  const BLOCK_DISPLAYS = new Set(['block', 'flex', 'grid', 'table', 'list-item', 'flow-root', 'table-row', 'table-cell', 'table-caption'])
  let pseudoContentCount = 0
  let pseudoUtilityCount = 0
  const pseudoUnsupported: string[] = []

  originals.forEach((orig, i) => {
    const target = clones[i]
    if (target == null) return
    const iconFont = customFontOf(getComputedStyle(orig))
    if (iconFont != null && !losses.some((l) => l.startsWith('字体图标：'))) {
      losses.push(`字体图标：检测到自定义字体 ${iconFont}（如 ${describe(orig, i)}）`)
    }
    for (const pseudo of ['::before', '::after']) {
      const pcs = getComputedStyle(orig, pseudo)
      const decoded = decodeCssContent(pcs.getPropertyValue('content'))
      if (decoded.kind === 'none') continue
      if (pcs.getPropertyValue('display') === 'none') continue

      // 关键修复：无论是否物化，都把伪元素用到的自定义字体与动画收进资产回捞清单！
      const pseudoFont = customFontOf(pcs)
      if (pseudoFont != null) usedFontsSet.add(pseudoFont)
      for (const animName of pcs.getPropertyValue('animation-name').split(',')) {
        const n = animName.trim()
        if (n !== '' && n !== 'none') usedAnimationsSet.add(n)
      }

      if (!isMaterialize) {
        if (decoded.kind !== 'empty') {
          losses.push(`${describe(orig, i)} 的 ${pseudo} 未物化（可勾选「物化伪元素」）`)
        }
        continue
      }

      const hostCs = getComputedStyle(orig)
      const rawPseudoDecls: Array<[string, string]> = []
      if (mode === 'whitelist') {
        for (const prop of whitelist) {
          if (prop === 'content') continue
          const v = pcs.getPropertyValue(prop)
          if (v !== '') rawPseudoDecls.push([prop, v])
        }
      } else {
        const defaults = defaultsFor('span', false)
        const ltrHorizontal =
          pcs.getPropertyValue('writing-mode') === 'horizontal-tb' &&
          pcs.getPropertyValue('direction') === 'ltr'
        for (let j = 0; j < pcs.length; j++) {
          const camel = pcs[j]
          if (camel == null || camel.startsWith('--') || camel === 'content') continue
          const kName = kebab(camel)
          if (ltrHorizontal && LOGICAL_PROP_RE.test(kName)) continue
          const v = pcs.getPropertyValue(camel)
          if (v === '' || v === defaults.get(camel)) continue
          if (SAFE_INHERITED_PROPS.has(kName) && v === hostCs.getPropertyValue(camel)) {
            compactCounters.ghostSkipped += 1
            continue
          }
          rawPseudoDecls.push([kName, v])
        }
      }
      const filteredPseudo: Array<[string, string]> = []
      for (const [k, rawV] of rawPseudoDecls) {
        if (!sensitiveWhitespace && NEWLINE_SENSITIVE_RE.test(k) && NEWLINE_SENSITIVE_VAL_RE.test(rawV)) continue
        filteredPseudo.push([k, absolutizeCssUrls(rawV, document.baseURI).value])
      }
      const pseudoDecls = compactDecls(filteredPseudo, pcs, compactCounters)
      const display = pcs.getPropertyValue('display')

      let mat: Element
      if (decoded.kind === 'url' && decoded.url != null) {
        mat = document.createElement('img')
        try {
          ;(mat as HTMLImageElement).src = new URL(decoded.url, document.baseURI).href
        } catch {
          ;(mat as HTMLImageElement).src = decoded.url
        }
        pseudoContentCount += 1
      } else if (decoded.kind === 'text' && decoded.text != null) {
        mat = document.createElement(BLOCK_DISPLAYS.has(display) ? 'div' : 'span')
        mat.textContent = decoded.text
        pseudoContentCount += 1
      } else if (decoded.kind === 'empty') {
        mat = document.createElement(BLOCK_DISPLAYS.has(display) ? 'div' : 'span')
        pseudoUtilityCount += 1
      } else {
        pseudoUnsupported.push(`${describe(orig, i)} 的 ${pseudo}（${pcs.getPropertyValue('content').slice(0, 30)}）——counter()/attr() 无法物化`)
        continue
      }
      if (pseudoDecls.length > 0) mat.setAttribute('style', pseudoDecls.join('; '))
      const pIsBorderBox = pcs.boxSizing === 'border-box'
      const pRawW = pxOf(pcs.width)
      const pRawH = pxOf(pcs.height)
      const pPt = pxOf(pcs.paddingTop)
      const pPr = pxOf(pcs.paddingRight)
      const pPb = pxOf(pcs.paddingBottom)
      const pPl = pxOf(pcs.paddingLeft)
      const pBt = pxOf(pcs.borderTopWidth)
      const pBb = pxOf(pcs.borderBottomWidth)
      const pBl = pxOf(pcs.borderLeftWidth)
      const pBr = pxOf(pcs.borderRightWidth)
      cloneBoxMap.set(mat, {
        w: pRawW > 0 ? (pIsBorderBox ? pRawW : pRawW + pPl + pPr + pBl + pBr) : 0,
        h: pRawH > 0 ? (pIsBorderBox ? pRawH : pRawH + pPt + pPb + pBt + pBb) : 0,
        pt: pPt, pr: pPr, pb: pPb, pl: pPl, bt: pBt, bb: pBb, cx: 0, cy: 0,
      })
      if (pseudo === '::before') target.insertBefore(mat, target.firstChild)
      else target.appendChild(mat)
    }
  })

  if (isMaterialize && (pseudoContentCount > 0 || pseudoUtilityCount > 0)) {
    losses.push(`伪元素物化：内容型 ${pseudoContentCount} 个、功能型 ${pseudoUtilityCount} 个`)
  }
  losses.push(...pseudoUnsupported)

  // 清理 inline clone 中的注释与脚本，并内联 SVG <use>
  const toRemoveInline: Node[] = []
  const stripInlineNoise = (parent: Node) => {
    for (const child of [...parent.childNodes]) {
      if (child.nodeType === 8) {
        toRemoveInline.push(child)
        continue
      }
      if (child.nodeType === 1) {
        const tag = (child as Element).tagName.toLowerCase()
        if (tag === 'script' || tag === 'noscript') {
          toRemoveInline.push(child)
          continue
        }
        stripInlineNoise(child)
      }
    }
  }
  stripInlineNoise(clone)
  for (const n of toRemoveInline) {
    if (n.parentNode != null) n.parentNode.removeChild(n)
  }
  inlineSvgUses(clone)

  if (defaultsProbe.frame != null) defaultsProbe.frame.remove()

  // ── 微信公众号专精净化（对照 WECHAT_WRITING_GUIDE 实测两轮过滤矩阵）──
  // 微信导入+保存会静默删除：button/a(剥壳清样式)/input/textarea/details、空 span、
  // id 属性、position、filter、background-image data:URI（连坐删光整段 style 并弹窗报错），
  // 并且空 <section> 会被硬塞 <span leaf=""><br></span> 撑高、SVG 内 id 全灭导致 url(#grad) 变黑。
  // 以下在保留原始行内排版的基础上逐项做微信存活降级：
  let finalRoot: Element = clone
  if (isWechatMode) {
    /** 将内联 style 串解析为有序 Map，便于增删改 */
    const parseStyleMap = (el: Element): Map<string, string> => {
      const m = new Map<string, string>()
      const raw = el.getAttribute('style')
      if (raw == null || raw.trim() === '') return m
      // 按分号切分，避开引号与括号内的分号（例如 data:image/svg+xml;...）
      let depth = 0
      let quote = ''
      let start = 0
      const parts: string[] = []
      for (let idx = 0; idx < raw.length; idx++) {
        const ch = raw[idx]!
        if (quote !== '') {
          if (ch === '\\' && idx + 1 < raw.length) { idx += 1; continue }
          if (ch === quote) quote = ''
          continue
        }
        if (ch === '"' || ch === "'") { quote = ch; continue }
        if (ch === '(') depth += 1
        else if (ch === ')' && depth > 0) depth -= 1
        else if (ch === ';' && depth === 0) {
          parts.push(raw.slice(start, idx))
          start = idx + 1
        }
      }
      parts.push(raw.slice(start))
      for (const seg of parts) {
        const colon = seg.indexOf(':')
        if (colon <= 0) continue
        const k = seg.slice(0, colon).trim().toLowerCase()
        const v = seg.slice(colon + 1).trim()
        if (k !== '' && v !== '') m.set(k, v)
      }
      return m
    }
    const writeStyleMap = (el: Element, m: Map<string, string>) => {
      if (m.size === 0) el.removeAttribute('style')
      else {
        const pairs: string[] = []
        for (const [k, v] of m.entries()) pairs.push(`${k}: ${v}`)
        el.setAttribute('style', pairs.join('; '))
      }
    }

    /** 1) SVG url(#gradId) 渐变降级（必须在删 id 之前查表！） */
    const resolveGradientSolidColor = (gradId: string, svgRoot: Element | null): string | null => {
      const escaped = typeof CSS !== 'undefined' && CSS.escape != null ? CSS.escape(gradId) : gradId
      const gradEl = (svgRoot != null ? svgRoot.querySelector(`#${escaped}`) : null) || document.getElementById(gradId)
      if (gradEl == null) return null
      const tag = gradEl.tagName.toLowerCase()
      if (tag !== 'lineargradient' && tag !== 'radialgradient') return null
      const stops = [...gradEl.querySelectorAll('stop')]
      if (stops.length === 0) return null
      // 优先取中间位置（或首个不透明）的 stop 颜色，观感最接近渐变主色调
      const pick = stops[Math.floor(stops.length / 2)] || stops[0]!
      const sc = pick.getAttribute('stop-color') || getComputedStyle(pick).getPropertyValue('stop-color')
      if (sc == null || sc.trim() === '') return null
      return normalizeColorValue(sc.trim())
    }

    const svgNodes = [finalRoot, ...finalRoot.querySelectorAll('*')].filter((el) => el instanceof SVGElement)
    for (const el of svgNodes) {
      const ownerSvg = el.tagName.toLowerCase() === 'svg' ? el : el.closest('svg')
      for (const attr of ['fill', 'stroke']) {
        const val = el.getAttribute(attr)
        const gm = val != null ? /^url\(\s*['"]?#([^)'"]+)['"]?\s*\)$/.exec(val.trim()) : null
        if (gm != null && gm[1] != null) {
          const solid = resolveGradientSolidColor(gm[1], ownerSvg)
          if (solid != null) {
            el.setAttribute(attr, solid)
            stats.wechatSvgGradFallbackCount += 1
          }
        }
      }
      const sm = parseStyleMap(el)
      let smChanged = false
      for (const prop of ['fill', 'stroke']) {
        const val = sm.get(prop)
        const gm = val != null ? /^url\(\s*['"]?#([^)'"]+)['"]?\s*\)$/.exec(val.trim()) : null
        if (gm != null && gm[1] != null) {
          const solid = resolveGradientSolidColor(gm[1], ownerSvg)
          if (solid != null) {
            sm.set(prop, solid)
            smChanged = true
            stats.wechatSvgGradFallbackCount += 1
          }
        }
      }
      if (smChanged) writeStyleMap(el, sm)
    }

    /** 1.5) 清理无意义的 display: none 隐藏 HTML 死节点（防微信往隐藏空盒里塞 <span leaf=""><br></span> 并干扰 Grid/Flex 子项计数） */
    const hiddenToRemove: Element[] = []
    for (const el of [...finalRoot.querySelectorAll('*')]) {
      if (el instanceof SVGElement) continue
      const dm = parseStyleMap(el)
      if (dm.get('display') === 'none') {
        hiddenToRemove.push(el)
      }
    }
    for (const h of hiddenToRemove) {
      if (h.parentNode != null) {
        h.parentNode.removeChild(h)
        stats.wechatHiddenRemovedCount += 1
      }
    }

    /** 1.8) 纯边框 / 1px 分割线 position: absolute 叠层吸收到宿主（解决知乎卡片外框与 Flex 标签顶边 ::after 变身巨型占位兄弟） */
    const isTransparentBgMap = (m: Map<string, string>): boolean => {
      const bgImg = m.get('background-image')
      if (bgImg != null && bgImg !== 'none') return false
      const bg = m.get('background-color')
      return bg == null || bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)'
    }
    const isNearPx = (v: string | undefined, maxAbs: number): boolean => {
      if (v == null || v === 'auto' || !/px$/.test(v)) return false
      const n = parseFloat(v)
      return !Number.isNaN(n) && Math.abs(n) <= maxAbs
    }
    const hasSideBorderInMap = (m: Map<string, string>, side: string): boolean =>
      m.has('border') || m.has(`border-${side}`) || m.has(`border-${side}-width`)

    for (const parent of [finalRoot, ...finalRoot.querySelectorAll('*')]) {
      if (parent instanceof SVGElement) continue
      const pm = parseStyleMap(parent)
      let parentDirty = false
      for (const kid of [...parent.children]) {
        if (kid instanceof SVGElement) continue
        if (kid.children.length > 0 || (kid.textContent || '').trim() !== '') continue
        const km = parseStyleMap(kid)
        const pos = km.get('position')
        if (pos !== 'absolute' && pos !== 'fixed') continue
        if (km.has('box-shadow') && km.get('box-shadow') !== 'none') continue

        const topVal = km.get('top')
        const rightVal = km.get('right')
        const bottomVal = km.get('bottom')
        const leftVal = km.get('left')
        const isTransparent = isTransparentBgMap(km)

        // (a) 全覆盖纯边框叠层（如 inset: 0; border: 1px solid ... 或 border-top: 1px solid ... 或 2x scale(0.5) 视网膜细线）
        const isFullCover =
          (isNearPx(topVal, 2) && isNearPx(leftVal, 2) && (isNearPx(rightVal, 2) || isNearPx(bottomVal, 2))) ||
          (isNearPx(topVal, 2) && isNearPx(leftVal, 2) && /^matrix\(\s*0\.5,\s*0,\s*0,\s*0\.5/.test(km.get('transform') || ''))

        if (isTransparent && isFullCover) {
          const borderEntries: Array<[string, string]> = []
          for (const [k, v] of km.entries()) {
            if (k === 'border' || /^border-(?:top|right|bottom|left)(?:-(?:width|style|color))?$/.test(k)) {
              borderEntries.push([k, v])
            }
          }
          if (borderEntries.length > 0) {
            for (const [bk, bv] of borderEntries) {
              if (bk === 'border') {
                if (!pm.has('border') && !['top', 'right', 'bottom', 'left'].some((s) => hasSideBorderInMap(pm, s))) {
                  pm.set('border', bv)
                  parentDirty = true
                }
              } else {
                const smatch = /^border-(top|right|bottom|left)/.exec(bk)
                const side = smatch != null ? smatch[1]! : ''
                if (side !== '' && !hasSideBorderInMap(pm, side)) {
                  pm.set(bk, bv)
                  parentDirty = true
                } else if (side !== '' && bk.startsWith(`border-${side}-`) && !pm.has('border') && !pm.has(`border-${side}`) && !pm.has(bk)) {
                  pm.set(bk, bv)
                  parentDirty = true
                }
              }
            }
            // 若叠层带圆角且宿主没有圆角，一并继承
            if (!pm.has('border-radius')) {
              const rad = km.get('border-radius')
              if (rad != null) {
                pm.set('border-radius', rad)
                parentDirty = true
              }
            }
            parent.removeChild(kid)
            stats.wechatBorderAbsorbedCount += 1
            continue
          }
        }

        // (b) 贴边 1px/2px 纯色细线（如 bottom:0; left:0; right:0; height:1px; background:#ebeced）
        const bgColor = km.get('background-color')
        const hasSolidBg = !isTransparent && bgColor != null && (km.get('background-image') == null || km.get('background-image') === 'none')
        if (hasSolidBg) {
          const kh = pxOf(km.get('height') || '')
          const kw = pxOf(km.get('width') || '')
          if (kh > 0 && kh <= 2 && isNearPx(leftVal, 24) && isNearPx(rightVal, 24)) {
            if (isNearPx(topVal, 2) && !hasSideBorderInMap(pm, 'top')) {
              pm.set('border-top', `${Math.max(1, Math.round(kh))}px solid ${bgColor}`)
              parentDirty = true
              parent.removeChild(kid)
              stats.wechatBorderAbsorbedCount += 1
              continue
            }
            if (isNearPx(bottomVal, 2) && !hasSideBorderInMap(pm, 'bottom')) {
              pm.set('border-bottom', `${Math.max(1, Math.round(kh))}px solid ${bgColor}`)
              parentDirty = true
              parent.removeChild(kid)
              stats.wechatBorderAbsorbedCount += 1
              continue
            }
          }
          if (kw > 0 && kw <= 2 && isNearPx(topVal, 24) && isNearPx(bottomVal, 24)) {
            if (isNearPx(leftVal, 2) && !hasSideBorderInMap(pm, 'left')) {
              pm.set('border-left', `${Math.max(1, Math.round(kw))}px solid ${bgColor}`)
              parentDirty = true
              parent.removeChild(kid)
              stats.wechatBorderAbsorbedCount += 1
              continue
            }
            if (isNearPx(rightVal, 2) && !hasSideBorderInMap(pm, 'right')) {
              pm.set('border-right', `${Math.max(1, Math.round(kw))}px solid ${bgColor}`)
              parentDirty = true
              parent.removeChild(kid)
              stats.wechatBorderAbsorbedCount += 1
              continue
            }
          }
        }
      }
      if (parentDirty) writeStyleMap(parent, pm)
    }

    /**
     * 2) 分层叠层降级（无 position: absolute 兼容微信）：
     *   - Tier 2（兼容性最高）：已知精确高度的四角小角标（H ≤ 64px，非通栏/非通高）→
     *     负 margin + transform: translate(0, 0) 提层（零 Grid，剪贴板粘贴/老内核亦全存活）；
     *   - Tier 3（动态自适应）：全覆盖蒙层（inset:0）、居中悬浮按钮、多行/通栏/超 64px 叠层 →
     *     微信实测存活的 display: grid + grid-area: 1 / 1（多常规子节点先包单层防重叠）。
     */
    const createsStackingContext = (el: Element): boolean => {
      const m = parseStyleMap(el)
      const tr = m.get('transform')
      if (tr != null && tr !== 'none') return true
      const op = m.get('opacity')
      if (op != null && parseFloat(op) < 1) return true
      if (m.has('mix-blend-mode') && m.get('mix-blend-mode') !== 'normal') return true
      if (m.has('backdrop-filter') && m.get('backdrop-filter') !== 'none') return true
      if (m.has('clip-path') && m.get('clip-path') !== 'none') return true
      if (m.get('isolation') === 'isolate') return true
      return false
    }
    const fmtPx = (n: number): string => `${Number(n.toFixed(2))}px`

    const allBeforeTag = [finalRoot, ...finalRoot.querySelectorAll('*')]
    for (const parent of allBeforeTag) {
      if (parent instanceof SVGElement) continue
      const directKids = [...parent.children].filter((c) => !(c instanceof SVGElement))
      if (directKids.length === 0) continue

      type T_GridAnchor = {
        el: Element
        align: string
        justify: string
        isCornerBadge: boolean
        isCentered?: boolean
        vEdge?: 'top' | 'bottom'
        hEdge?: 'left' | 'right'
        vOffsetPx?: number
        hOffsetPx?: number
        marginTop?: string
        marginRight?: string
        marginBottom?: string
        marginLeft?: string
      }
      const gridAnchors: T_GridAnchor[] = []
      let hasUnsupportedAbs = false
      const parentBox = cloneBoxMap.get(parent)

      for (const kid of directKids) {
        const km = parseStyleMap(kid)
        const pos = km.get('position')
        if (pos !== 'absolute' && pos !== 'fixed') continue
        const topVal = km.get('top')
        const rightVal = km.get('right')
        const bottomVal = km.get('bottom')
        const leftVal = km.get('left')
        const isSmallPx = (v: string | undefined): boolean => {
          if (v == null || v === 'auto') return false
          const n = parseFloat(v)
          return !Number.isNaN(n) && Math.abs(n) <= 24 && /px$/.test(v)
        }
        // 全覆盖叠层（top:0 + left:0 + right:0/bottom:0）
        if (topVal === '0px' && leftVal === '0px' && (rightVal === '0px' || bottomVal === '0px')) {
          gridAnchors.push({ el: kid, align: 'stretch', justify: 'stretch', isCornerBadge: false })
          continue
        }
        // 四角角标（如微博头像右下角 V 标：right:0; bottom:0; 或带 ≤24px 偏移的角标）
        const hasTop = isSmallPx(topVal)
        const hasBottom = isSmallPx(bottomVal)
        const hasLeft = isSmallPx(leftVal)
        const hasRight = isSmallPx(rightVal)
        if ((hasTop || hasBottom) && (hasLeft || hasRight)) {
          const isSingleV = (hasTop && !hasBottom) || (hasBottom && !hasTop)
          const isSingleH = (hasLeft && !hasRight) || (hasRight && !hasLeft)
          const vEdge: 'top' | 'bottom' = hasBottom && !hasTop ? 'bottom' : 'top'
          const hEdge: 'left' | 'right' = hasRight && !hasLeft ? 'right' : 'left'
          const anchor: T_GridAnchor = {
            el: kid,
            align: vEdge === 'bottom' ? 'end' : 'start',
            justify: hEdge === 'right' ? 'end' : 'start',
            isCornerBadge: isSingleV && isSingleH,
            vEdge,
            hEdge,
            vOffsetPx: vEdge === 'bottom' ? pxOf(bottomVal || '0') : pxOf(topVal || '0'),
            hOffsetPx: hEdge === 'right' ? pxOf(rightVal || '0') : pxOf(leftVal || '0'),
          }
          if (hasTop && topVal !== '0px') anchor.marginTop = topVal
          if (hasBottom && bottomVal !== '0px') anchor.marginBottom = bottomVal
          if (hasLeft && leftVal !== '0px') anchor.marginLeft = leftVal
          if (hasRight && rightVal !== '0px') anchor.marginRight = rightVal
          gridAnchors.push(anchor)
          continue
        }
        // 居中悬浮叠层（如视频封面正中播放按钮：top:50%; left:50%; transform:translate(-50%,-50%)）
        const kidBox = cloneBoxMap.get(kid)
        if (
          parentBox != null &&
          kidBox != null &&
          parentBox.w >= 20 &&
          parentBox.h >= 20 &&
          kidBox.w > 0 &&
          kidBox.h > 0 &&
          Math.abs(kidBox.cx - parentBox.cx) <= 3 &&
          Math.abs(kidBox.cy - parentBox.cy) <= 3
        ) {
          gridAnchors.push({ el: kid, align: 'center', justify: 'center', isCornerBadge: false, isCentered: true })
          continue
        }
        hasUnsupportedAbs = true
      }

      if (gridAnchors.length > 0 && !hasUnsupportedAbs) {
        const pm = parseStyleMap(parent)
        const pDisp = pm.get('display')
        const anchorMap = new Map(gridAnchors.map((a) => [a.el, a]))
        const flowKids = directKids.filter((k) => !anchorMap.has(k))

        // ── Tier 2：四角固定高小角标优先走「负 margin + transform: translate(0, 0)」──
        const isBlockOrInlineBlock = pDisp == null || pDisp === 'block' || pDisp === 'inline-block'
        const pt = parentBox != null ? parentBox.pt : 0
        const pr = parentBox != null ? parentBox.pr : 0
        const pb = parentBox != null ? parentBox.pb : 0
        const pl = parentBox != null ? parentBox.pl : 0
        const bt = parentBox != null ? parentBox.bt : 0
        const bb = parentBox != null ? parentBox.bb : 0
        const anyFlowStacking = flowKids.some(createsStackingContext)

        const canAllUseMargin =
          isBlockOrInlineBlock &&
          flowKids.length >= 1 &&
          gridAnchors.every((a) => {
            if (!a.isCornerBadge || a.vEdge == null || a.hEdge == null) return false
            const kb = cloneBoxMap.get(a.el)
            if (kb == null || kb.h <= 0 || kb.h > 64) return false
            // 顶角标需置于常规流之前，若常规流自身建了层叠上下文会盖住顶角标 → 退回 Grid
            if (a.vEdge === 'top' && anyFlowStacking) return false
            // 若在无 padding/border 的普通块级容器里往外凸出（负偏移），首尾负 margin 会外边距折叠 → 退回 Grid
            const vOff = a.vOffsetPx != null ? a.vOffsetPx : 0
            if (pDisp !== 'inline-block') {
              if (a.vEdge === 'top' && vOff < 0 && pt === 0 && bt === 0) return false
              if (a.vEdge === 'bottom' && vOff < 0 && pb === 0 && bb === 0) return false
            }
            return true
          })

        if (canAllUseMargin) {
          for (const a of gridAnchors) {
            const kb = cloneBoxMap.get(a.el)!
            const km = parseStyleMap(a.el)
            const extraMt = pxOf(km.get('margin-top') || '0')
            const extraMb = pxOf(km.get('margin-bottom') || '0')
            const totalH = kb.h + extraMt + extraMb
            km.delete('position')
            km.delete('top')
            km.delete('right')
            km.delete('bottom')
            km.delete('left')
            writeStyleMap(a.el, km)

            const wrap = document.createElement('section')
            const wm = new Map<string, string>()
            wm.set('display', 'flex')
            wm.set('align-items', 'flex-start')
            wm.set('justify-content', a.hEdge === 'right' ? 'flex-end' : 'flex-start')
            wm.set('box-sizing', 'border-box')
            // 必须加 transform: translate(0, 0) 建层叠上下文，防止无 position 时底层 <img> 盖住角标背景色！
            wm.set('transform', 'translate(0, 0)')

            const vOff = a.vOffsetPx != null ? a.vOffsetPx : 0
            const hOff = a.hOffsetPx != null ? a.hOffsetPx : 0
            if (a.hEdge === 'right') {
              const effRight = hOff - pr
              if (effRight > 0) wm.set('padding-right', fmtPx(effRight))
              else if (effRight < 0) wm.set('margin-right', fmtPx(effRight))
            } else {
              const effLeft = hOff - pl
              if (effLeft > 0) wm.set('padding-left', fmtPx(effLeft))
              else if (effLeft < 0) wm.set('margin-left', fmtPx(effLeft))
            }

            if (a.vEdge === 'top') {
              const effTop = vOff - pt
              if (effTop > 0) {
                wm.set('padding-top', fmtPx(effTop))
                wm.set('margin-bottom', fmtPx(-(totalH + effTop)))
              } else if (effTop < 0) {
                wm.set('margin-top', fmtPx(effTop))
                wm.set('margin-bottom', fmtPx(-(totalH + effTop)))
              } else {
                wm.set('margin-bottom', fmtPx(-totalH))
              }
              writeStyleMap(wrap, wm)
              wrap.appendChild(a.el)
              parent.insertBefore(wrap, parent.firstChild)
            } else {
              const effBottom = vOff - pb
              if (effBottom > 0) {
                wm.set('padding-bottom', fmtPx(effBottom))
                wm.set('margin-top', fmtPx(-(totalH + effBottom)))
              } else if (effBottom < 0) {
                wm.set('margin-top', fmtPx(-(totalH + effBottom)))
                wm.set('margin-bottom', fmtPx(effBottom))
              } else {
                wm.set('margin-top', fmtPx(-totalH))
              }
              writeStyleMap(wrap, wm)
              wrap.appendChild(a.el)
              parent.appendChild(wrap)
            }
          }
          stats.wechatPositionMarginCount += gridAnchors.length
          continue
        }

        // ── Tier 3：全覆盖蒙层 / 居中悬浮 / 动态高叠层 → display: grid + grid-area: 1 / 1 ──
        if (pDisp == null || pDisp === 'block' || pDisp === 'inline-block' || pDisp === 'grid' || pDisp === 'inline-grid') {
          const isInlineBox = pDisp === 'inline-block' || pDisp === 'inline-grid'
          pm.set('display', isInlineBox ? 'inline-grid' : 'grid')
          writeStyleMap(parent, pm)
          // 关键修复：若常规文档流子项 ≥ 2 个，必须先收束进同一个 grid-area:1/1 容器保持原本纵向堆叠，
          // 绝不能把多行各自拍上 grid-area:1/1 导致互相压扁重叠！
          if (flowKids.length >= 2) {
            const flowWrap = document.createElement('section')
            flowWrap.setAttribute('style', 'grid-area: 1 / 1')
            parent.insertBefore(flowWrap, flowKids[0]!)
            for (const fk of flowKids) flowWrap.appendChild(fk)
          } else if (flowKids.length === 1) {
            const fm = parseStyleMap(flowKids[0]!)
            fm.set('grid-area', '1 / 1')
            writeStyleMap(flowKids[0]!, fm)
          }
          for (const a of gridAnchors) {
            const km = parseStyleMap(a.el)
            km.delete('position')
            km.delete('top')
            km.delete('right')
            km.delete('bottom')
            km.delete('left')
            if (a.isCentered) {
              const tv = km.get('transform')
              if (tv != null && isPureTranslateTransform(tv)) {
                km.delete('transform')
                km.delete('transform-origin')
              }
            }
            if (a.align === 'stretch' && a.justify === 'stretch') {
              // 全覆盖蒙层在原页面按 border-box 烤出了含父级 padding 的死宽/死高；
              // 进 Grid 内容格后必须删掉死宽高让它自然拉伸，并用负 margin 铺满父级 padding 区防撑大！
              km.delete('width')
              km.delete('height')
              km.delete('inline-size')
              km.delete('block-size')
              if (pt > 0) km.set('margin-top', fmtPx(-pt))
              if (pr > 0) km.set('margin-right', fmtPx(-pr))
              if (pb > 0) km.set('margin-bottom', fmtPx(-pb))
              if (pl > 0) km.set('margin-left', fmtPx(-pl))
            }
            km.set('grid-area', '1 / 1')
            if (a.align !== 'stretch') km.set('align-self', a.align)
            if (a.justify !== 'stretch') km.set('justify-self', a.justify)
            if (a.marginTop != null) km.set('margin-top', a.marginTop)
            if (a.marginRight != null) km.set('margin-right', a.marginRight)
            if (a.marginBottom != null) km.set('margin-bottom', a.marginBottom)
            if (a.marginLeft != null) km.set('margin-left', a.marginLeft)
            writeStyleMap(a.el, km)
          }
          stats.wechatPositionGridCount += gridAnchors.length
        }
      }
    }

    /** 3) 逐元素微信 CSS 净化 + 危险属性剥离 + 表单/HR/危险标签降级 */
    // 微信会删除或破坏样式的标签集合（全部降级为 <section> 或 <span>）
    const REPLACE_TO_SECTION_OR_SPAN = new Set([
      'div', 'button', 'a', 'header', 'nav', 'main', 'article', 'aside', 'footer',
      'figure', 'figcaption', 'details', 'summary', 'form', 'fieldset', 'legend',
      'label', 'dialog', 'dl', 'dt', 'dd', 'address', 'hgroup', 'search',
    ])
    const INLINE_DISPLAYS = new Set(['inline', 'inline-block', 'inline-flex', 'inline-grid'])

    const replaceElementTag = (el: Element, newTag: 'section' | 'span'): Element => {
      const next = document.createElement(newTag)
      for (const attr of [...el.attributes]) {
        const name = attr.name.toLowerCase()
        if (name === 'id' || name === 'href' || name === 'alt' || name === 'type' || name === 'name' || name === 'value' || name === 'disabled' || name === 'tabindex' || name === 'role' || name === 'action' || name === 'method' || name === 'target' || name === 'rel' || name === 'for') {
          continue
        }
        next.setAttribute(attr.name, attr.value)
      }
      while (el.firstChild != null) {
        next.appendChild(el.firstChild)
      }
      if (el === finalRoot) {
        finalRoot = next
      } else if (el.parentNode != null) {
        el.parentNode.replaceChild(next, el)
      }
      stats.wechatTagConvertedCount += 1
      return next
    }

    // 自底向上遍历，确保替换子节点不影响父节点引用
    const nodesPostOrder = [finalRoot, ...finalRoot.querySelectorAll('*')].reverse()
    for (let el of nodesPostOrder) {
      // 剥除微信保存期无条件删除的 id 与危险事件属性
      if (el.hasAttribute('id')) el.removeAttribute('id')
      for (const attr of [...el.attributes]) {
        if (attr.name.toLowerCase().startsWith('on')) el.removeAttribute(attr.name)
      }

      if (el instanceof SVGElement) {
        // SVG 剥除交互鼠标指针噪音，不动 SVG 标签本身与 pointer-events
        const svgSm = parseStyleMap(el)
        if (svgSm.delete('cursor')) writeStyleMap(el, svgSm)
        continue
      }

      const tag = el.tagName.toLowerCase()
      const sm = parseStyleMap(el)

      // 剥除微信静态文章中无意义的交互态 CSS 噪音（保留 SVG 的 pointer-events）
      for (const noiseProp of [
        'cursor', 'touch-action', 'appearance', '-webkit-appearance',
        'user-select', '-webkit-user-select', 'will-change',
        'resize', 'scroll-behavior', 'overscroll-behavior', 'pointer-events',
      ]) {
        sm.delete(noiseProp)
      }

      // 剥除微信会整段清空 style 并弹「图片保存失败」的 background-image: url(data:...)
      for (const bgKey of ['background-image', 'background']) {
        const bgVal = sm.get(bgKey)
        if (bgVal != null && /url\(\s*['"]?data:/i.test(bgVal)) {
          sm.delete(bgKey)
          stats.wechatDataBgStrippedCount += 1
        }
      }

      // 剥除微信保存期删除的 filter；若是简单 drop-shadow 且无 box-shadow，尝试平滑降级
      const filterVal = sm.get('filter')
      if (filterVal != null) {
        if (!sm.has('box-shadow')) {
          const dsm = /drop-shadow\(\s*([^)]+)\)/.exec(filterVal)
          if (dsm != null && dsm[1] != null) {
            sm.set('box-shadow', dsm[1].trim())
          }
        }
        sm.delete('filter')
      }

      // 剥除微信保存期删除的 position 与孤立偏移量，并对非网格降级的 absolute/fixed 记警告
      const posVal = sm.get('position')
      if (posVal != null) {
        if (posVal === 'absolute' || posVal === 'fixed') {
          stats.wechatPositionWarnCount += 1
        }
        sm.delete('position')
        sm.delete('top')
        sm.delete('right')
        sm.delete('bottom')
        sm.delete('left')
      }

      // 微信给 <ul> 注入 .list-paddingleft-1，补显式 padding-left/margin 压住默认缩进
      if (tag === 'ul' || tag === 'ol') {
        if (!sm.has('padding-left') && !sm.has('padding')) sm.set('padding-left', '0px')
        if (!sm.has('margin') && !sm.has('margin-top')) sm.set('margin', '0px')
      }

      // <input> / <textarea> / <select> / <button> 原生 UA 默认 box-sizing 为 border-box，
      // 降级为 <section>（默认 content-box）后必须补回 box-sizing: border-box 防 padding 撑爆 100% 宽度
      if ((tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'button') && !sm.has('box-sizing')) {
        sm.set('box-sizing', 'border-box')
      }

      // <input> / <textarea> / <select> / <hr> / <video> 微信存活替换
      if (tag === 'input') {
        const inputType = (el.getAttribute('type') || 'text').toLowerCase()
        if (inputType === 'hidden') {
          if (el !== finalRoot && el.parentNode != null) el.parentNode.removeChild(el)
          continue
        }
        writeStyleMap(el, sm)
        const sec = replaceElementTag(el, 'section')
        if (inputType === 'checkbox' || inputType === 'radio') {
          if (el.hasAttribute('checked')) sec.textContent = '✓'
        } else {
          const textVal = el.getAttribute('value') || el.getAttribute('placeholder') || ''
          if (textVal !== '') sec.textContent = textVal
        }
        el = sec
      } else if (tag === 'textarea') {
        writeStyleMap(el, sm)
        const sec = replaceElementTag(el, 'section')
        if ((sec.textContent || '').trim() === '') {
          const ph = el.getAttribute('placeholder')
          if (ph != null && ph !== '') sec.textContent = ph
        }
        el = sec
      } else if (tag === 'select') {
        const selOpt = el.querySelector('option[selected]') || el.querySelector('option')
        const selText = selOpt?.textContent?.trim() || ''
        writeStyleMap(el, sm)
        const sec = replaceElementTag(el, 'section')
        sec.textContent = selText
        el = sec
      } else if (tag === 'hr') {
        sm.set('height', '0px')
        sm.set('font-size', '0px')
        sm.set('line-height', '0px')
        sm.set('overflow', 'hidden')
        writeStyleMap(el, sm)
        el = replaceElementTag(el, 'section')
      } else if (tag === 'video') {
        const poster = el.getAttribute('poster')
        if (poster != null && poster !== '') {
          const img = document.createElement('img')
          img.setAttribute('src', poster)
          writeStyleMap(img, sm)
          if (el === finalRoot) finalRoot = img
          else if (el.parentNode != null) el.parentNode.replaceChild(img, el)
          stats.wechatTagConvertedCount += 1
          continue
        }
        writeStyleMap(el, sm)
      } else {
        writeStyleMap(el, sm)
      }

      // 判定是否为空装饰盒（无子元素且无非空白文本）
      const curTag = el.tagName.toLowerCase()
      const isVoidTag = curTag === 'img' || curTag === 'br' || curTag === 'wbr'
      const isEmptyBox = !isVoidTag && el.children.length === 0 && (el.textContent || '').trim() === ''
      const curStyleMap = parseStyleMap(el)
      const dispNow = curStyleMap.get('display') || ''

      if (isEmptyBox) {
        // 微信保存期删除空 <span>；空 <section> 会被注入 <span leaf=""><br></span> 撑成行高
        // → 统一转为 <section> + font-size:0; line-height:0; overflow:hidden 保住精确像素盒！
        if (curTag === 'span' || REPLACE_TO_SECTION_OR_SPAN.has(curTag) || curTag === 'p') {
          if (curTag === 'span' && dispNow === '') curStyleMap.set('display', 'inline-block')
          curStyleMap.set('font-size', '0px')
          curStyleMap.set('line-height', '0px')
          if (!curStyleMap.has('overflow')) curStyleMap.set('overflow', 'hidden')
          writeStyleMap(el, curStyleMap)
          if (curTag !== 'section') {
            el = replaceElementTag(el, 'section')
          }
          stats.wechatEmptyFixedCount += 1
        }
      } else if (REPLACE_TO_SECTION_OR_SPAN.has(curTag)) {
        const targetTag: 'section' | 'span' = INLINE_DISPLAYS.has(dispNow) ? 'span' : 'section'
        el = replaceElementTag(el, targetTag)
      }
    }

    /** 4) Flex/Grid 直接子项隔离（防微信 ProseMirror 把同级 <img> + 裸文本/<span> 合并进同一个 <span leaf=""> 破坏横向排版与 gap） */
    const FLEX_ITEM_PROPS = [
      'flex', 'flex-grow', 'flex-shrink', 'flex-basis',
      'align-self', 'justify-self', 'order',
      'grid-area', 'grid-column', 'grid-row',
      'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
    ]
    for (const container of [finalRoot, ...finalRoot.querySelectorAll('*')]) {
      if (container instanceof SVGElement) continue
      const cm = parseStyleMap(container)
      const cDisp = cm.get('display')
      if (cDisp !== 'flex' && cDisp !== 'inline-flex' && cDisp !== 'grid' && cDisp !== 'inline-grid') continue

      const meaningful = [...container.childNodes].filter((n) =>
        n.nodeType === 1 || (n.nodeType === 3 && (n.nodeValue || '').trim() !== ''),
      )
      if (meaningful.length < 2) continue

      for (const child of meaningful) {
        if (child.nodeType === 3) {
          // 裸文本在 Flex/Grid 内本就生成匿名块级子项，显式包成 <section> 后微信不再把它和兄弟 <img> 粘在一起
          const textWrap = document.createElement('section')
          textWrap.textContent = (child.nodeValue || '').trim()
          container.replaceChild(textWrap, child)
          stats.wechatFlexIsolatedCount += 1
        } else if (child.nodeType === 1) {
          const childEl = child as Element
          const childTag = childEl.tagName.toLowerCase()
          if (childTag === 'img') {
            const im = parseStyleMap(childEl)
            const wrap = document.createElement('section')
            const wm = new Map<string, string>()
            for (const fp of FLEX_ITEM_PROPS) {
              const v = im.get(fp)
              if (v != null) {
                wm.set(fp, v)
                im.delete(fp)
              }
            }
            const imgW = im.get('width')
            if (imgW != null && /%$/.test(imgW)) {
              wm.set('width', imgW)
              im.set('width', '100%')
            } else if (!wm.has('flex-shrink')) {
              wm.set('flex-shrink', '0')
            }
            const imgH = im.get('height')
            if (imgH != null && /%$/.test(imgH)) {
              wm.set('height', imgH)
              im.set('height', '100%')
            }
            wm.set('font-size', '0px')
            wm.set('line-height', '0px')
            writeStyleMap(wrap, wm)
            writeStyleMap(childEl, im)
            container.replaceChild(wrap, childEl)
            wrap.appendChild(childEl)
            stats.wechatFlexIsolatedCount += 1
          } else if (childTag === 'span') {
            // CSS 规范已把 Flex/Grid 子项自动块化，直接转为 <section> 防止微信把相邻 <span> 折叠为单行内跑道
            const smSpan = parseStyleMap(childEl)
            if (smSpan.get('display') === 'inline') smSpan.delete('display')
            writeStyleMap(childEl, smSpan)
            replaceElementTag(childEl, 'section')
            stats.wechatFlexIsolatedCount += 1
          }
        }
      }
    }

    if (stats.wechatTagConvertedCount > 0) {
      losses.push(`微信净化·标签降级：已将 ${stats.wechatTagConvertedCount} 个 div/button/a/input/hr 等标签转为微信安全存活的 <section>/<span>`)
    }
    if (stats.wechatBorderAbsorbedCount > 0) {
      losses.push(`微信净化·边框吸收：已将 ${stats.wechatBorderAbsorbedCount} 个绝对定位边框/分割线伪元素直接合并到宿主 border（消除 Flex/Grid 占位错位）`)
    }
    if (stats.wechatFlexIsolatedCount > 0) {
      losses.push(`微信净化·Flex 子项防粘连：已将 ${stats.wechatFlexIsolatedCount} 处 Flex/Grid 内的裸文本/图片/span 隔离为独立 <section>（防微信合并为单个 <span leaf=""> 挤换行）`)
    }
    if (stats.wechatHiddenRemovedCount > 0) {
      losses.push(`微信净化·清理隐藏节点：已移除 ${stats.wechatHiddenRemovedCount} 个 display:none 不可见节点（防微信填出空白占位行）`)
    }
    if (stats.wechatEmptyFixedCount > 0) {
      losses.push(`微信净化·空盒防删/防撑高：已保护 ${stats.wechatEmptyFixedCount} 个空装饰盒（转 <section> + font-size:0; line-height:0）`)
    }
    if (stats.wechatDataBgStrippedCount > 0) {
      losses.push(`微信净化·防保存报错：已剔除 ${stats.wechatDataBgStrippedCount} 处 background-image data:URI（否则微信保存期会弹窗并删光该元素全部 style）`)
    }
    if (stats.wechatPositionMarginCount > 0) {
      losses.push(`微信净化·角标负边距降级：已将 ${stats.wechatPositionMarginCount} 个四角小角标改写为高兼容负 margin + transform:translate(0,0) 提层（零 Grid、全平台存活）`)
    }
    if (stats.wechatPositionGridCount > 0) {
      losses.push(`微信净化·叠层转 Grid：已将 ${stats.wechatPositionGridCount} 个全覆盖/居中/动态高叠层改写为微信存活的 display:grid + grid-area:1/1`)
    }
    if (stats.wechatPositionWarnCount > 0) {
      losses.push(`微信风险提示：${stats.wechatPositionWarnCount} 个元素原为非全覆盖 position:absolute/fixed（微信保存期必删 position），建议导入后肉眼复核角标位置`)
    }
    if (stats.wechatSvgGradFallbackCount > 0) {
      losses.push(`微信净化·SVG 渐变降级：已将 ${stats.wechatSvgGradFallbackCount} 处 SVG url(#id) 渐变回填为主色纯色（防微信删 id 后变黑）`)
    }
  }

  // ── 页面 @font-face / @keyframes 枚举与跨域表记录 ──
  const fontFaces: I_FontFaceInfo[] = []
  const keyframesFound: I_KeyframesInfo[] = []
  const blockedSheets: string[] = []
  const walkAssetRules = (rules: CSSRuleList): void => {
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
        if (rule.styleSheet != null) walkAssetRules(rule.styleSheet.cssRules)
      } else {
        const nested = (rule as { cssRules?: CSSRuleList | null }).cssRules
        if (nested != null) walkAssetRules(nested)
      }
    }
  }
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      walkAssetRules(sheet.cssRules)
    } catch {
      if (sheet.href != null && !blockedSheets.includes(sheet.href)) blockedSheets.push(sheet.href)
    }
  }

  const inlineHtml = finalRoot.outerHTML
  const uniqueLayerOrders = [...new Set(ruleCollected.layerOrders)].join('\n')
  const uniquePropRules = [...new Set(ruleCollected.propertyRules)].join('\n')
  const actualRuleCount = ruleCollected.rules.reduce((acc, block) => {
    const matches = block.match(/\{[^{}]+\}/g)
    return acc + (matches != null ? matches.length : 1)
  }, 0)

  if (stats.rewrittenSelectorCount > 0) {
    losses.push(`外部祖先选择器改写：规则版已自动锚定 ${stats.rewrittenSelectorCount} 条依赖页面外层祖先的选择器至 .expub-snip-root`)
  }
  if (resolvedVarLines.length > 0) {
    losses.push(`CSS 变量回填：规则版已自动提取并回填 ${resolvedVarLines.length} 个 --* 自定义变量真值`)
  }

  return {
    html: inlineHtml,
    htmlClean,
    effectiveBg,
    rootInheritedCss,
    rootNeutralizeCss,
    docRootFontSize,
    resolvedVarsCss,
    layerOrderCss: uniqueLayerOrders,
    propertyRulesCss: uniquePropRules,
    ruleCss: ruleCollected.rules,
    usedFonts: [...usedFontsSet],
    usedAnimations: [...usedAnimationsSet],
    fontFaces,
    keyframes: keyframesFound,
    blockedSheets,
    losses,
    elements: originals.length,
    stats: {
      elements: originals.length,
      inlineChars: inlineHtml.length,
      cleanChars: htmlClean.length,
      ruleCount: actualRuleCount,
      varCount: resolvedVarLines.length,
      rewrittenSelectorCount: stats.rewrittenSelectorCount,
      inlinedSvgUseCount: stats.inlinedSvgUseCount,
      resolvedUrlCount: stats.resolvedUrlCount,
      canvasSnapshotCount: stats.canvasSnapshotCount,
      ghostPropSkippedCount: stats.ghostPropSkippedCount,
      shorthandCollapsedCount: stats.shorthandCollapsedCount,
      wechatTagConvertedCount: stats.wechatTagConvertedCount,
      wechatEmptyFixedCount: stats.wechatEmptyFixedCount,
      wechatDataBgStrippedCount: stats.wechatDataBgStrippedCount,
      wechatPositionMarginCount: stats.wechatPositionMarginCount,
      wechatPositionGridCount: stats.wechatPositionGridCount,
      wechatPositionWarnCount: stats.wechatPositionWarnCount,
      wechatSvgGradFallbackCount: stats.wechatSvgGradFallbackCount,
      wechatBorderAbsorbedCount: stats.wechatBorderAbsorbedCount,
      wechatFlexIsolatedCount: stats.wechatFlexIsolatedCount,
      wechatHiddenRemovedCount: stats.wechatHiddenRemovedCount,
    },
  }
}
