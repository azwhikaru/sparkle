import { ChildProcess, spawn } from 'child_process'
import { createInterface } from 'readline'
import { dataDir, coreLogPath, mihomoCorePath } from '../utils/dirs'
import { systemCoreOnlyBuild } from '../../shared/build-flags'
import {
  activateProfile,
  getActiveProfile,
  prepareProfile,
  prepareProfileDirectory,
  withProfileMode,
  writePreparedProfile,
  type PreparedProfile
} from './factory'
import { persistProxySettings, withProxySettings } from '../config/app'
import { setProfileRules } from '../config/profileRules'
import { equalRules } from './profile-rule-edits'
import {
  getAppConfig,
  getControledMihomoConfig,
  patchAppConfig,
  patchControledMihomoConfig
} from '../config'
import { app, ipcMain } from 'electron'
import {
  startMihomoTraffic,
  startMihomoConnections,
  startMihomoLogs,
  startMihomoMemory,
  patchMihomoConfig,
  getAxios,
  mihomoChangeProxy,
  mihomoCloseConnections,
  reloadMihomoProfile,
  MihomoReloadError
} from './mihomoApi'
import { readFile, rm, writeFile } from 'fs/promises'
import { mainWindow } from '..'
import path from 'path'
import os from 'os'
import { existsSync } from 'fs'
import { isDeepStrictEqual } from 'node:util'
import { uploadRuntimeConfig } from '../resolve/gistApi'
import { startMonitor } from '../resolve/trafficMonitor'
import {
  getCoreStatus,
  startCore as startServiceCore,
  stopCore as stopServiceCore,
  isServiceConnectionError,
  isServiceUnavailableError,
  type ServiceCoreLaunchProfile
} from '../service/api'
import { serviceStatus } from '../service/manager'
import { clearAppUpdateServiceFallbackPause, getServiceFallbackPolicy } from '../service/fallback'
import { appendAppLog, createLogWritable, setMihomoLogSource } from '../utils/log'
import {
  dismissNotification,
  showNotification,
  type AppNotificationPayload,
  type AppNotificationVariant
} from '../utils/notification'
import { createCoreHookWaiter, createCoreStartupHook } from './startupHook'
import { stopChildProcess } from './process-control'
import { recoverDNS, setPublicDNS, startNetworkDetectionController } from './network'
import { checkProfile } from './profile-check'
import {
  createCoreEnvironment,
  createCoreSpawnArgs,
  createProviderInitializationTracker,
  isControllerListenError,
  isControllerConnectionError,
  isControllerReadyLog,
  isTunPermissionError,
  isUpdaterFinishedLog
} from './startup-chain'
import { createServiceCoreRuntime } from './service-core-runtime'
import {
  emitWebhook,
  flushWebhooks,
  notifyCoreStarted,
  notifyCoreStopped
} from '../resolve/webhook'

const ctlParam = process.platform === 'win32' ? '-ext-ctl-pipe' : '-ext-ctl-unix'

const serviceConnectionRetryInterval = 500
const tailscaleAuthNotificationKeyPrefix = 'tailscale-auth:'
const directCoreLogLineLimit = 16 * 1024

const directCoreState = {
  child: undefined as ChildProcess | undefined,
  retry: 10,
  logLineBuffer: ''
}
let coreOperationQueue = Promise.resolve()
let gistUpload: Promise<void> | undefined
let gistUploadPending = false

function enqueueCoreOperation<T>(operation: () => Promise<T>): Promise<T> {
  const task = coreOperationQueue.then(operation)
  coreOperationQueue = task.then(
    () => {},
    () => {}
  )
  return task
}

const serviceCoreRuntime = createServiceCoreRuntime({
  notifyCoreLog,
  resetDirectCoreRetry: () => {
    directCoreState.retry = 10
  },
  startCore: (detached) => startCore(detached)
})

type CoreLogNotification = AppNotificationPayload & {
  key: string
  name?: string
  variant?: AppNotificationVariant
}

interface CoreLogAction {
  closeName: string
}

interface CoreLogNotificationSource {
  message?: string
  data?: Record<string, string>
  text?: string
}

interface CoreLogNotificationRule {
  match: (source: CoreLogNotificationSource) => CoreLogNotification | CoreLogAction | undefined
}

const notifiedCoreLogKeys = new Set<string>()
const tailscaleAuthNotificationKeysByName = new Map<string, Set<string>>()
const coreLogNotificationRules: CoreLogNotificationRule[] = [
  {
    match: (source) => {
      const doneName =
        source.message === 'tailscale_auth_done'
          ? source.data?.name
          : source.text
            ? parseTailscaleAuthDoneLog(source.text)
            : undefined
      if (doneName) {
        return { closeName: doneName }
      }

      const auth =
        source.message === 'tailscale_auth'
          ? source.data
          : source.text
            ? parseTailscaleAuthLog(source.text)
            : undefined

      const name = auth?.name
      const url = auth?.url
      if (!name || !url) return undefined

      return {
        key: `${tailscaleAuthNotificationKeyPrefix}${url}`,
        name,
        id: `${tailscaleAuthNotificationKeyPrefix}${url}`,
        title: `${name} 需要 Tailscale 认证`,
        body: '点击打开认证链接',
        persistent: true,
        url,
        variant: 'warning'
      }
    }
  }
]

