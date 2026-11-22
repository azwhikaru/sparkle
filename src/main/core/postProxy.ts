import { createHash } from 'node:crypto'
import {
  allocateProxyName,
  localProxyTypes,
  proxyNames,
  rewriteProfileRuleTargets,
  rewriteRuleTarget
} from './proxy-routing'

const POST_PROXY_PREFIX = '__SPARKLE_POST_PROXY__'
const LEGACY_POST_PROXY_NAME = /^__SPARKLE_POST_PROXY__(?:_\d+)?$/
const LOCAL_TARGETS = [
  'DIRECT',
  'REJECT',
  'REJECT-DROP',
  'PASS',
  'PASS-RULE',
  'COMPATIBLE',
  'DNS',
  'GLOBAL'
]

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

export function applyPostProxy(
  profile: MihomoConfig,
  config?: IPostProxyConfig,
  preProxy?: string
): string[] {
  if (!config?.enable) return []
  if (typeof config.node?.type !== 'string' || !config.node.type.trim()) {
    throw new Error('后置代理节点必须配置有效的代理类型')
  }

  const proxies = profile.proxies ?? []
  const groups = profile['proxy-groups'] ?? []
  const names = proxyNames(profile)
  const dialTargets = new Set([...proxies, ...groups].map((item) => item?.name))
  const skippedTargets = findPassGroups(groups)
  for (const name of LOCAL_TARGETS) skippedTargets.add(name)
  if (preProxy) skippedTargets.add(preProxy)
  for (const proxy of proxies) {
    if (typeof proxy?.type === 'string' && localProxyTypes.has(proxy.type.toLowerCase())) {
      skippedTargets.add(proxy.name)
    }
  }

  const landingNodes = new Map<string, MihomoProxy>()
  rewriteProfileRuleTargets(profile, (target) => {
    if (skippedTargets.has(target)) return target
    if (!dialTargets.has(target)) throw new Error(`后置代理规则引用不存在的出站：${target}`)
    let landingNode = landingNodes.get(target)
    if (!landingNode) {
      const hash = createHash('sha256').update(target).digest('hex').slice(0, 12)
      landingNode = {
        ...config.node,
        name: allocateProxyName(names, `${POST_PROXY_PREFIX}${hash}`),
        'dialer-proxy': target
      } as MihomoProxy
      landingNodes.set(target, landingNode)
    }
    return landingNode.name
  })

  const landings = [...landingNodes.values()]
  if (landings.length === 0) return []
  profile.proxies = [...landings, ...proxies]
  const landingNames = landings.map((node) => node.name)
  const exclusion = `^(?:${landingNames.join('|')})$`
  if (Array.isArray(profile['proxy-groups'])) {
    profile['proxy-groups'] = groups.map((group) => {
      if (!group?.['include-all'] && !group?.['include-all-proxies']) return group
      const existing = group['exclude-filter']
      return {
        ...group,
        'exclude-filter':
          typeof existing === 'string' && existing ? `${existing}\`${exclusion}` : exclusion
      }
    })
  }
  return landingNames
}
