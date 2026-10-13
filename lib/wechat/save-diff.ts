/**
 * lib/wechat/save-diff.ts —— 「保存并 diff」的纯逻辑：保存前（基线）与
 * 保存后两份正文 HTML 的 DOM 级对比 + Markdown 报告生成。由
 * entrypoints/wechat.content.ts 消费（保存触发与剪贴板在入口，编辑器
 * 原语在 editor.ts）。
 *
 * 这是独立功能：回答「微信的保存管线改写了我什么」——剥离/新增/改值的
 * 属性、新增/删除/改变的标签、文本改动，逐条带路径，产出可复制的
 * Markdown 报告。
 *
 * 对比原则（对齐「先压成单行再比」的意图，但更稳）：
 * - 字符串层面完全不比——DOM 级对比天然免疫格式化 / 空白 / 属性顺序差异
 * - 纯空白文本节点整体忽略（换行缩进只是序列化噪音）
 * - 子节点用「子树签名 LCS」对齐：outerHTML 完全一致的子树整块跳过，
 *   中间插入 / 删除的节点不会把后续兄弟全部错位成假差异；未对齐的残留
 *   按序配对递归（属性重排、深层改写照样能对上）
 * - 属性按名对比：剥离 / 新增 / 改值三类；标签不同的配对记一次「标签改
 *   变」不再下钻（下钻只会产出错位噪音）
 */
import { defaultTo } from 'es-toolkit/compat'

export interface SaveDiffCounts {
  tagAdded: number
  tagRemoved: number
  tagChanged: number
  attrAdded: number
  attrRemoved: number
  attrChanged: number
  textChanged: number
}

export interface SaveDiffReport {
  markdown: string
  counts: SaveDiffCounts
}

type DiffEvent =
  | { kind: 'tagAdded'; path: string; tag: string }
  | { kind: 'tagRemoved'; path: string; tag: string }
  | { kind: 'tagChanged'; path: string; from: string; to: string }
  | { kind: 'attrAdded'; path: string; name: string; value: string }
  | { kind: 'attrRemoved'; path: string; name: string; value: string }
  | { kind: 'attrChanged'; path: string; name: string; from: string; to: string }
  | { kind: 'textChanged'; path: string; from: string; to: string }

/** 报告里的值截断（超长样式串 / 长文本只给头尾） */
const clip = (value: string, max = 60): string =>
  value.length <= max ? value : `${value.slice(0, max)}…`

/** 元素的可读描述：tag + #id / .首个class，便于报告里定位 */
function describe(el: Element): string {
  const id = el.getAttribute('id')
  const cls = (el.getAttribute('class') ?? '').trim().split(/\s+/)[0]
  return `${el.tagName.toLowerCase()}${id != null ? `#${id}` : ''}${cls != null && cls !== '' ? `.${cls}` : ''}`
}

/** 文本归一：折叠空白（源侧常压成单行，序列化空白差异只算噪音） */
function normText(data: string): string {
  return data.replace(/\s+/g, ' ').trim()
}

/** 过滤参与对比的子节点：跳过纯空白文本节点与注释 */
function comparableKids(el: Element): ChildNode[] {
  return [...el.childNodes].filter((node) => {
    if (node.nodeType === 8) return false // comment
    if (node.nodeType === 3) return normText((node as Text).data) !== ''
    return node.nodeType === 1
  })
}

/** 子树签名（一级锚）：文本 = 归一后内容；元素 = outerHTML——配上的
 *  子树完全相同，可整块跳过（也是增删误判的防错锚） */
function subtreeSig(node: ChildNode): string {
  if (node.nodeType === 3) return `#text:${normText((node as Text).data)}`
  return (node as Element).outerHTML
}

/** 对齐键（二级锚）：标签名。一级精确锚的剩余项里，同一逻辑元素一改
 *  属性签名就变——标签锚让同标签的属性/深层改写照样配对下钻（2026-10-13
 *  两阶段 E2E 实测：纯精确锚在顶层无相同子树时整排错位成假 tagChanged） */
function alignKey(node: ChildNode): string {
  if (node.nodeType === 3) return `#text:${normText((node as Text).data)}`
  return (node as Element).tagName.toLowerCase()
}