function parseTailscaleAuthLog(line: string): { name: string; url: string } | undefined {
  const prefix = '[Tailscale]('
  const marker = ') To start this tsnet server, restart with TS_AUTHKEY set, or go to: '
  const prefixIndex = line.indexOf(prefix)
  if (prefixIndex < 0) return undefined

  const rest = line.slice(prefixIndex + prefix.length)
  const markerIndex = rest.indexOf(marker)
  if (markerIndex <= 0) return undefined

  const name = rest.slice(0, markerIndex)
  let url = rest.slice(markerIndex + marker.length).trim()
  const urlEnd = findTailscaleAuthUrlEnd(url)
  if (urlEnd >= 0) {
    url = url.slice(0, urlEnd)
  }

  if (!name || (!url.startsWith('http://') && !url.startsWith('https://'))) {
    return undefined
  }

  return { name, url }
}

function parseTailscaleAuthDoneLog(line: string): string | undefined {
  const prefix = '[Tailscale]('
  const marker = ') AuthLoop: state is Starting; done'
  const prefixIndex = line.indexOf(prefix)
  if (prefixIndex < 0) return undefined

  const rest = line.slice(prefixIndex + prefix.length)
  const markerIndex = rest.indexOf(marker)
  if (markerIndex <= 0) return undefined

  return rest.slice(0, markerIndex) || undefined
}

