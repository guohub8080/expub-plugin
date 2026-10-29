/**
 * panel/ —— 原 lib/wechat/panel.ts 单文件（3896 行）拆分（2026-10-18）：
 *   refs.ts            面板 refs 单例、EXPUB_PANEL_ID、导入钉住晚绑定桥
 *   createSidePanel.ts 面板本体巨函数（顶栏/配置收纳/可变宽度等子系统在体内）
 *   report.ts          两阶段改写报告的 Markdown 渲染与落卡
 *   feedback.ts        操作反馈/按钮可用态/快照刷新（refreshStatus）
 * 引用方（entrypoints/weixin-mp.content.ts）的 `from '@lib/weixin-mp/panel'` 不变——
 * 本文件是唯一转口，导出面与拆分前的 panel.ts 完全一致。
 */
export { EXPUB_PANEL_ID, getPanelRefs, setPanelRefs, holdNativeForImport, releaseNativeImportHold } from './refs'
export type { PanelRefs } from './refs'
export { createSidePanel } from './createSidePanel'
export { resetDiffLog, showDiffLog } from './report'
export { setFeedback, setBtnEnabled, refreshStatus } from './feedback'