/** 经典 LCS 配对（按对齐键相等），O(n·m)——每层子节点数有限，够用 */
function lcsPairs(base: string[], post: string[]): Array<[number, number]> {
  const n = base.length
  const m = post.length
  // dp[i][j] = base[i..] 与 post[j..] 的最长公共子序列长度（越界按 0）
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  const at = (i: number, j: number): number => {
    const row = dp[i]
    if (row == null) return 0
    return defaultTo(row[j], 0)
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const a = base[i]
      const b = post[j]
      dp[i]![j] = a != null && b != null && a === b
        ? at(i + 1, j + 1) + 1
        : Math.max(at(i + 1, j), at(i, j + 1))
    }
  }
  const pairs: Array<[number, number]> = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    const a = base[i]
    const b = post[j]
    if (a == null || b == null) break
    if (a === b) {
      pairs.push([i, j])
      i++
      j++
    } else if (at(i + 1, j) >= at(i, j + 1)) {
      i++
    } else {
      j++
    }
  }
  return pairs
}

/** 递归对比一对节点（标签相同才下钻），差异写入 events */
function walkPair(baseNode: ChildNode, postNode: ChildNode, path: string, events: DiffEvent[]): void {
  const baseIsText = baseNode.nodeType === 3
  const postIsText = postNode.nodeType === 3
  if (baseIsText || postIsText) {
    if (baseIsText && postIsText) {
      const from = normText((baseNode as Text).data)
      const to = normText((postNode as Text).data)
      if (from !== to) events.push({ kind: 'textChanged', path, from, to })
    } else {
      // 元素 ↔ 文本互换：按「标签改变」记
      const from = baseIsText ? '#text' : describe(baseNode as Element)
      const to = postIsText ? '#text' : describe(postNode as Element)
      events.push({ kind: 'tagChanged', path, from, to })
    }
    return
  }
  const base = baseNode as Element
  const post = postNode as Element
  if (base.tagName !== post.tagName) {
    events.push({ kind: 'tagChanged', path, from: describe(base), to: describe(post) })
    return
  }
  // 属性对比（按名）：剥离 / 改值 / 新增
  const baseAttrs = new Map<string, string>()
  for (const name of base.getAttributeNames()) baseAttrs.set(name, defaultTo(base.getAttribute(name), ''))
  const postAttrs = new Map<string, string>()
  for (const name of post.getAttributeNames()) postAttrs.set(name, defaultTo(post.getAttribute(name), ''))
  for (const [name, value] of baseAttrs) {
    const afterValue = postAttrs.get(name)
    if (afterValue == null) events.push({ kind: 'attrRemoved', path, name, value })
    else if (afterValue !== value) events.push({ kind: 'attrChanged', path, name, from: value, to: afterValue })
  }
  for (const [name, value] of postAttrs) {
    if (!baseAttrs.has(name)) events.push({ kind: 'attrAdded', path, name, value })
  }
  // 子节点对齐（两级）：一级 = 子树签名（outerHTML）LCS——配上的完全相同，
  // 整块跳过；二级 = 剩余项按标签 LCS 配对下钻对比（配对 ≠ 相同，必须比）；
  // 二级剩余按序互配（标签不同记「标签改变」），多余记增删。文本差异由
  // 文本节点配对精确产出（元素层不汇总对比，避免重复计费）
  const baseKids = comparableKids(base)
  const postKids = comparableKids(post)
  const exactPairs = lcsPairs(baseKids.map(subtreeSig), postKids.map(subtreeSig))
  const usedBase = new Set(exactPairs.map(([bi]) => bi))
  const usedPost = new Set(exactPairs.map(([, pj]) => pj))
  const childTagOf = (node: ChildNode): string =>
    node.nodeType === 3 ? '#text' : (node as Element).tagName.toLowerCase()
  const restBase: Array<{ index: number; node: ChildNode }> = []
  baseKids.forEach((node, index) => { if (!usedBase.has(index)) restBase.push({ index, node }) })
  const restPost: Array<{ index: number; node: ChildNode }> = []
  postKids.forEach((node, index) => { if (!usedPost.has(index)) restPost.push({ index, node }) })
  const tagPairs = lcsPairs(restBase.map((e) => alignKey(e.node)), restPost.map((e) => alignKey(e.node)))
  const pairedBase = new Set(tagPairs.map(([bi]) => bi))
  const pairedPost = new Set(tagPairs.map(([, pj]) => pj))
  for (const [bi, pj] of tagPairs) {
    const baseItem = restBase[bi]
    const postItem = restPost[pj]
    if (baseItem == null || postItem == null) continue
    walkPair(baseItem.node, postItem.node, `${path} > ${childTagOf(baseItem.node)}[${baseItem.index}]`, events)
  }
  const finalBase = restBase.filter((_, i) => !pairedBase.has(i))
  const finalPost = restPost.filter((_, i) => !pairedPost.has(i))
  finalBase.forEach(({ node, index }, k) => {
    const childPath = `${path} > ${childTagOf(node)}[${index}]`
    const partner = finalPost[k]
    if (partner == null) {
      events.push({ kind: 'tagRemoved', path: childPath, tag: node.nodeType === 3 ? '#text' : describe(node as Element) })
      return
    }
    walkPair(node, partner.node, childPath, events)
  })
  finalPost.forEach(({ node, index }, k) => {
    if (k < finalBase.length) return // 已与 finalBase 配对处理
    const childPath = `${path} > ${childTagOf(node)}[${index}]`
    events.push({ kind: 'tagAdded', path: childPath, tag: node.nodeType === 3 ? '#text' : describe(node as Element) })
  })
}