function findTailscaleAuthUrlEnd(url: string): number {
  for (let index = 0; index < url.length; index++) {
    const code = url.charCodeAt(index)
    if (
      code <= 32 ||
      url[index] === '"' ||
      url[index] === "'" ||
      url[index] === '<' ||
      url[index] === '>'
    ) {
      return index
    }
  }

  return -1
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

type ServiceCoreConnectionProbe = {
  reachable: boolean
  running: boolean
  error: unknown
}

async function startMihomoApiStreams(): Promise<void> {
  await startMihomoTraffic()
  await startMihomoConnections()
  await startMihomoLogs()
  await startMihomoMemory()
  directCoreState.retry = 10
}

async function completeCoreInitialization(
  logLevel?: LogLevel,
  child?: ChildProcess
): Promise<void> {
  if (
    child?.pid &&
    child === directCoreState.child &&
    child.exitCode === null &&
    child.signalCode === null
  ) {
    notifyCoreStarted('direct', child.pid)
  }
  const tasks: Promise<unknown>[] = [
    delay(100).then(() => {
      notifyProfileUpdated()
    })
  ]

  if (logLevel) {
    tasks.push(delay(100).then(() => patchMihomoConfig({ 'log-level': logLevel })))
  }

  await Promise.all(tasks)
  setMihomoLogSource('ws')
}

function notifyProfileUpdated(): void {
  mainWindow?.webContents.send('groupsUpdated')
  mainWindow?.webContents.send('rulesUpdated')
}

function scheduleGistUpload(): void {
  gistUploadPending = true
  if (gistUpload) return
  gistUpload = (async () => {
    while (gistUploadPending) {
      gistUploadPending = false
      try {
        await uploadRuntimeConfig()
      } catch (error) {
        await appendAppLog(`[Manager]: upload runtime config failed, ${error}\n`).catch(() => {})
        void showNotification({ title: '同步 Gist 配置失败', body: `${error}`, variant: 'danger' })
      }
    }
  })().finally(() => {
    gistUpload = undefined
    if (gistUploadPending) scheduleGistUpload()
  })
}

async function waitForMihomoReady(isRunning: () => boolean): Promise<void> {
  const timeout = 10000
  const retryInterval = 100
  const startedAt = Date.now()
  let lastError: unknown

  while (Date.now() - startedAt < timeout) {
    if (!isRunning()) throw new Error('内核在控制接口就绪前已退出')
    try {
      const instance = await getAxios()
      await instance.get('/configs', { timeout: 1000 })
      if (!isRunning()) throw new Error('内核在控制接口就绪前已退出')
      return
    } catch (error) {
      if (!isControllerConnectionError(error)) throw error
      lastError = error
      await delay(retryInterval)
    }
  }
  throw new Error(`等待内核控制接口就绪超时：${timeout}ms，${lastError}`)
}

async function waitForServiceCoreConnection(
  initialError: unknown
): Promise<ServiceCoreConnectionProbe> {
  await appendAppLog(
    `[Manager]: Service connection failed, waiting before fallback, ${initialError}\n`
  )

  const fallbackPolicy = getServiceFallbackPolicy()
  const { pausedForAppUpdate, connectionRetryTimeout } = fallbackPolicy

  if (!isServiceConnectionError(initialError) && !pausedForAppUpdate) {
    return { reachable: false, running: false, error: initialError }
  }

  const status = await getServiceStatusAfterConnectionError()
  if (status && status !== 'running') {
    if (!pausedForAppUpdate) {
      await appendAppLog(`[Manager]: Service status is ${status}, fallback immediately\n`)
      return { reachable: false, running: false, error: initialError }
    }
    await appendAppLog(`[Manager]: Service status is ${status} during app update, keep waiting\n`)
  }

  const startedAt = Date.now()
  let lastError = initialError

  while (Date.now() - startedAt < connectionRetryTimeout) {
    await delay(serviceConnectionRetryInterval)

    try {
      await getCoreStatus()
      if (pausedForAppUpdate) {
        await clearAppUpdateServiceFallbackPause()
      }
      return { reachable: true, running: true, error: lastError }
    } catch (error) {
      lastError = error
      if (isServiceUnavailableError(error) && !isServiceConnectionError(error)) {
        if (!pausedForAppUpdate) {
          return { reachable: false, running: false, error }
        }
        continue
      }
      if (!isServiceConnectionError(error)) {
        return { reachable: true, running: false, error }
      }
    }
  }

  await appendAppLog(
    `[Manager]: Service still unavailable after ${connectionRetryTimeout}ms, ${lastError}\n`
  )
  return { reachable: false, running: false, error: lastError }
}

async function getServiceStatusAfterConnectionError(): Promise<
  Awaited<ReturnType<typeof serviceStatus>> | undefined
> {
  try {
    return await serviceStatus()
  } catch (error) {
    await appendAppLog(`[Manager]: query service status failed before fallback, ${error}\n`)
    return undefined
  }
}

export function startCore(detached = false): Promise<Promise<void>[]> {
  return enqueueCoreOperation(async () => {
    try {
      const promises = await startCoreInternal(detached)
      if (!detached) {
        await Promise.all(promises)
        await syncPostProxySelectionInternal().catch((error) =>
          appendAppLog(`[Manager]: Post-proxy selection sync failed, ${error}\n`).catch(() => {})
        )
        scheduleGistUpload()
      }
      return promises
    } catch (error) {
      await appendAppLog(`[Manager]: Core startup failed, ${error}\n`).catch(() => {})
      await stopCoreInternal()
      throw error
    }
  })
}

async function startCoreInternal(
  detached = false,
  prepared?: PreparedProfile,
  validated = false,
  alreadyStopped = false
): Promise<Promise<void>[]> {
  const candidate = prepared ?? (await prepareProfile())
  const { appConfig, controlledConfig, current } = candidate
  const {
    core = 'mihomo',
    corePermissionMode = 'elevated',
    serviceRunMode = 'auto',
    serviceCpuAffinity = [],
    coreStartupMode = 'post-up',
    autoSetDNSMode = 'none',
    diffWorkDir = false,
    mihomoCpuPriority = 'PRIORITY_NORMAL',
    saveLogs = true,
    maxLogFileSizeMB = 20,
    disableLoopbackDetector = false,
    disableEmbedCA = false,
    disableSystemCA = false,
    disableNftables = false,
    safePaths = []
  } = appConfig
  const { 'log-level': logLevel, tun } = controlledConfig
  const useServiceCore = corePermissionMode === 'service' && !detached

  let corePath: string
  try {
    corePath = mihomoCorePath(core)
  } catch (error) {
    if (core === 'system' && !systemCoreOnlyBuild) {
      await patchAppConfig({ core: 'mihomo' })
      return startCoreInternal(
        detached,
        { ...candidate, appConfig: { ...candidate.appConfig, core: 'mihomo' } },
        false,
        alreadyStopped
      )
    }
    throw error
  }

  if (!validated && (useServiceCore || detached)) {
    await checkProfile(candidate, corePath)
  }
  await prepareProfileDirectory(candidate)
  let serviceCoreRunning = false
  if (useServiceCore && !alreadyStopped) {
    try {
      await getCoreStatus()
      serviceCoreRunning = true
    } catch (error) {
      if (isServiceUnavailableError(error)) {
        const probe = await waitForServiceCoreConnection(error)
        if (!probe.reachable) {
          return fallbackToElevatedCore(probe.error)
        }
        serviceCoreRunning = probe.running
      }
    }
  }
  if (!serviceCoreRunning && !alreadyStopped) {
    await stopCoreInternal()
  }
  if (!serviceCoreRunning) await writePreparedProfile(candidate)
  setMihomoLogSource('out')
  if (tun?.enable && autoSetDNSMode !== 'none') {
    try {
      await setPublicDNS()
    } catch (error) {
      await appendAppLog(`[Manager]: set dns failed, ${error}\n`)
    }
  }
  const env = createCoreEnvironment({
    disableLoopbackDetector,
    disableEmbedCA,
    disableSystemCA,
    disableNftables,
    safePaths
  })

  let initialized = false
  const coreHook =
    !useServiceCore && !detached && coreStartupMode === 'post-up'
      ? await createCoreStartupHook()
      : undefined
  const hookWaiter = coreHook ? createCoreHookWaiter(coreHook) : undefined
  if (coreHook) {
    await appendAppLog(
      `[Manager]: Core startup mode: post-up, post-up command: ${coreHook.postUpCommand}\n`
    )
  } else if (!detached) {
    await appendAppLog(`[Manager]: Core startup mode: log\n`)
  }

  const spawnArgs = createCoreSpawnArgs({
    current,
    diffWorkDir,
    ctlParam,
    coreHook
  })

  if (useServiceCore) {
    const serviceProfile: ServiceCoreLaunchProfile = {
      core_path: corePath,
      skip_hardening: systemCoreOnlyBuild || core === 'system',
      args: spawnArgs,
      mode: serviceRunMode,
      safe_paths: safePaths,
      cpu_affinity: serviceCpuAffinity,
      env,
      mihomo_cpu_priority: mihomoCpuPriority,
      log_path: coreLogPath(),
      save_logs: saveLogs,
      max_log_file_size_mb: maxLogFileSizeMB
    }

    await appendAppLog(`[Manager]: Core permission mode: service\n`)
    serviceCoreRuntime.resumeAutoResume()
    serviceCoreRuntime.ensureEventHandler()
    serviceCoreRuntime.beginStartup()
    try {
      await serviceCoreRuntime.startEventStream()
      if (!serviceCoreRunning) {
        await startServiceCore(serviceProfile)
      }
      serviceCoreRuntime.setManaged(true)
    } catch (error) {
      if (isServiceUnavailableError(error)) {
        const probe = await waitForServiceCoreConnection(error)
        if (!probe.reachable) {
          return fallbackToElevatedCore(probe.error)
        }
        await serviceCoreRuntime.startEventStream()
        if (!probe.running) {
          await startServiceCore(serviceProfile)
        }
        serviceCoreRuntime.setManaged(true)
      } else {
        throw error
      }
    } finally {
      serviceCoreRuntime.endStartup()
    }
    await waitForMihomoReady(() => serviceCoreRuntime.isManaged())
    if (
      serviceCoreRunning &&
      (await readFile(candidate.configPath, 'utf-8').catch(() => '')) !== candidate.yaml
    ) {
      try {
        await reloadMihomoProfile(candidate.yaml)
      } catch (error) {
        if (!reloadUnsupported(error)) throw error
        await stopCoreInternal()
        return startCoreInternal(detached, candidate, true, true)
      }
      await writePreparedProfile(candidate)
    }
    await serviceCoreRuntime.ensureStreamsStarted()
    await activateProfile(candidate)
    initialized = true
    return [completeCoreInitialization(logLevel)]
  }

  function fallbackToElevatedCore(error: unknown): Promise<Promise<void>[]> {
    return serviceCoreRuntime.fallbackToElevatedCore(detached, error, (nextDetached) =>
      startCoreInternal(
        nextDetached,
        {
          ...candidate,
          appConfig: { ...candidate.appConfig, corePermissionMode: 'elevated' }
        },
        true,
        alreadyStopped
      )
    )
  }

  const providerTracker = createProviderInitializationTracker(candidate.profile)
  const stdout = createLogWritable('core', 'info')
  const stderr = createLogWritable('core', 'error')
  directCoreState.logLineBuffer = ''

  const child = spawn(corePath, spawnArgs, {
    detached: detached,
    stdio: detached ? 'ignore' : undefined,
    env: env
  })
  directCoreState.child = child
  let startupOutput = ''
  let configurationRejected = false
  let spawnError: Error | undefined
  const captureStartupOutput = (data: Buffer): void => {
    if (initialized) return
    startupOutput += data.toString()
    configurationRejected ||= startupOutput.includes('Parse config error:')
    startupOutput = startupOutput.slice(-16384)
  }
  child.stdout?.on('data', captureStartupOutput)
  child.stderr?.on('data', captureStartupOutput)
  child.once('error', (error) => {
    spawnError = error
    emitWebhook('lifecycle', 'core.failed', { mode: 'direct', reason: 'spawn_failed' }, 'failure')
  })
  const startupFailure = (reason: unknown): Error => {
    const details = startupOutput.trim()
    return new Error(
      `内核启动失败：${spawnError?.message || String(reason)}${details ? `\n${details}` : ''}`
    )
  }
  hookWaiter?.attachProcess(child)
  if (child.pid) {
    try {
      os.setPriority(child.pid, os.constants.priority[mihomoCpuPriority])
    } catch (error) {
      const log = appendAppLog(`[Manager]: set core priority failed, ${error}\n`)
      if (detached) await log
      else void log.catch(() => {})
    }
  }
  if (detached) {
    child.unref()
    await activateProfile(candidate)
    return new Promise((resolve) => {
      resolve([new Promise(() => {})])
    })
  }
  child.on('close', async (code, signal) => {
    if (directCoreState.child !== child) return
    if (!initialized && !spawnError) {
      emitWebhook(
        'lifecycle',
        'core.failed',
        { mode: 'direct', reason: 'startup_failed' },
        'failure'
      )
    }
    notifyCoreStopped('direct', child.pid, 'exited')
    flushDirectCoreLogNotifications()
    await appendAppLog(`[Manager]: Core closed, code: ${code}, signal: ${signal}\n`)
    if (!initialized) return
    await enqueueCoreOperation(async () => {
      if (directCoreState.child !== child) return
      if (!configurationRejected && directCoreState.retry) {
        await appendAppLog(`[Manager]: Try Restart Core\n`)
        directCoreState.retry--
        await restartCoreInternal(false)
      } else {
        await stopCoreInternal()
      }
    })
  })
  child.stdout?.pipe(stdout)
  child.stderr?.pipe(stderr)
  child.stdout?.on('data', handleDirectCoreLogData)
  child.stderr?.on('data', handleDirectCoreLogData)

  let updaterRestartScheduled = false
  const isCurrentCoreRunning = (): boolean =>
    directCoreState.child === child && child.exitCode === null && child.signalCode === null

  const initializeDirectCore = async (): Promise<Promise<void>[]> => {
    await waitForMihomoReady(isCurrentCoreRunning)
    await startMihomoApiStreams()
    if (!isCurrentCoreRunning()) throw startupFailure('内核在启动完成前已退出')
    await activateProfile(candidate)
    initialized = true
    return [completeCoreInitialization(logLevel, child)]
  }

  const handleCoreOutput = async (
    str: string,
    reject: (reason?: unknown) => void
  ): Promise<void> => {
    if (isControllerListenError(str)) {
      reject(`控制器监听错误:\n${str}`)
    }

    if (isUpdaterFinishedLog(str) && !updaterRestartScheduled) {
      updaterRestartScheduled = true
      void enqueueCoreOperation(async () => {
        if (directCoreState.child !== child) return
        try {
          await stopCoreInternal(true)
          const promises = await startCoreInternal()
          await Promise.all(promises)
          scheduleGistUpload()
        } catch (error) {
          await appendAppLog(`[Manager]: Core update restart failed, ${error}\n`).catch(() => {})
          await stopCoreInternal()
          throw error
        }
      }).catch((e) => {
        void showNotification({ title: '内核启动出错', body: `${e}`, variant: 'danger' })
      })
    }
  }

  const waitForCoreReadyByLog = (): Promise<Promise<void>[]> => {
    let controllerReady = false
    let providersReady = false
    let completing = false

    return new Promise((resolve, reject) => {
      if (!child.stdout) {
        reject(startupFailure('Core stdout is unavailable'))
        return
      }
      const lines = createInterface({ input: child.stdout })
      child.once('close', (code, signal) => {
        lines.close()
        reject(startupFailure(`code: ${code}, signal: ${signal}`))
      })

      lines.on('line', (line) => {
        const handleLine = async (): Promise<void> => {
          await handleCoreOutput(line, reject)
          if (initialized || !isCurrentCoreRunning()) return

          providerTracker.track(line)
          providersReady ||= providerTracker.isReady(line)
          controllerReady ||= isControllerReadyLog(line)

          if (isTunPermissionError(line)) {
            patchControledMihomoConfig({ tun: { enable: false } })
            mainWindow?.webContents.send('controledMihomoConfigUpdated')
            ipcMain.emit('updateTrayMenu')
            reject('虚拟网卡启动失败，前往内核设置页尝试手动授予内核权限')
            return
          }

          if (!controllerReady || !providersReady || completing) return
          completing = true
          resolve(await initializeDirectCore())
        }
        handleLine().catch(reject)
      })
    })
  }

  const waitForCoreReadyByHook = (): Promise<Promise<void>[]> => {
    if (!hookWaiter) return waitForCoreReadyByLog()

    return new Promise((resolve, reject) => {
      child.stdout?.on('data', (data) => {
        handleCoreOutput(data.toString(), reject).catch(reject)
      })

      hookWaiter.promise
        .then(async () => {
          resolve(await initializeDirectCore())
        })
        .catch((error) => reject(startupFailure(error)))
    })
  }

  if (coreStartupMode === 'post-up') return waitForCoreReadyByHook()

  let startupTimer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      waitForCoreReadyByLog(),
      new Promise<Promise<void>[]>((_resolve, reject) => {
        startupTimer = setTimeout(
          () => reject(startupFailure('等待内核启动日志超时：30000ms')),
          30000
        )
      })
    ])
  } finally {
    if (startupTimer) clearTimeout(startupTimer)
  }
}

