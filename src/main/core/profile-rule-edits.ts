export interface ProfileRuleEdits {
  rules: string[]
  base?: string[]
}

export function equalRules(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((rule, index) => rule === right[index])
}

type RuleEntry = { id: string; rule: string }

function identifyRules(rules: string[]): RuleEntry[] {
  const occurrences = new Map<string, number>()
  return rules.map((rule) => {
    const occurrence = (occurrences.get(rule) ?? 0) + 1
    occurrences.set(rule, occurrence)
    return { id: `${occurrence}:${rule}`, rule }
  })
}

function additionsByAnchor(
  entries: RuleEntry[],
  anchors: Set<string>,
  excluded: Set<string>
): Map<string | undefined, string[]> {
  const additions = new Map<string | undefined, string[]>()
  let pending: string[] = []
  for (const entry of entries) {
    if (anchors.has(entry.id)) {
      additions.set(entry.id, pending)
      pending = []
    } else if (!excluded.has(entry.id)) {
      pending.push(entry.rule)
    }
  }
  additions.set(undefined, pending)
  return additions
}

export function applyProfileRuleEdits(source: string[], edits: ProfileRuleEdits): string[] {
  const { base, rules } = edits
  if (!base || equalRules(base, source)) return [...rules]
  if (equalRules(base, rules)) return [...source]

  const original = identifyRules(base)
  const saved = identifyRules(rules)
  const incoming = identifyRules(source)
  const originalIds = new Set(original.map(({ id }) => id))
  const savedIds = new Set(saved.map(({ id }) => id))
  const incomingIds = new Set(incoming.map(({ id }) => id))
  const anchors = new Set([...originalIds].filter((id) => savedIds.has(id) && incomingIds.has(id)))
  const savedOrder = saved.filter(({ id }) => anchors.has(id))
  const localOrderChanged = !equalRules(
    original.filter(({ id }) => anchors.has(id)).map(({ id }) => id),
    savedOrder.map(({ id }) => id)
  )
  const order = localOrderChanged ? savedOrder : incoming.filter(({ id }) => anchors.has(id))
  const sourceAdditions = additionsByAnchor(incoming, anchors, originalIds)
  const localAdditions = additionsByAnchor(
    saved,
    anchors,
    new Set([...originalIds, ...incomingIds])
  )
  const result: string[] = []
  for (const { id, rule } of order) {
    result.push(...(sourceAdditions.get(id) ?? []), ...(localAdditions.get(id) ?? []), rule)
  }
  return result.concat(sourceAdditions.get(undefined) ?? [], localAdditions.get(undefined) ?? [])
}
