import {
  allocateProxyName,
  localProxyTypes,
  proxyNames,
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

function rewriteDirectTargets(profile: MihomoConfig, preProxy: string): void {
  const rewrite = (name: string): string => (name === 'DIRECT' ? preProxy : name)
  rewriteProfileRuleTargets(profile, rewrite)
  if (!Array.isArray(profile['proxy-groups'])) return
  profile['proxy-groups'] = profile['proxy-groups'].map((group) => {
    if (!group || typeof group !== 'object' || group.name === 'GLOBAL') return group
    const updated = { ...group }
    if (Array.isArray(group.proxies)) {
      const members = group.proxies.map(rewrite)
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
  })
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
  return name
}
