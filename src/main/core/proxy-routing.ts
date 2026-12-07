import { isIP } from 'node:net'

const builtInTargets = [
  'DIRECT',
  'REJECT',
  'REJECT-DROP',
  'PASS',
  'PASS-RULE',
  'COMPATIBLE',
  'DNS',
  'GLOBAL'
]

export const localProxyTypes = new Set(builtInTargets.map((name) => name.toLowerCase()))

export function proxyNames(profile: MihomoConfig): Set<string> {
  const names = new Set(builtInTargets)
  for (const items of [profile.proxies, profile['proxy-groups']]) {
    if (!Array.isArray(items)) continue
    for (const item of items) {
      if (typeof item?.name === 'string') names.add(item.name)
    }
  }
  for (const name of Object.keys(profile['proxy-providers'] ?? {})) names.add(name)
  return names
}

export function allocateProxyName(names: Set<string>, base: string): string {
  let name = base
  let suffix = 2
  while (names.has(name)) name = `${base}_${suffix++}`
  names.add(name)
  return name
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function appendExcludeFilter(group: MihomoProxyGroup, pattern: string): MihomoProxyGroup {
  const existing = typeof group['exclude-filter'] === 'string' ? group['exclude-filter'] : ''
  const segments = existing ? existing.split('`').filter(Boolean) : []
  if (segments.includes(pattern)) return group
  return {
    ...group,
    'exclude-filter': existing ? `${existing}\`${pattern}` : pattern
  }
}

export function extractNodeServerDomains(node?: Record<string, unknown>): string[] {
  if (!node || typeof node !== 'object') return []
  const domains = new Set<string>()
  const addHost = (value: unknown): void => {
    if (typeof value !== 'string') return
    const host = value.trim().replace(/^\[(.*)\]$/, '$1')
    if (!host || host.toLowerCase() === 'localhost' || isIP(host) !== 0) return
    domains.add(host.toLowerCase())
  }
  addHost(node.server)
  if (Array.isArray(node.peers)) {
    for (const peer of node.peers) {
      if (peer && typeof peer === 'object') {
        addHost((peer as Record<string, unknown>).server)
      }
    }
  }
  return [...domains]
}

function splitRule(rule: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let index = 0; index < rule.length; index++) {
    const character = rule[index]
    if (character === '(') depth++
    if (character === ')' && depth > 0) depth--
    if (character === ',' && depth === 0) {
      parts.push(rule.slice(start, index).trim())
      start = index + 1
    }
  }
  parts.push(rule.slice(start).trim())
  return parts
}

function ruleTargetIndex(parts: string[]): number {
  let index = parts.length - 1
  while (index > 0 && ['no-resolve', 'src'].includes(parts[index].toLowerCase())) index--
  return index
}

export function getRuleTarget(rule: string): { type: string; target: string } {
  const parts = splitRule(rule)
  const index = ruleTargetIndex(parts)
  return { type: parts[0].toUpperCase(), target: index > 0 ? parts[index] : '' }
}

export function rewriteRuleTarget(rule: string, rewrite: (target: string) => string): string {
  const parts = splitRule(rule)
  if (parts[0].toUpperCase() === 'SUB-RULE') return rule
  const index = ruleTargetIndex(parts)
  if (index < 1 || !parts[index]) return rule
  const target = rewrite(parts[index])
  if (target === parts[index]) return rule
  parts[index] = target
  return parts.join(',')
}

export function rewriteProfileRuleTargets(
  profile: MihomoConfig,
  rewrite: (target: string) => string
): void {
  const rewriteRules = (rules: string[]): string[] =>
    rules.map((rule) => (typeof rule === 'string' ? rewriteRuleTarget(rule, rewrite) : rule))
  if (Array.isArray(profile.rules)) profile.rules = rewriteRules(profile.rules)
  if (!profile['sub-rules'] || typeof profile['sub-rules'] !== 'object') return
  profile['sub-rules'] = Object.fromEntries(
    Object.entries(profile['sub-rules']).map(([name, rules]) => [
      name,
      Array.isArray(rules) ? rewriteRules(rules) : rules
    ])
  )
}

export function rewriteProfileOutboundTargets(
  profile: MihomoConfig,
  rewrite: (target: string) => string
): void {
  if (Array.isArray(profile.listeners)) {
    profile.listeners = profile.listeners.map((listener) => {
      if (!listener || typeof listener !== 'object' || typeof listener.proxy !== 'string') {
        return listener
      }
      const current = listener.proxy.trim()
      if (!current) return listener
      const next = rewrite(current)
      return next === current ? listener : { ...listener, proxy: next }
    })
  }
  if (Array.isArray(profile.tunnels)) {
    profile.tunnels = profile.tunnels.map((tunnel) => {
      if (typeof tunnel === 'string') {
        const parts = tunnel.split(',').map((part) => part.trim())
        if (parts.length < 4 || !parts[3]) return tunnel
        const next = rewrite(parts[3])
        if (next === parts[3]) return tunnel
        parts[3] = next
        return parts.join(',')
      }
      if (tunnel && typeof tunnel === 'object' && typeof tunnel.proxy === 'string') {
        const current = tunnel.proxy.trim()
        if (!current) return tunnel
        const next = rewrite(current)
        return next === current ? tunnel : { ...tunnel, proxy: next }
      }
      return tunnel
    })
  }
}

export function hardenDnsForProxyChain(
  profile: MihomoConfig,
  options: {
    hasProxyChain: boolean
    hasDomainServer: boolean
    isModeCaptured: boolean
  }
): void {
  if (!options.hasProxyChain || !profile.dns?.enable) return
  if (!options.hasDomainServer && !options.isModeCaptured) return

  const dnsConfig = profile.dns as MihomoDNSConfig
  const proxyNs = Array.isArray(dnsConfig['proxy-server-nameserver'])
    ? dnsConfig['proxy-server-nameserver'].filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0
      )
    : []
  const defaultNs = Array.isArray(dnsConfig['default-nameserver'])
    ? dnsConfig['default-nameserver'].filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0
      )
    : []

  if (proxyNs.length === 0 && defaultNs.length > 0) {
    dnsConfig['proxy-server-nameserver'] = [...defaultNs]
  }

  const resolvedProxyNs = Array.isArray(dnsConfig['proxy-server-nameserver'])
    ? dnsConfig['proxy-server-nameserver'].filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0
      )
    : []
  if (dnsConfig['respect-rules'] === true && resolvedProxyNs.length === 0) {
    delete dnsConfig['respect-rules']
  }
}

export function setProfileMode(
  profile: MihomoConfig,
  mode: OutboundMode,
  directProxy?: string,
  previousMode?: OutboundMode,
  globalProxy?: string
): void {
  if (
    ((directProxy && previousMode === 'direct') || (globalProxy && previousMode === 'global')) &&
    Array.isArray(profile.rules)
  ) {
    profile.rules = profile.rules.slice(2)
  }
  if (directProxy && mode === 'direct') {
    profile.mode = 'rule'
    profile.rules = [`MATCH,${directProxy}`, 'MATCH,REJECT', ...(profile.rules ?? [])]
  } else if (globalProxy && mode === 'global') {
    profile.mode = 'rule'
    profile.rules = [`MATCH,${globalProxy}`, 'MATCH,REJECT', ...(profile.rules ?? [])]
  } else {
    profile.mode = mode
  }
}
