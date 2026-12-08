import { controller, native } from './native'
import { parseProfile } from './profile'
import type { AndroidRuntime } from './runtime'
import { getHash } from '../renderer/src/utils/hash'

export class AndroidDelay {
  private histories = new Map<string, ControllerProxiesHistory[]>()
  private mode?: DelayTestMode
  constructor(private runtime: AndroidRuntime) {}
  decorate<T extends ControllerProxiesDetail | ControllerGroupDetail>(proxy: T): T {
    if (this.mode !== this.runtime.state.app.delayTestMode) { this.histories.clear(); this.mode = this.runtime.state.app.delayTestMode }
    const history = this.histories.get(proxy.name)
    return history?.length ? { ...proxy, history, alive: history.at(-1)!.delay > 0 } : proxy
  }
  async test(name: string, provider?: string): Promise<{ delay: number; message?: string }> {
    const app = this.runtime.state.app
    const mode = app.delayTestMode
    let delay = 0
    let message: string | undefined
    if (mode === 'happy') {
      const a = Math.max(0, Math.min(65535, app.delayTestHappyMin ?? 50))
      const b = Math.max(0, Math.min(65535, app.delayTestHappyMax ?? 200))
      delay = Math.round(Math.min(a,b) + Math.random() * Math.abs(a-b))
    } else {
      try {
        let target = name
        const { proxies } = await controller<ControllerProxies>('/proxies')
        const visited = new Set<string>()
        while (!visited.has(target)) {
          visited.add(target)
          const detail = proxies[target] as ControllerGroupDetail | undefined
          if (!detail?.all) break
          target = detail.now || detail.fixed || detail.all[0]
        }
        let proxy = this.runtime.prepared.profile.proxies?.find((item) => item.name === target)
        if (!proxy) {
          for (const [key, config] of Object.entries(this.runtime.prepared.profile['proxy-providers'] ?? {})) {
            if (provider && key !== provider) continue
            const providerPath =
              (typeof config.path === 'string' && config.path) ||
              (typeof config.url === 'string' && config.url ? `proxies/${getHash(config.url)}` : '')
            if (!providerPath) continue
            try { proxy = parseProfile(await this.runtime.readFile(providerPath)).proxies?.find((item) => item.name === target) } catch { /* Try the other provider caches. */ }
            if (proxy) break
          }
        }
        if (!proxy?.server) throw new Error(`无法获取节点“${target}”的服务器地址`)
        const timeout = app.delayTestTimeout ?? 5000
        if (mode === 'ping') {
          try {
            delay = await native<number>('coreUtility', { method: 'ping', host: proxy.server, port: proxy.port, timeout })
          } catch {
            delay = await native<number>('ping', { host: proxy.server, timeout })
          }
        } else {
          delay = await native<number>('coreUtility', { method: 'tcping', host: proxy.server, port: proxy.port, timeout })
        }
      } catch (error) {
        delay = 0
        message = error instanceof Error ? error.message : String(error)
      }
    }
    this.decorate({ name } as ControllerProxiesDetail)
    this.histories.set(name, [...(this.histories.get(name) ?? []), { time: new Date().toISOString(), delay }].slice(-20))
    return message ? { delay, message } : { delay }
  }
}
