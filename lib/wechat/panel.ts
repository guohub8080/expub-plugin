/**
 * lib/wechat/panel.ts —— 侧栏面板的 UI（创建 / 反馈 / 快照刷新），由
 * entrypoints/wechat.content.ts 消费。
 *
 * 从 wechat.content.ts 按功能拆出（2026-10-12）：本模块只管「面板长什么样、
 * 怎么随 pendingInject 刷新」，动作逻辑（导入/清空/获取源码/手动导入）在
 * 入口，编辑器交互在 editor.ts，封面数学在 cover.ts。
 *
 * 面板结构（间距栅格 10px 基准；头部 = tab 栏，学 expubgo ActionPanel 的
 * head-as-tab 做法——2026-10-12 第四版定稿，演化史：平铺四钮窄卡 wrap 成
 * 一坨 → 「更多」下拉浮层被微信侧栏 DOM 挡住 → 内联抽屉点击逻辑绕 →
 * head 即 tab 一锤定音）：
 *   头部 tab 栏（紧凑；logo + 「草稿箱」/「手动导入」/「工具」三胶囊；激活 tab =
 *   blue800（Material #1565C0）胶囊 + 加粗白字，未激活 = 灰字裸文本
 *   （绿底像按钮 → 深字+深下划线不够醒目 → 蓝胶囊定稿，2026-10-12 用户
 *   定则）；head 无分隔线——胶囊自成分区）
 *   → 草稿箱 tab：封面行（pendingInject 在 expubgo 发送那一刻定格：大图
 *     2.35:1 flex:1 + 小图 1:1 等高并排——calc((100%-10px)/3.35) 算术保
 *     证；无封面=居中灰字）+ 标题/副标题（两行省略）+ 按钮行〔左下角次
 *     级按钮「扔掉草稿」（只抹 pendingInject ≠「清空编辑器」，常驻显示、
 *     hover 泛红）+ 右下角「一键导入」（宽度与 1:1 小封面同总宽）〕
 *   → 手动导入 tab（display:none 默认，flex column gap 10）：粘贴 textarea
 *     + 全宽「导入并保存」（diff 必做）+ 反馈行 + 导入日志卡（tab 即容器，
 *     原内层折叠头取消）
 *   → 工具 tab（display:none 默认）：「获取源码」+「清空编辑器」一行
 *     两键平分 + 贯穿整卡分隔线 + 「手动导入源码」折叠区（学 ActionPanel
 *     SectionHead：整行触发、SVG 箭头 > / v 指示（rotate 过渡）、默认折叠只留区块头、体内
 *     padding-top 10 + gap 8；与暂存通道互补：暂存 = expubgo 发来的完
 *     整四件套，手动 = 任意来源只进正文）
 *   → 操作反馈区（每 tab 各自持有：草稿箱在按钮行下、小工具在两按钮正
 *     下方——反馈跟动作走；setFeedback 自管：有文案 10px、清空连 margin
 *     归零——否则空反馈区留 margin 与面板 padding 叠成双倍底距）
 *
 * 全内联样式自绘（all:unset 切断微信样式渗入），不复用微信任何 class；
 * 宽度由入口挂载时对齐侧栏原生卡片（实测坑：unset 后块级默认占满容器宽
 * 会戳出侧栏）。
 */
import { browser } from 'wxt/browser'
import { isNil, isNotNil, isString } from 'es-toolkit/predicate'
import { defaultTo } from 'es-toolkit/compat'
import { debounce } from 'es-toolkit'
import {
  STORAGE_KEY_PENDING,
  RENDER_ERROR_EVENT,
  CONSOLE_PULL_EVENT,
  CONSOLE_PULL_RESULT_EVENT,
  BATCH_FLOW_EVENT,
  PREVIEW_URL_EVENT,
  type PendingInject,
} from '@lib/messages'
import {
  applyCropBackground,
  combinedCoverCrops,
  normalizeCrop,
  probeImageAspect,
  watchSquarePreview,
} from '@lib/wechat/cover'
import { logDebug, getEditorHtml, triggerWechatSave } from '@lib/wechat/editor'

export const EXPUB_PANEL_ID = 'expubgo-side-panel'

export interface PanelRefs {
  panel: HTMLDivElement
  /** 草稿箱 tab 的操作反馈（按钮行下方） */
  status: HTMLDivElement
  /** 小工具 tab 的操作反馈（获取源码/清空编辑器两按钮正下方——反馈跟
   *  动作走，落到手动导入折叠区下面不合适，2026-10-12 用户定则） */
  snapshotText: HTMLDivElement
  titleText: HTMLDivElement
  subtitleText: HTMLDivElement
  btn: HTMLButtonElement
  btnClear: HTMLButtonElement
  btnGetSource: HTMLButtonElement
  /** 草稿箱 tab 左下角的暗色「扔掉草稿」（常驻显示——曾按暂存有无联动
   *  显隐，用户无暂存时看不到灰字以为没做，2026-10-12 定则：常驻） */
  btnClearStash: HTMLButtonElement
  /** 小工具 tab 手动导入粘贴框（textarea + 导入按钮，常驻折叠区内） */
  manualInput: HTMLTextAreaElement
  /** 导入并保存（唯一动作）：写正文 → 调微信「保存为草稿」→ 两阶段改写
   *  报告**必做**（2026-10-13 用户定则：保存与 diff 都是必要环节，单按钮
   *  全流程，不再分两个按钮） */
  btnManualGo: HTMLButtonElement
  /** 「导入日志」独立卡片（ActionPanel SectionHead 形态：标题 + 改写数
   *  徽标 + SVG 箭头）：首次出报告才出现，标题行即折叠开关，体内是最近
   *  一次的两阶段改写报告 */
  diffLogCard: HTMLDivElement
  diffLogBadge: HTMLSpanElement
  /** 手动导入折叠区内的操作反馈（导入 / 导入并 diff 的进度与结果都落
   *  这里——动作从哪发起反馈就在哪，落到上方通用反馈区会被折叠头隔断，
   *  2026-10-13 用户定则） */
  statusManual: HTMLDivElement
  /** 改写报告阅读区：Markdown 渲染容器（标题/列表/表格摘要/行内 code），
   *  原文经「复制」进剪贴板——面板里直接读渲染后的样子，2026-10-13 */
  reportBox: HTMLDivElement
  reportView: HTMLDivElement
  bigShot: HTMLDivElement
  smallShot: HTMLDivElement
  bigEmpty: HTMLSpanElement
  smallEmpty: HTMLSpanElement
}

/** 面板 refs 单例（storage 变化、动作流程、挂载逻辑共享同一实例） */
let panelRefs: PanelRefs | null = null

export function getPanelRefs(): PanelRefs | null {
  return panelRefs
}

export function setPanelRefs(refs: PanelRefs | null) {
  panelRefs = refs
}

/** 导入/保存流程前置：把配置容器送回原生位并钉住——微信保存管线对封面
 *  状态的读取按原生位做作用域查询，容器在挂栏（缩到左边）时封面不进草稿
 *  （2026-10-16 用户实锤「用插件导入时缩到左边封面没保存上」）。流程结束
 *  必须调 releaseNativeImportHold 释放；异常泄漏由 90s 上限兜底自愈 */
