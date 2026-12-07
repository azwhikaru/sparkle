import {
  getControledMihomoConfig,
  getProfileConfig,
  getProfileStr,
  getOverride,
  getOverrideConfig,
  getAppConfig
} from '../config'
import { mihomoProfileWorkDir, mihomoWorkConfigPath, mihomoWorkDir } from '../utils/dirs'
import { parseYaml, stringifyYaml } from '../utils/yaml'
import { copyFile, mkdir, readdir, rename, rm, writeFile } from 'fs/promises'
import { deepMerge } from '../utils/merge'
import { existsSync } from 'fs'
import { randomUUID } from 'node:crypto'
import path from 'path'
import { applyPreProxy, findPreProxySkippedProviders } from './preProxy'
import { applyPostProxyPlan } from './postProxy'
import { getProfileRules, setProfileRules } from '../config/profileRules'
import { applyProfileRuleEdits, equalRules, type ProfileRuleEdits } from './profile-rule-edits'
import {
  extractNodeServerDomains,
  hardenDnsForProxyChain,
  setProfileMode
} from './proxy-routing'
import { runOverrideScript } from './run-override'
import { appendAppLog } from '../utils/log'

export interface PreparedProfile {
  appConfig: AppConfig
  controlledConfig: Partial<MihomoConfig>
  current: string | undefined
  configPath: string
  workDir: string
  profile: MihomoConfig
  mode: OutboundMode
  directProxy: string | undefined
  globalProxy: string | undefined
  directGroupMember: string | undefined
  globalGroupMember: string | undefined
  postProxyNames: string[]
  generatedProxyNames: string[]
  baseRules: string[]
  rules: string[]
  legacyRules: boolean
  yaml: string
  rawYaml: string
  parsedYaml: string
  overriddenYaml: string
}

interface PrepareProfileOptions {
  appConfig?: AppConfig
  mode?: OutboundMode
  ruleEdits?: { current: string | undefined; edits: ProfileRuleEdits }
  selectedGroups?: Readonly<Record<string, string>>
}

let activeProfile: PreparedProfile | undefined

