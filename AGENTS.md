# AGENTS.md — ExPubGo微信助手（Chrome 扩展）

## 项目定位

Chrome/Edge Manifest V3 扩展，把 expubgo（本地发布工具）的文章一键送进微信公众号编辑器（mp.weixin.qq.com）。基于 [WXT](https://wxt.dev)（Vite 系扩展框架）+ TypeScript：`pnpm dev` 热重载开发、`pnpm build` 编译到 `.output/chrome-mv3`、`pnpm pack-zip` 出商店包、`pnpm compile` 类型检查。产物是纯标准 MV3 目录，无运行时依赖。

**数据流**：expubgo 页面 `postMessage` → `entrypoints/expubgo.content.ts` 写入 `chrome.storage.local.pendingInject` →（`storage.onChanged` 实时联动）→ `entrypoints/wechat.content.ts` 侧栏面板「一键导入」填充 标题/摘要/正文。

**设计哲学：助力微信编辑器，不另起炉灶。** 一切写操作优先走微信自己的官方管线——正文/封面用 JSAPI（`set_content`/`change_cover`）而不是绕开编辑器重建；对页面内部状态（Vue 探测、crop_multi 捕获）**只读不写**，因为键位/结构未经实证、裸赋值 Vue 2 也不认，盲写 = 与平台开战；平台没有的能力（如「移除封面」——官方只支持换图/裁剪）就**如实告知用户**并说明无害理由（下次导入即覆盖），绝不黑进内部状态硬造。正文「代码锁」攻防是 JSAPI 不可用时被逼出来的唯一例外，不是可推广的模式——新功能设计时先问：微信自己的管线有没有出口？

## 文件与职责

| 文件 | 职责 |
|---|---|
| `wxt.config.ts` | WXT 配置，manifest 全量字段都在这（`defineManifest`）：i18n（`__MSG_extensionName__`/`__MSG_extensionDescription__` + `default_locale: "zh_CN"`——Edge/CWS 商店从 `_locales` 识别 listing 语言；`_locales` 存在则 `default_locale` 必填，缺失整个扩展加载失败）、`minimum_chrome_version: 111`（`world: "MAIN"` 需要）、permissions、host_permissions 全量 `*://` 通配 scheme（杜绝 http/https 盲区——mmbiz 那次只写 https 导致 http 图链防盗链未绕过）；版本号在 `package.json` 和这里的 `manifest.version` 两处，发版同步改 |
| `entrypoints/background.ts` | service worker（`defineBackground`），注册 declarativeNetRequest 会话规则给 mmbiz.qpic.cn / mmbiz.qlogo.cn 图片补 `Referer: https://mp.weixin.qq.com/` 绕防盗链；完整透明性说明在此文件头注释。**三个踩过的坑**（详细现场见 lib/referer-rules.ts 注释）：① modifyHeaders 的正确形状是 `action.requestHeaders: [{ header, operation: 'set', value }]`——没有 `setRequestHeaders`，写错规则从未注册（`getSessionRules()` 恒空）；② Referer 是特权头，要求 host_permissions **同时覆盖 initiator 和目标 URL 且按 scheme**，缺一边静默忽略；③ 新增部署域名要**同时**改三处：entrypoint 的 matches、wxt.config 的 host_permissions、`INITIATOR_ALLOWLIST`——0.3.4 的坑：GH Pages 漏了 matches 导致探测恒失败；match pattern 无结尾通配（`guohub8080.github.*` 非法，要写 `*.github.io`） |
| `lib/referer-rules.ts` | DNR 规则数据单一事实源：`INITIATOR_ALLOWLIST`（本地 + guohub.top 全域 + 四大托管平台全域，给别的站开白名单往这加）+ `REFERER_RULES`（含全部坑的注释） |
| `lib/messages.ts` | 消息协议单一事实源：expubgo shell 的 postMessage 协议（v3：v2 + 可选 `cover` 载荷——`{oriImgUrl, picCrop_235_1?, picCrop_1_1?}`，键名与 mp_editor_change_cover 参数一一对应原样透传，**外部协议**，expubgo 项目同源实现，改字段名/类型要两边同步并 bump protocolVersion）+ 主世界桥接 CustomEvent 协议（`expubgo-mp-invoke`/`expubgo-mp-result`，内部）+ 方形封面探测协议（第 3 节）+ `PendingInject` 等共享类型 |
| `entrypoints/expubgo.content.ts` | expubgo 侧转发器（`defineContentScript`）：监听 `expubgo-plugin-inject` postMessage，写 storage 后回执 ack；另监听 `expubgo-plugin-hello` 探测（回 `hello-ack` 带 `protocolVersion`/`extVersion`，与数据通道解耦）；matches = localhost/127.0.0.1（`*://`）+ 四大托管平台 + `file:///*`（需手动开「允许访问文件网址」） |
| `entrypoints/page-bridge.content.ts` | 主世界桥接层（`world: "MAIN"`、`document_start`）：唯一能直接访问 `window.__MP_Editor_JSAPI__`（微信编辑器内部 JSAPI）的扩展代码；apiName 白名单（get_isready / get_content / set_content / change_cover），与隔离世界经 CustomEvent 通信（detail 为 JSON 字符串）；另承载方形封面探测通道（hook fetch/XHR 捕获 `cropimage?action=crop_multi` 响应 + 沿 `#js_cover_area` 只读遍历 `__vue__` 状态，协议见 lib/messages.ts 第 3 节）；主世界脚本没有扩展 API |
| `entrypoints/wechat.content.ts` | 微信编辑器侧全部逻辑（隔离世界、`document_idle`）：侧栏面板（内嵌 `#js_side_article_list`）+ 正文写入双路线（JSAPI 优先 / DOM+代码锁回退）+ 保存钩子 + 方形封面（1:1）只读预览卡（挂在「封面和摘要」组 `content_main` 之后整行——塞在 `content_main` 内部会被 flex 挤成一行；crop-hook 真图 → Vue 坐标还原 → 居中近似三层降级，徽标颜色标可信度） |
| `public/` | 原样拷贝进产物根：`_locales/`（zh_CN/en 文案，商店语言识别源）+ `icons/`（16/32/48/128 PNG，manifest 引用） |
| `dev/` | 开发工具，不打包：`icon.svg` 矢量源、`render-icon.html` 图标栅格化（输出到 `public/icons/`）、`store-assets/` 商店上架素材（见其目录内 README） |

## 开发与验证

仓库结构（WXT 布局）：`entrypoints/` = 四个入口（background.ts + 三个 `*.content.ts`）；`lib/` = 共享模块（`@/lib/...` 别名引用，WXT 内置 `@` → 源码根）；`public/` = 原样拷贝（`_locales/`、`icons/`）；`dev/` = 开发工具（icon.svg 矢量源 + render-icon.html 图标栅格化 + store-assets/ 商店上架素材（见其目录内 README；promo-tile 为手工维护勿重渲），均不打包）；`.output/` = 构建产物（已 gitignore：`chrome-mv3` 生产、`chrome-mv3-dev` 开发、`expubgo-browser-plugin-<版本>-chrome.zip` 商店包）。验证方式：

1. `pnpm install` → `pnpm build` → `chrome://extensions` 开发者模式「加载已解压」选 **`.output/chrome-mv3`**（不是仓库根！根目录已无 manifest）。
2. 开发用 `pnpm dev`：把 **`.output/chrome-mv3-dev`** 加载为已解压扩展（一次），之后保存代码 → 自动增量重编 + 重载扩展；已打开页面的 content script 仍需页面刷新（扩展重载不重注入旧页面，旧实例靠 `browser.runtime?.id` 自检并提示刷新）。
3. 联调两端：本地起 expubgo（localhost）点「发送至插件」，再开微信编辑器页面看面板。
4. 商店 zip：`pnpm pack-zip` → `.output/expubgo-browser-plugin-<版本>-chrome.zip`。版本号两处同步：`package.json` 与 `wxt.config.ts` 的 `manifest.version`。
5. 重出图标：改 `dev/icon.svg` 后，用 `dev/render-icon.html` 文件头注释里的 headless Chrome 命令把 16/32/48/128 各渲染回 **`public/icons/`**。
6. file:// 单页 HTML 触发插件的前提：`chrome://extensions` → 扩展详情 → 打开「**允许访问文件网址**」——默认关闭，不开则 file:// 页面**静默不注入**（无任何报错）。file 协议下 origin 可能序列化为 `file://` 或 `null`，`isSelfMessage` 两种都放行（见 expubgo.content.ts）。

**WXT 踩过的坑**：① 入口按**文件名**识别类型——content script 必须叫 `content.ts` 或 `<name>.content.ts`（如 `wechat.content.ts`），起别的名（如 `content-wechat.js`）会被当未知入口**照样打包但不进 manifest**（`content_scripts` 段缺失、注入静默失效）；② 入口文件的 options 提取在构建期执行，**顶层副作用 import 页面脚本会在 Node 里炸**（`window is not defined`），逻辑必须包进 `main()`；③ Chrome 137+ 正式版忽略 `--load-extension` 命令行（自动化验证用 Edge 或手动加载已解压）；④ 入口里 `defineContentScript`/`defineBackground` 是 WXT 自动注入的全局，无需 import。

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

## 编码约定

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
