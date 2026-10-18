/**
 * 面板 refs 单例与导入钉住桥——panel/ 拆分（2026-10-18）自原 panel.ts 顶层。
 * 引用方一律经 panel/index.ts 转口；impl 晚绑定桥的注入点在 createSidePanel.ts
 * （收纳机具活在其闭包内，面板创建时经 bindNativeImportHoldImpls 注入）。
 */
import { defaultTo } from 'es-toolkit/compat'

export const EXPUB_PANEL_ID = 'expubgo-side-panel'

export interface PanelRefs {
  panel: HTMLDivElement
  /** 草稿箱 tab 的操作反馈（按钮行下方） */
  status: HTMLDivElement
  /** 小工具 tab 的操作反馈（获取源码/清空编辑器两按钮正下方——反馈跟
   * 动作走，落到手动导入折叠区下面不合适，2026-10-12 用户定则） */
  snapshotText: HTMLDivElement
  titleText: HTMLDivElement
  subtitleText: HTMLDivElement
  btn: HTMLButtonElement
  btnClear: HTMLButtonElement
  btnGetSource: HTMLButtonElement
  /** 草稿箱 tab 左下角的暗色「扔掉草稿」（常驻显示——曾按暂存有无联动
   * 显隐，用户无暂存时看不到灰字以为没做，2026-10-12 定则：常驻） */
  btnClearStash: HTMLButtonElement
  /** 小工具 tab 手动导入粘贴框（textarea + 导入按钮，常驻折叠区内） */
  manualInput: HTMLTextAreaElement
  /** 导入并保存（唯一动作）：写正文 → 调微信「保存为草稿」→ 两阶段改写
   * 报告**必做**（2026-10-13 用户定则：保存与 diff 都是必要环节，单按钮
   * 全流程，不再分两个按钮） */
  btnManualGo: HTMLButtonElement
  /** 「导入日志」独立卡片（ActionPanel SectionHead 形态：标题 + 改写数
   * 徽标 + SVG 箭头）：首次出报告才出现，标题行即折叠开关，体内是最近
   * 一次的两阶段改写报告 */
  diffLogCard: HTMLDivElement
  diffLogBadge: HTMLSpanElement
  /** 手动导入折叠区内的操作反馈（导入 / 导入并 diff 的进度与结果都落
   * 这里——动作从哪发起反馈就在哪，落到上方通用反馈区会被折叠头隔断，
   * 2026-10-13 用户定则） */
  statusManual: HTMLDivElement
  /** 改写报告阅读区：Markdown 渲染容器（标题/列表/表格摘要/行内 code），
   * 原文经「复制」进剪贴板——面板里直接读渲染后的样子，2026-10-13 */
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

/** 面板创建时注入收纳机具实现（原为闭包内直赋 impl 变量，拆分后经此绑定） */
export function bindNativeImportHoldImpls(hold: () => void, release: () => void): void {
  holdNativeForImportImpl = hold
  releaseNativeImportHoldImpl = release
}
