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

const LEGACY_DIRECT_NAME = /^__SPARKLE_PRE_PROXY(?:_DIRECT)?__(?:_\d+)?$/

export function restorePersistedPreProxyRules(
  rules: string[],
  userNames: ReadonlySet<string>
): string[] {
  return rules.map((rule) =>
    rewriteRuleTarget(rule, (target) =>
      LEGACY_DIRECT_NAME.test(target) && !userNames.has(target) ? 'DIRECT' : target
    )
  )
}

function rewriteDirectInGroup(group: MihomoProxyGroup, preProxy: string): MihomoProxyGroup {
  const rewrite = (name: string): string => (name === 'DIRECT' ? preProxy : name)
  const updated = { ...group }
  if (Array.isArray(group.proxies)) {
    const members = [...new Set(group.proxies.map(rewrite))]
    // A saved DIRECT selection can outlive the member name in Mihomo's cache.
    updated.proxies =
      group.type === 'select' &&
      group['default-selected'] === 'DIRECT' &&
      members.includes(preProxy)
        ? [preProxy, ...members.filter((name) => name !== preProxy)]
        : members
  }
  if (group['default-selected'] === 'DIRECT') updated['default-selected'] = preProxy
  if (group['empty-fallback'] === 'DIRECT') updated['empty-fallback'] = preProxy
  return updated
}

function rewriteDirectTargets(profile: MihomoConfig, preProxy: string): void {
  const rewrite = (name: string): string => (name === 'DIRECT' ? preProxy : name)
  rewriteProfileRuleTargets(profile, rewrite)
  rewriteProfileOutboundTargets(profile, rewrite)
  if (!Array.isArray(profile['proxy-groups'])) return
  profile['proxy-groups'] = profile['proxy-groups'].map((group) => {
    if (!group || typeof group !== 'object' || group.name === 'GLOBAL') return group
    return rewriteDirectInGroup(group, preProxy)
  })
}

function excludePreProxyFromAutoGroups(
  profile: MihomoConfig,
  preProxy: string,
  keepInGlobal: boolean
): void {
  if (!Array.isArray(profile['proxy-groups'])) return
  const pattern = `^${escapeRegExp(preProxy)}$`
  profile['proxy-groups'] = profile['proxy-groups'].map((group) => {
    if (!group || typeof group !== 'object') return group
    if (!group['include-all'] && !group['include-all-proxies']) return group
    if (keepInGlobal && group.name === 'GLOBAL') return group
    const explicitMembers = Array.isArray(group.proxies) ? group.proxies : []
    if (
      explicitMembers.includes(preProxy) ||
      group['default-selected'] === preProxy ||
      group['empty-fallback'] === preProxy
    ) {
      return group
    }
    return appendExcludeFilter(group, pattern)
  })
}

export function findPreProxySkippedProviders(profile: MihomoConfig): string[] {
  const skipped: string[] = []
  for (const [providerName, provider] of Object.entries(profile['proxy-providers'] ?? {})) {
    if (!provider || typeof provider !== 'object') continue
    const overrides = provider.override
    if (!overrides?.['dialer-proxy'] && overrides?.['override-expr']) {
      skipped.push(providerName)
    }
  }
  return skipped
}

function rewriteGlobalTargets(profile: MihomoConfig, preProxy: string): void {
  const existingGroups = Array.isArray(profile['proxy-groups']) ? profile['proxy-groups'] : []
  const hasGlobal = existingGroups.some((group) => group?.name === 'GLOBAL')
  if (hasGlobal) {
    profile['proxy-groups'] = existingGroups.map((group) => {
      if (!group || typeof group !== 'object' || group.name !== 'GLOBAL') return group
      return rewriteDirectInGroup(group, preProxy)
    })
    return
  }

  const groupNames = existingGroups
    .map((group) => group?.name)
    .filter((groupName): groupName is string => typeof groupName === 'string' && groupName.length > 0)
  const otherProxyNames = (profile.proxies ?? [])
    .map((proxy) => proxy?.name)
    .filter(
      (proxyName): proxyName is string =>
        typeof proxyName === 'string' && proxyName.length > 0 && proxyName !== preProxy
    )
  const globalGroup = {
    name: 'GLOBAL',
    type: 'select',
    proxies: [...new Set([preProxy, 'REJECT', ...otherProxyNames, ...groupNames])]
  } as MihomoProxyGroup
  profile['proxy-groups'] = [...existingGroups, globalGroup]
}

export function applyPreProxy(profile: MihomoConfig, config?: IPreProxyConfig): string | undefined {
  if (!config?.enable) return undefined
  if (typeof config.node?.type !== 'string' || !config.node.type.trim()) {
    throw new Error('前置代理节点必须配置有效的代理类型')
  }

  const name = allocateProxyName(proxyNames(profile), '前置代理')
  const preProxy = { ...config.node, name } as MihomoProxy
  delete preProxy['dialer-proxy']
  const proxies = profile.proxies ?? []
  profile.proxies = [
    preProxy,
    ...proxies.map((proxy) => {
      if (
        typeof proxy?.type !== 'string' ||
        localProxyTypes.has(proxy.type.toLowerCase()) ||
        proxy['dialer-proxy']
      ) {
        return proxy
      }
      return { ...proxy, 'dialer-proxy': name }
    })
  ]
  if (config.proxyDirect) rewriteDirectTargets(profile, name)
  if (config.proxyGlobal) rewriteGlobalTargets(profile, name)
  excludePreProxyFromAutoGroups(profile, name, Boolean(config.proxyGlobal))

  for (const [providerName, provider] of Object.entries(profile['proxy-providers'] ?? {})) {
    if (!provider || typeof provider !== 'object') continue
    const updated = { ...provider }
    if (provider.type === 'http' && !provider.proxy) updated.proxy = name
    const overrides = provider.override
    // Provider expressions run after fixed fields and may take ownership of the entire node.
    if (!overrides?.['dialer-proxy'] && !overrides?.['override-expr']) {
      updated.override = { ...overrides, 'dialer-proxy': name }
    }
    profile['proxy-providers']![providerName] = updated
  }

  for (const [providerName, provider] of Object.entries(profile['rule-providers'] ?? {})) {
    if (!provider || typeof provider !== 'object') continue
    if (provider.type === 'http' && !provider.proxy) {
      profile['rule-providers']![providerName] = { ...provider, proxy: name }
    }
  }

  if (profile.ntp && typeof profile.ntp === 'object' && profile.ntp.enable && !profile.ntp['dialer-proxy']) {
    profile.ntp = { ...profile.ntp, 'dialer-proxy': name }
  }
  return name
}
