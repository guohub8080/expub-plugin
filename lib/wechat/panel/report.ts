/**
 * 改写报告的渲染与落卡——panel/ 拆分（2026-10-18）自原 panel.ts 尾部。
 * 零依赖手写的 Markdown 子集渲染（标题/列表/引用/表格摘要/行内加粗与
 * code/fenced 块），语法子集由 save-diff.ts 的产出可控，不追求通用 Markdown。
 */
import { defaultTo } from 'es-toolkit/compat'
import type { PanelRefs } from './refs'

/** 最近一次报告原文（Markdown）——「复制」按钮用（createSidePanel 经
 * getLastDiffMd 读取） */
let lastDiffMd = ''

export function getLastDiffMd(): string {
  return lastDiffMd
}

/** 行内渲染：**加粗** 与 `code` 两态（textContent 赋值天然防注入） */
function appendInline(host: HTMLElement, text: string): void {
  const re = /(\*\*[^*]+\*\*)|(`[^`]+`)/g
  let last = 0
  for (const m of text.matchAll(re)) {
    const idx = defaultTo(m.index, -1)
    const token = defaultTo(m[0], '')
    if (idx < 0 || token === '') continue
    if (idx > last) host.appendChild(document.createTextNode(text.slice(last, idx)))
    if (token.startsWith('**')) {
      const b = document.createElement('strong')
      b.textContent = token.slice(2, -2)
      host.appendChild(b)
    } else {
      const code = document.createElement('code')
      code.textContent = token.slice(1, -1)
      code.style.cssText = 'font-family:ui-monospace,SFMono-Regular,Consolas,Menlo,monospace;font-size:10px;background:#eef3f9;color:#1565C0;border-radius:3px;padding:0 3px;'
      host.appendChild(code)
    }
    last = idx + token.length
  }
  if (last < text.length) host.appendChild(document.createTextNode(text.slice(last)))
}

/** 渲染自家报告的 Markdown 子集（标题/列表/引用/表格→非零摘要行/行内加
 * 粗与 code）——零依赖手写；语法子集由 save-diff.ts 的产出可控，不追求
 * 通用 Markdown */
function renderReportMarkdown(host: HTMLDivElement, md: string): void {
  host.textContent = ''
  let tableBuf: string[][] = []
  const flushTable = (): void => {
    if (tableBuf.length === 0) return
    const [header, ...dataRows] = tableBuf
    for (const cells of dataRows) {
      const row = document.createElement('div')
      row.style.cssText = 'margin:2px 0;'
      const label = document.createElement('strong')
      label.textContent = `${defaultTo(cells[0], '')}：`
      row.appendChild(label)
      const chips: string[] = []
      for (let i = 1; i < cells.length; i++) {
        const value = defaultTo(cells[i], '0')
        if (value !== '0') chips.push(`${defaultTo(header?.[i], '')} ${value}`)
      }
      const text = chips.length > 0 ? chips.join(' · ') : '无改写'
      row.appendChild(document.createTextNode(text))
      host.appendChild(row)
    }
    tableBuf = []
  }
  // fenced 代码块（```…```）：等宽、限高滚动——附码不吞视图
  let inFence = false
  let fenceBuf: string[] = []
  const flushFence = (): void => {
    if (fenceBuf.length === 0) return
    const block = document.createElement('div')
    block.textContent = fenceBuf.join('\n')
    block.style.cssText = `
      max-height:220px;overflow-y:auto;box-sizing:border-box;
      margin:4px 0;padding:8px 10px;background:#f5f7fa;
      border:1px solid #e3e8ee;border-radius:4px;
      font-family:ui-monospace,SFMono-Regular,Consolas,Menlo,monospace;
      font-size:10px;line-height:1.5;color:#444;
      white-space:pre-wrap;word-break:break-all;
    `
    host.appendChild(block)
    fenceBuf = []
  }
  for (const raw of md.split('\n')) {
    if (raw.startsWith('```')) {
      if (inFence) { flushFence(); inFence = false }
      else inFence = true
      continue
    }
    if (inFence) { fenceBuf.push(raw); continue }
    const line = raw.trimEnd()
    if (line.startsWith('|')) {
      const cells = line.split('|').slice(1, -1).map((c) => c.trim())
      if (cells.every((c) => /^-{2,}$/.test(c))) continue // 表头分隔行
      tableBuf.push(cells)
      continue
    }
    flushTable()
    if (line === '') continue
    const mk = (text: string, css: string): void => {
      const el = document.createElement('div')
      el.style.cssText = css
      appendInline(el, text)
      host.appendChild(el)
    }
    // 编号事件行（有序列表）：悬挂缩进，序号顶格——AI/人引用「第 N 条」，
    // 不再是一排单调的 •（2026-10-13）。注：曾因补丁重打残留新旧两条
    // if/else 链，每行渲染两次（标题双现），已并回一条（2026-10-13）
    if (/^\d+\. /.test(line)) mk(line, 'margin:3px 0;word-break:break-all;text-indent:-18px;padding-left:18px;')
    else if (line.startsWith('### ')) mk(line.slice(4), 'font-size:11px;font-weight:600;margin:7px 0 2px;color:#333;border-left:2px solid #1565C0;padding-left:6px;')
    else if (line.startsWith('## ')) mk(line.slice(3), 'font-size:12px;font-weight:700;margin:9px 0 3px;color:#333;')
    else if (line.startsWith('# ')) mk(line.slice(2), 'font-size:13px;font-weight:700;margin:0 0 6px;color:#333;')
    else if (line.startsWith('> ')) mk(line.slice(2), 'font-size:10px;color:#999;margin:2px 0;')
    else if (line.startsWith('- ')) mk(`• ${line.slice(2)}`, 'margin:2px 0;word-break:break-all;color:#666;')
    else mk(line, 'margin:2px 0;')
  }
  flushTable()
  flushFence()
}

/** 复位导入日志卡：每次「导入并保存」开头调用——上个流程的残留日志
 *  会在中途失败时冒充本次结果（2026-10-13 用户实锤）。整卡隐藏、内容/
 *  徽标/复制缓存清空、折叠态复位 */
export function resetDiffLog(refs: PanelRefs): void {
  refs.diffLogCard.style.display = 'none'
  refs.diffLogBadge.textContent = ''
  refs.reportView.textContent = ''
  lastDiffMd = ''
  const body = refs.reportView.parentElement
  if (body != null) body instanceof HTMLElement ? (body.style.display = 'none') : void 0
  const chev = refs.diffLogCard.querySelector('span[style*="rotate"]')
  if (chev instanceof HTMLElement) chev.style.transform = 'rotate(-90deg)'
}

/** 报告落卡：渲染 + 徽标 + 原文留存（「复制」用）——入口在报告生成后调用 */
export function showDiffLog(refs: PanelRefs, markdown: string, totalChanged: number): void {
  refs.diffLogCard.style.display = 'flex'
  refs.diffLogBadge.textContent = `${totalChanged} 处改写`
  lastDiffMd = markdown
  renderReportMarkdown(refs.reportView, markdown)
}
