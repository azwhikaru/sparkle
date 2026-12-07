import { createHash } from 'node:crypto'
import {
  allocateProxyName,
  appendExcludeFilter,
  escapeRegExp,
  localProxyTypes,
  proxyNames,
  rewriteProfileOutboundTargets,
  rewriteProfileRuleTargets,
  rewriteRuleTarget
} from './proxy-routing'

const POST_PROXY_PREFIX = '__SPARKLE_POST_PROXY__'
const LEGACY_POST_PROXY_NAME = /^__SPARKLE_POST_PROXY__(?:_\d+)?$/
const ALWAYS_SKIPPED_TARGETS = ['REJECT', 'REJECT-DROP', 'PASS', 'PASS-RULE', 'COMPATIBLE', 'DNS']
const REJECT_PROXY_TYPES = new Set(['reject', 'reject-drop', 'pass', 'pass-rule'])
const AUTO_GROUP_TYPES = new Set(['url-test', 'fallback', 'load-balance'])

export interface PostProxyResult {
  landingNames: string[]
  directProxy?: string
  globalProxy?: string
}

export interface ApplyPostProxyOptions {
  preProxy?: string
  preProxyDirect?: boolean
  selectedGroups?: Readonly<Record<string, string>>
}

export function restorePersistedPostProxyRules(
  rules: string[],
  proxies: MihomoProxy[],
  userNames: ReadonlySet<string>
): string[] {
  const dialers = new Map(
    proxies
      .filter((proxy) => LEGACY_POST_PROXY_NAME.test(proxy?.name) && !userNames.has(proxy.name))
      .map((proxy) => [proxy.name, proxy['dialer-proxy']])
  )
  return rules.map((rule) =>
    rewriteRuleTarget(rule, (target) => {
      let current = target
      const seen = new Set<string>()
      while (dialers.has(current)) {
        const next = dialers.get(current)
        if (!next || seen.has(current)) return target
        seen.add(current)
        current = next
      }
      return current
    })
  )
}

function findPassGroups(groups: MihomoProxyGroup[]): Set<string> {
  const passTargets = new Set(['PASS', 'PASS-RULE'])
  const parents = new Map<string, string[]>()
  for (const group of groups) {
    if (!group || typeof group.name !== 'string') continue
    const members: unknown[] = Array.isArray(group.proxies) ? group.proxies : []
    for (const member of [...members, group['empty-fallback']]) {
      if (typeof member !== 'string') continue
      const names = parents.get(member) ?? []
      names.push(group.name)
      parents.set(member, names)
    }
  }
  for (const target of passTargets) {
    for (const parent of parents.get(target) ?? []) passTargets.add(parent)
  }
  return passTargets
}

function findPureTargetGroups(
  groups: MihomoProxyGroup[],
  terminalTargets: ReadonlySet<string>
): Set<string> {
  const matched = new Set<string>()
  let changed = true
  while (changed) {
    changed = false
    for (const group of groups) {
      if (!group || typeof group.name !== 'string' || group.name === 'GLOBAL') continue
      if (matched.has(group.name)) continue
      if (
        (Array.isArray(group.use) && group.use.length > 0) ||
        group['include-all'] ||
        group['include-all-proxies'] ||
        group['include-all-providers']
      ) {
        continue
      }
      const members = Array.isArray(group.proxies)
        ? group.proxies.filter((member): member is string => typeof member === 'string')
        : []
      if (members.length === 0) continue
      const fallback = group['empty-fallback']
      const fallbackAllowed =
        fallback === undefined ||
        (typeof fallback === 'string' && (terminalTargets.has(fallback) || matched.has(fallback)))
      if (
        fallbackAllowed &&
        members.every((member) => terminalTargets.has(member) || matched.has(member))
      ) {
        matched.add(group.name)
        changed = true
      }
    }
  }
  return matched
}

