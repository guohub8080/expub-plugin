/**
 * public/no-referrer.js —— 防盗链前提注入的持久注册版（独立小脚本）。
 *
 * 为什么单独一个文件（2026-10-10 结案）：scripting.registerContentScripts 只收
 * 文件不收函数；而 WXT dev 的动态注册依赖 service worker 醒着——重 profile 里
 * SW 冷启动慢于页面导航，注册迟到 → iframe 裸奔带 localhost Referer → 占位图。
 * 本脚本由 background 以 persistAcrossSessions: true 注册（见 background.ts 的
 * ensureNoReferrerRegistration），注册一次浏览器永久接管注入（document_start +
 * allFrames，与 manifest 静态注册同机制），SW 死活无关。幂等：已有 referrer
 * meta 就退让。public/ 目录由 WXT 原样拷贝进 dev 与生产产物根。
 *
 * 2026-10-10 晚间重大修复：document_start 时解析器尚未建出真 <head>，旧版
 * fallback 自建 <head> 会排在解析器真 head 之前 → document.head 指向脚本造的
 * 空 head、真 head（含 favicon 链接）沦为第二个 → Chromium favicon 扫描只见
 * 空 head，localhost / *.pages.dev 等全部匹配源的图标全灭（Edge+Chrome 同时
 * 中招）。修复：绝不自建 head——无 head 时用 MutationObserver 等真 head 出现
 * 再注入，等待窗口在解析早期（远早于任何子资源请求），meta 语义不受影响。
 */
;(function () {
  function inject() {
    if (document.querySelector('meta[name="referrer"]')) return true
    var head = document.head
    if (!head) return false
    var meta = document.createElement('meta')
    meta.setAttribute('name', 'referrer')
    meta.setAttribute('content', 'no-referrer')
    meta.setAttribute('data-expubgo', 'referrer-policy-static')
    head.insertBefore(meta, head.firstChild)
    return true
  }
  if (inject()) return
  var observer = new MutationObserver(function () {
    if (inject()) observer.disconnect()
  })
  observer.observe(document.documentElement, { childList: true, subtree: true })
})()
