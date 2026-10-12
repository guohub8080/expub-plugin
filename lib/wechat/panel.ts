/**
 * lib/wechat/panel.ts —— 侧栏面板「微信草稿箱」的 UI（创建 / 反馈 / 快照
 * 刷新），由 entrypoints/wechat.content.ts 消费。
 *
 * 从 wechat.content.ts 按功能拆出（2026-10-12）：本模块只管「面板长什么样、
 * 怎么随 pendingInject 刷新」，动作逻辑（导入/清空/获取源码）在入口，
 * 编辑器交互在 editor.ts，封面数学在 cover.ts。
 *
 * 面板结构（间距栅格 10px 基准）：
 *   头部行（左 logo+「微信草稿箱」，右「清空」=清空暂存区 ≠「清空编辑器」，
 *   仅在有暂存时显示；下缘灰色分界线贯穿整卡——负 margin 抵掉面板 padding）
 *   → 封面行（pendingInject 在 expubgo 发送那一刻定格：大图 2.35:1 flex:1 +
 *   小图 1:1 等高并排——calc((100%-10px)/3.35) 算术保证；无封面=居中灰字）
 *   → 标题/副标题（两行省略，标题→副标题收紧 5px 成组）
 *   → 按钮行（左 =「更多 ▾」下拉——次级动作全部收编：获取源码 / 清空
 *     编辑器 / 手动导入；菜单项点击即收、点面板外收起；一键导入靠右）
 *   → 手动粘贴区（「更多 → 手动导入」展开的折叠框：textarea + 导入按钮；
 *     与暂存通道互补——暂存 = expubgo 发来的完整四件套，手动 = 任意来源
 *     只进正文）
 *   → 操作反馈区（setFeedback 自管：有文案 10px、清空连 margin 归零——
 *   否则空反馈区留 margin 与面板 padding 叠成双倍底距）
 *
 * 全内联样式自绘（all:unset 切断微信样式渗入），不复用微信任何 class；
 * 宽度由入口挂载时对齐侧栏原生卡片（实测坑：unset 后块级默认占满容器宽
 * 会戳出侧栏）。
 */
import { browser } from 'wxt/browser'
import { isNotNil } from 'es-toolkit/predicate'
import {
  STORAGE_KEY_PENDING,
  type PendingInject,
} from '@lib/messages'
import {
  applyCropBackground,
  combinedCoverCrops,
  normalizeCrop,
  probeImageAspect,
} from '@lib/wechat/cover'

export const EXPUB_PANEL_ID = 'expubgo-side-panel'

export interface PanelRefs {
  panel: HTMLDivElement
  status: HTMLDivElement
  snapshotText: HTMLDivElement
  titleText: HTMLDivElement
  subtitleText: HTMLDivElement
  btn: HTMLButtonElement
  btnClear: HTMLButtonElement
  btnGetSource: HTMLButtonElement
  btnClearPending: HTMLButtonElement
  /** 「更多 ▾」下拉开关（次级动作：获取源码 / 清空编辑器 / 手动导入） */
  btnMore: HTMLButtonElement
  moreMenu: HTMLDivElement
  /** 「手动导入」= 展开粘贴框的开关（动作在入口：toggle manualBox） */
  btnManual: HTMLButtonElement
  /** 折叠粘贴框本体（display:none 默认，按钮切换） */
  manualBox: HTMLDivElement
  manualInput: HTMLTextAreaElement
  btnManualGo: HTMLButtonElement
  bigShot: HTMLDivElement
  smallShot: HTMLDivElement
  bigEmpty: HTMLSpanElement
  smallEmpty: HTMLSpanElement
}

/** 面板 refs 单例（storage 变化、动作流程、挂载逻辑共享同一实例） */
let panelRefs: PanelRefs | null = null

/** 「更多」下拉的外点收起监听（document 级，单例管理——面板被微信重渲染
 *  移除再挂载时 createSidePanel 会重跑，先摘旧监听再挂新的，不泄漏） */
