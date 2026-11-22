import assert from 'node:assert/strict'
import test from 'node:test'
import { applyPreProxy, restorePersistedPreProxyRules } from '../src/main/core/preProxy'
import { applyPostProxy, restorePersistedPostProxyRules } from '../src/main/core/postProxy'
import { setProfileMode } from '../src/main/core/proxy-routing'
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
