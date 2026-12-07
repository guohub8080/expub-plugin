/**
 * lib/weixin-mp/cover.ts —— 封面数学与探测（裁剪几何 / 组合图智能默认 /
 * 主世界探测通道 / 方图预览卡），由 entrypoints/weixin-mp.content.ts 与
 * panel/ 消费。
 *
 * 从原 wechat.content.ts 按功能拆出（2026-10-12）。两类职责：
 *
 * 1. 纯数学（无副作用，panel 快照与导入共用）：
 *    - normalizeCrop / applyCropBackground：微信归一化裁剪模型 [x1,y1,x2,y2]
 *      （0-1 相对原图）的校验与「与微信服务端 crop_multi 同款几何」的本地渲染
 *    - probeImageAspect / combinedCoverCrops：组合封面图（主图 2.35:1 + 次图
 *      1:1 横向合并，AR=3.35）智能默认——官方居中默认会裁到拼接缝，正确裁法
 *      是主图最左段、次图最右段（与 expubgo coverDefaultCrop 同源约定，
 *      契约按载荷陈述、与上游内容方案无关）
 *
 * 2. 方图预览卡（挂在编辑器「封面和摘要」组内，只读镜像编辑器实时状态）：
 *    三层降级探测 crop-hook 真图 → Vue 坐标还原 → 大图居中近似；徽标颜色
 *    标可信度（绿>蓝>琥珀）；协议见 @lib/messages 第 3 节。全程只读。
 *
 * 3. 主图（2.35:1）收纳态补刷：配置区收进侧栏后微信自己刷不到主图（2026-12-07
 *    用户实报「换封面后 1:1 刷新了、主图停旧图」），按草稿真值（CoverTruth）
 *    补渲染——仅收纳态、仅显示≠真值时介入，见 syncMainCoverFromTruth。
 */
import { isString, isNumber } from 'es-toolkit/predicate'
import { defaultTo, isArray } from 'es-toolkit/compat'
import {
  COVER_QUERY_EVENT,
  COVER_RESULT_EVENT,
  COVER_UPDATED_EVENT,
  type CoverProbe,
  type CoverQueryResult,
} from '@lib/messages'

// ── 裁剪数学（纯函数） ──

/** 校验 crop 值：长度 4、全数字、坐标落在 0-1 邻域 */
export function normalizeCrop(value: unknown): number[] | undefined {
  if (!isArray(value) || value.length !== 4) return void 0
  const nums = value.filter(isNumber)
  if (nums.length !== 4) return void 0
  return nums.every(n => n >= -0.001 && n <= 1.001) ? nums : void 0
}

/** 把「原图 + 归一化裁剪矩形」渲染进目标比例容器——与微信服务端 crop_multi
    同款几何：坐标是 0-1 占比，background-size 放大到 1/占比，位置把矩形
    左上角对到容器左上角。crop 缺失时按官方默认规则（居中裁剪）。 */
export function applyCropBackground(node: HTMLDivElement, url: string, crop?: number[]) {
  node.style.backgroundImage = `url("${url}")`
  if (crop && crop.length === 4) {
    // 已过 normalizeCrop 校验（长度 4、全数字）；缺省值仅安抚类型系统的
    // noUncheckedIndexedAccess，正常路径不会取到默认值
    const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = crop
    const wFrac = Math.min(Math.max(x2 - x1, 1e-4), 1)
    const hFrac = Math.min(Math.max(y2 - y1, 1e-4), 1)
    node.style.backgroundSize = `${100 / wFrac}% ${100 / hFrac}%`
    // 占比 ≥ 1（整轴全选）时分母为 0——位置钉在 0%
    const posX = wFrac >= 1 ? 0 : (x1 / (1 - wFrac)) * 100
    const posY = hFrac >= 1 ? 0 : (y1 / (1 - hFrac)) * 100
    node.style.backgroundPosition = `${posX}% ${posY}%`
  } else {
    node.style.backgroundSize = 'cover'
    node.style.backgroundPosition = 'center'
  }
}

// ── 组合封面图智能默认（与 expubgo ActionPanel 同源约定）──
// 契约按载荷陈述（与上游内容方案无关——frontmatter 只是 MDX 方案的实现
// 细节，别的方案没有它）：载荷可只带 cover.oriImgUrl 而缺裁剪坐标，也可只
// 带一半（picCrop_235_1 / picCrop_1_1 任一）。组合封面图（主图 2.35:1 +
// 次图 1:1 横向合并共用高度 → AR = 3.35）按官方居中默认裁会裁到两张图的
// 拼接缝——正确裁法是主图取最左段、次图取最右段（宽度比 2.35 : 1）。
// 上游（expubgo 裁剪编辑器）可能已落这套坐标，但没展开裁剪区的载荷不含
// 坐标直达本插件——所以插件侧要会自己算、缺哪个补哪个（已声明的尊重不
// 覆盖；±0.03 容差、mainFrac = 2.35/3.35，与 expubgo coverDefaultCrop
// 一字不差）。
const COVER_COMBINED_AR = 2.35 + 1

