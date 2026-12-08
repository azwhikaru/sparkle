/* eslint-disable @typescript-eslint/no-explicit-any */
import { Buffer } from 'buffer'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { generateAgeKeyPair, ageIdentityToRecipient, encryptAgeText } from '../main/utils/age'
import { darwinDefaultIcon, otherDevicesIcon } from '../main/utils/defaultIcon'
import { normalizeThemeCss } from '../main/utils/theme-css'
import { parseYaml, stringifyYaml } from '../main/utils/yaml'
import { native } from './native'
import type { AndroidRuntime } from './runtime'
import type { AndroidState } from './profile'
import { cronDue } from './cron'

type HttpResult = { text: string; status: number; headers: Record<string, string>; base64?: string }

export class AndroidFeatures {
  private gistTimer?: ReturnType<typeof setTimeout>
  private gistQueue: Promise<unknown> = Promise.resolve()
  private release?: { tag_name: string; body: string; assets: { name: string; browser_download_url: string; digest?: string }[] }
  constructor(private runtime: AndroidRuntime) {}

  async substoreBase(): Promise<string> {
    const app = this.runtime.state.app
    if (app.useCustomSubStore && app.customSubStoreUrl) return app.customSubStoreUrl.replace(/\/$/, '')
    return (await native<{ url: string }>('substoreInfo')).url
  }

  async http(url: string, options: Record<string, unknown> = {}): Promise<HttpResult> {
    return native('fetch', { url, ...options })
  }

  private proxyOptions(): Record<string, unknown> {
    const proxyPort = this.runtime.state.controlled['mixed-port'] ?? 0
    return {
      useProxy: Boolean(proxyPort),
      proxyPort,
      proxyAuth: this.runtime.state.controlled.authentication?.[0]
    }
  }

