import { browser } from 'wxt/browser'
import { isNil, isNotNil } from 'es-toolkit/predicate'
import { defaultTo, isEmpty } from 'es-toolkit/compat'

interface I_PopupLinkItem {
  titleKey: string
  titleFallback: string
  descKey: string
  descFallback: string
  url: string
  iconSvg: string
}

const ICON_GITHUB =
  '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z"/></svg>'

const ICON_PAGES =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z"/></svg>'

const ICON_MP =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>'

const ICON_DEV =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>'

const ICON_ARROW =
  '<svg class="popup-link-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M7 7h10v10"/></svg>'

const QUICK_LINKS: I_PopupLinkItem[] = [
  {
    titleKey: 'popupLinkGithubTitle',
    titleFallback: 'GitHub',
    descKey: 'popupLinkGithubDesc',
    descFallback: 'github.com/guohub8080/expub-plugin',
    url: 'https://github.com/guohub8080/expub-plugin',
    iconSvg: ICON_GITHUB,
  },
  {
    titleKey: 'popupLinkPagesTitle',
    titleFallback: 'ExPubGo Pages',
    descKey: 'popupLinkPagesDesc',
    descFallback: 'expubgo.pages.dev',
    url: 'https://expubgo.pages.dev/',
    iconSvg: ICON_PAGES,
  },
  {
    titleKey: 'popupLinkMpTitle',
    titleFallback: '微信公众号平台',
    descKey: 'popupLinkMpDesc',
    descFallback: 'mp.weixin.qq.com',
    url: 'https://mp.weixin.qq.com/',
    iconSvg: ICON_MP,
  },
  {
    titleKey: 'popupLinkDevTitle',
    titleFallback: '微信开发者平台',
    descKey: 'popupLinkDevDesc',
    descFallback: 'developers.weixin.qq.com/platform/',
    url: 'https://developers.weixin.qq.com/platform/',
    iconSvg: ICON_DEV,
  },
]

function t({ key, fallback }: { key: string; fallback: string }): string {
  const msg = browser.i18n?.getMessage(key as never)
  return isEmpty(msg) ? fallback : defaultTo(msg, fallback)
}

function renderPopup(): void {
  const root = document.getElementById('app')
  if (isNil(root)) return

  const manifest = browser.runtime.getManifest()
  const extName = defaultTo(manifest.name, 'ExPubPlugin')
  const version = defaultTo(manifest.version, '0.4.29')
  const iconUrl = browser.runtime.getURL('/icons/icon48.png')

  const header = document.createElement('header')
  header.className = 'popup-header'

  const logo = document.createElement('img')
  logo.className = 'popup-logo'
  logo.src = iconUrl
  logo.alt = extName

  const titleGroup = document.createElement('div')
  titleGroup.className = 'popup-title-group'

  const titleRow = document.createElement('div')
  titleRow.className = 'popup-title-row'

  const title = document.createElement('h1')
  title.className = 'popup-title'
  title.textContent = extName

  const badge = document.createElement('span')
  badge.className = 'popup-version'
  badge.textContent = `v${version}`

  titleRow.append(title, badge)

  const subtitle = document.createElement('p')
  subtitle.className = 'popup-subtitle'
  subtitle.textContent = t({
    key: 'popupSubtitle',
    fallback: 'Local HTML/SVG Formatting & Import Assistant',
  })

  titleGroup.append(titleRow, subtitle)
  header.append(logo, titleGroup)

  const sectionLabel = document.createElement('div')
  sectionLabel.className = 'popup-section-label'
  sectionLabel.textContent = t({ key: 'popupSectionLinks', fallback: 'Quick Links' })

  const nav = document.createElement('nav')
  nav.className = 'popup-links'
  nav.setAttribute('aria-label', sectionLabel.textContent)

  for (const item of QUICK_LINKS) {
    const anchor = document.createElement('a')
    anchor.className = 'popup-link'
    anchor.href = item.url
    anchor.target = '_blank'
    anchor.rel = 'noopener noreferrer'

    const iconWrap = document.createElement('span')
    iconWrap.className = 'popup-link-icon'
    iconWrap.innerHTML = item.iconSvg

    const body = document.createElement('span')
    body.className = 'popup-link-body'

    const itemTitle = document.createElement('div')
    itemTitle.className = 'popup-link-title'
    itemTitle.textContent = t({ key: item.titleKey, fallback: item.titleFallback })

    const itemDesc = document.createElement('div')
    itemDesc.className = 'popup-link-desc'
    itemDesc.textContent = t({ key: item.descKey, fallback: item.descFallback })

    body.append(itemTitle, itemDesc)

    const arrowHolder = document.createElement('span')
    arrowHolder.innerHTML = ICON_ARROW
    const arrowEl = arrowHolder.firstElementChild

    anchor.append(iconWrap, body)
    if (isNotNil(arrowEl)) {
      anchor.append(arrowEl)
    }

    nav.append(anchor)
  }

  const footer = document.createElement('footer')
  footer.className = 'popup-footer'
  footer.textContent = t({
    key: 'popupFooterTip',
    fallback: 'Tip: Press F12 -> Elements -> "CSS 烘焙" on any webpage to bake inline styles.',
  })

  root.replaceChildren(header, sectionLabel, nav, footer)
}

renderPopup()