/** 探测原图宽高比（mmbiz 直链；防盗链由 DNR 规则兜底，页面上下文可加载） */
export function probeImageAspect(url: string, timeoutMs = 6000): Promise<number | null> {
  return new Promise((resolve) => {
    const img = new Image()
    let settled = false
    const finish = (v: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(v)
    }
    const timer = setTimeout(() => finish(null), timeoutMs)
    img.onload = () => finish(img.naturalWidth > 0 && img.naturalHeight > 0 ? img.naturalWidth / img.naturalHeight : null)
    img.onerror = () => finish(null)
    img.src = url
  })
}

/** 组合图（AR≈3.35）默认裁法：主图左段 [0, mainFrac]、次图右段 [mainFrac, 1]。
 *  非组合图返回 null（保持坐标缺失 = 微信官方居中默认，不显式发坐标） */
export function combinedCoverCrops(ar: number): {
  big: [number, number, number, number]
  small: [number, number, number, number]
} | null {
  if (Math.abs(ar - COVER_COMBINED_AR) >= 0.03) return null
  const mainFrac = 2.35 / COVER_COMBINED_AR
  return { big: [0, 0, mainFrac, 1], small: [mainFrac, 0, 1, 1] }
}

/** 从大图预览元素取 background-image URL（inline style 优先，computed 兜底） */
export function extractBgUrl(el: Element | null): string {
  const urlRe = /url\((['"]?)(.*?)\1\)/
  const inline = defaultTo(el?.getAttribute('style'), '')
  let m = inline.match(urlRe)
  if (m) return defaultTo(m[2], '')
  if (el) {
    m = getComputedStyle(el).backgroundImage.match(urlRe)
    if (m) return defaultTo(m[2], '')
  }
  return ''
}

// ── 主世界封面探测通道（CustomEvent 往返，协议见 @lib/messages 第 3 节） ──

let coverQuerySeq = 0

/** 向主世界桥接层发起封面探测（超时/无应答即探测失败） */
function queryCoverProbe(timeoutMs = 2000): Promise<CoverProbe> {
  return new Promise((resolve) => {
    const requestId = `expubgo-cover-${Date.now()}-${++coverQuerySeq}`
    let settled = false
    const finish = (result: CoverProbe) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      document.removeEventListener(COVER_RESULT_EVENT, onResult)
      resolve(result)
    }
    const onResult = (event: Event) => {
      let data: CoverQueryResult | undefined
      try { data = JSON.parse((event as CustomEvent<string>).detail) } catch { return }
      if (!data || data.requestId !== requestId) return
      finish({
        source: data.source,
        squareUrl: data.squareUrl,
        wideUrl: data.wideUrl,
        vueMatches: data.vueMatches,
        truth: data.truth,
      })
    }
    const timer = setTimeout(() => finish({ source: 'none' }), timeoutMs)
    document.addEventListener(COVER_RESULT_EVENT, onResult)
    try {
      document.dispatchEvent(new CustomEvent(COVER_QUERY_EVENT, { detail: JSON.stringify({ requestId }) }))
    } catch {
      finish({ source: 'none' })
    }
  })
}

const strOf = (obj: Record<string, unknown>, ...keys: string[]): string => {
  for (const key of keys) {
    const value = obj[key]
    if (isString(value) && value.length > 0) return value
  }
  return ''
}

/** 从 vue-state 探测结果里挑可用的渲染数据（优先级：已生成方图 URL >
    原图+坐标 > 原图 > 2.35 宽图） */
function pickVueCover(probe: CoverProbe): {
  url: string
  crop?: number[]
  kind: 'square-url' | 'origin-crop' | 'origin-center' | 'wide'
} | null {
  const matches = defaultTo(probe.vueMatches, [])
  for (const match of matches) {
    const square = strOf(match, 'cdn_1_1_url', 'cdn_1_1')
    if (square) return { url: square, kind: 'square-url' }
    const origin = strOf(match, 'oriImgUrl', 'cdn_url_back')
    const crop = normalizeCrop(match['picCrop_1_1'])
    if (origin && crop) return { url: origin, crop, kind: 'origin-crop' }
    if (origin) return { url: origin, kind: 'origin-center' }
    const wide = strOf(match, 'cdn_url', 'cdnUrl')
    if (wide) return { url: wide, kind: 'wide' }
  }
  return null
}

// ── 方图预览卡（编辑器实时状态的只读镜像） ──
// 三层数据（可信度递减）：crop-hook 捕获的微信真方图 URL → Vue 状态坐标/
// URL 本地还原 → 大图预览图（本身已是 2.35 裁剪版）居中近似。
// 仅头条图文（#js_cover_area 带 setting-group__cover_primary）注入——次要
// 图文微信自显方图；挂在「封面和摘要」组 content_main 紧后兄弟整行（塞在
// content_main 内部会被 flex 挤成一行）。

const SQUARE_PREVIEW_ID = 'expubgo-square-cover-preview'

interface SquarePreviewRefs {
  card: HTMLDivElement
  shot: HTMLDivElement
  badge: HTMLSpanElement
}

export interface SquareRender {
  url: string
  crop?: number[]
  label: string
  tone: 'green' | 'blue' | 'amber'
}

let squareRefs: SquarePreviewRefs | null = null

function createSquarePreviewCard(): SquarePreviewRefs {
  const card = document.createElement('div')
  card.id = SQUARE_PREVIEW_ID
  // all:unset 切断微信样式渗入（与侧栏面板同规约），再逐项写回需要的。
  // 垂直堆叠布局：标题行 → 方图独立一行 → 说明文字——方图绝不与文字
  // 挤一排；width:100% 保证在块级上下文里独占大图封面下方的整行
  card.style.cssText = `
    all:unset; display:flex; flex-direction:column; align-items:flex-start;
    box-sizing:border-box; width:100%;
    margin-top:12px; padding:12px; gap:8px;
    background:#fafafa; border:1px dashed #e0e0e0; border-radius:4px;
    font-family:-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    color:#333;
  `
  const titleRow = document.createElement('div')
  titleRow.style.cssText = `display:flex; align-items:center; gap:6px; flex-wrap:wrap;`
  const title = document.createElement('span')
  title.textContent = '方形封面预览（1:1）'
  title.style.cssText = `font-size:12px; font-weight:600; color:#333;`
  const badge = document.createElement('span')
  badge.style.cssText = `font-size:10px; line-height:1; padding:3px 7px; border-radius:999px; background:#e8f5e9; color:#07c160; white-space:nowrap;`
  const shot = document.createElement('div')
  shot.style.cssText = `width:120px; height:120px; flex-shrink:0; background:#eee no-repeat; border-radius:3px;`
  titleRow.appendChild(title)
  titleRow.appendChild(badge)
  card.appendChild(titleRow)
  card.appendChild(shot)
  return { card, shot, badge }
}

function renderSquarePreview(
  refs: SquarePreviewRefs,
  render: SquareRender,
) {
  applyCropBackground(refs.shot, render.url, render.crop)
  const tone = render.tone === 'green'
    ? { bg: '#e8f5e9', fg: '#07c160' }
    : render.tone === 'blue' ? { bg: '#e3f0fb', fg: '#1976D2' } : { bg: '#fdf3e3', fg: '#B26A00' }
  refs.badge.textContent = render.label
  refs.badge.style.background = tone.bg
  refs.badge.style.color = tone.fg
}

/** 确保预览卡挂载。位置（实测坑：content_main 是 flex 行容器，塞在它
    内部会被横向挤成一行）：**上移一层**挂在 #js_cover_description_area
    （「封面和摘要」组）下、.setting-group__content_main 的紧后兄弟——
    组内是正常块级流，width:100% 独占整行；微信重渲染冲掉时由 observer
    触发的 sync 兜底重挂 */
function ensureSquarePreviewMounted(): SquarePreviewRefs | null {
  const coverArea = document.querySelector('#js_cover_area')
  if (!coverArea) return null
  const group = coverArea.closest('#js_cover_description_area')
  const host = defaultTo(group, coverArea.parentElement)
  if (!host) return null
  if (squareRefs && document.getElementById(SQUARE_PREVIEW_ID)) return squareRefs
  document.getElementById(SQUARE_PREVIEW_ID)?.remove()
  squareRefs = createSquarePreviewCard()
  const contentMain = host.querySelector(':scope > .setting-group__content_main')
  if (contentMain) contentMain.after(squareRefs.card)
  else host.appendChild(squareRefs.card)
  return squareRefs
}

function removeSquarePreview() {
  document.getElementById(SQUARE_PREVIEW_ID)?.remove()
  squareRefs = null
}

/** 三层探测决策（crop-hook 真图 > vue-state 坐标/URL > 大图近似居中），
    返回渲染数据 */
async function computeSquareRender(bigUrl: string): Promise<SquareRender> {
  const probe = await queryCoverProbe()
  console.info('[ExPubPlugin][cover] 探测来源:', probe.source)
  // 1. 微信亲手生成的真方图（用户本会话在裁剪弹窗确认过）
  if (probe.source === 'crop-hook' && isString(probe.squareUrl) && probe.squareUrl.length > 0) {
    return { url: probe.squareUrl, label: '微信生成方图', tone: 'green' }
  }
  // 2. Vue 状态：方图 URL / 坐标还原 / 原图居中 / 宽图近似。2026-12-07 起这层
  //    由草稿真值供数（page-bridge readEditorCoverTruth）——草稿里就存着服务端
  //    切好的真方图 cdn_1_1_url；此前探测够不着，页面加载后一直落到第 3 层近似
  const picked = pickVueCover(probe)
  if (picked) {
    if (picked.kind === 'square-url') return { url: picked.url, label: '微信方图（草稿数据）', tone: 'green' }
    if (picked.kind === 'origin-crop') return { url: picked.url, crop: picked.crop, label: '按 1:1 裁剪坐标还原', tone: 'blue' }
    if (picked.kind === 'origin-center') return { url: picked.url, label: '原图居中裁剪（默认规则）', tone: 'blue' }
    return { url: picked.url, label: '近似（2.35 图居中）', tone: 'amber' }
  }
  // 3. 降级：大图预览图（本身已是 2.35 裁剪版）居中裁剪近似
  return { url: bigUrl, label: '近似（2.35 图居中）', tone: 'amber' }
}

export async function syncSquarePreview() {
  try {
    const coverArea = document.querySelector('#js_cover_area')
    // 编辑器内嵌方图卡：仅头条图文模式注入（次要图文微信自显方图），
    // 且要求已设封面（大图预览有 URL）。侧栏面板的封面快照与此无关
    //（快照只随 storage 的 pendingInject 变化，见 panel.ts refreshStatus）
    if (!coverArea || !coverArea.classList.contains('setting-group__cover_primary')) {
      removeSquarePreview()
      return
    }
    const bigUrl = extractBgUrl(coverArea.querySelector('.js_cover_preview_new'))
    if (!bigUrl) {
      removeSquarePreview()
      return
    }
    const refs = ensureSquarePreviewMounted()
    if (!refs) return
    renderSquarePreview(refs, await computeSquareRender(bigUrl))
  } catch (err) {
    console.warn('[ExPubPlugin][cover]', err)
    removeSquarePreview()
  }
}

// 封面区内部变化（选图/换图/样式刷新）→ 去抖 400ms 重新探测渲染。
// 注意预览卡插在 #js_cover_area **外部**（其后兄弟），自家增删不会触发
// 这只 observer，无自激励循环；body 级 mountObserver 负责封面区本身
// 出现/被重建时重新挂监听（见入口启动段）。
let squareSyncTimer: ReturnType<typeof setTimeout> | 0 = 0
const squareObserver = new MutationObserver(() => {
  clearTimeout(squareSyncTimer)
  squareSyncTimer = setTimeout(() => void syncSquarePreview(), 400)
})
let squareWatchTarget: Element | null = null

export function watchSquarePreview() {
  const area = document.querySelector('#js_cover_area')
  if (!area || squareWatchTarget === area) return
  squareWatchTarget = area
  squareObserver.disconnect()
  squareObserver.observe(area, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] })
  void syncSquarePreview()
}

