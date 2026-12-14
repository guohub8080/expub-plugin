/**
 * entrypoints/background.ts —— service worker 入口（原 background.js）。
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 用途 —— 透明性说明，值得完整读完
 * ─────────────────────────────────────────────────────────────────────────────
 * 本文件里的一切只为一件事存在：让文章配图在微信公众号编辑器的「预览」里
 * 正常显示。这是对用户自己文章编辑工作流的预览便利支持——不是别的，也是
 * 这个 worker 做的全部事情。
 *
 * 背景：用户在 expubgo（自研出版工具）里写文章，经本扩展导入微信编辑器
 * （mp.weixin.qq.com）。文章配图托管在微信自家图床——mmbiz.qpic.cn（正文图）/
 * mmbiz.qlogo.cn（头像）——图床带防盗链：不带编辑器页面自身 Referer 的请求
 * 只会得到占位图，于是导入的文章图片在「本应到达的编辑器里」反而是裂的。
 * 为了恢复预览，本 worker 注册 declarativeNetRequest 会话规则，为这类图片
 * 请求附加 Referer: https://mp.weixin.qq.com/——与微信编辑器页面自己发的
 * 头一字不差。
 *
 * 刻意保守、易于核查的作用域（在 chrome://extensions → service worker →
 * 控制台里执行 chrome.declarativeNetRequest.getSessionRules() 即可验证）：
 * - 仅会话级规则——设计上就是临时的：只活在当前浏览会话，浏览器重启不残留，
 *   且在 onInstalled/onStartup 时全量重注册（先删后加，幂等）。
 * - 仅作用于两个微信图床域名上 resourceType 为 'image' 的请求，别的不碰。
 * - 仅当请求由本扩展自身的页面发起（lib/referer-rules.ts 的
 *   INITIATOR_ALLOWLIST）——绝不浏览器全局生效。
 * - 不拦截、不重定向、不读取任何请求内容；这些规则不收集、不存储、不外发
 *   任何数据；无远程代码。
 */
import { browser } from 'wxt/browser'
import { isNotNil } from 'es-toolkit/predicate'
import { defaultTo } from 'es-toolkit/compat'
import { REFERER_RULES } from '@lib/referer-rules'

/** 防盗链前提注入的匹配域（与 expubgo.content.ts 的 matches 保持一致，兼容带端口地址） */
const EXPUBGO_URL_RE = /^(https?:\/\/(localhost|127\.0\.0\.1|guohub\.top|[^/]*\.(guohub\.top|github\.io|pages\.dev|vercel\.app|netlify\.app))(:[0-9]+)?(\/|$)|file:\/\/)/

const FUSE_MATCHES = [
  '*://localhost/*',
  '*://127.0.0.1/*',
  '*://guohub.top/*',
  '*://*.guohub.top/*',
  '*://*.github.io/*',
  '*://*.pages.dev/*',
  '*://*.vercel.app/*',
  '*://*.netlify.app/*',
  'file:///*',
]