export function stopCore(force = false): Promise<void> {
  return enqueueCoreOperation(() => stopCoreInternal(force))
}

async function stopCoreInternal(force = false): Promise<void> {
  serviceCoreRuntime.pauseAutoResume()

  try {
    if (!force) {
      await recoverDNS()
    }
  } catch (error) {
    await appendAppLog(`[Manager]: recover dns failed, ${error}\n`)
  }

  serviceCoreRuntime.clearStreams()

  const { corePermissionMode = 'elevated' } = await getAppConfig()
  const shouldStopServiceCore = serviceCoreRuntime.isManaged() || corePermissionMode === 'service'
  if (shouldStopServiceCore) {
    try {
      await stopServiceCore()
      notifyCoreStopped('service')
    } catch (error) {
      await appendAppLog(`[Manager]: stop service core failed, ${error}\n`)
    } finally {
      serviceCoreRuntime.setManaged(false)
      serviceCoreRuntime.stopEventHandlers()
    }
  }

  const child = directCoreState.child
  if (child) {
    directCoreState.child = undefined
    await stopChildProcess(child)
    if (child.exitCode !== null || child.signalCode !== null) {
      notifyCoreStopped('direct', child.pid)
    }
  }

  await getAxios(true).catch(() => {})

  if (existsSync(path.join(dataDir(), 'core.pid'))) {
    const pidString = await readFile(path.join(dataDir(), 'core.pid'), 'utf-8')
    const pid = parseInt(pidString.trim())
    if (!isNaN(pid)) {
      try {
        process.kill(pid, 0)
        process.kill(pid, 'SIGINT')
        await delay(1000)
        try {
          process.kill(pid, 0)
          process.kill(pid, 'SIGKILL')
        } catch {
          // ignore
        }
      } catch {
        // ignore
      }
    }
    await rm(path.join(dataDir(), 'core.pid')).catch(() => {})
  }
}

