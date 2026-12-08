/* eslint-disable @typescript-eslint/no-explicit-any */
import { defaultConfig, defaultControledMihomoConfig } from '../main/utils/template'
import { deepMerge } from '../main/utils/merge'
import { mergeProxySettings } from '../main/config/proxy-settings'
import { equalRules } from '../main/core/profile-rule-edits'
import { prepareAndroidProfile, parseProfile, parseOverrideYaml, type AndroidState } from './profile'
import { native, controller, events, installNativeReceiver } from './native'
import { AndroidFeatures } from './features'
import { decryptAgeText, encryptAgeText, isAgeEncryptedText } from '../main/utils/age'
import { isValidProfileInterval, parseProfileUpdateInterval } from '../main/utils/profileInterval'
import { AndroidDelay } from './delay'
import { AndroidWebhook } from './webhook'
import { validateWebhookConfig } from './webhook-shared'

export interface VpnStatus {
  running: boolean
  ready: boolean
  error: string | null
}
interface NativeInfo {
  home: string
  port: number
  secret: string
  version: string
  sdk: number
  insets: { top: number; bottom: number }
}
type Prepared = Awaited<ReturnType<typeof prepareAndroidProfile>>

export class AndroidRuntime {
  state!: AndroidState
  info!: NativeInfo
  status: VpnStatus = { running: false, ready: false, error: null }
  prepared!: Prepared
  private queue: Promise<unknown> = Promise.resolve()
  private pickedFiles = new Map<string, string>()
  private pickedNames = new Map<string, string>()
  private pickedBlobs = new Map<string, File>()
  readonly features = new AndroidFeatures(this)
  readonly delays = new AndroidDelay(this)
  readonly webhooks = new AndroidWebhook(this)
  private logs: ControllerLog[] = []
  private logSeq = 0
  private lastAutoReloadAt = 0
  private scriptLogs = new Map<string, string>()
  private persistedState: string | null = null
  private pendingImport?: { type: 'profile' | 'override'; url: string; name?: string }
  private streamState = { connections: false, logsLive: false, siderVisible: true }