export function holdNativeForImport(): void {
  defaultTo(holdNativeForImportImpl, () => {})()
}
/** 释放导入钉住：保持砍短并直调对账，配置容器尽快收回挂栏 */
export function releaseNativeImportHold(): void {
  defaultTo(releaseNativeImportHoldImpl, () => {})()
}
// 模块级晚绑定桥：收纳机具活在 createSidePanel 闭包内，入口文件经这两个
// 导出函数触发（impl 在面板创建时注入；面板未建时是安全 no-op）
let holdNativeForImportImpl: (() => void) | null = null
let releaseNativeImportHoldImpl: (() => void) | null = null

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

  // ── dev 高度采样（2026-10-18 用户要求取证「配置栏高度一直闪」）──
  // 每 50ms 采样 rail 高度/替身在场/内联 height，任一变化记一行：
  // [ExPubPlugin-Dev][..][高度] rail h=… 替身=… styleH=…
  if (import.meta.env.DEV) {
    let lastKey = ''
    window.setInterval(() => {
      const rail = document.getElementById('expubgo-config-rail')
      if (rail == null) {
        if (lastKey !== 'none') { lastKey = 'none'; logDebug('高度', 'rail 不在场') }
        return
      }
      const h = Math.round(rail.getBoundingClientRect().height)
      const clone = document.getElementById('expubgo-config-rail-hint')
      const area = document.getElementById('article_setting_area')
      const inRail = area != null && rail.contains(area)
      const key = h + '|' + (clone != null ? 'C' : '-') + '|' + (inRail ? 'R' : 'N') + '|' + (rail.style.height || '-')
      if (key !== lastKey) {
        lastKey = key
        logDebug('高度', 'rail h=' + h + ' 替身=' + (clone != null ? '在' : '无') + ' 真身=' + (inRail ? '栏内' : '栏外') + ' styleH=' + (rail.style.height || '无'))
      }
    }, 50)
  }

  // ── 头部 = tab 栏（胶囊形态）──
  // logo + 两个 tab（右上无按钮——「清空」迁至草稿箱 tab 左下角）。激活 tab = blue800 胶囊 + 加粗白字
  //（绿底像按钮 → 深字+深下划线不够醒目 → 蓝胶囊定稿，2026-10-12 用户
  // 定则）；head 无分隔线——胶囊自成分区，细线撤除
  const header = document.createElement('div')
  // head 无分隔线——胶囊已自成分区，细线被嫌多余（2026-10-12 用户定则）
  header.style.cssText = `display:flex;align-items:center;gap:6px;font-size:13px;color:#333;margin:0 0 10px;`
  const logo = document.createElement('span')
  logo.style.cssText = `flex-shrink:0;line-height:0;`
  logo.innerHTML = `
    <svg width="16" height="16" viewBox="0 0 595.3 596.1" xmlns="http://www.w3.org/2000/svg">
      <path fill="#fff" d="M297.6,20.3L51.6,162.3v284.1l246,142,246-142V162.3L297.6,20.3Z"/>
      <path fill="#1976D2" d="M106.3,225.4v189.4l164,94.7v-189.4l-164-94.7ZM243,51.8l54.7-31.6,246,142v31.6l-218.7,126.3v189.4s164-94.7,164-94.7v-63.1l-109.3,63.1v-63.1l164-94.7v189.4s-246,142-246,142L51.6,446.4V162.3l27.3-15.8,218.7,126.3,164-94.7L243,51.8Z"/>
      <polygon fill="#4DD0E1" points="79 146.5 297.6 20.3 297.6 272.8 79 146.5"/>
    </svg>
  `
  header.appendChild(logo)

  const mkTabBtn = (text: string) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = text
    // 横向 padding 两态一致——切换时宽度不跳
    b.style.cssText = `
      border:none;background:none;padding:4px 9px;
      font-size:12px;font-weight:500;color:#999;font-family:inherit;
      cursor:pointer;line-height:1.2;
      border-radius:999px;
      transition:color .2s,background .2s;
    `
    return b
  }
  // 三颗胶囊（2026-10-13 定稿：草稿箱 / 手动导入 / 工具——手动导入独立
  // 成 tab，原内层折叠头取消；获取源码、清空编辑器留「工具」）
  const tabStash = mkTabBtn('草稿箱')
  const tabImport = mkTabBtn('手动导入')
  const tabThird = mkTabBtn('界面优化')
  // 激活态 = blue800（Google Material #1565C0）胶囊 + 加粗白字；未激活 =
  // 灰字裸文本。演化：绿底像按钮 → 深字+深下划线不够醒目 → 蓝胶囊定稿
  //（2026-10-12 用户定则）
  const setTabActive = (tab: HTMLButtonElement, active: boolean) => {
    tab.style.background = active ? '#1565C0' : 'transparent'
    tab.style.color = active ? '#fff' : '#999'
    tab.style.fontWeight = active ? '600' : '500'
  }
  header.appendChild(tabStash)
  header.appendChild(tabImport)
  header.appendChild(tabThird)


  // 草稿箱 tab 的操作反馈区（放本 tab 按钮行下方；小工具 tab 另有
  // statusTools——反馈跟动作走，两 tab 各自持有）
  const status = document.createElement('div')
  // 静态 margin 10px（stashView 非 gap 容器）；空文案 display:none 不占位
  status.style.cssText = `color:#1976D2;font-size:12px;line-height:1.6;margin-top:10px;min-height:0;word-break:break-all;display:none;`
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

  // ── 草稿箱 tab 内容：封面 + 标题快照 + 全宽一键导入 ──
  const stashView = document.createElement('div')
  const coverRow = document.createElement('div')
  coverRow.style.cssText = `display:flex;gap:10px;align-items:stretch;margin-bottom:10px;`
  coverRow.appendChild(bigShot)
  coverRow.appendChild(smallShot)
  snapshotText.appendChild(titleText)
  snapshotText.appendChild(subtitleText)
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.textContent = '一键导入'
  // 宽度回到与 1:1 小封面同总宽（calc + 2px 边框对齐）——试过主封面宽、
  // 小封面+间距等方案均被否（2026-10-13 终版：对齐 1:1）
  btn.style.cssText = `
    display:inline-flex;align-items:center;justify-content:center;
    flex-shrink:0;
    box-sizing:border-box;
    width:calc((100% - 10px) / 3.35 + 2px);
    height:34px;padding:0 4px;
    border:none;border-radius:4px;
    background:#e7e7eb;color:#aaa;font-size:13px;font-weight:500;
    cursor:not-allowed;font-family:inherit;line-height:1;
    transition:background .2s;
  `
  btn.disabled = true
  btn.onmouseenter = () => { if (!btn.disabled) btn.style.background = '#06ad56' }
  btn.onmouseleave = () => { if (!btn.disabled) btn.style.background = '#07c160' }
  // 按钮行：左下角次级按钮「扔掉草稿」（≠ 小工具 tab 的「清空编辑器」
  // ——只抹 pendingInject，编辑器内容不动；与「一键导入」同高 34px，白底
  // 灰边次级样式，hover 泛红提示破坏性；**常驻显示**——曾按暂存有无联动
  // 显隐 + 暗文本裸样式，先后被用户否掉，2026-10-12 定则），右下角
  // 「一键导入」——margin-right:auto 分居
  const btnClearStash = document.createElement('button')
  btnClearStash.type = 'button'
  btnClearStash.textContent = '扔掉草稿'
  btnClearStash.title = '扔掉暂存的草稿（编辑器内容不动）'
  btnClearStash.style.cssText = `
    display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;
    height:34px;padding:0 14px;
    border:1px solid #dcdcdc;border-radius:4px;
    background:#fff;color:#666;font-size:13px;font-weight:500;
    cursor:pointer;font-family:inherit;line-height:1;
    transition:border-color .2s,color .2s;
  `
  btnClearStash.onmouseenter = () => { btnClearStash.style.borderColor = '#fa5151'; btnClearStash.style.color = '#fa5151' }
  btnClearStash.onmouseleave = () => { btnClearStash.style.borderColor = '#dcdcdc'; btnClearStash.style.color = '#666' }
  const importRow = document.createElement('div')
  importRow.style.cssText = `display:flex;justify-content:space-between;gap:10px;align-items:center;`
  importRow.appendChild(btnClearStash)
  importRow.appendChild(btn)
  stashView.appendChild(coverRow)
  stashView.appendChild(snapshotText)
  stashView.appendChild(importRow)
  stashView.appendChild(status)

  // ── 工具 tab 内容：全宽两个动作按钮 + 手动导入粘贴区（常驻）──
  const importView = document.createElement('div')
  importView.style.cssText = `display:none;flex-direction:column;gap:10px;`
  // 第三 tab 视图（骨架——内容待定，2026-10-13 用户要求先做框架）
  const thirdView = document.createElement('div')
  // 界面优化 tab = 两列开关网格（2026-10-16 用户定则：一行两个对钩，可变
  // 宽度在最后一个；滑动条整行跨两列，可变宽度未勾时整行不出现）
  thirdView.style.cssText = `display:none;grid-template-columns:1fr 1fr;column-gap:10px;row-gap:10px;align-items:start;`
  // 顶栏优化开关：隐藏微信编辑器自带的顶部工具栏（图片/视频/音频/超链接等插入按钮 + 账号信息）
  // ——这些按钮对我们的工作流没用，藏掉省空间；控件是微信自家的，只隐藏不删除（关闭开关即恢复）
  const mkToggleRow = (label: string, tooltip: string, onToggle: (checked: boolean) => void) => {
    const row = document.createElement('label')
    row.style.cssText = `display:flex;align-items:center;gap:8px;padding:6px 0;cursor:pointer;font-size:12px;color:#333;user-select:none;`
    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.style.cssText = `width:16px;height:16px;cursor:pointer;accent-color:#1565C0;`
    const text = document.createElement('span')
    text.textContent = label
    row.title = tooltip
    row.appendChild(cb)
    row.appendChild(text)
    cb.onchange = () => onToggle(cb.checked)
    return { row, cb }
  }
  const STYLE_ID = 'expubgo-hide-header'
  // 侧栏 top 的样式表级兜底规则（双保险之二）
  const SIDE_TOP_STYLE_ID = 'expubgo-side-top'
  // 盯 wrp 子元素增删的观察器——微信 Vue 重渲染会把已隐藏的头部子元素重新插回来，
  // 开关开着期间持续补隐藏，关掉即断开
  let headerObserver: MutationObserver | null = null
  const hideHeaderChildren = (wrp: Element) => {
    for (const child of [...wrp.children]) {
      if (child.id !== 'js_mp_sidemenu' && child instanceof HTMLElement && child.style.display !== 'none') {
        child.style.display = 'none'
      }
    }
  }
  // 侧栏 top 收到主区顶：侧栏是 position:fixed 悬浮层（原生 top:100px + 钉底 bottom:16px，
  // 高度随 top 自动拉伸）。top=主区顶（.weui-desktop-layout__main 的 top，实测 30）时刚好
  // 落在全局顶栏之下、与编辑器白卡顶平齐，且高度比原生多出 70px——top:0 会盖住全局顶栏
  // （2026-10-15 定位三件套实测定案）；Math.max 防极端滚动态下量出负值
  // 自绘横条高度（2026-10-15 用户定稿 50px，初版 70）：贴顶占位 + 全员避让的基准——
  // CSS/避让偏移全部经此常量派生（模板字符串同源引用）
  const TOPBAR_H = 50
  // 避让间距：左右两列与横条底之间的呼吸空隙（对齐面板 10px 间距栅格）——不能紧挨着
  const TOPBAR_GAP = 10
  const applySidemenuTop = () => {
    const sm = document.getElementById('js_mp_sidemenu')
    // 吸顶体系全用视口常量：main 的 top 随微信自身状态漂移（实测跨态 0/30），
    // 测量锚定会留陈旧值（2026-10-15「横条不在顶上」修正）。
    // 顶缝用 padding 不用 top 位差（2026-10-16 用户定则）：元素顶直接贴横条底
    //（top=TOPBAR_H），缝隙以 padding-top 呈现——列滚动条从横条底起笔，不再悬空
    const topVal = TOPBAR_H
    // 双保险：内联 important 为主；样式表级 ID 选择器 + important 兜底——微信 JS 若
    // 整体重写侧栏的 style 属性，内联声明跟着死，样式表规则不受影响
    // （2026-10-15「左边避让未生效」加固）
    if (sm != null) {
      sm.style.setProperty('top', topVal + 'px', 'important')
      sm.style.setProperty('padding-top', TOPBAR_GAP + 'px', 'important')
    }
    let sideTop = document.getElementById(SIDE_TOP_STYLE_ID)
    if (sideTop == null) {
      sideTop = document.createElement('style')
      sideTop.id = SIDE_TOP_STYLE_ID
      document.head.appendChild(sideTop)
    }
    sideTop.textContent = `#js_mp_sidemenu{top:${topVal}px!important}`
  }
  // 右侧编辑器避让（2026-10-15 二度修正）：目标 = 卡片容器 .js_main_inner 的文档位
  // 落在 60（横条底+间距，与侧栏同一常量）。偏移载体用 **area 的 padding-top**——
  // ⚠ margin 方案已废（实测 marT=90 时 margin 折叠穿透无 padding 的 main 一路顶到
  // body，整页被推下 90、校准循环越加越深）；transform 也不能用（会让内部 fixed
  // 侧栏改锚）。padding 不折叠、写多少动多少，≤3 轮必收敛；微信 sticky 只写 main
  // 的 padding 不碰 area 的（重断言 150ms 防抖兜底）
  const applyEditorOffset = () => {
    const area = document.querySelector<HTMLElement>('.weui-desktop-layout__main__area')
    const inner = document.querySelector<HTMLElement>('.js_main_inner')
    if (area == null || inner == null) return
    for (let i = 0; i < 3; i += 1) {
      const innerDoc = Math.round(inner.getBoundingClientRect().top + window.scrollY)
      const cur = Math.round(defaultTo(parseFloat(getComputedStyle(area).paddingTop), 0))
      const next = Math.max(0, Math.min(TOPBAR_H * 2, cur + (TOPBAR_H + TOPBAR_GAP - innerDoc)))
      if (next === cur) break
      area.style.setProperty('padding-top', next + 'px', 'important')
    }
  }
  // 重断言走 150ms 防抖：等微信侧动画播完再一次收敛，不跟动画读数硬碰
  const debouncedApplyEditorOffset = debounce(applyEditorOffset, 150)
  // 编辑器卡片流式化（2026-10-15「窄屏左侧遮挡」根治）：微信卡片链定宽——#editor_pannel
  // 固定 768、#appmsg_content 固定 578；窗口窄于 侧栏+768 时居中卡片两侧溢出，左缘钻进
  // fixed 侧栏底下（侧栏底缘以下露出的一截即「底部白条」真身）。改成宽屏 768 封顶、
  // 窄屏跟随可用宽度 + auto margin 居中（inline important，行内样式遵用户定则）
  // 区域居中引擎 v3（2026-10-16 三版）：可变宽度开关 = **唯一门**（日志实锤
  // 「可变宽度=false 滑动条照常生效」——v2 的 OR 判定令开关形同虚设）。流程
  // 元素（编辑卡）显式定宽 + 经验基准 margin；**fixed 元素（#bottom_main 底
  // 栏）margin 推不动**（日志实锤：base 每次漂千余、落点恒 0、补偿滚雪球），
  // 改 left 定位
  const centerInPostSideZone = (el: HTMLElement, maxW: number, mode: 'flow' | 'fixed') => {
    const mainArea = document.querySelector<HTMLElement>('.weui-desktop-layout__main')
    const mainRect = mainArea?.getBoundingClientRect()
    const rightBound = defaultTo(mainRect?.right, window.innerWidth)
    const side = document.getElementById('js_mp_sidemenu')
    const sideRect = side?.getBoundingClientRect()
    const leftBound = defaultTo(sideRect?.width, 0) > 1 ? defaultTo(sideRect?.right, 0) : defaultTo(mainRect?.left, 0)
    const zoneW = Math.max(0, rightBound - leftBound)
    const w = Math.round(Math.min(maxW, zoneW))
    const desiredLeft = Math.round(leftBound + (zoneW - w) / 2)
    if (mode === 'fixed') {
      el.style.setProperty('left', desiredLeft + 'px', 'important')
      el.style.setProperty('right', 'auto', 'important')
      el.style.setProperty('width', w + 'px', 'important')
      el.style.setProperty('max-width', w + 'px', 'important')
      // 内层链重置（2026-10-16 用户贴 DOM 实锤：只收窄外壳时内层 #js_button_area /
      // .tool_bar 仍带原生 768 卡锚定，外壳缩到 450 内层不跟、按钮溢出）：
      // 宽 100% + margin/左右偏移归零，让内容跟随外壳回流
      for (const inner of [...el.querySelectorAll<HTMLElement>('#js_button_area, .js_bot_bar, .tool_bar')]) {
        inner.style.setProperty('width', '100%', 'important')
        inner.style.setProperty('margin-left', '0', 'important')
        inner.style.setProperty('margin-right', '0', 'important')
        inner.style.setProperty('left', 'auto', 'important')
        inner.style.setProperty('right', 'auto', 'important')
      }
      logDebug('宽度', (el.id || el.tagName) + '[fixed] 区间[' + Math.round(leftBound) + ',' + Math.round(rightBound) + '] 目标宽=' + w + ' left=' + desiredLeft + ' 落点=' + Math.round(el.getBoundingClientRect().left))
      return
    }
    const base = el.getBoundingClientRect().left - defaultTo(parseFloat(el.style.marginLeft), 0)
    const ml = Math.max(0, Math.round(desiredLeft - base))
    el.style.setProperty('width', w + 'px', 'important')
    el.style.setProperty('max-width', w + 'px', 'important')
    el.style.setProperty('min-width', '0', 'important')
    el.style.setProperty('margin-left', ml + 'px', 'important')
    el.style.setProperty('margin-right', 'auto', 'important')
    const after = el.getBoundingClientRect().left
    let compensated = 0
    if (Math.abs(after - desiredLeft) > 1) {
      compensated = Math.round(desiredLeft - after)
      el.style.setProperty('margin-left', Math.max(0, ml + compensated) + 'px', 'important')
    }
    // 宽度守卫期望值落笔（flow 态）：外部改写检测的比对基准
    if (el.id === 'editor_pannel') {
      widthExpected.ml = Math.max(0, ml + compensated) + 'px'
      widthExpected.w = w + 'px'
    }
    // 埋点（2026-10-16 用户需求：开关两种状态机理对照）：区间→目标宽→基准
    // →margin→落点→补偿，一次居中的全部数字
    logDebug('宽度', (el.id || el.className.split(' ')[0] || el.tagName)
      + ' 区间[' + Math.round(leftBound) + ',' + Math.round(rightBound) + '] 区间宽=' + Math.round(zoneW)
      + ' 目标宽=' + w + '（max=' + maxW + '）'
      + ' 期望左=' + desiredLeft + ' base=' + Math.round(base)
      + ' ml=' + ml + ' 落点=' + Math.round(after) + (compensated !== 0 ? ' 补偿=' + compensated : ''))
  }
  const applyEditorFluid = () => {
    // ⚠ 定则（2026-10-16 用户新定则·终版）：卡片在**除去左侧侧栏后的区间**
    // 内左右居中（侧栏收起时全宽居中）；宽度 = min(滑动条 max-width, 区间宽)
    logDebug('宽度', 'applyEditorFluid 生效：编辑卡 maxW=' + editorMaxW)
    const pannel = document.querySelector<HTMLElement>('#editor_pannel')
    if (pannel != null) centerInPostSideZone(pannel, editorMaxW, 'flow')
    // 底部操作条（保存为草稿等三钮所在——未被收进自绘横条时可见）同规则；
    // 它是 position:fixed，margin 推不动，走 left 定位
    const bottom = document.querySelector<HTMLElement>('#bottom_main')
    if (bottom != null) centerInPostSideZone(bottom, editorMaxW, 'fixed')
    // 工作区右缘贴齐：js_main_inner 的对称 auto 边距（实测 59px）在右侧留空——右移归零，
    // 编辑列吃到视口右缘；左移不动（侧栏预留区保持原生）
    document.querySelector<HTMLElement>('.js_main_inner')?.style.setProperty('margin-right', '0', 'important')
    const contentCol = document.querySelector<HTMLElement>('#appmsg_content')
    if (contentCol != null) {
      contentCol.style.setProperty('width', 'auto', 'important')
      contentCol.style.setProperty('max-width', 'none', 'important')
      contentCol.style.setProperty('min-width', '0', 'important')
    }
    // 编辑器自带 paddingX 95→24（2026-10-16 横向计算链实锤：#js_appmsg_editor padL/R=95
    // 是 768 宽卡的设计衬距，卡片收窄后内容区被衬得过瘦）
    const appmsgEd = document.querySelector<HTMLElement>('#js_appmsg_editor')
    appmsgEd?.style.setProperty('padding-left', '24px', 'important')
    appmsgEd?.style.setProperty('padding-right', '24px', 'important')
  }
  // 结构性流式化·legacy（新版顶栏开 + 可变宽度关时使用）：不吃滑动条、宽度
  // 回 768 原生量级 auto 居中，但保留窄屏防遮挡的结构修正（右缘贴齐/内容
  // 列 auto/paddingX 24——这些是 2026-10-15 窄屏遮挡根治的一部分）
  const applyEditorFluidLegacy = () => {
    logDebug('宽度', 'applyEditorFluidLegacy（结构修正 + 原生 768 auto 居中）')
    const pannel = document.querySelector<HTMLElement>('#editor_pannel')
    if (pannel != null) {
      pannel.style.setProperty('width', 'auto', 'important')
      pannel.style.setProperty('max-width', '768px', 'important')
      pannel.style.setProperty('min-width', '0', 'important')
      pannel.style.setProperty('margin-left', 'auto', 'important')
      pannel.style.setProperty('margin-right', 'auto', 'important')
    }
    document.querySelector<HTMLElement>('.js_main_inner')?.style.setProperty('margin-right', '0', 'important')
    const contentCol = document.querySelector<HTMLElement>('#appmsg_content')
    if (contentCol != null) {
      contentCol.style.setProperty('width', 'auto', 'important')
      contentCol.style.setProperty('max-width', 'none', 'important')
      contentCol.style.setProperty('min-width', '0', 'important')
    }
    const appmsgEd = document.querySelector<HTMLElement>('#js_appmsg_editor')
    appmsgEd?.style.setProperty('padding-left', '24px', 'important')
    appmsgEd?.style.setProperty('padding-right', '24px', 'important')
  }
  const revertEditorFluid = () => {
    // 埋点：还原前量一下现场（左缘/宽/margin），还原后微信接管成什么样由
    // 下一次诊断对读——开关两种状态的机理差异就在这两条日志的对照里
    const before = document.querySelector<HTMLElement>('#editor_pannel')
    if (before != null) {
      logDebug('宽度', 'revertEditorFluid 还原前现场: left=' + Math.round(before.getBoundingClientRect().left)
        + ' w=' + Math.round(before.getBoundingClientRect().width)
        + ' inline.ml=' + defaultTo(before.style.marginLeft, '无'))
    }
    document.querySelector<HTMLElement>('.weui-desktop-layout__main__area')?.style.removeProperty('padding-left')
    document.querySelector<HTMLElement>('.js_main_inner')?.style.removeProperty('margin-right')
    const appmsgEdBack = document.querySelector<HTMLElement>('#js_appmsg_editor')
    appmsgEdBack?.style.removeProperty('padding-left')
    appmsgEdBack?.style.removeProperty('padding-right')
    for (const sel of ['#editor_pannel', '#appmsg_content']) {
      const el = document.querySelector<HTMLElement>(sel)
      if (el == null) continue
      for (const prop of ['width', 'max-width', 'min-width', 'margin-left', 'margin-right']) el.style.removeProperty(prop)
    }
  }
  // 窄屏遮挡测量（2026-10-16）：诊断输出卡片左缘 vs 侧栏右缘的差值——原生预留量、
  // 还差多少一目了然，补差值而不是整条侧栏宽
  // ── ExPubPlugin 自绘横条（顶栏优化的另一半）──藏掉微信粗顶栏后自占 50px 横条：
  // 贴顶（主区顶起、铺满主区宽，微信全局条正下方占 30–80 带），其余内容避让
  // （侧栏 top=主区顶+50、主容器 padding-top=50 把编辑区压到横条之下）。
  // 按钮 = 转调器：点击后代点微信自家（已 display:none 但仍在 DOM）的原生按钮，
  // 弹窗/交互全走微信官方管线，插件只做遥控器——对齐「助力不另起炉灶」。
  const TOPBAR_ID = 'expubgo-top-bar'
  const flashTopBtn = (b: HTMLButtonElement, ok: boolean) => {
    const prev = b.style.color
    b.style.color = ok ? '#07c160' : '#e64340'
    window.setTimeout(() => { b.style.color = prev }, 800)
  }
  // （2026-10-17 下线）proxyClickNative + mkTopBtn：四颗插入转调文字钮的历史
  // 实现——原生第一栏插入排整排搬进横条后全覆盖且带真下拉，不再需要
  // ── 三颗动作钮定义（图标转调版，2026-10-16）──顺序=保存/预览/发表（2026-10-18 用户定则）。
  // 图标为**完整自包含 `<svg>` 字符串**（2026-10-17 起）——换图标源（iconfont 等）
  // 时整段替换 svg 字段即可，viewBox/填充/描边属性随图标自带，渲染侧不再包壳。
  // 图标钮无文字——triggerWechatSave 的文案匹配永远命不中它们（自点回环免疫）。
  // spinWatch=点击后转圈的完成信号（2026-10-17 用户定则：三钮统一用旋转表达
  // 「正在处理」，命中不用闪色）：'dialog'=微信弹窗出现即恢复（预览/发表——
  // 弹窗开了就是交到下一步，确认之后的进度由微信自家 UI 表达）；
  // 'outcome'=保存族专用，走 triggerWechatSave 的成败感知（toast 扫描 +
  // 内容变化早退，与导入保存流程同款），转圈持续到 outcome 落定再打结果标
  const ACTION_BTNS: Array<{ sel: string; title: string; svg: string; spinWatch: 'dialog' | 'outcome' }> = [
    // 发表 = iconfont 纸飞机线框版（2026-10-17 用户换图；原 200×200 归一 18、
    // 清 t/class/p-id 杂属性，viewBox 1024 原样——满版路径与软盘同待遇缩 18，
    // fill 钉 #231815 与软盘统一近黑，不随 currentColor）
    { sel: '#js_submit', title: '保存为草稿', spinWatch: 'outcome', svg: '<svg width="18" height="18" viewBox="0 0 1024 1024" version="1.1" xmlns="http://www.w3.org/2000/svg" style="pointer-events:none;"><path d="M1001.772663 328.213557C899.780869 226.221763 797.787268 124.217325 695.779218 22.227337A75.81245 75.81245 0 0 0 642.163399 0H75.844961C33.95512 0 0 33.969569 0 75.859411V948.138783c0 41.907904 33.95512 75.861217 75.844961 75.861217h872.308271c41.875392 0 75.844961-33.953313 75.844962-75.861217V381.845632a75.843155 75.843155 0 0 0-22.225531-53.632075zM246.511026 75.859411H474.078422v132.742681H246.511026V75.859411zM777.487168 948.138783H246.511026V468.583903H777.487168V948.138783z m170.666064 0h-94.821103V430.660519c0-20.953952-16.985688-37.937834-37.92519-37.937834h-606.817491c-20.937696 0-37.921578 16.985688-37.921577 37.937834V948.138783H75.846768V75.859411h94.821103v170.664259c0 20.93589 16.983882 37.921578 37.921577 37.921577h303.410552c20.937696 0 37.921578-16.985688 37.921578-37.921577V75.859411h92.241821c101.991794 101.989988 203.981783 203.979976 305.99164 305.984415l-0.001807 566.294957z" fill="#231815"/></svg>' },
    { sel: '#js_preview', title: '预览', spinWatch: 'dialog', svg: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>' },
    // 保存 = iconfont 软盘线框版（2026-10-17 用户换图；原 200×200 归一、清掉
    // t/class/p-id 杂属性，viewBox 1024 原样——单路径填充式轮廓画法，不随 currentColor）。
    // 尺寸 18 而非 20：路径满版占 viewBox ~98%，feather 图标自带留边只占 ~85%，
    // 同 20px 视觉大一圈（2026-10-17 用户实测反馈），缩 18 找平
    { sel: '#js_send', title: '发表', spinWatch: 'dialog', svg: '<svg width="18" height="18" viewBox="0 0 1024 1024" version="1.1" xmlns="http://www.w3.org/2000/svg" fill="#231815" style="pointer-events:none;"><path d="M92.432658 87.932102L928.980503 511.23315 92.603069 935.897487l141.27076-381.209519a119.287735 119.287735 0 0 0 0-82.81977L92.432658 87.932102M57.327981 0a51.123315 51.123315 0 0 0-51.123315 51.123315l163.765019 444.261608a51.123315 51.123315 0 0 1 0 35.615909L6.204666 972.706274a51.123315 51.123315 0 0 0 51.123315 51.123315 52.657014 52.657014 0 0 0 23.175903-5.623565l908.972541-460.109835a51.123315 51.123315 0 0 0 0-91.510734L80.674295 5.623565A51.123315 51.123315 0 0 0 57.327981 0z"/><path d="M960.506547 477.832584H176.615716v68.16442h783.890831v-68.16442z"/></svg>' },
  ]
  // 动作钮转圈（2026-10-17 三钮统一）：点击期间图标换旋转弧圈表达「正在处理」。
  // keyframes 注入 document.head 一次，横条拆除时留着无害（id 幂等）。弧圈
  // stroke 钉死 #333 不用 currentColor：避免任何来源的钮色闪变把弧圈染色
  // （currentColor 曾被 flashTopBtn 命中闪绿染成 #07c160，2026-10-17 实测）
  const SPINNER_SVG = '<svg width="20" height="20" viewBox="0 0 24 24" style="pointer-events:none;animation:expubgo-spin 0.8s linear infinite;"><circle cx="12" cy="12" r="9" fill="none" stroke="#333" stroke-width="2.5" stroke-linecap="round" stroke-dasharray="40 17"/></svg>'
  // 转圈收口原语（幂等）：spinning 标记不在场直接跳过——多条收口路径
  // （弹窗轮询 / outcome 落定 / 6s 兜底）谁先到谁生效，后到的空转
  const stopSpin = (b: HTMLElement, svg: string) => {
    if (b.dataset.spinning !== '1') return
    delete b.dataset.spinning
    b.innerHTML = svg
  }
  // 保存结果标（2026-10-17 用户需求「能知道保存成功或不成功吗」）：outcome=
  // saved 短暂换绿勾 / rejected 换红叉并带提示原文进 title，随后回原图标。
  // 这是**结果**信号不是命中信号——绿=确证保存成功、红=确证被拒，与已移除
  // 的命中闪绿语义不同；颜色直接写死在图标里（保存钮图标本就不随 currentColor）
  const OK_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#07c160" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;"><polyline points="20 6 9 17 4 12"/></svg>'
  const ERR_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#e64340" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>'
  const ensureSpinKeyframes = () => {
    if (document.getElementById('expubgo-spin-style') != null) return
    const st = document.createElement('style')
    st.id = 'expubgo-spin-style'
    st.textContent = '@keyframes expubgo-spin{to{transform:rotate(360deg)}}'
    document.head.appendChild(st)
  }
  // 真钮的点击宿主：span 壳（#js_submit 等）内层才是 <button> 事件宿主——点壳
  // 不一定触发微信 handler，优先点内层 button，没有再点壳本身
  const nativeActionBtn = (sel: string): HTMLElement | null => {
    const wrap = document.querySelector<HTMLElement>(sel)
    if (wrap == null) return null
    return defaultTo(wrap.querySelector<HTMLElement>('button'), wrap)
  }
  // 图标态随原生真钮同步：真钮壳 display:none（微信状态机会换钮/藏钮）→ 图标
  // 整个隐藏；内层 button disabled → 图标置灰；文案（send_wording）→ tooltip
  const syncActionIcons = () => {
    const bar = document.getElementById(TOPBAR_ID)
    if (bar == null) return
    for (const def of ACTION_BTNS) {
      const icon = bar.querySelector<HTMLElement>('[data-action="' + def.sel + '"]')
      if (icon == null) continue
      const wrap = document.querySelector<HTMLElement>(def.sel)
      const hidden = wrap == null || wrap.style.display === 'none'
      const disabled = (nativeActionBtn(def.sel) as HTMLButtonElement | null)?.disabled === true
      const wording = wrap?.querySelector('.send_wording')?.textContent?.trim()
      // display 抹空（''）是属性级删除（2026-10-17 实锤）：会把 cssText 写入的
      // inline-flex 连带抹掉，钮回落页面 button 的 display:block，20px svg 贴死
      // 40px 钮左缘（实测恒偏 10px=(40-20)/2，垂直因按钮原生内容居中恰好不偏，
      // 故症状是纯水平左贴边）。恢复必须显式回写 inline-flex，与 buildTopBar
      // 钮 cssText 同值——svg 自身加 display/flex 救不了（svg 不是容器）
      icon.style.display = hidden ? 'none' : 'inline-flex'
      // 置灰跟随真钮 disabled，但转圈期间豁免：微信保存时把真钮短暂禁用，
      // 不豁免则弧圈转着转着变灰暗、转完原图标还挂层灰（2026-10-17 实测反馈
      // 「保存旋转完之后还有灰色的」即此伪影）——「正在处理」态必须全亮
      icon.style.opacity = icon.dataset.spinning === '1' ? '1' : disabled ? '0.4' : '1'
      icon.style.cursor = disabled ? 'not-allowed' : 'pointer'
      icon.title = wording !== '' && wording != null ? wording : def.title
    }
  }
  let actionIconObs: MutationObserver | null = null
  const watchActionIcons = () => {
    if (actionIconObs != null) return
    const host = document.querySelector('#js_button_area')
    if (host == null) return
    const debouncedSync = debounce(syncActionIcons, 150)
    actionIconObs = new MutationObserver(() => { debouncedSync() })
    actionIconObs.observe(host, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'disabled'] })
    syncActionIcons()
  }
  const unwatchActionIcons = () => {
    actionIconObs?.disconnect()
    actionIconObs = null
  }
  // ── 预览弹窗链接钮（2026-10-17 用户需求：「打开链接/复制链接」）──机理：
  // 「预览」弹窗（扫码模式）打开时微信自己发 previewdraft?action=scan，响应
  // redirect_url 即二维码内容、普通浏览器直接打开就是文章预览页（实测：QR
  // 解码与响应逐字相同）。page-bridge 捕获后广播 PREVIEW_URL_EVENT，这里把
  // 链接钉进闭包变量并往弹窗内容尾部注入两钮。重开弹窗会重新发 scan → 新
  // URL 覆盖变量（按钮点击时现读变量，天然跟随最新会话）；「公众号列表预览」
  // 模式不发 scan，自然无钮。两钮长在 .weui-desktop-dialog__wrp 内，点击
  // 天然豁免配置收纳的默认面还原（§3.5 弹层内点击豁免）
  const PREVIEW_LINK_ROW_ID = 'expubgo-preview-link-row'
  let previewLinkUrl = ''
  const injectPreviewLinkRow = () => {
    if (previewLinkUrl === '') return
    const host = document.querySelector<HTMLElement>('.js_preview_dialog_content')
    // 可见性判定用 getClientRects（display:none 无布局盒；不用 offsetParent，
    // fixed 恒 null——同 hasOpenDialog 的定则）
    if (host == null || host.getClientRects().length === 0) return
    if (document.getElementById(PREVIEW_LINK_ROW_ID) != null) return
    const row = document.createElement('div')
    row.id = PREVIEW_LINK_ROW_ID
    row.style.cssText = 'display:flex;justify-content:center;gap:10px;margin:14px 0 4px;'
    const mkLinkBtn = (label: string, primary: boolean, run: (btn: HTMLButtonElement) => void) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.textContent = label
      // 定宽 92px（2026-10-17 用户定则）：反馈文案换成「已复制/复制失败」时
      // 不许缩短（四字 13px + 原 18px×2 内边距 ≈ 88px，92 留余量），两钮同宽对称
      btn.style.cssText = 'flex:none;width:92px;height:30px;padding:0;border-radius:4px;cursor:pointer;font-size:13px;font-family:inherit;text-align:center;'
        + (primary ? 'border:1px solid #06ad56;background:#07c160;color:#fff;' : 'border:1px solid #dcdfe6;background:#fff;color:#333;')
      btn.onmouseenter = () => { if (!primary) btn.style.borderColor = '#c0c4cc' }
      btn.onmouseleave = () => { if (!primary) btn.style.borderColor = '#dcdfe6' }
      btn.onclick = () => { run(btn) }
      return btn
    }
    row.appendChild(mkLinkBtn('打开链接', true, () => { window.open(previewLinkUrl, '_blank', 'noopener') }))
    row.appendChild(mkLinkBtn('复制链接', false, async (btn) => {
      // 剪贴板双路线：navigator.clipboard 优先（点击自带用户激活），execCommand
      // + 离屏 textarea 兜底——同「获取源码」的既有写法
      let ok = false
      try {
        await navigator.clipboard.writeText(previewLinkUrl)
        ok = true
      } catch { ok = false }
      if (!ok) {
        try {
          const ta = document.createElement('textarea')
          ta.value = previewLinkUrl
          ta.style.cssText = 'position:fixed;left:-9999px;top:0;'
          document.body.appendChild(ta)
          ta.select()
          ok = document.execCommand('copy')
          ta.remove()
        } catch { ok = false }
      }
      const prev = defaultTo(btn.textContent, '复制链接')
      btn.textContent = ok ? '已复制' : '复制失败'
      window.setTimeout(() => { btn.textContent = prev }, 1000)
    }))
    host.appendChild(row)
    // 白框定高出框根修（2026-10-17 实测：.weui-desktop-dialog 钉 388px，内容
    // 区 overflow:visible，加行后底边越框 11.6px）——高度改 auto、用改前的
    // 实测高兜 min-height：不小于微信原设计（留白保持），只在装不下时变高。
    // 纯呈现改动；弹窗关闭随 DOM 销毁，幂等防重复取值（auto 后 rect 已非原高）
    const box = host.closest<HTMLElement>('.weui-desktop-dialog')
    if (box != null && box.style.height !== 'auto') {
      const designed = Math.round(box.getBoundingClientRect().height)
      box.style.setProperty('height', 'auto')
      if (designed > 0) box.style.setProperty('min-height', designed + 'px')
    }
    logDebug('预览链接', '弹窗链接钮已注入 url=' + previewLinkUrl.slice(0, 60) + '…')
  }
  document.addEventListener(PREVIEW_URL_EVENT, (event) => {
    try {
      const detail = JSON.parse((event as CustomEvent<string>).detail) as { url?: unknown }
      if (!isString(detail.url) || detail.url.length === 0) return
      previewLinkUrl = detail.url
    } catch { return }
    // scan 响应到达时弹窗必已开（请求就是弹窗发的），但内容区渲染可能再晚
    // 一拍——立即试注入，未命中再补几轮（弹窗被 Vue 重建后旧钮随容器消失）
    injectPreviewLinkRow()
    let rounds = 0
    const retry = setInterval(() => {
      rounds += 1
      injectPreviewLinkRow()
      if (document.getElementById(PREVIEW_LINK_ROW_ID) != null || rounds >= 6) clearInterval(retry)
    }, 300)
  })
  const buildTopBar = (): { left: HTMLElement; right: HTMLElement } => {
    // C 方案（2026-10-18）：不再搬任何微信原生节点——插入排/logo/账号区全部
    // 留在原生页头（.weui-desktop-head 本身就是 fixed 54px 横条），本容器只装
    // 「追加件」：格式切换钮 + 格式行宿主 + 三颗动作钮，挂进 .media_header_wrap。
    // 缘由（A/B 实锤，见 AGENTS.md）：插入排是微信插件视图（Vue 实例绑事件），
    // 搬家后点预览即被 destroyPluginViews 销毁且不重建；节点原地不动才安全
    // 左组（格式钮 + 格式行）：钉在 logo 之后、插入排之前——切换时格式条
    // 就在插入排的位置展开（2026-10-18 用户反馈「一点切换出来一大堆、逻辑乱」：
    // 旧实现把格式行塞进右侧追加件，891px 工具条在右边炸开）
    const left = document.createElement('div')
    left.id = 'expubgo-left-slot'
    left.style.cssText = 'display:flex;align-items:center;gap:2px;flex:none;margin-right:8px;'
    // 右组（三颗动作钮）：margin-left:auto 靠右，紧贴账号区头像
    const bar = document.createElement('div')
    bar.id = TOPBAR_ID
    bar.style.cssText = 'display:flex;align-items:center;gap:2px;flex:none;margin-left:8px;'
    // 「格式」切换钮（2026-10-17 用户定则）：钉在 logo 之后——其后插入排↔格式条
    // 互换不影响钮位，位置恒定好找；图标 = iconfont 双向切换箭头（用户换图，
    // 200 归一 16、清 t/class/p-id 杂属性，fill #333 随 path 自带）
    const fmtToggle = document.createElement('button')
    fmtToggle.type = 'button'
    fmtToggle.id = 'expubgo-format-toggle'
    fmtToggle.title = '切换到格式工具条（字号/加粗/颜色/行距等，含文档导入）'
    fmtToggle.innerHTML = '<svg width="16" height="16" viewBox="0 0 1024 1024" version="1.1" xmlns="http://www.w3.org/2000/svg" style="pointer-events:none;"><path d="M886.2 604.8H137.8c-22.1 0-40 17.9-40 40 0 8.4 2.6 16.2 7 22.6 1.9 4.5 4.8 8.7 8.4 12.4L289.5 856c7.8 7.8 18 11.7 28.3 11.7s20.5-3.9 28.3-11.7c15.6-15.6 15.6-40.9 0-56.6L231.3 684.8h654.8c22.1 0 40-17.9 40-40s-17.8-40-39.9-40zM137.8 419.2h748.4c22.1 0 40-17.9 40-40 0-8.4-2.6-16.2-7-22.6-1.4-3.3-3.4-6.5-5.8-9.5L769.2 170.9c-14-17.1-39.2-19.6-56.3-5.6-17.1 14-19.6 39.2-5.6 56.3l96.3 117.6H137.8c-22.1 0-40 17.9-40 40s17.9 40 40 40z" fill="#333333"/></svg>'
    fmtToggle.style.cssText = 'flex:none;display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;margin-left:8px;border:none;border-radius:4px;background:transparent;cursor:pointer;'
    fmtToggle.onmouseenter = () => { if (!formatMode) fmtToggle.style.background = '#f0f2f5' }
    fmtToggle.onmouseleave = () => { if (!formatMode) fmtToggle.style.background = 'transparent' }
    fmtToggle.onclick = () => { toggleFormatBar() }
    left.appendChild(fmtToggle)
    // 格式行宿主：UEditor 工具条（.edui-toolbar）搬入处，平时为空。
    // 工具条是 jQuery 体系、非 Vue 插件视图，搬家安全（预览实测无影响）
    const formatHost = document.createElement('div')
    formatHost.id = 'expubgo-format-host'
    formatHost.style.cssText = 'display:none;align-items:center;flex:none;min-width:0;'
    left.appendChild(formatHost)
    // 三颗动作钮 = 自绘图标 + 转调原生（2026-10-16 用户定则：图标化自绘、
    // 不影响原生功能）——真钮留在 #js_button_area（随 #bottom_main 整体隐藏），
    // 图标点击 .click() 真钮（span 壳内层 button 才是事件宿主，优先点它），
    // 弹窗/保存管线全走微信官方管线。观察器盯真钮 display/disabled/文案 →
    // 图标隐藏/置灰/tooltip 跟随——「状态实时同步」定则的延续；比旧版
    // 「节点搬家」少一套生命周期（不再搬走/搬回，Vue 重渲染零拉锯）
    const actionSlot = document.createElement('div')
    actionSlot.id = 'expubgo-action-slot'
    actionSlot.style.cssText = 'display:flex;align-items:center;gap:2px;flex:none;margin:0;'
    for (const def of ACTION_BTNS) {
      const b = document.createElement('button')
      b.type = 'button'
      b.title = def.title
      b.dataset.action = def.sel
      // 核心三钮放大（2026-10-17 用户定则：发表/预览/保存是核心按钮）：40×34
      // 钮 + 20px 图标（其余工具钮仍 28px 高 13px 字），svg 自包含整段注入
      b.style.cssText = 'flex:none;display:inline-flex;align-items:center;justify-content:center;width:40px;height:34px;border:none;border-radius:6px;background:transparent;color:#333;cursor:pointer;padding:0;font-family:inherit;'
      b.innerHTML = def.svg
      b.onmouseenter = () => { b.style.background = '#f0f2f5' }
      b.onmouseleave = () => { b.style.background = 'transparent' }
      b.onclick = () => {
        const native = nativeActionBtn(def.sel)
        if (native == null) {
          flashTopBtn(b, false)
          return
        }
        // 动作钮流程同样必须在原生位跑（2026-10-16 实锤：挂栏态点预览 →
        // 渲染管线 renderIconTips 崩〔脏补丁〕→ 序列化参数损坏 → 服务端
        // ret=200002「参数错误」）——先软还原再转调。预览/发表会弹**真**
        // 弹窗（hasOpenDialog 可见），对账在弹窗期间不抢收、关闭后自动
        // 收回；保存无弹窗，走默认 2.5s 保持
        // 软还原失败不得阻断转调（2026-10-17 用户实锤「保存后预览窗口不弹」：
        // 保存触发的微信重渲染会打断还原链——try 包住，还原尽人事、原生点击
        // 必须照发）
        try { unstowForNativeFlow('动作钮转调 ' + def.title) } catch { /* 重渲染后链断——跳过还原继续转调 */ }
        // 三钮统一转圈（2026-10-17 用户定则：旋转=正在处理，命中不用闪色）。
        // 完成信号按 spinWatch 分流（见 ACTION_BTNS 注释）；stopSpin 幂等，
        // 先到的收口、后到的空转
        ensureSpinKeyframes()
        b.dataset.spinning = '1'
        b.innerHTML = SPINNER_SVG
        if (def.spinWatch === 'outcome') {
          // 保存走成败感知（与导入保存流程同款 triggerWechatSave：自带找钮 +
          // 点击 + toast/内容变化判定，此处不再自点真钮防双击）。先取基线再
          // 触发，内容变化早退才有对照；转圈持续到 outcome 落定——saved 绿勾
          // 1.2s / rejected 红叉 2.5s 且 title 带拒绝提示原文 / clicked（约 3
          // 秒无内容变化，无结论）恢复原图标了事；15s 与 triggerWechatSave
          // 超时同量级
          void (async () => {
            const baseline = await getEditorHtml()
            const res = await triggerWechatSave(15000, baseline === '' ? void 0 : baseline)
            stopSpin(b, def.svg)
            logDebug('动作钮', '保存结果 outcome=' + res.outcome + ' toast=' + res.toast + (res.notes.length > 0 ? ' notes=' + res.notes.join('｜') : ''))
            if (res.outcome === 'saved') {
              b.innerHTML = OK_SVG
              if (res.toast !== '') b.title = res.toast
              setTimeout(() => { if (b.dataset.spinning !== '1') b.innerHTML = def.svg }, 1200)
            } else if (res.outcome === 'rejected') {
              b.innerHTML = ERR_SVG
              b.title = res.toast !== '' ? res.toast : '保存被拒（未捕获提示原文）'
              setTimeout(() => { if (b.dataset.spinning !== '1') b.innerHTML = def.svg }, 2500)
            } else if (res.outcome === 'no-button') {
              flashTopBtn(b, false)
            }
          })()
          return
        }
        setTimeout(() => { stopSpin(b, def.svg) }, 6000)
        if (def.spinWatch === 'dialog') {
          const spinPoll = setInterval(() => {
            if (b.dataset.spinning !== '1' || hasOpenDialog()) {
              clearInterval(spinPoll)
              stopSpin(b, def.svg)
              // C 方案下插入排原地不动、预览不再破坏它——关弹窗无需任何恢复动作
            }
          }, 150)
        }
        native.click()
        // 命中不闪绿（2026-10-17 用户定则）：预览/发表点击后原生弹窗即时可见、
        // 保存有转圈，闪绿属冗余噪声；红闪（原生钮没找到）保留——静默失败要留信号
      }
      actionSlot.appendChild(b)
    }
    bar.appendChild(actionSlot)
    // 末位槽位：原生第一栏账号区整块搬家到此（moveNativeAccount）——第一栏
    // 右侧整块 = .js_header_account（文档导入 + 模板合规项 + 头像/昵称/类型 +
    // 账号下拉），整块搬保住锚定在该节点上的原生下拉交互（2026-10-17 用户
    // 需求：第一栏并入新版顶栏）
    return { left, right: bar }
  }
  // 追加件挂载（C 方案）：只做「追加」不做「搬家」——挂进原生页头的 flex 行，
  // 排在账号区之前（动作钮/格式钮位于插入排与头像之间）。Vue 重渲染若把它摘掉，
  // 重试循环/resize/observer 会再次挂回（幂等）
  const anchorTopBar = () => {
    const wrap = document.querySelector<HTMLElement>('.media_header_wrap')
    if (wrap == null) return
    const strip = wrap.querySelector<HTMLElement>('.media_list_box')
    const left = document.getElementById('expubgo-left-slot')
    if (left != null && left.parentElement !== wrap) {
      if (strip != null) wrap.insertBefore(left, strip)
      else wrap.insertBefore(left, wrap.firstChild)
      logDebug('顶栏', '左组（格式钮 + 格式行）已挂入页头')
    }
    const bar = document.getElementById(TOPBAR_ID)
    if (bar != null && bar.parentElement !== wrap) {
      const account = wrap.querySelector<HTMLElement>('.js_header_account')
      if (account != null) wrap.insertBefore(bar, account)
      else wrap.appendChild(bar)
      logDebug('顶栏', '右组（动作钮）已挂入页头')
    }
  }
  const applyBarLayout = () => {
    anchorTopBar()
    // 格式模式断点续搬：微信若重建了工具条，保持当前模式的显隐状态
    if (formatMode) {
      moveFormatToolbar()
      moveImportChip()
      document.getElementById('expubgo-format-host')?.style.setProperty('margin-left', '10px')
      const strip = document.querySelector<HTMLElement>('.media_header_wrap .media_list_box')
      if (strip != null) strip.style.setProperty('display', 'none', 'important')
    } else {
      // 插入模式：账号区导入 chip 藏起（仅格式模式出现，2026-10-17 用户定则）
      suppressAccountImportChip()
      // 残留行自愈：UEditor 保存后重建的 toolbar 行若落进宿主会撑爆布局
      if (document.querySelector('#expubgo-format-host .edui-toolbar') != null) resetFormatHost()
    }
    syncActionIcons()
  }
  const debouncedAnchorTopBar = debounce(applyBarLayout, 200)
  let topBarRetry: ReturnType<typeof setInterval> | null = null
  const showTopBar = () => {
    if (document.getElementById(TOPBAR_ID) != null) return
    const wrap = document.querySelector<HTMLElement>('.media_header_wrap')
    const built = buildTopBar()
    if (wrap != null) {
      const strip = wrap.querySelector<HTMLElement>('.media_list_box')
      if (strip != null) wrap.insertBefore(built.left, strip)
      else wrap.insertBefore(built.left, wrap.firstChild)
      const account = wrap.querySelector<HTMLElement>('.js_header_account')
      if (account != null) wrap.insertBefore(built.right, account)
      else wrap.appendChild(built.right)
    } else {
      // 页头还没渲染出来——临时挂 body，重试循环里 anchorTopBar 会迁入
      document.body.appendChild(built.left)
      document.body.appendChild(built.right)
    }
    anchorTopBar()
    // 编辑器分片异步渲染——挂载时卡片可能还没出现（锚定落兜底值），重试几轮校准
    let rounds = 0
    topBarRetry = setInterval(() => {
      applyBarLayout()
      rounds += 1
      if (rounds >= 10 && topBarRetry != null) {
        clearInterval(topBarRetry)
        topBarRetry = null
      }
    }, 600)
    window.addEventListener('resize', debouncedAnchorTopBar)
    watchActionIcons()
    ensureBarNativeStyle()
    watchAccountChip()
    // 宿主观察器：非格式模式下宿主一旦出现任何 .edui-toolbar（UEditor 保存后
    // 重建会直接塞进来），立即复位——否则新行 display:flex 撑爆整条布局
    const hostEl = document.getElementById('expubgo-format-host')
    if (hostEl != null) {
      formatHostObs = new MutationObserver(() => {
        if (formatMode) return
        const host = document.getElementById('expubgo-format-host')
        if (host != null && host.querySelector('.edui-toolbar') != null) resetFormatHost()
      })
      formatHostObs.observe(hostEl, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] })
    }
  }
  let formatHostObs: MutationObserver | null = null
  const hideTopBar = () => {
    if (topBarRetry != null) {
      clearInterval(topBarRetry)
      topBarRetry = null
    }
    unwatchActionIcons()
    unwatchInsertStrip()
    unwatchHomeBox()
    unwatchAccountChip()
    formatHostObs?.disconnect()
    formatHostObs = null
    insertReflowObs?.disconnect()
    insertReflowObs = null
    stopTooltipGuard()
    stopPopupClampGuard()
    stopFormatDiag()
    unwidenComboxHotArea()
    removeBarNativeStyle()
    window.removeEventListener('resize', debouncedAnchorTopBar)
    document.getElementById(TOPBAR_ID)?.remove()
    document.getElementById('expubgo-left-slot')?.remove()
  }
  // 原生公众号 Logo 搬家：.weui-desktop-logo 整壳（含 weui-desktop-logo__inner 锚点）从
  // 被隐藏的页头搬进横条首位；点击回 MP 首页的原生行为原样保留（节点搬家，同底栏按钮）
  let logoHomeParent: Node | null = null
  let logoHomeNext: Node | null = null
  const moveNativeLogo = () => {
    const slot = document.querySelector<HTMLElement>('#expubgo-logo-slot')
    if (slot == null) return
    const logo = document.querySelector<HTMLElement>('.weui-desktop-logo') || document.querySelector<HTMLElement>('.weui-desktop-logo__inner')
    if (logo == null || logo.parentElement === slot) return
    if (logoHomeParent == null) {
      logoHomeParent = logo.parentElement
      logoHomeNext = logo.nextSibling
    }
    for (const old of [...slot.children]) old.remove()
    // 原生壳是 h1，锚点为空元素、Logo 是其 CSS 背景图（weui-desktop-logo__inner 固定
    // 240×40 背景盒）——钳外层无效。h1 换同 class 的 div（2026-10-15 用户定则）；锚点
    // 等比缩到高 20（240×40 是 6:1 → 宽 120）+ background-size:contain
    let host: HTMLElement = logo
    if (logo.tagName.toLowerCase() === 'h1') {
      const div = document.createElement('div')
      div.className = logo.className
      logo.replaceWith(div)
      while (logo.firstChild != null) div.appendChild(logo.firstChild)
      host = div
    }
    host.style.setProperty('margin', '0', 'important')
    host.style.setProperty('height', '25px', 'important')
    host.style.setProperty('display', 'flex', 'important')
    host.style.setProperty('align-items', 'center', 'important')
    const anchor = host.querySelector<HTMLElement>('.weui-desktop-logo__inner')
    if (anchor != null) {
      anchor.style.setProperty('display', 'block', 'important')
      anchor.style.setProperty('width', '150px', 'important')
      anchor.style.setProperty('height', '25px', 'important')
      anchor.style.setProperty('background-size', 'contain', 'important')
      anchor.style.setProperty('background-repeat', 'no-repeat', 'important')
      anchor.style.setProperty('background-position', 'center center', 'important')
    }
    slot.appendChild(host)
  }
  const restoreNativeLogo = () => {
    const slot = document.querySelector<HTMLElement>('#expubgo-logo-slot')
    if (slot == null || slot.firstElementChild == null) return
    const logo = slot.firstElementChild
    if (logoHomeParent == null) return
    if (logoHomeNext != null && logoHomeNext.parentElement === logoHomeParent) logoHomeParent.insertBefore(logo, logoHomeNext)
    else logoHomeParent.appendChild(logo)
  }
  // 原生第一栏账号区搬家（2026-10-17）：第一栏右侧整块 .js_header_account
  // （文档导入 + 模板合规项 tpl_item.legalCheck + weui-desktop-account 头像/
  // 昵称/类型 + 账号下拉：账号详情/认证详情/功能设置/切换账号/退出登录）从被
  // 隐藏的 #header 搬进横条末位。整块搬而非逐项转调：账号下拉是锚定在该节点
  // 上的原生交互，搬走节点锚点跟着走、功能原样——同 logo 搬家模式；原生块
  // 实测 365×36，横条 50px 放得下，内部布局全留微信自己的，只钳外距
  let accountHomeParent: Node | null = null
  let accountHomeNext: Node | null = null
  const moveNativeAccount = () => {
    const slot = document.querySelector<HTMLElement>('#expubgo-account-slot')
    if (slot == null) return
    const acct = document.querySelector<HTMLElement>('.js_header_account')
    if (acct == null || acct.parentElement === slot) return
    if (accountHomeParent == null) {
      accountHomeParent = acct.parentElement
      accountHomeNext = acct.nextSibling
    }
    for (const old of [...slot.children]) old.remove()
    // 钳横排（2026-10-17 实测）：原生块三子元素按文档流纵向堆叠 = 54px 装不进
    // 51px 横条（上冒 2px 下超 1.6px）；display:flex 横排后高取子项最大 32px，
    // 文档导入 chip 与账号行并排居中，下拉锚定不受影响
    acct.style.setProperty('margin', '0', 'important')
    acct.style.setProperty('display', 'flex', 'important')
    acct.style.setProperty('align-items', 'center', 'important')
    acct.style.setProperty('gap', '10px', 'important')
    slot.appendChild(acct)
  }
  const restoreNativeAccount = () => {
    const slot = document.querySelector<HTMLElement>('#expubgo-account-slot')
    if (slot == null || slot.firstElementChild == null) return
    const acct = slot.firstElementChild
    if (accountHomeParent == null) return
    if (accountHomeNext != null && accountHomeNext.parentElement === accountHomeParent) accountHomeParent.insertBefore(acct, accountHomeNext)
    else accountHomeParent.appendChild(acct)
  }
  // 原生第一栏插入排搬家（2026-10-17 用户定则：第一行的插入排才是重点）：
  // .media_list_box（图片/视频/音频/超链接/投票/小程序/视频号/搜索/模板）从被
  // 隐藏的 #header 搬进横条次位。图片/音频是 tpl_item_dropdown 锚定下拉——
  // 代理点击会把弹层甩到隐藏钮的 0,0 锚点，只有整排搬才保得住锚定与功能。
  // 全排 9 项带图标文字，实测高 ~32px，50px 横条直落位，内部布局全留原生
  let insertHomeParent: Node | null = null
  let insertHomeNext: Node | null = null
  // 现场快照（日志用）：全文档所有 .media_list_box 的位置 + 子项数 + 是否替身
  // ——用户排障时一眼看出「微信有没有重建、建到哪、有没有内容」
  const stripSnapshot = (): string => {
    const boxes = [...document.querySelectorAll<HTMLElement>('.media_list_box')].map(b => {
      const where = b.parentElement?.id || String(b.parentElement?.className || '').slice(0, 18)
      return where + ':' + b.children.length + (b.classList.contains('expubgo-decoy') ? '(替身)' : '')
    })
    return 'boxes=[' + (boxes.join(', ') || '无') + ']'
  }
  // 空壳送回原位（2026-10-17 用户定则「不要刷新、多打日志」）：微信的 mount
  // 需要一个在原位的容器；空壳留在横条里会让它找不到挂载点。全程 logDebug
  const sendShellHome = (shell: HTMLElement, why: string) => {
    const home = insertHomeParent instanceof HTMLElement ? insertHomeParent : null
    if (home == null) { logDebug('顶栏', why + '：原位不可用，只能留在槽里'); return }
    shell.dataset.expubgoShell = '1'
    shell.style.removeProperty('display')
    shell.style.removeProperty('min-width')
    if (insertHomeNext != null && insertHomeNext.parentElement === home) home.insertBefore(shell, insertHomeNext)
    else home.appendChild(shell)
    logDebug('顶栏', why + ' → 空壳送回原位（等微信回填）· ' + stripSnapshot())
  }
  const moveNativeInsertBar = () => {
    const slot = document.querySelector<HTMLElement>('#expubgo-insert-slot')
    if (slot == null) return
    // 只搬「有内容」的插入排（2026-10-17 自伤修复）：空壳一律留在原位给微信当
    // 挂载点。之前候选不要求 children>0，applyBarLayout 会把刚送回原位的空壳
    // 又吸回横条——守望永远看到空壳，自愈死循环
    const populated = [...document.querySelectorAll<HTMLElement>('.media_list_box')]
      .find(el => el.parentElement !== slot && el.children.length > 0)
    if (populated == null) {
      const shell = [...slot.querySelectorAll<HTMLElement>('.media_list_box')].find(el => el.children.length === 0)
      if (shell != null) sendShellHome(shell, '槽内仅剩空壳')
      return
    }
    const wasDecoy = populated.classList.contains('expubgo-decoy')
    const home = populated.parentElement
    if (insertHomeParent == null) {
      insertHomeParent = populated.parentElement
      insertHomeNext = populated.nextSibling
    }
    if (wasDecoy) {
      populated.classList.remove('expubgo-decoy')
      populated.style.removeProperty('display')
    }
    delete populated.dataset.expubgoShell
    populated.style.setProperty('margin', '0', 'important')
    populated.style.setProperty('min-width', '0', 'important')
    populated.style.setProperty('display', 'flex', 'important')
    populated.style.setProperty('align-items', 'center', 'important')
    slot.appendChild(populated)
    logDebug('顶栏', '插入排搬入横条 ' + populated.querySelectorAll('.tpl_item').length + ' 项（来源='
      + (wasDecoy ? '替身' : String(home?.className || '').slice(0, 24)) + '）')
    // 原位替身（同 class 空壳、隐藏）：微信 mount 有挂载点不崩；若微信把内容
    // 回填进替身，守望链按「有内容的 decoy」接回横条、再留新替身——自洽循环
    if (home != null && home.querySelector(':scope > .media_list_box') == null) {
      const decoy = document.createElement('div')
      decoy.className = 'media_list_box expubgo-decoy'
      decoy.style.display = 'none'
      if (insertHomeNext != null && insertHomeNext.parentElement === home) home.insertBefore(decoy, insertHomeNext)
      else home.appendChild(decoy)
      logDebug('顶栏', '原位留替身（挂载点）')
    }
  }
  const restoreNativeInsertBar = () => {
    // 槽里可能同时住着插入排与格式行（切换态），按类名取而非 firstElementChild
    const slot = document.querySelector<HTMLElement>('#expubgo-insert-slot')
    const strip = slot?.querySelector<HTMLElement>('.media_list_box')
    if (strip == null) return
    if (insertHomeParent == null) return
    // 先撤原位替身（还原时真身回原位，替身完成使命）
    for (const decoy of document.querySelectorAll('.media_list_box.expubgo-decoy')) decoy.remove()
    if (insertHomeNext != null && insertHomeNext.parentElement === insertHomeParent) insertHomeParent.insertBefore(strip, insertHomeNext)
    else insertHomeParent.appendChild(strip)
    strip.style.removeProperty('display')
    strip.style.removeProperty('min-width')
    // 响应式隐藏的 chip 一并解除（回原生位要完整）
    for (const item of strip.querySelectorAll<HTMLElement>('.tpl_item')) item.style.removeProperty('display')
  }
  // ── 格式工具条切换（2026-10-17 用户需求：点一下换成原生第二行）──搬
  // `.edui-toolbar` 行本体（31 项：撤销/字形/字号/颜色/对齐/行距/列表/表格/
  // 引用/表情…）进插入槽。UEditor 是 jQuery 体系、工具条构建后不再整树重渲染
  // ——比 Vue 管的插入排稳；字号/颜色等弹层（edui-popup）挂在各按钮内部，
  // 随行搬家锚定不丢（实测行高 30px，整壳 44px）。切换 = 两行同槽互斥显隐
  let formatMode = false
  let formatHomeParent: Node | null = null
  let formatHomeNext: Node | null = null
  const moveFormatToolbar = () => {
    const slot = document.querySelector<HTMLElement>('#expubgo-format-host')
    if (slot == null) return
    const row = document.querySelector<HTMLElement>('.edui-editor-toolbarboxouter .edui-toolbar')
    if (row == null || row.parentElement === slot) return
    if (formatHomeParent == null) {
      formatHomeParent = row.parentElement
      formatHomeNext = row.nextSibling
    }
    // UEditor 按钮是 float 布局：width:auto 容器里 float 不贡献宽（塌成 0），
    // 钳 flex 让按钮变 flex item 横排——宽度收成内容宽、高度 30px 直落位。
    // gap 松间距（2026-10-17 用户实测反馈「挤在一起」）：31 项挤 651px 每颗
    // 仅 21px，钳 8px 呼吸感（总宽 ~900px，横条余量 ~1220px 装得下）
    row.style.setProperty('margin', '0', 'important')
    row.style.setProperty('display', 'flex', 'important')
    row.style.setProperty('align-items', 'center', 'important')
    row.style.setProperty('flex-wrap', 'nowrap', 'important')
    row.style.setProperty('width', 'auto', 'important')
    row.style.setProperty('gap', '8px', 'important')
    slot.appendChild(row)
  }
  // 宿主复位（2026-10-18 保存后布局被撑爆的根修）：UEditor 会在保存等时机**重建**
  // 一根新的 .edui-toolbar——旧行被隐藏后新行留在宿主里 display:flex（832px），
  // 把插入排/动作钮顶出屏。复位 = 所有行送回原位（祖先断开则删孤儿）、宿主收起。
  // 幂等；由「关格式模式」「applyBarLayout 非格式分支」「宿主观察器」三处调用
  const resetFormatHost = () => {
    const host = document.getElementById('expubgo-format-host')
    if (host == null) return
    for (const row of [...host.querySelectorAll<HTMLElement>('.edui-toolbar')]) {
      const home = formatHomeParent instanceof HTMLElement && formatHomeParent.isConnected ? formatHomeParent : null
      if (home != null) {
        if (formatHomeNext != null && formatHomeNext.parentElement === home) home.insertBefore(row, formatHomeNext)
        else home.appendChild(row)
        row.style.removeProperty('display')
      } else {
        row.remove()
      }
    }
    host.style.removeProperty('margin-left')
    host.style.setProperty('display', 'none')
    restoreNativeImportChip()
    logDebug('顶栏', '格式宿主复位（行归位/清孤儿）')
  }
  const restoreNativeFormatToolbar = () => {
    const slot = document.querySelector<HTMLElement>('#expubgo-format-host')
    const row = slot?.querySelector<HTMLElement>('.edui-toolbar')
    if (row == null || formatHomeParent == null) return
    if (formatHomeNext != null && formatHomeNext.parentElement === formatHomeParent) formatHomeParent.insertBefore(row, formatHomeNext)
    else formatHomeParent.appendChild(row)
    row.style.removeProperty('display')
    row.style.removeProperty('align-items')
    row.style.removeProperty('flex-wrap')
    row.style.removeProperty('width')
    row.style.removeProperty('gap')
    row.style.removeProperty('margin')
    stopTooltipGuard()
    formatMode = false
  }
  // 格式模式 tooltip 钉底（2026-10-17 终版）：微信工具条 hover 黑提示是页面级
  // `.tooltip` 单例（fixed/absolute 漂移、top/transform 混用、且可能每次 hover
  // 重建节点）——JS 判定式翻转打不全（用户实锤「还是在上面」）。改为格式模式
  // 期间注入 CSS 无条件钉死：fixed + top:56px（横条底 51 下方）+ 废 transform，
  // left 保留微信随按钮写的 x；箭头指错方向一并藏。CSS important 压制一切
  // inline 写法，首帧即正确、零闪烁；退出格式模式移除样式块即还原
  const TOOLTIP_FIX_STYLE_ID = 'expubgo-tooltip-fix'
  const startTooltipGuard = () => {
    if (document.getElementById(TOOLTIP_FIX_STYLE_ID) != null) return
    const st = document.createElement('style')
    st.id = TOOLTIP_FIX_STYLE_ID
    st.textContent = '.tooltip{position:fixed!important;top:56px!important;transform:none!important}.tooltip_arrow{display:none!important}'
    document.head.appendChild(st)
  }
  const stopTooltipGuard = () => { document.getElementById(TOOLTIP_FIX_STYLE_ID)?.remove() }
  // dev 诊断埋点（2026-10-17 用户排障「字号/表情点击不弹」，自动化环境复现
  // 失败改为真实环境取证）：格式模式期间 ①捕获阶段监听 mousedown/mouseup/
  // click/mouseover，命中 fontsize/mpemotion 两颗钮（含其弹层）即打日志；
  // ②两颗钮 + 其弹层全部实例挂属性观察器，display/class 变化逐条留痕；
  // ③body childList 盯新增的弹层类节点（万一真面板是点击时另起炉灶建的）。
  // 产出前缀 [ExPubPlugin-Dev][格式诊断]，dev 构建 + 格式模式点击后用面板
  // dev 钮「复制全部 console」整段回收
  let formatDiagCleanups: Array<() => void> = []
  const FORMAT_DIAG_BTNS = '.edui-for-fontsize, .edui-for-mpemotion'
  const stopFormatDiag = () => {
    for (const fn of formatDiagCleanups) fn()
    formatDiagCleanups = []
  }
  const instrumentFormatDiag = () => {
    if (!import.meta.env.DEV) return
    stopFormatDiag()
    const whereOf = (el: Element | null): string => {
      const hit = el?.closest(FORMAT_DIAG_BTNS)
      if (hit == null) return ''
      const key = defaultTo((String(hit.className).match(/edui-for-([\w-]+)/) || [])[1], '?')
      const kind = hit.classList.contains('edui-popup') ? '弹层' : hit.classList.contains('edui-combox') ? 'combox钮' : hit.classList.contains('edui-splitbutton') ? 'split钮' : '钮'
      return key + '(' + kind + ')'
    }
    for (const type of ['mousedown', 'mouseup', 'click', 'mouseover']) {
      const h = (ev: Event) => {
        const target = ev.target
        if (!(target instanceof Element)) return
        const where = whereOf(target)
        if (where === '') return
        logDebug('格式诊断', type + ' → ' + where + ' · target=' + String(target.className).slice(0, 44))
      }
      document.addEventListener(type, h, true)
      formatDiagCleanups.push(() => document.removeEventListener(type, h, true))
    }
    for (const el of document.querySelectorAll<HTMLElement>(FORMAT_DIAG_BTNS)) {
      const key = defaultTo((String(el.className).match(/edui-for-([\w-]+)/) || [])[1], '?')
      const kind = el.classList.contains('edui-popup') ? '弹层' : '钮'
      const obs = new MutationObserver(() => {
        // 带 rect + 子项数（2026-10-17 第二轮取证）：区分「开了但位置飞了」
        // （rect 在屏幕外/0×0）vs「开了但内容空」（子项=0）——上一轮日志只
        // 有 display 判不出「更多的都没了」是哪种
        const r = el.getBoundingClientRect()
        logDebug('格式诊断', key + '(' + kind + ') 状态变 display=' + getComputedStyle(el).display
          + ' rect=' + Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height)
          + ' 子项=' + el.children.length
          + ' class=' + String(el.className).replace(/edui-(default|box)\s*/g, '').slice(0, 40))
      })
      obs.observe(el, { attributes: true, attributeFilter: ['style', 'class'] })
      formatDiagCleanups.push(() => obs.disconnect())
    }
    const bodyObs = new MutationObserver((muts) => {
      for (const m of muts) {
        for (const n of m.addedNodes) {
          if (!(n instanceof HTMLElement)) continue
          const cls = String(n.className)
          if (/edui-popup|emotion|emoji/i.test(cls)) logDebug('格式诊断', 'body 新增节点: ' + n.tagName + '.' + cls.slice(0, 60))
        }
      }
    })
    bodyObs.observe(document.body, { childList: true })
    formatDiagCleanups.push(() => bodyObs.disconnect())
    logDebug('格式诊断', '埋点就绪：事件捕获 ×4 + fontsize/mpemotion 属性观察 + body 新增监控')
  }
  // combox 热区扩展（2026-10-17 真实环境日志实锤）：字号等 combox 的开合只
  // 绑在右侧 edui-arrow 小箭头（几像素），中部 edui-wx-input 区点击被吞——
  // 点中部「不弹出」即此。整钮点击转发箭头（微信自己的 handler 保语义）；
  // 只管 combox（字号/对齐/列表/图片浮动，中部纯显示当前值），splitbutton
  // （颜色/表情，主体有独立命令）与 menubutton 不动。随格式模式挂/摘
  let comboxHotCleanups: Array<() => void> = []
  const unwidenComboxHotArea = () => {
    for (const fn of comboxHotCleanups) fn()
    comboxHotCleanups = []
  }
  const widenComboxHotArea = () => {
    unwidenComboxHotArea()
    const row = document.querySelector<HTMLElement>('#expubgo-format-host .edui-toolbar')
    if (row == null) return
    for (const combox of [...row.querySelectorAll<HTMLElement>('.edui-combox')]) {
      const forward = (ev: MouseEvent) => {
        // 箭头自身点击走微信原生 handler，不转发防双触发
        if (ev.target instanceof Element && ev.target.closest('.edui-arrow') != null) return
        const arrow = combox.querySelector<HTMLElement>('.edui-arrow')
        if (arrow == null) return
        logDebug('格式诊断', 'combox 热区转发 → arrow（原命中=' + String((ev.target as HTMLElement).className).slice(0, 30) + '）')
        // 只合成 click 一个：UEditor 是 mousedown toggle + click toggle 双驱动，
        // 三个全转发会双 toggle 抵消成「闪一下没反应」（2026-10-17 日志实锤
        // 21:43:37.549 none → 37.646 block 空转）
        arrow.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      }
      combox.addEventListener('click', forward)
      comboxHotCleanups.push(() => combox.removeEventListener('click', forward))
    }
  }
  // 格式模式弹层视口钳制（2026-10-17 排查「点表情看不到弹窗」）：表情面板
  // 473px 宽 top-right 锚定向右展开，窄视口（< ~1500px）下右缘开在屏外——
  // 「开了但看不见」。轮询行内可见弹层，右/下缘越出视口即平移回屏（只改
  // left/top 呈现，不动微信开合状态机）；弹层关闭时清掉我们的钳制——
  // inline important 会盖住微信下次开层写的新坐标，不清会残留错位
  let popupClampGuard: ReturnType<typeof setInterval> | null = null
  const stopPopupClampGuard = () => {
    if (popupClampGuard != null) {
      clearInterval(popupClampGuard)
      popupClampGuard = null
    }
  }
  const startPopupClampGuard = () => {
    if (popupClampGuard != null) return
    popupClampGuard = setInterval(() => {
      const slot = document.querySelector<HTMLElement>('#expubgo-format-host')
      if (slot == null) return
      for (const p of slot.querySelectorAll<HTMLElement>('.edui-popup')) {
        if (getComputedStyle(p).display === 'none') {
          if (p.style.getPropertyPriority('left') === 'important') p.style.removeProperty('left')
          if (p.style.getPropertyPriority('top') === 'important') p.style.removeProperty('top')
          continue
        }
        const r = p.getBoundingClientRect()
        if (r.width === 0 || r.height === 0) continue
        if (r.right > window.innerWidth) {
          p.style.setProperty('left', Math.max(8, window.innerWidth - r.width - 12) + 'px', 'important')
          logDebug('格式诊断', '弹层右缘出屏 ' + Math.round(r.right - window.innerWidth) + 'px，已钳回屏内')
        }
        if (r.bottom > window.innerHeight) {
          p.style.setProperty('top', Math.max(52, window.innerHeight - r.height - 12) + 'px', 'important')
        }
      }
    }, 120)
  }
  const toggleFormatBar = () => {
    const slot = document.querySelector<HTMLElement>('#expubgo-format-host')
    if (slot == null) return
    formatMode = !formatMode
    const btn = document.getElementById('expubgo-format-toggle')
    if (btn != null) btn.style.background = formatMode ? '#e1e4e8' : 'transparent'
    // 原生插入排原地显隐（C 方案：只改 display，不搬节点——搬动会被预览销毁）
    const nativeStrip = document.querySelector<HTMLElement>('.media_header_wrap .media_list_box')
    if (formatMode) {
      moveFormatToolbar()
      moveImportChip()
      startTooltipGuard()
      startPopupClampGuard()
      instrumentFormatDiag()
      widenComboxHotArea()
      // 格式行与切换钮留 10px 呼吸（2026-10-18 用户反馈「左边贴着切换钮太近」）
      slot.style.setProperty('display', 'flex')
      slot.style.setProperty('margin-left', '10px')
      if (nativeStrip != null) nativeStrip.style.setProperty('display', 'none', 'important')
      const row = slot.querySelector<HTMLElement>('.edui-toolbar')
      if (row != null) row.style.display = 'flex'
    } else {
      stopTooltipGuard()
      stopPopupClampGuard()
      unwidenComboxHotArea()
      resetFormatHost()
      if (nativeStrip != null) nativeStrip.style.removeProperty('display')
    }
  }
  // 文档导入 chip 挪进格式模式（2026-10-17 用户定则）：`.media_extra_list`
  // （账号块里的 文档导入 入口）从账号区搬到格式行尾——只随格式模式出现；
  // 还原回账号块原位。chip 自带 hover/弹层交互，整块搬保功能
  let importHomeParent: Node | null = null
  let importHomeNext: Node | null = null
  const moveImportChip = () => {
    const slot = document.querySelector<HTMLElement>('#expubgo-format-host')
    if (slot == null) return
    const chip = document.querySelector<HTMLElement>('.js_header_account .media_extra_list')
    if (chip == null) return
    // display 用 inline !important 压制：chip 仍归微信 Vue 管，v-show 类绑定在
    // 重渲染时会就地写回 display:none（普通内联写法打不过，实测被写回隐藏）
    if (chip.parentElement === slot) {
      chip.style.setProperty('display', 'block', 'important')
      return
    }
    if (importHomeParent == null) {
      importHomeParent = chip.parentElement
      importHomeNext = chip.nextSibling
    }
    chip.style.setProperty('margin', '0 0 0 10px', 'important')
    chip.style.setProperty('display', 'block', 'important')
    // 宽度双钳（实测 block 后仍收缩 28px——内层 64×24 真 chip 是定宽盒不贡献
    // max-content，微信侧另有定宽来源）：width:auto 解除 + min-width 70 兜住
    chip.style.setProperty('width', 'auto', 'important')
    chip.style.setProperty('min-width', '70px', 'important')
    // 微信给 .media_extra_item 用 display:list-item（列表语义），flex 槽里收缩成
    // 28px 把内层 64×24 的真 chip 挤溢出——钳 block 让宽度由内容撑开
    chip.querySelector<HTMLElement>('.media_extra_item')?.style.setProperty('display', 'block', 'important')
    slot.appendChild(chip)
  }
  const restoreNativeImportChip = () => {
    const slot = document.querySelector<HTMLElement>('#expubgo-format-host')
    const chip = slot?.querySelector<HTMLElement>('.media_extra_list')
    if (chip == null || importHomeParent == null) return
    if (importHomeNext != null && importHomeNext.parentElement === importHomeParent) importHomeParent.insertBefore(chip, importHomeNext)
    else importHomeParent.appendChild(chip)
    chip.style.removeProperty('display')
    chip.style.removeProperty('margin')
    chip.style.removeProperty('width')
    chip.style.removeProperty('min-width')
    chip.querySelector<HTMLElement>('.media_extra_item')?.style.removeProperty('display')
  }
  // 导入 chip 防重冒（2026-10-17 用户实锤「导入反复出现在保存钮右边」）：
  // ①初始态就要藏——插入模式下 chip 留在账号区（动作钮右侧）常显；②chip 仍
  // 归微信 Vue 管，重渲染会在账号区**原位重建**新 media_extra_list（搬走的
  // 是旧节点）→ 新 chip 再冒出来。压制 = 非格式模式一律藏账号区 chip；观察
  // 器盯账号区重建，格式模式则自动搬最新进槽
  const suppressAccountImportChip = () => {
    if (formatMode) return
    for (const chip of document.querySelectorAll<HTMLElement>('.js_header_account .media_extra_list')) {
      chip.style.setProperty('display', 'none', 'important')
    }
  }
  let importChipObs: MutationObserver | null = null
  const watchAccountChip = () => {
    if (importChipObs != null) return
    const slot = document.querySelector<HTMLElement>('.js_header_account')
    if (slot == null) return
    importChipObs = new MutationObserver(() => {
      const chip = slot.querySelector<HTMLElement>('.media_extra_list')
      if (chip == null) return
      if (formatMode) {
        moveImportChip()
      } else {
        suppressAccountImportChip()
        logDebug('顶栏', '账号区重建的文档导入 chip 已压制（仅格式模式出现）')
      }
    })
    importChipObs.observe(slot, { childList: true, subtree: true })
  }
  const unwatchAccountChip = () => {
    importChipObs?.disconnect()
    importChipObs = null
  }
  // 插入排自愈（2026-10-17 用户定则：**绝不刷新页面**，全程 console.log 取证）：
  // 实锤链条——点预览 → 微信 destroyPluginViews 主动 remove 插件视图
  // （.media_list_box_inner）→ 弹窗期间不重建 → 关弹窗后 10s 采样也未见重建。
  // 本流程只做两件事：①空壳送回原位给微信当挂载点 ②每 500ms 查有没有"带内容"
  // 的 .media_list_box 出现在任何位置，有就搬回横条。永不 reload。
  let insertRecovering = false
  const adoptIfPopulated = (): boolean => {
    const populated = [...document.querySelectorAll<HTMLElement>('.media_list_box')]
      .find(el => el.children.length > 0 && el.parentElement?.id !== 'expubgo-insert-slot')
    if (populated == null) return false
    logDebug('顶栏', '发现带内容的插入排（' + populated.children.length + ' 子）→ 搬回横条 · ' + stripSnapshot())
    moveNativeInsertBar()
    reflowInsertStrip()
    return true
  }
  const recoverInsertStrip = (immediate = false) => {
    if (insertRecovering) return
    insertRecovering = true
    logDebug('顶栏', '自愈启动（不刷新）· ' + stripSnapshot())
    window.setTimeout(() => {
      const slot = document.querySelector<HTMLElement>('#expubgo-insert-slot')
      if (slot == null) { insertRecovering = false; return }
      const inSlot = slot.querySelector<HTMLElement>('.media_list_box')
      if (inSlot != null && inSlot.children.length > 0) { logDebug('顶栏', '自愈取消：槽内已有内容'); insertRecovering = false; return }
      moveNativeInsertBar() // 空壳送回原位（微信需要原位有容器）
      if (adoptIfPopulated()) { insertRecovering = false; return }
      const startWatch = (tag: string) => {
        let waited = 0
        logDebug('顶栏', '开始守望微信重建（' + tag + '）· ' + stripSnapshot())
        const watch = setInterval(() => {
          waited += 1
          const s = document.querySelector<HTMLElement>('#expubgo-insert-slot .media_list_box')
          if (s != null && s.children.length > 0) {
            clearInterval(watch)
            logDebug('顶栏', '守望结束：槽内恢复 ' + s.querySelectorAll('.tpl_item').length + ' 项')
            insertRecovering = false
            return
          }
          if (adoptIfPopulated()) { clearInterval(watch); insertRecovering = false; return }
          if (waited % 10 === 0) logDebug('顶栏', '守望 ' + (waited / 2) + 's · 弹窗=' + hasOpenDialog() + ' · ' + stripSnapshot())
        }, 500)
      }
      if (hasOpenDialog()) {
        logDebug('顶栏', '弹窗在场——守望挂起，等关弹窗再计时')
        const waitClose = setInterval(() => {
          if (!hasOpenDialog()) { clearInterval(waitClose); startWatch('弹窗已关') }
        }, 500)
      } else {
        startWatch('无弹窗')
      }
    }, immediate ? 300 : 800)
  }
  // 插入排看门狗（2026-10-17 实测）：搬走的 .media_list_box 仍归微信 Vue 管，
  // 其重渲染（保存/预览/自动保存触发状态刷新）会**就地清空**子树——盯槽内
  // childList，清空即走自愈主流程
  let insertWatchdog: MutationObserver | null = null
  const watchInsertStrip = () => {
    if (insertWatchdog != null) return
    const slot = document.querySelector<HTMLElement>('#expubgo-insert-slot')
    if (slot == null) return
    insertWatchdog = new MutationObserver(() => {
      const strip = slot.querySelector<HTMLElement>('.media_list_box')
      if (strip == null || strip.children.length > 0) return
      recoverInsertStrip()
    })
    insertWatchdog.observe(slot, { childList: true, subtree: true })
  }
  // 原位 observer（2026-10-17 用户定则「多打日志」）：盯微信期望位置
  // （.js_header_wrap）——微信若重建/回填插入排，在这里留日志并立即接回横条。
  // 这是判断「微信到底会不会重建」的直接证据源
  let homeBoxObs: MutationObserver | null = null
  const watchHomeBox = () => {
    if (homeBoxObs != null) return
    const home = insertHomeParent instanceof HTMLElement ? insertHomeParent : document.querySelector<HTMLElement>('.js_header_wrap')
    if (home == null) return
    homeBoxObs = new MutationObserver((muts) => {
      for (const m of muts) {
        for (const n of m.addedNodes) {
          if (!(n instanceof HTMLElement)) continue
          if (n.classList.contains('expubgo-decoy')) continue
          if (n.hasAttribute('data-expubgo-shell') || n.closest?.('[data-expubgo-shell]') != null) continue
          const isBox = n.classList.contains('media_list_box')
          const inner = n.querySelector?.('.media_list_box')
          if (!isBox && inner == null) continue
          const kids = isBox ? n.children.length : (inner as HTMLElement).children.length
          logDebug('顶栏', '原位出现 media_list_box（微信重建尝试）· 子项=' + kids + ' · ' + stripSnapshot())
        }
      }
      if (adoptIfPopulated()) logDebug('顶栏', '原位重建被抓到 → 已接回横条')
    })
    homeBoxObs.observe(home, { childList: true, subtree: true })
  }
  const unwatchHomeBox = () => {
    homeBoxObs?.disconnect()
    homeBoxObs = null
  }
  // ── 插入排响应式（2026-10-17 用户定则：左右固定、中间可变自适应）──
  // 槽 flex:1 可缩，空间不足按「低频优先」渐进隐藏 chip；空间回来按逆序恢复。
  // 不能用 overflow 滚动/裁切：y 轴会被折算成 auto，chip 锚定下拉与格式条弹层
  // 都挂在容器内部，重演弹层被裁。格式条（UEditor 891px）不参与——临时态，
  // 超窄随 spacer 溢出
  const INSERT_HIDE_ORDER = ['收入变现', '礼物', '账号名片', '地理位置', '视频号', '问答', '搜索', '模板', '投票', '小程序']
  const reflowInsertStrip = () => {
    const slot = document.querySelector<HTMLElement>('#expubgo-insert-slot')
    const strip = slot?.querySelector<HTMLElement>('.media_list_box')
    if (slot == null || strip == null) return
    if (slot.querySelector('.edui-toolbar') != null) return
    if (strip.children.length === 0) return
    const items = [...strip.querySelectorAll<HTMLElement>('.tpl_item')]
    const ordered = INSERT_HIDE_ORDER
      .map(label => items.find(el => (el.textContent || '').trim().startsWith(label) && !el.classList.contains('tool-box')))
      .filter((el): el is HTMLElement => el != null)
    // 先全部恢复再按序藏到装得下（min-width:0 下 scrollWidth=自然内容宽、
    // clientWidth=收缩后盒宽，两者之差就是要藏的量）
    for (const el of items) el.style.removeProperty('display')
    let i = 0
    while (strip.scrollWidth > strip.clientWidth + 1 && i < ordered.length) {
      const victim = ordered[i]
      if (victim == null) break
      victim.style.setProperty('display', 'none', 'important')
      i += 1
    }
    if (i > 0) logDebug('顶栏', '响应式：空间不足，已隐藏低频 chip × ' + i)
  }
  let insertReflowObs: ResizeObserver | null = null
  const unwatchInsertStrip = () => {
    insertWatchdog?.disconnect()
    insertWatchdog = null
  }
  // 横条内原生件去灰底（2026-10-17 用户需求）：插入排 chip / 账号区文档导入
  // chip 的灰色底在白色横条上很难看——作用域样式块全部透明化，hover 留浅灰
  // 反馈。随横条生灭（showTopBar 注入 / hideTopBar 移除）
  const BAR_NATIVE_STYLE_ID = 'expubgo-bar-native-style'
  const ensureBarNativeStyle = () => {
    if (document.getElementById(BAR_NATIVE_STYLE_ID) != null) return
    const st = document.createElement('style')
    st.id = BAR_NATIVE_STYLE_ID
    // C 方案：作用域改为原生页头（#header）——插入排/账号区原地不动
    st.textContent = [
      '#header .tpl_item,#header .media_list_box,#header .media_list_box_inner,#header .tpl_list,#header .media_extra_item,#header .media_extra_inner{background:transparent!important}',
      '#header .tpl_item:hover{background:#f0f2f5!important}',
      // 「更多」钮三个点自绘（2026-10-17 实测）：#editor_showmore 的图标节点是
      // Vue 条件渲染、当前状态下是空注释（<!---->）——原生深色栏里那颗白点
      // 图标在我们白色横条上既不存在也不可见，钮成 44×36 空白隐身。::before
      // 画深色 ··· 兜底，hover 由上面 tpl_item 规则带
      '#header #editor_showmore::before{content:"···";color:#333;font-size:15px;font-weight:700;letter-spacing:1px;line-height:36px;padding:0 6px;}',
      // 工具条手型光标（2026-10-17 用户观察「箭头不像可点」）：UEditor 按钮原生
      // 不设 cursor（computed=auto 箭头），补 pointer 消除「看着不可点」的观感
      '#header .edui-toolbar > *{cursor:pointer!important}',
      // 压制微信教育引导弹层（2026-10-17 用户实锤「支持添加话题卡片老是弹」）：
      // education-dialog 是全屏遮罩引导，插入排反复搬动/重建让微信的「已展示」
      // 状态失效、每轮重弹——横条激活期间一律不显示（其自过期日志 aiLayoutEdu
      // Dialog: dialog expired 证明遮罩挡点击的危害真实存在过）
      '.education-dialog{display:none!important}',
      // 账号区贴紧动作钮（2026-10-17 实测 95px 假间隙，两轮定位）：①死空间主凶
      // = tpl_header_extra 自带 margin-left:70px（微信原生用于把账号区从导入 chip
      // 旁推开）钳到 8；②头像前 operation-group_default 的 15px 钳 0；③块 padding/
      // gap 归零 + 藏空 tpl_list 占位（仅装模板合规项且 0 宽，导入 chip 查找不受
      // 影响）。合计 95px → ~16px
      '#header .js_header_account{padding:0!important;gap:0!important}',
      '#header .js_header_account .tpl_list{display:none!important}',
      '#header .js_header_account .tpl_header_extra{margin-left:8px!important}',
      '#header .js_header_account .weui-desktop-operation-group_default{margin-left:0!important}',
      // 弹层裁切根修（2026-10-17 终审实锤）：按钮壳 .edui-splitbutton/.edui-combox
      // 通用 CSS 是 overflow:hidden（高仅 21px）——原生靠作用域限定的覆盖样式放行
      // 弹层，该样式在跨域样式表且锚定 toolbarbox 祖先，搬出行后失配回落 hidden，
      // 弹层被裁成钮内一小条「开了但看不见」（rect 完好/绘制没了，elementFromPoint
      // 永远命不中）。横条内强制 visible 放行
      '#header .edui-toolbar > *{overflow:visible!important}',
    ].join('\n')
    document.head.appendChild(st)
  }
  const removeBarNativeStyle = () => { document.getElementById(BAR_NATIVE_STYLE_ID)?.remove() }
  const toggleHeader = (hide: boolean) => {
    const existing = document.getElementById(STYLE_ID)
    const wrp = document.querySelector('.menu-pop__wrp')
    const sidemenu = document.getElementById('js_mp_sidemenu')
    if (hide && existing == null) {
      const st = document.createElement('style')
      st.id = STYLE_ID
      st.textContent = [
        // C 方案（2026-10-18）：**不隐藏 #header**——原生页头本身就是 fixed 54px
        // 横条（.weui-desktop-head），插入排/logo/账号区原地不动（搬动会让微信
        // 插件视图在点预览时被 destroyPluginViews 销毁且不重建，A/B 实锤）。
        // 这里只做样式整形：压高、白底、收紧 padding、隐藏空占位（让出 339px）
        '.edui-editor-toolbarbox,.editor-toolbarbox-placeholder,#bottom_main{display:none!important}',
        '#header{height:54px!important}',
        '.weui-desktop-head{background:#fff!important;border-bottom:1px solid #ececec!important;box-shadow:0 1px 3px rgba(0,0,0,.04)!important;z-index:999!important}',
        '.media_header_placeholder{display:none!important}',
        // 左内边距让出 logo 列（logo 占 30..146）；右收紧
        '.media_header_wrap{padding-top:9px!important;padding-bottom:9px!important;padding-left:158px!important;padding-right:16px!important}',
        // 追加件（动作钮组）靠右：margin-left:auto 吃掉中段剩余空间，紧贴账号区
        '#header #expubgo-top-bar{margin-left:auto!important}',
        // 账号区不参与 flex 生长（否则会把头像推离动作钮）
        '#header .js_header_account{flex:0 0 auto!important}',
        // Logo 缩到旧版尺寸（2026-10-18 用户反馈「再缩小一些，之前那个大小挺好」）：
        // 旧自绘横条版是 150×25 contain 居中——原生 h1 116×44 带 12px 上内边距，
        // 这里按同配方还原
        '#header .weui-desktop-logo{height:25px!important;padding:0!important;margin:0!important;display:flex!important;align-items:center!important}',
        '#header .weui-desktop-logo__inner{display:block!important;width:150px!important;height:25px!important;background-size:contain!important;background-repeat:no-repeat!important;background-position:center center!important}',
        // Logo 垂直居中（side 列默认高度=logo 高、贴顶；撑到 54 并 flex 居中）
        '#header .weui-desktop-layout__side{height:54px!important;display:flex!important;align-items:center!important}',
        // 其余容器归零（嵌套 padding 会叠加）；main 的 padding 不碰——微信 sticky 动态写它
        // （stylesheet 打不过 inline important），避让走 area 的 padding-top（applyEditorOffset，
        // 由 inline 拥有、此处不再归零）
        '.edit_area_container{padding-top:0!important}',
        '.js_main_inner{padding-top:0!important}',
        '.menu-pop__wrp{padding-top:0!important}',
        '.weui-desktop-layout__main__hd{padding-top:0!important}',
        '.appmsg_edit_container{padding-top:0!important}',
      ].join('\n')
      document.head.appendChild(st)
      // CSS 不够——微信重渲染会覆盖注入的样式。DOM 直接操作兜底 + observer 防重渲染复活：
      // 隐藏 menu-pop__wrp 里除了侧栏以外的所有子元素；侧栏若被整个换节点，top 也要在
      // 新节点上重打（内联样式随旧节点一起死）
      applySidemenuTop()
      applyEditorOffset()
      syncEditorWidth()
      if (wrp != null) {
        hideHeaderChildren(wrp)
        headerObserver = new MutationObserver(() => {
          hideHeaderChildren(wrp)
          applySidemenuTop()
          debouncedApplyEditorOffset()
        })
        headerObserver.observe(wrp, { childList: true })
        // 微信 JS 整体重写侧栏 style 属性会带走内联 top——盯 style 属性变更即重打
        // （applySidemenuTop 同值幂等：style 序列化不变不触发 record，不会自激）
        const smWatch = document.getElementById('js_mp_sidemenu')
        if (smWatch != null) headerObserver.observe(smWatch, { attributes: true, attributeFilter: ['style'] })
        // area 的 margin 若将来被微信改写（目前未观察到），防抖后等动画播完再一次性收敛
        const areaWatch = document.querySelector<HTMLElement>('.weui-desktop-layout__main__area')
        if (areaWatch != null) headerObserver.observe(areaWatch, { attributes: true, attributeFilter: ['style'] })
      }
      // 侧栏容器：只归零 margin/padding（setProperty important 防微信样式表 !important 压内联）
      if (sidemenu != null) {
        sidemenu.style.setProperty('margin-top', '0', 'important')
        sidemenu.style.setProperty('padding-top', '0', 'important')
      }
      // 追加件（格式钮 + 动作钮）挂入原生页头——只追加、不搬原生节点
      showTopBar()
    } else if (!hide && existing != null) {
      existing.remove()
      document.getElementById(SIDE_TOP_STYLE_ID)?.remove()
      headerObserver?.disconnect()
      headerObserver = null
      if (wrp != null) {
        for (const child of [...wrp.children]) {
          if (child.id !== 'js_mp_sidemenu' && child instanceof HTMLElement) child.style.display = ''
        }
      }
      if (sidemenu != null) {
        sidemenu.style.removeProperty('margin-top')
        sidemenu.style.removeProperty('padding-top')
        sidemenu.style.removeProperty('top')
      }
      document.querySelector<HTMLElement>('.weui-desktop-layout__main__area')?.style.removeProperty('padding-top')
      document.querySelector<HTMLElement>('.weui-desktop-layout__main__area')?.style.removeProperty('margin-top')
      // C 方案下没有搬动任何原生节点：只需撤追加件/样式；格式工具条若被借走
      // 搬回原位、导入 chip 解除压制
      restoreNativeFormatToolbar()
      restoreNativeImportChip()
      // 新版顶栏关闭后宽度是否保留由「编辑器可变宽度」决定（晚绑定引用，
      // 定义在滑动条区——运行期调用，TDZ 安全）
      syncEditorWidth()
      hideTopBar()
    }
  }
  const headerToggle = mkToggleRow('新版顶栏', '隐藏微信自带的顶栏和底部操作条，换成 ExPubPlugin 横条：Logo、插入排（图片/视频/音频等）、账号区整排搬入原生可用，发表/预览/保存为草稿图标转调原生并实时同步状态', toggleHeader)
  thirdView.appendChild(headerToggle.row)
  // 开关状态持久化：勾选记入 storage，页面刷新（content script 重启）后自动恢复并直接生效，
  // 免得每次刷新都要重新勾一遍——晚于面板挂载才插进来的头部子元素由 observer 兜住
  const HEADER_TOGGLE_KEY = 'expubgoHideHeader'
  headerToggle.cb.addEventListener('change', () => {
    void browser.storage.local.set({ [HEADER_TOGGLE_KEY]: headerToggle.cb.checked })
  })
  void browser.storage.local.get(HEADER_TOGGLE_KEY).then((stored) => {
    if (stored[HEADER_TOGGLE_KEY] === true) {
      headerToggle.cb.checked = true
      toggleHeader(true)
    }
  })
  // 冒泡隐藏：编辑器里的三个浮层（一键排版/文章设置/问题反馈）。不猜 class——文字锚点定位：
  // textContent 恰为标签的最外层元素（链顶——标签 + 图标的壳整个兜住，只藏文字不藏壳的问题不存在）；
  // Vue 重渲染复活由 body 子树 observer 防御，400ms 防抖（编辑器打字也触发 subtree 变更，
  // 每次突变都全文搜标签太贵）
  // 2026-10-17 用户补充「回到顶部」：span.js_fold.fold_tips_scrolltop 浮层，
  // 文字锚点同样命中（textContent.trim() === '回到顶部' 的链顶壳）
  const BUBBLE_LABELS = ['一键排版', '文章设置', '问题反馈', '回到顶部']
  const findBubbleHosts = (label: string): HTMLElement[] =>
    [...document.querySelectorAll<HTMLElement>('div,span,a,button,p,li')]
      .filter((el) => el.textContent?.trim() === label)
      .filter((el) => !(el.parentElement instanceof HTMLElement && el.parentElement.textContent?.trim() === label))
  // 问题反馈是「图标壳 + hover 展开文字」的 weui-desktop-online-faq 组件：文字层原生
  // display:none（不可见），文字锚点只够到不可见节点——按 weui 稳定类名整根拔掉
  // （2026-10-15 用户贴 DOM 实锤）
  const FAQ_SELECTOR = '.weui-desktop-online-faq__wrp'
  const hideBubbleHosts = () => {
    for (const el of document.querySelectorAll<HTMLElement>(FAQ_SELECTOR)) {
      if (el.style.display !== 'none') el.style.display = 'none'
    }
    for (const label of BUBBLE_LABELS) {
      for (const host of findBubbleHosts(label)) {
        if (host.style.display !== 'none') host.style.display = 'none'
      }
    }
  }
  let bubbleObserver: MutationObserver | null = null
  const debouncedHideBubbles = debounce(hideBubbleHosts, 400)
  const toggleBubbles = (hide: boolean) => {
    if (hide && bubbleObserver == null) {
      hideBubbleHosts()
      bubbleObserver = new MutationObserver(() => { debouncedHideBubbles() })
      bubbleObserver.observe(document.body, { childList: true, subtree: true })
    } else if (!hide && bubbleObserver != null) {
      bubbleObserver.disconnect()
      bubbleObserver = null
      debouncedHideBubbles.cancel()
      for (const el of document.querySelectorAll<HTMLElement>(FAQ_SELECTOR)) el.style.display = ''
      for (const label of BUBBLE_LABELS) {
        for (const host of findBubbleHosts(label)) host.style.display = ''
      }
    }
  }
  const bubbleToggle = mkToggleRow('隐藏浮动面板', '隐藏编辑器浮动的一键排版 / 文章设置 / 问题反馈（按文字锚点定位，微信改版换 class 也不怕）', toggleBubbles)
  thirdView.appendChild(bubbleToggle.row)
  const BUBBLE_TOGGLE_KEY = 'expubgoHideBubbles'
  bubbleToggle.cb.addEventListener('change', () => {
    void browser.storage.local.set({ [BUBBLE_TOGGLE_KEY]: bubbleToggle.cb.checked })
  })
  void browser.storage.local.get(BUBBLE_TOGGLE_KEY).then((stored) => {
    if (stored[BUBBLE_TOGGLE_KEY] === true) {
      bubbleToggle.cb.checked = true
      toggleBubbles(true)
    }
  })
  // ── 隐藏历史编辑（2026-10-16 第四颗开关）──编辑器底部的历史版本栏（#js_editor_history_bar）
  // 及其弹层（#history_pop）整体隐藏——用户不需要看历史版本列表（自动保存的记录）
  const HISTORY_BAR_SEL = '#js_editor_history_bar'
  const HISTORY_POP_SEL = '#history_pop'
  let historyObserver: MutationObserver | null = null
  const toggleHistory = (hide: boolean) => {
    const bar = document.querySelector<HTMLElement>(HISTORY_BAR_SEL)
    const pop = document.querySelector<HTMLElement>(HISTORY_POP_SEL)
    if (hide) {
      bar?.style.setProperty('display', 'none', 'important')
      pop?.style.setProperty('display', 'none', 'important')
      if (historyObserver == null) {
        historyObserver = new MutationObserver(() => {
          document.querySelector<HTMLElement>(HISTORY_BAR_SEL)?.style.setProperty('display', 'none', 'important')
          document.querySelector<HTMLElement>(HISTORY_POP_SEL)?.style.setProperty('display', 'none', 'important')
        })
        historyObserver.observe(document.body, { childList: true, subtree: true })
      }
    } else {
      historyObserver?.disconnect()
      historyObserver = null
      bar?.style.removeProperty('display')
      pop?.style.removeProperty('display')
    }
  }
  const historyToggle = mkToggleRow('隐藏历史版本', '隐藏编辑器底部的历史版本栏和弹层（自动保存记录不需要看）', toggleHistory)
  thirdView.appendChild(historyToggle.row)
  const HISTORY_TOGGLE_KEY = 'expubgoHideHistory'
  historyToggle.cb.addEventListener('change', () => {
    void browser.storage.local.set({ [HISTORY_TOGGLE_KEY]: historyToggle.cb.checked })
  })
  void browser.storage.local.get(HISTORY_TOGGLE_KEY).then((stored) => {
    if (stored[HISTORY_TOGGLE_KEY] === true) {
      historyToggle.cb.checked = true
      toggleHistory(true)
    }
  })
  // ── 配置框（2026-10-15 第三颗开关，定稿）──文章配置块（#article_setting_area 全部
  // 子块）整体搬进 ExPubGo 面板正下方、**与面板同宽**的框内（同容器紧后兄弟，样式对齐
  // 面板白卡）。内容保持原生渲染；唯一排版：封面行 [2.35 | 1:1] 等高并排、总宽=框内容宽
  // ——纯算术定尺寸（量宽算高写死），不依赖 CSS 比例特性（aspect-ratio 方案实测塌高翻车）
  const CONFIG_RAIL_ID = 'expubgo-config-rail'
  let configObserver: MutationObserver | null = null
  // 容器整体搬移方案（2026-10-16 最稳妥定案）：configHomeEl = 被搬的
  // #article_setting_area 容器节点（容器替换检测）；configHomeParent /
  // configHomeNext = 容器的原生父层与原生前兄弟（还原锚点）
  let configHomeEl: HTMLElement | null = null
  let configHomeParent: HTMLElement | null = null
  let configHomeNext: Node | null = null
  // 冻结追踪（2026-10-16 用户要求：排查要有日志实证，不做盲猜）：每次 observer 回调
  // 记时间戳进环形缓冲区（最近 50 条），console 可随时打出查看。冻结时最后一条的
  // 时间戳距离冻结时刻的差值 = 循环是否还在跑的直接证据
  const railLog: string[] = []
  const RAIL_LOG_MAX = 50
  const logRail = (msg: string) => {
    railLog.push(new Date().toISOString().slice(11, 23) + ' ' + msg)
    if (railLog.length > RAIL_LOG_MAX) railLog.shift()
    // dev 下同步直达控制台（2026-10-16 用户需求：调试过程自动可见，不靠手按
    // 「布局诊断」逐次排查；生产构建 logDebug 内 import.meta.env.DEV 被 Vite
    // 替换为 false，整行消除零残留）
    logDebug('rail', msg)
  }
  // window 错误环形缓冲区（捕获微信 JS 因 DOM 搬家而炸的报错）；dev 下同样
  // 实时直达——微信渲染崩没崩是「新建遗留旧封面」这类问题的第一现场
  const recentErrors: string[] = []
  // 渲染崩塌抢救（2026-10-16）：微信切换渲染在块收纳时崩（renderIconTips
  // getComputedStyle(null)）——报错形态是 "Uncaught (in promise)"，走
  // unhandledrejection 而非 onerror，**两处都要钩**。事前防线（点击捕获/
  // 弹窗守卫）对「点击面未知」的流程失守时（15:22 日志实锤：三次切换零
  // 捕获日志、批次弹窗无可视 DOM——疑似无头弹窗链），崩后立即软还原：
  // 微信自身的重试 / 用户下一次操作即在原生 DOM 上跑通，封面不再遗留。
  // 焦点元素随日志带出（iframe = 点击面在 iframe 内、主文档捕获盲区的实证）
  const rescueUnstowOnRenderError = (desc: string) => {
    if (document.getElementById(CONFIG_RAIL_ID) == null) return
    if (document.getElementById(RAIL_HINT_ID) != null) return // 已软还原
    logRail('微信渲染报错，软还原抢救: ' + desc)
    const focus = document.activeElement
    logRail('焦点面: ' + defaultTo(focus?.tagName, '?') + (focus instanceof HTMLIFrameElement ? '（iframe——点击面在 iframe 内，主文档捕获盲区实锤）' : ''))
    // 崩塌现场探针（2026-10-16 用户假设：新建时右侧整个编辑器面板会重建）——
    // 容器位置/区块数 + 编辑器标题（判崩溃瞬间编辑器还停在旧文章还是已切新）
    // + 编辑器面板是否在场
    const area = document.getElementById('article_setting_area')
    const title = document.querySelector<HTMLInputElement>('#title')
    logRail('现场: 容器在' + (area?.parentElement?.id === CONFIG_RAIL_ID ? '挂栏' : (area != null ? '原生位' : '无'))
      + ' 块数=' + defaultTo(area?.children.length, -1)
      + ' 标题「' + defaultTo(title?.value, '').slice(0, 16) + '」'
      + ' 编辑器面板=' + (document.querySelector('#editor_pannel') != null ? '在' : '无'))
    unstowForNativeFlow('渲染报错抢救', 3000)
  }
  // 批次弹窗流程信号（page-bridge 嗅探 console 广播，生产也生效）。display：
  // 弹窗现身，**先于 onOk 渲染 70-200ms**（16:10 实测），同步链路个位数毫秒
  // ——竞速可胜，崩塌应在事前被拦下；保持延长 2.5s。settle（setHistory）：
  // 切换渲染**落定**——流程已结束的铁证，静默保持砍到 800ms 且静默窗视为
  // 已过（16:56 实测点击后 167ms 即 settle，但静默窗 2.5s 重复叠加把总时长
  // 拖到 3.4s——砍掉后确认切换约 1~1.5s 恢复）；后续若有新渲染，其 display
  // 信号仍会提前还原兜底
  document.addEventListener(BATCH_FLOW_EVENT, (event) => {
    let payload: { kind?: string } | undefined
    try { payload = JSON.parse((event as CustomEvent<string>).detail) } catch { return }
    if (payload?.kind === 'settle') {
      // 落定 = 流程结束铁证（2026-10-16 用户要求更快）：保持砍到 200ms 且
      // **直接调度收纳**——不再等对账节拍；段计时入日志（还原起点→落定耗时
      // 直接可读，配合「软还原结束 · 本次共」成对判读）。安全性：链后续若有
      // 新渲染，其 display 信号仍提前 70-200ms 先还原兜底
      if (nativeHoldUntil > Date.now()) logRail('落定（setHistory），距还原起点 ' + (Date.now() - lastNativeRestoreAt) + 'ms → 200ms 后直接收纳')
      nativeHoldUntil = Math.min(nativeHoldUntil, Date.now() + 200)
      lastNativeRestoreAt = Date.now() - NATIVE_QUIET_MS
      setTimeout(() => { reconcileConfigRail() }, 200)
      return
    }
    logRail('批次弹窗信号（display）→ 先还原 + 保持 2.5s')
    nativeHoldUntil = Math.max(nativeHoldUntil, Date.now() + 2500)
    unstowForNativeFlow('批次弹窗信号', 2500)
  })
  // 导入流程钉原生位桥注入（微信保存管线读封面状态按原生位作用域查询——
  // 挂栏位封面不进草稿，2026-10-16 用户实锤）：钉 90s 上限防泄漏；已是软
  // 还原态也要延长保持（unstowForNativeFlow 幂等早退，保持在外层先行拉满）
  holdNativeForImportImpl = () => {
    nativeHoldUntil = Math.max(nativeHoldUntil, Date.now() + 90000)
    unstowForNativeFlow('导入流程钉住原生位', 90000)
  }
  releaseNativeImportHoldImpl = () => {
    logRail('导入流程结束，释放原生位钉住')
    nativeHoldUntil = Math.min(nativeHoldUntil, Date.now() + 200)
    setTimeout(() => { reconcileConfigRail() }, 200)
  }
  window.addEventListener('error', (ev) => {
    const line = new Date().toISOString().slice(11, 23) + ' [error] ' + String(ev.message).slice(0, 120)
    recentErrors.push(line)
    if (recentErrors.length > 10) recentErrors.shift()
    logDebug('window', line)
    rescueUnstowOnRenderError(String(ev.message).slice(0, 60))
  })
  window.addEventListener('unhandledrejection', (ev) => {
    const line = new Date().toISOString().slice(11, 23) + ' [reject] ' + String(ev.reason).slice(0, 120)
    recentErrors.push(line)
    if (recentErrors.length > 10) recentErrors.shift()
    logDebug('window', line)
    rescueUnstowOnRenderError(String(ev.reason).slice(0, 60))
  })
  // 页面错误经 page-bridge 主世界转发（RENDER_ERROR_EVENT）——隔离世界的
  // error/unhandledrejection 监听对主世界报错**零触发**（15:27 日志实锤：
  // 三次渲染崩塌零抢救日志），抢救真正靠的是这条通道
  document.addEventListener(RENDER_ERROR_EVENT, (event) => {
    let payload: { kind?: string; msg?: string } | undefined
    try { payload = JSON.parse((event as CustomEvent<string>).detail) } catch { return }
    const msg = defaultTo(payload?.msg, '')
    if (msg === '') return
    logDebug('window', '[主世界转发] ' + defaultTo(payload?.kind, '?') + ' ' + msg)
    rescueUnstowOnRenderError(msg.slice(0, 60))
  })
  void browser.storage.local.get('expubgoRailLog').then(() => void 0) // noop 占位防 tree-shake
  // ── 换文章/新建的自愈机制（2026-10-16 二版）──
  // 旧版靠 URL appmsgid 变化触发「关-开」循环，实战两处失守：①微信新建走
  // 弹窗 onOk 同步渲染，pushState 钩子（+100ms）与 observer 去抖（+200ms）
  // 都晚于渲染——块还在挂栏时微信按原生 DOM 做作用域查询直接崩（实锤：
  // renderClaimSource→renderIconTips 的 getComputedStyle(null) TypeError，
  // 渲染中断）；②Vue 整体替换 #article_setting_area 后，挂栏里的旧块是
  // 孤儿节点，URL 检测没赶上就永久遗留（「新建后还是上一篇封面」的根因）。
  // 现版 = 「点击原生流程先整体还原」+「1s 对账循环」，见 configToggle 之后
  // 的 reconcileConfigRail；applyConfigRail 自带容器更换检测（弃旧块重搬）
  // 封面行统一排版（2026-10-16 用户定则）：无论宽屏原生位还是侧栏收纳位，封面组一律
  // [2.35 原生 | 1:1 预览] 并排——calc 配方宽度无关，两处同观感。常驻生效（与收纳
  // 开关无关），收纳开启时 applyConfigRail 搬完块也调它一次兜底
  const applyCoverRow = () => {
    const coverGroup = document.getElementById('js_cover_description_area')
    const coverContent = coverGroup?.querySelector<HTMLElement>('.setting-group__content_main')
    const preview = document.getElementById('expubgo-square-cover-preview')
    if (coverGroup == null || coverContent == null || preview == null) return
    let row = document.getElementById('expubgo-cover-row')
    if (row == null) {
      row = document.createElement('div')
      row.id = 'expubgo-cover-row'
      coverGroup.insertBefore(row, coverContent)
    }
    row.style.cssText = 'display:flex;gap:10px;width:100%;'
    // 幂等守卫：两元素已在正确位置时跳过 appendChild——append 会换位触发自身
    // observer 成微任务风暴（2026-10-16 卡死事故·二）
    if (row.children[0] !== coverContent || row.children[1] !== preview) {
      row.appendChild(coverContent)
      row.appendChild(preview)
    }
    preview.style.setProperty('display', 'block', 'important')
    preview.style.setProperty('margin-top', '0', 'important')
    preview.style.setProperty('padding', '0', 'important')
    preview.style.setProperty('background', 'transparent', 'important')
    preview.style.setProperty('border', 'none', 'important')
    preview.style.setProperty('border-radius', '0', 'important')
    preview.style.setProperty('gap', '0', 'important')
    // 卡内两段（标题文字行 / 方图本体）——藏文字行；方图本体撑满
    const kids = [...preview.children]
    const headKid = kids[0]
    if (headKid instanceof HTMLElement) headKid.style.setProperty('display', 'none', 'important')
    const squareKid = kids[kids.length - 1]
    if (squareKid instanceof HTMLElement && squareKid !== headKid) {
      squareKid.style.setProperty('width', '100%', 'important')
      squareKid.style.setProperty('height', '100%', 'important')
      squareKid.style.setProperty('flex-shrink', '0', 'important')
      squareKid.style.setProperty('border-radius', '0', 'important')
    }
    // 双配方（2026-10-17 用户定则）：收纳位维持 [2.35 原生 | 1:1 预览] 并排
    // （calc 比例配方）；**不收纳（原生位）时 1:1 直接放封面 DOM 下面**、
    // 高度限 120 别太高——原生卡 ~768 宽，30% 宽的方图会到 200+ 太占版面
    const stowed = coverGroup.closest('#' + CONFIG_RAIL_ID) != null
    if (stowed) {
      row.style.setProperty('flex-direction', 'row', 'important')
      row.style.setProperty('gap', '10px', 'important')
      coverContent.style.setProperty('flex', '1 1 auto', 'important')
      coverContent.style.setProperty('min-width', '0', 'important')
      preview.style.setProperty('flex-shrink', '0', 'important')
      preview.style.setProperty('width', 'calc((100% - 10px) / 3.35)', 'important')
      preview.style.setProperty('aspect-ratio', '1 / 1', 'important')
      // 尺寸上限（2026-10-17 四轮修正：三轮设的 90px 在挂栏定宽后开始咬合——
      // 行宽 349 的配方 calc((100%-10)/3.35)≈101，被钳到 90 导致两格 [102,90]
      // 不等高「又小一块」。定宽修复已消除宽度污染根源，上限只作兜底：抬到
      // 120（原生位同天花板），配方在正常列宽〔≤380〕下自然生效、两格等高
      preview.style.setProperty('max-width', '120px', 'important')
      preview.style.setProperty('max-height', '120px', 'important')
    } else {
      row.style.setProperty('flex-direction', 'column', 'important')
      row.style.setProperty('gap', '10px', 'important')
      coverContent.style.setProperty('flex', 'none', 'important')
      coverContent.style.setProperty('min-width', '0', 'important')
      preview.style.setProperty('flex-shrink', '0', 'important')
      preview.style.setProperty('width', '90px', 'important')
      preview.style.setProperty('aspect-ratio', '1 / 1', 'important')
    }
  }
  const applyConfigRail = () => {
    const rail = document.getElementById(CONFIG_RAIL_ID)
    if (rail == null) return
    // 配置区总容器 #article_setting_area **整个**搬进挂栏（2026-10-16 最稳妥
    // 方案定案）：子块从不离开容器——微信渲染/弹窗的作用域查询（无论以容器
    // 还是子块为根）天然成立，renderIconTips 崩溃类问题从结构上消失。旧版
    // 「拆子块外搬」断掉作用域根，入口探测不完备时必崩；且子块外搬后微信
    // 的封面弹窗 DOM 遍历也会静默失败
    const sections = document.getElementById('article_setting_area')
    if (sections == null) return
    // 容器被 Vue 整体替换（换文章/新建）：旧容器（还在挂栏里）是孤儿——直接
    // 弃掉，原生父层/锚点/观察器全部换到新容器上
    if (configHomeEl !== sections) {
      if (configHomeEl != null) {
        logRail('配置区容器已更换，弃旧容器')
        configHomeEl.remove()
      }
      configHomeEl = sections
      configHomeParent = sections.parentElement
      configHomeNext = sections.nextElementSibling
      attachConfigObserver()
    }
    if (sections.parentElement !== rail) {
      logRail('搬容器入挂栏（内含 ' + sections.children.length + ' 块）')
      // 软还原结束闭环（2026-10-16 用户需求：时长进 console 才能定位哪次久）：
      // 开始/结束都有带时间戳的日志行，本次持续秒数直接可读
      if (document.getElementById(RAIL_HINT_ID) != null) {
        logRail('软还原结束 · 本次共 ' + ((Date.now() - lastNativeRestoreAt) / 1000).toFixed(1) + 's')
      }
      document.getElementById(RAIL_HINT_ID)?.remove()
      rail.appendChild(sections)
      // 每次实际搬入后拍几何快照（2026-10-17 排障：删除文章后挂栏偏移到
      // 畸形上方——搬入后的落点必须留痕）
      railGeometryProbe('收纳后')
    }
    // 容器原生 padding-top:40px（微信给编辑器原生位的上间距，诊断 v8 实锤：
    // head 底 713 → 封面组顶 754，41px 几乎全是它）——挂栏内归零，否则叠在
    // rail head 下面成大空隙；上下都归零（还原时撤）。原生 border-top 同理
    // 是微信给原生位的分隔细线（2026-10-16 用户：head 下的细线去除），一并
    // 挂栏内去线、还原时恢复
    sections.style.setProperty('padding-top', '0', 'important')
    sections.style.setProperty('padding-bottom', '0', 'important')
    sections.style.setProperty('border-top', 'none', 'important')
    sections.style.setProperty('border-bottom', 'none', 'important')
    // 软还原期的高度快照解除（框里又有真内容了）
    rail.style.removeProperty('min-height')
    rail.style.removeProperty('height')
    rail.style.removeProperty('overflow')
    if (import.meta.env.DEV) {
      logDebug('rail', '容器内块清单: ' + [...sections.children].map((b) => b.id || b.className.split(' ')[0] || b.tagName).join(' | ') + ' · 封面[' + coverSnapshot() + ']')
    }
    // 封面行：统一配方（原生位/收纳位同观感），由 applyCoverRow 承载
    applyCoverRow()
    // 换文章/新建时 #js_cover_area 是新节点——cover.ts 的观察器还盯着旧的，重调
    // watchSquarePreview 让它观察到新节点（探测来源从 none 恢复到跟随新封面）
    watchSquarePreview()
    // 副标题（摘要）区移出行外（原生在 content_main 内、会卡在两图之间）→ 封面组尾；
    // 输入盒与 textarea 行内撑满框宽（原生按 677 卡片定宽，窄框里会不满/溢出）
    const descArea = document.getElementById('js_description_area')
    const descHost = document.getElementById('js_cover_description_area')
    if (descArea != null && descHost != null) {
      descHost.appendChild(descArea)
      descArea.style.setProperty('max-width', '100%', 'important')
      descArea.style.setProperty('margin-top', '10px', 'important')
      const descBox = descArea.querySelector<HTMLElement>('.frm_textarea_box')
      for (const prop of ['width', 'max-width']) {
        descBox?.style.setProperty(prop, '100%', 'important')
      }
      descBox?.style.setProperty('box-sizing', 'border-box', 'important')
      const descTa = descArea.querySelector<HTMLElement>('#js_description')
      for (const prop of ['width', 'max-width']) {
        descTa?.style.setProperty(prop, '100%', 'important')
      }
      descTa?.style.setProperty('box-sizing', 'border-box', 'important')
    }
    // 横纵节奏归一（行内）：容器层（组/盒/列表/checkbox-wrp）垂直+横向 margin/padding 全清零
    // （防嵌套叠加）；行级统一节奏——margin-top 10px、横向 padding 左右 12px、margin 0，
    // 两族（原创/赞赏系 origined 行与合集/原文链接系 checkbox 行）左右边缘对齐同一条线；
    // 封面行的 content_main 排除不受扰
    const railContainers = rail.querySelectorAll<HTMLElement>('.appmsg-editor__setting-group,.appmsg-editor__setting-group-box,.appmsg-editor__setting-group-box-list,.setting-group__checkbox-wrp')
    for (const el of railContainers) {
      for (const prop of ['margin-top', 'margin-bottom', 'margin-left', 'margin-right', 'padding-top', 'padding-bottom', 'padding-left', 'padding-right', 'border-top', 'border-bottom']) {
        el.style.setProperty(prop, prop.startsWith('border') ? 'none' : '0', 'important')
      }
    }
    const railRows = rail.querySelectorAll<HTMLElement>('.setting-group__content.origined__area-new,.setting-group__checkbox-item,.setting-group__content:not(.setting-group__checkbox-wrp):not(.setting-group__content_main)')
    // 行间分割线（2026-10-16 用户需求·设置列范式）：首行无线（上方已有封面区留白），
    // 其余行 border-top 发丝线 + 「线 → 10px → 内容」节奏；横向统一 12px
    railRows.forEach((el, i) => {
      if (i === 0) {
        el.style.setProperty('margin-top', '10px', 'important')
      } else {
        el.style.setProperty('margin-top', '0', 'important')
        el.style.setProperty('padding-top', '10px', 'important')
      }
      el.style.setProperty('padding-left', '12px', 'important')
      el.style.setProperty('padding-right', '12px', 'important')
      el.style.setProperty('margin-left', '0', 'important')
      el.style.setProperty('margin-right', '0', 'important')
      // 行底也归零 margin（checkbox 系原生 ~16px），但 padding-bottom 保持 10 与
      // padding-top 对称——dTop=1+10=11 / dBot=10，视觉居中（2026-10-16 偏心实测）
      el.style.setProperty('margin-bottom', '0', 'important')
      el.style.setProperty('padding-bottom', '10px', 'important')
      // 原生细线清掉（微信可能给 setting-group__content 加 border-bottom）
      el.style.setProperty('border-top', 'none', 'important')
      el.style.setProperty('border-bottom', 'none', 'important')
    })
    // checkbox 系行内右对齐（2026-10-16 用户定则：结构性对齐、不用像素计算——内容变
    // 化自适应）：label 转 flex 全宽，值容器 margin-left:auto 推到行尾，同时清掉内件
    // （icon、值 span）的原生 margin/padding 防微缩进
    for (const lbl of rail.querySelectorAll<HTMLElement>('.setting-group__checkbox-item .frm_checkbox_label')) {
      lbl.style.setProperty('display', 'flex', 'important')
      lbl.style.setProperty('align-items', 'center', 'important')
      lbl.style.setProperty('width', '100%', 'important')
      lbl.style.setProperty('box-sizing', 'border-box', 'important')
    }
    for (const opr of rail.querySelectorAll<HTMLElement>('.setting-group__checkbox-item .allow_click_opr')) {
      opr.style.setProperty('margin-left', 'auto', 'important')
      opr.style.setProperty('margin-right', '0', 'important')
      opr.style.setProperty('padding-right', '0', 'important')
    }
    for (const icn of rail.querySelectorAll<HTMLElement>('.setting-group__checkbox-item .read-more__icon__more')) {
      icn.style.setProperty('margin-right', '0', 'important')
      icn.style.setProperty('padding-right', '0', 'important')
    }
    // 长描述文字换行（2026-10-16 用户截图实锤：「声明原创成功后…」在窄栏里挤开行）——
    // 约束 info 容器宽度 + 强制换行，标题/值不被描述文字顶飞
    for (const info of rail.querySelectorAll<HTMLElement>('.setting-group__content-info')) {
      info.style.setProperty('min-width', '0', 'important')
      info.style.setProperty('overflow-wrap', 'break-word', 'important')
      info.style.setProperty('word-break', 'break-all', 'important')
    }
    for (const desc of rail.querySelectorAll<HTMLElement>('.origined__area-desc, .setting-group__switch-tips')) {
      desc.style.setProperty('white-space', 'normal', 'important')
      desc.style.setProperty('overflow-wrap', 'break-word', 'important')
      desc.style.setProperty('max-width', '200px', 'important')
    }
    // ── 长内容统一限宽（2026-10-17 用户定则：原文链接长 URL 曾把挂栏整列
    // 撑爆、封面预览 calc 配方跟着炸）。三层防线，还原侧 restoreBlocksToNative
    // 的清场循环逐一撤回：
    // ① 容器/行级 max-width:100% + min-width:0——flex 子项不再以 min-content
    //    把行顶宽（长 URL 的 min-content 就是整条 URL 的宽度）；
    // ② 全子树 white-space:normal + overflow-wrap:anywhere——两属性可继承，
    //    一行打穿微信自带的 nowrap，长 URL 在任意字符处可断行；
    // ③ 输入框按 100% 重定宽——微信原生定宽按 677px 卡片设计，窄栏必溢出
    for (const el of rail.querySelectorAll<HTMLElement>('.appmsg-editor__setting-group,.appmsg-editor__setting-group-box,.appmsg-editor__setting-group-box-list,.setting-group__checkbox-wrp,.setting-group__checkbox-item,.setting-group__content')) {
      el.style.setProperty('max-width', '100%', 'important')
      el.style.setProperty('min-width', '0', 'important')
    }
    for (const el of rail.querySelectorAll<HTMLElement>('#article_setting_area *')) {
      el.style.setProperty('white-space', 'normal', 'important')
      el.style.setProperty('overflow-wrap', 'anywhere', 'important')
    }
    for (const el of rail.querySelectorAll<HTMLElement>('#article_setting_area input:not([type=checkbox]):not([type=radio]), #article_setting_area textarea, #article_setting_area select')) {
      for (const prop of ['width', 'max-width']) el.style.setProperty(prop, '100%', 'important')
      el.style.setProperty('box-sizing', 'border-box', 'important')
    }
    // 原文链接行基线探针（dev）：与点击后 600ms 的对照拍——弹层挂哪、坐标
    // 是否飘出行 rect，两相对照漂移机制一目了然
    railReadMoreProbe('收纳后')
  }
  // 观察器挂到容器的**原生父层**子树（容器整体搬移后父层仍在编辑器列）：
  // 容器被 Vue 整换（新容器插回原生位）时父层 childList 看得见；父层自身
  // 被换则观察器聋——1s 对账兜底。容器内部重灌无需观察（子块从不离开容器）
  const attachConfigObserver = () => {
    if (configObserver == null || configHomeParent == null) return
    configObserver.disconnect()
    configObserver.observe(configHomeParent, { childList: true, subtree: true })
  }
  // 观察器不存在则补建（软还原会断开观察器，收纳恢复时要重建）
  const debouncedApplyConfig = debounce(applyConfigRail, 200)
  const ensureConfigObserver = () => {
    if (configObserver != null) { attachConfigObserver(); return }
    configObserver = new MutationObserver(() => {
      logRail('observer 触发')
      debouncedApplyConfig()
    })
    attachConfigObserver()
  }
  // 块还原原语（硬关/软还原共用）：容器**整个**搬回原生位。行内节奏清理与
  // 副标题归位必须在容器离开挂栏**之前**做（选择器以挂栏为根，离开后查不到）
  const RAIL_HINT_ID = 'expubgo-config-rail-hint'
  const restoreBlocksToNative = (rail: HTMLElement) => {
    const sections = document.getElementById('article_setting_area')
    if (sections == null || sections.parentElement !== rail) return
    // 被挪到挂栏旁的原文链接弹层先释放定位——容器回原生位后弹层要跟微信的
    // 原生坐标走，行内 fixed 残留会错位
    releaseReadMorePanel()
    {
      // 副标题区放回 content_main 原生位置
      const descBack = document.getElementById('js_description_area')
      const coverContentBack = document.getElementById('js_cover_description_area')?.querySelector('.setting-group__content_main')
      if (descBack != null) {
        descBack.style.removeProperty('max-width')
        descBack.querySelector<HTMLElement>('.frm_textarea_box')?.style.removeProperty('width')
        descBack.querySelector<HTMLElement>('.frm_textarea_box')?.style.removeProperty('max-width')
        descBack.querySelector<HTMLElement>('.frm_textarea_box')?.style.removeProperty('box-sizing')
        descBack.querySelector<HTMLElement>('#js_description')?.style.removeProperty('width')
        descBack.querySelector<HTMLElement>('#js_description')?.style.removeProperty('max-width')
        descBack.querySelector<HTMLElement>('#js_description')?.style.removeProperty('box-sizing')
        if (coverContentBack != null) coverContentBack.appendChild(descBack)
      }
    }
    // 还原纵向节奏的行内样式（挂栏内加的全部撤掉；border 一并撤——收纳时
    // 容器系的 border-top/bottom 也被置 none，漏撤会让原生位少线）
    for (const el of rail.querySelectorAll<HTMLElement>('.appmsg-editor__setting-group,.appmsg-editor__setting-group-box,.appmsg-editor__setting-group-box-list,.setting-group__checkbox-wrp')) {
      for (const prop of ['margin-top', 'margin-bottom', 'margin-left', 'margin-right', 'padding-top', 'padding-bottom', 'padding-left', 'padding-right', 'border-top', 'border-bottom']) el.style.removeProperty(prop)
    }
    for (const el of rail.querySelectorAll<HTMLElement>('.setting-group__content.origined__area-new,.setting-group__checkbox-item,.setting-group__content:not(.setting-group__checkbox-wrp):not(.setting-group__content_main)')) {
      for (const prop of ['margin-top', 'padding-top', 'border-top', 'padding-left', 'padding-right', 'margin-left', 'margin-right', 'margin-bottom', 'padding-bottom']) el.style.removeProperty(prop)
    }
    // 长内容限宽三件套撤回（applyConfigRail 尾部的统一限宽——回原生位后微信
    // 的 677px 卡片布局要恢复原生 nowrap/定宽行为，行内覆写必须清干净）
    for (const el of rail.querySelectorAll<HTMLElement>('.appmsg-editor__setting-group,.appmsg-editor__setting-group-box,.appmsg-editor__setting-group-box-list,.setting-group__checkbox-wrp,.setting-group__checkbox-item,.setting-group__content')) {
      el.style.removeProperty('max-width')
      el.style.removeProperty('min-width')
    }
    for (const el of rail.querySelectorAll<HTMLElement>('#article_setting_area *')) {
      el.style.removeProperty('white-space')
      el.style.removeProperty('overflow-wrap')
    }
    for (const el of rail.querySelectorAll<HTMLElement>('#article_setting_area input:not([type=checkbox]):not([type=radio]), #article_setting_area textarea, #article_setting_area select')) {
      for (const prop of ['width', 'max-width', 'box-sizing']) el.style.removeProperty(prop)
    }
    document.getElementById('js_description_area')?.style.removeProperty('margin-top')
    // 容器原生 padding/border（挂栏内归零的那批）撤掉，回原生位恢复微信自己的
    sections.style.removeProperty('padding-top')
    sections.style.removeProperty('padding-bottom')
    sections.style.removeProperty('border-top')
    sections.style.removeProperty('border-bottom')
    // 容器回原位：原生父层 + 原生前兄弟锚点。父层断链 = 容器已被 Vue 换新
    //（旧容器随 rail 清除或由 applyConfigRail 弃，新容器本来就在原生位）
    if (configHomeParent != null && configHomeParent.isConnected) {
      logRail('容器回原位')
      const anchor = configHomeNext != null && configHomeNext.parentElement === configHomeParent ? configHomeNext : null
      if (anchor != null) configHomeParent.insertBefore(sections, anchor)
      else configHomeParent.appendChild(sections)
      // 回原生位后重排封面行（双配方的原生侧：1:1 放封面下、高度限 120）
      applyCoverRow()
    }
  }
  // ── 软还原（2026-10-16 抗闪烁）：原生流程期间框驻留，只把块送回原位 ──
  // 旧版临时还原 = rail.remove() + 稍后重建，侧栏白卡「消失→2 秒后重生」闪跳
  // （15:07 日志实锤：43.8 还原删框 → 45.4 对账重建）。软还原：块回原生位，
  // 框钉住原高度（minHeight 快照，块走后框不塌）+ 框内一行灰字提示；收纳
  // 恢复时 applyConfigRail 清 minHeight（提示行被既有清场循环顺带删）。
  // 观察器照旧断开——微信流程中途的容器突变不能经观察器抢收回块。
  // holdMs：还原后的**静默保持**。安全性已不靠它——display 信号先于每次
  // 会崩的渲染 70-200ms（先还原竞速兜底），保持只是防「无信号的渲染」的
  // 保险层。2026-10-17 十二轮用户再嫌慢：防线已叠四层（settle 信号/批次嗅探/
  // 弹窗守卫/渲染崩抢救），默认 2.5s 过度保守——砍到 **1.2s**，且到点**直调
  // 对账**（不再干等最多 1s 的对账节拍，提示停留 ≈1.3s 即收回）；弹窗内浏览
  // 时内容先回栏，下一次 display 信号再送回原生位，框驻留无布局跳动
  const unstowForNativeFlow = (reason: string, holdMs = 1200) => {
    const rail = document.getElementById(CONFIG_RAIL_ID)
    if (rail == null) return
    if (document.getElementById(RAIL_HINT_ID) != null) return // 已是软还原态
    logRail(reason + ' → 软还原（框驻留）')
    lastNativeRestoreAt = Date.now()
    nativeHoldUntil = Date.now() + holdMs
    // 锁高（2026-10-18 空隙根修）：克隆剥 id 后按 id 写的样式失配、内部布局
    // 会变；只设 min-height 时栏被撑高（head 下出现空隙）。定高 + 裁切
    const railH = Math.round(rail.getBoundingClientRect().height)
    const areaH = Math.round(defaultTo(document.getElementById('article_setting_area')?.getBoundingClientRect().height, 0))
    // 克隆必须在 restoreBlocksToNative **之前**拍（2026-10-18 闪烁根修实锤）：
    // restore 会撤掉挂栏专用内联样式（封面并排/定宽/间距），后拍得到的替身是
    // 原生外观——每轮切换「栏内真身 ↔ 原生替身」外观不同 = 用户看到的闪烁。
    // 先拍则替身带着挂栏样式，视觉与切换前一致
    const sectionsForClone = document.getElementById('article_setting_area')
    let clone: HTMLElement | null = null
    if (sectionsForClone != null) {
      clone = sectionsForClone.cloneNode(true) as HTMLElement
      for (const el of [clone, ...clone.querySelectorAll('*')]) {
        el.removeAttribute('id')
        el.removeAttribute('name')
        el.removeAttribute('for')
      }
      // 计算样式快照（2026-10-18 视觉一致根修）：剥 id 后微信按 id 写的样式对
      // 替身失配（实测最后一块高 42px、封面块矮 13px）——逐元素把真身（此刻
      // 仍是挂栏样式）的 computed style 写到替身上，像素级对齐；不设 disabled
      //（:disabled 样式会让输入框变灰，外观就不同了），仅 pointer-events 禁用交互
      const SNAP_PROPS = ['display', 'position', 'top', 'right', 'bottom', 'left', 'z-index', 'float', 'clear', 'box-sizing', 'width', 'height', 'min-width', 'min-height', 'max-width', 'max-height', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'border-top-width', 'border-top-style', 'border-top-color', 'border-right-width', 'border-right-style', 'border-right-color', 'border-bottom-width', 'border-bottom-style', 'border-bottom-color', 'border-left-width', 'border-left-style', 'border-left-color', 'border-radius', 'background-color', 'background-image', 'background-position', 'background-size', 'background-repeat', 'box-shadow', 'color', 'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing', 'text-align', 'text-decoration-line', 'white-space', 'word-break', 'overflow-wrap', 'overflow', 'vertical-align', 'opacity', 'visibility', 'flex', 'flex-direction', 'flex-wrap', 'flex-grow', 'flex-shrink', 'flex-basis', 'align-items', 'align-self', 'justify-content', 'gap', 'row-gap', 'column-gap', 'order', 'transform']
      const realAll = [sectionsForClone, ...sectionsForClone.querySelectorAll('*')]
      const cloneAll = [clone, ...clone.querySelectorAll('*')]
      const pairCount = Math.min(realAll.length, cloneAll.length)
      for (let i = 0; i < pairCount; i++) {
        const realEl = realAll[i]
        const cloneEl = cloneAll[i]
        if (realEl == null || cloneEl == null) break
        const rc = getComputedStyle(realEl)
        for (const prop of SNAP_PROPS) (cloneEl as HTMLElement).style.setProperty(prop, rc.getPropertyValue(prop))
      }
      clone.id = RAIL_HINT_ID
      clone.style.pointerEvents = 'none'
      clone.style.userSelect = 'none'
    }
    rail.style.height = railH + 'px'
    rail.style.overflow = 'hidden'
    restoreBlocksToNative(rail)
    configObserver?.disconnect()
    configObserver = null
    // 残留去抖必须一并取消（断开前已排定的尾随调用会把块又搬回挂栏致二次崩）
    debouncedApplyConfig.cancel()
    // 到点直调对账：静默保持到期那一拍立刻尝试收回
    setTimeout(() => { reconcileConfigRail() }, holdMs + 60)
    if (clone != null) {
      rail.appendChild(clone)
    } else {
      const hint = document.createElement('div')
      hint.id = RAIL_HINT_ID
      hint.textContent = '微信流程进行中，稍后自动恢复'
      hint.style.cssText = 'padding:18px 0;text-align:center;color:#bbb;font-size:12px;'
      rail.appendChild(hint)
    }
  }
  const toggleConfigRail = (on: boolean) => {
    const rail = document.getElementById(CONFIG_RAIL_ID)
    // 开关路径全部留痕（2026-10-16 排障实锤：无前导日志的「搬 N 块」只能来自
    // 本函数，但分不清是用户手动点开关还是初始恢复——手动恢复四次才发现
    // 自动对账被弹窗壳堵死）；带封面快照——进出挂栏时装的是哪张图有据可查
    logRail('开关→' + (on ? '开' : '关') + '（rail' + (rail != null ? '在场' : '无') + '）· 封面[' + coverSnapshot() + ']')
    if (on && rail == null) {
      const newRail = document.createElement('div')
      newRail.id = CONFIG_RAIL_ID
      // 定宽（2026-10-17 三轮实锤）：#js_mp_sidemenu 是 position:fixed + auto 宽
      // = shrink-to-fit，挂栏 width:100% 的内在尺寸贡献 = 内容的 max-content——
      // 原文链接行的长 URL 把整条侧栏撑到 686px、盖住编辑器（布局诊断 差值=-151
      // 遮挡）。**定宽 px 的内在贡献就是该像素值**，链条从此内容无关；overflow
      // 裁掉漏网溢出。宽度源 = 面板同款（读面板定宽，退「新建内容」卡片，再退
      // 保守值 216——mountPanel 的既定方案）
      const widthSrc = document.getElementById(EXPUB_PANEL_ID)
      const cardEl = document.getElementById('add_appmsg_container')
      const colW = Math.round(defaultTo(widthSrc?.getBoundingClientRect().width, 0)) || Math.round(defaultTo(cardEl?.getBoundingClientRect().width, 0)) || 216
      newRail.style.cssText = 'width:' + colW + 'px;max-width:100%;overflow:hidden;margin-top:10px;background:#fff;border:1px solid #ececec;border-radius:4px;padding:12px;box-sizing:border-box;'
      // head：「公众号原生配置」+ 三叶草 SVG icon（2026-10-16 用户提供）
      const railHead = document.createElement('div')
      railHead.id = 'expubgo-config-rail-head'
      railHead.style.cssText = 'display:flex;align-items:center;gap:6px;padding:0 2px 10px;'
      const railIcon = document.createElement('span')
      railIcon.style.cssText = 'flex:none;display:inline-flex;width:16px;height:16px;'
      railIcon.innerHTML = `<svg t="1792113412884" viewBox="0 0 1024 1024" version="1.1" xmlns="http://www.w3.org/2000/svg" width="100%" height="100%"><path d="M250.368 549.888c-2.56-3.072 4.096-21.504 5.12-24.576 5.632-22.016 12.8-43.52 22.016-64 29.696-67.584 76.8-126.976 135.68-172.032C537.6 193.536 706.048 169.984 851.456 230.4c-3.072-1.024-7.68-13.824-9.216-16.384-9.216-14.848-18.944-28.672-30.208-41.984-34.816-42.496-77.824-78.848-126.464-104.448-119.808-61.952-263.68-53.76-374.272 24.064-67.072 47.104-119.808 121.856-134.656 202.752-11.776 65.024 3.584 134.144 33.28 192.512 11.264 22.528 25.088 43.52 40.448 62.976z" fill="#00CC7D"/><path d="M559.616 305.664c12.288-5.12 51.2 15.36 61.44 19.968 48.64 20.992 92.16 52.736 127.488 91.648 102.4 112.128 134.656 278.016 72.192 417.792-9.216 20.48-20.48 40.448-33.28 58.88-7.168 10.24-14.336 19.968-22.528 29.184-4.608 5.632-17.92 25.6-24.576 26.624 68.096-11.776 135.168-55.296 181.248-104.96 117.76-125.44 140.288-321.024 27.136-457.216-4.608-5.12-9.216-10.752-13.824-15.36-95.744-100.352-249.856-120.32-375.296-66.56z" fill="#00CC7D"/><path d="M92.16 363.52s-10.24 210.432 223.232 366.08c0 0 22.528 5.12 16.384 31.232l-13.824 72.704s-7.68 33.792 25.088 16.384l81.408-53.76s16.384-17.408 50.176-10.24c0 0 176.64 30.208 293.376-72.704-2.048 1.536-2.048 13.312-2.56 15.872-3.072 14.336-6.656 28.16-11.264 41.984-14.848 43.52-36.864 84.48-67.584 118.784-107.52 122.368-291.84 126.464-437.76 82.944-103.424-31.232-195.584-103.424-230.4-207.872C-5.12 694.784-5.12 618.496 15.36 547.328c8.704-30.72 16.896-60.928 28.672-90.624 6.656-16.384 13.824-32.768 22.016-48.64 4.608-10.24 26.112-34.816 26.112-44.544z" fill="#00CC7D"/></svg>`
      const railTitle = document.createElement('span')
      railTitle.textContent = '公众号原生配置'
      railTitle.style.cssText = 'font-size:13px;font-weight:600;color:#333;'
      railHead.appendChild(railIcon)
      railHead.appendChild(railTitle)
      newRail.appendChild(railHead)
      const panel = document.getElementById('expubgo-side-panel')
      if (panel != null && panel.parentElement != null) panel.parentElement.insertBefore(newRail, panel.nextSibling)
      else document.getElementById('js_side_article_list')?.appendChild(newRail)
      applyConfigRail()
      // 换文章/新建文章时 Vue 会整个替换 #article_setting_area 节点——观察父容器
      // 子树 childList（ensureConfigObserver 承载，容器更换后由 applyConfigRail
      // 重接）。⚠ attributes:style 已撤——空壳隐藏改用样式表规则后不再需要盯
      // style 属性，且盯它会跟 Vue 的样式剥写形成拉锯
      ensureConfigObserver()
    } else if (!on && rail != null) {
      // 硬关（用户开关）：容器还原 + 框整体移除——与软还原（unstowForNativeFlow，
      // 框驻留）区分，用户显式关就是要原生全貌
      if (document.getElementById(RAIL_HINT_ID) != null) {
        logRail('软还原结束（用户硬关）· 本次共 ' + ((Date.now() - lastNativeRestoreAt) / 1000).toFixed(1) + 's')
      }
      readMoreSession = false
      configObserver?.disconnect()
      configObserver = null
      debouncedApplyConfig.cancel()
      restoreBlocksToNative(rail)
      rail.remove()
      configHomeEl = null
      configHomeParent = null
      configHomeNext = null
    }
  }
  const configToggle = mkToggleRow('编辑器配置收纳到侧边', '把文章配置块收进面板正下方、与面板同宽的框（内容原生，封面行 2.35+1:1 等高并排），关闭即原样归位', toggleConfigRail)
  thirdView.appendChild(configToggle.row)
  const CONFIG_TOGGLE_KEY = 'expubgoSideConfig'
  // 编辑器宽度滑动条（2026-10-16 范围 300–730、步进 10）：调节编辑卡 max-width——
  // 拖动即时生效、松手持久化；仅在「顶栏优化」开启时作用（原生态不碰）。
  // ⚠ 步进必须与 (max−min) 整除：旧版 300–650/step8 时 43.75 不整除，刻度
  // 永远落不到 650、最高 644（用户实锤「为什么最大是 644」）——730−300=430
  // 恰被 10 整除，滑到头精确 730。
  // editorMaxW 在 applyEditorFluid 里消费（调用时序晚于本初始化，TDZ 安全）
  const EDITOR_MAXW_KEY = 'expubgoEditorMaxW'
  const FLUID_TOGGLE_KEY = 'expubgoEditorFluid'
  const maxWLabel = document.createElement('span')
  maxWLabel.textContent = '730px'
  maxWLabel.style.cssText = 'flex:none;min-width:44px;text-align:right;color:#666;font-size:12px;'
  let editorMaxW = 730
  // 「编辑器可变宽度」开关 = **唯一门**（2026-10-16 埋点日志实锤：OR 判定下
  // 新版顶栏开启时「可变宽度=false」滑动条照常生效，开关形同虚设——用户
  // 「我不是有可变宽度的开关吗」）。新版顶栏不再隐式启用宽度定制；顶栏开 +
  // 可变宽度关时走 legacy（结构修正 + 原生 768 auto 居中，防窄屏遮挡回归）
  const fluidToggle = mkToggleRow('编辑器可变宽度', '勾选后才能用滑动条调整编辑器最大宽度，卡片在除去侧栏后的区间内居中，底部操作条同步同宽；关闭时编辑器回原生宽度', (on) => {
    void browser.storage.local.set({ [FLUID_TOGGLE_KEY]: on })
    syncEditorWidth()
  })
  thirdView.appendChild(fluidToggle.row)
  const editorWidthActive = () => fluidToggle.cb.checked
  // 宽度守卫观察器（2026-10-16 诊断实锤漂移：apply 落点 639 正确，数秒后
  // 诊断量到 left=825、inline ml 177→586 被外部改写，期间无新的 apply——
  // 微信自身布局 JS 会重写 #editor_pannel 内联样式。守卫：盯 style 属性，
  // ml/w 偏离我们写入的期望值即记改写现场并去抖重打；自己写的同值跳过，
  // 不自激。widthExpected 由 centerInPostSideZone（flow 态）落笔时更新）
  let widthGuard: MutationObserver | null = null
  const widthExpected = { ml: '', w: '' }
  const debouncedReapplyWidth = debounce(() => { if (editorWidthActive()) applyEditorFluid() }, 150)
  const startWidthGuard = () => {
    const pannel = document.querySelector<HTMLElement>('#editor_pannel')
    if (pannel == null) return
    if (widthGuard != null) widthGuard.disconnect()
    widthGuard = new MutationObserver(() => {
      const curMl = pannel.style.marginLeft
      const curW = pannel.style.width
      if (curMl === widthExpected.ml && curW === widthExpected.w) return
      logRail('宽度被外部改写: ml ' + widthExpected.ml + '→' + defaultTo(curMl, '无') + ' w ' + widthExpected.w + '→' + defaultTo(curW, '无') + '，重打')
      debouncedReapplyWidth()
    })
    widthGuard.observe(pannel, { attributes: true, attributeFilter: ['style'] })
  }
  const stopWidthGuard = () => { widthGuard?.disconnect(); widthGuard = null }
  const revertBottomBar = () => {
    const bottom = document.querySelector<HTMLElement>('#bottom_main')
    for (const prop of ['left', 'right', 'width', 'max-width', 'min-width', 'margin-left', 'margin-right']) {
      bottom?.style.removeProperty(prop)
    }
    // 内层链的重置一并撤（fixed 居中时写过）
    for (const inner of [...(defaultTo(bottom?.querySelectorAll<HTMLElement>('#js_button_area, .js_bot_bar, .tool_bar'), []))]) {
      for (const prop of ['width', 'margin-left', 'margin-right', 'left', 'right']) inner.style.removeProperty(prop)
    }
  }
  const syncEditorWidth = () => {
    const active = editorWidthActive()
    // 埋点：生效判定结果（两开关的勾选态 → 走哪条分支）
    logDebug('宽度', 'syncEditorWidth: active=' + active
      + '（新版顶栏=' + headerToggle.cb.checked + ' 可变宽度=' + fluidToggle.cb.checked + '）')
    // 滑动条整行随生效态显隐（2026-10-16 用户定则：可变宽度 false 时滚动条
    // 都不存在——不是置灰，是整行不出现）
    maxWSlider.disabled = !active
    sliderRow.style.display = active ? 'flex' : 'none'
    if (active) {
      applyEditorFluid()
      startWidthGuard()
    } else if (headerToggle.cb.checked) {
      // 新版顶栏仍开：结构修正保留，宽度回原生 768 auto 居中
      applyEditorFluidLegacy()
      stopWidthGuard()
      revertBottomBar()
    } else {
      revertEditorFluid()
      stopWidthGuard()
      revertBottomBar()
    }
  }
  const setEditorMaxW = (px: number, persist: boolean) => {
    editorMaxW = px
    maxWLabel.textContent = px + 'px'
    syncEditorWidth()
    if (persist) void browser.storage.local.set({ [EDITOR_MAXW_KEY]: px })
  }
  const sliderRow = document.createElement('div')
  // 滑动条整行跨两列（界面优化网格内）；可变宽度未勾时整行 display:none
  sliderRow.style.cssText = 'grid-column:1 / -1;display:flex;align-items:center;gap:8px;padding:6px 0;font-size:12px;color:#333;'
  const sliderLabel = document.createElement('span')
  sliderLabel.textContent = '编辑器宽度'
  sliderLabel.style.flex = 'none'
  const maxWSlider = document.createElement('input')
  maxWSlider.type = 'range'
  maxWSlider.min = '300'
  maxWSlider.max = '730'
  maxWSlider.step = '10'
  maxWSlider.value = '730'
  maxWSlider.style.cssText = 'flex:1;height:16px;cursor:pointer;accent-color:#1565C0;margin:0;'
  maxWSlider.addEventListener('input', () => { setEditorMaxW(Number(maxWSlider.value), false) })
  maxWSlider.addEventListener('change', () => { setEditorMaxW(Number(maxWSlider.value), true) })
  sliderRow.appendChild(sliderLabel)
  sliderRow.appendChild(maxWSlider)
  sliderRow.appendChild(maxWLabel)
  thirdView.appendChild(sliderRow)
  void browser.storage.local.get(EDITOR_MAXW_KEY).then((stored) => {
    const saved = Number(stored[EDITOR_MAXW_KEY])
    if (saved >= 300 && saved <= 730) {
      maxWSlider.value = String(saved)
      setEditorMaxW(saved, false)
    }
  })
  void browser.storage.local.get(FLUID_TOGGLE_KEY).then((stored) => {
    fluidToggle.cb.checked = stored[FLUID_TOGGLE_KEY] === true
    syncEditorWidth()
  })
  // 窗口变化重算左钉点（原生 768 卡落点随容器宽变化；不生效时不动——原生
  // 布局自己会响应）——200ms 防抖避免拖拽窗口期间连续重排
  window.addEventListener('resize', debounce(() => {
    if (editorWidthActive()) applyEditorFluid()
  }, 200))
  configToggle.cb.addEventListener('change', () => {
    void browser.storage.local.set({ [CONFIG_TOGGLE_KEY]: configToggle.cb.checked })
  })
  void browser.storage.local.get(CONFIG_TOGGLE_KEY).then((stored) => {
    if (stored[CONFIG_TOGGLE_KEY] === true) {
      configToggle.cb.checked = true
      toggleConfigRail(true)
    }
  })
  // ── 原生流程前还原 + 1s 对账（2026-10-16 二版，替代 URL/pushState 检测）──
  // 意图态 = 开关勾选（用户要收纳）；实际态 = 挂栏在不在页上。中间态两类：
  // ①点了文章列表/封面选择器 → 先整体还原原生——微信的弹窗 onOk 渲染按原生
  // DOM 结构做作用域遍历（renderIconTips→getComputedStyle(null) 实锤崩点），
  // 还原必须发生在微信 handler 之前（capture 阶段）；②换文章后挂栏里挂着
  // 上一篇的孤儿块（Vue 整体替换 #article_setting_area）。1s 对账把中间态
  // 收敛回意图态：该收没收 → 收；容器换了/挂栏缺块 → 弃旧块重搬。
  const COVER_RESTORE_SEL = '.js_cover_btn_area, .js_modifyCover, .js_chooseCover, .js_selectCoverFromContent, .js_imagedialog, .js_imageScan, .js_aiImage'
  // ── 原文链接编辑层 modal 化（2026-10-17 五轮定案，用户提议「popover 全改
  // modal」）──popover 的位置依赖锚点（微信按原生位坐标算锚，收纳态满页漂）；
  // modal 的位置只依赖视口（居中，收纳与否无关）。捕获到的编辑层一律 modal
  // 化：壳层 fixed 全屏 + flex 居中——对本来就是居中 modal 的是无害归一，对
  // popover 锚定形态的强制归中；微信节点只改呈现不改功能/结构，确定/取消照常
  // 工作，v-show/v-if 关闭不受影响。还原原生位时清掉样式。
  // **会话制**（同轮定案）：行点击开启会话，到「弹窗全关 + 捕获层不可见 + 距
  // 点击 >3s」才结束（reconcile 收口）——多弹窗序列（先弹小层再弹编辑器）中
  // caughtAlive 会在首层关闭的空档瞬间失效，单靠它守卫/点击豁免被打穿
  // （11:54:14 守卫抢还原、11:54:15 取消穿透，两连跳实锤）
  let readMoreCaught: HTMLElement | null = null
  let readMoreSession = false
  let lastReadMoreClickAt = 0
  // 样式锁（2026-10-17 九轮，12:41 追踪#7 实锤）：弹层实为 popover（非 weui
  // dialog），微信的 popover 定位器在滚动/开合时**重写 inline left/top** 把它
  // 拽回原生锚点（y=3637 瞬移）。锁 = 盯壳的 style/class 属性，微信一写就在
  // microtask 里纠正回居中——下一帧绘制前完成，视觉无闪烁。微信写
  // display:none（主动关闭）时不与之争，直接释放
  let readMoreLock: MutationObserver | null = null
  const READMORE_MODAL_PROPS: Array<[string, string]> = [
    ['position', 'fixed'],
    ['left', '50%'],
    ['top', '50%'],
    ['right', 'auto'],
    ['bottom', 'auto'],
    // 原生盒自带宽高（popover 500×150），translate 整体居中——不拉全屏壳、
    // 不碰 display（避免干扰微信的开合状态机）
    ['transform', 'translate(-50%, -50%)'],
    ['max-width', 'none'],
    ['z-index', '9999'],
  ]
  const applyReadMoreModal = (host: HTMLElement) => {
    for (const [prop, val] of READMORE_MODAL_PROPS) host.style.setProperty(prop, val, 'important')
  }
  const engageReadMoreLock = (host: HTMLElement) => {
    readMoreLock?.disconnect()
    let applying = false
    readMoreLock = new MutationObserver(() => {
      if (applying) return
      const attr = defaultTo(host.getAttribute('style'), '')
      if (attr.includes('display: none') || attr.includes('display:none')) {
        releaseReadMorePanel()
        return
      }
      applying = true
      applyReadMoreModal(host)
      applying = false
    })
    readMoreLock.observe(host, { attributes: true, attributeFilter: ['style', 'class'] })
  }
  const releaseReadMorePanel = () => {
    readMoreLock?.disconnect()
    readMoreLock = null
    if (readMoreCaught == null) return
    for (const [prop] of READMORE_MODAL_PROPS) readMoreCaught.style.removeProperty(prop)
    logRail('原文链接弹层 modal 样式已释放')
    readMoreCaught = null
  }
  const modalizeReadMorePanel = (el: HTMLElement, reason: string) => {
    // 优先 modal 化整个 dialog 壳（wrp 全屏层自带遮罩）；无 wrp 的裸 popover
    // 直接归中
    const host = defaultTo(el.closest<HTMLElement>('.weui-desktop-dialog__wrp'), el)
    // 漂移过程追踪（dev，2026-10-17 七轮用户要求）：modal 化前的壳坐标（微信
    // 把它弹在哪）、化后坐标、壳的直接子层结构（内层盒若是 absolute 定位，
    // 壳的 flex 居中够不着它——漂移会原样保留）、化后 1.2s 内每 150ms 的内盒
    // 坐标采样（微信反写样式/换节点导致的回跳会现形）
    const descEl = (n: HTMLElement): string => n.tagName + '.' + [...n.classList].slice(0, 3).join('.')
    const descRect = (n: HTMLElement): string => {
      const r = n.getBoundingClientRect()
      return 'x=' + Math.round(r.left) + ' y=' + Math.round(r.top) + ' w=' + Math.round(r.width) + ' h=' + Math.round(r.height)
    }
    if (import.meta.env.DEV) {
      logRail('modal 化[' + reason + '] 目标壳 ' + descEl(host) + ' ' + descRect(host) + '（化前·微信算的坐标）')
    }
    applyReadMoreModal(host)
    readMoreCaught = host
    engageReadMoreLock(host)
    logRail('原文链接弹层已 modal 化（视口居中·带样式锁）')
    if (import.meta.env.DEV) {
      logRail('modal 化后 壳 ' + descRect(host))
      for (const kid of [...host.children].slice(0, 4)) {
        if (kid instanceof HTMLElement) logRail('  壳子层 ' + descEl(kid) + ' pos=' + getComputedStyle(kid).position + ' ' + descRect(kid))
      }
      let sample = 0
      let seenAlive = host.getClientRects().length > 0
      const watch = setInterval(() => {
        sample += 1
        const alive = host.isConnected && host.getClientRects().length > 0
        if (alive) seenAlive = true
        // 弹层一关闭（节点移除/隐藏）**立即释放 modal 样式**（2026-10-17 八轮
        // 实锤「再点打不开」：样式残留在微信复用的弹层壳上，干扰它自己的开合
        // 状态机，下次打开失败）。宽限：预置 modal 化的壳此刻可能还隐藏（微信
        // ~100-300ms 后才开），没见过它可见之前不释放（10 拍宽限）。60s 上限
        // 防泄漏
        if (!alive && (seenAlive || sample >= 10)) {
          clearInterval(watch)
          releaseReadMorePanel()
          return
        }
        if (alive && sample <= 8) {
          logRail('  modal 追踪#' + sample + ' 盒 ' + descRect(host))
        }
        if (sample > 200) clearInterval(watch)
      }, 300)
    }
  }
  // 悬浮壳普查：全页 input/textarea 向上找最近 fixed/absolute 祖先（弹层壳）
  // ——input 数量少（标题/摘要/弹层内），比扫全 div 便宜且准；返回**当前可见**
  // 的壳集合，点击前后各扫一次 diff 出「新可见」的就是刚弹出的弹层
  const sweepFloatingPanels = (): Set<HTMLElement> => {
    const out = new Set<HTMLElement>()
    for (const inp of document.querySelectorAll<HTMLElement>('input, textarea')) {
      let cur = inp.parentElement
      while (cur != null && cur !== document.body) {
        const pos = getComputedStyle(cur).position
        if (pos === 'fixed' || pos === 'absolute') {
          const cs = getComputedStyle(cur)
          if (cs.display !== 'none' && cs.visibility !== 'hidden') out.add(cur)
          break
        }
        cur = cur.parentElement
      }
    }
    return out
  }
  const catchReadMorePanel = () => {
    const rail = document.getElementById(CONFIG_RAIL_ID)
    if (rail == null) return
    const before = sweepFloatingPanels()
    // 预置 modal 化（2026-10-17 十轮：12:47 两会话实测捕获都落 [900ms] 兜底
    // ——popover 是 v-show 型，节点常驻、开合只改 style/class，childList 观察
    // 器够不着，弹层总要先在漂移位渲染 900ms 再跳居中＝「还是弹了一下」。
    // 点击当拍直接 modal 化还隐藏着的目标（.js_url 输入框的 popover 壳），
    // 微信打开它的第一帧就是居中——零漂移零跳；v-if 型（节点不存在）自然落
    // 空，走下面的观察器/兜底）
    const preHost = document.querySelector<HTMLElement>('input.js_url')?.closest<HTMLElement>('.popover')
    if (preHost != null && readMoreCaught !== preHost) {
      modalizeReadMorePanel(preHost, '预置')
    }
    // 壳判定与处理（即时捕获 / 定时兜底共用）：diff 出新可见悬浮壳 → 文字特征
    // 加权排序 → inline 展开不动 / 越界 modal 化。返回是否已处理
    const attempt = (reason: string): boolean => {
      const now = sweepFloatingPanels()
      const fresh = [...now].filter((el) => !before.has(el))
        .filter((el) => readMoreCaught == null || (!readMoreCaught.contains(el) && !el.contains(readMoreCaught)))
        .map((el) => {
          const txt = defaultTo(el.textContent, '')
          // 打分：设置族 popover 类名 > 文字特征——行推广后（十一轮）弹层可能
          // 是平台推荐等无「链接」字样的，族类名 popover_article_setting* 是
          // 最稳的信号
          const clsScore = [...el.classList].some((c) => c.startsWith('popover_article_setting')) ? 2 : 0
          const score = clsScore
            + (txt.includes('原文链接') ? 2 : 0)
            + (txt.includes('链接') || txt.includes('http') || txt.includes('推荐') ? 1 : 0)
          return { el, score }
        })
        .sort((a, b) => b.score - a.score)
      const first = fresh[0]?.el
      if (isNil(first)) return false
      // 捕获瞬间留痕（dev）：新可见壳的身份 + 坐标 + 捕获路径（即时/900ms）
      // ——漂移过程的起点
      if (import.meta.env.DEV) {
        const r0 = first.getBoundingClientRect()
        logRail('原文链接捕获[' + reason + '] ' + first.tagName + '.' + [...first.classList].slice(0, 3).join('.') + ' x=' + Math.round(r0.left) + ' y=' + Math.round(r0.top) + ' w=' + Math.round(r0.width) + ' h=' + Math.round(r0.height) + ' 挂栏内=' + rail.contains(first))
      }
      const rr = rail.getBoundingClientRect()
      const pr = first.getBoundingClientRect()
      const insideRail = rail.contains(first)
      const clipped = pr.left < rr.left - 2 || pr.right > rr.right + 2 || pr.top < rr.top - 2 || pr.bottom > rr.bottom + 2
      if (insideRail && !clipped) {
        logRail('原文链接弹层 inline 展开在挂栏内，无需处理（' + reason + '）')
        railReadMoreProbe('点击后' + reason)
        return true
      }
      modalizeReadMorePanel(first, reason)
      railReadMoreProbe('modal 化后')
      return true
    }
    // 即时捕获（2026-10-17 六轮）：旧版固定 900ms 延迟捕获——期间弹层先以微信
    // 算的原生位坐标出现、捕获后才跳到居中，每次点击都可见地「跳一下」
    // （12:09 日志实锤：46.9 才 modal 化，之前 900ms 弹层在漂移位）。改为点击
    // 即挂 body 观察器，弹层节点一冒头当拍 modal 化（淡入 ~300ms，捕获在其间
    // 完成，视觉上直接以居中形态出现）。**十轮补 attributes 通道**：v-show 型
    // 弹层开合只改 style/class，childList 看不见（12:47 实测两次都落 900ms
    // 兜底）；窗口只有 900ms，attributes 噪音可控。900ms 兜底末试 + 未捕获留痕
    const obs = new MutationObserver(() => { if (attempt('即时')) obs.disconnect() })
    obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] })
    setTimeout(() => {
      obs.disconnect()
      if (!attempt('900ms')) {
        logRail('原文链接弹层未捕获（900ms 内无新增悬浮层）')
        railReadMoreProbe('点击后900ms')
      }
    }, 900)
  }
  // 原文链接行探针（dev，2026-10-17「框漂移到不知道哪里」排障）：文字锚点找
  // 到行，拍行的几何 + 行内非静态定位子元素（弹层候选：挂行内还是容器外、
  // 坐标是否飘出行 rect）+ 行是否还在配置容器内——漂移发生在哪一跳直接可读
  const railReadMoreProbe = (reason: string) => {
    if (!import.meta.env.DEV) return
    const rows = [...document.querySelectorAll<HTMLElement>('.setting-group__checkbox-item')]
      .filter((r) => defaultTo(r.textContent, '').includes('原文链接'))
    if (rows.length === 0) { logRail('原文链接[' + reason + '] 行未找到'); return }
    const row = rows[0]
    if (isNil(row)) return
    const rect = row.getBoundingClientRect()
    const parts = ['行[x=' + Math.round(rect.left) + ' y=' + Math.round(rect.top) + ' w=' + Math.round(rect.width) + ' h=' + Math.round(rect.height) + '] 在容器内=' + (row.closest('#article_setting_area') != null)]
    for (const el of row.querySelectorAll<HTMLElement>('*')) {
      const pos = getComputedStyle(el).position
      if (pos === 'static' || parts.length >= 6) continue
      const er = el.getBoundingClientRect()
      parts.push(el.tagName + '.' + [...el.classList].slice(0, 2).join('.') + '(' + pos + ' x=' + Math.round(er.left) + ' y=' + Math.round(er.top) + ' w=' + Math.round(er.width) + ' h=' + Math.round(er.height) + ')')
    }
    logRail('原文链接[' + reason + '] ' + parts.join(' | '))
    // 行内展开形态（h>60，2026-10-17 八轮「URL 已存在再点→未捕获但行变高」）：
    // 行内可见子元素全量拍出——展开区在行内是什么结构、有没有被挂栏裁掉，直接
    // 可读（弹窗形态不需要这段，弹窗由 modal 化侧的探针负责）
    if (rect.height > 60) {
      const kids: string[] = []
      for (const el of row.querySelectorAll<HTMLElement>('*')) {
        if (kids.length >= 12) break
        const er = el.getBoundingClientRect()
        if (er.width === 0 && er.height === 0) continue
        kids.push(el.tagName + '.' + [...el.classList].slice(0, 2).join('.') + '[' + Math.round(er.left) + ',' + Math.round(er.top) + ' ' + Math.round(er.width) + '×' + Math.round(er.height) + ']')
      }
      logRail('原文链接[行内展开] ' + kids.join(' | '))
    }
  }
  let lastNativeRestoreAt = 0
  // 静默保持期（软还原/抢救后到允许重新收纳之间；见 unstowForNativeFlow 注释）
  let nativeHoldUntil = 0
  // 弹窗在场判定（2026-10-16 二连坑实锤后的三版）：①认「可见」不认「存在」
  // ——微信弹窗是 v-show 常驻壳，display:none 后仍被 querySelector 命中，
  // 按存在判定把对账永久堵死；②显式类名列表兜不住批次弹窗
  // （__editor_batch_dialogs__，新建/切换用）——对账在弹窗中途把块抢收回
  // 挂栏 → onOk 渲染崩（renderIconTips）→ 微信 patch 中断成「脏补丁」，
  // 封面永远停在旧图（「新建带老封面」根因）。终版：class 含 dialog/modal
  // 的**任意可见元素**（子串匹配、大小写不敏感——弹窗壳的包装层类名各异，
  // 全家桶子串是唯一不猜具体类名的兜法）；getClientRects 为空 = 无布局盒
  // （自身或祖先 display:none）；不用 offsetParent——fixed 元素它恒为 null
  const DIALOG_SEL = '[role=dialog], [class*="dialog" i], [class*="modal" i]'
  // 弹窗可见判定（2026-10-16 四版）：子串匹配会误命中**按钮级**元素——弹窗
  // 普查实锤：编辑器工具栏「图片」按钮 pop-opr__button.js_imagedialog 的
  // class 含 dialog 且常年可见，导致弹窗判定恒真：收纳刚完成 300ms 就被
  // 守卫「检测到弹窗」还原，对账又被永久堵死，用户陷入开关拉锯。弹窗是
  // **大面积容器**：交互叶元素直接排除 + 尺寸门槛双保险；
  // getClientRects 为空 = 无布局盒（自身或祖先 display:none）；
  // 不用 offsetParent——fixed 元素它恒为 null
  const isDialogVisible = (el: Element): boolean => {
    if (!(el instanceof HTMLElement)) return false
    if (el.getClientRects().length === 0) return false
    const tag = el.tagName
    if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'SPAN' || tag === 'I' || tag === 'SVG') return false
    const r = el.getBoundingClientRect()
    return r.width >= 240 && r.height >= 120
  }
  const hasOpenDialog = (): boolean => {
    for (const el of document.querySelectorAll(DIALOG_SEL)) {
      if (isDialogVisible(el)) return true
    }
    return false
  }
  // dev 弹窗普查（对账等待原因变化时打出）：匹配总数 + 前几个可见例的类名
  // ——弹窗判定再失手时，下一份日志直接点名是谁没被认出来/谁在误挡
  const dialogCensus = (): string => {
    if (!import.meta.env.DEV) return ''
    let total = 0
    const visible: string[] = []
    for (const el of document.querySelectorAll(DIALOG_SEL)) {
      total += 1
      if (isDialogVisible(el) && visible.length < 3) visible.push([...el.classList].slice(0, 2).join('.') || el.tagName)
    }
    return '（弹窗匹配' + total + ' 可见:' + (visible.join(' / ') || '无') + '）'
  }
  // 封面快照（dev 排障）：封面槽位类名 + 预览图 URL 尾——「新建带老封面」
  // 靠它分清挂栏里装的到底是哪篇文章的图
  const coverSnapshot = (): string => {
    const coverArea = document.querySelector('#js_cover_area')
    if (coverArea == null) return '无封面区'
    let url = '空bg'
    const preview = coverArea.querySelector<HTMLElement>('.js_cover_preview_new')
    if (preview != null) {
      const bg = preview.style.backgroundImage || getComputedStyle(preview).backgroundImage
      const m = /mmbiz[^")]+/.exec(bg)
      url = m != null ? '…' + m[0].slice(-24) : (bg !== '' && bg !== 'none' ? '非mmbiz' : '空bg')
    }
    return [...coverArea.classList].slice(0, 2).join('.') + ' bg=' + url
  }
  document.addEventListener('click', (ev) => {
    const target = ev.target instanceof HTMLElement ? ev.target : null
    if (target == null) return
    // 封面选择器点击优先判定（挂栏内的也算）——微信封面弹窗点确定靠 DOM
    // 遍历找封面区，收纳位找不到就静默失败。⚠ 必须限定在封面组内：
    // .js_imagedialog 等类名在编辑器工具栏（pop-opr「图片」按钮）同名复用，
    // 不限定则点工具栏图片按钮也会误触发还原（2026-10-16 弹窗普查连带发现）
    const isCoverFlow = target.closest('#js_cover_description_area') != null && target.closest(COVER_RESTORE_SEL) != null
    if (isCoverFlow) {
      // 封面选择器（挂栏内的也算，先于插件 UI 排除判定）——微信封面弹窗
      // 点确定靠 DOM 遍历找封面区，收纳位找不到就静默失败
      if (document.getElementById(CONFIG_RAIL_ID) != null) {
        unstowForNativeFlow('原生流程前整体还原（封面选择）')
      }
      return
    }
    // 原文链接行点击（2026-10-17 二版：用户否决「点击即还原」的跳屏体验）：
    // 放行点击让微信原生展开/弹层，900ms 后把弹层**抓到挂栏旁**（fixed 重定位，
    // 微信节点只挪位置不改功能——底部按钮/Logo 真身搬家同款先例）。挂栏内
    // inline 正常展开则不动；万一弹层流程触发渲染崩，RENDER_ERROR 抢救钩子
    // 兜底还原。文字锚点判定：命中行文字含「原文链接」。必须放在插件 UI
    // 排除判定之前——行在挂栏内，放后面被排除表吞掉
    // 设置行 popover 会话（2026-10-17 十一轮：平台推荐行实锤——同族 popover
    // （js_article_setting_ratio 单选/check-tips 文案都在弹层里），行点击没开
    // 会话 → 弹层按原生锚点漂移打开 → 点里面的单选穿透默认面还原跳屏
    // 12:49:56。从「原文链接行」推广到**任意设置行**〔.setting-group__
    // checkbox-item〕：开会话 + 捕获/预置 modal 化；inline 行（留言/赞赏等）
    // 无弹层可捕，观察器 900ms 自然空转 no-op）
    const readMoreRow = target.closest('.setting-group__checkbox-item')
    if (readMoreRow != null) {
      if (document.getElementById(CONFIG_RAIL_ID) != null) {
        readMoreSession = true
        lastReadMoreClickAt = Date.now()
        catchReadMorePanel()
      }
      return
    }
    // 原文链接编辑会话豁免 v4（2026-10-17 五轮：会话制取代 caughtAlive/时间
    // 窗——多弹窗序列中 caughtAlive 在首层关闭的空档失效，11:54:15 点「取消」
    // 仍穿透默认面还原）。会话期内弹层内的点击（含遮罩）不还原。九轮补：
    // 弹层实测是 **popover**（.popover / .popover_article_setting_large，确定/
    // 取消是 A.btn.btn_primary）而非 weui dialog——选择器加 .popover 家族
    // （12:41:40 点「确定」穿透实锤）
    if (readMoreSession) {
      if (target.closest('.weui-desktop-dialog__wrp, .popover') != null) return
      if (readMoreCaught != null && readMoreCaught.contains(target)) return
    }
    // 默认面还原（2026-10-17 删除文章实锤收口）：旧版只认 #js_mp_sidemenu
    // 内的点击，但删除链的「确定」在 **body 级弹窗**、悬停菜单也是 body 级
    // popover——侧栏判定漏掉它们 → 挂栏态点确定 → select 渲染崩。改为排除
    // 法：插件自家 UI（面板/挂栏/自绘横条）与编辑器本体（正文卡/标题/工具
    // 条——编辑操作不涉设置区管线）之外**一律先还原**
    if (target.closest('#' + EXPUB_PANEL_ID + ', #' + CONFIG_RAIL_ID + ', #' + TOPBAR_ID + ', #editor_pannel, #title, .edui-editor-toolbarbox') != null) return
    if (document.getElementById(CONFIG_RAIL_ID) == null) {
      // 块已在原生位（收纳没开/框已被移除）——留痕：若 onOk 渲染随后仍
      // 崩，即证明崩因不是「还原缺失」而是「中途被抢收」
      if (configToggle.cb.checked) logRail('点击原生入口（块已原生位）' + dialogCensus())
      return
    }
    // 还原目标留痕（dev）：下次「框漂移」类问题，点的什么一眼可辨
    if (import.meta.env.DEV) {
      logRail('默认面还原 · 点击=' + target.tagName + '.' + [...target.classList].slice(0, 2).join('.') + '「' + defaultTo(target.textContent, '').trim().slice(0, 12) + '」' + dialogCensus())
    }
    unstowForNativeFlow('原生流程前整体还原（默认面）')
  }, true)
  // 弹窗出现的瞬间若块还收纳着 → 立即软还原（点击面猜不全的兜底：不管
  // 弹窗从哪个入口打开，出现即还原；用户点到弹窗内按钮至少还需数百毫秒，
  // onOk 渲染时块必已回原生位）。批次弹窗的 onClose→onOk 链是单次点击连
  // 锁驱动，还原必须发生在链首之前——本守卫保证链首（首弹窗出现）时已原生
  // 挂栏几何探针（2026-10-17 用户排障：收纳中点删除文章 → 确认弹窗 → 布局
  // 「偏移到畸形上方」）：面板/挂栏/列表三者的 top/h/父层 + 列表子元素顺序，
  // 任何列表变更/弹窗开合都拍一张——位置漂移发生在哪一跳一目了然
  const railGeometryProbe = (reason: string) => {
    const list = document.getElementById('js_side_article_list')
    const panel = document.getElementById(EXPUB_PANEL_ID)
    const rail = document.getElementById(CONFIG_RAIL_ID)
    const fmt = (el: HTMLElement | null): string => el == null
      ? '无'
      : 'top=' + Math.round(el.getBoundingClientRect().top) + ' h=' + Math.round(el.getBoundingClientRect().height) + ' 在列表第' + defaultTo(list?.children != null ? [...list.children].indexOf(el) : -1, -1) + '位'
    logRail('几何[' + reason + '] 面板(' + fmt(panel) + ') 挂栏(' + fmt(rail) + ') 列表top=' + (list != null ? Math.round(list.getBoundingClientRect().top) : '无'))
    if (list != null) {
      logRail('几何[' + reason + '] 子元素: ' + [...list.children].map((c) => c.id || String(c.className).split(' ')[0]).join(',').slice(0, 220))
    }
  }
  // 列表结构变更（删除文章后 Vue 重排/重建列表——面板挂载锚点与挂栏位置
  // 都可能被冲掉）→ 去抖 400ms 拍几何快照。⚠ 必须 subtree：文章卡在深层
  // 子容器（appmsg_container_bd）里，首版只盯直接 childList 时删除卡后
  // 探针一次都没触发（10:56 实锤，仅初始化拍了一张）
  const sideListHost = document.getElementById('js_side_article_list')
  if (sideListHost != null) {
    const debouncedListProbe = debounce(() => { railGeometryProbe('列表变更') }, 400)
    new MutationObserver(() => { debouncedListProbe() }).observe(sideListHost, { childList: true, subtree: true })
  }
  const debouncedDialogGuard = debounce(() => {
    if (document.getElementById(CONFIG_RAIL_ID) == null) return
    if (!hasOpenDialog()) return
    // 原文链接编辑会话豁免（2026-10-17 五轮会话制：多弹窗序列中 caughtAlive
    // 会在首层关闭的空档失效，11:54:14 守卫抢还原实锤）。会话由行点击开启、
    // reconcile 收口（弹窗全关 + 捕获层不可见 + 距点击 >3s）——会话期不还原，
    // 配置区全程安稳收纳；URL 编辑在收纳态功能完全正常（11:54 五轮实测：打
    // 字、行更新全成功），真崩还有 RENDER_ERROR 抢救钩子兜底
    if (readMoreSession) return
    // 弹窗文案采集（2026-10-17）：可见弹窗的首 60 字——「是否删除xx」这类
    // 确认框是谁、何时出现，与几何快照对时
    const dialogEl = [...document.querySelectorAll<HTMLElement>('[class*="dialog" i], [class*="modal" i], [role=dialog]')]
      .find((el) => el instanceof HTMLElement && el.getClientRects().length > 0)
    const dialogText = defaultTo(dialogEl?.textContent, '').replace(/\s+/g, ' ').trim().slice(0, 60)
    railGeometryProbe('弹窗出现「' + dialogText + '」')
    unstowForNativeFlow('弹窗出现' + dialogCensus())
    // 弹窗关闭后补拍一张（确认删除 → 列表重排 → 位置漂移的主嫌疑现场）
    const afterClose = debounce(() => {
      if (hasOpenDialog()) { afterClose.cancel != null && afterClose(); return }
      railGeometryProbe('弹窗关闭后')
    }, 800)
    afterClose()
  }, 300)
  new MutationObserver(debouncedDialogGuard).observe(document.body, { childList: true, subtree: true })
  // 对账等待原因迁移留痕（dev）：被挡时只在原因**变化**那一刻打一行（含弹窗
  // 普查）——弹窗判定再失手，下一份日志直接点名谁没被认出来/谁在误挡
  // 静默窗（十二轮 2.5s→1s）：静默保持到期直调对账的那一拍必须放行——保持
  // 1.2s + 静默窗 1s，提示停留 ≈1.3s 即收回；批次链安全不靠它（批次嗅探路径
  // 显式传 2.5s 保持），弹窗在场门照旧拦误抢
  const NATIVE_QUIET_MS = 1000
  let lastBlockReason = ''
  const reconcileConfigRail = () => {
    // 原文链接编辑会话收口（2026-10-17 五轮）：弹窗全关 + 捕获层不可见 + 距
    // 点击 >3s → 会话结束，守卫/点击豁免随之解除（没有这一步，会话开着守卫
    // 被永久跳过）
    if (readMoreSession && !hasOpenDialog()
      && (readMoreCaught == null || !readMoreCaught.isConnected || readMoreCaught.getClientRects().length === 0)
      && Date.now() - lastReadMoreClickAt > 3000) {
      readMoreSession = false
      // 兜底释放：弹层关闭的即时释放（modal 追踪 interval）万一失手，这里再
      // 兜一次——样式残留在微信复用的弹窗壳上会破坏下次打开
      releaseReadMorePanel()
      logRail('原文链接会话结束')
    }
    if (!configToggle.cb.checked) return
    const rail = document.getElementById(CONFIG_RAIL_ID)
    const area = document.getElementById('article_setting_area')
    if (rail == null) {
      // 弹窗在场 / 静默窗内 / 静默保持期：微信流程进行中，不抢搬（等弹窗
      // 关闭、新文章渲染落定再收）
      let reason = ''
      if (hasOpenDialog()) reason = '弹窗在场'
      else if (Date.now() < nativeHoldUntil) reason = '静默保持'
      else if (Date.now() - lastNativeRestoreAt < NATIVE_QUIET_MS) reason = '静默窗'
      else if (area == null || area.children.length === 0) reason = '区空(渲染中)'
      if (reason !== '') {
        if (reason !== lastBlockReason) logRail('对账等待: ' + reason + dialogCensus())
        lastBlockReason = reason
        return
      }
      lastBlockReason = ''
      if (area == null) return
      logRail('对账：重新收纳（' + area.children.length + ' 块）' + dialogCensus())
      toggleConfigRail(true)
      return
    }
    const homeStale = configHomeEl == null || !configHomeEl.isConnected || configHomeEl !== area
    if (homeStale) {
      // 容器被 Vue 整换（换文章/新建）→ 弃旧块重搬（观察器聋了也兜得住）
      logRail('对账：容器已更换，弃旧块重搬')
      applyConfigRail()
      ensureConfigObserver()
      return
    }
    // 软还原态（框在块走）或挂栏缺块：与无框态**同一套门**——弹窗不可见 +
    // 静默窗过了才收，否则微信流程中途被抢收 = renderIconTips 崩
    const softState = document.getElementById(RAIL_HINT_ID) != null
    const emptyRail = area != null && area.children.length > 0 && (rail.children.length <= 1 || softState)
    if (emptyRail) {
      let reason = ''
      if (hasOpenDialog()) reason = '弹窗在场'
      else if (Date.now() < nativeHoldUntil) reason = '静默保持'
      else if (Date.now() - lastNativeRestoreAt < NATIVE_QUIET_MS) reason = '静默窗'
      if (reason !== '') {
        if (reason !== lastBlockReason) logRail('对账等待: ' + reason + dialogCensus())
        lastBlockReason = reason
        return
      }
      lastBlockReason = ''
      if (area == null) return
      logRail('对账：重新收纳（' + area.children.length + ' 块）' + dialogCensus())
      applyConfigRail()
      ensureConfigObserver()
    }
  }
  // 500ms 节拍（2026-10-16 从 1s 收紧）：settle 后保持只剩 800ms，1s 节拍
  // 会平白多等半拍；每跳只是几次 getElementById/querySelector，开销可忽略
  setInterval(reconcileConfigRail, 500)
  // 后交给 observer 防重渲染；无论收纳开关状态，原生位同样 [2.35|1:1]。
  // 换文章/新建时 Vue 会整个替换封面组——观察挂栏容器的子树（而非封面组本身），
  // 节点被换时也能触发重排行
  {
    let coverRowTries = 0
    const coverRowTimer = setInterval(() => {
      applyCoverRow()
      coverRowTries += 1
      const previewEl = document.getElementById('expubgo-square-cover-preview')
      if ((previewEl != null && previewEl.parentElement?.id === 'expubgo-cover-row') || coverRowTries >= 60) {
        clearInterval(coverRowTimer)
        const railHost = document.getElementById(CONFIG_RAIL_ID) || document.getElementById('js_side_article_list')
        if (railHost != null) {
          const debouncedCoverRow = debounce(applyCoverRow, 200)
          new MutationObserver(() => { debouncedCoverRow() }).observe(railHost, { childList: true, subtree: true })
        }
      }
    }, 500)
  }
  // 布局诊断：量侧栏与编辑器的实际几何位置，找出谁还在占空间
  const btnDiag = document.createElement('button')
  btnDiag.type = 'button'
  btnDiag.textContent = '布局诊断'
  btnDiag.style.cssText = `
    display:inline-flex;align-items:center;justify-content:center;
    width:100%;height:30px;border:1px dashed #999;border-radius:4px;
    background:#fff;color:#666;font-size:12px;cursor:pointer;font-family:inherit;
  `
  btnDiag.onclick = () => {
    const side = document.querySelector('#js_side_article_list')
    // .ProseMirror 会命中多个（正文 + 摘要等迷你编辑器），querySelector 取第一个往往量到 30px 的迷你款——
    // 按高度排序取最高的才是正文编辑器；无 ProseMirror 时退回旧版锚点
    const editors = [...document.querySelectorAll('.ProseMirror')]
    const editor = editors.sort((a, b) => b.getBoundingClientRect().height - a.getBoundingClientRect().height)[0]
      || document.querySelector('#js_editor')
      || document.querySelector('.edui-body-container')
    const toolbar = document.querySelector('.edui-editor-toolbarbox')
    const header = document.querySelector('#header')
    const main = document.querySelector('.edit_area') || document.querySelector('.main_editor') || document.querySelector('#js_editor_box')
    // 诊断版本号——旧构建的输出没有此行，一眼识破「没刷新就贴」的循环
    const rows = ['诊断 v8（+原生位头部→封面间隙）', 'ProseMirror 数量: ' + editors.length]
    // ── 原生位「头部→封面」间隙剖析（2026-10-16 用户报告：还原原生后 head
    // 距封面（起始 DOM）距离太大）——量头部条底沿到封面组顶沿之间被谁占据：
    // 容器前后兄弟、容器/封面组自身 margin+padding（含行内残留——还原清理
    // 漏项会在这里现形）、封面组之前的全部兄弟占位 ──
    {
      const areaEl = document.getElementById('article_setting_area')
      const coverGroup = document.getElementById('js_cover_description_area')
      if (areaEl == null || coverGroup == null) {
        rows.push('原生位间隙: 容器或封面组未找到（当前可能收纳中）')
      } else {
        const areaR = areaEl.getBoundingClientRect()
        const coverR = coverGroup.getBoundingClientRect()
        rows.push('--- 原生位头部→封面间隙 ---')
        rows.push('容器top=' + Math.round(areaR.top) + ' 封面组top=' + Math.round(coverR.top) + ' 容器内差=' + Math.round(coverR.top - areaR.top))
        const prevSib = areaEl.previousElementSibling
        if (prevSib != null) {
          const pr = prevSib.getBoundingClientRect()
          const pcs = getComputedStyle(prevSib)
          rows.push('容器前兄弟 <' + prevSib.tagName.toLowerCase() + (prevSib.id ? '#' + prevSib.id : '') + '.' + String(prevSib.className).split(' ').slice(0, 2).join('.') + '>: h=' + Math.round(pr.height) + ' bottom=' + Math.round(pr.bottom) + ' mb=' + pcs.marginBottom)
        }
        const acs = getComputedStyle(areaEl)
        rows.push('容器自身: mt=' + acs.marginTop + ' pt=' + acs.paddingTop + ' inline.mt=' + defaultTo(areaEl.style.marginTop, '无') + ' inline.pt=' + defaultTo(areaEl.style.paddingTop, '无'))
        const gcsCover = getComputedStyle(coverGroup)
        rows.push('封面组: mt=' + gcsCover.marginTop + ' pt=' + gcsCover.paddingTop + ' inline.mt=' + defaultTo(coverGroup.style.marginTop, '无') + ' inline.pt=' + defaultTo(coverGroup.style.paddingTop, '无'))
        for (const sib of [...areaEl.children]) {
          if (sib === coverGroup) break
          const sr = sib.getBoundingClientRect()
          const scs = getComputedStyle(sib)
          rows.push('  封面组前兄弟 <' + sib.tagName.toLowerCase() + (sib.id ? '#' + sib.id : '') + '>: h=' + Math.round(sr.height) + ' top=' + Math.round(sr.top) + ' mt=' + scs.marginTop)
        }
      }
    }
    // 底带钉底元素扫描（2026-10-15「窄屏底部白条·②固定贴底」案情）：视口底 60px 条带内
    // 所有 fixed/sticky 可见元素无论底色全点名；外加 iframe 计数（条在 iframe 里时主文档
    // 扫不到，计数提示去那边找）
    {
      const bandY = window.innerHeight - 60
      const fixedHits: string[] = []
      for (const el of [...document.querySelectorAll<HTMLElement>('div,section,footer,aside')]) {
        if (el.id.startsWith('expubgo-')) continue
        const csEl = getComputedStyle(el)
        if (csEl.position !== 'fixed' && csEl.position !== 'sticky') continue
        if (csEl.display === 'none' || csEl.visibility === 'hidden') continue
        const r = el.getBoundingClientRect()
        if (r.width < window.innerWidth * 0.4 || r.height < 4) continue
        if (r.bottom < bandY || r.top > window.innerHeight) continue
        fixedHits.push('  <' + el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className ? '.' + String(el.className).split(' ').slice(0, 2).join('.') : '') + '> top=' + Math.round(r.top) + ' h=' + Math.round(r.height) + ' w=' + Math.round(r.width) + ' bg=' + csEl.backgroundColor + ' z=' + csEl.zIndex)
        if (fixedHits.length >= 10) break
      }
      rows.push(fixedHits.length === 0 ? '底带钉底元素: 无' : '--- 底带钉底元素（' + fixedHits.length + '）---')
      for (const h of fixedHits) rows.push(h)
      rows.push('iframe 数: ' + document.querySelectorAll('iframe').length)
    }
    // 配置区结构验证：原容器（configHomeEl）剩余子块 + 其父层子块——爬山切片是否抓全的依据
    if (configHomeEl != null) {
      rows.push('--- 配置原容器剩余子元素（' + configHomeEl.children.length + ' 个）---')
      ;[...configHomeEl.children].forEach((child, i) => {
        rows.push('  #' + i + ' <' + child.tagName.toLowerCase() + (child.id ? '#' + child.id : '') + (child.className ? '.' + String(child.className).split(' ').slice(0, 2).join('.') : '') + '> w=' + Math.round(child.getBoundingClientRect().width) + ' display=' + getComputedStyle(child).display)
      })
      const up = configHomeEl.parentElement
      if (up != null) {
        rows.push('--- 原容器父层子元素（' + up.children.length + ' 个）---')
        ;[...up.children].forEach((child, i) => {
          rows.push('  #' + i + ' <' + child.tagName.toLowerCase() + (child.id ? '#' + child.id : '') + (child.className ? '.' + String(child.className).split(' ').slice(0, 2).join('.') : '') + '> w=' + Math.round(child.getBoundingClientRect().width) + ' display=' + getComputedStyle(child).display)
        })
      }
    }
    // 挂栏现状 + 行明细（2026-10-16 用户需求：高度/间距数据化）——收纳列每行的标题、
    // 几何、纵向节奏（marT/padT/线宽），间距是否一致一读便知；含封面行等高验证
    const railProbe = document.getElementById(CONFIG_RAIL_ID)
    if (railProbe != null) {
      const railRect = railProbe.getBoundingClientRect()
      rows.push('挂栏: top=' + Math.round(railRect.top) + ' 总高=' + Math.round(railRect.height) + ' w=' + Math.round(railRect.width) + ' 块数=' + railProbe.children.length)
      const rowsList = railProbe.querySelectorAll<HTMLElement>('.setting-group__content.origined__area-new,.setting-group__checkbox-item,.setting-group__content:not(.setting-group__checkbox-wrp):not(.setting-group__content_main)')
      rows.push('--- 挂栏行明细（' + rowsList.length + ' 行）---')
      rowsList.forEach((el, i) => {
        const cs3 = getComputedStyle(el)
        if (cs3.display === 'none') { rows.push('  行#' + i + ' 隐藏'); return }
        const r = el.getBoundingClientRect()
        const label = defaultTo(el.textContent?.trim().slice(0, 8), '')
        rows.push('  行#' + i + '「' + label + '」 top=' + Math.round(r.top) + ' h=' + Math.round(r.height) + ' marT=' + cs3.marginTop + ' padT=' + cs3.paddingTop + ' 线上=' + cs3.borderTopWidth + ' 线下=' + cs3.borderBottomWidth)
      })
      const coverRowProbe = document.getElementById('expubgo-cover-row')
      if (coverRowProbe != null) {
        const cRow = coverRowProbe.getBoundingClientRect()
        const cells = [...coverRowProbe.children].map((c) => Math.round(c.getBoundingClientRect().height))
        rows.push('封面行: top=' + Math.round(cRow.top) + ' h=' + Math.round(cRow.height) + ' 两格高=[' + cells.join(',') + ']（等高验证）')
      }
      // 文字相对分割线的偏心量（2026-10-16 用户需求：视觉是否垂直居中）——线到文字顶
      // dTop、文字底到下一行线 dBot，两值相等 = 居中
      rows.push('--- 行内偏心测量（线→字顶 dTop / 字底→下行线 dBot）---')
      const visibleRows = [...rowsList].filter((el) => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0)
      visibleRows.forEach((el, vi) => {
        const r = el.getBoundingClientRect()
        const cs4 = getComputedStyle(el)
        const borderTop = Number.parseFloat(cs4.borderTopWidth)
        const padTop = Number.parseFloat(cs4.paddingTop)
        const dTop = Math.round(borderTop + padTop)
        const label = defaultTo(el.textContent?.trim().slice(0, 6), '')
        // 下一行线位置（= next.top，border 已含在内）− 本行底 = dBot
        const next = visibleRows[vi + 1]
        const dBot = next != null ? Math.round(next.getBoundingClientRect().top - r.bottom) : -1
        rows.push('  「' + label + '」 h=' + Math.round(r.height) + ' dTop=' + dTop + ' dBot=' + dBot + (dTop === dBot ? ' ✓' : ' ✗'))
      })
      // checkbox 系行内右对齐验证：值文字右缘 vs 行右缘
      rows.push('--- 行内右对齐（值文字 right vs 行 right）---')
      visibleRows.forEach((el) => {
        const r = el.getBoundingClientRect()
        const label = defaultTo(el.textContent?.trim().slice(0, 6), '')
        // origined 系：switch 元素；checkbox 系：allow_click_opr 内的值 span
        const valueEl = el.querySelector<HTMLElement>('.setting-group__switch-tips, .lbl_content_desc')
        if (valueEl != null) {
          const vr = valueEl.getBoundingClientRect()
          const gap = Math.round(r.right - vr.right)
          rows.push('  「' + label + '」 行right=' + Math.round(r.right) + ' 值right=' + Math.round(vr.right) + ' gap=' + gap + (gap >= 0 && gap <= 20 ? ' ✓' : ' ✗'))
        }
      })
    }
    // 冻结追踪日志（环形缓冲区最近 50 条）——冻结时打出看最后时间戳距离冻结时刻的差值
    rows.push('--- 收纳追踪日志（最近 ' + railLog.length + ' 条）---')
    for (const line of railLog) rows.push('  ' + line)
    if (railLog.length === 0) rows.push('  （无）')
    // 微信 JS 报错（搬家后 DOM 遍历可能断——看 console 错误有没有 expubgo 相关的）
    rows.push('--- window 错误（最近 5 条）---')
    for (const err of recentErrors.slice(-5)) rows.push('  ' + err)
    if (recentErrors.length === 0) rows.push('  （无）')
    // + 封面探测源 + rail 与 article_setting_area 的 DOM 关系
    {
      const area = document.getElementById('article_setting_area')
      const railEl = document.getElementById(CONFIG_RAIL_ID)
      const coverProbeEl = document.querySelector('#js_cover_area')
      const previewEl = document.getElementById('expubgo-square-cover-preview')
      rows.push('--- 换文章侦查 ---')
      rows.push('  #article_setting_area: ' + (area == null ? '不存在' : 'display=' + getComputedStyle(area).display + ' children=' + area.children.length + ' parent=' + (area.parentElement?.tagName || '?') + '#' + (area.parentElement?.id || '')))
      rows.push('  挂栏 #' + CONFIG_RAIL_ID + ': ' + (railEl == null ? '不存在' : 'children=' + railEl.children.length + ' 在DOM=' + (railEl.isConnected ? '✓' : '✗ 已断开')))
      // ⚠ 侦查升级（2026-10-16 用户指出数据不足）：查全部 #js_cover_area 实例（搬家
      // 后可能有两个——rail 里的旧节点 + 原位新生成的节点），逐个报 background-image
      // 的 URL 尾段（前 60 字符）来判定是新图还是旧图
      const allCoverAreas = [...document.querySelectorAll('#js_cover_area')]
      rows.push('  #js_cover_area 实例数=' + allCoverAreas.length)
      allCoverAreas.forEach((ca, ci) => {
        const csCA = getComputedStyle(ca)
        const previewEl = ca.querySelector<HTMLElement>('.js_cover_preview_new')
        const bgURL = previewEl != null ? defaultTo(previewEl.style.backgroundImage, getComputedStyle(previewEl).backgroundImage) : ''
        const urlTail = bgURL.length > 60 ? bgURL.slice(-60) : bgURL
        rows.push('  实例#' + ci + ' 在=' + (ca.closest('#expubgo-config-rail') != null ? '挂栏内' : '原位') + ' class=' + String(ca.className).split(' ').slice(0, 2).join('.') + ' bg=' + urlTail)
      })
      rows.push('  方图预览: ' + (previewEl == null ? '不存在' : 'parent=' + (previewEl.parentElement?.id || previewEl.parentElement?.className || '?') + ' 在DOM=' + (previewEl.isConnected ? '✓' : '✗ 已断开')))
      rows.push('  configHomeEl: ' + (configHomeEl == null ? 'null' : 'isConnected=' + (configHomeEl.isConnected ? '✓' : '✗ 已断开') + ' ===area: ' + (configHomeEl === area ? '✓' : '✗ 引用漂移')))
      rows.push('  configObserver: ' + (configObserver != null ? '存活' : 'null'))
    }
    const report = (label: string, el: Element | null) => {
      if (el == null) { rows.push(label + ': 未找到'); return }
      const r = el.getBoundingClientRect()
      const cs = getComputedStyle(el)
      rows.push(label + ': top=' + Math.round(r.top) + ' h=' + Math.round(r.height) + ' padT=' + cs.paddingTop + ' marT=' + cs.marginTop)
    }
    report('header', header)
    report('toolbar', toolbar)
    report('侧栏 #js_side_article_list', side)
    report('menu-pop__wrp', document.querySelector('.menu-pop__wrp'))
    report('编辑器', editor)
    report('主容器', main)
    report('标题 #title', document.querySelector('#title'))
    report('横条', document.getElementById(TOPBAR_ID))
    // 侧栏是绝对定位悬浮层（wrp 全靠它撑视觉、自身 h=0）——那 70px 偏移的机制在定位三件套里，
    // 量出 position/top/offsetParent 才能算出「与编辑器精确平齐」该写的 top 值
    const sm = document.getElementById('js_mp_sidemenu')
    if (sm != null) {
      const csSm = getComputedStyle(sm)
      const op = sm.offsetParent
      rows.push(
        'sidemenu 定位: position=' + csSm.position + ' top=' + csSm.top +
        ' offsetParent=' + (op == null
          ? 'null'
          : op.tagName.toLowerCase() + (op.id ? '#' + op.id : '') + (op.className ? '.' + String(op.className).split(' ')[0] : '') + '@top=' + Math.round(op.getBoundingClientRect().top)),
      )
      rows.push('sidemenu 高度: inline=' + (sm.style.height || '无') + ' computed=' + getComputedStyle(sm).height)
    }
    // 高度机制：列表 570 vs 容器 781，底下空 211px——内联 height 多为微信 JS 算的，
    // computed/maxHeight 看 CSS 归宿，撑满该写哪个值由这行定
    if (side instanceof HTMLElement) {
      const csSide = getComputedStyle(side)
      rows.push('侧栏列表高度: inline=' + (side.style.height || '无') + ' computed=' + csSide.height + ' maxH=' + csSide.maxHeight)
    }
    rows.push('window: innerHeight=' + window.innerHeight + ' innerWidth=' + window.innerWidth)
    // 编辑器卡片链宽度——流式化是否生效、哪层还定着一眼看穿
    for (const sel of ['#editor_pannel', '.appmsg_editor_wrp', '.appmsg_editor', '#appmsg_content']) {
      const el = document.querySelector(sel)
      if (el == null) { rows.push('卡片链 ' + sel + ': 未找到'); continue }
      const cr = el.getBoundingClientRect()
      const csC = getComputedStyle(el)
      rows.push('卡片链 ' + sel + ': left=' + Math.round(cr.left) + ' w=' + Math.round(cr.width) + ' cssW=' + csC.width + ' minW=' + csC.minWidth + ' maxW=' + csC.maxWidth)
    }
    // 遮挡测量（2026-10-16 用户定则：console 输出三要素）：左列（侧栏）计算位置、
    // 右列（编辑卡）起始位置、屏宽、差值（负=卡片钻进侧栏底下）
    {
      const pannelX = document.querySelector('#editor_pannel')?.getBoundingClientRect()
      const sideX = document.getElementById('js_mp_sidemenu')?.getBoundingClientRect()
      if (pannelX != null && sideX != null) {
        rows.push('左列(侧栏): left=' + Math.round(sideX.left) + ' right=' + Math.round(sideX.right) + ' | 右列(编辑卡): left=' + Math.round(pannelX.left) + ' | 屏宽=' + window.innerWidth + ' | 差值=' + Math.round(pannelX.left - sideX.right) + '（负=遮挡）')
      }
    }
    // 横向计算链（2026-10-16 用户需求）：main → 编辑卡逐层 left/宽/padding/margin
    //（auto 会解算成实际像素）——卡片位置怎么算出来的、右侧剩余空间是谁留的，一眼可读
    rows.push('--- 横向计算链 ---')
    for (const sel of ['.weui-desktop-layout__main', '.weui-desktop-layout__main__area', '.js_main_inner', '#js_appmsg_editor', '.appmsg_editor', '.appmsg_editor_inner', '#editor_pannel', '#appmsg_content']) {
      const el = document.querySelector(sel)
      if (el == null) { rows.push('  ' + sel + ': 未找到'); continue }
      const hr = el.getBoundingClientRect()
      const hs = getComputedStyle(el)
      rows.push('  ' + sel + ': left=' + Math.round(hr.left) + ' w=' + Math.round(hr.width) + ' padL=' + hs.paddingLeft + ' padR=' + hs.paddingRight + ' marL=' + hs.marginLeft + ' marR=' + hs.marginRight)
    }
    // 左占/右剩分解：卡片左缘 = 左侧总占用；视口 − 卡片右缘 = 右侧剩余
    {
      const pannelR = document.querySelector('#editor_pannel')?.getBoundingClientRect()
      if (pannelR != null) {
        rows.push('左占=' + Math.round(pannelR.left) + ' | 卡片right=' + Math.round(pannelR.right) + ' | 右剩=' + Math.round(window.innerWidth - pannelR.right) + '（不对称时：中间层 margin/padding 或侧栏占位所致，见上链）')
      }
    }
    // 冒泡探测：文字锚点命中的宿主——确认「冒泡隐藏」藏对元素（命中且 display=none 即生效；
    // 未找到 = 浮层在别处（iframe？）或文案不同；多命中会带 #0/#1 编号，过杀据此收窄）
    for (const label of BUBBLE_LABELS) {
      const hosts = findBubbleHosts(label)
      if (hosts.length === 0) {
        rows.push('冒泡[' + label + ']: 未找到')
        continue
      }
      hosts.forEach((host, i) => {
        const r = host.getBoundingClientRect()
        rows.push('冒泡[' + label + ']' + (hosts.length > 1 ? '#' + i : '') + ': <' + host.tagName.toLowerCase() + (host.id ? '#' + host.id : '') + (host.className ? '.' + String(host.className).split(' ')[0] : '') + '> top=' + Math.round(r.top) + ' left=' + Math.round(r.left) + ' w=' + Math.round(r.width) + ' h=' + Math.round(r.height) + ' display=' + getComputedStyle(host).display)
      })
    }
    // 问题反馈壳单独探测（文字锚点够不到的图标壳，按类名锚定）
    const faq = document.querySelector('.weui-desktop-online-faq__wrp')
    if (faq == null) {
      rows.push('冒泡[问题反馈壳]: 未找到')
    } else {
      const rf = faq.getBoundingClientRect()
      rows.push('冒泡[问题反馈壳]: top=' + Math.round(rf.top) + ' left=' + Math.round(rf.left) + ' w=' + Math.round(rf.width) + ' h=' + Math.round(rf.height) + ' display=' + getComputedStyle(faq).display)
    }
    // 列出 menu-pop__wrp 的全部子元素几何
    const wrp = document.querySelector('.menu-pop__wrp')
    if (wrp != null) {
      rows.push('--- menu-pop__wrp 子元素 ---')
      for (const child of wrp.children) {
        const r = child.getBoundingClientRect()
        rows.push('<' + child.tagName.toLowerCase() + (child.id ? '#' + child.id : '') + (child.className ? '.' + String(child.className).split(' ')[0] : '') + '> top=' + Math.round(r.top) + ' h=' + Math.round(r.height) + ' display=' + getComputedStyle(child).display)
      }
    }
    // main 子元素清单——侧栏贴横条底（main顶+50）、编辑器卡片却低 30px 的差值来源
    // （2026-10-15 实测 main top=0 padT=50 但 main__area top=80，main 内部另有占位）
    const mainBox = document.querySelector('.weui-desktop-layout__main')
    if (mainBox != null) {
      rows.push('--- .weui-desktop-layout__main 子元素 ---')
      for (const child of mainBox.children) {
        const r = child.getBoundingClientRect()
        const csC = getComputedStyle(child)
        rows.push('<' + child.tagName.toLowerCase() + (child.id ? '#' + child.id : '') + (child.className ? '.' + String(child.className).split(' ')[0] : '') + '> top=' + Math.round(r.top) + ' h=' + Math.round(r.height) + ' display=' + csC.display + ' pos=' + csC.position + ' csTop=' + csC.top)
      }
    }
    // 找侧栏的父链（向上 5 层）
    if (side != null) {
      let p = side.parentElement, depth = 0
      while (p && p !== document.body && depth < 7) {
        const r = p.getBoundingClientRect()
        const cs = getComputedStyle(p)
        rows.push('侧栏父' + depth + ' <' + p.tagName.toLowerCase() + (p.id ? '#' + p.id : '') + (p.className ? '.' + String(p.className).split(' ')[0] : '') + '> top=' + Math.round(r.top) + ' padT=' + cs.paddingTop + ' marT=' + cs.marginTop)
        p = p.parentElement; depth++
      }
    }
    // 不 clear（2026-10-16 用户定则：clear 会擦掉微信自己的报错线索）
    console.info('[ExPubPlugin][布局诊断]\n' + rows.join('\n'))
  }
  // 挂载点在 dev 视图（2026-10-16 用户定则：布局诊断属 dev 工具——dev 构建
  // 的 devView 里 append；生产构建不显示）
  // 获取源码 = 反向通道（定位见 AGENTS.md：验证保存后会不会改写 DOM 的检
  // 验器）：刻意无视暂存与导入历史，只读编辑器现态——2026-10-13 与「导
  // 入并保存」组成连体按钮组（中间相连共边框）放其右侧，工具 tab 随之撤销
  const btnGetSource = mkSecondaryBtn('获取源码')
  btnGetSource.title = '复制编辑器当前全部 HTML 到剪贴板（无视暂存，只读编辑器现态）'
  const btnClear = mkSecondaryBtn('清空编辑器')
  btnClear.style.cssText += `border-left:none;border-radius:0 4px 4px 0;`

  // 手动导入粘贴区（独立 tab，三胶囊改版后原内层折叠头取消）：与暂存通道
  // 互补——粘贴只进正文（标题/摘要/封面是微信独立字段，仍走一键导入）
  // 分隔线贯穿整卡（负 margin 抵掉面板 padding，无 paddingX——2026-10-12
  // 用户定则）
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
  // 按钮行：左 = 连体组〔获取源码 | 清空编辑器〕（两颗次级钮中间相连共
  // 边框——2026-10-13 用户定则勘误：连体的是这两颗，导入并保存是右下角
  // 独立绿主钮），右 = 导入并保存
  const manualRow = document.createElement('div')
  // wrap：三钮在 250px 窄卡放不下（合计 ~271px）——窄卡绿钮换行独占；
  // flex-end + 组 margin-right:auto（宽卡组左绿右、窄卡换行绿钮也靠右，
  // space-between 换行会把独钮甩到左边）
  manualRow.style.cssText = `display:flex;justify-content:flex-end;gap:10px;align-items:center;flex-wrap:wrap;`
  const btnManualGo = document.createElement('button')
  btnManualGo.type = 'button'
  btnManualGo.textContent = '导入并保存'
  btnManualGo.title = '写入正文 → 调微信「保存为草稿」→ 自动产出两级改写报告（导入日志卡）'
  // 与「一键导入」同款主按钮（34px 高、13px 字、自然宽）——全宽又矮的
  // 版本被否（2026-10-13）
  btnManualGo.style.cssText = `
    display:inline-flex;align-items:center;justify-content:center;
    flex-shrink:0;height:34px;padding:0 18px;
    border:none;border-radius:4px;
    background:#07c160;color:#fff;font-size:13px;font-weight:500;
    cursor:pointer;font-family:inherit;line-height:1;
    transition:background .2s;
  `
  btnManualGo.onmouseenter = () => { btnManualGo.style.background = '#06ad56' }
  btnManualGo.onmouseleave = () => { btnManualGo.style.background = '#07c160' }
  // 左 = 清空编辑器（次级，从「工具」迁来——手动导入工作流常要先清后贴，
  // 2026-10-13），右 = 导入并保存
  btnClear.style.marginRight = 'auto'
  const actionGroup = document.createElement('div')
  actionGroup.style.cssText = `display:flex;margin-right:auto;`
  actionGroup.appendChild(btnGetSource)
  actionGroup.appendChild(btnClear)
  manualRow.appendChild(actionGroup)
  manualRow.appendChild(btnManualGo)
  // 折叠区自己的反馈区：导入 / 导入并 diff 的多步进度文案落这里
  const statusManual = document.createElement('div')
  statusManual.style.cssText = `color:#1976D2;font-size:12px;line-height:1.6;margin-top:0;min-height:0;word-break:break-all;`
  setFeedback(statusManual, '')
  // 导入日志独立卡片（ActionPanel SectionHead 形态）：整卡在首次出报告
  // 前隐藏；标题行 = 折叠开关（标题左 + 改写数徽标 + SVG 箭头右），体内
  // = 最近一次报告。与「手动导入源码」的输入区职责分离
  const diffLogCard = document.createElement('div')
  diffLogCard.style.cssText = `display:none;flex-direction:column;`
  const diffLogHead = document.createElement('button')
  diffLogHead.type = 'button'
  diffLogHead.style.cssText = `
    display:flex;align-items:center;justify-content:space-between;
    width:100%;border:none;background:none;padding:4px 2px;cursor:pointer;
    font-family:inherit;
  `
  const diffLogTitle = document.createElement('span')
  diffLogTitle.style.cssText = `font-size:12px;font-weight:600;color:#333;`
  diffLogTitle.textContent = '导入日志'
  // 左组：标题 + 徽标（一组语义）；右组：复制 + 折叠箭头（控件）——
  // 三件挤一坨被否（复制与箭头视觉重叠、按钮太小看不见，2026-10-13）
  const diffLogLeft = document.createElement('span')
  diffLogLeft.style.cssText = `display:inline-flex;align-items:center;gap:6px;`
  const diffLogRight = document.createElement('span')
  diffLogRight.style.cssText = `display:inline-flex;align-items:center;gap:8px;`
  const diffLogBadge = document.createElement('span')
  diffLogBadge.style.cssText = `font-size:10px;color:#1565C0;line-height:1;`
  // 复制原文（Markdown）——渲染视图看着，原文一键进剪贴板
  const btnCopyLog = document.createElement('button')
  btnCopyLog.type = 'button'
  btnCopyLog.textContent = '复制'
  btnCopyLog.title = '复制报告原文（Markdown）到剪贴板'
  btnCopyLog.style.cssText = `
    display:inline-flex;align-items:center;justify-content:center;
    height:22px;padding:0 10px;
    border:1px solid #dcdcdc;border-radius:3px;
    background:#fff;color:#666;font-size:11px;font-weight:400;
    cursor:pointer;font-family:inherit;line-height:1;
    transition:border-color .2s,color .2s;
  `
  btnCopyLog.onmouseenter = () => { btnCopyLog.style.borderColor = '#1565C0'; btnCopyLog.style.color = '#1565C0' }
  btnCopyLog.onmouseleave = () => { btnCopyLog.style.borderColor = '#dcdcdc'; btnCopyLog.style.color = '#666' }
  // 阻止冒泡：复制按钮长在折叠开关（标题行）内部，不拦会把日志点回去
  btnCopyLog.onclick = (event: MouseEvent) => {
    event.stopPropagation()
    void (async () => {
      let ok = false
      try {
        await navigator.clipboard.writeText(lastDiffMd)
        ok = true
      } catch { /* 焦点/权限不满足——走回退 */ }
      if (!ok) {
        const ta = document.createElement('textarea')
        ta.value = lastDiffMd
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;'
        document.body.appendChild(ta)
        ta.focus()
        ta.select()
        ok = document.execCommand('copy')
        ta.remove()
      }
      btnCopyLog.textContent = ok ? '已复制' : '复制失败'
      setTimeout(() => { btnCopyLog.textContent = '复制' }, 2000)
    })()
  }
  const diffLogChevron = document.createElement('span')
  diffLogChevron.style.cssText = `display:inline-flex;line-height:0;transform:rotate(-90deg);transition:transform .2s;`
  diffLogChevron.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#666" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`
  diffLogRight.appendChild(btnCopyLog)
  diffLogRight.appendChild(diffLogChevron)
  diffLogLeft.appendChild(diffLogTitle)
  diffLogLeft.appendChild(diffLogBadge)
  diffLogHead.appendChild(diffLogLeft)
  diffLogHead.appendChild(diffLogRight)
  const reportBox = document.createElement('div')
  reportBox.style.cssText = `display:none;flex-direction:column;`
  const reportView = document.createElement('div')
  reportView.style.cssText = `
    max-height:260px;overflow-y:auto;box-sizing:border-box;
    border:1px solid #e3e3e3;border-radius:4px;padding:8px 10px;background:#fafafa;
    font-size:11px;line-height:1.6;color:#333;
  `
  reportBox.appendChild(reportView)
  diffLogHead.onclick = () => {
    const open = reportBox.style.display !== 'none'
    reportBox.style.display = open ? 'none' : 'flex'
    diffLogChevron.style.transform = open ? 'rotate(-90deg)' : 'rotate(0deg)'
  }
  diffLogCard.appendChild(diffLogHead)
  diffLogCard.appendChild(reportBox)
  // 区块体：textarea + 提示/导入行，默认折叠
  // 手动导入 tab：textarea → 导入并保存 → 反馈 → 导入日志卡（tab 即容器，
  // 原内层折叠头取消——2026-10-13 布局优化）
  importView.appendChild(manualInput)
  importView.appendChild(manualRow)
  importView.appendChild(statusManual)
  importView.appendChild(diffLogCard)

  // ── tab 切换（纯显隐，无浮层无展开态）──
  let activeTab: 'stash' | 'import' | 'third' | 'dev' = 'stash'
  // head 折叠态与箭头字形（内容折叠箭头在下方 headFold 区创建，setTab 里只做
  // 「点胶囊自动展开」的联动——引用晚绑定所以先声明）
  let headFolded = false
  let foldGlyph: HTMLElement | null = null
  // dev tab 的胶囊与视图（dev 构建才有实例——setTab/applyHeadFold 用可空
  // 引用晚绑定，声明必须先于两者）
  let devBtn: HTMLButtonElement | null = null
  let devView: HTMLDivElement | null = null
  const setTab = (tab: 'stash' | 'import' | 'third' | 'dev') => {
    activeTab = tab
    if (headFolded && foldGlyph != null) {
      // 点任意胶囊 = 自动展开内容（head 常驻，折叠只收内容区）——注意 margin 也要
      // 一并还原（快捷展开分支漏还原会让 head 贴内容，2026-10-16 实测翻车点）
      headFolded = false
      foldGlyph.style.transform = 'rotate(90deg)'
      header.style.marginBottom = '10px'
    }
    setTabActive(tabStash, tab === 'stash')
    setTabActive(tabImport, tab === 'import')
    setTabActive(tabThird, tab === 'third')
    if (devBtn != null) setTabActive(devBtn, tab === 'dev')
    stashView.style.display = tab === 'stash' ? 'block' : 'none'
    importView.style.display = tab === 'import' ? 'flex' : 'none'
    thirdView.style.display = tab === 'third' ? 'grid' : 'none'
    if (devView != null) devView.style.display = tab === 'dev' ? 'flex' : 'none'
  }
  tabStash.onclick = () => setTab('stash')
  tabImport.onclick = () => setTab('import')
  tabThird.onclick = () => setTab('third')
  setTab('stash')

  // ── head 右侧内容折叠箭头（2026-10-15 用户需求·二版）──head 常驻不藏；箭头学
  // 导入日志卡的 > / v 逻辑（rotate 过渡）：折叠的是 head 下方的当前 tab 内容区，
  // 点任意胶囊自动展开；状态持久化
  const headSpacer = document.createElement('span')
  headSpacer.style.cssText = 'flex:1;'
  header.appendChild(headSpacer)
  const HEAD_FOLD_KEY = 'expubgoHeadFolded'
  const headFold = document.createElement('button')
  headFold.type = 'button'
  headFold.title = '折叠 / 展开面板内容'
  // 幽灵钮形态（2026-10-15 用户定则终版）：无边框、默认透明无装饰，hover 给底色按钮感；
  // 图案用 SVG 不用字符（currentColor 随按钮色，展开态旋转 90° 朝下）
  headFold.style.cssText = `
    flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;
    width:26px;height:26px;padding:0;
    border:none;border-radius:4px;
    background:transparent;color:#666;cursor:pointer;font-family:inherit;line-height:1;
    transition:background .2s;
  `
  headFold.onmouseenter = () => { headFold.style.background = '#f0f2f5' }
  headFold.onmouseleave = () => { headFold.style.background = 'transparent' }
  foldGlyph = document.createElement('span')
  foldGlyph.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 6 15 12 9 18"/></svg>`
  foldGlyph.style.cssText = 'display:inline-flex;transition:transform .2s;transform:rotate(90deg);'
  headFold.appendChild(foldGlyph)
  const applyHeadFold = (folded: boolean) => {
    headFolded = folded
    if (foldGlyph != null) foldGlyph.style.transform = folded ? 'rotate(0deg)' : 'rotate(90deg)'
    // 底距终版（2026-10-16）：面板 padding-bottom 永远保持原生不动（展开态清零会令
    // 内容贴底覆盖——实测否决）；折叠时只把 head 自身的 margin-bottom 归零（head 成为
    // 最后一行，10px margin + 卡片底衬叠出双份空隙，即最初「不一致」的真身），展开恢复
    header.style.marginBottom = folded ? '0' : '10px'
    if (folded) {
      stashView.style.display = 'none'
      importView.style.display = 'none'
      thirdView.style.display = 'none'
      if (devView != null) devView.style.display = 'none'
    } else {
      setTab(activeTab)
    }
  }
  headFold.onclick = () => {
    applyHeadFold(!headFolded)
    void browser.storage.local.set({ [HEAD_FOLD_KEY]: headFolded })
  }
  header.appendChild(headFold)
  void browser.storage.local.get(HEAD_FOLD_KEY).then((stored) => {
    if (stored[HEAD_FOLD_KEY] === true) applyHeadFold(true)
  })

  // 正文装配：头部 tab 栏 → 草稿箱 / 手动导入 两视图
  panel.appendChild(header)
  // ── dev 按钮（2026-10-16 用户需求，仅 import.meta.env.DEV 显示，生产构建
  // 整块消除）──头部胶囊行最右小胶囊；点开一行两键：「复制全部」（双世界
  // console 采集缓冲 → 剪贴板）/「清空」（缓冲清零 + 尽力清 DevTools）。
  // 采集双源：page-bridge 主世界 console 包装经 CONSOLE_TAP_EVENT 转发
  // （微信自己的日志——隔离世界采不到）+ 本世界 console 包装（插件
  // logRail/logDebug 等），时间戳同格式可交叉对时
  if (import.meta.env.DEV) {
    const devBuf: string[] = []
    const DEV_BUF_MAX = 1000
    const pushDevBuf = (line: string) => {
      devBuf.push(new Date().toISOString().slice(11, 23) + ' ' + line)
      if (devBuf.length > DEV_BUF_MAX) devBuf.shift()
    }
    // 本世界 console（插件自身的日志）入缓冲。微信主世界的日志在 page-bridge
    // 的**权威缓冲**里（document_start 起、含加载期），复制时按需拉取合并——
    // 面板从 document_idle 才挂载，直播事件方案会丢加载期日志（实锤：DevTools
    // 两千行、按钮只有五十行，缺的正是面板挂载前的部分）
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      const orig = console[level].bind(console)
      console[level] = (...args: unknown[]) => {
        pushDevBuf('[插.' + level + '] ' + args.slice(0, 6).map((a) => (a instanceof Error ? defaultTo(a.stack, String(a)) : String(a))).join(' ').slice(0, 500))
        orig(...args)
      }
    }
    // 拉取主世界缓冲（requestId 配对 + 400ms 超时兜底，协议同学封面查询）
    const pullMainBuf = (): Promise<string[]> => new Promise((resolve) => {
      const requestId = 'pull-' + Date.now()
      const cleanup = () => {
        clearTimeout(timer)
        document.removeEventListener(CONSOLE_PULL_RESULT_EVENT, onResult)
      }
      const onResult = (event: Event) => {
        let payload: { requestId?: string; lines?: string[] } | undefined
        try { payload = JSON.parse((event as CustomEvent<string>).detail) } catch { return }
        if (payload?.requestId !== requestId) return
        cleanup()
        resolve(defaultTo(payload?.lines, []))
      }
      const timer = setTimeout(() => { cleanup(); resolve([]) }, 400)
      document.addEventListener(CONSOLE_PULL_RESULT_EVENT, onResult)
      document.dispatchEvent(new CustomEvent(CONSOLE_PULL_EVENT, { detail: JSON.stringify({ requestId }) }))
    })
    // 双源归并：两侧行都以 HH:MM:SS.mmm 开头，按时间戳排序（stable sort
    // 保同时刻的相对顺序）；主世界行加 [页.*] 前缀与 [插.*] 区分
    const mergedLines = async (): Promise<string[]> => {
      const main = await pullMainBuf()
      const all = [
        ...main.map((l) => l.replace(/^(\S+) \[(\w+)\]/, '$1 [页.$2]')),
        ...devBuf,
      ]
      all.sort((a, b) => a.slice(0, 12).localeCompare(b.slice(0, 12)))
      return all
    }
    // dev = 第四颗 tab 胶囊（2026-10-16 用户定则：与其他胶囊同款、紧随
    // 「界面优化」排布共享同一 gap；点它切 tab，下方切到 dev 视图）
    devBtn = mkTabBtn('dev')
    header.insertBefore(devBtn, headSpacer)
    devBtn.onclick = () => {
      setTab('dev')
      syncCopyLabel()
    }
    devView = document.createElement('div')
    devView.style.cssText = `display:none;flex-direction:column;gap:10px;`
    const devRow = document.createElement('div')
    devRow.style.cssText = `display:flex;gap:8px;`
    const mkDevAct = (text: string) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.textContent = text
      b.style.cssText = `flex:1;display:inline-flex;align-items:center;justify-content:center;height:30px;border:1px solid #ddd;background:#fff;color:#666;font-size:12px;cursor:pointer;font-family:inherit;border-radius:4px;`
      return b
    }
    const btnCopy = mkDevAct('复制全部 console')
    const btnClear = mkDevAct('清空')
    devRow.appendChild(btnCopy)
    devRow.appendChild(btnClear)
    devView.appendChild(devRow)
    // 布局诊断按钮也在 dev 视图（2026-10-16 用户定则：诊断属 dev 工具）
    devView.appendChild(btnDiag)
    panel.appendChild(devView)
    const syncCopyLabel = () => { btnCopy.textContent = '复制全部 console' }
    btnCopy.onclick = async () => {
      const lines = await mergedLines()
      const text = lines.length === 0 ? '（缓冲为空）' : lines.join('\n')
      try {
        await navigator.clipboard.writeText(text)
      } catch {
        // 剪贴板 API 被拒（非手势上下文/权限）→ execCommand 兜底
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;'
        document.body.appendChild(ta)
        ta.select()
        document.execCommand('copy')
        ta.remove()
      }
      btnCopy.textContent = '已复制 ' + lines.length + ' 条 ✓'
      setTimeout(syncCopyLabel, 1500)
    }
    btnClear.onclick = () => {
      devBuf.length = 0
      try { console.clear() } catch { /* 尽力而为 */ }
      syncCopyLabel()
    }
  }
  panel.appendChild(stashView)
  panel.appendChild(importView)
  panel.appendChild(thirdView)
  return { panel, status, statusManual, reportBox, reportView, snapshotText, titleText, subtitleText, btn, btnClear, btnGetSource, btnClearStash, manualInput, btnManualGo, diffLogCard, diffLogBadge, bigShot, smallShot, bigEmpty, smallEmpty }
}


/** 最近一次报告原文（Markdown）——「复制」按钮用 */
let lastDiffMd = ''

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
 *  粗与 code）——零依赖手写；语法子集由 save-diff.ts 的产出可控，不追求
 *  通用 Markdown */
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

/** 操作反馈统一写入口：有文案 = 与上方内容拉开 10px；清空 = 连 margin
 *  一起收掉——否则空的反馈区留着 margin，和面板 padding-bottom 叠成双倍底距 */
export function setFeedback(status: HTMLDivElement, msg: string, color = '#1976D2', asHtml = false) {
  if (asHtml) status.innerHTML = msg
  else status.textContent = msg
  status.style.color = color
  // 空文案 display:none——flex gap 容器里零高子项仍占一个 gap 槽（实测
  // 按钮距下方莫名多一截，2026-10-13）。间距由各 status 元素的静态
  // margin 承担（gap 容器里的 statusManual 不加 margin，用户嫌 8+10 叠加太宽）
  status.style.display = msg ? '' : 'none'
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
