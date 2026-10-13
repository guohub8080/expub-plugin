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

/** 对齐上下文：两侧已被配对消费的节点（移动检测只看未认领的候选，
 *  防止把已对账的节点再匹配给幻影） */
interface AlignCtx {
  claimedBase: Set<ChildNode>
  claimedPost: Set<ChildNode>
  /** 两文档根（body）——跨容器移动检测的全文档兜底池 */
  baseRoot: Element
  postRoot: Element
  /** 仅序列化格式变化的 style 改值计数（声明等价，不计事件，报告脚注） */
  formatOnly: number
}

/** 元素全部后代（元素 + 文本），移动检测的候选池 */
function descendantsOf(el: Element): ChildNode[] {
  const out: ChildNode[] = []
  const walk = (node: Node): void => {
    for (const child of node.childNodes) {
      out.push(child)
      if (child.nodeType === 1) walk(child)
    }
  }
  walk(el)
  return out
}

/** 在候选里找「同一个节点」：签名完全一致，或同标签 + 非空全文一致
 *  （微信移动元素常顺带改属性——签名对不上，文本兜底） */
function findMovedMatch(node: ChildNode, candidates: ChildNode[], claimed: Set<ChildNode>): ChildNode | null {
  const isText = node.nodeType === 3
  const nodeSig = subtreeSig(node)
  const nodeText = isText ? normText((node as Text).data) : normText((node as Element).textContent ?? '')
  for (const cand of candidates) {
    if (claimed.has(cand)) continue
    if (cand.nodeType !== node.nodeType) continue
    if (isText) {
      if (nodeText !== '' && normText((cand as Text).data) === nodeText) return cand
      continue
    }
    const el = node as Element
    const c = cand as Element
    if (c.tagName !== el.tagName) continue
    if (subtreeSig(c) === nodeSig) return c
    if (nodeText !== '' && normText(c.textContent ?? '') === nodeText) return c
    // 无文本元素（img/svg 等）退化为仅同标签：属性在移动途中被改写时签名
    // 必失配、文本兜底又不存在（2026-10-13 实测：img 被包进 span 且加了一
    // 串属性 → 幻影删除）
    if (nodeText === '') return c
  }
  return null
}

/** 递归对比一对节点（标签相同才下钻），差异写入 events */
function walkPair(baseNode: ChildNode, postNode: ChildNode, path: string, events: DiffEvent[], ctx: AlignCtx): void {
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
    else if (afterValue !== value) {
      // style 声明等价（只是空格/分号重排）不算改写——计入脚注不进明细
      //（实测复杂载荷 9 条格式化噪音占掉一半事件数，2026-10-13）
      if (name === 'style' && styleDeltaSummary(value, afterValue) === '仅序列化格式变化') {
        ctx.formatOnly += 1
      } else {
        events.push({ kind: 'attrChanged', path, name, from: value, to: afterValue })
      }
    }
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
  for (const [bi, pj] of exactPairs) {
    const b = baseKids[bi]
    const q = postKids[pj]
    if (b != null) ctx.claimedBase.add(b)
    if (q != null) ctx.claimedPost.add(q)
  }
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
    ctx.claimedBase.add(baseItem.node)
    ctx.claimedPost.add(postItem.node)
    walkPair(baseItem.node, postItem.node, `${path} > ${childTagOf(baseItem.node)}[${baseItem.index}]`, events, ctx)
  }
  const finalBase = restBase.filter((e, i) => !pairedBase.has(i) && !ctx.claimedBase.has(e.node))
  const finalPost = restPost.filter((e, i) => !pairedPost.has(i) && !ctx.claimedPost.has(e.node))
  finalBase.forEach(({ node, index }, k) => {
    const childPath = `${path} > ${childTagOf(node)}[${index}]`
    // 元素残留先做移动检测（本子树 → 全文档两级——跨容器拎挪如嵌套列表被
    // 提出_li_；找到则配对下钻，顺带拿到移动途中的属性改写）。文本不做
    // 移动检测：文本留在原地被包一层是微信常态，位置配对（#text → span
    // 标签改变）才是正确语义
    if (node.nodeType === 1) {
      let moved = findMovedMatch(node, descendantsOf(post), ctx.claimedPost)
      if (moved == null && post !== ctx.postRoot) {
        moved = findMovedMatch(node, descendantsOf(ctx.postRoot), ctx.claimedPost)
      }
      if (moved != null) {
        ctx.claimedPost.add(moved)
        walkPair(node, moved, childPath, events, ctx)
        return
      }
    }
    const partner = finalPost[k]
    if (partner == null) {
      events.push({ kind: 'tagRemoved', path: childPath, tag: node.nodeType === 3 ? '#text' : describe(node as Element) })
      return
    }
    ctx.claimedBase.add(node)
    ctx.claimedPost.add(partner.node)
    walkPair(node, partner.node, childPath, events, ctx)
  })
  finalPost.forEach(({ node, index }) => {
    // 只处理未被位置配对、也未被（任何层级的）移动检测认领的节点
    if (ctx.claimedPost.has(node)) return
    const childPath = `${path} > ${childTagOf(node)}[${index}]`
    if (node.nodeType === 1) {
      let moved = findMovedMatch(node, descendantsOf(base), ctx.claimedBase)
      if (moved == null && base !== ctx.baseRoot) {
        moved = findMovedMatch(node, descendantsOf(ctx.baseRoot), ctx.claimedBase)
      }
      if (moved != null) {
        ctx.claimedBase.add(moved)
        walkPair(moved, node, childPath, events, ctx)
        return
      }
    }
    events.push({ kind: 'tagAdded', path: childPath, tag: node.nodeType === 3 ? '#text' : describe(node as Element) })
  })
}