export async function prepareProfile(
  options: PrepareProfileOptions = {}
): Promise<PreparedProfile> {
  const [profileConfig, appConfig, controlledConfig, overrides] = await Promise.all([
    getProfileConfig().then((config) => structuredClone(config)),
    (options.appConfig ? Promise.resolve(options.appConfig) : getAppConfig()).then((config) =>
      structuredClone(config)
    ),
    getControledMihomoConfig().then((config) => structuredClone(config)),
    getOverrideConfig().then((config) => structuredClone(config))
  ])
  const { current } = profileConfig
  if (options.mode) controlledConfig.mode = options.mode
  if (options.ruleEdits && options.ruleEdits.current !== current) {
    throw new Error('订阅已切换，请重新打开规则编辑器')
  }
  const {
    diffWorkDir = false,
    controlDns = true,
    controlSniff = true,
    preProxy,
    postProxy
  } = appConfig
  const [rawYaml, savedRules] = await Promise.all([
    getProfileStr(current),
    getProfileRules(current)
  ])
  const parsed = parseYaml<MihomoConfig>(rawYaml) ?? ({} as MihomoConfig)
  if (typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('订阅配置必须是 YAML 映射')
  const parsedYaml = stringifyYaml(parsed)
  const profileItem = profileConfig.items.find(({ id }) => id === current)
  const currentProfile = await overrideProfile(parsed, overrides, profileItem?.override)
  const baseRules = Array.isArray(currentProfile.rules) ? [...currentProfile.rules] : []
  const edits = options.ruleEdits?.edits ?? savedRules
  const rules = edits ? applyProfileRuleEdits(baseRules, edits) : baseRules
  if (edits) currentProfile.rules = rules
  const overriddenYaml = stringifyYaml(currentProfile)

  const configToMerge = structuredClone(controlledConfig)
  if (!controlDns) {
    delete configToMerge.dns
    delete configToMerge.hosts
  }
  if (!controlSniff) {
    delete configToMerge.sniffer
  }

  const profile = deepMerge(structuredClone(currentProfile), configToMerge)

  const mode = profile.mode ?? 'rule'
  const effectivePreProxy =
    preProxy?.enable && (mode !== 'global' || preProxy.proxyGlobal) ? preProxy : undefined
  const preProxyName = applyPreProxy(profile, effectivePreProxy)
  if (preProxyName) {
    const skippedProviders = findPreProxySkippedProviders(profile)
    if (skippedProviders.length > 0) {
      void appendAppLog(
        `[PreProxy]: Skipped override.dialer-proxy for provider(s) with override-expr: ${skippedProviders.join(', ')}\n`
      ).catch(() => {})
    }
  }
  const preProxyCapturesDirect = Boolean(preProxyName && effectivePreProxy?.proxyDirect)
  const postProxyResult = applyPostProxyPlan(profile, postProxy, {
    preProxy: preProxyName,
    preProxyDirect: preProxyCapturesDirect,
    selectedGroups: options.selectedGroups
  })
  const postProxyNames = postProxyResult.landingNames
  const generatedProxyNames = preProxyName ? [preProxyName, ...postProxyNames] : postProxyNames
  const directProxy = postProxyResult.directProxy ?? (preProxyCapturesDirect ? preProxyName : undefined)
  const globalProxy = postProxyResult.globalProxy
  const directGroupMember = preProxyCapturesDirect ? preProxyName : undefined
  const globalGroupMember = preProxyName && effectivePreProxy?.proxyGlobal ? preProxyName : undefined
  if (directProxy)
    profile.rules = [...(profile.rules ?? []), `MATCH,${directProxy}`, 'MATCH,REJECT']
  setProfileMode(profile, mode, directProxy, undefined, globalProxy)

  hardenDnsForProxyChain(profile, {
    hasProxyChain: Boolean(preProxyName || postProxyNames.length > 0),
    hasDomainServer:
      extractNodeServerDomains(effectivePreProxy?.node).length > 0 ||
      (Boolean(postProxy?.enable) && extractNodeServerDomains(postProxy?.node).length > 0),
    isModeCaptured: Boolean((directProxy && mode === 'direct') || (globalProxy && mode === 'global'))
  })

  if (controlDns && profile.dns) {
    profile.dns['proxy-server-nameserver-policy'] =
      configToMerge.dns?.['proxy-server-nameserver-policy'] ?? {}
  }

  cleanProfile(profile, controlDns, controlSniff)

  return {
    appConfig,
    controlledConfig,
    current,
    configPath: mihomoWorkConfigPath(diffWorkDir ? current : 'work'),
    workDir: diffWorkDir ? mihomoProfileWorkDir(current) : mihomoWorkDir(),
    profile,
    mode,
    directProxy,
    globalProxy,
    directGroupMember,
    globalGroupMember,
    postProxyNames,
    generatedProxyNames,
    baseRules,
    rules,
    legacyRules: Boolean(savedRules && !savedRules.base && !options.ruleEdits),
    yaml: stringifyYaml(profile),
    rawYaml,
    parsedYaml,
    overriddenYaml
  }
}

export function withProfileMode(candidate: PreparedProfile, mode: OutboundMode): PreparedProfile {
  const profile = structuredClone(candidate.profile)
  setProfileMode(profile, mode, candidate.directProxy, candidate.mode, candidate.globalProxy)
  if (profile.mode === 'rule') delete (profile as Partial<MihomoConfig>).mode
  return {
    ...candidate,
    mode,
    controlledConfig: { ...candidate.controlledConfig, mode },
    profile,
    yaml: stringifyYaml(profile)
  }
}

export async function prepareProfileDirectory(candidate: PreparedProfile): Promise<void> {
  if (candidate.appConfig.diffWorkDir) await prepareProfileWorkDir(candidate.current)
  else await mkdir(candidate.workDir, { recursive: true })
}

export async function writePreparedProfile(candidate: PreparedProfile): Promise<void> {
  const temporaryPath = `${candidate.configPath}.${randomUUID()}.tmp`
  try {
    await writeFile(temporaryPath, candidate.yaml, { mode: 0o600 })
    await rename(temporaryPath, candidate.configPath)
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => {})
  }
}

export function getActiveProfile(): PreparedProfile | undefined {
  return activeProfile
}

export async function activateProfile(candidate: PreparedProfile): Promise<void> {
  activeProfile = candidate
  if (!candidate.legacyRules) return
  try {
    const stored = await getProfileRules(candidate.current)
    if (stored && !stored.base && equalRules(stored.rules, candidate.rules)) {
      await setProfileRules(candidate.current, {
        base: candidate.baseRules,
        rules: candidate.rules
      })
    }
  } catch (error) {
    await appendAppLog(`[Manager]: Failed to migrate rule edits: ${error}\n`).catch(() => {})
  }
}

function cleanProfile(profile: MihomoConfig, controlDns: boolean, controlSniff: boolean): void {
  if (!['info', 'debug'].includes(profile['log-level'])) {
    profile['log-level'] = 'info'
  }

  configureLanSettings(profile)
  cleanBooleanConfigs(profile)
  cleanNumberConfigs(profile)
  cleanStringConfigs(profile)
  cleanAuthenticationConfig(profile)
  cleanTunConfig(profile)
  cleanDnsConfig(profile, controlDns)
  cleanSnifferConfig(profile, controlSniff)
  cleanProxyConfigs(profile)
}