function notifyCoreLog(source: CoreLogNotificationSource): void {
  for (const rule of coreLogNotificationRules) {
    const result = rule.match(source)
    if (!result) continue
    if ('closeName' in result) {
      clearTailscaleAuthNotifications(result.closeName)
      continue
    }

    const notification = result
    if (notifiedCoreLogKeys.has(notification.key)) continue

    notifiedCoreLogKeys.add(notification.key)
    if (notification.name) {
      const keys = tailscaleAuthNotificationKeysByName.get(notification.name) ?? new Set<string>()
      keys.add(notification.key)
      tailscaleAuthNotificationKeysByName.set(notification.name, keys)
    }
    const { key: _key, name: _name, ...payload } = notification
    void showNotification(payload)
  }
}

function handleDirectCoreLogData(data: Buffer | string): void {
  const text = data.toString().replaceAll('\r\n', '\n')
  const combined = directCoreState.logLineBuffer + text
  const lines = combined.split('\n')

  if (combined.endsWith('\n')) {
    directCoreState.logLineBuffer = ''
  } else {
    directCoreState.logLineBuffer = lines.pop() ?? ''
    if (directCoreState.logLineBuffer.length > directCoreLogLineLimit) {
      directCoreState.logLineBuffer = directCoreState.logLineBuffer.slice(-directCoreLogLineLimit)
    }
  }

  for (const line of lines) {
    notifyCoreLog({ text: line })
  }
}

function flushDirectCoreLogNotifications(): void {
  if (!directCoreState.logLineBuffer) return

  notifyCoreLog({ text: directCoreState.logLineBuffer })
  directCoreState.logLineBuffer = ''
}

function clearTailscaleAuthNotifications(name?: string): void {
  const indexedKeys = name ? tailscaleAuthNotificationKeysByName.get(name) : undefined
  const keys =
    indexedKeys ??
    new Set(
      Array.from(notifiedCoreLogKeys).filter((key) =>
        key.startsWith(tailscaleAuthNotificationKeyPrefix)
      )
    )
  if (keys.size === 0) return

  for (const key of keys) {
    notifiedCoreLogKeys.delete(key)
    dismissNotification(key)
  }

  if (name) {
    tailscaleAuthNotificationKeysByName.delete(name)
  } else {
    tailscaleAuthNotificationKeysByName.clear()
  }
}

