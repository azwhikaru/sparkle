import { controledMihomoConfigPath } from '../utils/dirs'
import { readFile, rename, rm, writeFile } from 'fs/promises'
import { parseYaml, stringifyYaml } from '../utils/yaml'
import { getAppConfig } from './app'
import { defaultControledMihomoConfig } from '../utils/template'
import { deepMerge } from '../utils/merge'
import { notifyConfigOperation } from '../resolve/webhook'

let controledMihomoConfig: Partial<MihomoConfig> // mihomo.yaml
let patchQueue = Promise.resolve()

export async function getControledMihomoConfig(force = false): Promise<Partial<MihomoConfig>> {
  if (force || !controledMihomoConfig) {
    try {
      const data = await readFile(controledMihomoConfigPath(), 'utf-8')
      controledMihomoConfig = parseYaml<Partial<MihomoConfig>>(data) || defaultControledMihomoConfig
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error
      }
      controledMihomoConfig = defaultControledMihomoConfig
      await writeFile(controledMihomoConfigPath(), stringifyYaml(controledMihomoConfig), 'utf-8')
    }
  }
  if (typeof controledMihomoConfig !== 'object')
    controledMihomoConfig = defaultControledMihomoConfig
  return controledMihomoConfig
}

export function patchControledMihomoConfig(patch: Partial<MihomoConfig>): Promise<void> {
  const task = patchQueue.then(() => patchControledMihomoConfigInternal(patch))
  patchQueue = task.catch(() => {})
  return task
}

async function patchControledMihomoConfigInternal(patch: Partial<MihomoConfig>): Promise<void> {
  const config = structuredClone(await getControledMihomoConfig())
  const { controlDns = true, controlSniff = true } = await getAppConfig()
  if (!controlDns) {
    delete config.dns
    delete config.hosts
  } else {
    // 从不接管状态恢复
    if (config.dns?.ipv6 === undefined) {
      config.dns = structuredClone(defaultControledMihomoConfig.dns)
    }
  }
  if (!controlSniff) {
    delete config.sniffer
  } else {
    // 从不接管状态恢复
    if (!config.sniffer) {
      config.sniffer = structuredClone(defaultControledMihomoConfig.sniffer)
    }
  }
  if (patch.dns?.['nameserver-policy']) {
    config.dns = config.dns || {}
    config.dns['nameserver-policy'] = patch.dns['nameserver-policy']
  }
  if (patch.dns?.['proxy-server-nameserver-policy']) {
    config.dns = config.dns || {}
    config.dns['proxy-server-nameserver-policy'] = patch.dns['proxy-server-nameserver-policy']
  }
  if (patch.dns?.['use-hosts']) {
    config.hosts = patch.hosts
  }
  const next = deepMerge(config, patch)
  const target = controledMihomoConfigPath()
  const temporary = `${target}.tmp`
  try {
    await writeFile(temporary, stringifyYaml(next), { encoding: 'utf-8', mode: 0o600 })
    await rename(temporary, target)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
  controledMihomoConfig = next
  notifyConfigOperation('patchControledMihomoConfig', patch)
}