/** crop-hook 捕到新裁剪时主世界主动广播（COVER_UPDATED_EVENT）→ 补一次
    同步：弥补「裁剪响应晚于大图 DOM 变化」的竞态（否则预览停在旧方图）。
    由入口在启动时调用一次。 */
export function initCoverUpdatedListener() {
  document.addEventListener(COVER_UPDATED_EVENT, () => {
    clearTimeout(squareSyncTimer)
    squareSyncTimer = setTimeout(() => void syncSquarePreview(), 300)
  })
  // 主图补刷轮询（500ms，与 reconcileConfigRail 同节拍）：微信落数据后不一定
  // 会动 DOM（收纳态下它的作用域查询落空），光靠 DOM observer 收不到信号，只能
  // 定时对账。未收纳时 syncMainCoverFromTruth 在发任何事件前就返回，开销可忽略
  setInterval(() => void syncMainCoverFromTruth(), 500)
}

// ── 主图（2.35:1）收纳态补刷（2026-12-07） ──
// 症状（用户实报）：配置区收纳进侧栏后换封面，1:1 预览刷新了、微信自己的主图
// 停在旧图。实测机理：微信的 coverChange 在裁剪接口响应后跑，写数据 + 刷 DOM
// 是同一个函数——数据写进了**文章控制器的模型**（ctrl.data，左侧卡片缩略图随之
// 更新），刷 DOM 却用初始化时缓存的 #js_appmsg_editor.find(".js_cover_preview_new")
// ——对账赶在响应前把配置区搬回了侧栏，那几行静默落空。
// 两道防线：
//   ① 根因修复 = createSidePanel 的「封面流程在途闸门」：裁剪请求在途期间把
//      配置区钉在原生位，让微信自己的 coverChange 完整跑完（首选）
//   ② 本函数 = 兜底：万一还有流程漏网（不经过裁剪接口的 coverChange），收纳态
//      下「屏幕显示 ≠ 模型真值」时按真值把图补对——只补主图这一张，微信在
//      coverChange 里做的其它 DOM 收尾它管不了，所以不能替代 ①
// 纪律：
//   · 仅收纳态介入——原生位是微信自己的地盘，它刷不刷都不插手
//   · 仅「屏幕显示 ≠ 真值」才补刷——微信自己刷对了就一行不写
//   · 失步须连续两拍都在才动手：防微信「先刷 DOM 后落数据」的乐观更新窗口里
//     我们把新图倒回旧图
//   · 真值 cdn_url 是服务端裁好的 2.35 成品——cover 铺满即可，不套坐标
// 仅头条图文（setting-group__cover_primary，与方图预览同范围）。
// ⚠ 真值必须读活模型：2026-12-07 第一版读的是 Vue 初始化快照（换封面后不变），
//   拿它当真值会把新图倒回旧图——活模型位置见 page-bridge readEditorCoverTruth。
const CONFIG_RAIL_ID = 'expubgo-config-rail'
const MAIN_COVER_SEL = '#js_cover_area.setting-group__cover_primary .js_cover_preview_new'

