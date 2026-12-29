/**
 * entrypoints/bake-pane/main.ts —— Elements 面板「CSS 烘焙」侧栏页（v2.1 微信专精 + 1:1 双轨引擎）。
 *
 * 双轨并行输出：
 * 1) 微信行内轨（默认开启「微信净化」）：
 *    - 严格对齐 WECHAT_WRITING_GUIDE 实测导入+保存两轮过滤矩阵：
 *      div/button/a/input/hr 等危险标签安全降级为 <section>/<span>；
 *      空装饰盒转 <section> + font-size:0; line-height:0 防删防撑高；
 *      自动剔除会触发「图片保存失败」并清空整段 style 的 background-image data:URI；
 *      全覆盖 position:absolute 叠层改写为微信存活的 display:grid + grid-area:1/1；
 *      SVG url(#id) 渐变降级为主色纯色、严禁向 <svg> 内注 <style>；
 *      支持「一键送微信草稿箱」（直写 storage.local.pendingInject，公众号编辑器侧栏秒级联动）。
 * 2) 原文复现轨（对标 SnipCSS）：
 *    - 干净保留类名 HTML + 完整规则 CSS（@layer/@property/--* 变量真值/祖先选择器改写/@media/跨域表/字体/动画），
 *      支持「新标签预览」与「复制单文件HTML」。
 */
