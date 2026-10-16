# AGENTS.md — ExPubGo助手（Chrome 扩展）

## 项目定位

Chrome/Edge Manifest V3 扩展，把 expubgo（本地发布工具）的文章一键送进微信公众号编辑器（mp.weixin.qq.com）。基于 [WXT](https://wxt.dev)（Vite 系扩展框架）+ TypeScript：`pnpm dev` 热重载开发、`pnpm build` 编译到 `.output/chrome-mv3`、`pnpm pack-zip` 出商店包、`pnpm compile` 类型检查。产物是纯标准 MV3 目录，无运行时依赖。

**数据流**：expubgo 页面 `postMessage` → `entrypoints/expubgo.content.ts` 写入 `chrome.storage.local.pendingInject` →（`storage.onChanged` 实时联动）→ `entrypoints/wechat.content.ts` 侧栏面板「一键导入」填充 标题/摘要/正文/封面（封面经 `mp_editor_change_cover`）。

**设计哲学：助力微信编辑器，不另起炉灶。** 一切写操作优先走微信自己的官方管线——正文/封面用 JSAPI（`set_content`/`change_cover`）而不是绕开编辑器重建；对页面内部状态（Vue 探测、crop_multi 捕获）**只读不写**，因为键位/结构未经实证、裸赋值 Vue 2 也不认，盲写 = 与平台开战；平台没有的能力（如「移除封面」——官方只支持换图/裁剪）就**如实告知用户**并说明无害理由（下次导入即覆盖），绝不黑进内部状态硬造。正文「代码锁」攻防是 JSAPI 不可用时被逼出来的唯一例外，不是可推广的模式——新功能设计时先问：微信自己的管线有没有出口？

## 文件与职责

| 文件 | 职责 |
|---|---|
| `wxt.config.ts` | WXT 配置，manifest 全量字段都在这（`defineManifest`）：i18n（`__MSG_extensionName__`/`__MSG_extensionDescription__` + `default_locale: "zh_CN"`——Edge/CWS 商店从 `_locales` 识别 listing 语言；`_locales` 存在则 `default_locale` 必填，缺失整个扩展加载失败）、`minimum_chrome_version: 111`（`world: "MAIN"` 需要）、permissions、host_permissions 全量 `*://` 通配 scheme（杜绝 http/https 盲区——mmbiz 那次只写 https 导致 http 图链防盗链未绕过）；版本号在 `package.json` 和这里的 `manifest.version` 两处，发版同步改 |
| `entrypoints/background.ts` | service worker（`defineBackground`），职责三件：① 注册 declarativeNetRequest 会话规则给 mmbiz.qpic.cn / mmbiz.qlogo.cn 补 `Referer: https://mp.weixin.qq.com/` 绕防盗链（注册后回读自证）；② `ensureNoReferrerRegistration` 把 `public/no-referrer.js` 持久注册为 document_start + allFrames 内容脚本（SW 死活无关的注入保障）；③ `webNavigation.onCommitted` 保险丝逐帧补枪注入 + DNR onRuleMatchedDebug 命中日志（2s 节流）。完整透明性说明在此文件头注释。**三个踩过的坑**（详细现场见 lib/referer-rules.ts 注释）：① modifyHeaders 的正确形状是 `action.requestHeaders: [{ header, operation: 'set', value }]`——没有 `setRequestHeaders`，写错规则从未注册（`getSessionRules()` 恒空）；② Referer 是特权头，要求 host_permissions **同时覆盖 initiator 和目标 URL 且按 scheme**，缺一边静默忽略；③ 新增部署域名要**同时**改三处：entrypoint 的 matches、wxt.config 的 host_permissions、`INITIATOR_ALLOWLIST`——0.3.4 的坑：GH Pages 漏了 matches 导致探测恒失败；match pattern 无结尾通配（`guohub8080.github.*` 非法，要写 `*.github.io`） |
| `lib/referer-rules.ts` | DNR 规则数据单一事实源：`INITIATOR_ALLOWLIST`（本地 + guohub.top 全域 + 四大托管平台全域，给别的站开白名单往这加）+ `REFERER_RULES`（含全部坑的注释） |
| `lib/messages.ts` | 消息协议单一事实源：expubgo shell 的 postMessage 协议（v3：v2 + 可选 `cover` 载荷——`{oriImgUrl, picCrop_235_1?, picCrop_1_1?}`，键名与 mp_editor_change_cover 参数一一对应原样透传，**外部协议**，expubgo 项目同源实现，改字段名/类型要两边同步并 bump protocolVersion）+ 主世界桥接 CustomEvent 协议（`expubgo-mp-invoke`/`expubgo-mp-result`，内部）+ 方形封面探测协议（第 3 节）+ `PendingInject` 等共享类型 |
| `entrypoints/expubgo.content.ts` | expubgo 侧转发器（`defineContentScript`，**document_start**）：① 先于一切子资源注入 `<meta name="referrer" content="no-referrer">`（页面 index.html 零 referrer 声明——2026-10-09 定则：DNR 的 set 盖不过页面自带 Referer，防盗链插件全责；页面自带 meta 则尊重不覆盖）；② 监听 `expubgo-plugin-inject` postMessage，写 storage 后回执 ack；③ 监听 `expubgo-plugin-hello` 探测（回 `hello-ack` 带 `protocolVersion`/`extVersion`，与数据通道解耦）；matches = localhost/127.0.0.1（`*://`）+ 四大托管平台 + `file:///*`（需手动开「允许访问文件网址」） |
| `entrypoints/page-bridge.content.ts` | 主世界桥接层（`world: "MAIN"`、`document_start`）：唯一能直接访问 `window.__MP_Editor_JSAPI__`（微信编辑器内部 JSAPI）的扩展代码；apiName 白名单（get_isready / get_content / set_content / change_cover），与隔离世界经 CustomEvent 通信（detail 为 JSON 字符串）；另承载方形封面探测通道（hook fetch/XHR 捕获 `cropimage?action=crop_multi` 响应 + 沿 `#js_cover_area` 只读遍历 `__vue__` 状态，协议见 lib/messages.ts 第 3 节）；主世界脚本没有扩展 API |
| `lib/wechat/` | 微信侧功能模块（2026-10-12 从入口按功能拆出）：`editor.ts`（编辑器交互原语：DOM 锚点 / JSAPI 客户端 / 代码锁 / 正文读写 + getEditorHtml / triggerWechatSave）、`panel.ts`（侧栏面板 UI：tab 三视图〔草稿箱/手动导入/界面优化〕/ 快照刷新 / 反馈区 / 顶栏优化开关 + 布局诊断——方案与坑见「微信编辑器界面优化」节）、`cover.ts`（封面数学与方图预览）、`save-diff.ts`（改写 diff 纯逻辑：DOM 级对比 + Markdown 报告，`twoStageDiffReport` 两阶段〔导入期+保存期，由「导入并 diff」消费〕；**两级 LCS 对齐**——一级子树签名 outerHTML 锚〔配上的整块跳过，防增删误判〕+ 二级标签锚〔同标签改动下钻对比，纯精确锚在顶层无相同子树时会整排错位成假 tagChanged〕+ **移动/包裹检测**〔元素残留先本子树后**全文档**找未认领的同签名/同文本/（无文本元素）同标签节点配对下钻——微信爱把元素挪进 span/section、把嵌套列表拎出 li，直接记删除是幻影（实测 a 被包进 span「两次死亡」、img 被包且属性被改、嵌套 ol 被拎出）；文本不做移动检测——原地被包是常态，位置配对（#text → span）才是正确语义；真删除仍如实报；**标签比较统一小写化**——被拎出 svg 的节点经 HTML 解析成大写未知元素〔G/RECT〕，裸比较恒不等令 SVG 提取的移动识别全体失灵〔2026-10-13 SVG 载荷插桩实锤〕；无文本元素的兜底按**属性重合度评分**〔≥1 才配——裸同标签会把空壳包装配给不相干的提取节点，连环毒化出幻影属性改值〕〕；style 属性改值走**声明级 diff**（−color:red；+margin:0，仅格式化如实标注——整串对比截断后不可读，2026-10-13 两轮实测）；忽略纯空白文本节点；属性按名对比剥/增/改值；**保存金丝雀**（2026-10-13 用户建议）：保存后==导入后逐字节相同 且文档含 id → 自动标注「⚠ 疑似保存未执行，本轮保存期结论作废」——真保存必剥 id 是铁律，此组合下零改写几乎必是空转；无 id 不误报；**事件行统一伪代码语法**：`OP TARGET @ path [pos=…] [near=…] [html=/from=/to=]`——OP ∈ +tag/-tag/tag→/+attr/-attr/attr→/text→，路径无空格紧凑连接，pos=only/first/last/between(a,b)〔邻居带索引与文字片段〕，near 只认节点自身直接文字〔无则不写不冒充——中文散文式描述多轮被否：文言文单字/内容冒充/机器记号，2026-10-13 伪代码终版〕，E2E 定型） |
| `entrypoints/wechat.content.ts` | 微信编辑器侧全部逻辑（隔离世界、`document_idle`）：侧栏面板挂载 `#js_side_article_list`、宽度对齐侧栏原生卡片（`all:unset` 块级默认占满容器宽会戳出侧栏）。**面板 = 头部两胶囊 tab（学 expubgo ActionPanel head-as-tab；logo +「草稿箱」/「手动导入」/「界面优化」，激活态 blue800 #1565C0 胶囊加粗白字；2026-10-13 定稿：手动导入独立成 tab、工具 tab 随获取源码并入而撤销；2026-10-15 第三胶囊「界面优化」上线——顶栏优化开关 + 布局诊断，方案见「微信编辑器界面优化」节）**：① 草稿箱 tab = 封面快照（pendingInject 发送那一刻定格：大图 2.35:1 + 小图 1:1 等高并排）+ 标题/副标题两行省略 + 按钮行〔左「扔掉草稿」（次级 34px、hover 泛红、常驻、无暂存点给轻提示）+ 右「一键导入」（宽与 1:1 小封面同总宽、落其正下方——多版对齐方案试错后终版）〕+ 反馈区；② 手动导入 tab = textarea（整份 HTML 文档自动取 `<body>`）→ 按钮行〔左 **连体组**〔获取源码 | 清空编辑器〕（两颗次级钮中间相连共边框——2026-10-13 用户定则勘误：连体的是这两颗）+ 右下角独立「导入并保存」绿主钮（工具 tab 已撤销，回两胶囊；反馈都落本 tab）〕→ 反馈行（空文案 display:none 彻底不占位）→ **导入日志卡**（原「Diff 日志」更名——日志覆盖全流程不只 diff；标题+改写数徽标+复制钮+SVG 箭头，首次出报告才出现、默认折叠；卡内为 Markdown 渲染视图，原文经复制进剪贴板）——「导入并保存」为单按钮全流程且**失败也留痕**：flowNotes 逐步记录（写入路线/接口拒绝原文/读数/保存触发结果/报错在哪一步）进「流程记录」段；保存未发生时 afterSave=null——导入期照比、保存期缺省注明、附码两段；异常 catch 也出部分日志；JSAPI 被拒〔导入门禁〕时 jsapiError 原文如实记录「已走 DOM 直写回退」；（工具 tab 已撤销——获取源码并入手动导入连体组）。粘贴内容保留可反复导入；写入引擎与一键导入同一条（writeBody：JSAPI 优先 / DOM+代码锁回退）。**获取源码 = 反向通道**：无视暂存/导入历史，读编辑器**现态**全部正文 HTML 到剪贴板——「重新取回微信的编辑」，验证保存改写的内容保真度检验器。其余：正文写入双路线 + 保存钩子 + 导入封面域名护栏 + 组合封面图智能默认 + 清空编辑器尽力移除封面 + 方形封面（1:1）只读预览卡（编辑器实时状态镜像，与面板快照语义不同） |
| `lib/wechat/editor.ts` | 编辑器交互原语（2026-10-12 从 wechat.content.ts 按功能拆出）：DOM 锚点（标题/正文/摘要，新版 ProseMirror + 旧版 UEditor 双兜底）+ 填充原语（受控字段 setter / 源级替换）+ JSAPI 客户端（invokeMpEditorApi / editorJsapiReady，经 page-bridge 主世界中转）+ 代码锁引擎（strictLock 三件套：直写 / 父级 observer / 保存钩子）+ 正文读写（writeBody / clearBody：JSAPI 优先、DOM+锁回退）+ waitForStableDoc。攻防背景与实测坑的完整注释在此文件头 |
| `lib/wechat/cover.ts` | 封面数学与探测：纯函数区（normalizeCrop / applyCropBackground——微信归一化裁剪模型的校验与同款几何本地渲染；probeImageAspect / combinedCoverCrops——组合图 AR≈3.35 智能默认，契约按载荷陈述）+ 方图预览卡（编辑器实时状态只读镜像：crop-hook 真图 → Vue 坐标还原 → 大图近似三层降级，挂在「封面和摘要」组 content_main 紧后兄弟；syncSquarePreview / watchSquarePreview / initCoverUpdatedListener） |
| `lib/wechat/panel.ts` | 侧栏面板「ExPubGo草稿箱」UI：createSidePanel（头部行 + 封面快照行 + 标题/副标题 + 按钮行 + 反馈区，全内联样式自绘）+ setFeedback（有文案 10px / 清空连 margin 归零——防空反馈区叠双倍底距）+ refreshStatus（快照刷新，pendingInject 定格语义；组合图异步探测补齐渲染）+ PanelRefs 单例（get/set）+ 界面优化 tab（2026-10-15）：mkToggleRow「顶栏优化」开关（toggleHeader 三层实现——CSS 注入 `#expubgo-hide-header` / DOM 兜底 hideHeaderChildren + applySidemenuTop / MutationObserver 防重渲染复活；开关状态持久化 storage 键 expubgoHideHeader、刷新自动恢复生效）+ 自绘横条 `#expubgo-top-bar`（50px 吸顶铺满主区、双列避让各留 10px：侧栏 top=主区顶+60；编辑区避让=area margin 自校准 applyAreaMargin——main padding 不碰，对轰会卡死；图片/视频/音频/链接/保存 = 转调器按钮，代点 display:none 的原生控件）+「冒泡隐藏」开关（文字锚点 findBubbleHosts 隐藏 一键排版/文章设置/问题反馈，storage 键 expubgoHideBubbles）+ 「布局诊断」btnDiag（几何 / 定位三件套 / 高度机制 / 冒泡探测 / wrp 子元素清单 / 父链，机制与坑见「微信编辑器界面优化」节） |
| `public/` | 原样拷贝进产物根：`_locales/`（zh_CN/en 文案，商店语言识别源）+ `icons/`（16/32/48/128 PNG，manifest 引用）+ `no-referrer.js`（no-referrer meta 注入的持久注册版小脚本，由 background 注册、SW 死活无关——删它防盗链就少一层，见防盗链章节开发注意点②） |
| `dev/` | 开发工具，不打包：`icon.svg` 矢量源、`render-icon.html` 图标栅格化（输出到 `public/icons/`）、`store-assets/` 商店上架素材（见其目录内 README） |

## 开发与验证

仓库结构（WXT 布局）：`entrypoints/` = 四个入口（background.ts + 三个 `*.content.ts`）；`lib/` = 共享模块（`@/lib/...` 别名引用，WXT 内置 `@` → 源码根）；`public/` = 原样拷贝（`_locales/`、`icons/`）；`dev/` = 开发工具（icon.svg 矢量源 + render-icon.html 图标栅格化 + store-assets/ 商店上架素材（见其目录内 README；promo-tile 为手工维护勿重渲），均不打包）；`.output/` = 构建产物（已 gitignore：`chrome-mv3` 生产、`chrome-mv3-dev` 开发、`expubgo-browser-plugin-<版本>-chrome.zip` 商店包）。验证方式：

1. `pnpm install` → `pnpm build` → `chrome://extensions` 开发者模式「加载已解压」选 **`.output/chrome-mv3`**（不是仓库根！根目录已无 manifest）。
2. 开发用 `pnpm dev`：把 **`.output/chrome-mv3-dev`** 加载为已解压扩展（一次），之后保存代码 → 自动增量重编 + 重载扩展；已打开页面的 content script 仍需页面刷新（扩展重载不重注入旧页面，旧实例靠 `browser.runtime?.id` 自检并提示刷新）。
3. 联调两端：本地起 expubgo（localhost）点「发送至插件」，再开微信编辑器页面看面板。
4. 商店 zip：`pnpm pack-zip` → `.output/expubgo-browser-plugin-<版本>-chrome.zip`。版本号两处同步：`package.json` 与 `wxt.config.ts` 的 `manifest.version`。
5. 重出图标：改 `dev/icon.svg` 后，用 `dev/render-icon.html` 文件头注释里的 headless Chrome 命令把 16/32/48/128 各渲染回 **`public/icons/`**。
6. file:// 单页 HTML 触发插件的前提：`chrome://extensions` → 扩展详情 → 打开「**允许访问文件网址**」——默认关闭，不开则 file:// 页面**静默不注入**（无任何报错）。file 协议下 origin 可能序列化为 `file://` 或 `null`，`isSelfMessage` 两种都放行（见 expubgo.content.ts）。

**WXT 踩过的坑**：① 入口按**文件名**识别类型——content script 必须叫 `content.ts` 或 `<name>.content.ts`（如 `wechat.content.ts`），起别的名（如 `content-wechat.js`）会被当未知入口**照样打包但不进 manifest**（`content_scripts` 段缺失、注入静默失效）；② 入口文件的 options 提取在构建期执行，**顶层副作用 import 页面脚本会在 Node 里炸**（`window is not defined`），逻辑必须包进 `main()`；③ Chrome 137+ 正式版忽略 `--load-extension` 命令行（自动化验证用 Edge 或手动加载已解压）；④ 入口里 `defineContentScript`/`defineBackground` 是 WXT 自动注入的全局，无需 import；⑤ **WXT 0.21 dev 的 MV3 注入 = SW 动态注册**：dev 构建 manifest **本来就没有 content_scripts 段**（production build 才有——别拿这个当故障，2026-10-17 已实测踩过）；实际由 background 连 dev server 的 WebSocket、收 `wxt:reload-content-script` 事件后用 `scripting.registerContentScripts` 动态注册（id 前缀 `wxt:`），注册持久跨 SW 重启但**扩展 reload 即全清空**。症状：watcher 被重启后「无法注入任何页面」。自愈法：触碰各入口文件（`touch entrypoints/*.content.ts`）触发重注册，WXT 随后自动刷新匹配标签页（2026-10-15 实战：三入口 touch 一次即愈）。

## 架构关键点（改 wechat.content.ts 前必读）

微信编辑器是 ProseMirror（appmsg_edit_v2），直写 DOM 会被视图同步还原。正文写入/清空是**两级路线**：

1. **编辑器 JSAPI（首选）**：`window.__MP_Editor_JSAPI__.invoke({apiName, apiParam, sucCb, errCb})`——先 `mp_editor_get_isready` 探活（要求 `isReady && isNew`），再 `mp_editor_set_content` 整体替换正文。内容过编辑器自己的 PM 管线，无攻防、保存天然正确。该对象在主世界，隔离世界看不见，由 `page-bridge.content.ts` 桥接。内部未文档化接口，微信改版可能变——所以必须有回退。
2. **DOM 直写 + 代码锁（回退）**：JSAPI 不可用时启用。写入原语 = `innerHTML` 直写 + `InputEvent('input', {inputType:'insertHTML'})` + `change`（普通 `Event('input')` PM 不认）；`strictLock` 的 MutationObserver 盯 root **父级**（root 本体会被 PM 整个换掉）、800ms 静默窗防观察回声、`lockSatisfied()` 语义满足判断（PM 规范化 DOM，字符串硬比较会无限攻防）、`LOCK_MAX_WRITES=20` 熔断；保存钩子 capture 拦截「保存/发布」按钮点击与 Cmd/Ctrl+S，放行前抢先重写。
3. **换正文内容必须先 `disarmStrictLock()`**：`clearBody` / `writeBody` 开头都先停锁——JSAPI 成功路径若留着上次导入的旧锁，observer 会拿旧 canonical 把新内容还原回去。

其他踩过的坑：

- **不要在 `applyHtmlToRoot` 里 focus**：focus 触发 PM 选区/焦点同步 → 立即重绘还原刚写的内容。
- **世界隔离铁律**：content script 跑在隔离世界，**看不到页面 JS 设置的任何全局变量**（`__MP_Editor_JSAPI__`、曾经的 `__mpBodyChecktextView` 都不行）；CDP 控制台跑在主世界，**控制台里能跑通 ≠ 扩展里能跑通**（原 PM view 直达通道就是这么死掉的，已移除）。要碰页面全局，一律经 `page-bridge.content.ts`。
- **编辑器分片异步初始化**：操作前必须 `waitForStableDoc()`（正文可见文本长度双读一致即稳），否则写入被后续灌入淹没。
- **导入后 pendingInject 故意保留**（可反复导入），「取消暂存」按钮才是显式清除；不要改成自动清。
- 旧版 UEditor 选择器（`#title` / `#digest` / `.edui-body-container`）保留作兜底，别删。
- **微信编辑器两级清洗实测（2026-10-13，简单 + 全特征两轮载荷，「导入并 diff」）**：清洗分两个时机。**导入期**（set_content 输入管线）：`<style>` 整块剥；外部 class 剥（微信自家 class 如 `list-paddingleft-1` 反而被**加上**）；注释剥；**所有裸文本节点被包裹**（行内文本→span、块级容器文本→section——导入后字符数翻倍的主因）；语义标签（h2/blockquote/hr/ul/table/pre/code/font/svg/自定义标签）**全部存活**只包内容；锚点链接 `<a>` 拆成 span 保字、白名单链接也可能被拆（未捕获存活实证）；`td width` → `data-colwidth`；`dir="rtl"` → `auto`；hr 被加边框 style、img 被包进 span；**`data-*` / `title` / `aria-*` / `role` / `tabindex` 全程存活**（微信自家内容大量用 data-*——早期「导入期剥 data-*」的推断是错的，两轮 diff 属性剥离=0 实锤修正）。**保存期**：`id` 剥、非白名单外链 `<a>` 整支删除保文字、img 加 `data-ratio`/`data-w` 元数据、**样式声明出门严**（剥 `position:absolute`〔top/left/z-index 残留成孤儿声明〕、`filter`、`calc()`——而负 margin/float/渐变/box-shadow/transform/`!important`/`display:none`/`visibility:hidden`/`opacity:0`/vw/em/`var()` 全部存活，「进门宽出门严」）。补充实测（媒体/CSS 两轮）：`white-space:pre` → `pre-wrap` 在导入期改值；`<details>/<summary>` 存活、`<iframe>` 拆 span 保字；SVG 被**溶解**（体内 style/script 删、circle/animate 提取到 section 级独立存活）；`onclick` 剥而 `javascript:void(0)` href 存活；`<a>` 加六件套（normal_text_link/target=_blank/style=""/textvalue=""/linktype=text/data-linktype=2）；img data:URI 的 `src` → `data-src`（懒加载约定）+ class rich_pages wxw-img；style 导入期仅重排格式（声明等价，diff 报告计为脚注不进明细）。**导入门禁**：硬校验已钉死一条——**`mp.weixin.qq.com` 裸域链接（非图文消息 URL）整包拒绝**：「请勿插入mp.weixin.qq.com域名下的非图文消息链接」（反伪造：自家域名只许真文章链接，2026-10-13 二分实测；`powered-by`/`data-tools` 无罪且全程存活）。链接光谱：外站链接导入过、保存期拆链保字；`javascript:void(0)` 全程存活；mp 裸域门禁硬拒。另：微信导入会在内容根 section 后**追加一个空 p**——diff 报告里反复出现的 body>p[1] 即此，非内容逃逸）；writeBody 的 DOM+代码锁回退会绕过此门禁（既有设计）。**SVG 几何属性数值化劣化（2026-10-13 两侧实锤）**：微信 PM 管线把 rect/svg 的几何属性按数字解析，非数值形式劣化为字面量 **`NaN`**（`width="NaN"`——微信自己 serializeState 时抛 `Expected length, "NaN"`），被掏空的属性劣化为 **`""`**（`attribute x: Expected length, ""` 渲染器错误）。约束：SVG 几何属性必须写纯数字，百分比/非数值会被污染。**data:URI 背景图保存行为（2026-10-13 实战仿真实测）**：data:URI 的 `background-image` 在保存时被微信当作需迁移到图床的图片资产，无法处理 → 弹「图片保存失败」提示 → 宿主元素被换成 section、style 全清。**不是保存被拒**（内容正常保存），但反复保存反复弹、批量使用会污染操作体验甚至引起警觉——属于要主动规避的写法。插件已收集保存窗口内全部 toast 逐条进流程记录（warn=save_window_toast）。
**SVG 载荷实测（2026-10-13，40 标签全特征 SVG 探测）**：导入期——svg 本体存活，text 裸文本全包 `<tspan leaf="">`；`<foreignObject>` 内 div → p 降级；包 rect 的 `<a href>` 拆壳保 rect；`xmlns:xlink` 剥（`xlink:href` 图片链接连带失效）；class 剥；**svg 内 `<style>` 被提取为 `<section cdata_tag="style" cdata_data="URL编码CSS">`——微信有 SVG-CSS 的 cdata 走私管线**（公众号 SVG 交互教程的底层机制），同时 rect 的动画 class 被剥导致引用失效，尾部还会多出 `<p style="display:none"><mp-style-type data-value="3">` 内部标记。保存期——**id 全剥（含 defs 内部）**：use/clipPath/mask/filter/pattern/mpath/begin 链全部断根；**SMIL 动画白名单**：非白名单 attributeName（如 rx）被强制改写为 opacity 动画、values 同步重写；几何/渐变/滤镜定义原样。
结构维度实测（C2a/C2c 收口）：**HTML5 稀有标签全员存活**（mark/small/sub/sup/kbd/q/cite/abbr/time/ruby/rt/meter/progress 只包 span，title/datetime 属性也不剥）；span 里的 div 被降级成 span（块转行内）+ 相邻文字合并；未闭合 p 链被重排；六层嵌套 section 原样存活；PM 给空行内节点盖 `leaf=""` 章。推论：①「微信剥 style」导入第一刻即成立，行内 HTML 是全程硬前提；② 保存期温和，改写大头在导入门口；③ 两级清洗的完整观察由「导入并 diff」承担。

## 微信编辑器界面优化：顶栏优化 + 侧栏对齐（2026-10-15 定案，随迭代更新）

「界面优化」tab（面板第三胶囊）=「顶栏优化」+「冒泡隐藏」+「配置右挂」三开关 +「布局诊断」按钮。设计哲学与全项目一致：**只隐藏微信自家控件，不删除不改功能**，开关关闭即完整恢复。全部逻辑在 `lib/wechat/panel.ts`（`toggleHeader` / `applySidemenuTop` / `hideHeaderChildren` / `toggleBubbles` / `findBubbleHosts` / `btnDiag`）。

**侧栏定位机制（定位三件套实测定案，一切布局改动的地基）**：

- 侧栏 `#js_mp_sidemenu`（内含 `#js_side_article_list` 文章列表 = 咱们面板的挂载点）是 **`position:fixed` 悬浮层**（`offsetParent=null` 是 fixed 的标志）：原生 `top:100px` + 钉底 `bottom:16px`，**高度 = 视口高 − top − 16，随 top 自动拉伸**——直接改 height 没用（inline 无、computed 随 top 变），**top 一个属性同时决定「上沿位置」和「列高」**。
- `.menu-pop__wrp` 只有侧栏 + `display:none` 遮罩两个子元素、自身 h=0——「侧栏上方 70px 空隙」**不是兄弟元素占位**（早期推断被子元素清单实测否决），就是 fixed 层自己的原生 top 偏移。
- 三态实测（视口 797）：top=100 原生（高 681 + 70px 空白带）/ top=0（高 781 但**盖住全局顶栏 0–30**，2026-10-15 冲顶事故）/ top=30（无横条期终版——动态测量 `.weui-desktop-layout__main` 的 rect.top 不硬编码）→ **自绘横条上线后 top=主区顶+横条高+避让间距**（TOPBAR_H=50 + TOPBAR_GAP=10 → 60；横条高度初版 70px 用户定稿 50，左右两列不能紧挨横条底）。
- 编辑器侧参照锚点：标题 `#title` top≈94、正文 `.ProseMirror` top≈184、主区/白卡顶 = 30。
- **右侧编辑器避让 = area 的 padding-top（2026-10-15 三度修正终版）**：`.weui-desktop-layout__main` 的 padding-top 由微信 JS 动态管理（sticky 收缩随滚动 30/20/0 变、带过渡动画、内联 important 盖样式表）。**打法（applyEditorOffset）**：卡片容器 `.js_main_inner` 的文档位（rect.top+scrollY，滚动无关）为目标，差值折进 area 的 `padding-top`（inline important、≤3 轮收敛、150ms 防抖重断言）——padding 不折叠、写多少动多少。**⚠ 载体排除史**：main 的 padding（对轰 sticky 动画 → 微任务风暴冻结整页）；area 的 margin（**实测 marT=90 时 margin 折叠穿透无 padding 的 main 一路顶到 body、整页被推下 90 且校准循环越加越深**）；transform（会让内部 fixed 侧栏改锚）。main 子元素清单实锤：main 只有 `main__area` 一个子元素（area 为 pos=static）。
- 列表内容 `#js_side_article_list` 高度是**内容自适应**（实测 570、maxH=none）——容器拉高后卡片下方有留白；想让列表撑满整列是下一颗旋钮（未做）。

**实现三层（CSS 不敌重渲染 → DOM 兜底 → observer 防复活）**：

1. CSS 注入（`#expubgo-hide-header`）：`#header` / `.edui-editor-toolbarbox` / `.editor-toolbarbox-placeholder` display:none + 容器 `padding-top:0`（`.weui-desktop-layout__main__area` / `.js_main_inner` / `.menu-pop__wrp` / `.weui-desktop-layout__main__hd` / `.edit_area_container` / `.appmsg_edit_container`）——**main 顶距不碰**（微信 JS 动态管理，见定位机制节）；嵌套容器 padding 会叠加，归零清单只列真正需要归零的。
2. DOM 直接操作兜底：`hideHeaderChildren` 隐藏 `.menu-pop__wrp` 里除侧栏外全部子元素；`applySidemenuTop` 把侧栏 top 设为主区顶（`Math.max(0, round(...))` 防滚动态量出负值）。全部走 `setProperty(..., 'important')`——微信样式表带 `!important` 会压过普通内联样式。
3. MutationObserver（childList 盯 wrp + attributes 盯侧栏自身 style）开关开着期间持续补：新插子元素补隐藏 + 侧栏节点被整个换掉时在新节点上重打 top（内联样式随旧节点一起死）+ **微信 JS 整体重写侧栏 style 属性时立即重打 top**（同值幂等：style 序列化不变不触发 record，不自激）。**侧栏 top 双保险（2026-10-15「左边避让未生效」加固）**：内联 setProperty important 为主 + 样式表 `#expubgo-side-top`（ID 选择器 + important）兜底——style 属性被整体重写只杀内联，样式表规则幸存。开关关闭 = 移除 style 节点 + removeProperty + 恢复子元素 display + 断 observer + 移除横条。

**底部操作条搬家（2026-10-15，真身搬家版）**：`#bottom_main`（底部 tool_area_wrp，内含 已保存提示×3 / 自动保存状态 / 正文字数 / 一键排版入口 / 发表 `#js_send` / 预览 `#js_preview` / 保存为草稿 `#js_submit` / 返回原草稿 `#js_recover`）随顶栏优化**整条隐藏**；三颗主按钮**节点搬家**到横条的 `tool_bar` 槽位（`#expubgo-bottom-slot`，带 `tool_bar` 类让微信按钮样式后代选择器继续生效）——**不是代理点击**：appendChild 是引用搬移，事件与状态（保存中/已保存/禁用/文案变化）由 Vue 继续在同一节点上更新，「一模一样，只是换了位置」。防 Vue 重渲染把新副本造回底栏：observer 盯 `#js_button_area` childList+subtree，重搬前按 id 清槽位旧副本。**关闭开关必须先 `restoreBottomButtons()` 再 `hideTopBar()`**——横条删除会连带删掉槽位里的按钮。已保存提示随整条隐藏，保存反馈由插件流程报告承担。

**自绘横条（顶栏优化的另一半，2026-10-15）**：顶栏优化的目的就是自家的条——藏掉微信粗顶栏，换成 **50px 自绘横条**（初版 70px，用户定稿 50；`#expubgo-top-bar`，fixed、**吸顶**=视口顶常量 0〔main 的 top 随微信状态漂移、跨态实测 0/30，测量锚定会留陈旧值——「横条不在顶上」事故后改视口常量〕，横向铺满主区宽），**其余内容避让、均留 TOPBAR_GAP=10 呼吸距（不能紧挨）**：侧栏 top=视口常量 60；编辑区避让走 area 的 padding-top 自校准（main 的 padding 不碰，见定位机制节）。按钮 = **转调器**：图片/视频/音频/链接 在 `.edui-editor-toolbarbox` 子树按 文字/title 找**最深命中叶子** `.click()`，保存/预览/发表 用精确选择器直点（见上）；**display:none 不影响 .click()**，弹窗/管线全走微信官方；闪色反馈（绿=命中代点 / 红=没找到，800ms 还原）。锚定随 resize 防抖重锚 + 挂载后 600ms×10 轮重试（编辑器分片异步渲染）。**保存链路配套修复（同日）**：`triggerWechatSave` 的 isVisible 过滤会漏掉被藏的原生保存按钮——加全量按钮回退（排除插件自建 `[id^="expubgo-"]`，防横条「保存」自点回环）。

**开关状态持久化**：`chrome.storage.local` 键 `expubgoHideHeader`（顶栏优化）/ `expubgoHideBubbles`（冒泡隐藏）/ `expubgoSideConfig`（配置右挂），页面刷新（content script 重启）后自动恢复勾选并直接生效——晚于面板挂载才插入的头部子元素由 observer 兜住。

**配置下挂（2026-10-15 第三颗开关，方案二定稿）**：把文章配置块（`#article_setting_area`〔.appsmg-editor__after-area〕的全部子块——封面和摘要/视频号封面/位置/原创/赞赏/公益/留言/弹幕/链接/合集/原文链接/创作来源/平台推荐/辟谣/私信）**整组节点搬家**到侧栏 ExPubGo 面板正下方（`#expubgo-config-rail`，同容器紧后兄弟、随侧栏列滚动）——原生控件照旧由 Vue 管状态；直系块 `width:auto/max-width:100%` 归一适配窄列。**⚠ 方案一（右侧 fixed 挂栏 + main__area 让位 padding-right）已废弃**：编辑器被挤压变形（实测）。Vue 重渲染防复活：observer 盯 `#article_setting_area` childList（200ms 防抖、children 空判幂等）。关闭 = 按原序插回原位 + 拆挂区。storage 键 `expubgoSideConfig`。

**冒泡隐藏（2026-10-15 第二颗开关）**：隐藏编辑器浮动浮层「一键排版 / 文章设置 / 问题反馈」。不猜 class——**文字锚点定位**（`findBubbleHosts`）：`textContent.trim()` 恰为标签的最外层元素（链顶——标签 + 图标的壳整个兜住），内联 `display:none`；Vue 重渲染复活由 body 子树 childList observer 防御（400ms debounce——编辑器打字也触发 subtree 变更，每次突变全文搜标签太贵）；开关状态持久化 storage 键 `expubgoHideBubbles`。布局诊断带「冒泡探测」段逐标签报宿主 tag/class/top/left/w/h/display：命中且 display=none 即生效；`未找到` = 浮层在别处（iframe）或文案不同。风险边界：文字锚点会命中页面上一切同文案元素（如菜单项），多命中时诊断带 `#0/#1` 编号，过杀据此收窄。**问题反馈是例外（2026-10-15 用户贴 DOM 实锤）**：weui-desktop-online-faq 组件是「图标壳常驻 + hover 展开文字」——文字层原生 display:none，文字锚点只够到不可见节点；按 weui 稳定类名 `.weui-desktop-online-faq__wrp` 整根 display:none（诊断带「问题反馈壳」单独探测行）。

**配置收纳（2026-10-16 第三颗开关 + 编辑器宽度滑动条）**：`#article_setting_area` 全部子块搬进面板正下方同宽白卡（「公众号原生配置」+ 三叶草 icon），封面行统一 [2.35 原生 | 1:1 预览] 等高并排（calc((100%-10px)/3.35)），副标题（摘要）移出封面行外。空壳隐藏用样式表规则 `#article_setting_area:empty{display:none!important}`（ID 精确选择器，Vue 剥不动）。**换文章/新建的自愈 = 「意图态/实际态」对账模型（2026-10-16 二版定案，初版 URL appmsgid 检测 + pushState 钩子已废）**：意图态 = 开关勾选，实际态 = 挂栏在不在页上；两处把状态打成中间态——①点击侧栏（`#js_mp_sidemenu`，排除插件面板/挂栏自身）或封面选择器（COVER_RESTORE_SEL）时 **capture 阶段先整体还原原生**（微信弹窗 onOk 渲染按原生 DOM 做作用域遍历，块在挂栏时 `renderClaimSource→renderIconTips` 的 `getComputedStyle(null)` 直接 TypeError 渲染中断——2026-10-16 新建实锤；pushState/observer 都晚于渲染，事后检测救不了）；②Vue 换文章整体替换 `#article_setting_area`，挂栏旧块成**孤儿节点**（「新建遗留上一篇封面」根因，旧块连着旧图一起 400）。1s `reconcileConfigRail` 把中间态收敛：无挂栏且无弹窗且距上次还原 >1.5s 且新区有块 → 重新收纳；挂栏在但容器断链/更换或挂栏缺块 → `applyConfigRail` 弃旧块重搬（容器更换检测在搬块**之前**——旧版放后面，新容器渲染未完时提前 return 孤儿遗留）。**弹窗判定必须认「可见」而非「存在」（2026-10-16 三连坑，终版）**：微信弹窗是 v-show 常驻壳，display:none 后仍被 querySelector 命中，按存在判定把对账循环**永久堵死**（整份切换日志零条「对账：重新收纳」，重收纳全靠用户手动点开关四次才发现）；反过来显式类名列表又兜不住**批次弹窗**（`__editor_batch_dialogs__`，新建/切换用）——对账在弹窗中途把块抢收回挂栏 → onOk 渲染崩（renderIconTips）→ **微信 patch 中断成「脏补丁」：后续渲染以为封面已写过而跳过更新，旧封面永久残留（「新建带老封面」根因，连取消收纳重试都救不回，只能 F5）**。终版 `hasOpenDialog`：class 含 `dialog`/`modal` 的**任意可见元素**（`[class*="dialog" i]` 子串匹配——弹窗壳包装层类名各异，不猜具体类名）+ `getClientRects().length > 0` 判布局盒（不用 offsetParent，fixed 元素恒为 null）+ **交互叶元素排除 + 尺寸门槛（≥240×120）**——子串会误命中按钮级元素（弹窗普查实锤：编辑器工具栏「图片」按钮 `pop-opr__button.js_imagedialog` 的 class 含 dialog 且常年可见 → 弹窗判定恒真 → 收纳刚完成 300ms 就被守卫打回 + 对账永久堵死，用户陷入开关拉锯），弹窗是**大面积容器**，按「非 BUTTON/A/INPUT/SPAN/I/SVG + 够大」过滤。同理封面选择器判定必须**限定在封面组内**（`#js_cover_description_area` 先行 closest）——`.js_imagedialog` 在工具栏同名复用，不限定位则点工具栏图片按钮也误触发还原。**弹窗出现即还原守卫**（body 子树 observer + 300ms 去抖）：弹窗可见且块在挂栏 → 立即还原——点击面猜不全的兜底，批次弹窗的 onClose→onOk 是单次点击连锁驱动（Promise.then 微任务链），还原必须发生在链首之前。开关路径（toggleConfigRail）入口留痕带封面快照（`coverSnapshot`：`#js_cover_area` 类名 + `.js_cover_preview_new` 的 mmbiz URL 尾——挂栏里装的是哪篇文章的图有据可查）；对账等待原因（弹窗在场/静默窗/区空）只在**迁移**时留痕并附 dev 弹窗普查（`dialogCensus`：匹配总数 + 可见例类名——判定再失手，日志直接点名）。**软还原抗闪烁（2026-10-16 定案）**：临时还原不再 `rail.remove()` 整框删除重建（侧栏白卡「消失→2 秒后重生」闪跳，15:07 日志实锤）——`unstowForNativeFlow` 只把**块**送回原生位，**框驻留**：minHeight 快照钉住原高度（块走框不塌）+ 框内灰字提示行（id `expubgo-config-rail-hint`，其存在即软还原态的判据）；收纳恢复时 applyConfigRail 清 minHeight（提示行被清场循环顺带删）。还原原语抽为 `restoreBlocksToNative`（硬关/软还原共用，跳过 head 与提示行）；观察器断开靠软还原、重建靠 `ensureConfigObserver`；对账的软还原态收纳走与无框态**同一套门**（弹窗不可见 + 静默窗 2.5s——批次弹窗未必被弹窗判定命中，静默窗是防中途抢收的保底）。还原路径两处守卫：`configHomeEl.isConnected` 断链不还原（孤儿随 rail.remove() 清除）；还原循环跳过 railHead（插件自造物漏进微信容器）。观察器挂容器**父层**子树（attachConfigObserver，容器更换后重接；父层也被换则观察器聋，对账兜底）。

**dev 日志口径（2026-10-16 定则）**：调试过程不靠手按「布局诊断」——`logRail` 环形缓冲（诊断按钮打出）同时经 `editor.ts` 的 `logDebug` 直达 console（前缀 `[ExPubGo-Plugin-Dev][时间][rail]`），window error/unhandledrejection 同样实时直达；`logDebug` 内部 `if (!import.meta.env.DEV) return`，Vite 构建期静态替换，**生产构建整段消除零残留**。dev 下（`pnpm dev`）console 自动看全流程叙事：observer 触发 / 搬 N 块 / 块清单 / 容器已更换弃旧块 / 原生流程前整体还原 / 对账决策。

**布局诊断（btnDiag，改布局前后必点）**：量 header/toolbar/侧栏/`.menu-pop__wrp`/编辑器/`#title` + `sidemenu 定位三件套`（position/top/offsetParent）+ 高度机制（inline/computed/maxH）+ `window.innerHeight` + wrp 子元素清单 + 侧栏父链五层，console.info + alert 双出。**坑：页面上 `.ProseMirror` 有多个（正文 + 摘要迷你款），querySelector 取第一个会量到 30px 的迷你款——按高度排序取最高才是正文**（「编辑器 h=30」乌龙的修正）。

**排障方法论（2026-10-15 冲顶马拉松沉淀）**：

- **WXT dev 重载扩展不重注入已开页面**——watcher 重编 ≠ 页面在跑新构建，**必须 F5**。判断新旧构建的记号：console 里 `panel.ts:NNN` 的行号、新增诊断行（如 `ProseMirror 数量`）是否存在；DevTools 开了 Preserve log 时旧条目残留，认页面加载时间戳（`[mp editor waterfalls timing] start` 那行）。
- **布局改动先量再改，不推演**：本轮 70px 空隙先后被误判为「容器 padding」→「兄弟元素占位」，最后定位三件套（position=fixed）一锤定音。微信改版/分辨率/缩放变了，先点布局诊断再动手。
- 同页对照测量：开关 ON/OFF 各点一次诊断即得原生 vs 优化对照，无需二次刷新。
- **rect.top 全是视口坐标——跨会话对比数字先确认滚动状态**：00:24 会话 main=30 vs 15:07 main=0 实为 30px 滚动之差，不是结构变化；要跨滚动状态比，用两元素的差值（同帧同滚、差值不变）。
- **CSS 规则战位次（2026-10-15 实战）**：stylesheet !important > 内联非 important，但 **inline !important 赢一切**——微信 JS 用 setProperty(x,'important') 写内联时，我们任何样式表规则都死。反制示范（侧栏 top 如此守住）：inline important 同位写 + 盯 style 属性重断言。**边界（当日卡死事故划出）**：对手的属性若带过渡动画，读数永远在漂，「写入→observer→再量→再写」会汇成微任务风暴冻结页面——此时别对轰，换一个对手不写的属性一次写赢（编辑区避让从 main padding 改 area margin 即此）。
- **侧栏 fixed 是微信原生架构，flex 化不可行（2026-10-15 两轮实测塌方后撤销）**：尝试把 js_main_inner 转 flex 行、侧栏静态化为文档流左列——第一轮无差别 flex:1 令 h=0 锚点兄弟壳平分宽度（编辑器挤扁）；第二轮只给编辑器列发 flex 仍塌（编辑器壳是「宽度全靠父级」的块、无内在宽度，flex-basis 内容宽为 0，整链缩到 0 并堆叠到侧栏下方、页高爆表）。**定则：侧栏保持微信原生 fixed（我们只改 top 数值），窄屏问题交给编辑器卡片流式化解决**（`#editor_pannel`/`#appmsg_content` inline `width:auto + max-width:768 + min-width:0 + margin auto`，宽屏视觉不变、窄屏收窄不钻侧栏底下——applyEditorFluid）。

## 微信图床防盗链：原理与方案谱系（本插件 DNR 的定位）

**原理**：mmbiz.qpic.cn / mmbiz.qlogo.cn 按 **Referer 白名单**放行——Referer 为微信自家域（`https://mp.weixin.qq.com/` 等）或**空 Referer** → 200 + 真图；**非空且不在白名单**（如 `http://localhost:6768`）→ **200 + 140×140 JPEG 占位图**（「来自微信未经许可」；**不是 403**——2026-10-10 三姿势 curl 实测，因此资源报告/Network 的 200 状态无法区分拒绝与否，要看 Content-Type/尺寸）。**缓存尸体坑**：200 的占位图响应会被浏览器正常缓存——Referer 链路修好后旧占位图仍从缓存直出（现象 = 链路已通但图仍坏），必须清一次「缓存的图片和文件」才见真章。

**方案谱系**（临时偏方 → 本插件）：

1. 页面加 `<meta name="referrer" content="no-referrer">`——最流行的民间偏方（靠空 Referer 放行），只改页面自身；本项目**否决**：定则是页面零配置、防盗链插件全责（2026-10-09），且它依赖「空放行」这一不受承诺的行为。
2. 第三方图片代理（images.weserv.nl 等）——改写 img URL 经外部服务代取；依赖第三方、图片 URL 外泄，否决。
3. 服务端代理/转存——最稳但要基础设施，违背「助力不另起炉灶」。
4. **ModHeader 类扩展（用户曾用过的临时方案）**——浏览器层手动改写请求头：MV2 时代走 `webRequest.onBeforeSendHeaders`，MV3 就是 `declarativeNetRequest.modifyHeaders`；按域名规则把发往 mmbiz 的请求 Referer 设为 `https://mp.weixin.qq.com/`（或置空）。原理上与本插件**完全同层**——都是在请求离开浏览器网络栈之前改头。痛点：手动配置、容易忘了关（全局伪造 Referer 的隐私/安全面）、换机不可复制、无生效自证。
5. **本插件方案 = 自动化·收敛版 ModHeader**：同是 DNR `modifyHeaders(set Referer)`，但四重收敛——仅 mmbiz 两域、仅 image/xmlhttprequest/other 三类资源、initiator 白名单（`lib/referer-rules.ts`）只放自发页面、会话级规则 + background 注册后回读自证（service worker console 一行定案）。另有 Chromium 实测行为补丁：**页面自带的 Referer 盖不过 DNR set**（2026-10-06），由 `expubgo.content.ts` 以 `allFrames` 在 `document_start` 逐帧注入 no-referrer，先把请求整理成「无 Referer」状态，DNR 再 set 合法值——iframe 里的文章（网络中继/fkg 公众号视图）因此也要逐帧覆盖。

**排障方法论（2026-10-10 裂图案实战总结）**：环境差异类问题（同代码不同浏览器/profile 表现不同）优先用「**新实例对照法**」二分，比 console 埋点快一个量级——`Microsoft Edge --user-data-dir=/tmp/xxx --load-extension=.output/chrome-mv3 --disable-extensions-except=… --remote-debugging-port=9222 <页面URL>` 起一个只装本扩展的干净实例，CDP（`/json/list` + WebSocket + `Network.requestWillBeSent`）能直接看到每个请求真实发出的 Referer 头。本案排除链：服务器（curl 三姿势验证 Referer 行为）→ 扩展代码（生产构建干净实例正常）→ 构建产物（dev 构建干净实例也正常）→ 其他扩展（全关仍坏）→ 缓存/GPU 缓存（清了仍坏）→ 节能特性（关了仍坏）→ **终审：响应是 `200 text/html 2042B`（Vite SPA 兜底页）+ initiator=`other` + 带本源 Referer——凶手是 fkg-wechat 退役后残留的僵尸 Service Worker（`localhost:6790/sw-mmbiz.js`，曾经的 dev 防盗链方案，代码已注释但 SW 注册活在 profile 里不死），把 mmbiz 请求转发给已注释掉的 `/api/wechat-img` 路由、拿回 index.html 当图片**。修法：F12 → Application → Service Workers → 对应源「取消注册」。教训：① SW 是 per-profile 的持久存在，清缓存/GPU/关扩展都碰不到它；② 源项目退役 SW 方案时必须考虑存量浏览器里的僵尸（至少 README 提示注销）；③ `200 + text/html + initiator other` 是 SW 劫持的三联指纹。本案顺手产出的加固（全部保留）：no-referrer 持久注册（脱离 SW 生死）、webNavigation 保险丝、DNR onRuleMatchedDebug 埋点（需 declarativeNetRequestFeedback 权限）、图片失败自愈。

**开发注意点（2026-10-10 裂图马拉松沉淀，全部实测）**：

1. **DNR modifyHeaders 的 Referer 铁律**：`set` 仅在请求本身无 Referer 时生效；`set` 与 `remove` 都改写不了页面/SW 自带的 Referer。「请求无 Referer」这个前提必须靠注入保证，别试图在网络层硬改既有值。
2. **「必须早于子资源」的注入有三层保障，各有分工不可拆**：manifest 静态注册（生产构建，浏览器保证 document_start）→ `public/no-referrer.js` 持久注册（background 的 `ensureNoReferrerRegistration`，persistAcrossSessions，**SW 死活无关**）→ `webNavigation.onCommitted` 保险丝（同在 background，commit 时刻逐帧补枪）。WXT dev 的动态注册在重 profile 里会输给页面导航（SW 冷启动慢于首次导航，实测 Existing scripts: Array(0)），不能作为唯一时机保障。
3. **MV3 SW 空闲约 30 秒休眠**——时机敏感逻辑都要自问「SW 没醒时还成立吗」；冷启动期间 webNavigation 事件会丢（监听器尚不存在），依赖事件唤醒的链路有竞速窗口。
4. **expubgo 侧 matches 必须 `allFrames: true`**：网络文章/fkg 渲染在跨域 iframe（独立文档），顶层注入管不到。
5. `onRuleMatchedDebug` 需要 `declarativeNetRequestFeedback` 权限——缺了它事件不存在且无报错（只有 SW 控制台提示日志），埋点会静默失效。
6. **对照实验两坑**：无痕窗口默认不加载任何扩展，它测的是「无扩展」状态，不能用来隔离扩展间冲突；Edge/Chromium 拒绝在默认 profile 目录上开 `--remote-debugging-port`（报 "requires a non-default data directory"），要诊断真实 profile 得先 `cp -a` 整个 profile 到 /tmp 再挂调试口。
7. **「干净实例正常」的结论必须验到故障发生的具体层**（本案是 iframe）——只看顶层帧曾把 WXT dev 动态注册误判为凶手，多走半天弯路。
8. **埋点读法**：SW 控制台看「规则已注册并回读验证」与「DNR 命中」（2s 节流）；页面 console 搜 `[expubgo-diag]` 看帧信息（policy/meta 是否注入到位）、mmbiz 资源报告（status/transfer）、`↻` 自愈结果（成功=缓存/瞬态，失败=持续性问题）。

参考：[SegmentFault：前端解决第三方图片防盗链的办法](https://segmentfault.com/a/1190000019425093)、[CSDN：解决微信图片加载防盗链](https://blog.csdn.net/dx_shendu/article/details/105816216)、[掘金：ReferrerPolicy 解决防盗链](https://juejin.cn/post/7360499370012655679)、[CSDN：ModHeader 绕过防盗链](https://blog.csdn.net/weixin_30328063/article/details/95924248)。

## 编码约定

- **提交纪律（2026-10-09 定则）**：每次会话结束前**自动 git commit**，无需用户点名；提交前**不必**先跑 lint / `pnpm compile`——快速提交优先，需要 lint 或类型检查时用户会明确说。AGENTS.md 自身的更新照常入库；跨仓库的改动（expubgo 主项目等）同样适用。
- **版本号纪律（2026-10-13 定则）**：开发期**不 bump 版本号**——不要每次改动都同步改 `package.json` / `wxt.config.ts` 的 `manifest.version`；只在发版（出商店包 `pnpm pack-zip` 前）或用户明确要求时才改。开发验证走 `pnpm dev`（挂着的 dev watcher 自动重编重载扩展，改完刷新页面即见），不要每次跑 `pnpm build`——生产目录没有自动更新，白构建。

- **注释一律用中文**，详细标注（0.4.0 起弃用英文注释）；文件头注释写明职责 + 实测结论/坑，这是本项目的主要文档——保持这个结构。
- **类型与空值判断统一用 [es-toolkit](https://es-toolkit.slash.me/)，禁止 lodash**（对齐 expubgo 项目规范）：
  - **isXxx 谓词**统一从 `es-toolkit/predicate` 导入（isNil、isNotNil、isUndefined、isString、isNumber、isFunction、isPlainObject 等）
  - **仅 predicate 没有的**才用 `/compat`：`defaultTo`、`isArray`、`isEmpty`、`isInteger`、`isObject` 等；`delay`/`debounce`/`throttle` 等工具函数从包根 `es-toolkit` 导入
  - **禁止手写运行时类型判断**：`typeof xx === 'function'` / `typeof xx === 'string'` 之类一律换成 `isFunction(xx)` / `isString(xx)` 等 predicate（类型层的 `ReturnType<typeof setTimeout>`、`typeof CONST` 不受此限）
  - 一个文件同时用到多类入口时分两行写（predicate 一行、compat 一行、包根一行）
  - 空值默认用 `defaultTo(x, fallback)`，**禁止 `??`**；非空判断用 `isNotNil`（类型守卫），判空仍用 `isNil`
  - 主动赋空值用 `void 0`，禁止直接写 `undefined`
- **路径别名**：`@lib/...` → 仓库 `lib/`（在 wxt.config.ts 的 vite.resolve.alias 配置）；`@/` 是 WXT 内置的 srcDir 别名；禁止超过两层的相对路径（`../../../`）
- 侧栏面板**全内联样式自绘**（`all:unset` 切断微信样式渗入），不复用微信任何 class；主色微信绿 `#07c160`。
- 命名前缀统一 `expubgo-`：消息类型（`expubgo-plugin-inject` / `expubgo-plugin-inject-ack` / `expubgo-plugin-hello` / `expubgo-plugin-hello-ack`）、桥接层事件（`expubgo-mp-invoke` / `expubgo-mp-result`）、日志前缀（background 用 `[expubgo-helper]`，content-wechat 用 `[expubgo-import]` / `[expubgo-clear]` 等）、面板 DOM id（`expubgo-side-panel`）——不要用 `expub-` 前缀。
- DOM 锚点全是微信页面的内部结构（类名/id），微信改版即失效——改选择器时优先在真实页面上用 CDP 验证确认。
