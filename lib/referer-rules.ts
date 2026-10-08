/**
 * lib/referer-rules.ts —— 恢复微信图床图片预览的 DNR 会话规则（数据 + 坑位文档）。
 *
 * 完整的透明性说明见 entrypoints/background.ts 的文件头注释；本模块只承载数据：
 * initiator 白名单 + 两条 modifyHeaders 规则（给 mmbiz.qpic.cn / mmbiz.qlogo.cn
 * 的图片请求补 Referer: https://mp.weixin.qq.com/，仅限本扩展自身页面的发起）。
 *
 * Referer 是特权请求头：host_permissions 必须同时覆盖发起页（initiator）和
 * 目标 URL，且按 scheme 匹配——这正是 wxt.config.ts 里所有 host 条目都用
 * `*://` 通配的原因（0.3.3 的教训：mmbiz 只写 https 时，http 图链的改写
 * 被静默忽略，全部命中防盗链占位图）。
 */
import type { Browser } from 'wxt/browser'

/** initiatorDomains 只认主机名——IP（127.0.0.1）永远匹配不上，别往里加 */
export const INITIATOR_ALLOWLIST: string[] = [
  'localhost',                // 本地开发（expubgo dev 预览、pub:serve 源等）
  'mp.weixin.qq.com',        // 微信编辑器自身（域名级匹配覆盖全部路径；导入内容里的图片同样需要该 Referer）
  'guohub.top',               // 全部子域（assets.guohub.top 等）；dev.guohub.top 隧道也路由到本地 6768
  'github.io',                // 所有 GitHub Pages 站点（平台级，与下面三家同理）；expubgo 镜像在 guohub8080.github.io/expubgo/
  'pages.dev',                // 所有 Cloudflare Pages 站点（平台级；域名匹配自带全部子域）
  'vercel.app',               // 所有 Vercel 部署；自定义 Vercel 域名无法枚举——用到时单独加
  'netlify.app',              // 所有 Netlify 站点（平台级）
]

// modifyHeaders 的正确形状：action.requestHeaders[]，每项 { header, operation: 'set', value }。
// 不存在 setRequestHeaders 这个属性——曾写错导致规则从未注册成功（updateSessionRules
// 报 Unexpected property，getSessionRules() 恒为 []，Referer 从未被改写）。
export const REFERER_RULES: Browser.declarativeNetRequest.Rule[] = [
  {
    id: 1,
    priority: 1,
    condition: {
      requestDomains: ['mmbiz.qpic.cn'],
      initiatorDomains: INITIATOR_ALLOWLIST,
      resourceTypes: ['image'],
    },
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        { header: 'Referer', operation: 'set', value: 'https://mp.weixin.qq.com/' },
      ],
    },
  },
  {
    id: 2,
    priority: 1,
    condition: {
      requestDomains: ['mmbiz.qlogo.cn'],
      initiatorDomains: INITIATOR_ALLOWLIST,
      resourceTypes: ['image'],
    },
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        { header: 'Referer', operation: 'set', value: 'https://mp.weixin.qq.com/' },
      ],
    },
  },
]
