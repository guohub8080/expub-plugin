/**
 * entrypoints/expubgo.content.ts — content script for the expubgo side
 * (was content-expubgo.js; logic unchanged). Filename follows the WXT
 * convention <name>.content.<ext>.
 *
 * Responsibility: forwarder. Listens for the article data (title / subtitle /
 * body HTML / articleId) posted by the "发送至插件" button in the expubgo page,
 * writes it to browser.storage.local as pendingInject, and leaves it for
 * wechat.content.ts on the WeChat editor side to consume.
 *
 * Integration protocol (v2, definitions in @/lib/messages):
 * - The entry button is built into the expubgo shell (the "发送至插件" row of the
 *   ButtonTable action panel); this script no longer injects its own button —
 *   data comes first-hand from the shell (local and network articles alike), and
 *   the body HTML is the same source as the shell's "复制富文本" (network articles
 *   go through the iframe relay)
 * - Hello probe (detection channel, decoupled from the data path): the shell
 *   probes with MSG_HELLO, this side answers MSG_HELLO_ACK carrying
 *   protocolVersion + extVersion — "installed but stale" stays distinguishable
 *   from "not installed" (extVersion '' when orphaned).
 *
 * Runs on localhost (http and https), the *.github.io / *.pages.dev /
 * *.vercel.app / *.netlify.app mirrors, and file:// pages (an exported
 * single-page HTML). file:// needs the extension's "Allow access to file URLs"
 * toggle enabled in chrome://extensions, and its origin serializes as either
 * "file://" or the opaque "null" — isSelfMessage below accepts both so the
 * exported page can still talk to the plugin.
 *
 * Stale-instance self-check after an extension reload: reloading the extension
 * does not re-inject into already-open pages, and the old instance's runtime
 * bindings all die ("Extension context invalidated"). Check browser.runtime.id
 * before handling each message; when disconnected, ack ok:false prompting a
 * page refresh instead of throwing an Uncaught Error.
 */
import { browser } from 'wxt/browser'
import {
  PROTOCOL_VERSION,
  MSG_INJECT,
  MSG_INJECT_ACK,
  MSG_HELLO,
  MSG_HELLO_ACK,
  STORAGE_KEY_PENDING,
  type InjectPayload,
  type InjectAck,
} from '@/lib/messages'

export default defineContentScript({
  matches: [
    '*://localhost/*',
    '*://127.0.0.1/*',
    '*://*.github.io/*',
    '*://*.pages.dev/*',
    '*://*.vercel.app/*',
    '*://*.netlify.app/*',
    'file:///*',
  ],
  runAt: 'document_idle',
  main() {
    /**
     * Same-origin message guard. The hard check is e.source === window (the exact
     * window this script lives in); origin is belt-and-braces on top of it.
     */
    function isSelfMessage(e: MessageEvent): boolean {
      if (e.source !== window) return false
      if (e.origin === window.location.origin) return true
      return window.location.protocol === 'file:' && (e.origin === 'file://' || e.origin === 'null')
    }

    window.addEventListener('message', (e: MessageEvent) => {
      if (!isSelfMessage(e)) return
      const data = e.data as { type?: string; reqId?: string | number; payload?: InjectPayload } | null
      if (!data || data.type !== MSG_INJECT || !data.payload) return

      const reqId = data.reqId
      const ack = (ok: boolean, error?: string) => {
        const msg: InjectAck = { type: MSG_INJECT_ACK, reqId: reqId!, ok, error }
        try {
          window.postMessage(msg, window.location.origin)
        } catch { /* page is unloading or a similar edge case — best effort */ }
      }

      const payload = data.payload
      if (typeof payload.html !== 'string' || payload.html === '') {
        ack(false, 'payload 缺少 html')
        return
      }

      // Extension reloaded/disabled: this instance is orphaned; prompt a refresh so the new script takes over
      if (!browser.runtime?.id) {
        ack(false, '扩展已重载，请刷新本页面（F5）让新版本 content script 生效')
        return
      }

      void (async () => {
        try {
          await browser.storage.local.set({
            [STORAGE_KEY_PENDING]: {
              title: payload.title ?? '',
              subtitle: payload.subtitle ?? '',
              html: payload.html,
              articleId: payload.articleId ?? '',
              source: 'expubgo',
              timestamp: payload.timestamp ?? Date.now(),
            },
          })
          ack(true)
        } catch (err) {
          ack(false, `写入 storage 失败：${(err as Error).message}`)
        }
      })()
    })

    // Hello probe handler — presence + version negotiation, zero side effects (never
    // touches storage). Kept as a separate listener so the data channel above stays
    // untouched; a probe must not depend on the inject validation path in any way.
    window.addEventListener('message', (e: MessageEvent) => {
      if (!isSelfMessage(e)) return
      const data = e.data as { type?: string; reqId?: string | number } | null
      if (!data || data.type !== MSG_HELLO) return

      // Orphaned after an extension reload: runtime bindings are dead, the
      // manifest is unreachable — extVersion stays '' (see header) instead of throwing
      const extVersion = browser.runtime?.id ? browser.runtime.getManifest().version : ''
      try {
        window.postMessage({
          type: MSG_HELLO_ACK,
          reqId: data.reqId,
          protocolVersion: PROTOCOL_VERSION,
          extVersion,
        }, window.location.origin)
      } catch { /* page is unloading or a similar edge case — best effort */ }
    })
  },
})