  private async github(
    path: string,
    method = 'GET',
    body?: unknown,
    options: Record<string, unknown> = {}
  ): Promise<any> {
    const token = this.runtime.state.app.githubToken
    const result = await this.http(`https://api.github.com${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...this.proxyOptions(),
      ...options,
      headers: {
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'X-GitHub-Api-Version': '2022-11-28',
        ...((options.headers as Record<string, string> | undefined) ?? {})
      }
    })
    if (result.status >= 400) return undefined
    return result.text ? JSON.parse(result.text) : undefined
  }

  scheduleGist(): void {
    clearTimeout(this.gistTimer)
    if (!this.runtime.state.app.gistSyncEnabled || !this.runtime.state.app.githubToken) return
    this.gistTimer = setTimeout(() => {
      this.gistTimer = undefined
      this.gistQueue = this.gistQueue.catch(() => {}).then(() => this.syncGist()).catch((error) => {
        this.runtime.reportError('Gist 同步失败', error)
      })
    }, 1500)
  }
  async flushGist(): Promise<void> {
    if (!this.gistTimer) { await this.gistQueue; return }
    clearTimeout(this.gistTimer); this.gistTimer = undefined
    await this.gistQueue.catch(() => {})
    await this.syncGist()
  }
  async maintenance(): Promise<void> {
    const app = this.runtime.state.app
    if (!app.useSubStore || app.useCustomSubStore) return
    const tasks = [
      ['sync', app.subStoreBackendSyncCron, '/api/sync/artifacts'],
      ['download', app.subStoreBackendDownloadCron, '/api/utils/backup?action=download'],
      ['upload', app.subStoreBackendUploadCron, '/api/utils/backup?action=upload']
    ]
    for (const [name, cron, path] of tasks) {
      if (!cron) continue
      const now = Date.now(), key = `cron:${name}`
      if (!cronDue(cron, this.runtime.state.maintenance?.[key] ?? now-60000, now)) continue
      try { await this.http(`${await this.substoreBase()}${path}`) }
      catch (error) { this.runtime.reportError(`Sub-Store ${name} 任务失败`, error) }
      await this.runtime.mutate((state) => { (state.maintenance ??= {})[key] = Date.now() }, false)
    }
  }

  private async syncGist(): Promise<string> {
    const { githubToken, gistSyncEnabled, gistEncrypted, gistAgeRecipient } = this.runtime.state.app
    if (!githubToken || !gistSyncEnabled) return ''
    const gists = await this.github('/gists?per_page=100')
    const existing = gists.find((gist: any) => gist.description === 'Auto Synced Sparkle Runtime Config')
    const content = gistEncrypted
      ? await encryptAgeText(this.runtime.prepared.yaml, gistAgeRecipient)
      : this.runtime.prepared.yaml
    const filename = gistEncrypted ? 'sparkle.yaml.age' : 'sparkle.yaml'
    const files: Record<string, unknown> = { [filename]: { content } }
    const stale = gistEncrypted ? 'sparkle.yaml' : 'sparkle.yaml.age'
    if (existing?.files?.[stale]) files[stale] = null
    const gist = await this.github(existing ? `/gists/${existing.id}` : '/gists', existing ? 'PATCH' : 'POST', {
      description: 'Auto Synced Sparkle Runtime Config', public: false, files
    })
    return gist.html_url
  }

  private webdavUrl(filename = ''): string {
    const { webdavUrl, webdavDir = 'sparkle' } = this.runtime.state.app
    if (!webdavUrl) throw new Error('请先填写 WebDAV 地址')
    const url = new URL(webdavUrl.endsWith('/') ? webdavUrl : `${webdavUrl}/`)
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('WebDAV 仅支持 HTTP/HTTPS')
    const parts = [...webdavDir.split('/').filter(Boolean), ...(filename ? [filename] : [])]
    if (parts.some((part) => part === '..' || part === '.' || /[\\/]/.test(part))) throw new Error('WebDAV 路径无效')
    url.pathname += parts.map(encodeURIComponent).join('/')
    return url.href
  }

  private dav(method: string, filename = '', options: Record<string, unknown> = {}): Promise<HttpResult> {
    const { webdavUsername = '', webdavPassword = '' } = this.runtime.state.app
    return this.http(this.webdavUrl(filename), { method, ...options, headers: {
      Authorization: `Basic ${Buffer.from(`${webdavUsername}:${webdavPassword}`).toString('base64')}`,
      ...(options.headers as object ?? {})
    } })
  }

  private async archive(): Promise<Uint8Array> {
    const state = this.runtime.state
    const cache = await native<Record<string, string>>('substoreCache')
    const entries: Record<string, Uint8Array> = {
      'android-state.json': strToU8(JSON.stringify(state)),
      'android-substore.json': strToU8(JSON.stringify(cache)),
      'substore/sub-store.json': strToU8(cache['sub-store'] ?? '{}'),
      'substore/root.json': strToU8(JSON.stringify(Object.fromEntries(Object.entries(cache).filter(([key]) => key !== 'sub-store')))),
      'config.yaml': strToU8(stringifyYaml(state.app)),
      'mihomo.yaml': strToU8(stringifyYaml(state.controlled)),
      'profile.yaml': strToU8(stringifyYaml(state.profiles)),
      'override.yaml': strToU8(stringifyYaml(state.overrides))
    }
    for (const [id, text] of Object.entries(state.profileData)) entries[`profiles/${id}.yaml`] = strToU8(text)
    for (const [id, edits] of Object.entries(state.ruleEdits)) entries[`profiles/${id}.rules.yaml`] = strToU8(stringifyYaml(edits))
    for (const item of state.overrides.items) entries[`override/${item.id}.${item.ext}`] = strToU8(state.overrideData[item.id] ?? '')
    for (const [key, css] of Object.entries(state.themes ?? {})) entries[`themes/${key}`] = strToU8(css)
    return zipSync(entries)
  }

  private unpack(bytes: Uint8Array): Record<string, Uint8Array> {
    let size = 0
    return unzipSync(bytes, { filter: (file) => {
      size += file.originalSize
      if (file.originalSize > 16 * 1024 * 1024 || size > 64 * 1024 * 1024) throw new Error('备份解压内容超过 64 MB')
      if (file.name.startsWith('/') || file.name.split(/[\\/]/).includes('..')) throw new Error('备份文件路径无效')
      return true
    } })
  }

  private async restoreArchive(bytes: Uint8Array): Promise<void> {
    const files = this.unpack(bytes)
    const text = (path: string): string | undefined => files[path] ? strFromU8(files[path]) : undefined
    const restored = text('android-state.json')
    let next: AndroidState
    if (restored) next = JSON.parse(restored)
    else {
      if (!files['profile.yaml'] || !files['config.yaml']) throw new Error('不是 Sparkle 备份')
      next = {
        app: parseYaml(text('config.yaml')!), controlled: parseYaml(text('mihomo.yaml') ?? '{}'),
        profiles: parseYaml(text('profile.yaml')!), overrides: parseYaml(text('override.yaml') ?? 'items: []'),
        profileData: {}, overrideData: {}, ruleEdits: {}, themes: {}
      }
      for (const item of next.profiles.items) {
        next.profileData[item.id] = text(`profiles/${item.id}.yaml`) ?? '{}'
        const edits = text(`profiles/${item.id}.rules.yaml`)
        if (edits) next.ruleEdits[item.id] = parseYaml(edits)
      }
      for (const item of next.overrides.items) next.overrideData[item.id] = text(`override/${item.id}.${item.ext}`) ?? '{}'
      for (const path of Object.keys(files)) if (/^themes\/[^/]+\.css$/.test(path)) next.themes![path.slice(7)] = text(path)!
    }
    if (!Array.isArray(next.profiles?.items) || !Array.isArray(next.overrides?.items) || !next.profileData || !next.overrideData) throw new Error('备份配置不完整')
    // Desktop OS integration settings cannot be restored as Android permissions.
    Object.assign(next.app, {
      disableTray: true,
      disableGPU: false,
      silentStart: false,
      autoLightweight: false,
      core: 'mihomo',
      sysProxy: { ...(next.app.sysProxy ?? {}), enable: false },
      ...(!restored
        ? {
            notificationMode: 'toast',
            tunCardStatus: next.app.tunCardStatus === 'hidden' ? 'hidden' : 'col-span-2'
          }
        : {})
    })
    next.controlled.tun = {
      ...(next.controlled.tun ?? {}),
      stack: 'gvisor'
    }
    await this.runtime.mutate((state) => Object.assign(state, next))
    const cache = text('android-substore.json')
    if (cache) await native('restoreSubstoreCache', { cache: JSON.parse(cache) })
    else if (files['substore/sub-store.json']) await native('restoreSubstoreCache', { cache: { ...JSON.parse(text('substore/root.json') ?? '{}'), 'sub-store': text('substore/sub-store.json') } })
    this.applyTheme(next.app.customTheme ?? 'default.css')
  }

  applyTheme(key: string): void {
    let style = document.querySelector<HTMLStyleElement>('#android-custom-theme')
    if (!style) { style = document.createElement('style'); style.id = 'android-custom-theme'; document.head.append(style) }
    style.textContent = normalizeThemeCss(this.runtime.state.themes?.[key] ?? '')
  }

  async checkUpdate(): Promise<AppVersion | undefined> {
    const channel = this.runtime.state.app.updateChannel
    const release = await this.github(
      `/repos/azwhikaru/sparkle/releases/${channel === 'rolling' ? 'tags/rolling' : 'latest'}`,
      'GET',
      undefined,
      { allowStatuses: [404] }
    )
    if (!release || !Array.isArray(release.assets)) {
      this.release = undefined
      return undefined
    }
    this.release = release
    if (!release.assets.some((asset: any) => /\.apk$/i.test(asset.name))) return undefined
    if (String(release.tag_name ?? '').replace(/^v/, '') === this.runtime.info.version) return undefined
    return { version: release.tag_name, changelog: release.body ?? '', tag: release.tag_name } as AppVersion
  }

  handlers(): Record<string, (...args: any[]) => any> {
    const runtime = this.runtime
    return {
      generateAgeKeyPair, ageIdentityToRecipient,
      getGistUrl: () => this.syncGist(),
      resolveThemes: () => [
        { key: 'default.css', label: '默认', content: runtime.state.themes?.['default.css'] ?? '' },
        ...Object.entries(runtime.state.themes ?? {})
          .filter(([key]) => key !== 'default.css')
          .map(([key, css]) => ({
            key,
            label: css.match(/^\/\*\s*(.+?)\s*\*\//)?.[1] ?? key,
            content: css
          }))
      ],
      readTheme: (key) => runtime.state.themes?.[key] ?? '',
      writeTheme: (key, css) => runtime.mutate((state) => { (state.themes ??= {})[key] = css }, false),
      applyTheme: (key) => this.applyTheme(key),
      importThemes: (files: string[]) => runtime.mutate(async (state) => {
        for (const path of files) (state.themes ??= {})[`${Date.now().toString(16)}-${runtime.pickedName(path) ?? 'theme.css'}`] = await runtime.readFile(path)
      }, false),
      fetchThemes: async () => {
        const result = await this.http(
          'https://github.com/UruhaLushia/sparkle-themes/releases/download/latest/themes.zip',
          { binary: true, ...this.proxyOptions() }
        )
        const files = this.unpack(Buffer.from(result.base64!, 'base64'))
        await runtime.mutate((state) => {
          for (const [path, bytes] of Object.entries(files)) if (path.endsWith('.css')) (state.themes ??= {})[path.split('/').pop()!] = strFromU8(bytes)
        }, false)
      },
      webdavBackup: async () => {
        await this.dav('MKCOL', '', { allowStatuses: [405] })
        const filename = `android_${new Date().toISOString().replace('T', '_').replaceAll(':', '-').slice(0,19)}.zip`
        await this.dav('PUT', filename, { bodyBase64: Buffer.from(await this.archive()).toString('base64'), headers: { 'Content-Type': 'application/zip' } })
        return true
      },
      listWebdavBackups: async () => {
        const result = await this.dav('PROPFIND', '', { body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>', headers: { Depth: '1', 'Content-Type': 'application/xml' } })
        const doc = new DOMParser().parseFromString(result.text, 'application/xml')
        if (doc.querySelector('parsererror')) throw new Error('WebDAV 返回的目录格式无效')
        return [...doc.getElementsByTagNameNS('*', 'href')].map((node) => decodeURIComponent((node.textContent ?? '').split('/').pop() ?? '')).filter((name) => name.endsWith('.zip')).sort().reverse()
      },
      webdavRestore: async (filename) => {
        const result = await this.dav('GET', filename, { binary: true })
        await this.restoreArchive(Buffer.from(result.base64!, 'base64'))
      },
      webdavDelete: (filename) => this.dav('DELETE', filename),
      checkUpdate: () => this.checkUpdate(),
      downloadAndInstallUpdate: async () => {
        if (!this.release) await this.checkUpdate()
        const assets = this.release?.assets.filter((asset) => /\.apk$/i.test(asset.name)) ?? []
        const asset = assets.find((item) => /arm64|universal/i.test(item.name)) ?? assets[0]
        if (!asset?.digest?.match(/^sha256:[a-f\d]{64}$/i)) throw new Error('未找到具有 SHA-256 校验信息的 Android 安装包')
        await native('installUpdate', {
          url: asset.browser_download_url,
          sha256: asset.digest.slice(7),
          ...this.proxyOptions()
        })
      },
      cancelUpdate: () => native('cancelUpdate'),
      resetAppConfig: async () => { await runtime.invoke('androidStopVpn'); await native('reset'); location.reload() },
      createHeapSnapshot: () => native('heapSnapshot'),
      relaunchApp: () => location.reload(),
      quitWithoutCore: () => native('background'),
      showFloatingWindow: () => native('showFloating'),
      closeFloatingWindow: () => native('hideFloating'),
      startNetworkDetection: () => native('networkDetection'),
      stopNetworkDetection: () => native('networkDetection'),
      showContextMenu: () => native('showMain'),
      showMainWindow: () => native('showMain'),
      triggerMainWindow: () => native('showMain'),
      notDialogQuit: async () => {
        await runtime.invoke('androidStopVpn')
        await native('hideFloating').catch(() => {})
        await native('finish')
      },
      getIconDataURL: async (path: string) => {
        if (!path) return otherDevicesIcon
        const pkg = path === 'mihomo' ? 'app.sparkle.android' : String(path).split(':')[0]
        if (!pkg) return otherDevicesIcon
        return (await native<string | null>('appIcon', { package: pkg })) || darwinDefaultIcon
      },
      getImageDataURL: async (url: string) => {
        try {
          const res = await this.http(url, {
            binary: true,
            ...this.proxyOptions()
          })
          if (!res.base64) return url
          const mime = res.headers['content-type']?.split(';')[0]?.trim() || 'image/png'
          return `data:${mime};base64,${res.base64}`
        } catch {
          return url
        }
      },
      getInterfaces: () => native('interfaces'),
      enableAutoRun: () => native('autoRun', { enable: true }),
      disableAutoRun: () => native('autoRun', { enable: false }),
      checkAutoRun: () => native('autoRun'),
      openFile: (type, id, ext = 'yaml') => native('shareText', {
        name: `${id}.${ext}`, text: type === 'profile' ? runtime.state.profileData[id] : runtime.state.overrideData[id]
      }),
      copyEnv: async (type) => {
        const port = runtime.state.controlled['mixed-port'] ?? 7890
        const value = `http://127.0.0.1:${port}`
        const text = ['http_proxy','https_proxy','all_proxy'].map((key) => type === 'powershell' ? `$env:${key} = '${value}'` : type === 'cmd' ? `set ${key}=${value}` : type === 'fish' ? `set -x ${key} ${value}` : type === 'nushell' ? `$env.${key} = '${value}'` : `export ${key}='${value}'`).join('\n')
        await native('clipboardWrite', { text })
      },
      subStorePort: async () => (await native<{ port: number }>('substoreInfo')).port,
      subStoreFrontendPort: async () => (await native<{ port: number }>('substoreInfo')).port,
      androidSubstoreUrl: async () => (await native<{ frontend: string }>('substoreInfo')).frontend,
      startSubStoreFrontendServer: () => (runtime.state.app.useSubStore ? native('substoreStart') : undefined),
      startSubStoreBackendServer: () =>
        runtime.state.app.useSubStore && !runtime.state.app.useCustomSubStore
          ? native('substoreStart')
          : undefined,
      stopSubStoreFrontendServer: () => native('substoreStop'),
      stopSubStoreBackendServer: () =>
        runtime.state.app.useSubStore && runtime.state.app.useCustomSubStore
          ? native('substoreStopBackend')
          : native('substoreStop'),
      subStoreSubs: async () => JSON.parse((await this.http(`${await this.substoreBase()}/api/subs`)).text).data,
      subStoreCollections: async () => JSON.parse((await this.http(`${await this.substoreBase()}/api/collections`)).text).data,
      downloadSubStore: async () => {
        for (const [repo, name, type] of [['Sub-Store','sub-store.min.js','backend'], ['Sub-Store-Front-End','dist.zip','frontend']]) {
          const release = await this.github(`/repos/sub-store-org/${repo}/releases/latest`)
          const asset = release.assets.find((item: any) => item.name === name)
          if (!asset?.digest?.match(/^sha256:[a-f\d]{64}$/i)) throw new Error(`缺少 ${name} 的 SHA-256 信息`)
          await native('installSubstoreAsset', {
            type,
            url: asset.browser_download_url,
            sha256: asset.digest.slice(7),
            ...this.proxyOptions()
          })
        }
      }
    }
  }
}