export function restartCore(throwOnError = false): Promise<void> {
  return enqueueCoreOperation(() => restartCoreInternal(throwOnError))
}

async function restartCoreInternal(throwOnError: boolean): Promise<void> {
  const previous = getActiveProfile()
  let restarted = false
  try {
    clearTailscaleAuthNotifications()
    const selectedGroups = await readLiveGroupSelections()
    const candidate = await validateProfile(await prepareProfile({ selectedGroups }))
    restarted = true
    await restartWithProfile(candidate)
    await syncPostProxySelectionInternal().catch((error) =>
      appendAppLog(`[Manager]: Post-proxy selection sync failed, ${error}\n`).catch(() => {})
    )
    scheduleGistUpload()
  } catch (e) {
    emitWebhook('lifecycle', 'core.failed', { reason: 'restart_failed' }, 'failure')
    await appendAppLog(`[Manager]: Core restart failed, ${e}\n`).catch(() => {})
    if (restarted) await restoreProfile(previous)
    if (throwOnError) throw e
    void showNotification({ title: '内核启动出错', body: `${e}`, variant: 'danger' })
  }
}

async function validateProfile(candidate: PreparedProfile): Promise<PreparedProfile> {
  const { core } = candidate.appConfig
  let corePath: string
  try {
    corePath = mihomoCorePath(core)
  } catch (error) {
    if (core !== 'system' || systemCoreOnlyBuild) throw error
    await patchAppConfig({ core: 'mihomo' })
    candidate = { ...candidate, appConfig: { ...candidate.appConfig, core: 'mihomo' } }
    corePath = mihomoCorePath('mihomo')
  }
  await checkProfile(candidate, corePath)
  return candidate
}

async function restartWithProfile(candidate: PreparedProfile): Promise<void> {
  await stopCoreInternal()
  await Promise.all(await startCoreInternal(false, candidate, true, true))
}

async function restoreProfile(previous: PreparedProfile | undefined, hot = false): Promise<void> {
  try {
    if (!previous) {
      await stopCoreInternal()
      return
    }
    if (hot) {
      try {
        await reloadMihomoProfile(previous.yaml)
        await writePreparedProfile(previous)
        await activateProfile(previous)
        notifyProfileUpdated()
        return
      } catch (error) {
        await appendAppLog(`[Manager]: Configuration restore by reload failed, ${error}\n`).catch(
          () => {}
        )
      }
    }
    await restartWithProfile(previous)
  } catch (error) {
    await stopCoreInternal().catch(() => {})
    await appendAppLog(
      `[Manager]: Failed to restore previous core configuration, ${error}\n`
    ).catch(() => {})
    void showNotification({ title: '恢复上次内核配置失败', body: String(error), variant: 'danger' })
  }
}

function reloadUnsupported(error: unknown): boolean {
  return error instanceof MihomoReloadError && (error.status === 404 || error.status === 405)
}

function isCoreRunning(): boolean {
  const child = directCoreState.child
  return (
    serviceCoreRuntime.isManaged() ||
    Boolean(child && child.exitCode === null && child.signalCode === null)
  )
}

function canReload(previous: PreparedProfile, candidate: PreparedProfile): boolean {
  const launchSettings: (keyof AppConfig)[] = [
    'core',
    'systemCorePath',
    'corePermissionMode',
    'serviceRunMode',
    'safePaths',
    'disableLoopbackDetector',
    'disableEmbedCA',
    'disableSystemCA',
    'disableNftables'
  ]
  const restartFields: (keyof MihomoConfig)[] = [
    'external-controller',
    'external-controller-pipe',
    'external-controller-unix',
    'external-controller-cors',
    'secret',
    'tun'
  ]
  return (
    previous.workDir === candidate.workDir &&
    launchSettings.every((key) =>
      isDeepStrictEqual(previous.appConfig[key], candidate.appConfig[key])
    ) &&
    restartFields.every((key) => isDeepStrictEqual(previous.profile[key], candidate.profile[key]))
  )
}

async function readLiveGroupSelections(): Promise<Record<string, string> | undefined> {
  if (!isCoreRunning()) return undefined
  try {
    const { proxies } = await (await getAxios()).get<never, ControllerProxies>('/proxies')
    const selections: Record<string, string> = {}
    for (const [name, item] of Object.entries(proxies)) {
      if (item && 'now' in item && typeof item.now === 'string' && item.now.length > 0) {
        selections[name] = item.now
      }
    }
    return selections
  } catch {
    return undefined
  }
}

function remapSelectionsToDirect(
  selections: Record<string, string> | undefined,
  previousMember: string | undefined,
  nextPreDirect: boolean
): Record<string, string> | undefined {
  if (!selections || !previousMember || nextPreDirect) return selections
  return Object.fromEntries(
    Object.entries(selections).map(([group, member]) => [
      group,
      member === previousMember ? 'DIRECT' : member
    ])
  )
}

async function syncPostProxySelectionInternal(): Promise<void> {
  const active = getActiveProfile()
  if (
    !active ||
    !isCoreRunning() ||
    !active.appConfig.postProxy?.enable ||
    active.appConfig.postProxy.proxyDirect
  ) {
    return
  }
  const selectedGroups = await readLiveGroupSelections()
  if (!selectedGroups) return
  const candidate = await prepareProfile({ selectedGroups })
  if (candidate.yaml === active.yaml) return
  await applyPreparedProfile(candidate, async () => {})
  if (active.appConfig.autoCloseConnection) {
    await mihomoCloseConnections().catch(() => {})
  }
}

