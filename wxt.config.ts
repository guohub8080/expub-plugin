import { defineConfig } from 'wxt';

// See https://wxt.dev/api/config
export default defineConfig({
  manifest: {
    name: '__MSG_extensionName__',
    description: '__MSG_extensionDescription__',
    default_locale: 'zh_CN',
    version: '0.4.0',
    minimum_chrome_version: '111', // content_scripts world:"MAIN" needs Chromium 111+
    permissions: ['storage', 'declarativeNetRequest'],
    host_permissions: [
      // 全量 *:// 通配 scheme（0.3.6 起的铁律：http/https 都要盖住，mmbiz 那次的坑）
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
  },
});
