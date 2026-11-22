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

export function setProfileMode(
  profile: MihomoConfig,
  mode: OutboundMode,
  directProxy?: string,
  previousMode?: OutboundMode
): void {
  if (directProxy && previousMode === 'direct' && Array.isArray(profile.rules)) {
    profile.rules = profile.rules.slice(2)
  }
  if (directProxy && mode === 'direct') {
    profile.mode = 'rule'
    profile.rules = [`MATCH,${directProxy}`, 'MATCH,REJECT', ...(profile.rules ?? [])]
  } else {
    profile.mode = mode
  }
}
