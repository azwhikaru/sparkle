import { readFile, writeFile, rename, copyFile, unlink } from 'fs/promises'
import { appConfigPath } from '../utils/dirs'
import { parseYaml, stringifyYaml } from '../utils/yaml'
import { deepMerge } from '../utils/merge'
import { defaultConfig } from '../utils/template'
import { readFileSync, existsSync } from 'fs'
import { systemCoreDefaultPath, systemCoreOnlyBuild } from '../../shared/build-flags'
import { notifyConfigOperation } from '../resolve/webhook'
import { mergeProxySettings } from './proxy-settings'

let appConfig: AppConfig
let writePromise: Promise<void> = Promise.resolve()

function applyBuildConfig(config: AppConfig): AppConfig {
  const preProxyMigratedConfig = config.siderOrder?.includes('preproxy')
    ? config
    : {
        ...config,
        siderOrder: insertPreProxyCard(config.siderOrder)
      }
  const migratedConfig = preProxyMigratedConfig.siderOrder?.includes('postproxy')
    ? preProxyMigratedConfig
    : {
        ...preProxyMigratedConfig,
        siderOrder: insertPostProxyCard(preProxyMigratedConfig.siderOrder)
      }

  if (!systemCoreOnlyBuild) return migratedConfig

  return {
    ...migratedConfig,
    core: 'system',
    systemCorePath: migratedConfig.systemCorePath || systemCoreDefaultPath
  }
}

function insertPostProxyCard(order: string[] | undefined): string[] {
  const nextOrder = order?.slice() ?? defaultConfig.siderOrder.slice()
  if (nextOrder.includes('postproxy')) return nextOrder

  const preProxyIndex = nextOrder.indexOf('preproxy')
  const tunIndex = nextOrder.indexOf('tun')
  const insertAfter = preProxyIndex >= 0 ? preProxyIndex : tunIndex
  nextOrder.splice(insertAfter < 0 ? 0 : insertAfter + 1, 0, 'postproxy')
  return nextOrder
}

function insertPreProxyCard(order: string[] | undefined): string[] {
  const nextOrder = order?.slice() ?? defaultConfig.siderOrder.slice()
  if (nextOrder.includes('preproxy')) return nextOrder

  const tunIndex = nextOrder.indexOf('tun')
  nextOrder.splice(tunIndex < 0 ? 0 : tunIndex + 1, 0, 'preproxy')
  return nextOrder
}

function isValidConfig(config: unknown): config is AppConfig {
  if (!config || typeof config !== 'object') return false
  const cfg = config as Partial<AppConfig>
  return 'sysProxy' in cfg && typeof cfg.sysProxy === 'object' && cfg.sysProxy !== null
}

async function safeWriteConfig(content: string): Promise<void> {
  const configPath = appConfigPath()
  const tmpPath = `${configPath}.tmp`
  const backupPath = `${configPath}.backup`

  try {
    await writeFile(tmpPath, content, 'utf-8')
    if (existsSync(configPath)) {
      await copyFile(configPath, backupPath)
    }
    if (existsSync(tmpPath)) {
      await rename(tmpPath, configPath)
    }
  } catch (e) {
    if (existsSync(tmpPath)) {
      try {
        await unlink(tmpPath)
      } catch {
        // ignore
      }
    }
    throw e
  }
}

export async function getAppConfig(force = false): Promise<AppConfig> {
  if (force || !appConfig) {
    try {
      const data = await readFile(appConfigPath(), 'utf-8')
      const parsed = parseYaml<AppConfig>(data)
      if (!parsed || !isValidConfig(parsed)) {
        const backup = await readFile(`${appConfigPath()}.backup`, 'utf-8')
        appConfig = parseYaml<AppConfig>(backup)
      } else {
        appConfig = parsed
      }
    } catch (e) {
      appConfig = defaultConfig
    }
  }
  if (typeof appConfig !== 'object') appConfig = defaultConfig
  appConfig = applyBuildConfig(appConfig)
  return appConfig
}

export function patchAppConfig(patch: Partial<AppConfig>): Promise<AppConfig> {
  return updateAppConfig((config) => deepMerge(config, patch), patch)
}

export function withProxySettings(config: AppConfig, patch: ProxySettingsPatch): AppConfig {
  return mergeProxySettings(config, patch, {
    preProxy: defaultConfig.preProxy!,
    postProxy: defaultConfig.postProxy!
  })
}

export function persistProxySettings(patch: ProxySettingsPatch): Promise<AppConfig> {
  return updateAppConfig((config) => withProxySettings(config, patch), patch)
}

async function updateAppConfig(
  update: (config: AppConfig) => AppConfig,
  patch: Partial<AppConfig> | ProxySettingsPatch
): Promise<AppConfig> {
  const task = writePromise.then(async () => {
    const nextConfig = applyBuildConfig(update(structuredClone(await getAppConfig())))
    await safeWriteConfig(stringifyYaml(nextConfig))
    appConfig = nextConfig
    return nextConfig
  })
  writePromise = task.then(
    () => {},
    () => {}
  )
  const nextConfig = await task
  notifyConfigOperation('patchAppConfig', patch)
  return nextConfig
}

export function getAppConfigSync(): AppConfig {
  try {
    const raw = readFileSync(appConfigPath(), 'utf-8')
    const data = parseYaml<AppConfig>(raw)
    if (typeof data === 'object' && data !== null) {
      return applyBuildConfig(data)
    }
    return applyBuildConfig(defaultConfig)
  } catch (e) {
    return applyBuildConfig(defaultConfig)
  }
}
