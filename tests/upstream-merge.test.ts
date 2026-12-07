import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyPreProxy,
  findPreProxySkippedProviders,
  restorePersistedPreProxyRules
} from '../src/main/core/preProxy'
import { applyPostProxy, applyPostProxyPlan, restorePersistedPostProxyRules } from '../src/main/core/postProxy'
import {
  extractNodeServerDomains,
  hardenDnsForProxyChain,
  setProfileMode
} from '../src/main/core/proxy-routing'
import {
  POST_PROXY_TEMPLATES,
  getPostProxyProtocolWarning,
  hasDomainProxyServer
} from '../src/renderer/src/components/preproxy/pre-proxy-templates'
import { applyProfileRuleEdits } from '../src/main/core/profile-rule-edits'
import { mergeProxySettings } from '../src/main/config/proxy-settings'
import { parseYaml, stringifyYaml } from '../src/main/utils/yaml'
import { normalizeThemeCss } from '../src/main/utils/theme-css'
import {
  parseMihomoRule,
  stringifyMihomoRule,
  validateMihomoRuleDraft
} from '../src/renderer/src/utils/mihomo-rule'
import {
  normalizeDelayTestConcurrency,
  runDelayTestsWithConcurrency
} from '../src/renderer/src/utils/delay-test'

const node = { type: 'socks5', server: '127.0.0.1', port: 1080, udp: true }

test('saving a SOCKS node replaces the VLESS document and keeps its toggle settings', () => {
  const prior = {
    preProxy: {
      enable: true,
      proxyDirect: true,
      node: {
        type: 'vless',
        server: 'localhost',
        port: 443,
        uuid: 'placeholder',
        tls: true,
        'reality-opts': { 'short-id': '1234' },
        'ws-opts': { path: '/relay' }
      }
    },
    postProxy: { enable: false, node: { ...node } }
  } as AppConfig
  const defaults = { preProxy: { enable: false, node }, postProxy: { enable: false, node } }
  const switched = mergeProxySettings(prior, { preProxy: { node } }, defaults)
  assert.deepEqual(switched.preProxy, { enable: true, proxyDirect: true, node })
  assert.deepEqual(switched.postProxy, prior.postProxy)

  const socksWithoutOptionalFields = { type: 'socks5', server: 'localhost', port: 1080 }
  const edited = mergeProxySettings(
    switched,
    { preProxy: { node: socksWithoutOptionalFields } },
    defaults
  )
  const reloaded = parseYaml<AppConfig>(stringifyYaml(edited))
  assert.deepEqual(reloaded.preProxy?.node, socksWithoutOptionalFields)
  assert.deepEqual(
    mergeProxySettings(reloaded, { preProxy: { enable: false } }, defaults).preProxy,
    {
      enable: false,
      proxyDirect: true,
      node: socksWithoutOptionalFields
    }
  )
})

const createProfile = () =>
  ({
    mode: 'rule',
    proxies: [
      { name: '节点', type: 'ss', server: 'example.com', port: 443 },
      { name: '直连', type: 'direct' }
    ],
    'proxy-groups': [
      { name: '代理组', type: 'select', proxies: ['节点', 'DIRECT'], 'include-all': true }
    ],
    'proxy-providers': {
      订阅: { type: 'http', url: 'https://example.com', override: { udp: true } }
    },
    rules: [
      'DOMAIN,example.com,代理组',
      'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve,src',
      'AND,((DOMAIN,local.test),(NETWORK,TCP)),DIRECT',
      'SUB-RULE,(NETWORK,TCP),子规则',
      'MATCH,代理组'
    ],
    'sub-rules': { 子规则: ['DOMAIN,other.test,节点', 'MATCH,DIRECT'] }
  }) as unknown as MihomoConfig

test('disabled pre/post proxies leave subscriptions and rules intact', () => {
  const profile = createProfile()
  const original = structuredClone(profile)
  applyPreProxy(profile, { enable: false, node })
  applyPostProxy(profile, { enable: false, node })
  assert.deepEqual(profile, original)
})

