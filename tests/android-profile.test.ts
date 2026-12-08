import assert from 'node:assert/strict'
import { createHash as nodeHash } from 'node:crypto'
import test from 'node:test'
import { prepareAndroidProfile, parseOverrideYaml, type AndroidState } from '../src/android/profile'
import { createHash as browserHash } from '../src/android/adapters/crypto'
import { isIP } from '../src/android/adapters/net'
import { IpcEvents } from '../src/android/native'
import { zipSync, strToU8 } from 'fflate'

function stateFor(yaml?: string): AndroidState {
  return {
    app: { controlDns: true, controlSniff: true } as AppConfig,
    controlled: {},
    profiles: {
      current: yaml ? 'local' : undefined,
      items: yaml ? [{ id: 'local', type: 'local', name: 'Local' }] : []
    },
    profileData: yaml ? { local: yaml } : {},
    overrides: { items: [] },
    overrideData: {},
    ruleEdits: {}
  }
}
const noScript = async (_script: string, profile: MihomoConfig): Promise<MihomoConfig> => profile

test('Android default profile has a valid single catch-all rule', async () => {
  const result = await prepareAndroidProfile(stateFor(), noScript)
  assert.deepEqual(result.profile.rules, ['MATCH,DIRECT'])
  assert.deepEqual(result.editor.rules, ['MATCH,DIRECT'])
})

test('Android rejects desktop TUN ownership and privileged listeners without changing saved YAML', async () => {
  const yaml =
    'tun: {enable: true, auto-route: true}\nexternal-controller: 0.0.0.0:9090\nexternal-controller-tls: 0.0.0.0:9443\nexternal-controller-unix: /tmp/test\nexternal-ui: /tmp/ui\nredir-port: 1234\ntproxy-port: 1235\nntp: {enable: true, write-to-system: true}\nrules: ["MATCH,DIRECT"]'
  const state = stateFor(yaml)
  const result = await prepareAndroidProfile(state, noScript)
  assert.equal(result.profile.tun, undefined)
  assert.equal(result.profile['external-controller-tls'], undefined)
  assert.equal(result.profile['external-controller-unix'], undefined)
  assert.equal(result.profile['external-ui'], undefined)
  assert.equal(result.profile['external-controller'], '')
  assert.equal(result.profile['redir-port'], 0)
  assert.equal(result.profile['tproxy-port'], 0)
  assert.equal(result.profile.ntp?.['write-to-system'], false)
  assert.equal(state.profileData.local, yaml)
})

test('Android applies global and per-profile overrides before rebasing local rule edits', async () => {
  const state = stateFor('rules: ["DOMAIN,original.test,DIRECT", "MATCH,DIRECT"]')
  state.overrides.items = [
    { id: 'global', name: 'Global', type: 'local', ext: 'yaml', updated: 0, global: true },
    { id: 'local-js', name: 'JS', type: 'local', ext: 'js', updated: 0 }
  ]
  state.overrideData.global = 'rules+: ["DOMAIN,global.test,DIRECT"]'
  state.overrideData['local-js'] = 'script'
  state.profiles.items[0].override = ['global', 'local-js']
  state.ruleEdits.local = {
    base: ['DOMAIN,global.test,DIRECT', 'DOMAIN,original.test,DIRECT', 'MATCH,DIRECT'],
    rules: [
      'DOMAIN,local.test,REJECT',
      'DOMAIN,global.test,DIRECT',
      'DOMAIN,original.test,DIRECT',
      'MATCH,DIRECT'
    ]
  }
  let runs = 0
  const result = await prepareAndroidProfile(state, async (_script, profile) => {
    runs++
    profile.rules = ['DOMAIN,new.test,DIRECT', ...profile.rules]
    return profile
  })
  assert.equal(runs, 1)
  assert.ok(result.rules.includes('DOMAIN,local.test,REJECT'))
  assert.ok(result.rules.includes('DOMAIN,new.test,DIRECT'))
  assert.equal(result.rules.filter((rule) => rule === 'DOMAIN,global.test,DIRECT').length, 1)
  assert.equal(state.profileData.local.includes('new.test'), false)
})

test('browser adapters preserve Node hashing and IP classification used by proxy chains', () => {
  for (const value of ['', 'landing\u0000node', '日本🔐代理'])
    assert.equal(
      browserHash('sha256').update(value).digest('hex'),
      nodeHash('sha256').update(value).digest('hex')
    )
  assert.equal(isIP('127.0.0.1'), 4)
  assert.equal(isIP('2001:db8::1'), 6)
  assert.equal(isIP('proxy.example.com'), 0)
})

test('Android rule editor accounts for the two generated direct-capture rules', async () => {
  const state = stateFor('rules: ["DOMAIN,example.test,DIRECT", "MATCH,DIRECT"]')
  state.controlled.mode = 'direct'
  state.app.preProxy = {
    enable: true,
    proxyDirect: true,
    node: { type: 'socks5', server: '127.0.0.1', port: 1080 }
  }
  const result = await prepareAndroidProfile(state, noScript)
  assert.equal(result.editor.ruleOffset, 2)
  assert.deepEqual(result.editor.rules, ['DOMAIN,example.test,DIRECT', 'MATCH,DIRECT'])
  assert.ok(result.profile.rules[0].startsWith('MATCH,'))
  assert.equal(result.profile.rules[1], 'MATCH,REJECT')
  assert.ok(result.profile.rules[result.editor.ruleOffset].startsWith('DOMAIN,example.test,'))
})

