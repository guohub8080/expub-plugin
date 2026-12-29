/**
 * 扩展面板侧资产补全与单文件复现组装（跑在扩展上下文，支持跨域代理拉取样式表与字体）。
 */
import { isNotNil } from 'es-toolkit/predicate'
import { defaultTo } from 'es-toolkit/compat'
import { buildRuleMatcher, collectRuleCss } from './inPageBake'
import type { I_BakeResult, I_FontFaceInfo } from './types'

const FONT_MIME: Record<string, string> = {
  woff2: 'font/woff2',
  woff: 'font/woff',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  svg: 'image/svg+xml',
}

/** 单字体文件内联体积上限（4 MB） */
const FONT_MAX_BYTES = 4 * 1024 * 1024

const normalizeFamily = (name: string): string =>
  name.replace(/^['"]|['"]$/g, '').trim().toLowerCase()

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

async function fetchBlockedSheetFontFaces(blockedSheets: string[]): Promise<I_FontFaceInfo[]> {
  const extra: I_FontFaceInfo[] = []
  for (const href of blockedSheets) {
    try {
      const sheetText = await (await fetch(href)).text()
      for (const blockMatch of sheetText.matchAll(/@font-face\s*\{[^}]*\}/g)) {
        const block = blockMatch[0]
        const family = /font-family\s*:\s*(['"]?)([^;'"}]+)\1/.exec(block)?.[2]
        const urls: string[] = []
        for (const um of block.matchAll(/url\((['"]?)([^'")]+)\1\)/g)) {
          const raw = um[2]
          if (!isNotNil(raw)) continue
          try { urls.push(new URL(raw, href).href) } catch { urls.push(raw) }
        }
        if (isNotNil(family) && family.trim() !== '' && urls.length > 0) {
          extra.push({ family: family.trim(), src: urls.join(', ') })
        }
      }
    } catch {
      // 无法代理拉取的跨域表安静跳过
    }
  }
  return extra
}

/** 按使用回捞 @font-face 并把字体文件转为 base64 data URI */
export async function buildFontFaceBase64Css(data: I_BakeResult): Promise<{
  css: string
  count: number
  kb: number
  skipped: string[]
}> {
  const blockedFaces = await fetchBlockedSheetFontFaces(defaultTo(data.blockedSheets, []))
  const faces = [...defaultTo(data.fontFaces, []), ...blockedFaces]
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
    const pick = defaultTo(urls.find((u) => /\.woff2(\?|$)/i.test(u)), urls[0])
    if (!isNotNil(pick) || pick === '') continue
    const fetched = await fetchFontAsBase64(pick)
    if (!isNotNil(fetched)) {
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
      `@font-face{font-family:'${face.family.replace(/['\\]/g, '')}';src:url(data:${defaultTo(FONT_MIME[ext], 'font/woff2')};base64,${fetched.b64}) format('${ext}')}`,
    )
  }
  return { css: cssParts.join('\n'), count: cssParts.length, kb: Math.round(totalBytes / 1024), skipped }
}

/** 规则级输出的 @font-face 段（保留原始绝对 URL，不膨胀 base64） */
export async function buildFontFaceUrlsCss(data: I_BakeResult): Promise<string> {
  const blockedFaces = await fetchBlockedSheetFontFaces(defaultTo(data.blockedSheets, []))
  const faces = [...defaultTo(data.fontFaces, []), ...blockedFaces]
  const needed = new Set(defaultTo(data.usedFonts, []).map(normalizeFamily))
  const parts: string[] = []
  const done = new Set<string>()
  for (const face of faces) {
    const key = normalizeFamily(face.family)
    if (!needed.has(key) || done.has(key)) continue
    done.add(key)
    const urlItems = face.src
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '')
      .map((u) => (u.startsWith('url(') ? u : `url("${u}")`))
    if (urlItems.length > 0) {
      parts.push(`@font-face { font-family: '${face.family.replace(/['\\]/g, '')}'; src: ${urlItems.join(', ')}; }`)
    }
  }
  return parts.join('\n')
}

/** 按使用回捞 @keyframes */
export function buildKeyframesCss(data: I_BakeResult): { css: string; count: number; missing: string[] } {
  const byName = new Map(defaultTo(data.keyframes, []).map((k) => [k.name, k]))
  const parts: string[] = []
  const missing: string[] = []
  for (const name of defaultTo(data.usedAnimations, [])) {
    const k = defaultTo(
      byName.get(name),
      [...byName.values()].find((x) => x.name.toLowerCase() === name.toLowerCase()),
    )
    if (isNotNil(k)) parts.push(k.cssText)
    else missing.push(name)
  }
  return { css: parts.join('\n'), count: parts.length, missing }
}

/** 将内联资产 <style> 注入行内 HTML 产物根节点首位（严禁向 <svg> 内注 <style>——微信内会截断整个 SVG） */
export function injectStyleBlock(html: string, css: string): string {
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const root = doc.body.firstElementChild
    if (!isNotNil(root) || root.tagName.toLowerCase() === 'svg') return html
    const style = doc.createElement('style')
    style.setAttribute('data-expubgo', 'baked-assets')
    style.textContent = css
    root.insertBefore(style, root.firstChild)
    return root.outerHTML
  } catch {
    return html
  }
}

/** 跨域样式表补全：扩展代理抓原文（含一层 @import）→ about:blank 沙箱 CSSOM 匹配 */
export async function completeBlockedRuleCss({
  data,
  htmlClean,
}: {
  data: I_BakeResult
  htmlClean: string
}): Promise<{
  css: string
  layerOrders: string
  propertyRules: string
  sheets: number
  failed: number
}> {
  const hrefs = defaultTo(data.blockedSheets, [])
  if (hrefs.length === 0 || htmlClean === '') {
    return { css: '', layerOrders: '', propertyRules: '', sheets: 0, failed: 0 }
  }

  const fetchedSheets: Array<{ href: string; text: string }> = []
  let failed = 0
  for (const href of hrefs) {
    try {
      let text = await (await fetch(href)).text()
      const imports = [...text.matchAll(/@import\s+(?:url\(\s*)?['"]?([^'")\s]+)/g)]
      for (const impMatch of imports.slice(0, 8)) {
        const imp = impMatch[1]
        if (!isNotNil(imp)) continue
        try {
          text += '\n' + (await (await fetch(new URL(imp, href).href)).text())
        } catch {
          // 单个 @import 失败不影响整表
        }
      }
      fetchedSheets.push({ href, text })
    } catch {
      failed += 1
    }
  }
  if (fetchedSheets.length === 0) {
    return { css: '', layerOrders: '', propertyRules: '', sheets: 0, failed }
  }

  const iframe = document.createElement('iframe')
  iframe.setAttribute('data-expubgo', 'rule-css-sandbox')
  iframe.style.cssText = 'position:fixed;left:-9999px;top:0;width:0;height:0;border:0;visibility:hidden;'
  document.body.appendChild(iframe)
  try {
    const idoc = iframe.contentDocument
    if (!isNotNil(idoc) || !isNotNil(idoc.body)) {
      return { css: '', layerOrders: '', propertyRules: '', sheets: 0, failed }
    }
    idoc.body.innerHTML = htmlClean
    const rootEl = idoc.body.firstElementChild
    if (!isNotNil(rootEl)) {
      return { css: '', layerOrders: '', propertyRules: '', sheets: 0, failed }
    }
    const detachedClone = rootEl.cloneNode(true) as Element
    const allParts: string[] = []
    const allLayerOrders: string[] = []
    const allPropRules: string[] = []
    const matcher = buildRuleMatcher(idoc)
    const counter = { rewritten: 0 }

    for (const item of fetchedSheets) {
      const style = idoc.createElement('style')
      style.textContent = item.text
      idoc.head.replaceChildren(style)
      const collected = collectRuleCss(idoc, rootEl, detachedClone, matcher, counter, item.href)
      allParts.push(...collected.rules)
      allLayerOrders.push(...collected.layerOrders)
      allPropRules.push(...collected.propertyRules)
    }

    return {
      css: allParts.join('\n'),
      layerOrders: [...new Set(allLayerOrders)].join('\n'),
      propertyRules: [...new Set(allPropRules)].join('\n'),
      sheets: fetchedSheets.length,
      failed,
    }
  } finally {
    iframe.remove()
  }
}

/** 组装 SnipCSS 级完整规则 CSS（@layer 声明序 → @property → :root/--* 变量 → 根继承基线 → 命中规则 → 跨域规则 → @keyframes → @font-face） */
export async function assembleFullRuleCss({
  data,
  isInlineFontBase64,
}: {
  data: I_BakeResult
  isInlineFontBase64: boolean
}): Promise<{ css: string; failedSheets: number; ruleBlockCount: number }> {
  const htmlClean = defaultTo(data.htmlClean, '')
  const blocked = await completeBlockedRuleCss({ data, htmlClean })
  const anim = buildKeyframesCss(data)
  const fontCss = isInlineFontBase64
    ? (await buildFontFaceBase64Css(data)).css
    : await buildFontFaceUrlsCss(data)

  const layerOrders = [...new Set([
    defaultTo(data.layerOrderCss, ''),
    blocked.layerOrders,
  ].filter((s) => s !== ''))].join('\n')

  const propRules = [...new Set([
    defaultTo(data.propertyRulesCss, ''),
    blocked.propertyRules,
  ].filter((s) => s !== ''))].join('\n')

  const docRootCss = defaultTo(data.docRootFontSize, '') !== ''
    ? `html { font-size: ${data.docRootFontSize}; }`
    : ''

  const sections = [
    layerOrders,
    propRules,
    docRootCss,
    defaultTo(data.resolvedVarsCss, ''),
    defaultTo(data.rootInheritedCss, ''),
    defaultTo(data.ruleCss, []).join('\n'),
    blocked.css,
    anim.css,
    fontCss,
    // 末尾中和：必须排在原站 .wbpro-scroller-item 等虚拟滚动规则之后，彻底消除整块飘出视口
    defaultTo(data.rootNeutralizeCss, ''),
  ].filter((s) => s.trim() !== '')

  const css = sections.join('\n\n')
  const ruleBlockCount = css !== '' ? Math.max(0, css.split('{').length - 1) : 0
  return { css, failedSheets: blocked.failed, ruleBlockCount }
}

/** 生成可直接双击打开或粘贴预览的 1:1 原文复现独立单文件 HTML */
export function buildStandaloneHtml({
  htmlClean,
  fullCss,
  effectiveBg,
}: {
  htmlClean: string
  fullCss: string
  effectiveBg: string
}): string {
  const stageBg = effectiveBg !== '' ? effectiveBg : '#ffffff'
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '  <meta charset="UTF-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    '  <title>ExPubPlugin 原文复现预览</title>',
    '  <style>',
    `    html, body { margin: 0; padding: 24px; min-height: 100vh; box-sizing: border-box; background: ${stageBg}; }`,
    '  </style>',
    '  <style data-expubgo="snip-rules">',
    fullCss,
    '  </style>',
    '</head>',
    '<body>',
    htmlClean,
    '</body>',
    '</html>',
  ].join('\n')
}