let outsideCloseHandler: ((e: MouseEvent) => void) | null = null
function armOutsideClose(wrap: HTMLElement, menu: HTMLElement) {
  if (isNotNil(outsideCloseHandler)) document.removeEventListener('click', outsideCloseHandler)
  outsideCloseHandler = (e) => {
    // 只在菜单开着且点击落在 moreWrap 之外时收起（wrap 内的点击由
    // 开关/条目自己的逻辑处理，避免「点开瞬间又被收起」的竞态）
    if (menu.style.display !== 'none' && !(e.target instanceof Node && wrap.contains(e.target))) {
      menu.style.display = 'none'
    }
  }
  document.addEventListener('click', outsideCloseHandler)
}

export function getPanelRefs(): PanelRefs | null {
  return panelRefs
}

export function setPanelRefs(refs: PanelRefs | null) {
  panelRefs = refs
}

export function createSidePanel(): PanelRefs {
  const panel = document.createElement('div')
  panel.id = EXPUB_PANEL_ID
  // 先 all:unset 切断微信全局样式渗入，再逐项写自己的样式
  //（硬编码，不依赖微信任何 class）
  panel.style.all = 'unset'
  panel.style.display = 'block'
  panel.style.boxSizing = 'border-box'
  panel.style.margin = '12px 0 0'
  panel.style.background = '#fff'
  panel.style.border = '1px solid #e7e7eb'
  panel.style.borderRadius = '4px'
  panel.style.padding = '10px'
  panel.style.fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
  panel.style.fontSize = '12px'
  panel.style.color = '#333'

  // 头部行：左 = 图标 + 微信草稿箱；右 = 「清空」= 清空暂存区（≠ 操作列
  // 里的「清空编辑器」——前者只抹 pendingInject，编辑器内容不动）。
  // 头部与正文以灰色分界线隔开
  const header = document.createElement('div')
  header.style.cssText = `display:flex;align-items:center;gap:6px;font-weight:600;font-size:13px;color:#333;margin:0 -10px 10px;padding:0 10px 10px;border-bottom:1px solid #e7e7eb;`
  header.innerHTML = `
    <svg width="16" height="16" viewBox="0 0 595.3 596.1" xmlns="http://www.w3.org/2000/svg" style="flex-shrink:0;">
      <path fill="#fff" d="M297.6,20.3L51.6,162.3v284.1l246,142,246-142V162.3L297.6,20.3Z"/>
      <path fill="#1976D2" d="M106.3,225.4v189.4l164,94.7v-189.4l-164-94.7ZM243,51.8l54.7-31.6,246,142v31.6l-218.7,126.3v189.4s164-94.7,164-94.7v-63.1l-109.3,63.1v-63.1l164-94.7v189.4s-246,142-246,142L51.6,446.4V162.3l27.3-15.8,218.7,126.3,164-94.7L243,51.8Z"/>
      <polygon fill="#4DD0E1" points="79 146.5 297.6 20.3 297.6 272.8 79 146.5"/>
    </svg>
    <span>微信草稿箱</span>
  `
  const btnClearPending = document.createElement('button')
  btnClearPending.type = 'button'
  btnClearPending.textContent = '清空'
  btnClearPending.title = '清空暂存区（编辑器内容不动）'
  btnClearPending.style.cssText = `
    margin-left:auto;border:none;background:none;padding:3px 8px;
    font-size:11px;color:#999;font-weight:400;font-family:inherit;
    line-height:1;cursor:pointer;border-radius:4px;transition:color .2s;
  `
  btnClearPending.onmouseenter = () => { btnClearPending.style.color = '#fa5151' }
  btnClearPending.onmouseleave = () => { btnClearPending.style.color = '#999' }
  header.appendChild(btnClearPending)

  // 操作反馈区（导入/清空结果文案，由各操作流程自管，refreshStatus 不碰）。
  // 放在面板底部：反馈出现时不挤压上方的快照（标题/副标题/封面）
  const status = document.createElement('div')
  status.style.cssText = `color:#1976D2;font-size:12px;line-height:1.6;margin-top:0;min-height:0;word-break:break-all;`
  setFeedback(status, '')

  // 快照文字区：标题 + 副标题（pendingInject 定格，与封面快照同语义；
  // 各最多两行省略，无暂存时整块隐藏）
  const mkClampText = (fontSize: number, color: string, weight: number) => {
    const el = document.createElement('div')
    el.style.cssText = `display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;font-size:${fontSize}px;line-height:1.5;color:${color};font-weight:${weight};word-break:break-all;`
    return el
  }
  const snapshotText = document.createElement('div')
  snapshotText.style.cssText = `flex-direction:column;margin-bottom:10px;display:none;`
  const titleText = mkClampText(13, '#333', 600)
  const subtitleText = mkClampText(11, '#999', 400)
  subtitleText.style.marginTop = '5px'

  // 封面快照（零文字标注）：大图 2.35:1 + 小图 1:1 等高并排。等高由算术
  // 保证（见文件头）；无封面 = 居中灰字「无封面」占位
  const mkShot = (extra: string) => {
    const el = document.createElement('div')
    el.style.cssText = `display:flex;align-items:center;justify-content:center;${extra}background:#f2f2f2 no-repeat;border-radius:3px;border:1px solid #eee;`
    const empty = document.createElement('span')
    empty.style.cssText = `font-size:11px;color:#bbb;`
    empty.textContent = '无封面'
    el.appendChild(empty)
    return { el, empty }
  }
  const big = mkShot(`flex:1;min-width:0;aspect-ratio:2.35/1;`)
  const bigShot = big.el
  const bigEmpty = big.empty
  const small = mkShot(`flex-shrink:0;width:calc((100% - 10px)/3.35);aspect-ratio:1/1;`)
  const smallShot = small.el
  const smallEmpty = small.empty

  const mkSecondaryBtn = (text: string) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = text
    b.style.cssText = `
      display:inline-flex;align-items:center;justify-content:center;
      flex-shrink:0;height:34px;padding:0 14px;
      border:1px solid #dcdcdc;border-radius:4px;
      background:#fff;color:#666;font-size:13px;font-weight:500;
      cursor:pointer;font-family:inherit;line-height:1;
      transition:border-color .2s,color .2s;
    `
    b.onmouseenter = () => { b.style.borderColor = '#07c160'; b.style.color = '#07c160' }
    b.onmouseleave = () => { b.style.borderColor = '#dcdcdc'; b.style.color = '#666' }
    return b
  }
  // 菜单项样式（「更多」下拉里的动作条目）：全宽左对齐、透明底，
  // hover 微信绿——与外层二级按钮的 hover 语言一致
  const mkMenuItem = (text: string) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = text
    b.style.cssText = `
      display:flex;align-items:center;width:100%;
      padding:8px 10px;border:none;border-radius:4px;
      background:none;color:#333;font-size:12px;font-weight:400;
      cursor:pointer;font-family:inherit;line-height:1.4;text-align:left;
      transition:background .15s,color .15s;
    `
    b.onmouseenter = () => { b.style.background = '#f5f5f5'; b.style.color = '#07c160' }
    b.onmouseleave = () => { b.style.background = 'none'; b.style.color = '#333' }
    return b
  }
  const btnClear = mkMenuItem('清空编辑器')
  // 获取源码 = 反向通道（定位见 AGENTS.md：验证微信保存后会不会改写 DOM 的
  // 检验器）：刻意无视暂存与导入历史，只读编辑器现态
  const btnGetSource = mkMenuItem('获取源码')
  btnGetSource.title = '复制编辑器当前全部 HTML 到剪贴板（无视暂存，只读编辑器现态）'
  // 手动导入 = 粘贴通道：不经暂存，任意来源（另存文件 / CSS 烘焙产物 / 手写）
  // 的 HTML 直接写正文——展开下方 manualBox，动作在入口
  const btnManual = mkMenuItem('手动导入')
  btnManual.title = '展开粘贴框：手动粘贴 HTML 写入正文（不经草稿箱暂存）'

  // 「更多 ▾」下拉：三个次级动作收进菜单，按钮行只剩 更多 + 一键导入
  //（四个平铺按钮在窄卡里 wrap 成两行，视觉一坨——2026-10-12 收编）。
  // moreWrap = 定位锚（relative），菜单 absolute 挂其下
  const moreWrap = document.createElement('div')
  moreWrap.style.cssText = `position:relative;display:inline-flex;`
  const btnMore = mkSecondaryBtn('更多')
  const chevron = document.createElement('span')
  chevron.textContent = '▾'
  chevron.style.cssText = `margin-left:4px;font-size:10px;color:#999;transition:transform .2s;`
  btnMore.appendChild(chevron)
  const moreMenu = document.createElement('div')
  moreMenu.style.cssText = `
    display:none;position:absolute;top:calc(100% + 6px);left:0;
    min-width:132px;padding:4px;flex-direction:column;
    background:#fff;border:1px solid #dcdcdc;border-radius:4px;
    box-shadow:0 4px 14px rgba(0,0,0,.13);z-index:30;
  `
  const menuDivider = document.createElement('div')
  menuDivider.style.cssText = `height:1px;background:#eee;margin:3px 6px;`
  moreMenu.appendChild(btnGetSource)
  moreMenu.appendChild(btnClear)
  moreMenu.appendChild(menuDivider)
  moreMenu.appendChild(btnManual)
  moreWrap.appendChild(btnMore)
  moreWrap.appendChild(moreMenu)
  // 开关 + 箭头转向；点菜单内任意条目即收（委托——条目 onclick 由入口赋值，
  // 两不干扰）
  btnMore.onclick = () => {
    const open = moreMenu.style.display !== 'none'
    moreMenu.style.display = open ? 'none' : 'flex'
    chevron.style.transform = open ? '' : 'rotate(180deg)'
  }
  moreMenu.addEventListener('click', () => {
    moreMenu.style.display = 'none'
    chevron.style.transform = ''
  })
  armOutsideClose(moreWrap, moreMenu)

  const btn = document.createElement('button')
  btn.type = 'button'
  btn.textContent = '一键导入'
  btn.style.cssText = `
    display:inline-flex;align-items:center;justify-content:center;
    flex-shrink:0;height:34px;padding:0 18px;
    border:none;border-radius:4px;
    background:#e7e7eb;color:#aaa;font-size:13px;font-weight:500;
    cursor:not-allowed;font-family:inherit;line-height:1;
    transition:background .2s;
  `
  btn.disabled = true
  btn.onmouseenter = () => { if (!btn.disabled) btn.style.background = '#06ad56' }
  btn.onmouseleave = () => { if (!btn.disabled) btn.style.background = '#07c160' }

  // 手动粘贴区（默认折叠）：textarea + 提示/导入行。与暂存通道互补——
  // 粘贴只进正文（标题/摘要/封面是微信独立字段，仍走一键导入）
  const manualBox = document.createElement('div')
  manualBox.style.cssText = `display:none;margin-top:10px;flex-direction:column;gap:8px;`
  const manualInput = document.createElement('textarea')
  manualInput.style.cssText = `
    width:100%;box-sizing:border-box;height:120px;resize:vertical;
    border:1px solid #dcdcdc;border-radius:4px;padding:8px;
    font-family:ui-monospace,SFMono-Regular,Consolas,Menlo,monospace;
    font-size:11px;line-height:1.5;color:#333;outline:none;
    transition:border-color .2s;background:#fff;
  `
  manualInput.placeholder = '粘贴正文 HTML（整份 HTML 文件也可以，自动取 <body>）'
  manualInput.onfocus = () => { manualInput.style.borderColor = '#07c160' }
  manualInput.onblur = () => { manualInput.style.borderColor = '#dcdcdc' }
  const manualRow = document.createElement('div')
  manualRow.style.cssText = `display:flex;align-items:center;gap:8px;`
  const manualHint = document.createElement('span')
  manualHint.style.cssText = `flex:1;font-size:11px;color:#999;line-height:1.4;`
  manualHint.textContent = '只填正文；标题 / 摘要 / 封面走「一键导入」'
  const btnManualGo = document.createElement('button')
  btnManualGo.type = 'button'
  btnManualGo.textContent = '导入'
  btnManualGo.style.cssText = `
    flex-shrink:0;height:28px;padding:0 14px;
    border:none;border-radius:4px;
    background:#07c160;color:#fff;font-size:12px;font-weight:500;
    cursor:pointer;font-family:inherit;line-height:1;
    transition:background .2s;
  `
  btnManualGo.onmouseenter = () => { btnManualGo.style.background = '#06ad56' }
  btnManualGo.onmouseleave = () => { btnManualGo.style.background = '#07c160' }
  manualRow.appendChild(manualHint)
  manualRow.appendChild(btnManualGo)
  manualBox.appendChild(manualInput)
  manualBox.appendChild(manualRow)

  // 正文装配：封面行 → 标题/副标题 → 按钮行 → 手动粘贴区 → 操作反馈
  const coverRow = document.createElement('div')
  coverRow.style.cssText = `display:flex;gap:10px;align-items:stretch;margin-bottom:10px;`
  coverRow.appendChild(bigShot)
  coverRow.appendChild(smallShot)

  snapshotText.appendChild(titleText)
  snapshotText.appendChild(subtitleText)

  const buttonRow = document.createElement('div')
  // 左 =「更多 ▾」下拉（次级动作收编），一键导入 margin-left:auto 靠右
  buttonRow.style.cssText = `display:flex;gap:10px;align-items:stretch;`
  btn.style.marginLeft = 'auto'
  buttonRow.appendChild(moreWrap)
  buttonRow.appendChild(btn)

  panel.appendChild(header)
  panel.appendChild(coverRow)
  panel.appendChild(snapshotText)
  panel.appendChild(buttonRow)
  panel.appendChild(manualBox)
  panel.appendChild(status)
  return { panel, status, snapshotText, titleText, subtitleText, btn, btnClear, btnGetSource, btnClearPending, btnMore, moreMenu, btnManual, manualBox, manualInput, btnManualGo, bigShot, smallShot, bigEmpty, smallEmpty }
}

