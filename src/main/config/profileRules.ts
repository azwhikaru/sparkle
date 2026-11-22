import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'fs/promises'
import { profileRulesPath } from '../utils/dirs'
import { parseYaml, stringifyYaml } from '../utils/yaml'
import type { ProfileRuleEdits } from '../core/profile-rule-edits'

function isRules(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((rule) => typeof rule === 'string')
}

export async function getProfileRules(
  id: string | undefined
): Promise<ProfileRuleEdits | undefined> {
  const content = await readFile(profileRulesPath(id), 'utf-8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    }
  )
  if (content === undefined) return undefined
  const config = parseYaml<Partial<ProfileRuleEdits>>(content)
  if (!config || !Array.isArray(config.rules)) return undefined
  return {
    rules: config.rules.filter((rule) => typeof rule === 'string'),
    base: isRules(config.base) ? config.base : undefined
  }
}

export async function setProfileRules(
  id: string | undefined,
  edits: ProfileRuleEdits
): Promise<void> {
  const target = profileRulesPath(id)
  const temporary = `${target}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, stringifyYaml(edits), { encoding: 'utf-8', mode: 0o600 })
    await rename(temporary, target)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

export async function removeProfileRules(id: string | undefined): Promise<void> {
  await rm(profileRulesPath(id), { force: true })
}