test('preproxy chains remote nodes and providers without changing normal DIRECT traffic', () => {
  const profile = createProfile()
  const rules = [...profile.rules!]
  const originalNode = structuredClone(node)
  applyPreProxy(profile, { enable: true, node })
  assert.equal(profile.proxies![1]['dialer-proxy'], '前置代理')
  assert.equal(profile.proxies![2]['dialer-proxy'], undefined)
  assert.equal(profile.proxies![0]['dialer-proxy'], undefined)
  assert.equal(profile['proxy-providers']!.订阅.proxy, '前置代理')
  assert.deepEqual(profile['proxy-providers']!.订阅.override, {
    udp: true,
    'dialer-proxy': '前置代理'
  })
  assert.deepEqual(profile.rules, rules)
  assert.deepEqual(node, originalNode)
})

test('preproxy DIRECT option handles groups, nested rules and rule options', () => {
  const profile = createProfile()
  const rules = [...profile.rules!]
  applyPreProxy(profile, { enable: true, proxyDirect: true, node })
  assert.equal(profile.rules![1], 'IP-CIDR,10.0.0.0/8,前置代理,no-resolve,src')
  assert.equal(profile.rules![2], 'AND,((DOMAIN,local.test),(NETWORK,TCP)),前置代理')
  assert.equal(profile.rules![3], rules[3])
  assert.equal(profile['sub-rules']!.子规则[1], 'MATCH,前置代理')
  assert.deepEqual(profile['proxy-groups']![0].proxies, ['节点', '前置代理'])
})

test('DIRECT capture uses private rules and leaves a custom GLOBAL group intact', () => {
  const profile = createProfile()
  profile.mode = 'direct'
  const global = { name: 'GLOBAL', type: 'select', proxies: ['DIRECT', '节点'] }
  profile['proxy-groups']!.push(global, { ...global, name: '前置代理' })
  profile.proxies!.push({ ...node, name: '前置代理_2' })
  const preProxy = applyPreProxy(profile, { enable: true, proxyDirect: true, node })
  assert.equal(profile.proxies![0].name, '前置代理_3')
  const rules = [...profile.rules!]
  setProfileMode(profile, 'direct', preProxy)
  assert.equal(profile.mode, 'rule')
  assert.deepEqual(profile.rules!.slice(0, 2), ['MATCH,前置代理_3', 'MATCH,REJECT'])
  assert.deepEqual(profile['proxy-groups']![1], global)
  setProfileMode(profile, 'global', preProxy, 'direct')
  assert.equal(profile.mode, 'global')
  assert.deepEqual(profile.rules, rules)
})

test('postproxy shares landing nodes by target and preserves DIRECT and SUB-RULE', () => {
  const profile = createProfile()
  const rules = [...profile.rules!]
  profile['proxy-groups']![0]['exclude-filter'] = '^旧排除`^备用'
  applyPostProxy(profile, { enable: true, node })
  const landingNodes = profile.proxies!.filter((proxy) => proxy.name.startsWith('__SPARKLE_POST'))
  assert.equal(landingNodes.length, 2)
  assert.equal(landingNodes[0]['dialer-proxy'], '代理组')
  assert.equal(landingNodes[1]['dialer-proxy'], '节点')
  assert.equal(profile.rules![0], `DOMAIN,example.com,${landingNodes[0].name}`)
  assert.equal(profile.rules![4], `MATCH,${landingNodes[0].name}`)
  assert.deepEqual(profile.rules!.slice(1, 4), rules.slice(1, 4))
  assert.equal(profile['sub-rules']!.子规则[0], `DOMAIN,other.test,${landingNodes[1].name}`)
  const exclude = String(profile['proxy-groups']![0]['exclude-filter']).split('`')
  assert.deepEqual(exclude.slice(0, 2), ['^旧排除', '^备用'])
  assert.ok(new RegExp(exclude[2]).test(landingNodes[0].name))
})

test('combined pre/post chain skips generated preproxy by identity', () => {
  const profile = createProfile()
  const rules = [...profile.rules!]
  const preProxy = applyPreProxy(profile, { enable: true, proxyDirect: true, node })
  applyPostProxy(profile, { enable: true, node }, preProxy)
  assert.equal(profile.proxies!.find((proxy) => proxy.name === '节点')!['dialer-proxy'], '前置代理')
  assert.equal(profile.rules![1], 'IP-CIDR,10.0.0.0/8,前置代理,no-resolve,src')
  assert.equal(profile.rules![3], rules[3])
})

