import { fileURLToPath } from 'node:url'
import { defineConfig } from 'wxt'

// WXT 配置：manifest 的全部字段集中在此（defineManifest）。
// ── 关键约定 ──
// - i18n：name/description 走 `__MSG_*__` 占位 + `default_locale: "zh_CN"`，
//   文案在 public/_locales/<语言>/messages.json；Edge/CWS 商店从 _locales 识别
//   listing 语言，缺失 default_locale 会导致整个扩展加载失败。
// - 版本号两处同步：package.json 与这里的 manifest.version（发版时一起改）。
// - host_permissions 全量 `*://` 通配 scheme（0.3.6 起的铁律）：http/https 都要
//   盖住——mmbiz 那次只写 https 导致 http 图链的防盗链 Referer 改写被静默忽略。
// - 新增部署域名要同时改三处：entrypoint 的 matches、这里 host_permissions、
//   lib/referer-rules.ts 的 INITIATOR_ALLOWLIST。
export default defineConfig({
  // `@lib` → <仓库根>/lib 的短别名（@/ 是 WXT 内置的 srcDir 别名，两者并存）
  vite: () => ({
    resolve: {
      alias: {
        '@lib': fileURLToPath(new URL('./lib', import.meta.url)),
      },
    },
  }),
  // dev server 固定端口 3060。不配 port 时 WXT 会从 3000 起被占则顺延
  // 3001-3010——端口每次可能漂移，排查热重载失联时极易误导。占用处理双保险：
  // ① package.json 的 dev 脚本启动前预杀 3060 占用进程（对齐 expubgo 主项目
  // 6768 的做法）；② strictPort: true 兜底——预杀失败时直接报错退出，绝不静默
  // 换端口。注意：这个 server 只服务扩展运行时（模块加载 + 热重载 WebSocket），
  // 浏览器直接访问根路径是 404，属正常现象，不是故障。
  // host: '::' = IPv6 any + 双栈（IPv4-mapped 同收，运行效果同 Vite 的 true）。
  // 不写 host 时默认 'localhost'，只绑解析到的第一个栈——本机实测只绑 [::1]，
  // 而扩展 SW 把 localhost 解析成 127.0.0.1，WS 连接 ERR_CONNECTION_REFUSED →
  // wxt:reload-content-script 收不到 → 动态注册不下发 → 页面零注入
  // （2026-11-15 实锤）。注：WXT 的 dev.server.host 类型是 string，写 true
  // 会 TS2322（运行时其实认，类型层不收，故用 '::' 等效）。
  dev: {
    server: {
      port: 3060,
      strictPort: true,
      host: '::',
    },
  },
  manifest: ({ mode }) => ({
    name: '__MSG_extensionName__',
    description: '__MSG_extensionDescription__',
    default_locale: 'zh_CN',
    version: '0.4.30',
    // content_scripts 用到 world:"MAIN"（主世界桥接层），Chromium 111+ 才支持
    minimum_chrome_version: '111',
    // declarativeNetRequestFeedback 仅在未打包开发模式触发 onRuleMatchedDebug，
    // 生产商店包移除该调试权限以满足最小权限审核要求。
    permissions: mode === 'development'
      ? ['storage', 'declarativeNetRequest', 'declarativeNetRequestFeedback', 'scripting', 'webNavigation']
      : ['storage', 'declarativeNetRequest', 'scripting', 'webNavigation'],
    host_permissions: [
      '*://mp.weixin.qq.com/*',
      '*://mmbiz.qpic.cn/*',
      '*://mmbiz.qlogo.cn/*',
      '*://localhost/*',
      '*://127.0.0.1/*',
      '*://guohub.top/*',
      '*://*.guohub.top/*',
      '*://*.github.io/*',
      '*://*.pages.dev/*',
      '*://*.vercel.app/*',
      '*://*.netlify.app/*',
    ],
    icons: {
      '16': '/icons/icon16.png',
      '32': '/icons/icon32.png',
      '48': '/icons/icon48.png',
      '128': '/icons/icon128.png',
    },
  }),
})