/** 操作反馈统一写入口：有文案 = 与按钮行拉开 10px；清空 = 连 margin 一起
 *  收掉——否则空的反馈区留着 margin，和面板 padding-bottom 叠成双倍底距 */
export function setFeedback(status: HTMLDivElement, msg: string, color = '#1976D2', asHtml = false) {
  if (asHtml) status.innerHTML = msg
  else status.textContent = msg
  status.style.color = color
  status.style.marginTop = msg ? '10px' : '0'
}

/** 切换按钮可用态：有暂存 = 微信绿可点；无 = 灰置 */
export function setBtnEnabled(btn: HTMLButtonElement, enabled: boolean) {
  btn.disabled = !enabled
  if (enabled) {
    btn.style.background = '#07c160'
    btn.style.color = '#fff'
    btn.style.cursor = 'pointer'
  } else {
    btn.style.background = '#e7e7eb'
    btn.style.color = '#aaa'
    btn.style.cursor = 'not-allowed'
  }
}

/** 刷新快照（标题/副标题/封面）+ 导入按钮可用态 + 头部「清空」按钮显隐。
    全部只依赖 storage 里的 pendingInject——快照在 expubgo 发送那一刻定格，
    编辑器后续怎么改都与这里无关；操作反馈区（status）由各操作流程自管 */