/** 图片 URL 的身份段（mmbiz 路径倒数第二段）。比整条 URL 稳：微信显示时换域名
 *  （mmbiz.qlogo.cn → mmbiz.qpic.cn）、还可能换尺寸变体（/0? /640?），都不改它 */
function imageKeyOf(url: string): string {
  try {
    const segs = new URL(url.replace(/&amp;/g, '&')).pathname.split('/').filter((s) => s !== '')
    return segs.length >= 2 ? defaultTo(segs[segs.length - 2], '') : ''
  } catch {
    // 空串 / data:URI 之外的怪形态解析不了——整串当身份
    return url
  }
}

/** 上一拍到失步时的真值身份（两拍确认用）；空串 = 上一拍同步 */
let mainCoverMismatchKey = ''

/** 收纳态下主图与草稿真值失步时按真值补刷。返回是否写了 DOM */
export async function syncMainCoverFromTruth(): Promise<boolean> {
  try {
    const node = document.querySelector<HTMLDivElement>(MAIN_COVER_SEL)
    if (!node || node.closest('#' + CONFIG_RAIL_ID) == null) {
      mainCoverMismatchKey = ''
      return false
    }
    const truth = (await queryCoverProbe()).truth
    if (!truth) {
      mainCoverMismatchKey = ''
      return false
    }
    const mainUrl = truth.cdn235Url !== '' ? truth.cdn235Url : truth.cdnUrl
    if (mainUrl === '') {
      mainCoverMismatchKey = ''
      return false
    }
    const shownKey = imageKeyOf(extractBgUrl(node))
    // 两个成品字段任一对上即算同步（cdn_235_1_url 与 cdn_url 通常同图）
    if (shownKey === imageKeyOf(mainUrl) || shownKey === imageKeyOf(truth.cdnUrl)) {
      mainCoverMismatchKey = ''
      return false
    }
    const mismatchKey = imageKeyOf(mainUrl)
    if (mismatchKey !== mainCoverMismatchKey) {
      // 第一拍到失步：先记账，下一拍还在才动手
      mainCoverMismatchKey = mismatchKey
      return false
    }
    mainCoverMismatchKey = ''
    applyCropBackground(node, mainUrl)
    console.info('[ExPubPlugin][cover] 主图与草稿真值失步，已按真值补刷')
    return true
  } catch (err) {
    console.warn('[ExPubPlugin][cover] 主图补刷异常', err)
    return false
  }
}