interface StageDiff {
  counts: SaveDiffCounts
  events: DiffEvent[]
  /** 仅格式化的 style 差异数（脚注用） */
  formatOnly: number
}

/** 单阶段收集：两份正文 HTML → 事件与计数 */
function collectStage(baselineHtml: string, afterHtml: string): StageDiff {
  const baseDoc = new DOMParser().parseFromString(baselineHtml, 'text/html')
  const postDoc = new DOMParser().parseFromString(afterHtml, 'text/html')
  const events: DiffEvent[] = []
  const ctx: AlignCtx = {
    claimedBase: new Set(),
    claimedPost: new Set(),
    baseRoot: baseDoc.body,
    postRoot: postDoc.body,
    formatOnly: 0,
  }
  walkPair(baseDoc.body, postDoc.body, 'body', events, ctx)
  const counts: SaveDiffCounts = {
    tagAdded: events.filter((e) => e.kind === 'tagAdded').length,
    tagRemoved: events.filter((e) => e.kind === 'tagRemoved').length,
    tagChanged: events.filter((e) => e.kind === 'tagChanged').length,
    attrAdded: events.filter((e) => e.kind === 'attrAdded').length,
    attrRemoved: events.filter((e) => e.kind === 'attrRemoved').length,
    attrChanged: events.filter((e) => e.kind === 'attrChanged').length,
    textChanged: events.filter((e) => e.kind === 'textChanged').length,
  }
  return { counts, events, formatOnly: ctx.formatOnly }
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

/** style 属性的声明级差异摘要：+ 新增 / − 剥离 / prop: old → new；
 *  声明完全一致仅序列化格式不同时标「仅格式化」——整串对比被截断后根本
 *  看不出改了什么（2026-10-13 复杂载荷实测） */
function styleDeltaSummary(before: string, after: string): string {
  const parse = (v: string): Map<string, string> => {
    const map = new Map<string, string>()
    for (const decl of v.split(';')) {
      const d = decl.trim()
      const colon = d.indexOf(':')
      if (colon <= 0) continue
      map.set(d.slice(0, colon).trim().toLowerCase(), d.slice(colon + 1).trim())
    }
    return map
  }
  const b = parse(before)
  const a = parse(after)
  const parts: string[] = []
  for (const [k, v] of b) {
    const afterV = a.get(k)
    if (afterV == null) parts.push(`−${k}:${v}`)
    else if (afterV !== v) parts.push(`${k}: ${v} → ${afterV}`)
  }
  for (const [k, v] of a) {
    if (!b.has(k)) parts.push(`+${k}:${v}`)
  }
  if (parts.length === 0) return '仅序列化格式变化'
  return clip(parts.join('；'), 100)
}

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
    events.filter((e) => e.kind === 'attrChanged').map((e) => {
      const { name, from, to, path } = e as { name: string; from: string; to: string; path: string }
      const detail = name === 'style'
        ? `\`${styleDeltaSummary(from, to)}\``
        : `\`${clip(from)}\` → \`${clip(to)}\``
      return `\`${name}\`：${detail} @ ${path}`
    }))
  section('文本改动', counts.textChanged, () =>
    events.filter((e) => e.kind === 'textChanged').map(e => `\`${clip((e as { from: string }).from, 40)}\` → \`${clip((e as { to: string }).to, 40)}\` @ ${(e as { path: string }).path}`))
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
  const stageNote = (stage: StageDiff): string =>
    stage.formatOnly > 0 ? `\n> 注：另有 ${stage.formatOnly} 处 style 仅序列化格式变化（声明等价），未计入明细。\n` : ''
  lines.push('## 导入期明细（源码 → 编辑器现态）')
  lines.push(stageNote(importStage))
  if (importTotal === 0) lines.push('- 导入未改写内容', '')
  else pushDetails(lines, importStage)
  lines.push('## 保存期明细（现态 → 保存后）')
  lines.push(stageNote(saveStage))
  if (saveTotal === 0) lines.push('- 保存未改写内容', '')
  else pushDetails(lines, saveStage)
  return { markdown: lines.join('\n'), counts: sumCounts(importStage.counts, saveStage.counts) }
}