function cleanBooleanConfigs(profile: MihomoConfig): void {
  if (profile.ipv6 !== false) {
    delete (profile as Partial<MihomoConfig>).ipv6
  }

  const booleanConfigs = [
    'unified-delay',
    'tcp-concurrent',
    'geodata-mode',
    'geo-auto-update',
    'disable-keep-alive'
  ]

  booleanConfigs.forEach((key) => {
    if (!profile[key]) delete (profile as Partial<MihomoConfig>)[key]
  })

  if (!profile.profile) return

  const { 'store-selected': hasStoreSelected, 'store-fake-ip': hasStoreFakeIp } = profile.profile

  if (!hasStoreSelected && !hasStoreFakeIp) {
    delete (profile as Partial<MihomoConfig>).profile
  } else {
    const profileConfig = profile.profile as MihomoProfileConfig
    if (!hasStoreSelected) delete profileConfig['store-selected']
    if (!hasStoreFakeIp) delete profileConfig['store-fake-ip']
  }
}

function cleanNumberConfigs(profile: MihomoConfig): void {
  ;[
    'port',
    'socks-port',
    'redir-port',
    'tproxy-port',
    'mixed-port',
    'keep-alive-idle',
    'keep-alive-interval'
  ].forEach((key) => {
    if (profile[key] === 0) delete (profile as Partial<MihomoConfig>)[key]
  })
}

function cleanStringConfigs(profile: MihomoConfig): void {
  const partialProfile = profile as Partial<MihomoConfig>

  if (profile.mode === 'rule') delete partialProfile.mode

  const emptyStringConfigs = ['interface-name', 'secret', 'global-client-fingerprint']
  emptyStringConfigs.forEach((key) => {
    if (profile[key] === '') delete partialProfile[key]
  })

  if (profile['external-controller'] === '') {
    delete partialProfile['external-controller']
    delete partialProfile['external-ui']
    delete partialProfile['external-ui-url']
    delete partialProfile['external-controller-cors']
  } else if (profile['external-ui'] === '') {
    delete partialProfile['external-ui']
    delete partialProfile['external-ui-url']
  }
}

function configureLanSettings(profile: MihomoConfig): void {
  const partialProfile = profile as Partial<MihomoConfig>

  if (profile['allow-lan'] === false) {
    delete partialProfile['lan-allowed-ips']
    delete partialProfile['lan-disallowed-ips']
    return
  }

  if (!profile['allow-lan']) {
    delete partialProfile['allow-lan']
    delete partialProfile['lan-allowed-ips']
    delete partialProfile['lan-disallowed-ips']
    return
  }

  const allowedIps = profile['lan-allowed-ips']
  if (allowedIps?.length === 0) {
    delete partialProfile['lan-allowed-ips']
  } else if (allowedIps && !allowedIps.some((ip: string) => ip.startsWith('127.0.0.1/'))) {
    allowedIps.push('127.0.0.1/8')
  }

  if (profile['lan-disallowed-ips']?.length === 0) {
    delete partialProfile['lan-disallowed-ips']
  }
}

function cleanAuthenticationConfig(profile: MihomoConfig): void {
  if (profile.authentication?.length === 0) {
    const partialProfile = profile as Partial<MihomoConfig>
    delete partialProfile.authentication
    delete partialProfile['skip-auth-prefixes']
  }
}

function cleanTunConfig(profile: MihomoConfig): void {
  if (!profile.tun?.enable) {
    delete (profile as Partial<MihomoConfig>).tun
    return
  }

  const tunConfig = profile.tun as MihomoTunConfig

  if (tunConfig['auto-route'] !== false) {
    delete tunConfig['auto-route']
  }
  if (tunConfig['auto-detect-interface'] !== false) {
    delete tunConfig['auto-detect-interface']
  }

  const tunBooleanConfigs = ['auto-redirect', 'strict-route', 'disable-icmp-forwarding']
  tunBooleanConfigs.forEach((key) => {
    if (!tunConfig[key]) delete tunConfig[key]
  })

  if (tunConfig.device === '') {
    delete tunConfig.device
  } else if (
    process.platform === 'darwin' &&
    tunConfig.device &&
    !tunConfig.device.startsWith('utun')
  ) {
    delete tunConfig.device
  }

  if (tunConfig['dns-hijack']?.length === 0) delete tunConfig['dns-hijack']
  if (tunConfig['route-exclude-address']?.length === 0) delete tunConfig['route-exclude-address']
}