function findSelectedLocalGroups(
  groups: MihomoProxyGroup[],
  localTerminals: ReadonlySet<string>,
  selectedGroups?: Readonly<Record<string, string>>
): Set<string> {
  const matched = new Set<string>()
  let changed = true
  while (changed) {
    changed = false
    for (const group of groups) {
      if (!group || typeof group.name !== 'string' || group.name === 'GLOBAL') continue
      if (group.type !== 'select' || matched.has(group.name)) continue
      const hasDynamicMembers =
        (Array.isArray(group.use) && group.use.length > 0) ||
        Boolean(group['include-all'] || group['include-all-proxies'] || group['include-all-providers'])
      const explicitMembers = Array.isArray(group.proxies)
        ? group.proxies.filter((member): member is string => typeof member === 'string')
        : []
      const live = selectedGroups?.[group.name]
      const selected =
        typeof live === 'string' &&
        live.length > 0 &&
        (hasDynamicMembers || explicitMembers.includes(live))
          ? live
          : (typeof group['default-selected'] === 'string' && group['default-selected']) ||
            explicitMembers[0]
      if (selected && (localTerminals.has(selected) || matched.has(selected))) {
        matched.add(group.name)
        changed = true
      }
    }
  }
  return matched
}

export function applyPostProxyPlan(
  profile: MihomoConfig,
  config?: IPostProxyConfig,
  preProxyOrOptions?: string | ApplyPostProxyOptions
): PostProxyResult {
  if (!config?.enable) return { landingNames: [] }
  if (typeof config.node?.type !== 'string' || !config.node.type.trim()) {
    throw new Error('后置代理节点必须配置有效的代理类型')
  }

  const options: ApplyPostProxyOptions =
    typeof preProxyOrOptions === 'string'
      ? { preProxy: preProxyOrOptions, preProxyDirect: true }
      : (preProxyOrOptions ?? {})
  const { preProxy, preProxyDirect = false, selectedGroups } = options

  const proxies = profile.proxies ?? []
  const groups = profile['proxy-groups'] ?? []
  const names = proxyNames(profile)

  if (config.proxyGlobal && !groups.some((group) => group?.name === 'GLOBAL')) {
    const existingProxyNames = proxies
      .map((proxy) => proxy?.name)
      .filter((proxyName): proxyName is string => typeof proxyName === 'string' && proxyName.length > 0)
    const existingGroupNames = groups
      .map((group) => group?.name)
      .filter((groupName): groupName is string => typeof groupName === 'string' && groupName.length > 0)
    const globalGroup = {
      name: 'GLOBAL',
      type: 'select',
      proxies: [...new Set(['DIRECT', 'REJECT', ...existingProxyNames, ...existingGroupNames])]
    } as MihomoProxyGroup
    profile['proxy-groups'] = [...groups, globalGroup]
    names.add('GLOBAL')
  }

  const currentGroups = profile['proxy-groups'] ?? groups
  const dialTargets = new Set([...proxies, ...currentGroups].map((item) => item?.name))
  if (config.proxyGlobal) dialTargets.add('GLOBAL')

  const skippedTargets = findPassGroups(currentGroups)
  for (const name of ALWAYS_SKIPPED_TARGETS) skippedTargets.add(name)
  if (!config.proxyDirect) skippedTargets.add('DIRECT')
  if (!config.proxyGlobal) skippedTargets.add('GLOBAL')
  if (preProxy && (!config.proxyDirect || !preProxyDirect)) skippedTargets.add(preProxy)

  const rejectTerminals = new Set(['REJECT', 'REJECT-DROP', 'PASS', 'PASS-RULE'])
  const localTerminals = new Set([
    'DIRECT',
    'REJECT',
    'REJECT-DROP',
    'PASS',
    'PASS-RULE',
    'COMPATIBLE',
    'DNS'
  ])
  if (preProxy && preProxyDirect) localTerminals.add(preProxy)

  for (const proxy of proxies) {
    const type = typeof proxy?.type === 'string' ? proxy.type.toLowerCase() : ''
    if (!type) continue
    if (REJECT_PROXY_TYPES.has(type)) {
      skippedTargets.add(proxy.name)
      rejectTerminals.add(proxy.name)
      localTerminals.add(proxy.name)
    } else if (localProxyTypes.has(type)) {
      localTerminals.add(proxy.name)
      if (!config.proxyDirect || type !== 'direct') {
        skippedTargets.add(proxy.name)
      }
    }
  }

  for (const groupName of findPureTargetGroups(currentGroups, rejectTerminals)) {
    skippedTargets.add(groupName)
  }
  if (!config.proxyDirect) {
    for (const groupName of findPureTargetGroups(currentGroups, localTerminals)) {
      skippedTargets.add(groupName)
    }
    for (const groupName of findSelectedLocalGroups(currentGroups, localTerminals, selectedGroups)) {
      skippedTargets.add(groupName)
    }
  }

  const landingNodes = new Map<string, MihomoProxy>()
  const ensureLandingNode = (key: string, dialerProxy?: string): MihomoProxy => {
    let landingNode = landingNodes.get(key)
    if (!landingNode) {
      const hash = createHash('sha256').update(key).digest('hex').slice(0, 12)
      landingNode = {
        ...config.node,
        name: allocateProxyName(names, `${POST_PROXY_PREFIX}${hash}`)
      } as MihomoProxy
      if (dialerProxy !== undefined) {
        landingNode['dialer-proxy'] = dialerProxy
      } else {
        delete landingNode['dialer-proxy']
      }
      landingNodes.set(key, landingNode)
    }
    return landingNode
  }

  let directProxy: string | undefined
  if (config.proxyDirect) {
    if (preProxy && preProxyDirect && dialTargets.has(preProxy)) {
      directProxy = ensureLandingNode(preProxy, preProxy).name
    } else {
      directProxy = ensureLandingNode('DIRECT', undefined).name
    }
  }
  const globalProxy = config.proxyGlobal
    ? ensureLandingNode('GLOBAL', 'GLOBAL').name
    : undefined

  const rewriteTarget = (target: string): string => {
    if (skippedTargets.has(target)) return target
    if (target === 'DIRECT') return ensureLandingNode('DIRECT', undefined).name
    if (target === 'GLOBAL') return ensureLandingNode('GLOBAL', 'GLOBAL').name
    if (!dialTargets.has(target)) throw new Error(`后置代理规则引用不存在的出站：${target}`)
    return ensureLandingNode(target, target).name
  }

  rewriteProfileRuleTargets(profile, rewriteTarget)
  rewriteProfileOutboundTargets(profile, rewriteTarget)

  const landings = [...landingNodes.values()]
  if (landings.length === 0) return { landingNames: [] }
  profile.proxies = [...landings, ...proxies]
  const landingNames = landings.map((node) => node.name)
  const exclusion = `^(?:${landingNames.map(escapeRegExp).join('|')})$`
  if (Array.isArray(profile['proxy-groups'])) {
    profile['proxy-groups'] = currentGroups.map((group) => {
      if (!group || typeof group !== 'object') return group
      let updated =
        group['include-all'] || group['include-all-proxies']
          ? appendExcludeFilter(group, exclusion)
          : group
      if (
        !config.proxyDirect &&
        typeof updated.type === 'string' &&
        AUTO_GROUP_TYPES.has(updated.type.toLowerCase()) &&
        updated.name !== 'GLOBAL' &&
        !skippedTargets.has(updated.name)
      ) {
        const emptyFallback = updated['empty-fallback']
        if (
          emptyFallback === undefined ||
          emptyFallback === '' ||
          (typeof emptyFallback === 'string' && emptyFallback.toUpperCase() === 'COMPATIBLE')
        ) {
          updated = { ...updated, 'empty-fallback': 'REJECT' }
        }
      }
      return updated
    })
  }
  return { landingNames, directProxy, globalProxy }
}

export function applyPostProxy(
  profile: MihomoConfig,
  config?: IPostProxyConfig,
  preProxy?: string
): string[] {
  return applyPostProxyPlan(profile, config, preProxy).landingNames
}