test('persisted legacy preproxy targets migrate to DIRECT with options intact', () => {
  assert.deepEqual(
    restorePersistedPreProxyRules(
      [
        'MATCH,__SPARKLE_PRE_PROXY_DIRECT___2',
        'IP-CIDR,10.0.0.0/8,__SPARKLE_PRE_PROXY__,no-resolve,src',
        'DOMAIN,example.test,前置代理',
        'SUB-RULE,(NETWORK,TCP),__SPARKLE_PRE_PROXY__'
      ],
      new Set()
    ),
    [
      'MATCH,DIRECT',
      'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve,src',
      'DOMAIN,example.test,前置代理',
      'SUB-RULE,(NETWORK,TCP),__SPARKLE_PRE_PROXY__'
    ]
  )
})

test('persisted postproxy chains recover original target and handle cycles', () => {
  const proxies = [
    { ...node, name: '__SPARKLE_POST_PROXY__', 'dialer-proxy': '__SPARKLE_POST_PROXY___2' },
    { ...node, name: '__SPARKLE_POST_PROXY___2', 'dialer-proxy': '代理组' }
  ]
  assert.deepEqual(
    restorePersistedPostProxyRules(['MATCH,__SPARKLE_POST_PROXY__'], proxies, new Set()),
    ['MATCH,代理组']
  )
  proxies[1]['dialer-proxy'] = '__SPARKLE_POST_PROXY__'
  assert.deepEqual(
    restorePersistedPostProxyRules(['MATCH,__SPARKLE_POST_PROXY__'], proxies, new Set()),
    ['MATCH,__SPARKLE_POST_PROXY__']
  )
})

test('preproxy respects existing dialers, provider download routes and provider expressions', () => {
  const profile = createProfile()
  const original = {
    type: 'http',
    proxy: '下载入口',
    override: { 'override-expr': ['.udp = true'] }
  }
  profile['proxy-providers']!.订阅 = original
  profile.proxies![0]['dialer-proxy'] = '自定义链路'
  const group = profile['proxy-groups']![0]
  group['default-selected'] = 'DIRECT'
  group['empty-fallback'] = 'DIRECT'
  applyPreProxy(profile, { enable: true, proxyDirect: true, node })
  assert.equal(profile.proxies![1]['dialer-proxy'], '自定义链路')
  assert.deepEqual(profile['proxy-providers']!.订阅, original)
  assert.deepEqual(profile['proxy-groups']![0].proxies, ['前置代理', '节点'])
  assert.equal(profile['proxy-groups']![0]['default-selected'], '前置代理')
  assert.equal(profile['proxy-groups']![0]['empty-fallback'], '前置代理')
})

test('postproxy preserves control targets and allocates stable landing names across rule order changes', () => {
  const profile = createProfile()
  profile['proxy-groups']!.push({
    name: '继续匹配',
    type: 'select',
    proxies: ['PASS-RULE', '节点']
  })
  profile.rules = ['DOMAIN,first.test,节点', 'DOMAIN,continue.test,继续匹配', 'MATCH,代理组']
  profile['sub-rules'] = { 嵌套: ['MATCH,PASS-RULE'] }
  const reversed = structuredClone(profile)
  reversed.rules!.reverse()
  const first = applyPostProxy(profile, { enable: true, node })
  const second = applyPostProxy(reversed, { enable: true, node })
  assert.deepEqual(new Set(first), new Set(second))
  assert.equal(profile.rules[1], 'DOMAIN,continue.test,继续匹配')
  assert.deepEqual(profile['sub-rules'].嵌套, ['MATCH,PASS-RULE'])

  const collision = createProfile()
  collision.rules = ['MATCH,节点']
  collision['proxy-groups']!.push({ name: first[0], type: 'select', proxies: ['节点'] })
  assert.equal(applyPostProxy(collision, { enable: true, node })[0], `${first[0]}_2`)
})

test('profile rule edits preserve local moves and incorporate new override rules', () => {
  assert.deepEqual(
    applyProfileRuleEdits(['override', 'a', 'b', 'c', 'match'], {
      base: ['a', 'b', 'match'],
      rules: ['b', 'local', 'a', 'match']
    }),
    ['b', 'override', 'local', 'a', 'c', 'match']
  )
  assert.deepEqual(
    applyProfileRuleEdits(['added', 'a', 'match'], {
      base: ['a', 'remove', 'match'],
      rules: ['a', 'match']
    }),
    ['added', 'a', 'match']
  )
})