test('Android IPC unsubscribing one hook preserves other hooks and once listeners run once', () => {
  const events = new IpcEvents()
  const received: string[] = []
  const remove = events.on('change', () => received.push('removed'))
  events.on('change', () => received.push('retained'))
  events.once('change', () => received.push('once'))
  remove()
  events.emit('change')
  events.emit('change')
  assert.deepEqual(received, ['retained', 'once', 'retained'])
})

test('parseOverrideYaml accepts empty/comment YAML and rejects non-mapping values', () => {
  assert.deepEqual(parseOverrideYaml('# https://mihomo.wiki/docs/guide/override/yaml\n'), {})
  assert.deepEqual(parseOverrideYaml(''), {})
  assert.deepEqual(parseOverrideYaml('rules:\n  - MATCH,DIRECT'), { rules: ['MATCH,DIRECT'] })
  assert.throws(() => parseOverrideYaml('- item1\n- item2'), /YAML 映射/)
  assert.throws(() => parseOverrideYaml('just a string'), /YAML 映射/)
})

test('AndroidRuntime handles local content, upserts, metadata-only updates, DNS policy deletions, themes, and backup normalization', async () => {
  ;(globalThis as Record<string, unknown>).__SPARKLE_SYSTEM_CORE_PATH__ = ''
  ;(globalThis as Record<string, unknown>).__SPARKLE_SYSTEM_SERVICE_PATH__ = ''
  const { AndroidRuntime } = await import('../src/android/runtime')
  const prevWindow = (globalThis as Record<string, unknown>).window
  const prevDocument = (globalThis as Record<string, unknown>).document
  const prevMatchMedia = globalThis.matchMedia
  let savedState: string | null = null
  const nativeCalls: { method: string; params: Record<string, unknown> }[] = []

  const fakeWindow = {
    location: { search: '?maintenance=test' },
    SparkleNative: {
      postMessage(raw: string): void {
        const { id, method, params } = JSON.parse(raw)
        nativeCalls.push({ method, params })
        let result: unknown = null
        if (method === 'info') {
          result = { home: '/data/files/mihomo', port: 9090, secret: 'sec', version: '0.1.0', sdk: 33, insets: { top: 0, bottom: 0 } }
        } else if (method === 'readState') {
          result = savedState
        } else if (method === 'saveState') {
          savedState = params.state
        } else if (method === 'commit') {
          savedState = params.state
          result = { running: false, ready: true, error: null }
        } else if (method === 'ensureCore') {
          result = { running: false, ready: true, error: null }
        } else if (method === 'status') {
          result = { running: false, ready: true, error: null }
        } else if (method === 'controller') {
          result = params.path === '/proxies' ? JSON.stringify({ proxies: {} }) : ''
        } else if (method === 'fetch') {
          if (params.url === 'https://example.com/sub.yaml') {
            result = {
              status: 200,
              text: 'proxies: []\nproxy-groups: []\nrules: ["MATCH,DIRECT"]\n',
              headers: {
                'content-disposition': "attachment; filename*=UTF-8''Test%20Sub.yaml",
                'subscription-userinfo': 'upload=10; download=20; '
              }
            }
          } else {
            throw new Error(`Unexpected network fetch: ${params.url}`)
          }
        }
        queueMicrotask(() => {
          ;(fakeWindow as unknown as { __sparkleReceive?: (m: unknown) => void }).__sparkleReceive?.({
            id,
            result
          })
        })
      }
    }
  }

  ;(globalThis as Record<string, unknown>).window = fakeWindow
  ;(globalThis as Record<string, unknown>).document = {
    hidden: false,
    documentElement: { dataset: {} },
    querySelector: () => ({ id: 'android-custom-theme', textContent: '' }),
    createElement: () => ({ id: '', textContent: '' }),
    head: { append: () => {} },
    addEventListener: () => {}
  }
  globalThis.matchMedia = (() =>
    ({ matches: false, addEventListener: () => {} }) as unknown as MediaQueryList)

  try {
    const rt = new AndroidRuntime()
    await rt.initialize(true)
    assert.equal(rt.state.app.sysProxy?.enable, false)
    assert.equal(rt.state.app.displayIcon, true)

    // Picked filename preservation
    const pickedId = rt.registerFile({ name: 'custom-rules.js' } as File)
    assert.equal(pickedId.split('/').pop(), 'custom-rules.js')

    // Local profile creation passes raw YAML string in `item.file`
    await rt.invoke('addProfileItem', {
      id: 'local-1',
      name: '新建配置',
      type: 'local',
      file: 'proxies: []\nproxy-groups: []\nrules: []'
    })
    assert.equal(rt.state.profiles.items.length, 1)
    assert.equal(rt.state.profiles.items[0].file, undefined)

    // Remote profile import + upsert in-place (no duplicate on refresh)
    await rt.invoke('addProfileItem', { id: 'remote-1', type: 'remote', url: 'https://example.com/sub.yaml' })
    assert.equal(rt.state.profiles.items[1].name, 'Test Sub.yaml')
    assert.deepEqual(rt.state.profiles.items[1].extra, { upload: 10, download: 20 })
    const fetchBeforeRefresh = nativeCalls.filter((c) => c.method === 'fetch').length
    await rt.invoke('addProfileItem', { id: 'remote-1', type: 'remote', url: 'https://example.com/sub.yaml' })
    assert.equal(rt.state.profiles.items.length, 2)
    assert.equal(nativeCalls.filter((c) => c.method === 'fetch').length, fetchBeforeRefresh + 1)

    // Metadata update MUST NOT re-download remote URL
    await rt.invoke('updateProfileItem', { ...rt.state.profiles.items[1], name: 'Renamed Remote' })
    assert.equal(rt.state.profiles.items[1].name, 'Renamed Remote')
    assert.equal(nativeCalls.filter((c) => c.method === 'fetch').length, fetchBeforeRefresh + 1)

    // Comment-only YAML override creation & upsert
    await rt.invoke('addOverrideItem', {
      id: 'ovr-1',
      name: '新建 YAML',
      type: 'local',
      ext: 'yaml',
      file: '# https://mihomo.wiki/docs/guide/override/yaml'
    })
    await rt.invoke('addOverrideItem', {
      id: 'ovr-1',
      name: '新建 YAML 更新',
      type: 'local',
      ext: 'yaml',
      file: 'rules+: ["MATCH,DIRECT"]'
    })
    assert.equal(rt.state.overrides.items.length, 1)
    assert.equal(rt.state.overrides.items[0].name, '新建 YAML 更新')

    // DNS policy key deletion
    await rt.invoke('patchControledMihomoConfig', {
      dns: { 'nameserver-policy': { 'a.com': '1.1.1.1', 'b.com': '8.8.8.8' } }
    })
    await rt.invoke('patchControledMihomoConfig', {
      dns: { 'nameserver-policy': { 'a.com': '1.1.1.1' } }
    })
    assert.deepEqual(rt.state.controlled.dns?.['nameserver-policy'], { 'a.com': '1.1.1.1' })

    // Coalesced restartCore skips duplicate commit right after patchControledMihomoConfig
    const commitsBefore = nativeCalls.filter((c) => c.method === 'commit').length
    await rt.invoke('restartCore')
    assert.equal(nativeCalls.filter((c) => c.method === 'commit').length, commitsBefore)

    // Themes deduplication & content field
    await rt.invoke('writeTheme', 'default.css', '/* 默认改 */ :root {}')
    await rt.invoke('writeTheme', 'nord.css', '/* Nord */ :root {}')
    const themes = await rt.invoke('resolveThemes')
    assert.equal(themes.filter((t: { key: string }) => t.key === 'default.css').length, 1)
    assert.equal(themes[0].content, '/* 默认改 */ :root {}')
    assert.deepEqual(themes[1], { key: 'nord.css', label: 'Nord', content: '/* Nord */ :root {}' })

    // Resolve themes check above...
    // Process icon resolution handles empty path, 'mihomo', and ':process' suffixes
    const emptyIcon = await rt.invoke('getIconDataURL', '')
    assert.ok(emptyIcon.startsWith('data:image/png;base64,'))
    const mihomoIcon = await rt.invoke('getIconDataURL', 'mihomo')
    assert.ok(mihomoIcon.startsWith('data:image/png;base64,'))
    assert.equal(nativeCalls.some((c) => c.method === 'appIcon' && c.params.package === 'app.sparkle.android'), true)
    await rt.invoke('getIconDataURL', 'com.example.app:remote')
    assert.equal(nativeCalls.some((c) => c.method === 'appIcon' && c.params.package === 'com.example.app'), true)

    // Desktop backup restore clears desktop sysProxy.enable
    const backup = zipSync({
      'config.yaml': strToU8('sysProxy:\n  enable: true\ndisableTray: false\n'),
      'mihomo.yaml': strToU8('mixed-port: 7890\n'),
      'profile.yaml': strToU8('current: p1\nitems:\n  - id: p1\n    type: local\n    name: P1\n'),
      'profiles/p1.yaml': strToU8('proxies: []\nproxy-groups: []\nrules: ["MATCH,DIRECT"]\n'),
      'override.yaml': strToU8('items: []\n')
    })
    // Access restoreArchive via restore check
    await (rt.features as unknown as { restoreArchive(b: Uint8Array): Promise<void> }).restoreArchive(backup)
    assert.equal(rt.state.app.sysProxy?.enable, false)
    assert.equal(rt.state.app.disableTray, true)
  } finally {
    ;(globalThis as Record<string, unknown>).window = prevWindow
    ;(globalThis as Record<string, unknown>).document = prevDocument
    globalThis.matchMedia = prevMatchMedia
  }
})