  async initialize(background = false): Promise<void> {
    installNativeReceiver()
    const [info, saved] = await Promise.all([
      native<NativeInfo>('info'),
      native<string | null>('readState')
    ])
    this.info = info
    this.persistedState = saved
    const defaults: AndroidState = {
      app: {
        ...structuredClone(defaultConfig),
        notificationMode: 'toast',
        tunCardStatus: 'col-span-2',
        useSubStore: false,
        autoCheckUpdate: false,
        disableTray: true,
        showFloatingWindow: false,
        autoLightweightMode: undefined,
        displayIcon: true,
        networkDetectionBypass: [],
        saveLogs: false,
        delayTestConcurrency: 8
      },
      controlled: {
        ...structuredClone(defaultControledMihomoConfig),
        tun: {
          ...(defaultControledMihomoConfig.tun ?? {}),
          stack: 'gvisor'
        }
      },
      profiles: { items: [] },
      profileData: {},
      overrides: { items: [] },
      overrideData: {},
      ruleEdits: {},
      selectedGroups: {}
    }
    this.state = saved ? deepMerge(defaults, JSON.parse(saved)) : defaults
    Object.assign(this.state.app, {
      disableTray: true,
      core: 'mihomo',
      autoLightweight: false,
      sysProxy: { ...(this.state.app.sysProxy ?? {}), enable: false }
    })
    this.state.controlled.tun = {
      ...(this.state.controlled.tun ?? {}),
      stack: 'gvisor'
    }
    if (!Array.isArray(this.state.profiles.items) || !Array.isArray(this.state.overrides.items))
      throw new Error('Android 配置数据损坏')
    events.on('android-vpn-status', (_event, status) => {
      this.status = status as VpnStatus
      events.emit('controledMihomoConfigUpdated')
    })
    events.on('mihomoLogs', (_event, value) => {
      const incoming = value as ControllerLog & { id?: string; seq?: number }
      const seq = ++this.logSeq
      incoming.seq = seq
      incoming.id = `seq:${seq}`
      if (!incoming.time) incoming.time = new Date().toLocaleString()
      this.logs.push(incoming)
      const limit = Math.min(10000, Math.max(1, this.state.app.maxLogEntries ?? 500))
      if (this.logs.length > limit) this.logs.splice(0, this.logs.length - limit)
    })
    events.on('android-deep-link', (_event, value) => {
      if (location.search) return
      try {
        const uri = new URL(String(value))
        const url = uri.searchParams.get('url')
        if (!url || !/^https?:\/\//i.test(url)) throw new Error('导入链接必须包含有效的 HTTP/HTTPS 地址')
        const type = uri.host === 'install-override' ? 'override' : 'profile'
        const name = uri.searchParams.get('name') ?? undefined
        this.pendingImport = { type, url, name }
        events.emit(type === 'profile' ? 'show-profile-install-confirm' : 'show-override-install-confirm', { url, name })
      } catch (error) { this.reportError('导入链接无效', error) }
    })
    if (background) {
      this.prepared = await prepareAndroidProfile(this.state, (script, profile, id) => this.runScript(script, profile, id))
      this.status = await native<VpnStatus>('ensureCore')
      events.on('android-state-updated', () => {
        void this.refreshState()
          .then(() => {
            events.emit('appConfigUpdated')
            events.emit('controledMihomoConfigUpdated')
          })
          .catch(() => {})
      })
      return
    }
    await this.mutate(() => undefined)
    this.streamState.connections = events.listenerCount('mihomoConnections') > 0
    events.onListenerChange('mihomoConnections', (count) => {
      const connections = count > 0
      if (this.streamState.connections === connections) return
      this.streamState.connections = connections
      void this.watch().catch(() => {})
    })
    await this.watch()
    await native('scheduleMaintenance')
    setInterval(() => { if (!document.hidden) void this.maintenance() }, 60_000)
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden)
        void native<VpnStatus>('status')
          .then((status) => {
            this.status = status
            events.emit('android-vpn-status', status)
            void this.refreshState().then(() => this.notify())
          })
          .catch(() => {})
    })
  }

  confirmImport(confirmed: boolean): void {
    const pending = this.pendingImport
    this.pendingImport = undefined
    if (!confirmed || !pending) return
    const item = { type: 'remote', url: pending.url, name: pending.name,
      ...(pending.type === 'override' ? { ext: new URL(pending.url).pathname.endsWith('.js') ? 'js' : 'yaml' } : {}) }
    void this.invoke(pending.type === 'profile' ? 'addProfileItem' : 'addOverrideItem', item).catch((error) => this.reportError('导入失败', error))
  }

  private async refreshState(): Promise<void> {
    const saved = await native<string | null>('readState')
    if (saved && saved !== this.persistedState) {
      this.state = JSON.parse(saved)
      this.persistedState = saved
      this.prepared = await prepareAndroidProfile(this.state, (script, profile, id) => this.runScript(script, profile, id))
    }
  }

  reportError(title: string, error: unknown): void {
    const payload = { title, body: error instanceof Error ? error.message : String(error), variant: 'danger' }
    if (this.state.app.notificationMode === 'toast') events.emit('app-notification', payload)
    else void native<boolean>('notification', payload).then((shown) => { if (!shown) events.emit('app-notification', payload) }).catch(() => events.emit('app-notification', payload))
  }

  async maintenance(): Promise<void> {
    await this.refreshState()
    for (const item of [...this.state.profiles.items]) {
      if (item.type !== 'remote' || item.autoUpdate === false || !isValidProfileInterval(item.interval)) continue
      const key = `profile:${item.id}`
      if (Date.now() - Math.max(item.updated ?? 0, this.state.maintenance?.[key] ?? 0) < item.interval * 60000) continue
      try { await this.invoke('addProfileItem', item) } catch (error) { this.reportError(`${item.name} 自动更新失败`, error) }
      await this.mutate((state) => { (state.maintenance ??= {})[key] = Date.now() }, false)
    }
    await this.features.maintenance()
    await this.features.flushGist().catch((error) => this.reportError('Gist 同步失败', error))
    await this.webhooks.flush()
  }

  private watch(reconnect?: 'mihomoLogs' | 'mihomoConnections'): Promise<unknown> {
    return native('watch', {
      interval: this.state.app.connectionInterval ?? 500,
      level: this.state.app.realtimeLogLevel || this.state.controlled['log-level'] || 'info',
      maxLogEntries: this.state.app.maxLogEntries ?? 500,
      connections: this.streamState.connections,
      logsLive: this.streamState.logsLive,
      siderVisible: this.streamState.siderVisible,
      ...(reconnect ? { reconnect } : {})
    })
  }

  setRouteStreamState(next: { logsLive: boolean; siderVisible: boolean }): void {
    if (
      this.streamState.logsLive === next.logsLive &&
      this.streamState.siderVisible === next.siderVisible
    ) {
      return
    }
    this.streamState.logsLive = next.logsLive
    this.streamState.siderVisible = next.siderVisible
    void this.watch().catch(() => {})
  }

  private appearance(): void {
    document.documentElement.dataset.androidReducedMotion = String(Boolean(this.state.app.disableAnimation))
    const theme = this.state.app.appTheme ?? 'system'
    const dark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)
    void native('appearance', { dark }).catch(() => {})
  }

  private notify(): void {
    for (const event of [
      'appConfigUpdated',
      'controledMihomoConfigUpdated',
      'profileConfigUpdated',
      'overrideConfigUpdated',
      'groupsUpdated',
      'rulesUpdated'
    ])
      events.emit(event)
  }
  private options(state = this.state): Record<string, unknown> {
    return {
      ipv6: state.controlled.ipv6 !== false,
      mtu: state.controlled.tun?.mtu ?? 1500,
      stack: 'gvisor',
      workDir: state.app.diffWorkDir ? state.profiles.current : undefined,
      outboundInterface: state.controlled['interface-name'] ?? ''
    }
  }
  private async runScript(
    script: string,
    profile: MihomoConfig,
    id: string
  ): Promise<MihomoConfig> {
    const worker = new Worker(new URL('./override-worker.ts', import.meta.url), { type: 'module' })
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('覆写脚本执行超时')), 10_000)
        worker.onmessage = (event): void => {
          if (event.data.fetchId) {
            void native('fetch', event.data.params)
              .then((result) => worker.postMessage({ fetchId: event.data.fetchId, result }))
              .catch((error) =>
                worker.postMessage({ fetchId: event.data.fetchId, error: String(error) })
              )
            return
          }
          clearTimeout(timer)
          this.scriptLogs.set(id, (event.data.logs ?? []).join('\n'))
          if (event.data.error) reject(new Error(event.data.error))
          else resolve(event.data.profile)
        }
        worker.onerror = (event): void => {
          clearTimeout(timer)
          reject(new Error(event.message))
        }
        worker.postMessage({ script, profile })
      })
    } finally {
      worker.terminate()
    }
  }
  mutate(change: (state: AndroidState) => unknown | Promise<unknown>, reload = true, forceCore = false): Promise<unknown> {
    const task = this.queue.then(async () => {
      await this.refreshState()
      const next = structuredClone(this.state)
      const result = await change(next)
      if (!reload) {
        await native('saveState', { state: JSON.stringify(next), expectedState: this.persistedState })
        this.persistedState = JSON.stringify(next)
        this.state = next
        this.appearance()
        this.notify()
        return result
      }
      const prepared = await prepareAndroidProfile(next, (script, profile, id) =>
        this.runScript(script, profile, id)
      )
      this.status = await native<VpnStatus>('commit', {
        state: JSON.stringify(next),
        expectedState: this.persistedState,
        forceCore,
        yaml: prepared.yaml,
        options: this.options(next)
      })
      this.state = next
      this.persistedState = JSON.stringify(next)
      this.info = await native<NativeInfo>('info')
      this.prepared = prepared
      this.appearance()
      const { proxies } = await controller<ControllerProxies>('/proxies')
      for (const [group, name] of Object.entries(next.selectedGroups ?? {})) {
        const detail = proxies[group] as ControllerGroupDetail | undefined
        if (detail?.all?.includes(name))
          await controller(`/proxies/${encodeURIComponent(group)}`, 'PUT', { name })
      }
      this.notify()
      this.features.scheduleGist()
      return result
    })
    this.queue = task.catch(() => {})
    return task
  }

  async download(
    url: string,
    useProxy = false,
    userAgent?: string,
    fingerprint?: string
  ): Promise<{ text: string; headers: Record<string, string> }> {
    return native('fetch', {
      url,
      useProxy,
      proxyPort: this.state.controlled['mixed-port'] ?? 7890,
      proxyAuth: this.state.controlled.authentication?.[0],
      userAgent: userAgent || this.state.app.userAgent || `Sparkle/${this.info.version} Android`
      , fingerprint
    })
  }
  async readFile(path: string): Promise<string> {
    if (this.pickedFiles.has(path)) return this.pickedFiles.get(path)!
    const blob = this.pickedBlobs.get(path)
    if (blob) {
      const text = await blob.text()
      this.pickedFiles.set(path, text)
      return text
    }
    return native<string>('readTextFile', { path })
  }
  registerFile(file: File): string {
    const id = `picked:${crypto.randomUUID()}/${file.name}`
    this.pickedNames.set(id, file.name)
    this.pickedBlobs.set(id, file)
    return id
  }
  pickedName(path: string): string | undefined { return this.pickedNames.get(path) }
  private pickFile(extensions: string[]): Promise<string[] | undefined> {
    return new Promise((resolve, reject) => {
      const input = document.createElement('input')
      input.type = 'file'
      input.accept = extensions.map((ext) => `.${ext}`).join(',')
      input.oncancel = (): void => {
        input.remove()
        resolve(undefined)
      }
      input.onchange = (): void => {
        const file = input.files?.[0]
        if (!file) {
          input.remove()
          resolve(undefined)
          return
        }
        const id = this.registerFile(file)
        if (file.size > 16 * 1024 * 1024) {
          input.remove()
          reject(new Error('文件超过 16 MB'))
          return
        }
        void file
          .text()
          .then((text) => {
            this.pickedFiles.set(id, text)
            resolve([id])
          })
          .catch(reject)
          .finally(() => input.remove())
      }
      input.click()
    })
  }
  private parseContentDispositionFilename(header?: string): string | undefined {
    if (!header) return undefined
    const utfMatch = header.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i)
    if (utfMatch?.[1]) {
      try {
        return decodeURIComponent(utfMatch[1].trim().replace(/^["']|["']$/g, '')) || undefined
      } catch {
        return utfMatch[1].trim() || undefined
      }
    }
    const plainMatch = header.match(/filename\s*=\s*"?([^";]+)"?/i)
    return plainMatch?.[1]?.trim() || undefined
  }
  private async importProfile(
    state: AndroidState,
    partial: Partial<ProfileItem>
  ): Promise<void> {
    const old = partial.id ? state.profiles.items.find((item) => item.id === partial.id) : undefined
    const item = {
      ...old,
      ...partial,
      id: partial.id || crypto.randomUUID(),
      name: partial.name || old?.name || '配置',
      type: partial.type || old?.type || 'local',
      updated: Date.now()
    } as ProfileItem
    let text: string
    if (item.type === 'remote') {
      if (!item.url) throw new Error('订阅 URL 不能为空')
      let url = item.url
      if (item.substore) {
        const parsed = new URL(`${await this.features.substoreBase()}${item.url}`)
        parsed.searchParams.set('target', 'ClashMeta')
        parsed.searchParams.set('noCache', 'true')
        url = parsed.href
      }
      const result = await this.download(url, item.useProxy && !item.substore, item.ua, item.fingerprint)
      text = result.text
      if (!partial.name || partial.name === 'Remote File') {
        const parsedName = this.parseContentDispositionFilename(result.headers['content-disposition'])
        if (parsedName) item.name = parsedName
      }
      const interval = parseProfileUpdateInterval(result.headers['profile-update-interval'])
      if (interval !== undefined) { item.interval = interval; item.locked = true }
      const home = result.headers['profile-web-page-url']
      if (home && /^https?:\/\//i.test(home)) item.home = home
      const usage = result.headers['subscription-userinfo']
      if (usage) {
        const entries = usage
          .split(';')
          .map((part) => part.trim())
          .filter((part) => part.includes('='))
          .map((part) => {
            const [key, value] = part.split('=')
            return [key.trim(), Number.parseInt(value.trim(), 10)] as const
          })
          .filter(([key, value]) => key.length > 0 && Number.isFinite(value))
        item.extra = Object.fromEntries(entries) as unknown as SubscriptionUserInfo
      }
    } else if (typeof partial.file === 'string') {
      text = partial.file.startsWith('picked:') ? await this.readFile(partial.file) : partial.file
      delete item.file
    } else {
      text =
        state.profileData[item.id] ?? 'proxies: []\nproxy-groups: []\nrules: ["MATCH,DIRECT"]\n'
    }
    if (isAgeEncryptedText(text)) text = await decryptAgeText(text, item.ageIdentity)
    if (item.verify !== false) parseProfile(text)
    state.profileData[item.id] = item.ageRecipient ? await encryptAgeText(text, item.ageRecipient) : text
    if (old) state.profiles.items[state.profiles.items.indexOf(old)] = item
    else state.profiles.items.push(item)
    state.profiles.current ??= item.id
  }

  private async groups(): Promise<ControllerMixedGroup[]> {
    if (this.state.controlled.mode === 'direct') return []
    const { proxies } = await controller<ControllerProxies>('/proxies')
    const providers = await controller<ControllerProxyProviders>('/providers/proxies')
    const available = { ...proxies }
    for (const [providerName, provider] of Object.entries(providers.providers))
      for (const proxy of provider.proxies ?? [])
        available[proxy.name] = { ...proxy, 'provider-name': providerName }
    const order = (this.prepared.profile['proxy-groups'] ?? []).map((group) => group.name)
    if (!order.includes('GLOBAL') && proxies.GLOBAL) order.push('GLOBAL')
    const hidden = new Set(this.prepared.postProxyNames)
    const groups: ControllerMixedGroup[] = []
    for (const name of order) {
      const group = proxies[name] as ControllerGroupDetail | undefined
      if (!group || !Array.isArray(group.all) || group.hidden) continue
      groups.push({
        ...group,
        all: group.all
          .filter((name) => !hidden.has(name))
          .map((name) => available[name] ? this.delays.decorate(available[name]) : undefined)
          .filter(Boolean),
        testUrl: this.prepared.profile['proxy-groups']?.find((item) => item.name === name)?.url
      })
    }
    if (this.state.controlled.mode === 'global')
      groups.sort((a, b) => Number(b.name === 'GLOBAL') - Number(a.name === 'GLOBAL'))
    return groups
  }

  async invoke(channel: string, ...args: any[]): Promise<any> {
    const handlers: Record<string, (...values: any[]) => any> = {
      platform: () => 'android',
      getVersion: () => this.info.version,
      getUserAgent: () => `Sparkle/${this.info.version} Android`,
      readImageFileDataURL: async (path) => {
        const file = this.pickedBlobs.get(path)
        if (!file) return native('readImage', { path })
        return new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result))
          reader.onerror = () => reject(reader.error)
          reader.readAsDataURL(file)
        })
      },
      getAppConfig: () => structuredClone(this.state.app),
      patchAppConfig: async (patch) => {
        if (patch.webhook) validateWebhookConfig(patch.webhook)
        if (patch.pauseSSID?.length && !(await native<boolean>('wifiPermission'))) throw new Error('按 Wi-Fi SSID 暂停需要精确位置权限，并开启系统位置服务')
        const reload = ['preProxy', 'postProxy', 'controlDns', 'controlSniff', 'diffWorkDir', 'disableSystemCA', 'disableEmbedCA'].some((key) => key in patch)
        await this.mutate((state) => {
          state.app = deepMerge(state.app, patch)
        }, reload)
        if (reload) this.lastAutoReloadAt = Date.now()
        if ('connectionInterval' in patch || 'realtimeLogLevel' in patch || 'maxLogEntries' in patch)
          await this.watch()
        if (['githubToken','gistSyncEnabled','gistEncrypted','gistAgeRecipient'].some((key) => key in patch)) this.features.scheduleGist()
        return this.state.app
      },
      updateProxySettings: async (patch) => {
        await this.mutate((state) => {
          state.app = mergeProxySettings(state.app, patch, {
            preProxy: defaultConfig.preProxy!,
            postProxy: defaultConfig.postProxy!
          })
        })
        return this.state.app
      },
      getControledMihomoConfig: () => ({
        ...structuredClone(this.state.controlled),
        secret:
          this.state.controlled.secret ||
          (this.state.controlled['external-controller'] ? this.info.secret : ''),
        tun: { ...this.state.controlled.tun, enable: this.status.running }
      }),
      patchControledMihomoConfig: async (patch) => {
        const enabled = patch.tun?.enable
        await this.mutate((state) => {
          if (patch.dns?.['nameserver-policy']) {
            state.controlled.dns = state.controlled.dns || {}
            state.controlled.dns['nameserver-policy'] = patch.dns['nameserver-policy']
          }
          if (patch.dns?.['proxy-server-nameserver-policy']) {
            state.controlled.dns = state.controlled.dns || {}
            state.controlled.dns['proxy-server-nameserver-policy'] =
              patch.dns['proxy-server-nameserver-policy']
          }
          if (patch.dns?.['use-hosts'] || 'hosts' in patch) {
            state.controlled.hosts = patch.hosts
          }
          state.controlled = deepMerge(state.controlled, patch)
          if (state.controlled.tun) {
            state.controlled.tun.enable = false
            state.controlled.tun.stack = 'gvisor'
          }
        })
        this.lastAutoReloadAt = Date.now()
        if (typeof enabled === 'boolean' && enabled !== this.status.running)
          await this.invoke(enabled ? 'androidStartVpn' : 'androidStopVpn')
      },
      setOutboundMode: (mode) =>
        this.mutate((state) => {
          state.controlled.mode = mode
        }),
      patchMihomoConfig: async (patch) => {
        const merged = deepMerge(structuredClone(this.state.controlled), patch)
        if (JSON.stringify(merged) === JSON.stringify(this.state.controlled)) return
        await this.mutate((state) => {
          state.controlled = deepMerge(state.controlled, patch)
        })
      },
      getProfileConfig: () => structuredClone(this.state.profiles),
      getCurrentProfileItem: () => {
        const id = this.state.profiles.current
        if (!id || id === 'default') return { id: 'default', type: 'local', name: '空白订阅' }
        return (
          this.state.profiles.items.find((item) => item.id === id) || {
            id: 'default',
            type: 'local',
            name: '空白订阅'
          }
        )
      },
      getProfileItem: (id) => {
        const targetId = id ?? this.state.profiles.current
        if (!targetId || targetId === 'default') return { id: 'default', type: 'local', name: '空白订阅' }
        return this.state.profiles.items.find((item) => item.id === targetId)
      },
      setProfileConfig: (config) => {
        const reload = config.current !== this.state.profiles.current
        return this.mutate((state) => {
          state.profiles = config
        }, reload)
      },
      changeCurrentProfile: (id) =>
        this.mutate((state) => {
          if (!state.profileData[id]) throw new Error('找不到配置')
          state.profiles.current = id
        }),
      addProfileItem: (item) => this.mutate((state) => this.importProfile(state, item)),
      updateProfileItem: async (item) => {
        const old = this.state.profiles.items.find((i) => i.id === item.id)
        if (!old) throw new Error('找不到配置')
        const keyChanged =
          old.ageRecipient !== item.ageRecipient || old.ageIdentity !== item.ageIdentity
        const overrideChanged =
          JSON.stringify(old.override ?? []) !== JSON.stringify(item.override ?? [])
        const reload = item.id === this.state.profiles.current && (keyChanged || overrideChanged)
        await this.mutate(async (state) => {
          const index = state.profiles.items.findIndex((i) => i.id === item.id)
          if (index < 0) throw new Error('找不到配置')
          const prev = state.profiles.items[index]
          if (keyChanged && state.profileData[item.id] !== undefined) {
            let plain: string
            try {
              plain = isAgeEncryptedText(state.profileData[item.id])
                ? await decryptAgeText(state.profileData[item.id], prev.ageIdentity)
                : state.profileData[item.id]
            } catch {
              plain = await decryptAgeText(state.profileData[item.id], item.ageIdentity)
            }
            state.profileData[item.id] = item.ageRecipient
              ? await encryptAgeText(plain, item.ageRecipient)
              : plain
          }
          state.profiles.items[index] = { ...prev, ...item }
        }, reload)
      },
      removeProfileItem: (id) =>
        this.mutate((state) => {
          state.profiles.items = state.profiles.items.filter((item) => item.id !== id)
          delete state.profileData[id]
          delete state.ruleEdits[id]
          if (state.profiles.current === id) state.profiles.current = state.profiles.items[0]?.id
        }),
      getProfileStr: async (id) => {
        const key = id ?? this.state.profiles.current ?? ''
        const text = this.state.profileData[key] ?? ''
        const item = this.state.profiles.items.find((item) => item.id === key)
        return isAgeEncryptedText(text) ? decryptAgeText(text, item?.ageIdentity) : text
      },
      setProfileStr: (id, text) =>
        this.mutate(async (state) => {
          parseProfile(text)
          const item = state.profiles.items.find((item) => item.id === id)
          state.profileData[id] = item?.ageRecipient ? await encryptAgeText(text, item.ageRecipient) : text
        }),
      getRuntimeConfig: () => structuredClone(this.prepared.profile),
      getRuntimeConfigStr: () => this.prepared.yaml,
      getRawProfileStr: () => this.prepared.rawYaml,
      getCurrentProfileStr: () => this.prepared.parsedYaml,
      getOverrideProfileStr: () => this.prepared.overriddenYaml,
      getRuleEditorState: () => structuredClone(this.prepared.editor),
      setCurrentProfileRules: async (rules: string[], editor: RuleEditorState) => {
        await this.mutate((state) => {
          if (
            editor.current !== state.profiles.current ||
            !equalRules(editor.rules, this.prepared.rules)
          )
            throw new Error('配置或规则已更改，请重新打开编辑器')
          state.ruleEdits[editor.current ?? ''] = { base: this.prepared.baseRules, rules }
        })
        return this.prepared.rules
      },
      getOverrideConfig: () => structuredClone(this.state.overrides),
      setOverrideConfig: (config) => {
        const activeGlobals = (items: OverrideItem[]): string[] =>
          items.filter((i) => i.global).map((i) => i.id)
        const reload =
          JSON.stringify(activeGlobals(config.items ?? [])) !==
          JSON.stringify(activeGlobals(this.state.overrides.items))
        return this.mutate((state) => {
          state.overrides = config
        }, reload)
      },
      getOverrideItem: (id) => this.state.overrides.items.find((item) => item.id === id),
      addOverrideItem: async (partial) => {
        const currentOverrides =
          this.state.profiles.items.find((i) => i.id === this.state.profiles.current)?.override ?? []
        const wasActive =
          Boolean(partial.global) ||
          Boolean(partial.id && currentOverrides.includes(partial.id)) ||
          Boolean(this.state.overrides.items.find((i) => i.id === partial.id)?.global)
        await this.mutate(async (state) => {
          const old = partial.id
            ? state.overrides.items.find((i) => i.id === partial.id)
            : undefined
          const item: OverrideItem = {
            ...old,
            ...partial,
            id: partial.id || crypto.randomUUID(),
            name: partial.name || old?.name || '覆写',
            type: partial.type || old?.type || 'local',
            ext: partial.ext || old?.ext || 'yaml',
            updated: Date.now()
          } as OverrideItem
          let text: string
          if (item.type === 'remote' && item.url) {
            const useProxy = Boolean(state.controlled['mixed-port'])
            text = (await this.download(item.url, useProxy, undefined, item.fingerprint)).text
          } else if (typeof partial.file === 'string') {
            text = partial.file.startsWith('picked:')
              ? await this.readFile(partial.file)
              : partial.file
            delete item.file
          } else {
            text =
              state.overrideData[item.id] ??
              (item.ext === 'yaml' ? '{}' : 'function main(config) { return config }')
          }
          if (item.ext === 'yaml') parseOverrideYaml(text)
          if (old) state.overrides.items[state.overrides.items.indexOf(old)] = item
          else state.overrides.items.push(item)
          state.overrideData[item.id] = text
        }, wasActive)
      },
      updateOverrideItem: (item) => {
        const old = this.state.overrides.items.find((i) => i.id === item.id)
        const reload = Boolean(old && Boolean(old.global) !== Boolean(item.global))
        return this.mutate((state) => {
          const index = state.overrides.items.findIndex((i) => i.id === item.id)
          if (index < 0) throw new Error('找不到覆写')
          state.overrides.items[index] = { ...state.overrides.items[index], ...item }
        }, reload)
      },
      removeOverrideItem: (id) =>
        this.mutate((state) => {
          state.overrides.items = state.overrides.items.filter((item) => item.id !== id)
          delete state.overrideData[id]
        }),
      getOverride: (id, ext) =>
        ext === 'log'
          ? (this.scriptLogs.get(id) ?? '尚无执行记录')
          : (this.state.overrideData[id] ?? ''),
      setOverride: (id, ext, text) =>
        this.mutate((state) => {
          if (ext === 'yaml') parseOverrideYaml(text)
          state.overrideData[id] = text
        }),
      restartCore: () => {
        if (Date.now() - this.lastAutoReloadAt < 1500) {
          this.lastAutoReloadAt = 0
          return Promise.resolve()
        }
        return this.mutate(() => undefined, true, true)
      },
      androidVpnStatus: () => native('status'),
      androidStartVpn: async () => {
        this.status = await native<VpnStatus>('startVpn', { options: this.options() })
        events.emit('android-vpn-status', this.status)
        return this.status
      },
      androidStopVpn: async () => {
        this.status = await native<VpnStatus>('stopVpn')
        events.emit('android-vpn-status', this.status)
        return this.status
      },
      stopCore: () => handlers.androidStopVpn(),
      mihomoVersion: () => controller('/version'),
      mihomoConfig: () => controller('/configs'),
      mihomoRules: () => controller('/rules'),
      mihomoProxies: async () => {
        const result = await controller<ControllerProxies>('/proxies')
        return { proxies: Object.fromEntries(Object.entries(result.proxies).map(([key, proxy]) => [key, this.delays.decorate(proxy)])) }
      },
      mihomoGroups: () => this.groups(),
      mihomoProxyProviders: async () => {
        const result = await controller<ControllerProxyProviders>('/providers/proxies')
        for (const provider of Object.values(result.providers)) if (provider.proxies) provider.proxies = provider.proxies.map((proxy) => this.delays.decorate(proxy))
        return result
      },
      mihomoRuleProviders: () => controller('/providers/rules'),
      mihomoUpdateProxyProviders: (name) =>
        controller(`/providers/proxies/${encodeURIComponent(name)}`, 'PUT'),
      mihomoUpdateRuleProviders: (name) =>
        controller(`/providers/rules/${encodeURIComponent(name)}`, 'PUT'),
      mihomoChangeProxy: async (group, name) => {
        await controller(`/proxies/${encodeURIComponent(group)}`, 'PUT', { name })
        const reload = Boolean(this.state.app.postProxy?.enable)
        await this.mutate((state) => {
          ;(state.selectedGroups ??= {})[group] = name
        }, reload)
        events.emit('groupsUpdated')
        return controller(`/proxies/${encodeURIComponent(group)}`)
      },
      mihomoUnfixedProxy: async (group) => {
        const result = await controller(`/proxies/${encodeURIComponent(group)}`, 'DELETE')
        const reload = Boolean(this.state.app.postProxy?.enable)
        await this.mutate((state) => {
          delete state.selectedGroups?.[group]
        }, reload)
        events.emit('groupsUpdated')
        return result
      },
      mihomoCloseConnection: (id) => controller(`/connections/${encodeURIComponent(id)}`, 'DELETE'),
      mihomoCloseConnections: async (name) => {
        if (!name) return controller('/connections', 'DELETE')
        const snapshot = await controller<ControllerConnections>('/connections')
        await Promise.all(
          (snapshot.connections ?? [])
            .filter((connection) => connection.chains.includes(name))
            .map((connection) =>
              controller(`/connections/${encodeURIComponent(connection.id)}`, 'DELETE')
            )
        )
        return undefined
      },
      mihomoProxyDelay: (name, url, provider) => {
        if (this.state.app.delayTestMode && this.state.app.delayTestMode !== 'url')
          return this.delays.test(name, provider)
        const query = new URLSearchParams({
          url: url || this.state.app.delayTestUrl || 'https://www.gstatic.com/generate_204',
          timeout: String(this.state.app.delayTestTimeout ?? 5000)
        })
        const path = provider
          ? `/providers/proxies/${encodeURIComponent(provider)}/${encodeURIComponent(name)}/healthcheck`
          : `/proxies/${encodeURIComponent(name)}/delay`
        return controller(`${path}?${query}`)
      },
      mihomoGroupDelay: async (group, url) => {
        if (this.state.app.delayTestMode && this.state.app.delayTestMode !== 'url') {
          const groups = await this.groups()
          const targetGroup = groups.find((item) => item.name === group)
          if (!targetGroup) return {}
          const result: ControllerGroupDelay = {}
          const targets = targetGroup.all
          const concurrency = this.state.app.delayTestConcurrency ?? 8
          const workerCount = Math.min(Math.max(1, Math.floor(concurrency)), Math.max(1, targets.length))
          await Promise.all(
            Array.from({ length: workerCount }, async (_, workerIndex) => {
              for (let index = workerIndex; index < targets.length; index += workerCount) {
                const proxy = targets[index]
                const providerName = 'provider-name' in proxy ? proxy['provider-name'] : undefined
                const tested = await this.delays.test(proxy.name, providerName)
                result[proxy.name] = tested.delay ?? 0
              }
            })
          )
          return result
        }
        return controller(
          `/group/${encodeURIComponent(group)}/delay?${new URLSearchParams({ url: url || this.state.app.delayTestUrl || 'https://www.gstatic.com/generate_204', timeout: String(this.state.app.delayTestTimeout ?? 5000) })}`
        )
      },
      mihomoRulesDisable: (rules) => native('coreUtility', { method: 'disable-rules', rules }),
      mihomoUpgradeGeo: () => native('coreUtility', { method: 'upgrade-geo' }),
      mihomoUpgradeUI: () => controller('/upgrade/ui', 'POST'),
      getCachedMihomoLogs: () => [...this.logs],
      clearCachedMihomoLogs: () => {
        this.logs = []
        void native('clearLogBuffer').catch(() => {})
      },
      restartMihomoLogs: () => this.watch('mihomoLogs'),
      restartMihomoConnections: () => this.watch('mihomoConnections'),
      startMonitor: () => this.watch(),
      getFilePath: (extensions) => this.pickFile(extensions),
      readTextFile: (path) => this.readFile(path),
      getFileStr: async (path, key) => {
        const text = await this.readFile(path)
        return isAgeEncryptedText(text) ? decryptAgeText(text, key) : text
      },
      getFilePreviewStr: (path, format) => {
        if (format === 'MrsRule') return native('coreUtility', { method: 'mrs', path })
        return this.readFile(path)
      },
      setFileStr: (path, text) => native('coreUtility', { method: 'write-file', path, text }),
      saveFileStrWithElevation: (path, text) => native('coreUtility', { method: 'write-file', path, text }),
      getImageDataURL: (url) => url,
      getAppName: (path) => native('appName', { package: path }),
      setNativeTheme: () => this.appearance(),
      showNativeNotification: (payload) => native('notification', payload),
      dismissNativeNotification: (id) => native('dismissNotification', { id }),
      triggerSysProxy: () => undefined,
      openDevTools: () => undefined,
      setTitleBarOverlay: () => undefined,
      isAlwaysOnTop: () => false,
      setAlwaysOnTop: () => undefined,
      alert: (text) => native('alert', { text }),
      quitApp: () => this.features.handlers().notDialogQuit(),
      closeMainWindow: () => native('background'),
      testWebhook: (target) => this.webhooks.test(target)
    }
    const handler = this.features.handlers()[channel] ?? handlers[channel]
    if (!handler) throw new Error(`Android 暂不支持此功能：${channel}`)
    return (await this.webhooks.run(channel, args, () => handler(...args))) ?? undefined
  }
}