for (const rule of [
  'DOMAIN-SUFFIX,example.com,代理组',
  'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve,src',
  'AND,((DOMAIN,example.com),(NETWORK,TCP)),代理组',
  'SUB-RULE,(NETWORK,TCP),子规则',
  'MATCH,DIRECT'
]) {
  test(`rule editor round trip: ${rule}`, () => {
    const draft = parseMihomoRule(rule)
    assert.equal(validateMihomoRuleDraft(draft), null)
    assert.equal(stringifyMihomoRule(draft), rule)
  })
}

test('rule editor preserves custom types and validates missing and malformed fields', () => {
  assert.equal(
    stringifyMihomoRule(parseMihomoRule('CUSTOM,example.com,代理组')),
    'CUSTOM,example.com,代理组'
  )
  for (const rule of ['DOMAIN,,DIRECT', 'MATCH,', 'AND,broken,DIRECT', 'SUB-RULE,broken,子规则']) {
    assert.ok(validateMihomoRuleDraft(parseMihomoRule(rule)))
  }
})

test('upstream YAML parsing preserves REALITY short IDs in fork proxy configurations', () => {
  const profile = parseYaml<MihomoConfig>(`
defaults: &defaults {type: vless, port: 443}
proxies:
  - <<: *defaults
    name: 节点
    reality-opts: {short-id: 000123}
  - {name: 二号, type: vless, reality-opts: {short-id: 0x1234}}
  - {name: 空值, type: vless, reality-opts: {short-id: null}}
rules: ["MATCH,DIRECT"]
`)
  assert.equal(profile.proxies![0].port, 443)
  const shortIds = profile.proxies!.map(
    (proxy) => (proxy['reality-opts'] as Record<string, unknown>)['short-id']
  )
  assert.deepEqual(shortIds, ['000123', '0x1234', null])
  applyPreProxy(profile, { enable: true, node })
  assert.deepEqual(parseYaml(stringifyYaml(profile)), profile)
  assert.throws(() => parseYaml('proxies: [unclosed'))
})

test('legacy themes retain their token bridge and modern themes remain unchanged', () => {
  const modern = ':root { --accent: red; }'
  assert.equal(normalizeThemeCss(modern), modern)
  const legacy = '.dark { --heroui-primary: 200 50% 50%; }'
  const normalized = normalizeThemeCss(legacy)
  assert.ok(normalized.startsWith(legacy))
  assert.ok(normalized.includes('--accent: hsl(var(--heroui-primary))'))
  assert.ok(normalized.includes('--segment: hsl(var(--heroui-primary))'))
  assert.ok(
    !normalizeThemeCss(`${legacy}\n${modern}`).includes('--accent: hsl(var(--heroui-primary))')
  )
})

test('delay tests respect concurrency limits, visit each node once and handle an empty group', async () => {
  let active = 0
  let peak = 0
  const visited: number[] = []
  const items = Array.from({ length: 9 }, (_, i) => i)
  await runDelayTestsWithConcurrency(items, 3, async (item) => {
    active++
    peak = Math.max(peak, active)
    await new Promise((resolve) => {
      setTimeout(resolve, 1)
    })
    visited.push(item)
    active--
  })
  assert.equal(peak, 3)
  assert.deepEqual(
    visited.sort((a, b) => a - b),
    items
  )
  await runDelayTestsWithConcurrency([], 3, async () => assert.fail('empty group ran a test'))
  assert.equal(normalizeDelayTestConcurrency(undefined), 50)
  assert.equal(normalizeDelayTestConcurrency(-1), 1)
  assert.equal(normalizeDelayTestConcurrency(9999), 512)
})

test('mergeProxySettings preserves proxyDirect and proxyGlobal toggles across edits', () => {
  const defaults = {
    preProxy: { enable: false, proxyDirect: false, proxyGlobal: false, node },
    postProxy: { enable: false, proxyDirect: false, proxyGlobal: false, node }
  }
  const initial = {
    preProxy: { enable: true, proxyDirect: true, proxyGlobal: true, node },
    postProxy: { enable: true, proxyDirect: true, proxyGlobal: false, node }
  } as AppConfig
  const afterNodeSave = mergeProxySettings(
    initial,
    { preProxy: { node: { type: 'http', server: '127.0.0.1', port: 8080 } } },
    defaults
  )
  assert.equal(afterNodeSave.preProxy?.proxyDirect, true)
  assert.equal(afterNodeSave.preProxy?.proxyGlobal, true)
  const afterPostToggle = mergeProxySettings(
    afterNodeSave,
    { postProxy: { proxyGlobal: true } },
    defaults
  )
  assert.equal(afterPostToggle.postProxy?.enable, true)
  assert.equal(afterPostToggle.postProxy?.proxyDirect, true)
  assert.equal(afterPostToggle.postProxy?.proxyGlobal, true)
})

