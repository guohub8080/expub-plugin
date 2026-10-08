/**
 * lib/referer-rules.ts — DNR session rules restoring WeChat CDN image previews.
 *
 * Full transparency notes live in entrypoints/background.ts; this module only
 * holds the data: the initiator allowlist and the two modifyHeaders rules
 * (Referer: https://mp.weixin.qq.com/ on mmbiz.qpic.cn / mmbiz.qlogo.cn image
 * requests initiated from this project's own pages).
 *
 * Referer is a privileged header: host_permissions must cover BOTH the
 * initiator and the target URL, per scheme — that is why the manifest uses
 * `*://` for every host entry (0.3.3's lesson: an https-only mmbiz entry left
 * every http image request silently un-rewritten).
 */
import type { Browser } from 'wxt/browser'

/** initiatorDomains only accepts hostnames — an IP (127.0.0.1) never matches */
export const INITIATOR_ALLOWLIST: string[] = [
  'localhost',                // local dev (expubgo dev preview, pub:serve source, etc.)
  'mp.weixin.qq.com',        // the WeChat editor itself (domain-level match covers all paths; images inside imported content also need the Referer)
  'guohub.top',               // all subdomains (assets.guohub.top etc.); dev.guohub.top tunnel also routes local 6768
  'github.io',                // EVERY GitHub Pages site (platform-wide, like the three hosts below); expubgo mirror lives at guohub8080.github.io/expubgo/
  'pages.dev',                // EVERY Cloudflare Pages site (platform-wide; subdomains included by domain matching)
  'vercel.app',               // every Vercel deployment; custom Vercel domains cannot be enumerated — add them individually if used
  'netlify.app',              // every Netlify site (platform-wide)
]

// modifyHeaders shape: action.requestHeaders[], each { header, operation: 'set', value }.
// There is no setRequestHeaders property — writing that shape once left the rules
// silently unregistered (updateSessionRules threw Unexpected property,
// getSessionRules() stayed empty, Referer was never rewritten).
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