export const runtime = new AndroidRuntime()

export function installElectronCompatibility(): void {
  const ipcRenderer = {
    invoke: (channel: string, ...args: unknown[]) => runtime.invoke(channel, ...args),
    on: events.on.bind(events),
    once: events.once.bind(events),
    removeListener: events.removeListener.bind(events),
    removeAllListeners: events.removeAllListeners.bind(events),
    send: (channel: string, ...args: unknown[]): void => {
      if (channel === 'app-notification-detail') void native('alert', { text: args.join('\n') })
      if (channel === 'app-notification-ready') void native('rendererReady')
      if (channel === 'updateFloatingWindow') void native('updateFloating').catch(() => {})
      if (channel === 'profile-install-confirm-result' || channel === 'override-install-confirm-result') runtime.confirmImport(Boolean(args[0]))
    }
  }
  window.electron = { ipcRenderer } as unknown as Window['electron']
  window.api = {
    platform: 'android',
    webUtils: { getPathForFile: (file: File) => runtime.registerFile(file) }
  } as Window['api']
  window.close = (): void => {}
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: (text: string) => native('clipboardWrite', { text }),
      readText: () => native<string>('clipboardRead')
    }
  })
  window.open = ((url?: string | URL): Window | null => {
    if (url) void native('openExternal', { url: String(url) }).catch(() => {})
    return null
  }) as typeof window.open
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    void runtime.invoke('setNativeTheme')
  })
}