export function syncPostProxySelection(): Promise<void> {
  return enqueueCoreOperation(() => syncPostProxySelectionInternal())
}

interface GroupSelectionChange {
  group: string
  before: string
  after: string
}

async function directSelectionChanges(
  previous: PreparedProfile,
  candidate: PreparedProfile
): Promise<GroupSelectionChange[]> {
  const changes: GroupSelectionChange[] = []
  let eligibleGroups: MihomoProxyGroup[] = []
  if (previous.directGroupMember !== candidate.directGroupMember) {
    const previousMember = previous.directGroupMember ?? 'DIRECT'
    const candidateMember = candidate.directGroupMember ?? 'DIRECT'
    const previousGroups = new Set(
      (previous.profile['proxy-groups'] ?? [])
        .filter(
          (group) =>
            group.name !== 'GLOBAL' &&
            group.type === 'select' &&
            Array.isArray(group.proxies) &&
            group.proxies.includes(previousMember)
        )
        .map(({ name }) => name)
    )
    eligibleGroups = (candidate.profile['proxy-groups'] ?? []).filter(
      (group) =>
        group.name !== 'GLOBAL' &&
        group.type === 'select' &&
        previousGroups.has(group.name) &&
        Array.isArray(group.proxies) &&
        group.proxies.includes(candidateMember)
    )
  }

  let checkGlobal = false
  if (previous.globalGroupMember !== candidate.globalGroupMember) {
    const candidateGlobalMember = candidate.globalGroupMember ?? 'DIRECT'
    const candidateGlobalGroup = (candidate.profile['proxy-groups'] ?? []).find(
      (group) => group.name === 'GLOBAL'
    )
    checkGlobal =
      (!candidateGlobalGroup && candidateGlobalMember === 'DIRECT') ||
      Boolean(
        candidateGlobalGroup &&
          candidateGlobalGroup.type === 'select' &&
          Array.isArray(candidateGlobalGroup.proxies) &&
          candidateGlobalGroup.proxies.includes(candidateGlobalMember)
      )
  }

  if (eligibleGroups.length === 0 && !checkGlobal) return changes
  const { proxies } = await (await getAxios()).get<never, ControllerProxies>('/proxies')

  if (eligibleGroups.length > 0) {
    const previousMember = previous.directGroupMember ?? 'DIRECT'
    const candidateMember = candidate.directGroupMember ?? 'DIRECT'
    for (const { name } of eligibleGroups) {
      const group = proxies[name]
      if (group && 'now' in group && group.now === previousMember) {
        changes.push({ group: name, before: previousMember, after: candidateMember })
      }
    }
  }

  if (checkGlobal) {
    const previousGlobalMember = previous.globalGroupMember ?? 'DIRECT'
    const candidateGlobalMember = candidate.globalGroupMember ?? 'DIRECT'
    const globalGroup = proxies['GLOBAL']
    if (globalGroup && 'now' in globalGroup && globalGroup.now === previousGlobalMember) {
      changes.push({ group: 'GLOBAL', before: previousGlobalMember, after: candidateGlobalMember })
    }
  }

  return changes
}

async function applyGroupSelections(
  changes: GroupSelectionChange[],
  selection: 'before' | 'after'
): Promise<void> {
  const results = await Promise.allSettled(
    changes.map((change) => mihomoChangeProxy(change.group, change[selection]))
  )
  const failure = results.find((result) => result.status === 'rejected')
  if (failure?.status === 'rejected') throw failure.reason
}

async function applyPreparedProfile<T>(
  prepared: PreparedProfile,
  persist: (candidate: PreparedProfile) => Promise<T>,
  modeOnly = false
): Promise<T> {
  const previous = getActiveProfile()
  if (
    previous &&
    isCoreRunning() &&
    canReload(previous, prepared) &&
    previous.yaml === prepared.yaml
  ) {
    const result = await persist(prepared)
    await activateProfile(prepared)
    return result
  }
  const candidate = modeOnly ? prepared : await validateProfile(prepared)
  const running = isCoreRunning()
  const hot = Boolean(previous && running && canReload(previous, candidate))
  const selections = previous && running ? await directSelectionChanges(previous, candidate) : []
  let changed = false
  let reloaded = false
  let selectionAttempted = false
  try {
    if (hot) {
      try {
        changed = true
        if (modeOnly) await patchMihomoConfig({ mode: candidate.mode })
        else await reloadMihomoProfile(candidate.yaml)
        reloaded = true
      } catch (error) {
        if (reloadUnsupported(error)) {
          await restartWithProfile(candidate)
        } else {
          if (error instanceof MihomoReloadError && error.status && error.status < 500)
            changed = false
          throw error
        }
      }
      if (reloaded) await writePreparedProfile(candidate)
    } else {
      const ready = modeOnly ? await validateProfile(candidate) : candidate
      changed = true
      await restartWithProfile(ready)
    }
    selectionAttempted = selections.length > 0
    await applyGroupSelections(selections, 'after')
    const applied = changed && !reloaded ? (getActiveProfile() ?? candidate) : candidate
    const result = await persist(applied)
    await activateProfile(applied)
    notifyProfileUpdated()
    if (changed) scheduleGistUpload()
    return result
  } catch (error) {
    if (changed) await restoreProfile(previous, reloaded)
    if (selectionAttempted) {
      await applyGroupSelections(selections, 'before').catch((restoreError) =>
        appendAppLog(`[Manager]: Failed to restore group selections, ${restoreError}\n`).catch(
          () => {}
        )
      )
    }
    throw error
  }
}

