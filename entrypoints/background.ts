/**
 * entrypoints/background.ts — WXT service-worker entry (was background.js).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * PURPOSE — transparency note, worth reading in full
 * ─────────────────────────────────────────────────────────────────────────────
 * EVERYTHING in this file exists for one user-facing reason: making article
 * images visible in the WeChat Official Account editor PREVIEW. It is preview
 * convenience support for the user's own article-editing workflow — nothing
 * else, and the ONLY thing this worker does.
 *
 * Context: the user writes articles in expubgo (their own publishing tool) and
 * imports them into the WeChat editor (mp.weixin.qq.com) via this extension.
 * Article images are hosted on WeChat's own image CDN — mmbiz.qpic.cn (article
 * images) / mmbiz.qlogo.cn (avatars) — which hotlink-protects them: a request
 * without the editor page's own Referer is served a placeholder image, so the
 * imported article's images appear broken inside the very editor they are
 * destined for. To restore that preview, this worker registers
 * declarativeNetRequest session rules attaching
 * Referer: https://mp.weixin.qq.com/ — byte-for-byte the header the WeChat
 * editor page itself sends — to those image requests.
 *
 * Deliberately conservative, easily verified scope (check live in
 * chrome://extensions → service worker → console →
 * chrome.declarativeNetRequest.getSessionRules()):
 * - SESSION rules only — temporary by design: they live for the current
 *   browsing session, never persist across browser restarts, and are
 *   re-registered fresh (remove-then-add, idempotent) on onInstalled/onStartup.
 * - Only resourceType 'image' requests to WeChat's own two image hosts.
 * - Only when the request is initiated from this project's own pages
 *   (INITIATOR_ALLOWLIST in lib/referer-rules.ts) — never browser-wide.
 * - No request is blocked, redirected, or inspected; these rules collect,
 *   store, and transmit nothing; no remote code is involved.
 */
import { browser } from 'wxt/browser'
import { REFERER_RULES } from '@/lib/referer-rules'

export default defineBackground(async () => {
  async function setupRefererRules() {
    try {
      await browser.declarativeNetRequest.updateSessionRules({
        removeRuleIds: REFERER_RULES.map(r => r.id),
        addRules: REFERER_RULES,
      })
      console.log('[expubgo-helper] 防盗链 Referer 规则已注册（qpic/qlogo 图片）')
    } catch (err) {
      console.error('[expubgo-helper] 规则注册失败:', err)
    }
  }

  browser.runtime.onInstalled.addListener(setupRefererRules)
  browser.runtime.onStartup.addListener(setupRefererRules)
  await setupRefererRules()
})