function cleanDnsConfig(profile: MihomoConfig, controlDns: boolean): void {
  if (!controlDns) return
  if (!profile.dns?.enable) {
    delete (profile as Partial<MihomoConfig>).dns
    return
  }

  const dnsConfig = profile.dns as MihomoDNSConfig
  const dnsArrayConfigs = [
    'fake-ip-range',
    'fake-ip-range6',
    'fake-ip-filter',
    'proxy-server-nameserver',
    'direct-nameserver',
    'nameserver'
  ]

  dnsArrayConfigs.forEach((key) => {
    if (dnsConfig[key]?.length === 0) delete dnsConfig[key]
  })

  if (dnsConfig['respect-rules'] === false || dnsConfig['proxy-server-nameserver']?.length === 0) {
    delete dnsConfig['respect-rules']
  }

  if (dnsConfig['nameserver-policy'] && Object.keys(dnsConfig['nameserver-policy']).length === 0) {
    delete dnsConfig['nameserver-policy']
  }
  if (
    dnsConfig['proxy-server-nameserver-policy'] &&
    Object.keys(dnsConfig['proxy-server-nameserver-policy']).length === 0
  ) {
    delete dnsConfig['proxy-server-nameserver-policy']
  }

  delete dnsConfig.fallback
  delete dnsConfig['fallback-filter']
}

function cleanSnifferConfig(profile: MihomoConfig, controlSniff: boolean): void {
  if (!controlSniff) return
  if (!profile.sniffer?.enable) {
    delete (profile as Partial<MihomoConfig>).sniffer
  }
}

function cleanProxyConfigs(profile: MihomoConfig): void {
  const partialProfile = profile as Partial<MihomoConfig>
  const arrayConfigs = ['proxies', 'proxy-groups', 'rules']
  const objectConfigs = ['proxy-providers', 'rule-providers']

  arrayConfigs.forEach((key) => {
    if (Array.isArray(profile[key]) && profile[key]?.length === 0) {
      delete partialProfile[key]
    }
  })

  objectConfigs.forEach((key) => {
    const value = profile[key]
    if (
      value === null ||
      value === undefined ||
      (value && typeof value === 'object' && Object.keys(value).length === 0)
    ) {
      delete partialProfile[key]
    }
  })
}

async function prepareProfileWorkDir(current: string | undefined): Promise<void> {
  const targetDir = mihomoProfileWorkDir(current)
  const sourceDir = mihomoWorkDir()
  if (!existsSync(targetDir)) {
    await mkdir(targetDir, { recursive: true })
  }
  const copy = async (file: string): Promise<void> => {
    const targetPath = path.join(targetDir, file)
    const sourcePath = path.join(sourceDir, file)
    if (!existsSync(targetPath) && existsSync(sourcePath)) {
      await copyFile(sourcePath, targetPath)
    }
  }
  const files = await readdir(sourceDir, { withFileTypes: true })
  await Promise.all(
    files
      .filter((file) => file.isFile() && /(?:db|dat)$/i.test(file.name))
      .map((file) => copy(file.name))
  )
}

async function overrideProfile(
  profile: MihomoConfig,
  overrides: OverrideConfig,
  profileOverrides: string[] = []
): Promise<MihomoConfig> {
  const { items = [] } = overrides || {}
  const globalOverride = items.filter((item) => item.global).map((item) => item.id)
  const itemsById = new Map(items.map((item) => [item.id, item]))
  const selected = [...new Set(globalOverride.concat(profileOverrides))]
    .map((id) => itemsById.get(id))
    .filter((item) => item !== undefined)
  const sources = await Promise.all(
    selected.map(async (item) => ({
      item,
      content: await getOverride(item.id, item.ext)
    }))
  )
  for (const { item, content } of sources) {
    switch (item.ext) {
      case 'js': {
        try {
          profile = await runOverrideScript(profile, content, item)
        } catch (error) {
          if (activeProfile) throw error
        }
        break
      }
      case 'yaml': {
        const patch = parseYaml<Partial<MihomoConfig>>(content)
        if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
          profile = deepMerge(profile, patch, true)
        }
        break
      }
    }
  }
  return profile
}

export async function getRuntimeConfigStr(): Promise<string> {
  return activeProfile?.yaml ?? ''
}

export async function getRawProfileStr(): Promise<string> {
  return activeProfile?.rawYaml ?? ''
}

export async function getCurrentProfileStr(): Promise<string> {
  return activeProfile?.parsedYaml ?? ''
}

export async function getOverrideProfileStr(): Promise<string> {
  return activeProfile?.overriddenYaml ?? ''
}

export async function getRuntimeConfig(): Promise<MihomoConfig> {
  return activeProfile?.profile as MihomoConfig
}

export function getRuleEditorState(): RuleEditorState {
  const captured =
    (activeProfile?.directProxy && activeProfile.mode === 'direct') ||
    (activeProfile?.globalProxy && activeProfile.mode === 'global')
  return {
    current: activeProfile?.current,
    rules: activeProfile?.rules ?? [],
    generatedProxyNames: activeProfile?.generatedProxyNames ?? [],
    ruleOffset: captured ? 2 : 0
  }
}