export function updateProxySettings(patch: ProxySettingsPatch): Promise<AppConfig> {
  return enqueueCoreOperation(async () => {
    const current = await getAppConfig()
    const next = withProxySettings(current, patch)
    const preChanged =
      (current.preProxy?.enable || next.preProxy?.enable) &&
      !isDeepStrictEqual(current.preProxy, next.preProxy)
    const postChanged =
      (current.postProxy?.enable || next.postProxy?.enable) &&
      !isDeepStrictEqual(current.postProxy, next.postProxy)
    let result: AppConfig
    if (preChanged || postChanged) {
      const previous = getActiveProfile()
      const liveSelections =
        next.postProxy?.enable && !next.postProxy.proxyDirect
          ? await readLiveGroupSelections()
          : undefined
      const selectedGroups = remapSelectionsToDirect(
        liveSelections,
        previous?.directGroupMember,
        Boolean(next.preProxy?.enable && next.preProxy.proxyDirect)
      )
      result = await applyPreparedProfile(
        await prepareProfile({ appConfig: next, selectedGroups }),
        () => persistProxySettings(patch)
      )
    } else {
      result = await persistProxySettings(patch)
    }
    if ((preChanged || postChanged) && next.autoCloseConnection && isCoreRunning()) {
      await mihomoCloseConnections().catch(() => {})
    }
    mainWindow?.webContents.send('appConfigUpdated')
    return result
  })
}

export function setOutboundMode(mode: OutboundMode): Promise<void> {
  return enqueueCoreOperation(async () => {
    if (mode !== 'rule' && mode !== 'global' && mode !== 'direct') throw new Error('无效的出站模式')
    const previous = getActiveProfile()
    const persist = () => patchControledMihomoConfig({ mode })
    if (!previous || !isCoreRunning() || previous.mode === mode) {
      await persist()
    } else {
      const preProxyModeChanged = Boolean(
        previous.appConfig.preProxy?.enable &&
          !previous.appConfig.preProxy.proxyGlobal &&
          (mode === 'global' || previous.mode === 'global')
      )
      const structural = Boolean(
        preProxyModeChanged ||
          (previous.directProxy && (mode === 'direct' || previous.mode === 'direct')) ||
          (previous.globalProxy && (mode === 'global' || previous.mode === 'global'))
      )
      const controlled = await getControledMihomoConfig()
      const needsPrepare =
        preProxyModeChanged ||
        (structural && !isDeepStrictEqual(controlled, previous.controlledConfig))
      const selectedGroups = needsPrepare ? await readLiveGroupSelections() : undefined
      const candidate = needsPrepare
        ? await prepareProfile({ mode, selectedGroups })
        : withProfileMode(previous, mode)
      await applyPreparedProfile(candidate, persist, !structural)
    }
    mainWindow?.webContents.send('controledMihomoConfigUpdated')
    ipcMain.emit('updateTrayMenu')
  })
}

export function updateProfileRules(editor: RuleEditorState, rules: string[]): Promise<string[]> {
  return enqueueCoreOperation(async () => {
    const active = getActiveProfile()
    if (!active || active.current !== editor.current || !equalRules(active.rules, editor.rules)) {
      throw new Error('当前规则已更新，请重新打开规则编辑器')
    }
    if (!Array.isArray(rules) || rules.some((rule) => typeof rule !== 'string')) {
      throw new Error('规则必须是字符串列表')
    }
    const selectedGroups = await readLiveGroupSelections()
    const candidate = await prepareProfile({
      ruleEdits: { current: active.current, edits: { base: active.baseRules, rules } },
      selectedGroups
    })
    return applyPreparedProfile(candidate, async (applied) => {
      await setProfileRules(applied.current, { base: applied.baseRules, rules: applied.rules })
      return applied.rules
    })
  })
}

export async function keepCoreAlive(): Promise<void> {
  try {
    const { corePermissionMode = 'elevated', webhook } = await getAppConfig()
    if (corePermissionMode === 'service') {
      return
    }

    await startCore(true)
    if (directCoreState.child?.pid) {
      await writeFile(path.join(dataDir(), 'core.pid'), directCoreState.child.pid.toString())
      if (
        webhook?.targets?.some(
          (target) =>
            target.enabled !== false &&
            !!target.url &&
            (!target.categories || target.categories.includes('lifecycle'))
        )
      ) {
        const child = directCoreState.child
        const deadline = Date.now() + 3000
        while (Date.now() < deadline) {
          const remaining = deadline - Date.now()
          try {
            await (
              await getAxios()
            ).get('/version', { timeout: remaining, signal: AbortSignal.timeout(remaining) })
            if (
              child === directCoreState.child &&
              child.exitCode === null &&
              child.signalCode === null
            )
              notifyCoreStarted('direct', child.pid)
            break
          } catch {
            await delay(100)
          }
        }
      }
    }
  } catch (e) {
    emitWebhook('lifecycle', 'core.failed', { reason: 'retained_start_failed' }, 'failure')
    void showNotification({ title: '内核启动出错', body: `${e}`, variant: 'danger' })
  }
}

export async function quitWithoutCore(): Promise<void> {
  await keepCoreAlive()
  await startMonitor(true)
  emitWebhook('application', 'app.quit', { keepCore: true })
  await flushWebhooks()
  app.exit()
}

export async function startNetworkDetection(): Promise<void> {
  await startNetworkDetectionController({
    shouldStartCore: (networkDownHandled) => networkDownHandled && !directCoreState.child,
    startCore: async () => {
      const promises = await startCore()
      await Promise.all(promises)
    },
    stopCore
  })
}