test('applyPreProxy proxyGlobal rewrites custom GLOBAL or synthesizes GLOBAL without touching non-GLOBAL groups', () => {
  const withCustomGlobal = createProfile()
  withCustomGlobal['proxy-groups']!.push({
    name: 'GLOBAL',
    type: 'select',
    proxies: ['DIRECT', '节点', '代理组'],
    'default-selected': 'DIRECT'
  })
  const preName = applyPreProxy(withCustomGlobal, { enable: true, proxyGlobal: true, node })
  assert.equal(preName, '前置代理')
  // proxyDirect is false so non-GLOBAL groups and rules keep DIRECT
  assert.deepEqual(withCustomGlobal['proxy-groups']![0].proxies, ['节点', 'DIRECT'])
  assert.equal(withCustomGlobal.rules![1], 'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve,src')
  const customGlobal = withCustomGlobal['proxy-groups']!.find((g) => g.name === 'GLOBAL')!
  assert.deepEqual(customGlobal.proxies, ['前置代理', '节点', '代理组'])
  assert.equal(customGlobal['default-selected'], '前置代理')

  const withoutGlobal = createProfile()
  applyPreProxy(withoutGlobal, { enable: true, proxyGlobal: true, node })
  const synthesized = withoutGlobal['proxy-groups']!.find((g) => g.name === 'GLOBAL')!
  assert.ok(synthesized)
  assert.deepEqual(synthesized.proxies, ['前置代理', 'REJECT', '节点', '直连', '代理组'])
})

test('applyPostProxyPlan skips pure-local groups unless proxyDirect is enabled and preserves REJECT-only groups', () => {
  const profile = createProfile()
  profile.proxies!.push({ name: '拒绝', type: 'reject' })
  profile['proxy-groups']!.push(
    { name: '全球直连', type: 'select', proxies: ['DIRECT', '直连'] },
    { name: '广告拦截', type: 'select', proxies: ['REJECT', '拒绝'] }
  )
  profile.rules = [
    'DOMAIN,ad.test,广告拦截',
    'DOMAIN,direct-group.test,全球直连',
    'DOMAIN,direct-literal.test,DIRECT',
    'DOMAIN,direct-proxy.test,直连',
    'DOMAIN,sub.test,节点',
    'MATCH,代理组'
  ]

  const disabledDirect = structuredClone(profile)
  const resOff = applyPostProxyPlan(disabledDirect, { enable: true, proxyDirect: false, node })
  assert.equal(resOff.directProxy, undefined)
  assert.equal(disabledDirect.rules![0], 'DOMAIN,ad.test,广告拦截')
  assert.equal(disabledDirect.rules![1], 'DOMAIN,direct-group.test,全球直连')
  assert.equal(disabledDirect.rules![2], 'DOMAIN,direct-literal.test,DIRECT')
  assert.equal(disabledDirect.rules![3], 'DOMAIN,direct-proxy.test,直连')
  assert.ok(disabledDirect.rules![4].startsWith('DOMAIN,sub.test,__SPARKLE_POST_PROXY__'))
  assert.ok(disabledDirect.rules![5].startsWith('MATCH,__SPARKLE_POST_PROXY__'))

  const enabledDirect = structuredClone(profile)
  const resOn = applyPostProxyPlan(enabledDirect, { enable: true, proxyDirect: true, node })
  assert.ok(resOn.directProxy)
  assert.equal(enabledDirect.rules![0], 'DOMAIN,ad.test,广告拦截')
  assert.ok(enabledDirect.rules![1].startsWith('DOMAIN,direct-group.test,__SPARKLE_POST_PROXY__'))
  assert.equal(enabledDirect.rules![2], `DOMAIN,direct-literal.test,${resOn.directProxy}`)
  assert.ok(enabledDirect.rules![3].startsWith('DOMAIN,direct-proxy.test,__SPARKLE_POST_PROXY__'))
  assert.equal(enabledDirect['sub-rules']!.子规则[1], `MATCH,${resOn.directProxy}`)
  const directLanding = enabledDirect.proxies!.find((p) => p.name === resOn.directProxy)!
  assert.equal(directLanding['dialer-proxy'], undefined)
})