export default defineBackground(async () => {
  // ── 防盗链持久注册：no-referrer 注入脱离 SW 生死（2026-10-10 结案的根治项）──
  // WXT dev 的内容脚本动态注册只在 SW 醒着时生效；重 profile 里 SW 冷启动慢于
  // 页面导航（实测：导航发生时 Existing scripts: Array(0)），注册迟到 → iframe
  // 图片带 localhost Referer 出发 → 200+占位图。本注册 persistAcrossSessions:
  // true，注册一次浏览器永久在 document_start + 全帧注入 public/no-referrer.js
  //（与 manifest 静态注册同机制、SW 死活无关）。幂等：先查后注册
  const FUSE_SCRIPT_ID = 'expubgo-noreferrer-fuse'
  async function ensureNoReferrerRegistration() {
    try {
      const registered = await browser.scripting.getRegisteredContentScripts()
      const existing = registered.find(cs => cs.id === FUSE_SCRIPT_ID)
      if (isNotNil(existing)) {
        const existingMatches = defaultTo(existing.matches, [])
        if (FUSE_MATCHES.every(m => existingMatches.includes(m))) return
        await browser.scripting.unregisterContentScripts({ ids: [FUSE_SCRIPT_ID] })
      }
      await browser.scripting.registerContentScripts([{
        id: FUSE_SCRIPT_ID,
        js: ['/no-referrer.js'],
        matches: FUSE_MATCHES,
        runAt: 'document_start',
        allFrames: true,
        persistAcrossSessions: true,
      }])
      console.log('[expubgo-helper] no-referrer 持久注册完成（SW 无关，浏览器接管注入）')
    } catch (err) {
      console.warn('[ExPubPlugin][helper] no-referrer 持久注册失败：', err)
    }
  }
  await ensureNoReferrerRegistration()

  // 注册（或重注册）防盗链 Referer 规则：先按 id 移除旧规则再添加，幂等
  async function setupRefererRules() {
    try {
      await browser.declarativeNetRequest.updateSessionRules({
        removeRuleIds: REFERER_RULES.map(r => r.id),
        addRules: REFERER_RULES,
      })
      // 注册后回读验证并把结果打进 SW 控制台——排查裂图时看这行即可定案
      const registered = await browser.declarativeNetRequest.getSessionRules()
      console.log(
        `[expubgo-helper] 防盗链 Referer 规则已注册并回读验证：${registered.length} 条`
        + `（mmbiz.qpic.cn / mmbiz.qlogo.cn，initiator 白名单见 lib/referer-rules.ts）`,
      )
    } catch (err) {
      console.error('[ExPubPlugin][helper] 规则注册失败:', err)
    }
  }

  // ── 防盗链保险丝：webNavigation.onCommitted → 立即注入 no-referrer meta ──
  // 为什么需要（2026-10-10 结案）：内容脚本 document_start 注入在 **dev 动态
  // 注册 + 跨域 iframe（OOPIF）** 场景下会迟到——meta 后上车，iframe 的图片
  // 请求已带 localhost Referer 出发，收到 200+占位图。而 DNR modifyHeaders
  // 对网络栈自带的 Referer set/remove 双双无效，网络层无解。本保险丝在
  // commit 时刻（早于一切子资源加载）逐帧精确注入，dev/prod 行为一致，
  // 与 expubgo.content.ts 的注入幂等共存（后者自带去重查询）
  const ensureNoReferrerMetaInPage = () => {
    const inject = () => {
      if (document.querySelector('meta[name="referrer"]')) return true
      const head = document.head
      if (!head) return false
      // 绝不能自建 head：解析器会另建真 head，document.head 指向自建的空 head，
      // <link rel=icon> 等声明被 favicon 管线无视（双 head 坑，详见 no-referrer.js 注释）
      const meta = document.createElement('meta')
      meta.setAttribute('name', 'referrer')
      meta.setAttribute('content', 'no-referrer')
      meta.setAttribute('data-expubgo', 'referrer-policy-nav')
      head.insertBefore(meta, head.firstChild)
      return true
    }
    if (inject()) return
    const observer = new MutationObserver(() => {
      if (inject()) observer.disconnect()
    })
    observer.observe(document.documentElement, { childList: true, subtree: true })
  }
  browser.webNavigation.onCommitted.addListener((details) => {
    if (!EXPUBGO_URL_RE.test(details.url)) return
    // commit 阶段注入（injectImmediately：不等 document_idle）
    void browser.scripting.executeScript({
      target: { tabId: details.tabId, frameIds: [details.frameId] },
      injectImmediately: true,
      func: ensureNoReferrerMetaInPage,
    }).catch((err) => {
      console.warn(`[expubgo-helper] 保险丝注入失败（${details.url.slice(0, 60)}）：`, defaultTo(err?.message, err))
    })
  })

  // 安装/浏览器启动时注册；顶层直接调用兜底（SW 每次冷启动都会执行到这里）
  browser.runtime.onInstalled.addListener(setupRefererRules)
  browser.runtime.onStartup.addListener(setupRefererRules)
  await setupRefererRules()

  // ── 裂图诊断埋点：DNR 规则命中调试事件 ──
  // onRuleMatchedDebug 只在**未打包的开发版**扩展上存在（打包版 undefined，
  // 属正常）。每次我们的规则命中请求都会打进 SW 控制台，直接回答「Referer
  // 改写有没有作用到这条请求」；配合 expubgo.content.ts 的帧埋点（status=0
  // 本地拦截 / 403 到达微信被拒 / 200 与防盗链无关）可完整定位裂图环节
  type MatchedInfo = {
    rule?: { ruleId?: number }
    request?: { url?: string; initiator?: string; resourceType?: string }
  }
  const dnrDebug = (browser.declarativeNetRequest as typeof browser.declarativeNetRequest & {
    onRuleMatchedDebug?: { addEventListener: (cb: (info: MatchedInfo) => void) => void }
  }).onRuleMatchedDebug
  if (dnrDebug) {
    // 刷屏防护：逐条命中日志按 2s 节流 + 累计丢弃计数——微信编辑器一页
    // 几百张 mmbiz 图，全量逐条打印会把 SW 控制台拖到卡死（实测教训）
    let lastLogAt = 0
    let dropped = 0
    dnrDebug.addListener((info) => {
      const now = Date.now()
      if (now - lastLogAt < 2000) {
        dropped += 1
        return
      }
      const req = info.request as { url?: string; initiator?: string; resourceType?: string } | undefined
      const dropNote = dropped > 0 ? `（节流丢弃 ${dropped} 条）` : ''
      dropped = 0
      lastLogAt = now
      console.log(
        `[expubgo-helper] DNR 命中 rule=${defaultTo(info.rule?.ruleId, '?')}`
        + ` ${defaultTo(req?.resourceType, '?')}`
        + ` initiator=${defaultTo(req?.initiator, '')}`
        + ` url=${defaultTo(req?.url, '').slice(0, 90)}${dropNote}`,
      )
    })
    console.log('[expubgo-helper] DNR 命中调试埋点已挂（每条命中会打到本控制台）')
  } else {
    console.log('[expubgo-helper] onRuleMatchedDebug 不可用（打包版正常，dev 版应可见）')
  }
})
