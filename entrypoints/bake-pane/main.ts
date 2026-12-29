/**
 * entrypoints/bake-pane/main.ts —— Elements 面板「CSS 烘焙」侧栏页（v2.0 原文复现引擎）。
 *
 * 双轨并行输出：
 * 1) 原文复现轨（对标并超越 SnipCSS）：
 *    - 干净保留类名与原始结构的 HTML（不混入计算值行内样式覆盖 :hover/@media）
 *    - 完整自包含 CSS：@layer 声明序 + @property + 解析后的 :root/--* 自定义变量真值 +
 *      根祖先继承基线 + 外部祖先选择器自动改写锚定 + @media/@supports + 跨域表沙箱补全 +
 *      @keyframes + @font-face（支持一键「复制单文件HTML」与「新标签预览」）
 * 2) 微信行内轨（剥 <style>/class 环境即用）：
 *    - 隔离 iframe 真默认求差（修复 SVG 命名空间基准）+ 剔除 currentColor 幽灵属性 +
 *      4 边简写折叠 + 现代色域（oklch/oklab）可选转 sRGB + 伪元素物化与伪元素图标字体回捞 +
 *      SVG <use> 内联 + 相对 URL 绝对化 + <canvas> 快照 + 透明根底色可选补全。
 */
import { isNil, isNotNil, isPlainObject } from 'es-toolkit/predicate'
import { defaultTo } from 'es-toolkit/compat'
import {
  assembleFullRuleCss,
  buildFontFaceBase64Css,
  buildKeyframesCss,
  buildStandaloneHtml,
  injectStyleBlock,
} from './assets'
import {
  bakeInPage,
  buildRuleMatcher,
  collectRuleCss,
  WHITELIST_PROPS,
} from './inPageBake'
import type { I_BakeOptions, I_BakeResult } from './types'

interface I_InspectedWindowNamespace {
  eval(expression: string, callback: (result: unknown, error?: { value?: string }) => void): void
}
declare const chrome: { devtools: { inspectedWindow: I_InspectedWindowNamespace } }

let lastBakedHtml = ''
let lastMarkdown = ''
let lastRuleData: I_BakeResult | null = null
let lastStandaloneHtml = ''
let lastInlineAssetsFlag = true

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

function formatKb(chars: number): string {
  return chars >= 1024 ? `${(chars / 1024).toFixed(1)} KB` : `${chars} B`
}