test('applyPostProxyPlan distinguishes preProxy direct capture vs preProxy without proxyDirect', () => {
  const withoutPreDirect = createProfile()
  const preA = applyPreProxy(withoutPreDirect, { enable: true, proxyDirect: false, node })
  const resA = applyPostProxyPlan(
    withoutPreDirect,
    { enable: true, proxyDirect: true, node },
    { preProxy: preA, preProxyDirect: false }
  )
  assert.ok(resA.directProxy)
  const landingA = withoutPreDirect.proxies!.find((p) => p.name === resA.directProxy)!
  assert.equal(landingA['dialer-proxy'], undefined)
  assert.equal(withoutPreDirect.rules![1], `IP-CIDR,10.0.0.0/8,${resA.directProxy},no-resolve,src`)

  const withPreDirect = createProfile()
  const preB = applyPreProxy(withPreDirect, { enable: true, proxyDirect: true, node })
  const resB = applyPostProxyPlan(
    withPreDirect,
    { enable: true, proxyDirect: true, node },
    { preProxy: preB, preProxyDirect: true }
  )
  assert.ok(resB.directProxy)
  const landingB = withPreDirect.proxies!.find((p) => p.name === resB.directProxy)!
  assert.equal(landingB['dialer-proxy'], preB)
  assert.equal(withPreDirect.rules![1], `IP-CIDR,10.0.0.0/8,${resB.directProxy},no-resolve,src`)
  assert.equal(withPreDirect['sub-rules']!.子规则[1], `MATCH,${resB.directProxy}`)
})

test('applyPostProxyPlan proxyGlobal synthesizes GLOBAL without landing nodes and supports GLOBAL dialer', () => {
  const profile = createProfile()
  const res = applyPostProxyPlan(profile, { enable: true, proxyGlobal: true, node })
  assert.ok(res.globalProxy)
  const globalLanding = profile.proxies!.find((p) => p.name === res.globalProxy)!
  assert.equal(globalLanding['dialer-proxy'], 'GLOBAL')
  const globalGroup = profile['proxy-groups']!.find((g) => g.name === 'GLOBAL')!
  assert.ok(globalGroup)
  assert.ok(!globalGroup.proxies!.some((name) => res.landingNames.includes(name)))
})

test('setProfileMode switches cleanly across rule, direct, and global captures', () => {
  const profile = createProfile()
  const baseRules = [...profile.rules!]
  setProfileMode(profile, 'direct', 'DIRECT_CAP', undefined, 'GLOBAL_CAP')
  assert.equal(profile.mode, 'rule')
  assert.deepEqual(profile.rules!.slice(0, 2), ['MATCH,DIRECT_CAP', 'MATCH,REJECT'])
  assert.deepEqual(profile.rules!.slice(2), baseRules)

  setProfileMode(profile, 'global', 'DIRECT_CAP', 'direct', 'GLOBAL_CAP')
  assert.equal(profile.mode, 'rule')
  assert.deepEqual(profile.rules!.slice(0, 2), ['MATCH,GLOBAL_CAP', 'MATCH,REJECT'])
  assert.deepEqual(profile.rules!.slice(2), baseRules)

  setProfileMode(profile, 'rule', 'DIRECT_CAP', 'global', 'GLOBAL_CAP')
  assert.equal(profile.mode, 'rule')
  assert.deepEqual(profile.rules, baseRules)
})

test('applyPreProxy excludes generated preproxy from non-explicit include-all groups only', () => {
  const profile = createProfile()
  profile['proxy-groups'] = [
    { name: '自动选择', type: 'url-test', 'include-all': true, url: 'http://example.com', interval: 300 },
    { name: '手动组', type: 'select', proxies: ['节点', 'DIRECT'], 'include-all-proxies': true }
  ]
  applyPreProxy(profile, { enable: true, proxyDirect: false, node })
  assert.equal(profile['proxy-groups']![0]['exclude-filter'], '^前置代理$')
  assert.equal(profile['proxy-groups']![1]['exclude-filter'], '^前置代理$')

  const withDirectCapture = createProfile()
  withDirectCapture['proxy-groups'] = [
    { name: '自动选择', type: 'url-test', 'include-all': true, url: 'http://example.com', interval: 300 },
    { name: '手动组', type: 'select', proxies: ['节点', 'DIRECT'], 'include-all-proxies': true }
  ]
  applyPreProxy(withDirectCapture, { enable: true, proxyDirect: true, proxyGlobal: true, node })
  assert.equal(withDirectCapture['proxy-groups']![0]['exclude-filter'], '^前置代理$')
  // 手动组 now explicitly includes 前置代理 after DIRECT rewrite, so it must NOT exclude it
  assert.equal(withDirectCapture['proxy-groups']![1]['exclude-filter'], undefined)
})