import { browser } from 'wxt/browser'
import { isNil, isNotNil, isPlainObject } from 'es-toolkit/predicate'
import { defaultTo } from 'es-toolkit/compat'
import { STORAGE_KEY_PENDING, type PendingInject } from '@lib/messages'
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
    .bar label.wechat-opt { color:#078844; font-weight:600; }
    .bar input { margin:0; }
    .divider { width:1px; height:16px; background:#d8dee4; margin:0 2px; }
    button { padding:4px 10px; border-radius:5px; border:1px solid #d0d7de; background:#fff;
             color:#24292f; font-size:12px; cursor:pointer;
             transition:background .15s, border-color .15s, opacity .15s; }
    button:hover:not(:disabled) { background:#f0f2f4; }
    button:disabled { opacity:.45; cursor:not-allowed; }
    #bake { font-weight:600; background:#1565c0; border-color:#1565c0; color:#fff; }
    #bake:hover:not(:disabled) { background:#104f99; border-color:#104f99; }
    #send-wechat { font-weight:600; background:#07c160; border-color:#07c160; color:#fff; }
    #send-wechat:hover:not(:disabled) { background:#06ad56; border-color:#06ad56; }
    #copy-dom { font-weight:600; border-color:#07c160; color:#078844; }
    #copy-dom:hover:not(:disabled) { background:#edf9f2; }
    #stats { display:none; gap:6px; flex-wrap:wrap; margin-bottom:8px; font-size:11px; color:#57606a; }
    .pill { padding:2px 7px; border-radius:999px; background:#f0f4f8; border:1px solid #e1e8ef; }
    .pill-ok { background:#edf9f2; border-color:#b7ebc9; color:#077a3d; }
    .pill-warn { background:#fff8eb; border-color:#f5d08a; color:#9a5b00; }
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
      <label class="wechat-opt" title="针对微信公众号编辑器做两轮存活净化：危险标签(button/a/div/input/hr)转 section/span、空盒防删防撑高、全覆盖 position:absolute 降级为 grid 叠层、剔除会清空整段 style 的 data:URI 背景与 filter/id、SVG 渐变降级纯色、不向行内产物塞 <style>"><input type="checkbox" id="wechat-mode" checked /> 微信净化</label>
      <span class="divider"></span>
      <label title="只烘焙与真浏览器默认不同的属性——产物最精简（推荐）"><input type="radio" name="mode" value="diff" checked /> 最小差异</label>
      <label title="只烘焙常用视觉属性白名单——条目固定可预期"><input type="radio" name="mode" value="whitelist" /> 白名单精简</label>
      <span class="divider"></span>
      <label title="::before/::after 物化成真实元素（微信模式下空装饰盒自动转防撑高 <section>）"><input type="checkbox" id="materialize" checked /> 物化伪元素</label>
      <label title="满宽改 100%+max-width 保底；等宽 Grid 转 repeat(N, minmax(0,1fr))；内容驱动高/宽放开像素定格"><input type="checkbox" id="fluid" checked /> 尺寸自适应</label>
      <label title="行内版默认剥离类名；规则复现版始终保留完整类名"><input type="checkbox" id="keep-class" /> 行内保留类名</label>
      <label title="单文件/非微信模式下内联自定义字体(base64)与 @keyframes；开启微信净化时行内轨自动保持零 <style>"><input type="checkbox" id="inline-assets" checked /> 内联字体/动画</label>
      <label title="当选中节点本身透明时，自动沿祖先取可见底色补全到根节点（防深色卡片白字贴微信变隐身）"><input type="checkbox" id="fill-bg" /> 补全透明底色</label>
      <label title="把 oklch()/oklab()/color() 转为通用 sRGB rgb()/rgba()，兼容微信旧版 WebView"><input type="checkbox" id="srgb-color" checked /> 兼容sRGB色值</label>
    </div>
    <div class="bar-actions">
      <button id="bake" title="对 Elements 当前选中节点（$0）执行双轨烘焙">烘焙</button>
      <button id="send-wechat" disabled title="直接暂存到本扩展草稿箱（不覆盖文章标题与封面）——切到公众号编辑器点侧栏「一键导入」即刻落盘">送微信草稿箱</button>
      <button id="copy-dom" disabled title="复制微信净化后的纯行内 HTML（零 <style> / 零 class / 全存活标签），可直接贴入微信编辑器或手动导入框">复制行内HTML</button>
      <span class="divider"></span>
      <button id="preview-inline" disabled title="在新标签页以微信纯净空白环境（零外部 CSS）预览行内烘焙结果，提前验看真实效果">预览行内效果</button>
      <button id="preview-tab" disabled title="在新标签页以 1:1 规则版单文件对照原网页">预览1:1原貌</button>
      <button id="copy-standalone" disabled title="复制 1:1 单文件复现 HTML（含完整规则 CSS、--* 变量、@layer/@property、@media 与字体）">复制单文件HTML</button>
      <button id="copy-rule-css" disabled title="纯规则 CSS，配对「复制干净HTML」使用">复制CSS规则</button>
      <button id="copy-clean-html" disabled title="与规则 CSS 配对的纯净 HTML（保留原始类名与原始内联样式）">复制干净HTML</button>
      <button id="copy" disabled title="完整 Markdown 报告（行内 HTML + 微信净化与丢失明细）">复制Markdown</button>
    </div>
    <div id="stats"></div>
    <textarea id="out" readonly placeholder="在 Elements 面板选中网页元素 → 点「烘焙」→ 点「送微信草稿箱」或「复制行内HTML」，即刻得到高保真微信纯行内排版……"></textarea>
    <div id="hint"></div>
  `

  const out = document.getElementById('out') as HTMLTextAreaElement
  const hint = document.getElementById('hint') as HTMLDivElement
  const statsEl = document.getElementById('stats') as HTMLDivElement
  const sendWechatBtn = document.getElementById('send-wechat') as HTMLButtonElement
  const copyDomBtn = document.getElementById('copy-dom') as HTMLButtonElement
  const previewInlineBtn = document.getElementById('preview-inline') as HTMLButtonElement
  const previewBtn = document.getElementById('preview-tab') as HTMLButtonElement
  const standaloneBtn = document.getElementById('copy-standalone') as HTMLButtonElement
  const ruleCssBtn = document.getElementById('copy-rule-css') as HTMLButtonElement
  const cleanHtmlBtn = document.getElementById('copy-clean-html') as HTMLButtonElement
  const copyMdBtn = document.getElementById('copy') as HTMLButtonElement

  const setResultButtonsDisabled = (isDisabled: boolean) => {
    sendWechatBtn.disabled = isDisabled
    copyDomBtn.disabled = isDisabled
    previewInlineBtn.disabled = isDisabled
    previewBtn.disabled = isDisabled
    standaloneBtn.disabled = isDisabled
    ruleCssBtn.disabled = isDisabled
    cleanHtmlBtn.disabled = isDisabled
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
    const isWechatMode = (document.getElementById('wechat-mode') as HTMLInputElement).checked
    const isMaterialize = (document.getElementById('materialize') as HTMLInputElement).checked
    const isFluid = (document.getElementById('fluid') as HTMLInputElement).checked
    const isKeepClass = (document.getElementById('keep-class') as HTMLInputElement).checked
    const isInlineAssets = (document.getElementById('inline-assets') as HTMLInputElement).checked
    const isFillTransparentBg = (document.getElementById('fill-bg') as HTMLInputElement).checked
    const isConvertModernColor = (document.getElementById('srgb-color') as HTMLInputElement).checked

    lastInlineAssetsFlag = isInlineAssets
    lastStandaloneHtml = ''
    setResultButtonsDisabled(true)
    hint.textContent = isWechatMode
      ? '烘焙中（执行微信双轮存活净化 + 双轨样式采集）…'
      : '烘焙中（采集双轨样式、变量、SVG 符号与资产）…'

    const options: I_BakeOptions = {
      mode,
      whitelist: WHITELIST_PROPS,
      isMaterialize,
      isFluid,
      isKeepClass,
      isFillTransparentBg,
      isConvertModernColor,
      isWechatMode,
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

      // 微信净化开启时严禁向行内产物塞 <style>（微信会剥离 <style>，若根是 <svg> 更会直接截断整个 SVG）
      if (!isWechatMode && isInlineAssets && (usedFontCount > 0 || usedAnimCount > 0)) {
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
            losses.push(`字体图标：${fontRes.count} 个自定义字体已 base64 内联（${fontRes.kb} KB）`)
          }
          if (animRes.count > 0) {
            isAnimInlined = true
            losses.push(`动画：${animRes.count} 条 @keyframes 已内联`)
          }
        }
        if (fontRes.skipped.length > 0) losses.push(`字体内联跳过：${fontRes.skipped.join('、')}`)
        if (animRes.missing.length > 0) losses.push(`未找到 @keyframes：${animRes.missing.join('、')}`)
      } else if (isWechatMode && (usedFontCount > 0 || usedAnimCount > 0)) {
        losses.push('微信净化·零 <style>：行内产物已跳过注入 <style> 字体/动画块（防止微信剥离或截断 SVG；点击「预览1:1原貌」仍可查看完整字体动画版）')
      }

      const lossSection = losses.length > 0
        ? losses.map((l) => `- ${l}`).join('\n')
        : '- 无明显样式丢失'

      out.value = [
        isWechatMode ? '# 烘焙结果（微信净化纯行内 HTML）' : '# 烘焙结果（行内 HTML）',
        '',
        `（${defaultTo(data.elements, 0)} 个元素 · ${mode === 'diff' ? '最小差异' : '白名单精简'}模式 · 行内 ${formatKb(html.length)} · 规则 ${defaultTo(data.stats?.ruleCount, 0)} 条 · 变量 ${defaultTo(data.stats?.varCount, 0)} 个）`,
        '',
        '```html',
        html,
        '```',
        '',
        '# 微信净化与处理说明',
        '',
        lossSection,
        ...(isAnimInlined ? [] : ['- 微信编辑器不支持外部 CSS 动画；行内轨已保留全部静态视觉样式']),
      ].join('\n')

      lastMarkdown = out.value
      lastBakedHtml = html
      lastRuleData = data

      // 渲染紧凑统计胶囊
      const s = data.stats
      if (isNotNil(s)) {
        const pills: Array<{ text: string; cls?: string }> = [
          { text: `元素 ${s.elements}` },
          { text: `行内 ${formatKb(html.length)}` },
          { text: `去幽灵属性 ${s.ghostPropSkippedCount}` },
        ]
        if (isWechatMode) {
          pills.push({ text: `微信净化标签 ${s.wechatTagConvertedCount}`, cls: 'pill-ok' })
          if (s.wechatEmptyFixedCount > 0) pills.push({ text: `空盒护航 ${s.wechatEmptyFixedCount}`, cls: 'pill-ok' })
          if (s.wechatBorderAbsorbedCount > 0) pills.push({ text: `边框吸收 ${s.wechatBorderAbsorbedCount}`, cls: 'pill-ok' })
          if (s.wechatFlexIsolatedCount > 0) pills.push({ text: `Flex防粘连 ${s.wechatFlexIsolatedCount}`, cls: 'pill-ok' })
          if (s.wechatPositionMarginCount > 0) pills.push({ text: `角标负边距 ${s.wechatPositionMarginCount}`, cls: 'pill-ok' })
          if (s.wechatPositionGridCount > 0) pills.push({ text: `叠层转Grid ${s.wechatPositionGridCount}`, cls: 'pill-ok' })
          if (s.wechatDataBgStrippedCount > 0) pills.push({ text: `拦data背景 ${s.wechatDataBgStrippedCount}`, cls: 'pill-ok' })
          if (s.wechatSvgGradFallbackCount > 0) pills.push({ text: `SVG渐变纯色化 ${s.wechatSvgGradFallbackCount}`, cls: 'pill-ok' })
          if (s.wechatPositionWarnCount > 0) pills.push({ text: `定位待复核 ${s.wechatPositionWarnCount}`, cls: 'pill-warn' })
        }
        if (s.inlinedSvgUseCount > 0) pills.push({ text: `SVG内联 ${s.inlinedSvgUseCount}` })
        if (s.shorthandCollapsedCount > 0) pills.push({ text: `简写折叠 ${s.shorthandCollapsedCount}` })
        statsEl.innerHTML = pills
          .map((p) => `<span class="pill ${defaultTo(p.cls, '')}">${p.text}</span>`)
          .join('')
        statsEl.style.display = 'flex'
      }

      setResultButtonsDisabled(false)
      hint.textContent = isWechatMode
        ? `完成（微信净化）：${defaultTo(data.elements, 0)} 个元素 · ${formatKb(html.length)}，可直接点「送微信草稿箱」或「预览行内效果」`
        : `完成：${defaultTo(data.elements, 0)} 个元素已双轨烘焙`
    })
  }

  sendWechatBtn.onclick = async () => {
    if (lastBakedHtml === '') return
    try {
      const payload: PendingInject = {
        title: '',
        subtitle: '',
        html: lastBakedHtml,
        articleId: `bake-${Date.now()}`,
        source: 'expubgo',
        timestamp: Date.now(),
      }
      await browser.storage.local.set({ [STORAGE_KEY_PENDING]: payload })
      out.value = lastBakedHtml
      hint.textContent = `✓ 已暂存到微信草稿箱（${formatKb(lastBakedHtml.length)}）——切到公众号编辑器点侧栏「一键导入」即可写入正文（不覆盖标题与封面）`
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      hint.textContent = `暂存失败：${msg}`
    }
  }

  previewInlineBtn.onclick = () => {
    if (lastBakedHtml === '') return
    const stageBg = defaultTo(lastRuleData?.effectiveBg, '') || '#ffffff'
    // 模拟微信公众号文章正文容器宽度（677px 居中，零外部 CSS 规则）
    const doc = [
      '<!doctype html>',
      '<html lang="zh-CN">',
      '<head>',
      '  <meta charset="UTF-8" />',
      '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
      '  <title>ExPubPlugin 微信纯行内预览（677px）</title>',
      '  <style>',
      '    body { margin: 0; padding: 24px 16px; background: #f2f4f7; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; }',
      `    .wx-stage { max-width: 677px; margin: 0 auto; padding: 20px; background: ${stageBg}; border-radius: 10px; box-shadow: 0 2px 12px rgba(0,0,0,.06); }`,
      '    .wx-tip { max-width: 677px; margin: 0 auto 12px; font-size: 12px; color: #64748b; }',
      '  </style>',
      '</head>',
      '<body>',
      '  <div class="wx-tip">微信纯行内预览（模拟公众号正文 677px 栏宽 · 零外部样式表 · 零 class）</div>',
      `  <div class="wx-stage">${lastBakedHtml}</div>`,
      '</body>',
      '</html>',
    ].join('\n')
    const url = URL.createObjectURL(new Blob([doc], { type: 'text/html;charset=utf-8' }))
    window.open(url, '_blank', 'noopener')
    hint.textContent = '已在新标签页打开微信 677px 纯行内预览'
  }

  previewBtn.onclick = async () => {
    if (isNil(lastRuleData)) return
    hint.textContent = '正在生成 1:1 规则版单文件预览…'
    const { html, failedSheets } = await ensureStandaloneHtml()
    if (html === '') {
      hint.textContent = '预览生成失败：暂无烘焙数据'
      return
    }
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }))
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
    hint.textContent = '正在组装完整规则 CSS…'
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
