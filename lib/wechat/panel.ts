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
 *   头部 tab 栏（紧凑；logo + 「ExPubGo草稿箱」/「小工具」两个 tab；激活 tab =
 *   blue800（Material #1565C0）胶囊 + 加粗白字，未激活 = 灰字裸文本
 *   （绿底像按钮 → 深字+深下划线不够醒目 → 蓝胶囊定稿，2026-10-12 用户
 *   定则）；head 无分隔线——胶囊自成分区）
 *   → 草稿箱 tab：封面行（pendingInject 在 expubgo 发送那一刻定格：大图
 *     2.35:1 flex:1 + 小图 1:1 等高并排——calc((100%-10px)/3.35) 算术保
 *     证；无封面=居中灰字）+ 标题/副标题（两行省略）+ 按钮行〔左下角次
 *     级按钮「扔掉草稿」（只抹 pendingInject ≠「清空编辑器」，常驻显示、
 *     hover 泛红）+ 右下角「一键导入」（宽度与 1:1 小封面同总宽）〕
 *   → 小工具 tab（display:none 默认）：「获取源码」+「清空编辑器」一行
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
import { isNotNil } from 'es-toolkit/predicate'
import { defaultTo } from 'es-toolkit/compat'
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
  /** 草稿箱 tab 的操作反馈（按钮行下方） */
  status: HTMLDivElement
  /** 小工具 tab 的操作反馈（获取源码/清空编辑器两按钮正下方——反馈跟
   *  动作走，落到手动导入折叠区下面不合适，2026-10-12 用户定则） */
  statusTools: HTMLDivElement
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
  /** 「Diff日志」独立卡片（ActionPanel SectionHead 形态：标题 + 改写数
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
      border:none;background:none;padding:5px 12px;
      font-size:13px;font-weight:500;color:#999;font-family:inherit;
      cursor:pointer;line-height:1.2;
      border-radius:999px;
      transition:color .2s,background .2s;
    `
    return b
  }
  const tabStash = mkTabBtn('ExPubGo草稿箱')
  const tabTools = mkTabBtn('小工具')
  // 激活态 = blue800（Google Material #1565C0）胶囊 + 加粗白字；未激活 =
  // 灰字裸文本。演化：绿底像按钮 → 深字+深下划线不够醒目 → 蓝胶囊定稿
  //（2026-10-12 用户定则）
  const setTabActive = (tab: HTMLButtonElement, active: boolean) => {
    tab.style.background = active ? '#1565C0' : 'transparent'
    tab.style.color = active ? '#fff' : '#999'
    tab.style.fontWeight = active ? '600' : '500'
  }
  header.appendChild(tabStash)
  header.appendChild(tabTools)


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
  // 宽度与 1:1 小封面同总宽（calc((100%-10px)/3.35) + 2px 边框），右对齐
  // 正下方（自然宽版被否——2026-10-12 用户定则）
  btn.style.cssText = `
    display:inline-flex;align-items:center;justify-content:center;
    box-sizing:border-box;width:calc((100% - 10px) / 3.35 + 2px);height:34px;padding:0 4px;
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
    margin-right:auto;display:inline-flex;align-items:center;justify-content:center;
    height:34px;padding:0 14px;
    border:1px solid #dcdcdc;border-radius:4px;
    background:#fff;color:#666;font-size:13px;font-weight:500;
    cursor:pointer;font-family:inherit;line-height:1;
    transition:border-color .2s,color .2s;
  `
  btnClearStash.onmouseenter = () => { btnClearStash.style.borderColor = '#fa5151'; btnClearStash.style.color = '#fa5151' }
  btnClearStash.onmouseleave = () => { btnClearStash.style.borderColor = '#dcdcdc'; btnClearStash.style.color = '#666' }
  const importRow = document.createElement('div')
  importRow.style.cssText = `display:flex;justify-content:flex-end;align-items:center;`
  importRow.appendChild(btnClearStash)
  importRow.appendChild(btn)
  stashView.appendChild(coverRow)
  stashView.appendChild(snapshotText)
  stashView.appendChild(importRow)
  stashView.appendChild(status)

  // ── 工具 tab 内容：全宽两个动作按钮 + 手动导入粘贴区（常驻）──
  const toolsView = document.createElement('div')
  toolsView.style.display = 'none'
  const btnGetSource = mkSecondaryBtn('获取源码')
  // 获取源码 = 反向通道（定位见 AGENTS.md：验证微信保存后会不会改写 DOM 的
  // 检验器）：刻意无视暂存与导入历史，只读编辑器现态
  btnGetSource.title = '复制编辑器当前全部 HTML 到剪贴板（无视暂存，只读编辑器现态）'
  btnGetSource.style.width = '100%'
  const btnClear = mkSecondaryBtn('清空编辑器')
  btnClear.style.width = '100%'
  // 两按钮一行（各 flex:1 平分）——竖排两行被嫌占地方，2026-10-12 用户定则
  const toolsBtns = document.createElement('div')
  toolsBtns.style.cssText = `display:flex;gap:10px;align-items:stretch;`
  btnGetSource.style.flex = '1'
  btnClear.style.flex = '1'
  toolsBtns.appendChild(btnGetSource)
  toolsBtns.appendChild(btnClear)
  // 小工具 tab 的操作反馈：动作按钮正下方（获取源码/清空编辑器/手动导入
  // 的反馈都落这里）
  const statusTools = document.createElement('div')
  statusTools.style.cssText = `color:#1976D2;font-size:12px;line-height:1.6;margin-top:10px;min-height:0;word-break:break-all;display:none;`
  setFeedback(statusTools, '')

  // 手动导入折叠区（学 expubgo ActionPanel 的 SectionHead：整行即触发区、
  // 折叠后仅留区块头、默认折叠）。与暂存通道互补——粘贴只进正文（标题/
  // 摘要/封面是微信独立字段，仍走一键导入）
  // 分隔线贯穿整卡（负 margin 抵掉面板 padding，无 paddingX——2026-10-12
  // 用户定则）
  const toolsDivider = document.createElement('div')
  toolsDivider.style.cssText = `height:1px;background:#e7e7eb;margin:12px -10px;`
  const manualHead = document.createElement('button')
  manualHead.type = 'button'
  manualHead.style.cssText = `
    display:flex;align-items:center;justify-content:space-between;
    width:100%;border:none;background:none;padding:2px;
    cursor:pointer;font-family:inherit;
  `
  const manualHeadTitle = document.createElement('span')
  manualHeadTitle.style.cssText = `font-size:12px;font-weight:600;color:#333;`
  manualHeadTitle.textContent = '手动导入源码'
  // 折叠指示箭头：SVG 画 v 形折角（lucide chevron-down 路径），折叠时
  // 右旋 90° 指 >、展开时朝下指 v，transform 过渡——字符 ▸/▾ 被嫌不明显
  const manualChevron = document.createElement('span')
  manualChevron.style.cssText = `display:inline-flex;line-height:0;transform:rotate(-90deg);transition:transform .2s;`
  manualChevron.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#666" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`
  manualHead.appendChild(manualHeadTitle)
  manualHead.appendChild(manualChevron)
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
  // 按钮行：唯一动作全宽（diff 已是必做环节，不需要第二颗按钮）
  const manualRow = document.createElement('div')
  manualRow.style.cssText = `display:flex;align-items:stretch;`
  const btnManualGo = document.createElement('button')
  btnManualGo.type = 'button'
  btnManualGo.textContent = '导入并保存'
  btnManualGo.title = '写入正文 → 调微信「保存为草稿」→ 自动产出两级改写报告（Diff 日志卡）'
  btnManualGo.style.cssText = `
    flex-shrink:0;height:28px;padding:0 14px;
    border:none;border-radius:4px;
    background:#07c160;color:#fff;font-size:12px;font-weight:500;
    cursor:pointer;font-family:inherit;line-height:1;
    transition:background .2s;
  `
  btnManualGo.onmouseenter = () => { btnManualGo.style.background = '#06ad56' }
  btnManualGo.onmouseleave = () => { btnManualGo.style.background = '#07c160' }
  btnManualGo.style.width = '100%'
  manualRow.appendChild(btnManualGo)
  // 折叠区自己的反馈区：导入 / 导入并 diff 的多步进度文案落这里
  const statusManual = document.createElement('div')
  statusManual.style.cssText = `color:#1976D2;font-size:12px;line-height:1.6;margin-top:0;min-height:0;word-break:break-all;`
  setFeedback(statusManual, '')
  // Diff日志独立卡片（ActionPanel SectionHead 形态）：整卡在首次出报告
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
  diffLogTitle.textContent = 'Diff 日志'
  const diffLogRight = document.createElement('span')
  diffLogRight.style.cssText = `display:inline-flex;align-items:center;gap:6px;`
  const diffLogBadge = document.createElement('span')
  diffLogBadge.style.cssText = `font-size:10px;color:#1565C0;line-height:1;`
  // 复制原文（Markdown）——渲染视图看着，原文一键进剪贴板
  const btnCopyLog = document.createElement('button')
  btnCopyLog.type = 'button'
  btnCopyLog.textContent = '复制'
  btnCopyLog.title = '复制报告原文（Markdown）到剪贴板'
  btnCopyLog.style.cssText = `border:none;background:none;padding:0;font-size:10px;color:#999;line-height:1;cursor:pointer;font-family:inherit;`
  btnCopyLog.onmouseenter = () => { btnCopyLog.style.color = '#1565C0' }
  btnCopyLog.onmouseleave = () => { btnCopyLog.style.color = '#999' }
  btnCopyLog.onclick = () => {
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
  diffLogRight.appendChild(diffLogBadge)
  diffLogRight.appendChild(btnCopyLog)
  diffLogRight.appendChild(diffLogChevron)
  diffLogHead.appendChild(diffLogTitle)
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
  const manualBody = document.createElement('div')
  manualBody.style.cssText = `display:none;flex-direction:column;gap:8px;padding-top:10px;`
  manualBody.appendChild(manualInput)
  manualBody.appendChild(manualRow)
  manualBody.appendChild(statusManual)
  manualBody.appendChild(diffLogCard)
  manualHead.onclick = () => {
    const open = manualBody.style.display !== 'none'
    manualBody.style.display = open ? 'none' : 'flex'
    manualChevron.style.transform = open ? 'rotate(-90deg)' : 'rotate(0deg)'
  }
  toolsView.appendChild(toolsBtns)
  toolsView.appendChild(statusTools)
  toolsView.appendChild(toolsDivider)
  toolsView.appendChild(manualHead)
  toolsView.appendChild(manualBody)

  // ── tab 切换（纯显隐，无浮层无展开态）──
  const setTab = (tab: 'stash' | 'tools') => {
    const tools = tab === 'tools'
    setTabActive(tabStash, !tools)
    setTabActive(tabTools, tools)
    stashView.style.display = tools ? 'none' : 'block'
    toolsView.style.display = tools ? 'block' : 'none'
  }
  tabStash.onclick = () => setTab('stash')
  tabTools.onclick = () => setTab('tools')
  setTab('stash')

  // 正文装配：头部 tab 栏 → 草稿箱 tab → 工具 tab → 操作反馈（共用）
  panel.appendChild(header)
  panel.appendChild(stashView)
  panel.appendChild(toolsView)
  return { panel, status, statusTools, statusManual, reportBox, reportView, snapshotText, titleText, subtitleText, btn, btnClear, btnGetSource, btnClearStash, manualInput, btnManualGo, diffLogCard, diffLogBadge, bigShot, smallShot, bigEmpty, smallEmpty }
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
  for (const raw of md.split('\n')) {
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
    if (line.startsWith('### ')) mk(line.slice(4), 'font-size:11px;font-weight:600;margin:6px 0 2px;color:#333;')
    else if (line.startsWith('## ')) mk(line.slice(3), 'font-size:12px;font-weight:700;margin:8px 0 3px;color:#333;')
    else if (line.startsWith('# ')) mk(line.slice(2), 'font-size:13px;font-weight:700;margin:0 0 6px;color:#333;')
    else if (line.startsWith('> ')) mk(line.slice(2), 'font-size:10px;color:#999;margin:2px 0;')
    else if (line.startsWith('- ')) mk(`• ${line.slice(2)}`, 'margin:2px 0;word-break:break-all;')
    else mk(line, 'margin:2px 0;')
  }
  flushTable()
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