test('applyPostProxyPlan skips mixed select groups currently on DIRECT and hardens auto empty-fallback', () => {
  const profile = createProfile()
  profile['proxy-groups'] = [
    { name: '全球直连', type: 'select', proxies: ['DIRECT', '节点'] },
    { name: '漏网之鱼', type: 'select', proxies: ['全球直连', '节点'] },
    { name: '自动选择', type: 'url-test', proxies: ['节点'], url: 'http://example.com', interval: 300 },
    {
      name: '故障转移',
      type: 'fallback',
      proxies: ['节点'],
      'empty-fallback': 'COMPATIBLE',
      url: 'http://example.com',
      interval: 300
    },
    {
      name: '保留回退',
      type: 'load-balance',
      proxies: ['节点'],
      'empty-fallback': '节点',
      url: 'http://example.com',
      interval: 300
    }
  ]
  profile.rules = [
    'DOMAIN,direct-mix.test,全球直连',
    'DOMAIN,indirect-mix.test,漏网之鱼',
    'DOMAIN,auto.test,自动选择',
    'DOMAIN,fb.test,故障转移',
    'MATCH,保留回退'
  ]

  const defaultDirect = structuredClone(profile)
  applyPostProxyPlan(defaultDirect, { enable: true, proxyDirect: false, node })
  assert.equal(defaultDirect.rules![0], 'DOMAIN,direct-mix.test,全球直连')
  assert.equal(defaultDirect.rules![1], 'DOMAIN,indirect-mix.test,漏网之鱼')
  assert.ok(defaultDirect.rules![2].startsWith('DOMAIN,auto.test,__SPARKLE_POST_PROXY__'))
  assert.equal(defaultDirect['proxy-groups']![2]['empty-fallback'], 'REJECT')
  assert.equal(defaultDirect['proxy-groups']![3]['empty-fallback'], 'REJECT')
  assert.equal(defaultDirect['proxy-groups']![4]['empty-fallback'], '节点')

  // When 全球直连 is live-selected to a remote node, both 全球直连 and 漏网之鱼 get wrapped
  const switchedToProxy = structuredClone(profile)
  applyPostProxyPlan(
    switchedToProxy,
    { enable: true, proxyDirect: false, node },
    { selectedGroups: { '全球直连': '节点' } }
  )
  assert.ok(switchedToProxy.rules![0].startsWith('DOMAIN,direct-mix.test,__SPARKLE_POST_PROXY__'))
  assert.ok(switchedToProxy.rules![1].startsWith('DOMAIN,indirect-mix.test,__SPARKLE_POST_PROXY__'))

  // Also skips select groups currently pointing to preProxy when preProxyDirect is active
  const preAndPost = structuredClone(profile)
  const preName = applyPreProxy(preAndPost, { enable: true, proxyDirect: true, node })
  applyPostProxyPlan(
    preAndPost,
    { enable: true, proxyDirect: false, node },
    { preProxy: preName, preProxyDirect: true, selectedGroups: { '全球直连': preName! } }
  )
  assert.equal(preAndPost.rules![0], 'DOMAIN,direct-mix.test,全球直连')
  assert.equal(preAndPost.rules![1], 'DOMAIN,indirect-mix.test,漏网之鱼')
})