export async function refreshStatus(btn: HTMLButtonElement | null) {
  const { pendingInject } = await browser.storage.local.get(STORAGE_KEY_PENDING) as { pendingInject?: PendingInject }
  if (pendingInject) {
    // 头部「清空」= 清空暂存区，只在有暂存时有意义
    if (panelRefs) panelRefs.btnClearPending.style.display = ''
    // 快照文字：标题（两行省略）+ 副标题（两行省略）——textContent 赋值天然防注入
    if (panelRefs) {
      panelRefs.titleText.textContent = defaultToStr(pendingInject.title)
      panelRefs.subtitleText.textContent = defaultToStr(pendingInject.subtitle)
      const hasText = defaultToStr(pendingInject.title) !== '' || defaultToStr(pendingInject.subtitle) !== ''
      panelRefs.snapshotText.style.display = hasText ? 'flex' : 'none'
    }
    const age = Math.floor((Date.now() - pendingInject.timestamp) / 1000)
    const ageStr = age < 60 ? `${age}秒前` : `${Math.floor(age / 60)}分钟前`
    console.info(`[expubgo-panel] 暂存就绪：《${defaultToStr(pendingInject.title)}》· ${ageStr}前`)
    // 封面快照：pendingInject.cover 的归一化坐标 + 原图本地渲染（与微信
    // crop 几何一致；坐标缺失 = 官方默认居中）。无封面 = 居中灰字占位
    if (panelRefs) {
      const cover = pendingInject.cover
      if (cover?.oriImgUrl) {
        const bigCrop = normalizeCrop(cover.picCrop_235_1)
        const smallCrop = normalizeCrop(cover.picCrop_1_1)
        applyCropBackground(panelRefs.bigShot, cover.oriImgUrl, bigCrop)
        applyCropBackground(panelRefs.smallShot, cover.oriImgUrl, smallCrop)
        panelRefs.bigEmpty.style.display = 'none'
        panelRefs.smallEmpty.style.display = 'none'
        // 任一比例坐标缺失 + 组合图：快照与导入行为对齐（缺哪个补哪个，
        // 已声明的尊重原值）——异步探测 AR 后渲染，防错位守卫：仅当面板
        // 仍显示同一张图时才覆盖
        if (!isNotNil(bigCrop) || !isNotNil(smallCrop)) {
          const url = cover.oriImgUrl
          void probeImageAspect(url).then((ar) => {
            const combined = isNotNil(ar) ? combinedCoverCrops(ar) : null
            if (!isNotNil(combined) || !panelRefs) return
            if (!panelRefs.bigShot.style.backgroundImage.includes(url.slice(0, 60))) return
            applyCropBackground(panelRefs.bigShot, url, isNotNil(bigCrop) ? bigCrop : combined.big)
            applyCropBackground(panelRefs.smallShot, url, isNotNil(smallCrop) ? smallCrop : combined.small)
          })
        }
      } else {
        panelRefs.bigShot.style.backgroundImage = 'none'
        panelRefs.smallShot.style.backgroundImage = 'none'
        panelRefs.bigEmpty.style.display = ''
        panelRefs.smallEmpty.style.display = ''
      }
    }
    if (btn) setBtnEnabled(btn, true)
  } else {
    if (panelRefs) {
      panelRefs.btnClearPending.style.display = 'none'
      panelRefs.snapshotText.style.display = 'none'
      panelRefs.bigShot.style.backgroundImage = 'none'
      panelRefs.smallShot.style.backgroundImage = 'none'
      panelRefs.bigEmpty.style.display = ''
      panelRefs.smallEmpty.style.display = ''
    }
    if (btn) setBtnEnabled(btn, false)
  }
}

/** 空串兜底（pendingInject 的可选字符串字段展示用） */
function defaultToStr(value: string | undefined): string {
  return value == null ? '' : value
}