interface StageDiff {
  counts: SaveDiffCounts
  events: DiffEvent[]
}

/** 单阶段收集：两份正文 HTML → 事件与计数 */
function collectStage(baselineHtml: string, afterHtml: string): StageDiff {
  const baseDoc = new DOMParser().parseFromString(baselineHtml, 'text/html')
  const postDoc = new DOMParser().parseFromString(afterHtml, 'text/html')
  const events: DiffEvent[] = []
  walkPair(baseDoc.body, postDoc.body, 'body', events)
  const counts: SaveDiffCounts = {
    tagAdded: events.filter((e) => e.kind === 'tagAdded').length,
    tagRemoved: events.filter((e) => e.kind === 'tagRemoved').length,
    tagChanged: events.filter((e) => e.kind === 'tagChanged').length,
    attrAdded: events.filter((e) => e.kind === 'attrAdded').length,
    attrRemoved: events.filter((e) => e.kind === 'attrRemoved').length,
    attrChanged: events.filter((e) => e.kind === 'attrChanged').length,
    textChanged: events.filter((e) => e.kind === 'textChanged').length,
  }
  return { counts, events }
}

const totalOf = (c: SaveDiffCounts): number =>
  c.tagAdded + c.tagRemoved + c.tagChanged
  + c.attrAdded + c.attrRemoved + c.attrChanged + c.textChanged

const sumCounts = (a: SaveDiffCounts, b: SaveDiffCounts): SaveDiffCounts => ({
  tagAdded: a.tagAdded + b.tagAdded,
  tagRemoved: a.tagRemoved + b.tagRemoved,
  tagChanged: a.tagChanged + b.tagChanged,
  attrAdded: a.attrAdded + b.attrAdded,
  attrRemoved: a.attrRemoved + b.attrRemoved,
  attrChanged: a.attrChanged + b.attrChanged,
  textChanged: a.textChanged + b.textChanged,
})

/** 明细分节：有事件的类别才出节（标签/属性/文本，逐条带路径） */
function pushDetails(lines: string[], stage: StageDiff): void {
  const { counts, events } = stage
  const section = (title: string, count: number, rows: () => string[]): void => {
    if (count === 0) return
    lines.push(`### ${title}（${count}）`)
    lines.push('')
    for (const row of rows()) lines.push(`- ${row}`)
    lines.push('')
  }
  section('标签新增', counts.tagAdded, () =>
    events.filter((e) => e.kind === 'tagAdded').map(e => `\`<${(e as { tag: string }).tag}>\` @ ${(e as { path: string }).path}`))
  section('标签删除', counts.tagRemoved, () =>
    events.filter((e) => e.kind === 'tagRemoved').map(e => `\`<${(e as { tag: string }).tag}>\` @ ${(e as { path: string }).path}`))
  section('标签改变', counts.tagChanged, () =>
    events.filter((e) => e.kind === 'tagChanged').map(e => `\`${(e as { from: string }).from}\` → \`${(e as { to: string }).to}\` @ ${(e as { path: string }).path}`))
  section('属性新增', counts.attrAdded, () =>
    events.filter((e) => e.kind === 'attrAdded').map(e => `\`${(e as { name: string }).name}="${clip((e as { value: string }).value)}"\` @ ${(e as { path: string }).path}`))
  section('属性剥离', counts.attrRemoved, () =>
    events.filter((e) => e.kind === 'attrRemoved').map(e => `\`${(e as { name: string }).name}="${clip((e as { value: string }).value)}"\` @ ${(e as { path: string }).path}`))
  section('属性改值', counts.attrChanged, () =>
    events.filter((e) => e.kind === 'attrChanged').map(e => `\`${(e as { name: string }).name}\`：\`${clip((e as { from: string }).from)}\` → \`${clip((e as { to: string }).to)}\` @ ${(e as { path: string }).path}`))
  section('文本改动', counts.textChanged, () =>
    events.filter((e) => e.kind === 'textChanged').map(e => `\`${clip((e as { from: string }).from, 40)}\` → \`${clip((e as { to: string }).to, 40)}\` @ ${(e as { path: string }).path}`))
}