test('applyPreProxy and applyPostProxyPlan handle rule-providers, ntp, listeners, and tunnels', () => {
  const profile = createProfile()
  profile['rule-providers'] = {
    remote: { type: 'http', behavior: 'domain', url: 'https://example.com/r.yaml' },
    custom: { type: 'http', behavior: 'domain', url: 'https://example.com/c.yaml', proxy: '自定义' }
  }
  profile.ntp = { enable: true, server: 'time.apple.com' }
  profile.listeners = [
    { name: 'l1', type: 'socks', port: 1081, proxy: 'DIRECT' },
    { name: 'l2', type: 'socks', port: 1082, proxy: '代理组' }
  ]
  profile.tunnels = [
    'tcp,127.0.0.1:2001,8.8.8.8:53,DIRECT',
    { network: ['udp'], address: '127.0.0.1:2002', target: '8.8.8.8:53', proxy: '节点' }
  ]

  const pre = applyPreProxy(profile, { enable: true, proxyDirect: true, node })
  assert.equal(profile['rule-providers']!.remote.proxy, pre)
  assert.equal(profile['rule-providers']!.custom.proxy, '自定义')
  assert.equal(profile.ntp!['dialer-proxy'], pre)
  assert.equal(profile.listeners![0].proxy, pre)
  assert.equal(profile.tunnels![0], `tcp,127.0.0.1:2001,8.8.8.8:53,${pre}`)

  const res = applyPostProxyPlan(
    profile,
    { enable: true, proxyDirect: true, node },
    { preProxy: pre, preProxyDirect: true }
  )
  assert.equal(profile.listeners![0].proxy, res.directProxy)
  assert.ok(String(profile.listeners![1].proxy).startsWith('__SPARKLE_POST_PROXY__'))
  assert.equal(profile.tunnels![0], `tcp,127.0.0.1:2001,8.8.8.8:53,${res.directProxy}`)
  assert.ok(
    String((profile.tunnels![1] as { proxy: string }).proxy).startsWith('__SPARKLE_POST_PROXY__')
  )
})

test('hardenDnsForProxyChain, extractNodeServerDomains, and template protocol warnings match Mihomo guidance', () => {
  assert.deepEqual(extractNodeServerDomains({ type: 'ss', server: 'relay.example.com' }), [
    'relay.example.com'
  ])
  assert.deepEqual(
    extractNodeServerDomains({
      type: 'wireguard',
      peers: [{ server: '1.1.1.1' }, { server: 'wg.example.com' }]
    }),
    ['wg.example.com']
  )
  assert.deepEqual(extractNodeServerDomains({ type: 'socks5', server: '127.0.0.1' }), [])
  assert.equal(hasDomainProxyServer({ type: 'ss', server: 'relay.example.com' }), true)
  assert.equal(hasDomainProxyServer({ type: 'socks5', server: '127.0.0.1' }), false)
  assert.equal(hasDomainProxyServer({ type: 'socks5', server: '::1' }), false)

  const seeded = createProfile()
  seeded.dns = {
    enable: true,
    'respect-rules': true,
    'default-nameserver': ['223.5.5.5'],
    'proxy-server-nameserver': []
  }
  hardenDnsForProxyChain(seeded, { hasProxyChain: true, hasDomainServer: true, isModeCaptured: false })
  assert.deepEqual(seeded.dns['proxy-server-nameserver'], ['223.5.5.5'])
  assert.equal(seeded.dns['respect-rules'], true)

  const noDefault = createProfile()
  noDefault.dns = { enable: true, 'respect-rules': true, 'default-nameserver': [], 'proxy-server-nameserver': [] }
  hardenDnsForProxyChain(noDefault, {
    hasProxyChain: true,
    hasDomainServer: false,
    isModeCaptured: true
  })
  assert.equal(noDefault.dns['respect-rules'], undefined)

  assert.equal(POST_PROXY_TEMPLATES.some((t) => t.key === 'easytier'), false)
  assert.equal(POST_PROXY_TEMPLATES.some((t) => t.key === 'tailscale'), false)
  assert.equal(POST_PROXY_TEMPLATES.some((t) => t.key === 'zerotier'), false)
  assert.equal(getPostProxyProtocolWarning({ type: 'easytier' })?.level, 'danger')
  assert.equal(getPostProxyProtocolWarning({ type: 'hysteria2' })?.level, 'warning')
  assert.equal(getPostProxyProtocolWarning({ type: 'openvpn', proto: 'udp' })?.level, 'warning')
  assert.equal(getPostProxyProtocolWarning({ type: 'openvpn', proto: 'tcp' }), null)
  assert.equal(getPostProxyProtocolWarning({ type: 'socks5' }), null)

  const pProfile = createProfile()
  pProfile['proxy-providers']!.订阅 = {
    type: 'http',
    override: { 'override-expr': ['.udp = true'] }
  }
  assert.deepEqual(findPreProxySkippedProviders(pProfile), ['订阅'])
})