function render(): void {
  document.documentElement.style.cssText = 'font-size:12px;'
  document.body.style.cssText = `
    margin:0; padding:10px 12px 8px; font-family:system-ui,-apple-system,sans-serif; font-size:12px;
    color:#1f2328; background:#fff; display:flex; flex-direction:column; height:100vh; box-sizing:border-box;
  `
  const style = document.createElement('style')
  style.textContent = `
    .bar { display:flex; gap:6px 12px; align-items:center; flex-wrap:wrap; margin-bottom:8px;
           padding:8px 10px; background:#f6f8fa; border:1px solid #eaeef2; border-radius:6px; }
    .bar-actions { display:flex; gap:6px; align-items:center; flex-wrap:wrap; margin-bottom:8px; }
    .bar label { display:flex; align-items:center; gap:4px; cursor:pointer; user-select:none; color:#3b424d; }
    .bar input { margin:0; }
    .sep { flex:1; }
    .divider { width:1px; height:16px; background:#d8dee4; margin:0 2px; }
    button { padding:4px 10px; border-radius:5px; border:1px solid #d0d7de; background:#fff;
             color:#24292f; font-size:12px; cursor:pointer;
             transition:background .15s, border-color .15s, opacity .15s; }
    button:hover:not(:disabled) { background:#f0f2f4; }
    button:disabled { opacity:.45; cursor:not-allowed; }
    #bake { font-weight:600; background:#1565c0; border-color:#1565c0; color:#fff; }
    #bake:hover:not(:disabled) { background:#104f99; border-color:#104f99; }
    #copy-standalone { font-weight:600; border-color:#1565c0; color:#1565c0; }
    #copy-standalone:hover:not(:disabled) { background:#eef4fc; }
    #stats { display:none; gap:6px; flex-wrap:wrap; margin-bottom:8px; font-size:11px; color:#57606a; }
    .pill { padding:2px 7px; border-radius:999px; background:#f0f4f8; border:1px solid #e1e8ef; }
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
      <label title="只烘焙与真浏览器默认不同的属性——产物最精简（推荐）"><input type="radio" name="mode" value="diff" checked /> 最小差异</label>
      <label title="只烘焙常用视觉属性白名单——条目固定可预期"><input type="radio" name="mode" value="whitelist" /> 白名单精简</label>
      <span class="divider"></span>
      <label title="::before/::after 物化成真实元素（支持 CSS 转义与 alt-text 语法）"><input type="checkbox" id="materialize" checked /> 物化伪元素</label>
      <label title="满宽改 100%+max-width 保底；内容驱动高/宽放开像素定格"><input type="checkbox" id="fluid" checked /> 尺寸自适应</label>
      <label title="行内版默认剥离类名；规则复现版始终保留完整类名"><input type="checkbox" id="keep-class" /> 行内保留类名</label>
      <label title="用到的自定义字体（含 ::before 图标字体）转 base64、@keyframes 回捞并内联"><input type="checkbox" id="inline-assets" checked /> 内联字体/动画</label>
      <label title="当选中节点本身透明时，自动沿祖先取可见底色补全到根节点（防深色卡片白字隐身）"><input type="checkbox" id="fill-bg" /> 补全透明底色</label>
      <label title="把 oklch()/oklab()/color() 转为通用 sRGB rgb()/rgba()，兼容微信旧版 WebView"><input type="checkbox" id="srgb-color" checked /> 兼容sRGB色值</label>
    </div>
    <div class="bar-actions">
      <button id="bake" title="对 Elements 当前选中节点（$0）执行双轨烘焙">烘焙</button>
      <button id="preview-tab" disabled title="在新标签页直接打开单文件原文复现结果，与原网页 1:1 对照">新标签预览</button>
      <span class="divider"></span>
      <button id="copy-standalone" disabled title="SnipCSS 级 1:1 原文复现：干净 HTML + 完整规则 CSS（含 --* 变量/@property/@layer/祖先选择器改写/@media/字体/动画），可直接保存为 .html 打开">复制单文件HTML</button>
      <button id="copy-rule-css" disabled title="纯规则 CSS（含 --* 变量真值/@layer/@property/祖先选择器改写/@media/@keyframes/@font-face），与「复制干净HTML」配对">复制CSS规则</button>
      <button id="copy-clean-html" disabled title="与规则 CSS 配对的纯净 HTML（保留原始类名与原始内联样式，不含烘焙行内样式，确保 :hover 与 @media 完整生效）">复制干净HTML</button>
      <span class="divider"></span>
      <button id="copy-dom" disabled title="纯行内样式 HTML（已剥幽灵属性、折叠 4 边简写、内联 SVG <use>、绝对化 URL）——贴进微信公众号编辑器的即用形态">复制行内HTML</button>
      <button id="copy" disabled title="完整 Markdown 报告（行内 HTML + 详细处理/丢失说明）">复制Markdown</button>
    </div>
    <div id="stats"></div>
    <textarea id="out" readonly placeholder="在 Elements 面板选中目标元素，点击「烘焙」即可同时生成 1:1 原文复现单文件与微信行内 HTML……"></textarea>
    <div id="hint"></div>
  `

  const out = document.getElementById('out') as HTMLTextAreaElement
  const hint = document.getElementById('hint') as HTMLDivElement
  const statsEl = document.getElementById('stats') as HTMLDivElement
  const previewBtn = document.getElementById('preview-tab') as HTMLButtonElement
  const standaloneBtn = document.getElementById('copy-standalone') as HTMLButtonElement
  const ruleCssBtn = document.getElementById('copy-rule-css') as HTMLButtonElement
  const cleanHtmlBtn = document.getElementById('copy-clean-html') as HTMLButtonElement
  const copyDomBtn = document.getElementById('copy-dom') as HTMLButtonElement
  const copyMdBtn = document.getElementById('copy') as HTMLButtonElement

  const setResultButtonsDisabled = (isDisabled: boolean) => {
    previewBtn.disabled = isDisabled
    standaloneBtn.disabled = isDisabled
    ruleCssBtn.disabled = isDisabled
    cleanHtmlBtn.disabled = isDisabled
    copyDomBtn.disabled = isDisabled
    copyMdBtn.disabled = isDisabled
  }

  const ensureStandaloneHtml = async (): Promise<{ html: string; ruleBlockCount: number; failedSheets: number }> => {
    if (isNil(lastRuleData)) return { html: '', ruleBlockCount: 0, failedSheets: 0 }
    if (lastStandaloneHtml !== '') {
      return { html: lastStandaloneHtml, ruleBlockCount: defaultTo(lastRuleData.stats?.ruleCount, 0), failedSheets: 0 }
    }
    const { css, failedSheets, ruleBlockCount } = await assembleFullRuleCss({
      data: lastRuleData,
      isInlineFontBase64: lastInlineAssetsFlag,
    })
    lastStandaloneHtml = buildStandaloneHtml({
      htmlClean: defaultTo(lastRuleData.htmlClean, ''),
      fullCss: css,
      effectiveBg: defaultTo(lastRuleData.effectiveBg, ''),
    })
    return { html: lastStandaloneHtml, ruleBlockCount, failedSheets }
  }

  document.getElementById('bake')!.onclick = () => {
    const modeInput = document.querySelector('input[name=mode]:checked') as HTMLInputElement | null
    const mode: 'diff' | 'whitelist' = modeInput?.value === 'whitelist' ? 'whitelist' : 'diff'
    const isMaterialize = (document.getElementById('materialize') as HTMLInputElement).checked
    const isFluid = (document.getElementById('fluid') as HTMLInputElement).checked
    const isKeepClass = (document.getElementById('keep-class') as HTMLInputElement).checked
    const isInlineAssets = (document.getElementById('inline-assets') as HTMLInputElement).checked
    const isFillTransparentBg = (document.getElementById('fill-bg') as HTMLInputElement).checked
    const isConvertModernColor = (document.getElementById('srgb-color') as HTMLInputElement).checked

    lastInlineAssetsFlag = isInlineAssets
    lastStandaloneHtml = ''
    setResultButtonsDisabled(true)
    hint.textContent = '烘焙中（采集双轨样式、变量、SVG 符号与资产）…'

    const options: I_BakeOptions = {
      mode,
      whitelist: WHITELIST_PROPS,
      isMaterialize,
      isFluid,
      isKeepClass,
      isFillTransparentBg,
      isConvertModernColor,
    }
    const expression = `(${bakeInPage.toString()}).call(null, ${JSON.stringify(options)}, (${buildRuleMatcher.toString()})(document), ${collectRuleCss.toString()})`

    chrome.devtools.inspectedWindow.eval(expression, async (result, error) => {
      if (isNotNil(error) || isNil(result) || !isPlainObject(result)) {
        hint.textContent = `执行失败：${defaultTo(error?.value, '未知错误')}`
        return
      }
      const data = result as I_BakeResult
      if (isNotNil(data.error)) {
        hint.textContent = data.error
        return
      }

      let html = defaultTo(data.html, '')
      let losses = [...defaultTo(data.losses, [])]
      const usedFontCount = defaultTo(data.usedFonts, []).length
      const usedAnimCount = defaultTo(data.usedAnimations, []).length
      let isAnimInlined = false

      if (isInlineAssets && (usedFontCount > 0 || usedAnimCount > 0)) {
        hint.textContent = '正在内联字体与动画资源…'
        const fontRes = usedFontCount > 0
          ? await buildFontFaceBase64Css(data)
          : { css: '', count: 0, kb: 0, skipped: [] as string[] }
        const animRes = usedAnimCount > 0
          ? buildKeyframesCss(data)
          : { css: '', count: 0, missing: [] as string[] }
        const assetCss = [fontRes.css, animRes.css].filter((s) => s !== '').join('\n')
        if (assetCss !== '') {
          html = injectStyleBlock(html, assetCss)
          if (fontRes.count > 0) {
            losses = losses.filter((l) => !l.startsWith('字体图标：'))
            losses.push(`字体图标：${fontRes.count} 个自定义字体（含 ::before 图标字体）已 base64 内联（${fontRes.kb} KB）——单文件/本地预览完整渲染；微信导入会剥 <style>`)
          }
          if (animRes.count > 0) {
            isAnimInlined = true
            losses.push(`动画：${animRes.count} 条 @keyframes 已内联`)
          }
          if (defaultTo(data.blockedSheets, []).length > 0) {
            losses.push(`跨域样式表：${defaultTo(data.blockedSheets, []).length} 张已通过扩展代理补全`)
          }
        }
        if (fontRes.skipped.length > 0) losses.push(`字体内联跳过：${fontRes.skipped.join('、')}`)
        if (animRes.missing.length > 0) losses.push(`未找到 @keyframes：${animRes.missing.join('、')}`)
      }

      const lossSection = losses.length > 0
        ? losses.map((l) => `- ${l}`).join('\n')
        : '- 无明显样式丢失'

      out.value = [
        '# 烘焙结果（行内 HTML）',
        '',
        `（${defaultTo(data.elements, 0)} 个元素 · ${mode === 'diff' ? '最小差异' : '白名单精简'}模式 · 行内 ${formatKb(html.length)} · 规则 ${defaultTo(data.stats?.ruleCount, 0)} 条 · 变量 ${defaultTo(data.stats?.varCount, 0)} 个）`,
        '',
        '```html',
        html,
        '```',
        '',
        '# 处理与丢失说明',
        '',
        lossSection,
        '- 规则复现轨（点击「复制单文件HTML」或「新标签预览」）保留完整 class、:hover、@media、@layer、@property 与 --* 自定义变量真值',
        ...(isAnimInlined ? [] : ['- 行内轨动画/过渡定格当前帧；如需动态状态请使用「复制单文件HTML」']),
      ].join('\n')

      lastMarkdown = out.value
      lastBakedHtml = html
      lastRuleData = data

      // 渲染紧凑统计胶囊
      const s = data.stats
      if (isNotNil(s)) {
        const pills: string[] = [
          `元素 ${s.elements}`,
          `行内 ${formatKb(html.length)}`,
          `规则 ${s.ruleCount} 条`,
          `变量 ${s.varCount} 个`,
        ]
        if (s.rewrittenSelectorCount > 0) pills.push(`祖先改写 ${s.rewrittenSelectorCount}`)
        if (s.inlinedSvgUseCount > 0) pills.push(`SVG内联 ${s.inlinedSvgUseCount}`)
        if (s.ghostPropSkippedCount > 0) pills.push(`去幽灵属性 ${s.ghostPropSkippedCount}`)
        if (s.shorthandCollapsedCount > 0) pills.push(`简写折叠 ${s.shorthandCollapsedCount}`)
        statsEl.innerHTML = pills.map((text) => `<span class="pill">${text}</span>`).join('')
        statsEl.style.display = 'flex'
      }

      setResultButtonsDisabled(false)
      hint.textContent = `完成：${defaultTo(data.elements, 0)} 个元素已双轨烘焙，可「新标签预览」或直接复制单文件 / 行内 HTML`
    })
  }

  previewBtn.onclick = async () => {
    if (isNil(lastRuleData)) return
    hint.textContent = '正在生成 1:1 单文件预览（含跨域样式与字体补全）…'
    const { html, failedSheets } = await ensureStandaloneHtml()
    if (html === '') {
      hint.textContent = '预览生成失败：暂无烘焙数据'
      return
    }
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    window.open(url, '_blank', 'noopener')
    const failNote = failedSheets > 0 ? `（${failedSheets} 张跨域表受限未拉取）` : ''
    hint.textContent = `已在新标签页打开 1:1 原文复现预览${failNote}`
  }

  standaloneBtn.onclick = async () => {
    if (isNil(lastRuleData)) return
    hint.textContent = '正在组装 1:1 单文件复现 HTML…'
    const { html, ruleBlockCount, failedSheets } = await ensureStandaloneHtml()
    const ok = await writeClipboard(html)
    out.value = html
    const failNote = failedSheets > 0 ? `（${failedSheets} 张跨域表抓取出错）` : ''
    hint.textContent = ok
      ? `已复制 1:1 单文件复现 HTML（${formatKb(html.length)} · ${ruleBlockCount} 规则块）${failNote}`
      : '复制失败（页面失去焦点？）'
  }

  ruleCssBtn.onclick = async () => {
    if (isNil(lastRuleData)) return
    hint.textContent = '正在组装完整规则 CSS（含变量/@layer/@property/跨域表）…'
    const { css, failedSheets, ruleBlockCount } = await assembleFullRuleCss({
      data: lastRuleData,
      isInlineFontBase64: false,
    })
    const ok = await writeClipboard(css)
    out.value = css
    const failNote = failedSheets > 0 ? `（${failedSheets} 张跨域表抓取出错）` : ''
    hint.textContent = ok
      ? `已复制规则 CSS（${ruleBlockCount} 块 · ${formatKb(css.length)}），配对「复制干净HTML」使用${failNote}`
      : '复制失败（页面失去焦点？）'
  }

  cleanHtmlBtn.onclick = async () => {
    const clean = isNotNil(lastRuleData) ? defaultTo(lastRuleData.htmlClean, '') : ''
    const ok = await writeClipboard(clean)
    out.value = clean
    hint.textContent = ok
      ? `已复制纯净 HTML（${formatKb(clean.length)}，保留原始类名，不覆盖 :hover/@media）`
      : '复制失败（页面失去焦点？）'
  }

  copyDomBtn.onclick = async () => {
    const ok = await writeClipboard(lastBakedHtml)
    out.value = lastBakedHtml
    hint.textContent = ok
      ? `已复制微信行内 HTML（${formatKb(lastBakedHtml.length)}）`
      : '复制失败（页面失去焦点？）'
  }

  copyMdBtn.onclick = async () => {
    const ok = await writeClipboard(lastMarkdown)
    out.value = lastMarkdown
    hint.textContent = ok
      ? '已复制完整 Markdown 报告'
      : '复制失败（页面失去焦点？）'
  }
}

render()
