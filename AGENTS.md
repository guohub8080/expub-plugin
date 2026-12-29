# AGENTS.md — ExPubPlugin（Chrome 扩展）

## 1 项目定位与设计哲学

**ExPubPlugin 是独立产品**：微信公众号编辑器增强工具——手动导入 HTML 源码（导入并保存 + 两阶段改写报告）、微信图床防盗链修复、编辑器界面优化（顶栏/浮层/配置收纳/可变宽度）、DevTools CSS 烘焙。**ExPubGo（本地发布工具）退居次要卖点：可搭配使用获得「文章页一键发送 → 编辑器一键导入」体验**，但插件的核心价值不依赖 ExPubGo。基于 [WXT](https://wxt.dev)（Vite 系扩展框架）+ TypeScript：`pnpm dev` 热重载开发、`pnpm build` 编译到 `.output/chrome-mv3`、`pnpm pack-zip` 出商店包、`pnpm compile` 类型检查。产物是纯标准 MV3 目录，无运行时依赖。

**数据流（ExPubGo 搭配通道）**：ExPubGo 页面 `postMessage` → `entrypoints/expubgo.content.ts` 写入 `chrome.storage.local.pendingInject` →（`storage.onChanged` 实时联动）→ `entrypoints/weixin-mp.content.ts` 侧栏面板「一键导入」填充 标题/摘要/正文/封面（封面经 `mp_editor_change_cover`）。

**设计哲学：助力微信编辑器，不另起炉灶。** 一切写操作优先走微信自己的官方管线——正文/封面用 JSAPI（`set_content`/`change_cover`）而不是绕开编辑器重建；对页面内部状态（Vue 探测、crop_multi 捕获）**只读不写**，因为键位/结构未经实证、裸赋值 Vue 2 也不认，盲写 = 与平台开战；平台没有的能力（如「移除封面」——官方只支持换图/裁剪）就**如实告知用户**并说明无害理由（下次导入即覆盖），绝不黑进内部状态硬造。正文「代码锁」攻防是 JSAPI 不可用时被逼出来的唯一例外，不是可推广的模式——新功能设计时先问：微信自己的管线有没有出口？

## 2 总体架构

### 2.1 入口与模块一览

| 文件 | 职责（细节见对应章节） |
|---|---|
| `wxt.config.ts` | WXT 配置，manifest 全量字段（`defineManifest`）。要点：i18n（`__MSG_extensionName__`/`__MSG_extensionDescription__` + `default_locale: "zh_CN"`，`_locales` 存在则 `default_locale` 必填，缺失整个扩展加载失败）；`minimum_chrome_version: 111`（`world: "MAIN"` 需要）；host_permissions 全量 `*://` 通配 scheme（杜绝 http/https 盲区——mmbiz 那次只写 https 导致 http 图链防盗链未绕过）；版本号在 `package.json` 与 `manifest.version` 两处，发版同步改 |
| `entrypoints/background.ts` | service worker（`defineBackground`）三件职责：① DNR 会话规则给 mmbiz 两域补 Referer（注册后回读自证）；② `ensureNoReferrerRegistration` 持久注册 `public/no-referrer.js`；③ `webNavigation.onCommitted` 保险丝 + DNR onRuleMatchedDebug 命中日志（2s 节流）。透明性说明在文件头；DNR 的坑见 §5.3 |
| `entrypoints/expubgo.content.ts` | ExPubGo 侧转发器（document_start）：no-referrer meta 注入 + `expub-plugin-inject` 收文写 storage + `expub-plugin-hello` 探测回执。细节见 §4 |
| `entrypoints/page-bridge.content.ts` | 主世界桥接层（`world: "MAIN"`、document_start）：唯一能直接访问 `window.__MP_Editor_JSAPI__` 的扩展代码；apiName 白名单（get_isready / get_content / set_content / change_cover），与隔离世界经 CustomEvent 通信（detail 为 JSON 字符串）；另承载方形封面探测通道（hook fetch/XHR 捕获 `cropimage?action=crop_multi` + 沿 `#js_cover_area` 只读遍历 `__vue__`）和 console 包装嗅探（批次弹窗/settle 信号/CONSOLE_TAP，见 §3.7）。主世界脚本没有扩展 API |
| `entrypoints/weixin-mp.content.ts` | 微信编辑器侧主入口（隔离世界、document_idle）：面板挂载、导入/保存流程编排、封面流程、清空编辑器。见 §3 |
| `entrypoints/devtools/` + `entrypoints/bake-pane/` | DevTools CSS 烘焙：devtools = manifest 的 devtools_page，只在 Elements 面板 `createSidebarPane('CSS 烘焙')` 挂侧栏；bake-pane = 侧栏页本体（无列名页，构建到产物根 `/bake-pane.html`）——F12 选中节点（$0）→ 子树全部计算样式烘焙为纯行内 style，输出 Markdown（烘焙结果 + 伪元素/尺寸定格等丢失说明逐条列出不静默）；核心烘焙函数序列化后经 `chrome.devtools.inspectedWindow.eval` 在被检页面执行。diff/whitelist 双模式与全部开关边界在 bake-pane/main.ts 文件头 |
| `lib/messages.ts` | 消息协议单一事实源：**外部协议（ExPubGo shell ⇄ 插件）的常量与载荷类型从 `@guohub8080/expub-tool/protocol` re-export**（v4：`expub-plugin-*`，消息名/版本/类型以 tool 为准，改字段两边同步并在 tool bump）+ 主世界桥接 CustomEvent 协议（内部）+ 方形封面探测协议 + `PendingInject` 等共享类型 |
| `lib/referer-rules.ts` | DNR 规则数据单一事实源：`INITIATOR_ALLOWLIST`（本地 + guohub.top 全域 + 四大托管平台全域，给别的站开白名单往这加）+ `REFERER_RULES`（含全部坑的注释） |
| `lib/weixin-mp/editor.ts` | 编辑器交互原语：DOM 锚点（标题/正文/摘要，新版 ProseMirror + 旧版 UEditor 双兜底）/ 填充原语 / JSAPI 客户端（invokeMpEditorApi / editorJsapiReady，经 page-bridge 中转）/ 代码锁引擎（strictLock 三件套）/ 正文读写（writeBody / clearBody）/ getEditorHtml / triggerWeixinMpSave / waitForStableDoc / logDebug。攻防背景在文件头 |
| `lib/weixin-mp/panel/` | 侧栏面板 + 界面优化 + 配置收纳全部 UI 与机具（见 §3.1 / §3.5 / §3.6）。**2026-10-18 由单文件 panel.ts（3896 行）拆为文件夹**：`index.ts` 唯一转口（引用方 `@lib/weixin-mp/panel` 零变化）、`refs.ts`（refs 单例 + EXPUB_PANEL_ID + 导入钉住晚绑定桥）、`createSidePanel.ts`（面板本体巨函数，顶栏/配置收纳/可变宽度子系统在体内——三子系统互相以闭包共享状态，外提需做依赖注入改造，未拆）、`report.ts`（两阶段改写报告渲染）、`feedback.ts`（操作反馈/快照刷新） |
| `lib/weixin-mp/cover.ts` | 封面数学与探测：normalizeCrop / applyCropBackground（微信归一化裁剪模型的校验与同款几何本地渲染）、probeImageAspect / combinedCoverCrops（组合图 AR≈3.35 智能默认）+ 方图预览卡（crop-hook 真图 → Vue 坐标还原 → 大图近似三层降级） |
| `lib/weixin-mp/save-diff.ts` | 改写 diff 纯逻辑：DOM 级对比 + Markdown 报告，`twoStageDiffReport` 两阶段（导入期 + 保存期）。算法要点见 §3.3 |
| `public/` | 原样拷贝进产物根：`_locales/`（zh_CN/en 文案，商店语言识别源）、`icons/`（16/32/48/128 PNG）、`no-referrer.js`（no-referrer meta 持久注册版，删它防盗链少一层，见 §5.3） |
| `dev/` | 开发工具，不打包：`icon.svg` 矢量源、`render-icon.html` 图标栅格化（输出到 `public/icons/`）、`store-assets/` 商店素材（见其目录 README；promo-tile 手工维护勿重渲） |

仓库结构（WXT 布局）：`entrypoints/` 六入口（expubgo / page-bridge / weixin-mp 三个 content 脚本 + background + devtools / bake-pane 两个 DevTools 页）；`lib/` 共享模块（`@/lib/...`，WXT 内置 `@` → 源码根；另有 `@lib/...` → `lib/`，wxt.config.ts 的 vite.resolve.alias）；`.output/`（已 gitignore：`chrome-mv3` 生产、`chrome-mv3-dev` 开发、`expub-plugin-<版本>-chrome.zip` 商店包）；根目录 `dist/`（已 gitignore，历史商店 zip 手工归档，非 WXT 构建产物）。

### 2.2 世界隔离铁律（贯穿所有模块）

- content script 跑在隔离世界，**看不到页面 JS 设置的任何全局变量**（`__MP_Editor_JSAPI__` 等都不行）；CDP 控制台跑在主世界，**控制台里能跑通 ≠ 扩展里能跑通**（原 PM view 直达通道就是这么死掉的，已移除）。要碰页面全局，一律经 `page-bridge.content.ts`。
- 反向同样成立：**隔离世界收不到主世界的 uncaught error / unhandledrejection**——页面错误一律经 page-bridge 主世界监听后 `RENDER_ERROR_EVENT`（CustomEvent，detail JSON `{kind,msg}`）转发回隔离世界（"Uncaught (in promise)" 形态走 reject 两处都要钩）。渲染崩塌抢救（§3.5）真正靠这条通道。

### 2.3 开发与验证

1. `pnpm install` → `pnpm build` → `chrome://extensions` 开发者模式「加载已解压」选 **`.output/chrome-mv3`**（不是仓库根！根目录无 manifest）。
2. 开发用 `pnpm dev`：把 **`.output/chrome-mv3-dev`** 加载为已解压扩展（一次），之后保存代码 → 自动增量重编 + 重载扩展；已打开页面仍需 F5（扩展重载不重注入旧页面，旧实例靠 `browser.runtime?.id` 自检并提示刷新）。dev server 固定端口 **3060**（strictPort，`pnpm dev` 启动前预杀 3060 占用进程）——端口不漂移，排热重载失联时不猜端口；该 server 只服务扩展运行时（模块加载 + 热重载 WebSocket），浏览器直接访问其根路径 404 属正常，不是故障。server 已配 `host: '::'` **双栈监听**（WXT 该项类型只收 string，写 `true` 会 TS2322，运行时等效）——不配时 Vite 只绑 localhost 解析到的第一个栈（本机实测仅 `[::1]`），而扩展 SW 把 localhost 解析成 127.0.0.1 → WS `ERR_CONNECTION_REFUSED` → 动态注册不下发 → **页面零注入**（2026-11-15 实锤；症状：SW 控制台 "Failed to connect to dev server"，但 DNR 等 background 功能一切正常——极易误判为扩展坏了）。**dev 卡离了 dev server 同样零注入**（2026-12-07 实锤）：装的是 `chrome-mv3-dev` 而没起 `pnpm dev` → 卡片挂「Errors」（内容即 `ws://localhost:3060` refused）→ 先起服务、再在扩展页点重载、再 F5。未打包扩展的 ID 由目录绝对路径哈希得出（`chrome-mv3` 与 `chrome-mv3-dev` 各一个），看卡片 ID 即知装的是哪份构建。
3. 联调两端：本地起 ExPubGo（localhost）点「发送至插件」，再开微信编辑器页面看面板。
4. 商店 zip：`pnpm pack-zip`。版本号两处同步：`package.json` 与 `wxt.config.ts` 的 `manifest.version`。
5. 重出图标：改 `dev/icon.svg` 后，用 `dev/render-icon.html` 文件头注释里的 headless Chrome 命令把 16/32/48/128 各渲染回 `public/icons/`。
6. file:// 单页 HTML 触发插件的前提：`chrome://extensions` → 扩展详情 → 打开「**允许访问文件网址**」——默认关闭，不开则 file:// 页面**静默不注入**（无任何报错）。file 协议下 origin 可能序列化为 `file://` 或 `null`，`isSelfMessage` 两种都放行。

**依赖来源（本地联调）**：`@guohub8080/expub-tool`（外部协议单一事实源）正规版本走 GitHub Packages——`package.json` 依赖 `^0.10.0`（协议 v4：专用消息 + 开放事件信封），发布 CI 通过 `expub-tool` 包的 `Manage Actions access` 授权 `GITHUB_TOKEN` 只读权限并用 `pnpm update "@guohub8080/*"` 从 GitHub Packages 解析安装（第三方依赖沿用 `pnpm-lock.yaml`）。本地敏捷联调用**不入库**的 `pnpm-workspace.yaml` override 直指隔壁仓（`overrides: '@guohub8080/expub-tool': link:../expub-tool`，该文件已 gitignore），tool 改代码后先在其仓 `pnpm run build` 刷新 dist 本仓才可见。本地安装加 `--lockfile=false`——否则 `link:` 条目会写进 `pnpm-lock.yaml`，`git add -A` 入库即让 CI 悬空（CI 无隔壁仓库）。

**WXT 踩过的坑**：

- 入口按**文件名**识别类型——content script 必须叫 `content.ts` 或 `<name>.content.ts`；起别的名会被当未知入口**照样打包但不进 manifest**（注入静默失效）。
- 入口文件的 options 提取在构建期执行，**顶层副作用 import 页面脚本会在 Node 里炸**（`window is not defined`），逻辑必须包进 `main()`。
- Chrome 137+ 正式版忽略 `--load-extension` 命令行（自动化验证用 Edge 或手动加载已解压）。
- 入口里 `defineContentScript`/`defineBackground` 是 WXT 自动注入的全局，无需 import。
- **WXT 0.21 dev 的 MV3 注入 = SW 动态注册**：dev 构建 manifest 本来就没有 `content_scripts` 段（production build 才有，别当故障）；由 background 连 dev server WebSocket 收 `wxt:reload-content-script` 后 `scripting.registerContentScripts` 动态注册（id 前缀 `wxt:`），注册持久跨 SW 重启但**扩展 reload 即全清空**。症状：watcher 重启后「无法注入任何页面」。自愈：`touch entrypoints/*.content.ts` 触发重注册。

## 3 微信侧功能

### 3.1 侧栏面板

挂载 `#js_side_article_list`、插入锚点 `.remain_modify_count`（间隔条）之前；`all:unset` 切断微信样式渗入，宽度读「新建内容」卡片实宽钉定宽（`all:unset` 块级默认占满容器宽会戳出侧栏，退保守值 216）。全内联样式自绘，不复用微信任何 class。

**三 tab（头部胶囊，激活态 blue800 #1565C0 加粗白字）**：

- **草稿箱**：封面快照（pendingInject 发送那一刻定格：2.35:1 大图 + 1:1 小图等高并排）+ 标题/副标题两行省略 + 按钮行〔左「扔掉草稿」（次级 34px、hover 泛红、无暂存点给轻提示）+ 右「一键导入」（宽与 1:1 小封面同总宽）〕+ 反馈区。
- **手动导入**：textarea（整份 HTML 文档自动取 `<body>`）→ 按钮行〔左连体组〔获取源码 | 清空编辑器〕+ 右「导入并保存」绿主钮〕→ 反馈行（空文案 display:none 不占位）→ 导入日志卡（见 §3.3）。
- **界面优化**：三开关 + 布局诊断（见 §3.6）。

setFeedback：有文案 10px / 清空连 margin 归零（防空反馈区叠双倍底距）。refreshStatus：快照刷新，组合图异步探测补齐渲染。

### 3.2 正文写入（双路线）

微信编辑器是 ProseMirror（appmsg_edit_v2），直写 DOM 会被视图同步还原。写入/清空两级路线：

1. **编辑器 JSAPI（首选）**：`window.__MP_Editor_JSAPI__.invoke({apiName, apiParam, sucCb, errCb})`——先 `mp_editor_get_isready` 探活（要求 `isReady && isNew`），再 `mp_editor_set_content` 整体替换正文。内容过编辑器自己的 PM 管线，无攻防、保存天然正确。内部未文档化接口，微信改版可能变——所以必须有回退。
2. **DOM 直写 + 代码锁（回退）**：写入原语 = `innerHTML` 直写 + `InputEvent('input', {inputType:'insertHTML'})` + `change`（普通 `Event('input')` PM 不认）；`strictLock` 的 MutationObserver 盯 root **父级**（root 本体会被 PM 整个换掉）、800ms 静默窗防观察回声、`lockSatisfied()` 语义满足判断（PM 规范化 DOM，字符串硬比较会无限攻防）、`LOCK_MAX_WRITES=20` 熔断；保存钩子 capture 拦截「保存/发布」按钮点击与 Cmd/Ctrl+S，放行前抢先重写。
3. **换正文内容必须先 `disarmStrictLock()`**：`clearBody` / `writeBody` 开头都先停锁——JSAPI 成功路径若留着上次导入的旧锁，observer 会拿旧 canonical 把新内容还原回去。

其他坑：

- **不要在 `applyHtmlToRoot` 里 focus**：focus 触发 PM 选区/焦点同步 → 立即重绘还原刚写的内容。
- **编辑器分片异步初始化**：操作前必须 `waitForStableDoc()`（正文可见文本长度双读一致即稳），否则写入被后续灌入淹没。
- **导入后 pendingInject 故意保留**（可反复导入），「取消暂存」按钮才是显式清除；不要改成自动清。
- 旧版 UEditor 选择器（`#title` / `#digest` / `.edui-body-container`）保留作兜底，别删。

### 3.3 导入并保存 / 改写报告

「导入并保存」单按钮全流程且**失败也留痕**：flowNotes 逐步记录（写入路线/接口拒绝原文/读数/保存触发结果/报错在哪一步）进「流程记录」段；保存未发生时 afterSave=null——导入期照比、保存期缺省注明、附码两段；异常 catch 也出部分日志；JSAPI 被拒（导入门禁）时 jsapiError 原文如实记录「已走 DOM 直写回退」。保存等待走内容早退（成功约 1s 返回）。

**导入日志卡**（原「Diff 日志」）：标题 + 改写数徽标 + 复制钮 + SVG 箭头，首次出报告才出现、默认折叠；卡内为 Markdown 渲染视图，原文经复制进剪贴板。

**保存窗口 toast 收集**：插件收集保存窗口内全部 toast 逐条进流程记录（warn=save_window_toast）——data:URI 背景图保存时弹「图片保存失败」即非保存被拒但操作者可见（见 §6 data:URI 条目）。

**save-diff 算法要点**（`twoStageDiffReport`，两阶段〔导入期：源码 → 编辑器现态；保存期：现态 → 保存后〕）：

- **两级 LCS 对齐**：一级子树签名 outerHTML 锚（配上的整块跳过，防增删误判）+ 二级标签锚（同标签改动下钻对比；纯精确锚在顶层无相同子树时会整排错位成假 tagChanged）。
- **移动/包裹检测**：元素残留先本子树后**全文档**找未认领的同签名/同文本/（无文本元素）同标签节点配对下钻——微信爱把元素挪进 span/section、把嵌套列表拎出 li，直接记删除是幻影。文本不做移动检测——原地被包是常态，位置配对（#text → span）才是正确语义；真删除仍如实报。无文本元素的兜底按**属性重合度评分**（≥1 才配——裸同标签会把空壳包装配给不相干的提取节点，连环毒化出幻影属性改值）。
- **标签比较统一小写化**：被拎出 svg 的节点经 HTML 解析成大写未知元素（G/RECT），裸比较恒不等令 SVG 提取的移动识别全体失灵。
- style 属性改值走**声明级 diff**（−color:red；+margin:0——整串对比截断后不可读）。忽略纯空白文本节点；属性按名对比剥/增/改值。
- **保存金丝雀**：保存后==导入后逐字节相同 且文档含 id → 自动标注「⚠ 疑似保存未执行，本轮保存期结论作废」——真保存必剥 id 是铁律；无 id 不误报。
- **事件行统一伪代码语法**：`OP TARGET @ path [pos=…] [near=…] [html=/from=/to=]`——OP ∈ +tag/-tag/tag→/+attr/-attr/attr→/text→，路径无空格紧凑连接，pos=only/first/last/between(a,b)，near 只认节点自身直接文字（无则不写不冒充——中文散文式描述被否，伪代码终版）。

**获取源码 = 反向通道**：无视暂存/导入历史，读编辑器**现态**全部正文 HTML 到剪贴板——验证保存改写内容保真度的检验器。粘贴内容保留可反复导入；写入引擎与一键导入同一条（writeBody）。

### 3.4 封面

- 一键导入携带封面时走官方 JSAPI `mp_editor_change_cover`（picCrop_* 微信归一化坐标原样透传；缺失的比例按官方规则居中裁剪，组合图 AR≈3.35 时 `combinedCoverCrops` 智能默认补缺，已声明的坐标一律尊重不覆盖）。
- **域名护栏（纵深防御）**：仅微信图床（qpic.cn 及子域）可进 JSAPI，非微信图床链接跳过并计入 missed。
- **导入流程钉原生位**：微信保存管线对封面状态的读取按原生位做作用域查询——容器在挂栏时封面不进草稿（用户实锤「插件导入时缩到左边封面没保存上」）。一键导入 / 导入并保存全流程 `holdNativeForImport`（90s 上限防泄漏），finally 释放并直调对账收回。桥接 = panel/refs.ts 模块级晚绑定 impl（收纳机具在 createSidePanel 闭包内，面板未建时 no-op）。**2026-12-07 读微信源码核实（更正前半句的机理）**：保存载荷里的 `cdn_url` 取自**控制器模型**（控制器的 `getData` 里 `at.data.getData()`），保存前的 `flush` 是空操作——保存**并不**按 DOM 位置读封面。当时现象更可能的解释是保存抢在裁剪接口响应之前（`coverChange` 写模型发生在 `crop_multi` **响应之后**，见下「封面流程在途闸门」）——这是我的推断，没回到当时场景复验；`holdNativeForImport` 保留不动。
- **方图（1:1）预览卡**：编辑器实时状态只读镜像（crop-hook 真图 → Vue 坐标还原 → 大图近似三层降级），挂「封面和摘要」组 content_main 紧后兄弟；仅头条图文注入。与面板快照（发送时刻定格）语义不同。
- **封面真值（2026-12-07 ego 现场实证，含一次读错后的更正）**：活数据在**当前文章控制器的数据模型**里——控制器挂在文章卡片（`.js_appmsg_item`，当前篇带 `.current` 类）的 jQuery data 上（键名 `article`，须经页面自己的 jQuery 实例读，实测 1.9.1），模型即 `ctrl.data`（`get / set / getData / setData`；实测 `getData()` 是 171 键的独立对象）。⚠ `#js_side_article_list.__vue__.$data.ueditor.appmsg_data.multi_item[i]` **是初始化快照、不是活数据**——换封面后不变；第一版拿它当真值，读出来永远是旧图。封面字段**全是服务端裁好的成品 URL**：`cdn_url` = `cdn_235_1_url`（2.35 主图）、`cdn_1_1_url`（1:1 方图）、`cdn_url_back`（原图）——实测原图 1280×1809 → 951×404 / 1280×1279。`crop_list` 在模型里是对象、在快照里是 **HTML 实体编码**的 JSON 串（字面量 `&quot;`，先解码再 parse），**归一化坐标在 `crop_list_percent`**（原图尺寸 × 坐标 = 成品尺寸逐项吻合；`crop_list` 实测为 0）；手工拖过裁剪框后的坐标形态未验证。微信显示时把域名 `mmbiz.qlogo.cn` 换成 `mmbiz.qpic.cn`、路径相同——**比较图片身份比路径 id 段，不能比域名**。由 page-bridge `readEditorCoverTruth` 只读取出、随 `COVER_RESULT` 的 `truth` 返回；旧 vue-state 深搜（沿 `#js_cover_area` 找 `__vue__`、`$data` 只下钻 3 层）在真页面上零命中——接上活模型后 1:1 预览的 vue-state 层才真正生效（页面加载后不再落到「近似」，草稿里就存着服务端切好的真方图）。多图文的当前篇靠 `.current` 类定位，**未现场验证**。
- **封面流程在途闸门（根因修复，2026-12-07）**：收纳后换封面，1:1 预览刷新、微信自己的主图停在旧图。机理（读微信源码 + 现场内省实锤）：微信的 `coverChange`（裁剪成功后**写封面数据 + 刷主图 DOM 是同一个函数**）在裁剪接口 `cropimage?action=crop_multi` 的**响应之后**才跑；刷 DOM 用初始化时缓存的 `#js_appmsg_editor.find(".js_cover_preview_new")`——配置区在挂栏里就找不到，那几行静默落空（数据已写进控制器模型、左侧卡片缩略图也已是新图）。而用户点「确定」那一刻弹窗已关，对账原有的三道闸门（弹窗在场 / 静默保持 / 静默窗）全部放行，下一个 500ms 节拍就把配置区搬回侧栏——服务端裁图还在路上，必输。对策：page-bridge 钩住 crop_multi 的发出 / 到达，广播 `COVER_FLOW_EVENT`（`{phase:'start'|'end'}`；start 在 `send` 之前**同步**发出，end 在 load / error / abort / timeout 或 fetch 响应 / 失败后），隔离世界在**请求在途期间把配置区钉在原生位**——对账的第四道闸门：start 时配置区若还在挂栏立即软还原（无弹窗的封面流程：自动默认封面、外部 JSAPI 换封面）；end 归零后留 1000ms 宽限（微信的成功回调经 Promise 微任务续跑到 coverChange，就在 end 之后几毫秒）再放行对账；30s 等不到 end 强制放行防闸门泄漏。ego 实测：合成信号下钉在原生位 3.25s 不抢收、end 后 1.1s 收回；XHR / fetch / 跨域三条路 start→end 顺序正确。
- **主图收纳态补刷（`syncMainCoverFromTruth`，兜底）**：万一有流程不经过裁剪接口就调 `coverChange`，收纳态下「屏幕显示 ≠ 模型真值」时按真值把主图补对——**只补这一张图**，coverChange 里的其它 DOM 收尾它管不了，所以不能替代上面的闸门。纪律：仅收纳态介入（原生位是微信的地盘）/ 仅显示≠真值才写（比路径 id 段）/ 失步须**连续两拍**（500ms 节拍）都在才动手（防微信「先刷 DOM 后落数据」的窗口里把新图倒回旧图）/ 真值已是裁好的成品，`cover` 铺满、不套坐标。`applyConfigRail` 搬回挂栏时先拍第一拍。仅头条图文。ego 实测：失步后 1015ms 补上，与模型 URL 逐字相同。
- 清空编辑器尽力移除封面（候选控件/确认框全步埋点）。

### 3.5 配置收纳到侧边（第三颗开关，storage 键 `expubgoSideConfig`）

**机制**：`#article_setting_area` **整个容器**搬进面板正下方同宽白卡（「公众号原生配置」+ 三叶草 icon）。子块**从不离开容器**——微信渲染/弹窗的作用域查询（renderIconTips 的 getComputedStyle(null) 崩点）无论以容器还是子块为根都天然成立。容器被 Vue 整换（换文章/新建）时旧容器直接弃、新容器搬入（getElementById 文档序：原生位在编辑器列、先于侧栏挂栏，天然取到新容器）。还原 = 容器整个搬回原生父层原锚点（`configHomeParent`/`configHomeNext`，行内样式清理必须先于容器离开挂栏——选择器以挂栏为根）。

**挂栏必须定宽 px（shrink-to-fit 链）**：`#js_mp_sidemenu` 是 position:fixed + auto 宽 = shrink-to-fit，挂栏 `width:100%` 的内在尺寸贡献 = 内容的 max-content——原文链接行（无 URL 时行自身 max-content 349、有长 URL 时 ~660）会把整条 fixed 侧栏撑到 686px 盖住编辑器（布局诊断实测 差值=-151 遮挡）。**定宽 px 的内在贡献就是该像素值**，链条从此内容无关。宽度源 = 面板同款（读面板定宽 rect，退「新建内容」卡片，再退 216）。overflow-wrap:anywhere 只影响 min-content，**max-content 永不因它缩小**——靠换行治不了 shrink-to-fit 撑宽，只有定宽能断链。挂栏本体另加 `max-width:100% + overflow:hidden` 兜底。

**长内容统一限宽**（applyConfigRail 尾部三层，还原侧 restoreBlocksToNative 逐一撤回——回原生位要恢复微信 677px 卡片的 nowrap/定宽原生行为）：

1. 容器/行级 `max-width:100% + min-width:0`（flex 子项不再以 min-content〔=整条 URL 宽〕顶宽）；
2. 全子树 `white-space:normal + overflow-wrap:anywhere`（两属性可继承，一行打穿微信自带 nowrap，长 URL 任意字符可断行）；
3. 输入框按 100% 重定宽（微信定宽按 677px 卡片设计；**必须排除 checkbox/radio**——不排除会把勾选框撑成整行宽）。

**封面行双配方**：收纳位 [2.35 原生 | 1:1 预览] 等高并排（calc((100%-10px)/3.35)，上限 120 兜底——正常列宽〔≤380〕下配方 ≈101 不得咬合，曾因 90 上限咬合致两格 [102,90] 不等高）；原生位 1:1 预览放封面 DOM 下面（行 flex-direction:column）、宽 90 限高 120。判定 = 封面组 closest 挂栏。副标题（摘要）移出封面行外。挂栏内容器 padding/border 归零（还原时恢复）。

**原生位纪律（何时必须还原）**——微信的渲染/保存/封面/删除管线全部按原生位做作用域查询，渲染崩溃 iff 容器不在原生位（同场对照实锤）：

- **点击面还原**：点击侧栏（`#js_mp_sidemenu`，排除插件面板/挂栏自身）、封面选择器（COVER_RESTORE_SEL，**限定在封面组内**——`.js_imagedialog` 在工具栏同名复用）时 capture 阶段先整体还原；**默认面还原**（删除文章实锤收口）：插件自家 UI（面板/挂栏/横条）与编辑器本体（正文卡/标题/工具条）之外一律先还原（排除法——body 级弹窗/悬停菜单点击面猜不全）。
- **弹窗出现即还原守卫**（body 子树 observer + 300ms 去抖）：弹窗可见且块在挂栏 → 立即还原。批次弹窗的 onClose→onOk 是单次点击连锁驱动（Promise.then 微任务链），还原必须发生在链首之前。
- **批次弹窗 = 无头弹窗，唯一信号是 console**：批次弹窗（新建/切换，`__editor_batch_dialogs__`）`itemShowType:0` **无可视 DOM**——DOM 级探测全部失明；唯一痕迹是其 console 日志，且**先于 onOk 渲染 70-200ms**。page-bridge 的 console 包装（生产也生效）嗅探命中即广播 `BATCH_FLOW_EVENT` → 隔离世界先软还原——同步链路个位数毫秒，竞速可胜。
- **settle 信号（setHistory 日志，同嗅探）= 渲染落定铁证**：保持砍到 200ms 且 setTimeout 直调 reconcile 直接收纳；段计时入日志（「距还原起点 Xms → 200ms 后直接收纳」与「软还原结束 · 本次共」成对判读）。
- **渲染崩塌抢救为最后防线**（`rescueUnstowOnRenderError`）：RENDER_ERROR_EVENT 报错即软还原 + 6s 静默保持；抢救日志带现场探针。还原路径守卫：`configHomeEl.isConnected` 断链不还原；还原循环跳过 railHead。
- **导入流程钉原生位**：见 §3.4。
- **动作钮转调先软还原**：见 §3.6（挂栏态转调 → renderIconTips 崩 → 序列化参数脏 → 服务端 ret=200002「参数错误」；BJ-REPORT 拦截吞掉 unhandledrejection，事后抢救失明，必须事前还原）。
- **封面流程的收尾在响应之后**：`coverChange` 在 `crop_multi` 响应后才跑、刷 DOM 用缓存容器的 scoped find——对账必须等请求在途结束（「封面流程在途闸门」，见 §3.4）。教训：「弹窗关了 = 流程结束了」这个假设对**异步收尾**的流程不成立，弹窗守卫罩不到弹窗关闭之后才到的 CGI 响应。

**配置区不能套用顶栏的 C 思路（2026-10-18 实测）**：`#article_setting_area` 的原生位在**编辑器右侧列**（实测 x≈963、宽 462），不在侧栏列表里——「收纳到左边」必须跨列搬 DOM，不存在「原地只改样式」的选项。闪烁根源即软还原必须把真身搬回右侧（微信原生流程按原生位做作用域查询）。

**软还原抗闪烁 v2 = 视觉替身（2026-10-18）**：软还原时把容器 `cloneNode(true)` 留在挂栏当替身——剥掉全部 id/name/for（防与真身撞 id 干扰微信查询与我们的选择器）、输入控件 `disabled`、`pointer-events:none`（纯视觉不可交互）、根 id 复用 `RAIL_HINT_ID`（软还原态既有判据与清场逻辑不变）。真身回右侧供微信查询，弹窗/流程期间左栏视觉纹丝不动；搬回时替身随既有清场移除。**视觉一致三件套（2026-10-18 终版，dev 50ms 采样实锤）**：①**克隆必须在 restoreBlocksToNative 之前拍**——restore 会撤掉挂栏专用内联样式（封面并排/定宽/间距），后拍得到的替身是原生外观，每轮软还原都发生一次外观跳变；②**逐元素 computed style 快照**（70 项关键属性：盒模型/flex/字体/背景/边框…）写到对应克隆节点——剥 id 后微信按 id 写的样式失配，实测末块高 42px、封面块矮 13px，快照后逐块高度差全 0、像素级一致；③**锁高**：栏定高=还原前实测高 + overflow:hidden。**不做 disabled**（:disabled 会把输入框变灰、外观又不一样），仅 pointer-events:none 禁交互。**不要保留 id 换样式**：rail 在文档序上先于编辑器列，重复 id 会让 `getElementById` 命中替身（实测），微信流程会操作到死节点。dev 采样（50ms）实测：全程 rail h=658 恒定，真身/替身对调对用户不可见。
**软还原抗闪烁**：临时还原不 `rail.remove()` 整框删除重建（白卡「消失→重生」闪跳）——`unstowForNativeFlow` 只把**块**送回原生位，**框驻留**：minHeight 快照钉住原高度 + 框内灰字提示行（id `expubgo-config-rail-hint`，其存在即软还原态判据）。静默保持 1.2s（到点直调对账，提示停留 ≈1.3s 收回；批次链显式 2.5s、抢救 3s、导入钉住 90s）。还原原语 `restoreBlocksToNative`（硬关/软还原共用）。**残留去抖必须 cancel**：软还原/硬关断观察器时一律 `debouncedApplyConfig.cancel()`——断开前已排定的尾随调用会把块又搬回挂栏致二次崩。

**换文章/新建的自愈 = 「意图态/实际态」对账**（1s `reconcileConfigRail`；初版 URL appmsgid 检测 + pushState 钩子已废——都晚于渲染）：意图态 = 开关勾选，实际态 = 挂栏在不在页上。无挂栏且无弹窗且静默窗过且新区有块 → 重新收纳；挂栏在但容器断链/更换或挂栏缺块 → 弃旧块重搬（容器更换检测在搬块**之前**）。**弹窗判定必须认「可见」而非「存在」**：微信弹窗是 v-show 常驻壳，display:none 后仍被 querySelector 命中，按存在判定把对账循环永久堵死；终版 `hasOpenDialog`：`[class*="dialog" i]` 子串匹配 + `getClientRects().length > 0`（不用 offsetParent，fixed 恒 null）+ 交互叶元素排除 + 尺寸门槛（≥240×120）——子串会误命中按钮级元素（工具栏「图片」按钮 `pop-opr__button.js_imagedialog` class 含 dialog 且常年可见 → 判定恒真 → 开关拉锯）。对账中途抢收的代价实锤：onOk 渲染崩 → **微信 patch 中断成「脏补丁」，旧封面永久残留（只能 F5）**。

**设置行弹层 modal 化**（原文链接/平台推荐等 `popover_article_setting*` 族）：

- 弹层真身是 **popover 非 weui dialog**（`DIV.popover.popover_article_setting_large.pos_down_center`，500px 宽、按行原生锚点定位）——收纳态满页漂；modal 位置只依赖视口。**modalizeReadMorePanel**：目标壳（优先 `.weui-desktop-dialog__wrp`，退裸层）`position:fixed + left/top:50% + translate(-50%,-50%)`（原生盒 translate 居中，不碰 display——不干扰微信开合状态机）+ z-index 9999。微信节点只改呈现不改功能。
- **预置 modal 化**：行点击当拍直接 modal 化还隐藏着的目标（`input.js_url` 的 `.popover` 壳）——微信打开它的第一帧就是居中，零漂移；v-if 型落空走观察器。
- **即时捕获**：点击即挂 body 观察器（childList + subtree + attributes[style/class]——v-show 型开合只改 style/class），弹层一冒头当拍 modal 化；900ms 兜底末试 + 未捕获留痕。捕获链 `sweepFloatingPanels`：全页 input/textarea 向上找最近 fixed/absolute 可见祖先壳，点击前后 diff「新可见」，打分（族类名 `popover_article_setting*` > 文字特征）防误抓；与已捕获元素嵌套的壳跳过。inline 正常展开在挂栏内则不动。
- **样式锁** `engageReadMoreLock`：MutationObserver 盯壳的 style/class——微信 popover 定位器在滚动/开合时**重写 inline left/top** 把弹层拽回原生锚点，锁在 microtask 里当拍纠正回居中（下一帧绘制前完成，无视觉闪烁）；微信写 `display:none`（主动关闭）不与之争、直接释放。**弹层一关闭立即释放 modal 样式**（追踪 interval 盯不可见即 release）——样式残留会破坏下次打开；对账收口处兜底再释放一次。
- **会话制豁免**：任意设置行（`.setting-group__checkbox-item`）点击开启 `readMoreSession`，到「弹窗全关 + 捕获层不可见 + 距点击 >3s」由 reconcile 收口（硬关开关立即终止）。会话期内：弹窗守卫整体跳过（URL 编辑在收纳态功能完全正常，真崩有抢救钩子兜底）+ 弹层内点击（`.weui-desktop-dialog__wrp` / `.popover` 家族，含遮罩）不触发默认面还原。行判定必须放在插件 UI 排除判定**之前**（行在挂栏内，放后面被排除表吞掉）；inline 行无弹层可捕自然 no-op。
- 配套 dev 探针：`railReadMoreProbe`（行几何 + 行内非静态定位子元素 + 行内展开结构）+ 默认面还原触发时打印点击目标摘要 + modal 化前后坐标与 1.2s 采样追踪。

### 3.6 界面优化（新版顶栏 / 浮层 / 宽度）

设计哲学与全项目一致：**只隐藏微信自家控件，不删除不改功能**，开关关闭即完整恢复。

**侧栏定位机制（一切布局改动的地基，实测三件套）**：

- 侧栏 `#js_mp_sidemenu`（内含 `#js_side_article_list` = 面板挂载点）是 **position:fixed 悬浮层**（offsetParent=null）：原生 top:100 + 钉底 bottom:16，**高度 = 视口高 − top − 16 随 top 自动拉伸**——top 一个属性同时决定「上沿位置」和「列高」。「侧栏上方空隙」不是兄弟元素占位（wrp 子元素清单实测否决），是 fixed 层自己的原生 top 偏移。
- 自绘横条上线后侧栏 top = TOPBAR_H（元素顶贴横条底，顶缝以 padding-top 呈现）+ 避让间距（TOPBAR_GAP=10）；编辑区避让目标 = TOPBAR_H + TOPBAR_GAP，与侧栏内容起点同常量派生。**TOPBAR_H = 54（C 方案原生页头实高）**——⚠ 曾滞留旧自绘横条的 50px，C 方案（2026-10-18）漏改 4px：侧栏顶被横条压住、两列呼吸缝 10→6px（2026-11-15 用户报「侧栏高低不对」实锤修正）。**底缝与顶部同构镜像**：列体贴死视口底（bottom:0 + margin-bottom:0，压掉微信原生 bottom:-8+margin-bottom:24 净 16px），缝以 padding-bottom(TOPBAR_GAP) 呈现——滚动条轨道贯通列底；「列体上浮式底缝」不论 16px 还是 10px 都会令轨道下悬空（2026-11-16 ego 实测两轮收口）。
- **右侧编辑器避让 = area 的 padding-top**：`.weui-desktop-layout__main` 的 padding-top 由微信 JS 动态管理（sticky 收缩随滚动 30/20/0 变、带过渡动画、内联 important）。打法（applyEditorOffset）：以卡片容器 `.js_main_inner` 的**文档位**（rect.top+scrollY，滚动无关）为目标，差值折进 area 的 padding-top（inline important、≤3 轮收敛、150ms 防抖重断言）。**⚠ 载体排除史**：main 的 padding（对轰 sticky 动画 → 微任务风暴冻结整页）；area 的 margin（margin 折叠穿透无 padding 的 main 一路顶到 body）；transform（会让内部 fixed 侧栏改锚）。
- 列表内容高度内容自适应（容器拉高后卡片下方有留白；列表撑满整列是未做的下一颗旋钮）。

**新版顶栏实现三层（CSS → DOM 兜底 → observer 防复活）**：

1. CSS 注入（`#expubgo-hide-header`）：`#header` / `.edui-editor-toolbarbox` / `.editor-toolbarbox-placeholder` display:none + 容器 padding-top 归零清单——**main 顶距不碰**（微信 JS 动态管理）。
2. DOM 兜底：`hideHeaderChildren` 隐藏 `.menu-pop__wrp` 里除侧栏外全部子元素；`applySidemenuTop` 重打 top。全部 `setProperty(..., 'important')`——微信样式表带 !important 会压过普通内联。
3. MutationObserver（childList 盯 wrp + attributes 盯侧栏 style）持续补：新插子元素补隐藏 + 侧栏被整个换掉时重打 top + style 被整体重写时重断言（同值幂等不自激）。**侧栏 top 双保险**：内联 important 为主 + 样式表 `#expubgo-side-top`（ID 选择器 + important）兜底。开关关闭 = 移除 style 节点 + removeProperty + 恢复子元素 + 断 observer + 拆横条。

**顶栏整形（C 方案，2026-10-18 定稿）**：**不搬任何微信原生节点**。原生页头 `.weui-desktop-head` 本身就是 `position:fixed` 的 54px 横条（内含 logo 150 + 插入排 `.media_list_box` 957 + 账号区 `.js_header_account`），所谓「新版顶栏」= 样式整形而非重建：

- 注入样式：`#header{height:54px}`（回收 46px 空白）、`.weui-desktop-head` 白底/下边框/阴影/z-999、`.media_header_placeholder` 隐藏（让出 339px）、`.media_header_wrap` padding 收紧（**左 158px 让出 logo 列**）。**行高必须钉死**（2026-11-16 ego 逐帧采样实锤）：`.media_header_wrap` 钉 `height:54px`（border-box）+ `.weui-desktop-head` 同钉 54（原生实高 55，多 1px 渗出 `#header` 底边）——不钉时行高靠「当时最高的孩子」撑，格式模式一隐藏原生插入排（36px）就塌向剩余的动作钮组（34px），右端图标 36↔34 压弹、整行上移 1px（「顶栏切换时图标蹦跳」真身）。钉后行内容区恒 36（54−9−9），任何孩子显隐都不再牵动行高。
- 自绘件只**追加**：`#expubgo-top-bar` 容器挂进 `.media_header_wrap`（账号区之前），内含「格式」切换钮 + 格式行宿主 `#expubgo-format-host` + 三颗动作钮；`margin-left:auto` 靠右、账号区 `flex:0 0 auto` 不生长（动作钮与头像间隙 ≈8px）。
- 追加件被 Vue 重渲染摘掉时，`applyBarLayout`（600ms×10 重试 + resize + observer）幂等挂回。
- **格式模式**：只对原生插入排 `display:none!important` 显隐（不搬），UEditor `.edui-toolbar` 行搬进格式宿主（jQuery 体系安全）；文档导入 chip 搬入格式宿主、退出时送回（v-show 会写回 display，需 inline important 压制）。

**为什么不能搬（架构级结论，A/B 实锤）**：插入排是微信**插件视图**——Vue 实例创建、**事件直接绑在节点上**。原生布局下预览开/关全程 16 项无损；一旦节点被搬进自绘横条，点预览即触发 `ti.destroyPluginViews` → `Vt.releaseInstance` → `element.remove()` 销毁 `.media_list_box_inner`，**关弹窗后不重建**（15s 守望零回填，全文档 `jsInsertIcon`=0）。克隆救援死路（`cloneNode` 后事件全失效，实测点击无弹窗）。**定则：微信 Vue 管理的活控件一律原地不动、只做样式/显隐；要新增控件就"追加"，绝不"搬家"。** 页面加载时的 `appendChild of null`（updatePluginViews mount 目标丢失）同因。

**横条不可 overflow:hidden**（继承自搬运行）：账号下拉/插入排下拉向下展开会被裁；overflow-x:hidden+y:visible 组合里 visible 被折算成 auto，只能不裁。**搬原生件的隐性坑：跨域作用域样式失配**：按钮壳 `.edui-splitbutton/.edui-combox` 通用 CSS 是 `overflow:hidden`（21px 高），原生靠 toolbarbox 祖先作用域的覆盖样式放行弹层（跨域样式表扫不到）——格式条搬出行后作用域失配回落 hidden，弹层被裁成钮内小条：`display:block`、rect 完好、坐标视口内全正常但**绘制没了**（elementFromPoint 永远命不中）——**验「可见」必须 elementFromPoint，rect/display 会被假象骗过**；修法=`.edui-toolbar > *{overflow:visible!important}`。同因另两颗钉：UEditor 按钮原生不设 cursor（补 pointer）；表情面板 473px top-right 锚定窄视口右缘出屏（popupClampGuard 轮询钳回）。锚定随 resize 防抖重锚 + 挂载后 600ms×10 轮重试。

**按钮 = 转调器**：~~图片/视频/音频/链接转调文字钮~~（2026-10-17 下线——原生插入排整排搬入横条后全覆盖且带真下拉，proxyClickNative/mkTopBtn 已删）；**三颗动作钮（发表 #js_send / 预览 #js_preview / 保存为草稿 #js_submit）= 自绘图标转调**（发表=iconfont 纸飞机线框 18px、预览=feather eye 20px、保存=iconfont 软盘线框 18px、**无文字**——triggerWeixinMpSave 文案匹配免疫自点回环；**span 壳内层 button 才是事件宿主**，nativeActionBtn 优先点内层）；真钮留在 `#js_button_area` 随 `#bottom_main` 整体隐藏。**三钮统一转圈表达「正在处理」**（spinWatch 分流完成信号：预览/发表=hasOpenDialog 轮询见弹窗即恢复；保存=triggerWeixinMpSave 成败感知——toast 扫描+内容变化早退，outcome 落定后 saved 绿勾 1.2s / rejected 红叉 2.5s 且 title 带拒绝原文；6s/15s 兜底，stopSpin 幂等收口）。状态同步 observer 盯真钮（style/disabled + 子树）→ 图标隐藏/置灰（转圈期豁免——微信保存禁真钮致弧圈变灰暗的伪影）/tooltip 跟随。**点击必须先软还原**（见 §3.5 原生位纪律）。display:none 不影响 .click()；红闪（原生钮没找到）保留作静默失败信号。`triggerWeixinMpSave` 加全量按钮回退（排除插件自建 `[id^="expubgo-"]` 防自点回环——isVisible 过滤会漏掉被藏的原生保存按钮）。

**浮层隐藏开关**：隐藏编辑器浮动浮层「一键排版 / 文章设置 / 问题反馈 / 回到顶部」。文字锚点定位（`findBubbleHosts`：textContent.trim() 恰为标签的最外层元素，内联 display:none）；Vue 复活由 body 子树 observer 防御（400ms debounce）。**问题反馈是例外**：weui-desktop-online-faq 是「图标壳常驻 + hover 展开文字」，按稳定类名 `.weui-desktop-online-faq__wrp` 整根隐藏。风险边界：文字锚点会命中同文案元素，诊断带 `#0/#1` 编号据此收窄。

**编辑器可变宽度开关**（storage 键 `expubgoEditorFluid`）= 宽度定制的**唯一门**：勾选 → 滑动条解禁（范围 300–730、步进 10——**步进必须与 max−min 整除**，旧 300–650/step8 时 43.75 不整除刻度落不到 650）；关闭 → 顶栏仍开时 `applyEditorFluidLegacy`（结构修正 + 原生 768 auto 居中，防窄屏遮挡回归），都关 revertEditorFluid 全还原。生效时底部操作条 `#bottom_main` 同步 max-width 居中（fixed 元素 margin 推不动，走 left+width，且**内层 #js_button_area/.tool_bar 链一并重置**——只收窄外壳时内层仍带原生 768 锚定）。

**宽度区域居中**（`centerInPostSideZone` v2）：卡片在**除去左侧侧栏后的区间内**左右居中；侧栏收起时全宽居中。v1 纯 margin 增量失败机理：卡片 width:auto 时**右缘钉死容器右缘**（margin 与可用宽耦合），必须先显式写 width=min(maxW, 区间宽) 解耦，再按「左缘−margin-left」经验基准（实测跨 ml 稳定 ≈462）推 margin-left，写完校验偏 >1px 补偿。**宽度守卫观察器（widthGuard）**：微信自身布局 JS 会外部改写 `#editor_pannel` 内联 ml（实测 177→586）——盯 style 属性，偏离 `widthExpected` 即记现场 + 150ms 去抖重打。

**开关状态持久化**：storage 键 `expubgoHideHeader` / `expubgoHideBubbles` / `expubgoSideConfig` / `expubgoEditorFluid`，页面刷新自动恢复勾选并直接生效。

**布局诊断（btnDiag，改布局前后必点）**：header/toolbar/侧栏/wrp/编辑器/`#title` 几何 + sidemenu 定位三件套 + 高度机制 + wrp 子元素清单 + 侧栏父链 + 挂栏行明细 + 收纳追踪日志环形缓冲 + window 错误。**坑：页面上 `.ProseMirror` 有多个（正文 + 摘要迷你款），按高度排序取最高才是正文**。

### 3.7 dev 日志体系

- `logRail` 环形缓冲（诊断按钮打出）同时经 `logDebug` 直达 console（`[ExPubPlugin-Dev][时间][rail]`）；window error/unhandledrejection 实时直达。`logDebug` 内部 `if (!import.meta.env.DEV) return`，Vite 构建期静态替换，**生产构建整段消除零残留**。
- dev 下 console 自动看全流程叙事：observer 触发 / 搬 N 块 / 块清单 / 容器更换弃旧块 / 原生流程前还原 / 对账决策。
- dev 按钮（面板头部胶囊行最右，仅 dev 构建显示）：「复制全部 console / 清空」——双源采集（page-bridge 主世界 console 包装 `CONSOLE_TAP_EVENT` 转发微信日志 + 隔离世界包装插件日志），行前缀 `[页.*]`/`[插.*]` 同格式时间戳交叉对时。

## 4 ExPubGo 搭配通道

`entrypoints/expubgo.content.ts`（document_start）三件事：

1. 先于一切子资源注入 `<meta name="referrer" content="no-referrer">`（ExPubGo 页面 index.html 零 referrer 声明——定则：DNR 的 set 盖不过页面自带 Referer，防盗链插件全责；页面自带 meta 则尊重不覆盖）。
2. 监听 `expub-plugin-inject` postMessage，写 storage 后回执 ack。
3. 监听 `expub-plugin-hello` 探测（回 hello-ack 带 `protocolVersion`/`extVersion`，与数据通道解耦）。

matches = localhost/127.0.0.1（`*://`）+ 自有域名（`guohub.top` / `*.guohub.top`）+ 四大托管平台（`*.github.io` / `*.pages.dev` / `*.vercel.app` / `*.netlify.app`）+ `file:///*`。**ExPubGo 侧 matches 必须 `allFrames: true`**——网络文章/fkg 渲染在跨域 iframe（独立文档），顶层注入管不到。

**新增部署域名要同时改三处**：entrypoint 的 matches、wxt.config 的 host_permissions、`INITIATOR_ALLOWLIST`（GH Pages 漏 matches 致探测恒失败的旧坑）；match pattern 无结尾通配（`guohub8080.github.*` 非法）。

## 5 微信图床防盗链（DNR）

### 5.1 原理

mmbiz.qpic.cn / mmbiz.qlogo.cn 按 **Referer 白名单**放行——Referer 为微信自家域或**空 Referer** → 200 + 真图；**非空且不在白名单**（如 `http://localhost:6768`）→ **200 + 140×140 JPEG 占位图**（不是 403——三姿势 curl 实测；因此资源报告/Network 的 200 状态无法区分拒绝与否，要看 Content-Type/尺寸）。**缓存尸体坑**：占位图响应会被浏览器正常缓存——Referer 链路修好后旧占位图仍从缓存直出，必须清一次「缓存的图片和文件」才见真章。

### 5.2 方案谱系与本插件定位

1. 页面加 no-referrer meta——民间偏方；本项目否决：定则是页面零配置、防盗链插件全责，且依赖「空放行」这一不受承诺的行为。
2. 第三方图片代理——依赖第三方、URL 外泄，否决。
3. 服务端代理/转存——要基础设施，违背「助力不另起炉灶」。
4. ModHeader 类扩展——浏览器层手动改写请求头，与本插件完全同层；痛点：手动配置、容易忘关、换机不可复制、无生效自证。
5. **本插件 = 自动化·收敛版 ModHeader**：同是 DNR `modifyHeaders(set Referer)`，四重收敛——仅 mmbiz 两域、仅 image/xmlhttprequest/other 三类资源、initiator 白名单只放自发页面、会话级规则 + 注册后回读自证（SW console 一行定案）。另有实测行为补丁：**页面自带的 Referer 盖不过 DNR set**，由 expubgo.content.ts 以 allFrames 在 document_start 逐帧注入 no-referrer，先把请求整理成「无 Referer」状态，DNR 再 set 合法值。

### 5.3 开发注意点（全部实测）

1. **DNR modifyHeaders 的 Referer 铁律**：`set` 仅在请求本身无 Referer 时生效；`set` 与 `remove` 都改写不了页面/SW 自带的 Referer。正确形状是 `action.requestHeaders: [{ header, operation: 'set', value }]`——没有 `setRequestHeaders`，写错规则从未注册（`getSessionRules()` 恒空）。Referer 是特权头，要求 host_permissions **同时覆盖 initiator 和目标 URL 且按 scheme**，缺一边静默忽略。
2. **「必须早于子资源」的注入三层保障不可拆**：manifest 静态注册（生产构建）→ `public/no-referrer.js` 持久注册（persistAcrossSessions，SW 死活无关）→ `webNavigation.onCommitted` 保险丝。WXT dev 动态注册在重 profile 里会输给页面导航（SW 冷启动慢于首次导航），不能作为唯一时机保障。
3. **MV3 SW 空闲约 30 秒休眠**——时机敏感逻辑自问「SW 没醒时还成立吗」；冷启动期间 webNavigation 事件会丢。
4. `onRuleMatchedDebug` 需要 `declarativeNetRequestFeedback` 权限——缺了它事件不存在且无报错，埋点静默失效。
5. **对照实验两坑**：无痕窗口默认不加载任何扩展（测不了扩展冲突）；Edge/Chromium 拒绝在默认 profile 上开 `--remote-debugging-port`（要 `cp -a` 整个 profile 到 /tmp 再挂）。
6. **「干净实例正常」的结论必须验到故障发生的具体层**（本案是 iframe）——只看顶层帧曾误判凶手。
7. **埋点读法**：SW 控制台看「规则已注册并回读验证」与「DNR 命中」（2s 节流）；页面 console 搜 `[expubgo-diag]` 看帧信息、mmbiz 资源报告、`↻` 自愈结果。

### 5.4 排障档案：新实例对照法（裂图案）

环境差异类问题（同代码不同浏览器/profile 表现不同）优先用「**新实例对照法**」二分，比 console 埋点快一个量级——`Microsoft Edge --user-data-dir=/tmp/xxx --load-extension=.output/chrome-mv3 --disable-extensions-except=… --remote-debugging-port=9222 <页面URL>` 起干净实例，CDP（`/json/list` + WebSocket + `Network.requestWillBeSent`）直接看每个请求真实发出的 Referer。本案排除链：服务器（curl）→ 扩展代码（生产构建正常）→ 构建产物（dev 构建也正常）→ 其他扩展（全关仍坏）→ 缓存/GPU（清了仍坏）→ 节能特性（关了仍坏）→ **终审：响应 `200 text/html 2042B`（Vite SPA 兜底页）+ initiator=other + 带本源 Referer——凶手是 fkg-wechat 退役后残留的僵尸 Service Worker（`localhost:6790/sw-mmbiz.js`），把 mmbiz 请求转发给已注释掉的路由、拿回 index.html 当图片**。修法：F12 → Application → Service Workers → 取消注册。教训：① SW 是 per-profile 持久存在，清缓存/关扩展碰不到；② 源项目退役 SW 方案必须考虑存量浏览器僵尸；③ `200 + text/html + initiator other` 是 SW 劫持三联指纹。本案顺手加固（全部保留）：no-referrer 持久注册、webNavigation 保险丝、DNR 命中埋点、图片失败自愈。

参考：[SegmentFault](https://segmentfault.com/a/1190000019425093)、[CSDN 防盗链](https://blog.csdn.net/dx_shendu/article/details/105816216)、[掘金 ReferrerPolicy](https://juejin.cn/post/7360499370012655679)、[CSDN ModHeader](https://blog.csdn.net/weixin_30328063/article/details/95924248)。

## 6 微信编辑器清洗实测档案（「导入并 diff」两轮载荷实测）

**导入期**（set_content 输入管线）：

- `<style>` 整块剥；外部 class 剥（微信自家 class 如 `list-paddingleft-1` 反而被加上）；注释剥。
- **所有裸文本节点被包裹**（行内→span、块级容器→section——导入后字符数翻倍的主因）；PM 给空行内节点盖 `leaf=""` 章。
- 语义标签（h2/blockquote/hr/ul/table/pre/code/font/svg/自定义标签）**全部存活**只包内容；HTML5 稀有标签全员存活（mark/small/sub/sup/kbd/q/cite/abbr/time/ruby/rt/meter/progress 只包 span，title/datetime 属性也不剥）。
- 锚点链接 `<a>` 拆成 span 保字、白名单链接也可能被拆；`<a>` 加六件套（normal_text_link/target=_blank/style=""/textvalue=""/linktype=text/data-linktype=2）。
- `td width` → `data-colwidth`；`dir="rtl"` → `auto`；hr 被加边框 style；img 被包进 span；`onclick` 剥而 `javascript:void(0)` href 存活。
- **`data-*` / `title` / `aria-*` / `role` / `tabindex` 全程存活**（微信自家内容大量用 data-*——「导入期剥 data-*」的旧推断已被 diff 属性剥离=0 修正）。
- `<details>/<summary>` 存活；`<iframe>` 拆 span 保字；span 里的 div 降级成 span（块转行内）+ 相邻文字合并；未闭合 p 链被重排；六层嵌套 section 原样存活。
- `white-space:pre` → `pre-wrap` 改值；style 仅重排格式（声明等价，diff 计为脚注不进明细）。
- img data:URI 的 `src` → `data-src`（懒加载约定）+ class rich_pages wxw-img。
- 微信导入会在内容根 section 后**追加一个空 p**——diff 报告里反复出现的 body>p[1] 即此，非内容逃逸。

**SVG 专项**：

- svg 本体存活，text 裸文本全包 `<tspan leaf="">`；`<foreignObject>` 内 div → p 降级；包 rect 的 `<a href>` 拆壳保 rect；`xmlns:xlink` 剥（xlink:href 图片链接连带失效）；class 剥。
- **svg 内 `<style>` 被提取为 `<section cdata_tag="style" cdata_data="URL编码CSS">`——微信有 SVG-CSS 的 cdata 走私管线**（公众号 SVG 交互教程的底层机制），同时动画 class 被剥致引用失效，尾部多出 `<p style="display:none"><mp-style-type data-value="3">` 内部标记。
- **几何属性数值化劣化**：rect/svg 的几何属性按数字解析，非数值形式劣化为字面量 `NaN`（微信自己 serializeState 时抛 `Expected length, "NaN"`），被掏空的属性劣化为 `""`。**约束：SVG 几何属性必须写纯数字**。
- 保存期：**id 全剥（含 defs 内部）**——use/clipPath/mask/filter/pattern/mpath/begin 链全部断根；**SMIL 动画白名单**：非白名单 attributeName（如 rx）被强制改写为 opacity 动画；几何/渐变/滤镜定义原样。

**保存期**：

- `id` 剥、非白名单外链 `<a>` 整支删除保文字、img 加 `data-ratio`/`data-w` 元数据。
- **样式声明出门严**（「进门宽出门严」）：剥 `position:absolute`（top/left/z-index 残留成孤儿声明）、`filter`、`calc()`——而负 margin/float/渐变/box-shadow/transform/`!important`/`display:none`/`visibility:hidden`/`opacity:0`/vw/em/`var()` 全部存活。
- **data:URI 背景图**：保存时被当作需迁移图床的图片资产，无法处理 → 弹「图片保存失败」→ 宿主元素被换成 section、style 全清。不是保存被拒，但反复保存反复弹——**主动规避的写法**。

**导入门禁**：`mp.weixin.qq.com` 裸域链接（非图文消息 URL）**整包拒绝**（「请勿插入mp.weixin.qq.com域名下的非图文消息链接」——反伪造，二分实测；`powered-by`/`data-tools` 无罪且全程存活）。链接光谱：外站链接导入过、保存期拆链保字；`javascript:void(0)` 全程存活；mp 裸域硬拒。writeBody 的 DOM+代码锁回退会绕过此门禁（既有设计）。

**推论**：①「微信剥 style」导入第一刻即成立，行内 HTML 是全程硬前提；② 保存期温和，改写大头在导入门口；③ 两级清洗的完整观察由「导入并 diff」承担。

## 7 排障方法论

- **WXT dev 重载扩展不重注入已开页面**——watcher 重编 ≠ 页面在跑新构建，**必须 F5**。判断新旧构建的记号：console 里 `createSidePanel.ts:NNN` 之类 panel/ 子文件行号、新增诊断行是否存在；Preserve log 时旧条目残留，认页面加载时间戳（`[mp editor waterfalls timing] start` 那行）。
- **dev watcher 会假死**（进程活着但不再构建，连续多轮测试跑旧包「什么都没变」）——验证：`.output/chrome-mv3-dev/content-scripts/weixin-mp.js` 的 mtime 和 panel/ 文件行号是否随提交变化；死了 kill 重起 `pnpm dev`。
- **双实例叠加（2026-10-17 实锤，比假死更阴）**：watcher 的「reload 扩展」指令发出时 SW 恰在休眠 → 扩展没重载、MV3 动态注册不清空 → 新一轮注册叠加，**同一页面新旧两份 content script 同时注入**。症状：产物/源码全是新的，但页面行为停在旧版（如样式块缺新规则）；机制是幂等屏障——旧实例先建了旧版 `#expubgo-bar-native-style` 等幂等资源，新实例的 ensure 看到「已存在」直接 return，**新代码永不生效**，旧代码继续弹旧横幅。touch 入口、kill 重起 watcher 都救不了（注册在浏览器侧）；唯一解法：`edge://extensions` 手动点一次扩展「重新加载」清空全部动态注册，再 F5 页面。
- **布局改动先量再改，不推演**：侧栏空隙先后被误判为「容器 padding」→「兄弟元素占位」，最后定位三件套（position=fixed）一锤定音。微信改版/分辨率/缩放变了，先点布局诊断再动手。
- 同页对照测量：开关 ON/OFF 各点一次诊断即得原生 vs 优化对照，无需二次刷新。
- **rect.top 全是视口坐标——跨会话对比数字先确认滚动状态**；要跨滚动状态比，用两元素的差值（同帧同滚、差值不变）。
- **CSS 规则战位次**：stylesheet !important > 内联非 important，但 **inline !important 赢一切**——微信 JS 用 setProperty(x,'important') 写内联时，我们任何样式表规则都死。反制：inline important 同位写 + 盯 style 属性重断言。**边界**：对手的属性若带过渡动画，读数永远在漂，「写入→observer→再量→再写」会汇成微任务风暴冻结页面——别对轰，换一个对手不写的属性一次写赢。
- **侧栏 fixed 是微信原生架构，flex 化不可行**（两轮实测塌方后撤销）：编辑器壳是「宽度全靠父级」的块，flex 化整链缩 0 堆叠。**定则：侧栏保持原生 fixed（我们只改 top 数值），窄屏问题交给编辑器卡片流式化**（`#editor_pannel`/`#appmsg_content` inline `width:auto + max-width:768 + min-width:0 + margin auto`——applyEditorFluid）。

## 8 编码与流程约定

- **提交纪律**：每次会话结束前**自动 git commit**，无需用户点名；提交前**不必**先跑 lint / `pnpm compile`——快速提交优先，需要 lint 或类型检查时用户会明确说。AGENTS.md 自身的更新照常入库；跨仓库的改动（ExPubGo 主项目等）同样适用。**绝对禁止 push 远程**（除非用户明确要求）。
- **版本号纪律**：开发期**不 bump 版本号**；只在发版（`pnpm pack-zip` 前）或用户明确要求时才改。开发验证走 `pnpm dev`，不要每次跑 `pnpm build`。
- **注释一律用中文**，详细标注；文件头注释写明职责 + 实测结论/坑——这是本项目的主要文档，保持这个结构。
- **类型与空值判断统一用 [es-toolkit](https://es-toolkit.slash.me/)，禁止 lodash**（对齐 ExPubGo 项目规范）：
  - isXxx 谓词统一从 `es-toolkit/predicate` 导入；仅 predicate 没有的才用 `/compat`（defaultTo/isArray/isEmpty/isInteger/isObject 等）；`delay`/`debounce`/`throttle` 从包根导入。
  - **禁止手写运行时类型判断**（`typeof xx === 'function'` 之类换 isFunction；类型层 `ReturnType<typeof setTimeout>` 不受限）。一个文件多类入口时分两行写。
  - 空值默认 `defaultTo(x, fallback)`，**禁止 `??`**；非空判断用 `isNotNil`（类型守卫）；主动赋空值用 `void 0`。
- **路径别名**：`@lib/...` → `lib/`（wxt.config.ts 的 vite.resolve.alias）；`@/` 是 WXT 内置 srcDir 别名；禁止超过两层的相对路径。
- 侧栏面板**全内联样式自绘**，不复用微信任何 class；主色微信绿 `#07c160`（面板激活 tab 用 blue800 #1565C0）。
- **内部标识符命名前缀 `expubgo-`（遗留，待终裁）**：桥接事件（`expubgo-mp-invoke` / `expubgo-mp-result`）、日志前缀（`[expubgo-helper]` / `[expubgo-import]` / `[expubgo-clear]` 等）、面板 DOM id（`expubgo-side-panel`）、存储键——不要用 `expub-` 前缀。**外部协议消息名是例外：由 `@guohub8080/expub-tool/protocol` 提供（`expub-plugin-*`，v4），插件只 re-export，不手写。** 2026-10-27 命名法定为「仅 expub-plugin / ExPubPlugin 两个拼写」后，`expubgo-` 严格说属「其他」——但改名涉及 storage 键迁移（不迁移即丢用户存量设置）与新前缀形式待定（`expub-plugin-` 与外部协议消息家族撞形），**终裁前维持现状不动**。
- **命名法与品牌（2026-10-27 用户定则）**：全项目**只允许两个拼写**——`expub-plugin`（kebab：Git 仓库名、本地文件夹名、package.json name、商店 zip 名，与远程仓 github.com/guohub8080/expub-plugin 一致）与 `ExPubPlugin`（驼峰：品牌展示面——locales 的 extensionName、console 用户可见前缀 `[ExPubPlugin]` / `[ExPubPlugin-Dev]`、README/文档自称、UI 文案自称），两者视为同名，**其他拼写一律不允许**。**外部协议消息名以 tool 的 `expub-plugin-*` 为准**（两边同步版本）；文中的「ExPubGo」指 ExPubGo 产品本身（插件可搭配的对象），不参与本命名法。商店素材 dev/store-assets 里的旧名截图未重渲，下次重制素材时一并更新。
- **微信侧模块命名（2026-10-28 用户定则）**：微信侧模块/目录/入口文件不用 `wechat`，一律 `weixin-mp`（对齐平台自指 mp.weixin.qq.com 与官方拼写 Weixin）。**物理迁移已完成（2026-10-29 收尾）**：2026-10-28 无 shell 会话先做桶过渡（新真身 `weixin-mp.content.ts` + 旧入口覆写为死占位 + `lib/weixin-mp/` 转发桶，真实实现暂留 `lib/wechat/`）；2026-10-29 有 shell 会话按清单收尾——`git rm` 死占位、删各桶、`git mv lib/wechat/` 的 editor/cover/save-diff/panel 到 `lib/weixin-mp/`、迁入文件内部 `@lib/wechat/` 引用清零（含 messages/expubgo/page-bridge 文件头注释里的旧入口名）、`pnpm compile` 全绿、AGENTS.md 残留字样替换、单次原子 commit——`wechat.content.ts → weixin-mp.content.ts` 由 git 按内容相似度判 rename，历史可追。各文件头「自原 wechat.content.ts 拆出（2026-10-12）」类**历史溯源注释有意保留**（带「原」字标明）。代码内标识符已终裁（2026-10-29）：含 Wechat/WeChat 且语义指微信公众号的一律改 **WeixinMp**（camelCase 形态的 weixin-mp）——全仓实清点仅 `triggerWechatSave` 一个，已改 `triggerWeixinMpSave`；英文注释/商店文案里指 WeChat **平台本身**的散文引用（README 与 _locales/en 的 "WeChat editor" 等）不改，`fkg-wechat`（ExPubGo 侧项目名）亦不在此列。
- DOM 锚点全是微信页面内部结构（类名/id），微信改版即失效——改选择器优先在真实页面用 CDP 验证。
