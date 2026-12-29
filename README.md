# ExPubPlugin

Chrome / Edge 浏览器扩展（Manifest V3）：微信公众号图文编辑器增强工具——支持 HTML / SVG 源码导入与两阶段改写审计、图床防盗链修复、编辑器界面与宽幅优化，以及 DevTools 网页 CSS 烘焙（微信纯行内净化 + 1:1 原文复现）。可选搭配 [ExPubGo](https://expubgo.pages.dev/) 使用，实现文章页一键发送与草稿箱同步导入。

## 功能

- **HTML 手动导入与改写审计**：在编辑器侧栏「手动导入」粘贴任意 HTML / SVG 源码（整份 HTML 文档自动提取 `<body>`），点击「导入并保存」经官方编辑器接口写入并触发保存，自动生成「导入期 + 保存期」两阶段 DOM Diff 报告并复制到剪贴板；支持「获取源码」随时反向回读编辑器现态
- **DevTools 网页 CSS 烘焙**：在任意网页打开 F12 → Elements →「CSS 烘焙」侧栏，选中节点即刻双轨烘焙——微信净化轨直出零 `<style>`、零 `class` 的纯行内 HTML（自动降级危险标签、吸收边框伪元素、四角角标转高兼容负边距、Flex 子项防粘连）并支持「送微信草稿箱」与 677px 纯行内预览；规则轨保留 1:1 原文单文件复现
- **编辑器界面优化**：「界面优化」tab 提供 54px 单排紧致顶栏（集成格式切换与动作图标钮）、隐藏干扰浮层、原生配置与双比例封面（2.35:1 + 1:1）收纳到左侧栏，以及 300–730px 正文可变宽幅调节，所有开关均可随时无损还原
- **微信图床防盗链修复**：通过会话级 `declarativeNetRequest` 规则为 `mmbiz.qpic.cn` / `mmbiz.qlogo.cn` 图片请求补齐合规 Referer，在本地开发与静态部署预览中正常展示配图
- **快捷工具栏入口**：点击浏览器工具栏图标弹出四入口菜单（GitHub、ExPubGo Pages、微信公众号平台、微信开发者平台）
- **可选联动 ExPubGo**：在 ExPubGo 文章页点击「发送至插件」，标题、摘要、正文与封面秒级同步至侧栏「草稿箱」，点击「一键导入」即可落盘

## 安装

### 方式一：Edge 扩展商店（推荐）

前往 [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/nbpemcmeidndafddcdoajmdegjaemdef) 搜索 **ExPubPlugin** 一键安装。

### 方式二：GitHub Release ZIP

前往 [Releases](https://github.com/guohub8080/expub-plugin/releases) 下载最新 `expub-plugin-<版本>.zip`，解压后打开 `chrome://extensions`（Edge 为 `edge://extensions`），开启「开发者模式」→「加载已解压」选择解压目录。

### 方式三：从源码构建

```bash
pnpm install
pnpm build
```

在扩展管理页开启「开发者模式」，「加载已解压」选择 **`.output/chrome-mv3`** 目录。

## 使用

- **独立使用**：打开微信公众号图文编辑器（`mp.weixin.qq.com`），左侧栏自动挂载 ExPubPlugin 面板，可直接使用「手动导入」与「界面优化」；在任意网页打开 F12 → Elements →「CSS 烘焙」可将页面组件烘焙为纯行内排版并一键送草稿箱。
- **搭配 ExPubGo**：在 ExPubGo 文章页点「发送至插件」→ 切到公众号编辑器侧栏「草稿箱」→ 点「一键导入」。支持 `localhost` / `127.0.0.1`、`*.github.io`、`*.pages.dev`、`*.vercel.app`、`*.netlify.app` 与本地单页导出（`file://` 需在扩展详情中开启「允许访问文件网址」）。

## 工作原理

```
ExPubGo 页面 postMessage ──► expubgo.content.ts ──► chrome.storage.local.pendingInject
                                                          │ storage.onChanged 实时联动
微信公众号编辑器 ◄── weixin-mp.content.ts 侧栏面板「一键导入」┘
```

- 探测与数据通道解耦：页面通过 `expub-plugin-hello` 探测扩展，文章载荷经 `expub-plugin-inject` 写入本地存储
- 微信侧正文写入优先走编辑器 JSAPI（`page-bridge.content.ts` 主世界桥接），不可用时自动回退 DOM 写入与保存前校验
- 图床防盗链由 background service worker 注册 `declarativeNetRequest` 会话规则：仅作用于白名单发起页对两个微信图床域名的图片请求，不拦截、不重定向、不读取内容

## 隐私

本扩展完全在本地运行，**不收集任何用户数据**：文章暂存仅保存在本机 `chrome.storage.local`，无远端服务器、无账号登录、无统计追踪、无广告。

## 开发

基于 [WXT](https://wxt.dev) + TypeScript（Manifest V3）：

```
├── wxt.config.ts          # WXT 与 manifest 配置
├── entrypoints/           # background、popup、三个 content 脚本、devtools 与 bake-pane
├── lib/                   # 消息协议、DNR 规则与公众号编辑器交互模块
├── public/                # _locales（zh_CN / en）、图标与 no-referrer.js
└── dev/                   # 图标矢量源与展示素材模板
```

```bash
pnpm install               # 安装依赖
pnpm dev                   # 开发模式（加载 .output/chrome-mv3-dev，保存自动热重载）
pnpm build                 # 生产构建（输出到 .output/chrome-mv3）
pnpm pack-zip              # 构建并打商店包（.output/expub-plugin-<版本>-chrome.zip）
pnpm compile               # TypeScript 类型检查
```

## 免责声明

本扩展为独立开源工具，与微信及腾讯官方无关。如公众号编辑器页面结构调整，部分界面优化功能可能需随版本更新适配。
