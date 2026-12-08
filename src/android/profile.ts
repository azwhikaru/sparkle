import { applyPreProxy } from '../main/core/preProxy'
import { applyPostProxyPlan } from '../main/core/postProxy'
import { applyProfileRuleEdits, type ProfileRuleEdits } from '../main/core/profile-rule-edits'
import {
  extractNodeServerDomains,
  hardenDnsForProxyChain,
  setProfileMode
} from '../main/core/proxy-routing'
import { deepMerge } from '../main/utils/merge'
import { parseYaml, stringifyYaml } from '../main/utils/yaml'
import { decryptAgeText, isAgeEncryptedText } from '../main/utils/age'

export interface AndroidState {
  app: AppConfig
  controlled: Partial<MihomoConfig>
  profiles: ProfileConfig
  profileData: Record<string, string>
  overrides: OverrideConfig
  overrideData: Record<string, string>
  ruleEdits: Record<string, ProfileRuleEdits>
  selectedGroups?: Record<string, string>
  themes?: Record<string, string>
  maintenance?: Record<string, number>
}

export function parseProfile(text: string): MihomoConfig {
  const value = parseYaml<MihomoConfig>(text)
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('配置必须是 YAML 映射')
  return value
}

export function parseOverrideYaml(text: string): Partial<MihomoConfig> {
  const value = parseYaml<Partial<MihomoConfig> | null | undefined>(text)
  if (value == null) return {}
  if (typeof value !== 'object' || Array.isArray(value))
    throw new Error('覆写配置必须是 YAML 映射')
  return value
}

export async function prepareAndroidProfile(
  state: AndroidState,
  runScript: (script: string, profile: MihomoConfig, id: string) => Promise<MihomoConfig>,
  selectedGroups = state.selectedGroups
) {
  const current = state.profiles.current
  let rawYaml = current
    ? state.profileData[current]
    : 'proxies: []\nproxy-groups: []\nrules: ["MATCH,DIRECT"]\n'
  if (rawYaml === undefined) throw new Error('找不到当前订阅内容')
  const item = state.profiles.items.find((item) => item.id === current)
  if (isAgeEncryptedText(rawYaml)) rawYaml = await decryptAgeText(rawYaml, item?.ageIdentity)
  let profile = parseProfile(rawYaml)
  const parsedYaml = stringifyYaml(profile)
  const selected = [
    ...new Set([
      ...state.overrides.items.filter((item) => item.global).map((item) => item.id),
      ...(item?.override ?? [])
    ])
  ]
  for (const id of selected) {
    const override = state.overrides.items.find((item) => item.id === id)
    const text = state.overrideData[id]
    if (!override || text === undefined) throw new Error(`找不到覆写：${id}`)
    if (override.ext === 'js') profile = await runScript(text, profile, id)
    else profile = deepMerge(profile, parseOverrideYaml(text), true)
  }
  const baseRules = [...(profile.rules ?? [])]
  const edit = state.ruleEdits[current ?? '']
  const rules = edit ? applyProfileRuleEdits(baseRules, edit) : baseRules
  profile.rules = rules
  const overriddenYaml = stringifyYaml(profile)
  const controlled = structuredClone(state.controlled)
  if (!state.app.controlDns) {
    delete controlled.dns
    delete controlled.hosts
  }
  if (!state.app.controlSniff) delete controlled.sniffer
  profile = deepMerge(profile, controlled)
  const mode = profile.mode ?? 'rule'
  const pre = state.app.preProxy
  const effectivePre = pre?.enable && (mode !== 'global' || pre.proxyGlobal) ? pre : undefined
  const preName = applyPreProxy(profile, effectivePre)
  const post = applyPostProxyPlan(profile, state.app.postProxy, {
    preProxy: preName,
    preProxyDirect: Boolean(preName && effectivePre?.proxyDirect),
    selectedGroups
  })
  const direct = post.directProxy ?? (effectivePre?.proxyDirect ? preName : undefined)
  if (direct) profile.rules = [...(profile.rules ?? []), `MATCH,${direct}`, 'MATCH,REJECT']
  setProfileMode(profile, mode, direct, undefined, post.globalProxy)
  hardenDnsForProxyChain(profile, {
    hasProxyChain: Boolean(preName || post.landingNames.length),
    hasDomainServer:
      extractNodeServerDomains(effectivePre?.node).length > 0 ||
      (Boolean(state.app.postProxy?.enable) &&
        extractNodeServerDomains(state.app.postProxy?.node).length > 0),
    isModeCaptured: Boolean(
      (direct && mode === 'direct') || (post.globalProxy && mode === 'global')
    )
  })
  // Android owns the interface. Never let imported desktop settings create another TUN.
  const mobile = profile as Partial<MihomoConfig>
  for (const key of [
    'tun',
    'interface-name',
    'routing-mark',
    'external-controller-unix',
    'external-controller-pipe',
    'external-controller-tls',
    'external-ui',
    'external-ui-url'
  ])
    delete mobile[key]
  profile['external-controller'] = ''
  profile.secret = ''
  if (state.controlled['external-ui']) profile['external-ui'] = state.controlled['external-ui']
  if (state.controlled['external-ui-url']) profile['external-ui-url'] = state.controlled['external-ui-url']
  profile['redir-port'] = 0
  profile['tproxy-port'] = 0
  if (profile.ntp) profile.ntp['write-to-system'] = false
  return {
    profile,
    rawYaml,
    parsedYaml,
    overriddenYaml,
    yaml: stringifyYaml(profile),
    baseRules,
    rules,
    postProxyNames: post.landingNames,
    editor: {
      current,
      rules,
      generatedProxyNames: [...(preName ? [preName] : []), ...post.landingNames],
      ruleOffset: (direct && mode === 'direct') || (post.globalProxy && mode === 'global') ? 2 : 0
    } satisfies RuleEditorState
  }
}
