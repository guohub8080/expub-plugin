/**
 * lib/wechat/save-diff.ts —— 「导入并 diff」的纯逻辑：保存前（基线）与
 * 保存后两份正文 HTML 的 DOM 级对比 + Markdown 报告生成。由
 * entrypoints/wechat.content.ts 消费（保存触发与剪贴板在入口，编辑器
 * 原语在 editor.ts）。
 *
 * 这是独立功能：回答「微信的导入/保存管线改写了我什么」——剥离/新增/
 * 改值的属性、新增/删除/改变的标签、文本改动，逐条带路径 + **定位上下文**
 * （事件所在位置的文字片段；新增/删除还带「插在谁和谁之间」），产出可复制
 * 的 Markdown 报告。
 *
 * 对比原则（对齐「先压成单行再比」的意图，但更稳）：
 * - 字符串层面完全不比——DOM 级对比天然免疫格式化 / 空白 / 属性顺序差异
 * - 纯空白文本节点整体忽略（换行缩进只是序列化噪音）
 * - 子节点**两级 LCS** 对齐：一级子树签名（outerHTML）锚——配上的整块跳过
 *   （防增删误判）；二级标签锚——同标签的属性/深层改写配对下钻（纯精确
 *   锚在顶层无相同子树时会整排错位成假 tagChanged，实测）
 * - **移动/包裹检测**：元素残留先本子树后全文档找未认领的同签名/同文本/
 *   （无文本元素）同标签节点配对下钻——微信爱把元素挪进 span/section、
 *   把嵌套列表拎出 li，直接记删除是幻影（实测 a 被包进 span「两次死亡」、
 *   img 被包且属性被改、嵌套 ol 被拎出）；文本不做移动检测——原地被包是
 *   常态，位置配对（#text → span）才是正确语义；真删除仍如实报
 * - 属性按名对比：剥离 / 新增 / 改值三类；style 改值走**声明级 diff**
 *   （−color:red；+margin:0），声明等价的纯格式化只计脚注不进明细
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

interface DiffEvent {
  kind: 'tagAdded' | 'tagRemoved' | 'tagChanged' | 'attrAdded' | 'attrRemoved' | 'attrChanged' | 'textChanged'
  path: string
  /** 标签类事件的标签描述 */
  tag?: string
  from?: string
  to?: string
  /** 属性类事件的属性名/属性值 */
  name?: string
  value?: string
  /** 定位锚：事件节点的文字内容（或上下文里的第一段有信息量文字）；
 *  locKind='text' 表示这是纯文本节点自己的短内容（如实标注「文本节点」，
 *  裸一个「上」字太抽象——2026-10-13 用户定则） */
  loc?: string
  locKind?: 'text'
  /** 新增/删除的相邻兄弟：「p ↔ h2」/「开头 ↔ section」——插在哪，一目了然 */
  between?: string
  /** 节点 HTML 片段（新增/删除给节点本体；标签改变给前后两段）——直接
   *  看到微信把它改成了什么样（2026-10-13「更详细」需求） */
  html?: string
  htmlFrom?: string
  htmlTo?: string
}

