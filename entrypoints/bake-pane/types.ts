/** 烘焙结果与资源清单类型定义（inspectedWindow.eval 回传纯 JSON） */

export interface I_FontFaceInfo {
  family: string
  src: string
}

export interface I_KeyframesInfo {
  name: string
  cssText: string
}

export interface I_BakeOptions {
  mode: 'diff' | 'whitelist'
  whitelist: string[]
  isMaterialize: boolean
  isFluid: boolean
  isKeepClass: boolean
  isFillTransparentBg: boolean
  isConvertModernColor: boolean
  /** 微信公众号净化模式：标签安全降级、空盒防删/防撑高、剥离 data:URI 背景与 position/filter/id、SVG 渐变降级 */
  isWechatMode: boolean
}

export interface I_BakeStats {
  elements: number
  inlineChars: number
  cleanChars: number
  ruleCount: number
  varCount: number
  rewrittenSelectorCount: number
  inlinedSvgUseCount: number
  resolvedUrlCount: number
  canvasSnapshotCount: number
  ghostPropSkippedCount: number
  shorthandCollapsedCount: number
  wechatTagConvertedCount: number
  wechatEmptyFixedCount: number
  wechatDataBgStrippedCount: number
  wechatPositionMarginCount: number
  wechatPositionGridCount: number
  wechatPositionWarnCount: number
  wechatSvgGradFallbackCount: number
  wechatBorderAbsorbedCount: number
  wechatFlexIsolatedCount: number
  wechatHiddenRemovedCount: number
}

export interface I_BakeResult {
  error?: string
  /** 行内烘焙产物（纯 inline style；开启微信净化后直接满足微信导入+保存双轮存活） */
  html?: string
  /** 规则级配对的纯净 HTML（保留原始类名与原始内联样式，不混入计算值行内样式，确保 :hover/@media 完整生效） */
  htmlClean?: string
  /** 祖先有效可见背景色（选中根元素自身透明时用于单文件预览/补底） */
  effectiveBg?: string
  /** 规则级根基线样式（根节点从外部祖先继承的字体/字号/颜色/行高/box-sizing） */
  rootInheritedCss?: string
  /** 规则级根节点定位残影中和样式（放于规则末尾，压制虚拟滚动容器 position:absolute / transform 偏移） */
  rootNeutralizeCss?: string
  /** 原页面 html 根 font-size（保住 3.25rem 等 rem 单位比例不失真） */
  docRootFontSize?: string
  /** 规则级所需的 CSS 自定义变量声明（--* → 当前解析真值） */
  resolvedVarsCss?: string
  /** 匹配到的 @property 规则与 @layer 声明序 */
  layerOrderCss?: string
  propertyRulesCss?: string
  /** 同源可读样式表中命中的规则 CSS（含外部祖先选择器改写、@media/@supports/@layer 保留、相对 url 绝对化） */
  ruleCss?: string[]
  /** 产物元素及伪元素用到的自定义字体名 */
  usedFonts?: string[]
  /** 产物元素及伪元素用到的动画名 */
  usedAnimations?: string[]
  /** 页面同源可读的全部 @font-face（src 已解析为绝对地址） */
  fontFaces?: I_FontFaceInfo[]
  /** 页面同源可读的全部 @keyframes 原文 */
  keyframes?: I_KeyframesInfo[]
  /** 同源策略读不了的跨域样式表 href（面板侧扩展代理抓取补全） */
  blockedSheets?: string[]
  /** 丢失/处理说明清单 */
  losses?: string[]
  elements?: number
  stats?: I_BakeStats
}