/** 主入口（单阶段）：「保存并 diff」按钮用——基线 = 保存前编辑器现态 */
export function diffHtmlToReport(baselineHtml: string, afterHtml: string): SaveDiffReport {
  const stage = collectStage(baselineHtml, afterHtml)
  const total = totalOf(stage.counts)
  const lines: string[] = []
  lines.push('# 微信保存改写报告')
  lines.push('')
  lines.push(`- 基线：保存前编辑器现态（${baselineHtml.length} 字符）`)
  lines.push(`- 对比：保存后编辑器现态（${afterHtml.length} 字符）`)
  lines.push(`- 结论：${total === 0 ? '保存前后内容一致——微信未改写，或改写未反映到编辑器现态' : `检测到 ${total} 处改写`}`)
  lines.push('')
  if (total === 0) {
    return { markdown: lines.join('\n'), counts: stage.counts }
  }
  lines.push('## 总览')
  lines.push('')
  lines.push('| 类别 | 数量 |')
  lines.push('| --- | --- |')
  lines.push(`| 标签新增 | ${stage.counts.tagAdded} |`)
  lines.push(`| 标签删除 | ${stage.counts.tagRemoved} |`)
  lines.push(`| 标签改变 | ${stage.counts.tagChanged} |`)
  lines.push(`| 属性新增 | ${stage.counts.attrAdded} |`)
  lines.push(`| 属性剥离 | ${stage.counts.attrRemoved} |`)
  lines.push(`| 属性改值 | ${stage.counts.attrChanged} |`)
  lines.push(`| 文本改动 | ${stage.counts.textChanged} |`)
  lines.push('')
  lines.push('## 明细')
  lines.push('')
  pushDetails(lines, stage)
  return { markdown: lines.join('\n'), counts: stage.counts }
}

/** 主入口（两阶段）：「导入并 diff」用——基线 = 粘贴的源码。导入期 =
 *  源码 → 导入后现态（set_content 输入管线的清洗，此前对「保存并 diff」
 *  不可见的盲区）；保存期 = 现态 → 保存后（保存管线清洗）。两段各自
 *  总览与明细，计数合并返回给反馈行。 */
export function twoStageDiffReport(sourceHtml: string, afterImportHtml: string, afterSaveHtml: string): SaveDiffReport {
  const importStage = collectStage(sourceHtml, afterImportHtml)
  const saveStage = collectStage(afterImportHtml, afterSaveHtml)
  const importTotal = totalOf(importStage.counts)
  const saveTotal = totalOf(saveStage.counts)
  const lines: string[] = []
  lines.push('# 微信导入 + 保存改写报告')
  lines.push('')
  lines.push(`- 导入源：手动粘贴的源码（${sourceHtml.length} 字符）`)
  lines.push(`- 导入后：编辑器现态（${afterImportHtml.length} 字符）`)
  lines.push(`- 保存后：编辑器现态（${afterSaveHtml.length} 字符）`)
  lines.push(`- 结论：导入期 ${importTotal} 处改写、保存期 ${saveTotal} 处改写`)
  lines.push('')
  lines.push('## 总览')
  lines.push('')
  lines.push('| 阶段 | 标签新增 | 标签删除 | 标签改变 | 属性新增 | 属性剥离 | 属性改值 | 文本改动 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |')
  const row = (name: string, c: SaveDiffCounts): string =>
    `| ${name} | ${c.tagAdded} | ${c.tagRemoved} | ${c.tagChanged} | ${c.attrAdded} | ${c.attrRemoved} | ${c.attrChanged} | ${c.textChanged} |`
  lines.push(row('导入期', importStage.counts))
  lines.push(row('保存期', saveStage.counts))
  lines.push('')
  lines.push('## 导入期明细（源码 → 编辑器现态）')
  lines.push('')
  if (importTotal === 0) lines.push('- 导入未改写内容', '')
  else pushDetails(lines, importStage)
  lines.push('## 保存期明细（现态 → 保存后）')
  lines.push('')
  if (saveTotal === 0) lines.push('- 保存未改写内容', '')
  else pushDetails(lines, saveStage)
  return { markdown: lines.join('\n'), counts: sumCounts(importStage.counts, saveStage.counts) }
}