interface StageDiff {
  counts: SaveDiffCounts
  events: DiffEvent[]
  /** 仅格式化的 style 差异数（脚注用） */
  formatOnly: number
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

/** 报告里的值截断（超长样式串 / 长文本只给头尾） */
const clip = (value: string, max = 120): string =>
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
 *  属性签名就变——标签锚让同标签的属性/深层改写照样配对下钻 */
function alignKey(node: ChildNode): string {
  if (node.nodeType === 3) return `#text:${normText((node as Text).data)}`
  return (node as Element).tagName.toLowerCase()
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
 *  （微信移动元素常顺带改属性——签名对不上，文本兜底）；无文本元素
 *  （img/svg 形状/空壳包装）按属性重合度评分（≥1 才配）——裸同标签
 *  兜底实测会连环毒化（2026-10-13 SVG 载荷：空壳 g 抓走提取组） */
function attrOverlapScore(a: Element, b: Element): number {
  let score = 0
  for (const name of a.getAttributeNames()) {
    if (b.getAttribute(name) === a.getAttribute(name)) score += 1
  }
  return score
}

function findMovedMatch(node: ChildNode, candidates: ChildNode[], claimed: Set<ChildNode>): ChildNode | null {
  const isText = node.nodeType === 3
  const nodeSig = subtreeSig(node)
  const nodeText = isText ? normText((node as Text).data) : normText((node as Element).textContent ?? '')
  let best: ChildNode | null = null
  let bestScore = 0
  for (const cand of candidates) {
    if (claimed.has(cand)) continue
    if (cand.nodeType !== node.nodeType) continue
    if (isText) {
      if (nodeText !== '' && normText((cand as Text).data) === nodeText) return cand
      continue
    }
    const el = node as Element
    const c = cand as Element
    // 标签比较统一小写化：被拎出 svg 的节点经 HTML 解析会变成大写未知元素
    //（SVG 内 tagName 小写保留，HTML 外 RECT/G 大写——裸比较恒不等，
    // 移动检测全体失灵，2026-10-13 SVG 提取载荷插桩实锤）
    if (c.tagName.toLowerCase() !== el.tagName.toLowerCase()) continue
    if (subtreeSig(c) === nodeSig) return c
    if (nodeText !== '' && normText(c.textContent ?? '') === nodeText) return cand
    // 无文本元素（img/svg 形状/空壳包装）：按属性重合度评分配最高分且
    // ≥1 的候选——几何属性（x/y/width/height）天然区分形状。裸同标签
    // 兜底会连环毒化（实测：t37 空壳 inner g 配走 t38 提取组 → g38 配
    // 不上报删+增、t37 rect 错位出幻影 width/height/fill 改值）
    if (nodeText === '') {
      const score = attrOverlapScore(el, c)
      if (score > bestScore) {
        best = c
        bestScore = score
      }
    }
  }
  return best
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

/** style 属性的声明级差异摘要：+ 新增 / − 剥离 / prop: old → new；
 *  声明完全一致仅序列化格式不同时标「仅格式化」——整串对比被截断后根本
 *  看不出改了什么（实测） */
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
  return clip(parts.join('；'), 160)
}

/** 递归对比一对节点（标签相同才下钻），差异写入 events。textCtx = 上方
 *  最近的直接文字片段（事件的「文字」定位上下文） */
function walkPair(baseNode: ChildNode, postNode: ChildNode, path: string, events: DiffEvent[], ctx: AlignCtx, textCtx: string): void {
  const baseIsText = baseNode.nodeType === 3
  const postIsText = postNode.nodeType === 3
  if (baseIsText || postIsText) {
    if (baseIsText && postIsText) {
      const from = normText((baseNode as Text).data)
      const to = normText((postNode as Text).data)
      if (from !== to) events.push({ kind: 'textChanged', path, from, to, loc: textCtx })
    } else {
      // 元素 ↔ 文本互换：按「标签改变」记（附前后片段）
      const from = baseIsText ? '#text' : describe(baseNode as Element)
      const to = postIsText ? '#text' : describe(postNode as Element)
      events.push({
        kind: 'tagChanged',
        path,
        from,
        to,
        loc: textCtx,
        htmlFrom: baseIsText ? `#text:${clip(normText((baseNode as Text).data), 60)}` : clip((baseNode as Element).outerHTML, 120),
        htmlTo: postIsText ? `#text:${clip(normText((postNode as Text).data), 60)}` : clip((postNode as Element).outerHTML, 120),
      })
    }
    return
  }
  const base = baseNode as Element
  const post = postNode as Element
  // 同上：svg 内外的大小写差异（rect vs RECT）不该算标签改变
  if (base.tagName.toLowerCase() !== post.tagName.toLowerCase()) {
    events.push({
      kind: 'tagChanged',
      path,
      from: describe(base),
      to: describe(post),
      loc: textCtx,
      htmlFrom: clip(base.outerHTML, 120),
      htmlTo: clip(post.outerHTML, 120),
    })
    return
  }
  // 本级事件的定位文字：优先本元素自己的直接文字（属性改在 p 上，「第二段」
  // 就是 p 的字——比父级传下来的更准），空则沿用上级
  const ownTextOf = (el: Element): string => {
    const parts: string[] = []
    for (const n of el.childNodes) {
      if (n.nodeType === 3) {
        const t = normText((n as Text).data)
        if (t !== '') parts.push(t)
      }
    }
    return parts.join(' ')
  }
  // 事件锚只认节点自己的直接文字——没有就不写，绝不拿后代/别处文字冒充
  // 「内容」（实测：无文字的标记节点被继承全文第一段文字，内容「m01 未
  // 闭合rect」驴唇不对马嘴，2026-10-13 用户实锤）
  const ownLoc = ownTextOf(base) || ownTextOf(post)
  const evLocIsTextNode = ownLoc !== '' && ownLoc.length < 4
  const evLoc = ownLoc !== '' ? clip(ownLoc, 40) : ''
  // 属性对比（按名）：剥离 / 改值 / 新增
  const baseAttrs = new Map<string, string>()
  for (const name of base.getAttributeNames()) baseAttrs.set(name, defaultTo(base.getAttribute(name), ''))
  const postAttrs = new Map<string, string>()
  for (const name of post.getAttributeNames()) postAttrs.set(name, defaultTo(post.getAttribute(name), ''))
  for (const [name, value] of baseAttrs) {
    const afterValue = postAttrs.get(name)
    if (afterValue == null) events.push({ kind: 'attrRemoved', path, name, value, loc: evLoc, ...(evLocIsTextNode ? { locKind: 'text' as const } : {}) })
    else if (afterValue !== value) {
      // style 声明等价（只是空格/分号重排）不算改写——计入脚注不进明细
      //（实测复杂载荷格式化噪音占掉一半事件数）
      if (name === 'style' && styleDeltaSummary(value, afterValue) === '仅序列化格式变化') {
        ctx.formatOnly += 1
      } else {
        events.push({ kind: 'attrChanged', path, name, from: value, to: afterValue, loc: evLoc, ...(evLocIsTextNode ? { locKind: 'text' as const } : {}) })
      }
    }
  }
  for (const [name, value] of postAttrs) {
    if (!baseAttrs.has(name)) events.push({ kind: 'attrAdded', path, name, value, loc: evLoc, ...(evLocIsTextNode ? { locKind: 'text' as const } : {}) })
  }
  // 下钻事件的定位文字 = 本级 evLoc
  const childCtx = evLoc
  // 子节点对齐（两级）：一级 = 子树签名（outerHTML）LCS——配上的完全相同，
  // 整块跳过；二级 = 剩余项按标签 LCS 配对下钻对比（配对 ≠ 相同，必须比）；
  // 二级剩余按序互配（标签不同记「标签改变」），元素残留先做移动检测（本
  // 子树 → 全文档），多余记增删。文本差异由文本节点配对精确产出（元素层
  // 不汇总对比，避免重复计费）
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
    walkPair(baseItem.node, postItem.node, `${path}>${childTagOf(baseItem.node)}[${baseItem.index}]`, events, ctx, childCtx)
  }
  const finalBase = restBase.filter((e, i) => !pairedBase.has(i) && !ctx.claimedBase.has(e.node))
  const finalPost = restPost.filter((e, i) => !pairedPost.has(i) && !ctx.claimedPost.has(e.node))
  // 增删的相邻兄弟描述：「p ↔ h2」/「开头 ↔ h2」/「p ↔ 末尾」——直接回答
  // 「插到哪了/从哪删的」（用户反馈：新增不知道加到了哪里）
  // 位置 token（伪代码语法）：pos=only / pos=first / pos=last /
  // pos=between(a,b)——邻居引用带索引与文字片段，可对上骨架地图
  const siblingTok = (node: ChildNode, idx: number): string => {
    if (node.nodeType === 3) return `#text[${idx}]("${clip(normText((node as Text).data), 14)}")`
    const el = node as Element
    const tag = el.tagName.toLowerCase()
    const text = clip(normText(el.textContent ?? ''), 14)
    return text !== '' ? `${tag}[${idx}]("${text}")` : `${tag}[${idx}]`
  }
  const betweenOf = (kids: ChildNode[], index: number): string => {
    const prev = index > 0 ? kids[index - 1] : null
    const next = index < kids.length - 1 ? kids[index + 1] : null
    if (prev == null && next == null) return 'pos=only'
    if (prev == null) return `pos=first(before=${siblingTok(next as ChildNode, index + 1)})`
    if (next == null) return `pos=last(after=${siblingTok(prev, index - 1)})`
    return `pos=between(${siblingTok(prev, index - 1)}, ${siblingTok(next as ChildNode, index + 1)})`
  }
  finalBase.forEach(({ node, index }, k) => {
    const childPath = `${path}>${childTagOf(node)}[${index}]`
    // 元素残留先做移动检测（本子树 → 全文档两级——跨容器拎挪如嵌套列表被
    // 提出 li；找到则配对下钻，顺带拿到移动途中的属性改写）。文本不做
    // 移动检测：文本留在原地被包一层是微信常态，位置配对（#text → span
    // 标签改变）才是正确语义
    if (node.nodeType === 1) {
      let moved = findMovedMatch(node, descendantsOf(post), ctx.claimedPost)
      if (moved == null && post !== ctx.postRoot) {
        moved = findMovedMatch(node, descendantsOf(ctx.postRoot), ctx.claimedPost)
      }
      if (moved != null) {
        ctx.claimedPost.add(moved)
        walkPair(node, moved, childPath, events, ctx, childCtx)
        return
      }
    }
    const partner = finalPost[k]
    if (partner == null) {
      // 被删节点的定位文字用它自己的内容（em 里的「孤行」比父级上下文准）
      const nodeLoc = node.nodeType === 3 ? normText((node as Text).data) : ownTextOf(node as Element)
      events.push({
        kind: 'tagRemoved',
        path: childPath,
        tag: node.nodeType === 3 ? '#text' : describe(node as Element),
        between: betweenOf(baseKids, index),
        loc: clip(nodeLoc, 40),
        html: node.nodeType === 3 ? `#text:${clip(nodeLoc, 60)}` : clip((node as Element).outerHTML, 160),
      })
      return
    }
    ctx.claimedBase.add(node)
    ctx.claimedPost.add(partner.node)
    walkPair(node, partner.node, childPath, events, ctx, childCtx)
  })
  finalPost.forEach(({ node, index }) => {
    // 只处理未被位置配对、也未被（任何层级的）移动检测认领的节点
    if (ctx.claimedPost.has(node)) return
    const childPath = `${path}>${childTagOf(node)}[${index}]`
    if (node.nodeType === 1) {
      let moved = findMovedMatch(node, descendantsOf(base), ctx.claimedBase)
      if (moved == null && base !== ctx.baseRoot) {
        moved = findMovedMatch(node, descendantsOf(ctx.baseRoot), ctx.claimedBase)
      }
      if (moved != null) {
        ctx.claimedBase.add(moved)
        walkPair(moved, node, childPath, events, ctx, childCtx)
        return
      }
    }
    const nodeLoc = node.nodeType === 3 ? normText((node as Text).data) : ownTextOf(node as Element)
    events.push({
      kind: 'tagAdded',
      path: childPath,
      tag: node.nodeType === 3 ? '#text' : describe(node as Element),
      between: betweenOf(postKids, index),
      loc: clip(nodeLoc, 40),
      html: node.nodeType === 3 ? `#text:${clip(nodeLoc, 60)}` : clip((node as Element).outerHTML, 160),
    })
  })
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
  walkPair(baseDoc.body, postDoc.body, 'body', events, ctx, '')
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

/** 事件行的定位后缀：所在文字 + 增删的邻居（回答「改到哪了 / 插在哪」） */
/** 事件行公共 token：pos（位置）+ near（自身文字，只认节点直接文字） */
const locTokens = (e: DiffEvent): string => {
  const parts: string[] = []
  if (e.between != null && e.between !== '') parts.push(e.between)
  if (e.loc != null && e.loc !== '') {
    parts.push(e.locKind === 'text' ? `near=#text("${clip(e.loc, 40)}")` : `near="${clip(e.loc, 40)}"`)
  }
  return parts.length > 0 ? ` ${parts.join(' ')}` : ''
}

/** 明细分节：有事件的类别才出节（标签/属性/文本，逐条带路径与定位） */
function pushDetails(lines: string[], stage: StageDiff): void {
  const { counts, events } = stage
  // 事件行带序号（有序列表）——AI / 人引用「第 N 条事件」，渲染也不再是
  // 一排单调的点（2026-10-13）
  const section = (title: string, count: number, rows: () => string[]): void => {
    if (count === 0) return
    lines.push(`### ${title}（${count}）`)
    lines.push('')
    rows().forEach((row, idx) => lines.push(`${idx + 1}. ${row}`))
    lines.push('')
  }
  // 事件行统一伪代码语法：OP TARGET @ path [pos=…] [near=…] [html=/from=/to=]
  section('+tag 标签新增', counts.tagAdded, () =>
    events.filter((e) => e.kind === 'tagAdded').map(e => `+tag \`<${defaultTo(e.tag, '?')}>\` @ ${e.path}${locTokens(e)} html=\`${defaultTo(e.html, '')}\``))
  section('-tag 标签删除', counts.tagRemoved, () =>
    events.filter((e) => e.kind === 'tagRemoved').map(e => `-tag \`<${defaultTo(e.tag, '?')}>\` @ ${e.path}${locTokens(e)} html=\`${defaultTo(e.html, '')}\``))
  section('tag→ 标签改变', counts.tagChanged, () =>
    events.filter((e) => e.kind === 'tagChanged').map(e => `tag \`${defaultTo(e.from, '?')}\`→\`${defaultTo(e.to, '?')}\` @ ${e.path}${locTokens(e)} from=\`${defaultTo(e.htmlFrom, '')}\` to=\`${defaultTo(e.htmlTo, '')}\``))
  section('+attr 属性新增', counts.attrAdded, () =>
    events.filter((e) => e.kind === 'attrAdded').map(e => `+attr \`${defaultTo(e.name, '?')}="${clip(defaultTo(e.value, ''))}"\` @ ${e.path}${locTokens(e)}`))
  section('-attr 属性剥离', counts.attrRemoved, () =>
    events.filter((e) => e.kind === 'attrRemoved').map(e => `-attr \`${defaultTo(e.name, '?')}="${clip(defaultTo(e.value, ''))}"\` @ ${e.path}${locTokens(e)}`))
  section('attr→ 属性改值', counts.attrChanged, () =>
    events.filter((e) => e.kind === 'attrChanged').map((e) => {
      const name = defaultTo(e.name, '?')
      const from = defaultTo(e.from, '')
      const to = defaultTo(e.to, '')
      return name === 'style'
        ? `attr \`style\`: \`${styleDeltaSummary(from, to)}\` @ ${e.path}${locTokens(e)}`
        : `attr \`${name}\`: \`${clip(from)}\`→\`${clip(to)}\` @ ${e.path}${locTokens(e)}`
    }))
  section('text→ 文本改动', counts.textChanged, () =>
    events.filter((e) => e.kind === 'textChanged').map(e => `text \`${clip(defaultTo(e.from, ''), 80)}\`→\`${clip(defaultTo(e.to, ''), 80)}\` @ ${e.path}${locTokens(e)}`))
}

/** 文档骨架（定位地图）：顶层节点的标签 / 子标签统计 / 直接文字片段，
 *  两层概览——AI 读报告时先建立整篇文章的结构坐标系。不设截断上限：
 *  骨架是导航图，砍一半只会制造困惑；报告驮着完整原文都不嫌大（首版
 *  12 个上限 + 省略号统计两版先后被用户质疑，2026-10-13 终版全列） */
function skeletonLines(html: string): string[] {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const directText = (el: Element): string => {
    const parts: string[] = []
    for (const n of el.childNodes) {
      if (n.nodeType === 3) {
        const t = normText((n as Text).data)
        if (t !== '') parts.push(t)
      }
    }
    return parts.join(' ')
  }
  const lines: string[] = []
  const kids = comparableKids(doc.body)
  kids.forEach((node, i) => {
    if (node.nodeType === 3) {
      lines.push(`- #text[${i}] text="${clip(normText((node as Text).data), 16)}"`)
      return
    }
    const el = node as Element
    const counts = new Map<string, number>()
    for (const n of comparableKids(el)) {
      if (n.nodeType === 1) {
        const t = (n as Element).tagName.toLowerCase()
        counts.set(t, defaultTo(counts.get(t), 0) + 1)
      }
    }
    const childSummary = [...counts.entries()].map(([t, c]) => `${t}×${c}`).slice(0, 8).join(' ')
    const text = clip(directText(el), 16)
    lines.push(`- ${el.tagName.toLowerCase()}[${i}]${text !== '' ? ` text="${text}"` : ''}${childSummary !== '' ? ` children=(${childSummary})` : ''}`)
  })
  return lines
}

const elementCountOf = (html: string): number =>
  new DOMParser().parseFromString(html, 'text/html').querySelectorAll('*').length

/** 主入口（两阶段）：「导入并保存」必做产出——基线 = 粘贴的源码。导入期 =
 *  源码 → 导入后现态（set_content 输入管线的清洗）；保存期 = 现态 → 保
 *  存后（保存管线清洗）。两段各自总览与明细，计数合并返回给反馈行。 */
export function twoStageDiffReport(sourceHtml: string, afterImportHtml: string, afterSaveHtml: string | null, flowNotes: string[] = []): SaveDiffReport {
  const importStage = collectStage(sourceHtml, afterImportHtml)
  const saveStage = afterSaveHtml != null ? collectStage(afterImportHtml, afterSaveHtml) : { counts: sumCounts({ tagAdded: 0, tagRemoved: 0, tagChanged: 0, attrAdded: 0, attrRemoved: 0, attrChanged: 0, textChanged: 0 }, { tagAdded: 0, tagRemoved: 0, tagChanged: 0, attrAdded: 0, attrRemoved: 0, attrChanged: 0, textChanged: 0 }), events: [], formatOnly: 0 }
  const importTotal = totalOf(importStage.counts)
  const saveTotal = totalOf(saveStage.counts)
  // 金丝雀（2026-10-13 用户建议）：保存后与导入后逐字节相同 + 文档含
  // id → 疑似保存未执行——真保存必剥 id 是多轮实测铁律，此组合下保存期
  // 零改写几乎必是空转（保存根本没跑/没生效），自动作废标注防污染结论；
  // 文档无 id 时相同属正常（没有可靠标记物，不误报）
  const saveSuspect = afterSaveHtml != null
    && afterSaveHtml === afterImportHtml
    && /\sid="[^"]*"/.test(afterImportHtml)
  const lines: string[] = []
  lines.push('# 微信导入 + 保存改写报告')
  lines.push('')
  // 自带语法定义：报告自描述——任何 AI 无需外部文档即可精确解析（精确
  // 表达定则：每个 token 是有确定语义的断言；值要么精确要么显式截断且
  // 完整值可从附码回收，全程零模糊量词）
  const legendLines = [
    '> ## 报告说明',
    '>',
    '> 本报告记录一段 HTML 经微信编辑器导入并保存后的全部改写。改写按发生时机分为两个阶段：导入期指内容写入编辑器的过程，保存期指点击「保存为草稿」之后的过程。每个阶段先给出总览计数，再逐条列出改写事件。',
    '>',
    '> 每条事件占一行，由固定顺序的字段组成：序号、操作、目标、路径，以及若干可选的定位与证据字段。各字段含义如下。',
    '>',
    '> **操作** 说明这一条改写的性质：',
    '> - `+tag` 与 `-tag`：新增或删除了元素',
    '> - `tag A→B`：元素由 A 标签改写为 B 标签',
    '> - `+attr` 与 `-attr`：新增或剥离了属性',
    '> - `attr→`：属性值被改写',
    '> - `text→`：文字内容被改写',
    '>',
    '> **路径** 以 `@` 引导，是改写发生位置的树坐标，自左向右从根到目标节点，如 `body>p[3]>#text[0]` 表示正文第四个段落的第一段文字。方括号内的数字是同级排序，从 0 起。坐标可以在文末「附：完整代码」中按同样的顺序数出，从而定位到原始代码。',
    '>',
    '> **pos** 仅出现在新增与删除事件中，描述位置：`pos=last(after=g[5]("t01 rect"))` 表示该节点位于 g[5] 之后、父元素的末尾，括号内附有相邻节点的文字以便辨认。',
    '>',
    '> **near** 是被改写节点自身的文字内容，用于识别该节点是什么。',
    '>',
    '> **html、from、to** 是改写前后的 HTML 片段：新增与删除事件提供 html，标签改变事件提供改写前的 from 与改写后的 to。片段过长时以省略号截断，完整原文见文末「附：完整代码」。',
    '>',
    '> 报告开头的 meta 各行是两份文档的规模统计，「流程记录」一节是本次导入的执行过程。全部数值均为精确计数。',
  ]
  for (const l of legendLines) lines.push(l)
  lines.push('')
  lines.push(`- meta: source chars=${sourceHtml.length} nodes=${elementCountOf(sourceHtml)}`)
  lines.push(`- meta: after_import chars=${afterImportHtml.length} nodes=${elementCountOf(afterImportHtml)}`)
  if (afterSaveHtml != null) lines.push(`- meta: after_save chars=${afterSaveHtml.length} nodes=${elementCountOf(afterSaveHtml)}`)
  lines.push(`- meta: changes import=${importTotal} save=${saveTotal}${saveSuspect ? ' warn=save_suspect_not_executed evidence="afterSave==afterImport && id_present" msg="保存期结论作废"' : ''}`)
  // 流程记录：写入路线/接口拒绝/保存触发结果/各步报错——失败也留案底
  //（保存未发生时 afterSaveHtml=null：导入期照比，保存期缺省并注明）
  if (flowNotes.length > 0) {
    lines.push('')
    lines.push('## 流程记录')
    lines.push('')
    for (const n of flowNotes) lines.push(`- ${n}`)
  }
  lines.push('')
  // 骨架地图：读明细前先建立结构坐标系（事件路径的 section[0]/p[1] 有据可查）
  lines.push('## 骨架（定位地图）')
  lines.push('')
  lines.push('### 导入源骨架')
  lines.push('')
  for (const l of skeletonLines(sourceHtml)) lines.push(l)
  lines.push('')
  if (afterSaveHtml != null) {
    lines.push('### 保存后骨架')
    lines.push('')
    for (const l of skeletonLines(afterSaveHtml)) lines.push(l)
  }
  lines.push('')
  // 总览文字版：token 化但不用表格——窄卡渲染 + 纯文本剪贴板里 markdown
  // 表格都不可读（2026-10-13 用户定则：改为文字说明）
  const overviewLine = (name: string, c: SaveDiffCounts): string => {
    const parts: string[] = []
    if (c.tagAdded > 0) parts.push(`标签新增 ${c.tagAdded}`)
    if (c.tagRemoved > 0) parts.push(`标签删除 ${c.tagRemoved}`)
    if (c.tagChanged > 0) parts.push(`标签改变 ${c.tagChanged}`)
    if (c.attrAdded > 0) parts.push(`属性新增 ${c.attrAdded}`)
    if (c.attrRemoved > 0) parts.push(`属性剥离 ${c.attrRemoved}`)
    if (c.attrChanged > 0) parts.push(`属性改值 ${c.attrChanged}`)
    if (c.textChanged > 0) parts.push(`文本改动 ${c.textChanged}`)
    return `- ${name}：${parts.length > 0 ? parts.join('，') : '无改写'}`
  }
  lines.push('## 总览')
  lines.push('')
  lines.push(overviewLine('导入期', importStage.counts))
  if (afterSaveHtml != null) lines.push(overviewLine('保存期', saveStage.counts))
  lines.push('')
  const stageNote = (stage: StageDiff): string =>
    stage.formatOnly > 0 ? `\n> note: format_only_style=${stage.formatOnly}（声明等价，未计入明细）\n` : ''
  lines.push('## 导入期明细（源码 → 编辑器现态）')
  lines.push(stageNote(importStage))
  if (importTotal === 0) lines.push('- result=import_no_changes', '')
  else pushDetails(lines, importStage)
  if (afterSaveHtml == null) {
    lines.push('## 保存期明细（现态 → 保存后）')
    lines.push('')
    lines.push('- **保存未发生——保存期对比缺省（见流程记录）**', '')
  } else {
    lines.push('## 保存期明细（现态 → 保存后）')
    lines.push(stageNote(saveStage))
    if (saveSuspect) lines.push('- warn=save_suspect_not_executed evidence="afterSave==afterImport && id_present" msg="真保存必剥 id——本轮保存期结论作废"', '')
    else if (saveTotal === 0) lines.push('- result=save_no_changes', '')
    else pushDetails(lines, saveStage)
  }
  // 附完整代码：AI 拿报告即可对照定位（事件路径/文字锚在原文里有据可查）。
  // 两段即可（2026-10-13 用户定则：进去的 + 出来的）：保存期改写几乎全为
  // 属性级、结构不变，「导入后」树与「保存后」结构一致，中段附码冗余——
  // diff 计算仍用三份快照（内存里），只是不再附中段原文
  lines.push('## 附：完整代码（AI 对照定位用）')
  lines.push('')
  lines.push('> 路径坐标系：导入期事件基于「导入源」树；保存期事件基于「导入后」树——该树未附码，但保存期改写几乎全为属性级（结构不变），在「保存后」附码上走索引即可定位；仅当保存期出现结构性增删时索引会轻微偏移。')
  lines.push('')
  lines.push('### 导入源（你粘贴的原文）')
  lines.push('')
  lines.push('```html')
  lines.push(sourceHtml)
  lines.push('```')
  lines.push('')
  if (afterSaveHtml != null) {
    lines.push('### 保存后（微信改写结果）')
    lines.push('')
    lines.push('```html')
    lines.push(afterSaveHtml)
    lines.push('```')
  }
  return { markdown: lines.join('\n'), counts: sumCounts(importStage.counts, saveStage.counts) }
}
