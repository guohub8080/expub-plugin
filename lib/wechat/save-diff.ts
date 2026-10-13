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

/** 子树签名：文本 = 归一后内容；元素 = outerHTML（同一棵子树序列化一致） */
function subtreeSig(node: ChildNode): string {
  if (node.nodeType === 3) return `#text:${normText((node as Text).data)}`
  return (node as Element).outerHTML
}

/** 经典 LCS 配对（按子树签名相等），O(n·m)——每层子节点数有限，够用 */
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
  // 子节点：LCS 对齐跳过相同子树，残留按序配对递归，多余记增删——文本
  // 差异由文本节点配对精确产出（元素层不再汇总对比，避免重复计费）
  const baseKids = comparableKids(base)
  const postKids = comparableKids(post)
  const baseSigs = baseKids.map(subtreeSig)
  const postSigs = postKids.map(subtreeSig)
  const pairs = lcsPairs(baseSigs, postSigs)
  const matchedBase = new Set(pairs.map(([bi]) => bi))
  const matchedPost = new Set(pairs.map(([, pj]) => pj))
  const restBase: Array<{ index: number; node: ChildNode }> = []
  baseKids.forEach((node, index) => { if (!matchedBase.has(index)) restBase.push({ index, node }) })
  const restPost: Array<{ index: number; node: ChildNode }> = []
  postKids.forEach((node, index) => { if (!matchedPost.has(index)) restPost.push({ index, node }) })
  const childTagOf = (node: ChildNode): string =>
    node.nodeType === 3 ? '#text' : (node as Element).tagName.toLowerCase()
  restBase.forEach(({ node, index }, k) => {
    const childPath = `${path} > ${childTagOf(node)}[${index}]`
    const partner = restPost[k]
    if (partner == null) {
      events.push({ kind: 'tagRemoved', path: childPath, tag: node.nodeType === 3 ? '#text' : describe(node as Element) })
      return
    }
    walkPair(node, partner.node, childPath, events)
  })
  restPost.forEach(({ node, index }, k) => {
    if (k < restBase.length) return // 已与 restBase 配对处理
    const childPath = `${path} > ${childTagOf(node)}[${index}]`
    events.push({ kind: 'tagAdded', path: childPath, tag: node.nodeType === 3 ? '#text' : describe(node as Element) })
  })
}

/** 主入口：两份正文 HTML → Markdown 报告 + 分类计数 */
export function diffHtmlToReport(baselineHtml: string, afterHtml: string): SaveDiffReport {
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
  const total = counts.tagAdded + counts.tagRemoved + counts.tagChanged
    + counts.attrAdded + counts.attrRemoved + counts.attrChanged + counts.textChanged
  const lines: string[] = []
  lines.push('# 微信保存改写报告')
  lines.push('')
  lines.push(`- 基线：保存前编辑器现态（${baselineHtml.length} 字符）`)
  lines.push(`- 对比：保存后编辑器现态（${afterHtml.length} 字符）`)
  lines.push(`- 结论：${total === 0 ? '保存前后内容一致——微信未改写，或改写未反映到编辑器现态' : `检测到 ${total} 处改写`}`)
  lines.push('')
  if (total === 0) {
    return { markdown: lines.join('\n'), counts }
  }
  lines.push('## 总览')
  lines.push('')
  lines.push('| 类别 | 数量 |')
  lines.push('| --- | --- |')
  lines.push(`| 标签新增 | ${counts.tagAdded} |`)
  lines.push(`| 标签删除 | ${counts.tagRemoved} |`)
  lines.push(`| 标签改变 | ${counts.tagChanged} |`)
  lines.push(`| 属性新增 | ${counts.attrAdded} |`)
  lines.push(`| 属性剥离 | ${counts.attrRemoved} |`)
  lines.push(`| 属性改值 | ${counts.attrChanged} |`)
  lines.push(`| 文本改动 | ${counts.textChanged} |`)
  lines.push('')
  const section = (title: string, count: number, rows: () => string[]): void => {
    if (count === 0) return
    lines.push(`## ${title}（${count}）`)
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
  return { markdown: lines.join('\n'), counts }
}
