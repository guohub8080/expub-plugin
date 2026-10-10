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
 */
;(function () {
  if (document.querySelector('meta[name="referrer"]')) return
  var meta = document.createElement('meta')
  meta.setAttribute('name', 'referrer')
  meta.setAttribute('content', 'no-referrer')
  meta.setAttribute('data-expubgo', 'referrer-policy-static')
  var head = document.head || document.documentElement.appendChild(document.createElement('head'))
  head.insertBefore(meta, head.firstChild)
})()
