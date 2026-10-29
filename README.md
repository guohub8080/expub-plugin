# ExPubPlugin

Chrome / Edge 浏览器扩展（Manifest V3）：**微信公众号编辑器增强工具**——手动导入 HTML 源码并自动保存、修复微信图床防盗链、编辑器界面与宽度优化、DevTools 里烘焙 CSS。搭配 [ExPubGo](https://guohub8080.github.io/expubgo/) 本地发布工具使用体验更佳：文章页一键发送，编辑器侧一键导入。

## 功能

- **手动导入源码**：面板切到「手动导入」tab 展开折叠区，粘贴任意来源的 HTML 写入正文（整份 HTML 文件自动取 `<body>`），不经暂存——CSS 烘焙产物、另存文件即贴即用；**导入并保存**一键全流程：写入 → 自动调「保存为草稿」→ 必产出两阶段改写报告（导入期〔源码 → 编辑器现态〕+ 保存期〔现态 → 保存后〕），报告在「Diff日志」折叠区查看、同时进剪贴板
- **图片预览修复**：微信图床（mmbiz.qpic.cn / mmbiz.qlogo.cn）有防盗链，扩展通过会话级规则为图片请求补上编辑器自身的 Referer，导入后图片即刻可见
- **界面优化**：「界面优化」tab 三开关——新版顶栏（图标钮转调微信原生功能）、隐藏浮动面板、编辑器配置收纳到侧边；编辑器可变宽度滑条自由调整版心
- **双路线写入**：优先调用编辑器内容接口，接口不可用时自动回退 DOM 写入并在保存前校验
- **CSS 烘焙**：DevTools 面板把任意网页元素的计算样式定格为可移植的行内 HTML / 规则 CSS
- **搭配 ExPubGo**（可选）：在 ExPubGo 文章页点击「发送至插件」，再到公众号编辑器侧边的 ExPubPlugin 面板点「一键导入」，标题 / 摘要 / 正文 / 封面一次到位；文章只存本机，可重复导入，「取消暂存」一键清除

## 安装

### 方式一：商店安装（推荐）

Edge：<https://microsoftedge.microsoft.com/addons/detail/nbpemcmeidndafddcdoajmdegjaemdef>（或搜索「ExPubGo助手」）

### 方式二：开发者模式加载

1. 安装依赖并构建：`pnpm install && pnpm build`
2. 打开 `chrome://extensions`（Edge 为 `edge://extensions`），开启「开发者模式」
3. 「加载已解压」选择 **`.output/chrome-mv3`** 目录
4. 改代码后重新 `pnpm build` 并在扩展页点「重新加载」；开发期建议直接用 `pnpm dev`（见下），免去这两步

### 方式三：GitHub Release ZIP

打开 <https://github.com/guohub8080/expub-plugin/releases> 下载最新 `expub-plugin-<版本>.zip`，解压后在扩展页「加载已解压」选择解压目录。Release 只挂 ZIP，免登录下载。

## 使用

**独立使用**：打开公众号图文编辑器（mp.weixin.qq.com），页面右侧出现 ExPubPlugin 面板——「手动导入」粘贴 HTML 点「导入并保存」，或到「界面优化」调整编辑器界面与宽度。

**搭配 ExPubGo**：

1. 在 ExPubGo 打开文章，右侧操作面板点击「发送至插件」（按钮会自动检测扩展是否已安装）
2. 打开公众号图文编辑器，ExPubPlugin 面板「草稿箱」出现暂存文章
3. 点击「一键导入」完成填写

支持从这些页面发送：`localhost` / `127.0.0.1`（http+https）、`*.github.io` / `*.pages.dev` / `*.vercel.app` / `*.netlify.app`（托管平台的任意部署）、本地导出的单页 HTML（`file://`，需在扩展详情中开启「允许访问文件网址」）。

## 工作原理

```
ExPubGo 页面 postMessage ──► expubgo.content.ts ──► chrome.storage.local.pendingInject
                                                          │ storage.onChanged 实时联动
微信公众号编辑器 ◄── weixin-mp.content.ts 侧栏面板「一键导入」┘
```

- 探测与数据通道解耦：页面通过 `expub-plugin-hello` 探测扩展（回执携带协议版本与扩展版本），文章数据走 `expub-plugin-inject`
- 微信侧正文写入优先走编辑器 JSAPI（`page-bridge.content.ts` 主世界桥接），不可用时回退 DOM 直写 + 代码锁
- 图片防盗链由 background service worker 注册 `declarativeNetRequest` **会话规则**处理：仅对两个微信图床域名的图片请求生效、仅限白名单发起页，不拦截、不重定向、不读取任何请求内容

## 隐私

本扩展**不收集任何用户数据**：文章内容仅在本机 `chrome.storage.local` 中转，不上传、不同步、无统计、无广告、无远程代码。

## 开发

基于 [WXT](https://wxt.dev)（Vite 系浏览器扩展框架）+ TypeScript：

```
├── wxt.config.ts          # WXT 配置（manifest 全量字段：i18n、host_permissions 全 *:// 通配）
├── package.json           # scripts：dev / build / pack-zip / compile
├── entrypoints/           # 入口：background.ts + expubgo/page-bridge/weixin-mp 三个 *.content.ts + devtools/bake-pane 两个 DevTools 页
├── lib/                   # 共享模块：messages.ts（消息协议类型）、referer-rules.ts（DNR 规则）、weixin-mp/（微信侧实现）
├── public/                # 原样拷贝进产物：_locales/（zh_CN/en）+ icons/
├── dev/                   # 开发工具：icon.svg 矢量源、render-icon.html 图标渲染、store-assets/ 商店素材
└── .output/               # 构建产物（已 gitignore）
```

```bash
pnpm install               # 首次
pnpm dev                   # 开发模式：把 .output/chrome-mv3-dev 加载为已解压扩展，之后保存代码即自动重载
pnpm build                 # 编译到 .output/chrome-mv3
pnpm pack-zip              # 编译 + 打商店 zip（.output/expub-plugin-<版本>-chrome.zip）
pnpm compile               # 仅类型检查（tsc --noEmit）
```

## 发布（GitHub Releases）

1. 同步 `package.json` 的 `version` 与 `wxt.config.ts` 的 `manifest.version`
2. commit 后打 tag 并推送（人工）：`git tag v0.4.28 && git push origin v0.4.28`
3. `.github/workflows/release.yml` 自动 `pnpm build` + `pnpm pack-zip`，把 `.output/expub-plugin-<版本>.zip` 挂到 GitHub Release（**只发 ZIP**）

**前置**：构建依赖 `@guohub8080/expub-tool@^0.3.0`（GitHub Packages 私有包）。仓库 secret 配 `PACKAGES_READ_TOKEN`（classic PAT，`read:packages`）；tool 0.3.0 发布后更新并提交 `pnpm-lock.yaml`（workflow 用 `--frozen-lockfile`）。

### 应用商店描述

**简体中文（zh-CN）**

> ExPubPlugin 是一款微信公众号编辑器增强扩展。编辑器侧栏面板支持粘贴任意来源的 HTML 一键导入正文，「导入并保存」自动完成写入与保存并产出两阶段改写报告，免去手动复制粘贴与格式错乱的烦恼；扩展同时解决微信公众号图床（mmbiz.qpic.cn / mmbiz.qlogo.cn）的防盗链问题，让文章配图在编辑器预览中正常显示；「界面优化」提供顶栏精简、浮动面板隐藏与编辑器可变宽度；正文写入优先调用微信编辑器内部接口，兼容性与保存正确性更有保障。DevTools 里的「CSS 烘焙」面板可以把任意网页元素的计算样式定格为可移植的行内 HTML / 规则 CSS。搭配 ExPubGo 本地发布工具使用体验更佳：文章页一键发送，标题、摘要与封面一次到位。完全本地运行，不收集任何用户数据。

**English（en）**

> ExPubPlugin supercharges the WeChat Official Account editor. A sidebar panel takes HTML from any source and imports it in one click; "Import & Save" runs the whole flow — write, save, and a two-stage rewrite report — no more manual copy-paste or broken formatting. The extension also restores preview images served by WeChat's hotlink-protected CDN (mmbiz.qpic.cn / mmbiz.qlogo.cn), trims the editor chrome with layout toggles and a resizable editor width, and prefers the editor's internal JSAPI for maximum fidelity, with a battle-tested DOM fallback. A DevTools "CSS Bake" panel freezes any element's computed styles into portable inline HTML or rule CSS. Pairs beautifully with the ExPubGo publishing tool: send an article with one click and import title, digest and cover in one go. Runs entirely locally and collects no user data.

## 免责声明

本扩展与微信 / 腾讯官方无关，ExPubGo 为独立创作工具。微信编辑器内部结构如有改版，部分功能可能需要更新适配。
