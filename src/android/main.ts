import { installElectronCompatibility, runtime } from './runtime'
import './mobile.css'
import { native } from './native'

const OVERLAY_SELECTOR = '[role="listbox"], [role="menu"], [role="alertdialog"], [role="dialog"]'
const TOAST_SELECTOR = '.toast, .toast-region, [data-slot="toast"]'

function isVisibleOverlay(el: Element): el is HTMLElement {
  if (
    !(el instanceof HTMLElement) ||
    el.matches(TOAST_SELECTOR) ||
    el.closest(TOAST_SELECTOR) ||
    el.getAttribute('aria-hidden') === 'true' ||
    el.closest('[data-exiting="true"]')
  ) {
    return false
  }
  const rect = el.getBoundingClientRect()
  if (rect.width === 0 || rect.height === 0) return false
  const style = getComputedStyle(el)
  return style.display !== 'none' && style.visibility !== 'hidden'
}

function isOverlayRelatedNode(node: Node): boolean {
  if (!(node instanceof Element)) return false
  if (node.closest(TOAST_SELECTOR)) return false
  return Boolean(
    node.matches(OVERLAY_SELECTOR) ||
      node.closest(OVERLAY_SELECTOR) ||
      node.querySelector(OVERLAY_SELECTOR)
  )
}

function hasRelevantOverlayMutation(mutations: MutationRecord[]): boolean {
  return mutations.some((mutation) => {
    if (mutation.type === 'childList') {
      for (const node of mutation.addedNodes) {
        if (isOverlayRelatedNode(node)) return true
      }
      for (const node of mutation.removedNodes) {
        if (isOverlayRelatedNode(node)) return true
      }
      return false
    }
    return mutation.type === 'attributes' && isOverlayRelatedNode(mutation.target)
  })
}

function getTopOverlay(): HTMLElement | undefined {
  const candidates = [...document.querySelectorAll(OVERLAY_SELECTOR)].filter(isVisibleOverlay)
  return candidates.at(-1)
}

function installOverlayAndBackBridge(): void {
  let lastCanGoBack: boolean | null = null
  let rafPending = false

  const narrowQuery = window.matchMedia('(max-width: 720px)')

  const syncRouteStreams = (): void => {
    const hash = window.location.hash
    const logsLive = hash === '#/logs'
    const siderVisible = !narrowQuery.matches || !hash || hash === '#/home'
    runtime.setRouteStreamState({ logsLive, siderVisible })
  }

  const syncBackState = (): void => {
    rafPending = false
    const hash = window.location.hash
    const rootHash = narrowQuery.matches ? '#/home' : '#/proxies'
    const hasSubRoute = Boolean(hash && hash !== rootHash)
    const canGoBack = hasSubRoute || Boolean(getTopOverlay())
    syncRouteStreams()
    if (canGoBack === lastCanGoBack) return
    lastCanGoBack = canGoBack
    void native('backState', { canGoBack }).catch(() => {})
  }

  const scheduleSync = (): void => {
    if (rafPending) return
    rafPending = true
    requestAnimationFrame(syncBackState)
  }

  const pressElement = (el: HTMLElement): void => {
    el.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        isPrimary: true,
        pointerType: 'touch'
      })
    )
    el.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        isPrimary: true,
        pointerType: 'touch'
      })
    )
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  }

  window.__sparkleDismissOverlay = (): boolean => {
    const overlay = getTopOverlay()
    if (!overlay) return false
    const closeTrigger = overlay.querySelector<HTMLElement>(
      '.drawer__close-trigger:not([disabled]), .modal__close-trigger:not([disabled])'
    )
    if (closeTrigger) {
      pressElement(closeTrigger)
      queueMicrotask(scheduleSync)
      return true
    }
    const target =
      (overlay.contains(document.activeElement) ? document.activeElement : overlay) ?? document
    target.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        keyCode: 27,
        which: 27,
        bubbles: true,
        cancelable: true
      })
    )
    queueMicrotask(() => {
      if (overlay.isConnected && isVisibleOverlay(overlay)) {
        const backdrop = overlay.closest<HTMLElement>('.drawer__backdrop, .modal__backdrop')
        if (backdrop) {
          pressElement(backdrop)
        } else {
          document.body.dispatchEvent(
            new PointerEvent('pointerdown', {
              bubbles: true,
              cancelable: true,
              button: 0,
              pointerId: 1,
              isPrimary: true,
              pointerType: 'touch'
            })
          )
          document.body.dispatchEvent(
            new PointerEvent('pointerup', {
              bubbles: true,
              cancelable: true,
              button: 0,
              pointerId: 1,
              isPrimary: true,
              pointerType: 'touch'
            })
          )
        }
      }
      scheduleSync()
    })
    return true
  }

  const observer = new MutationObserver((mutations) => {
    if (hasRelevantOverlayMutation(mutations)) scheduleSync()
  })
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['aria-hidden', 'data-entering', 'data-exiting', 'data-open', 'hidden']
  })
  window.addEventListener('hashchange', scheduleSync)
  window.addEventListener('sparkle-back-state-change', scheduleSync)
  narrowQuery.addEventListener('change', scheduleSync)
  scheduleSync()
}

document.documentElement.dataset.platform = 'android'
window.localStorage.setItem('tourShown', 'true')
installElectronCompatibility()
const maintenance = new URLSearchParams(location.search).get('maintenance')
const floating = new URLSearchParams(location.search).has('floating')
if (floating) document.documentElement.dataset.overlay = 'true'
runtime
  .initialize(Boolean(maintenance) || floating)
  .then(async () => {
    if (maintenance) {
      await runtime.maintenance()
      await native('maintenanceFinished', { id: maintenance, error: '' })
      return
    }
    if (floating) {
      await native('watch', { trafficOnly: true })
      await import('../renderer/src/floating')
      return
    }
    if (!window.location.hash && window.matchMedia('(max-width: 720px)').matches) {
      window.history.replaceState(null, '', '#/home')
    }
    installOverlayAndBackBridge()
    await import('../renderer/src/main')
  })
  .catch((error: unknown) => {
    if (maintenance) {
      void native('maintenanceFinished', { id: maintenance, error: String(error) })
      return
    }
    const root = document.getElementById('root')!
    const message = document.createElement('p')
    message.textContent = `Sparkle 启动失败：${error instanceof Error ? error.message : String(error)}`
    const retry = document.createElement('button')
    retry.textContent = '重试'
    retry.onclick = (): void => location.reload()
    root.append(message, retry)
  })
