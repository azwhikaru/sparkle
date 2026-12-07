import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildConnectionGroups,
  isGroupMetricSort,
  resolveConnectionDisplayName,
  sortConnections
} from '../src/renderer/src/components/connections/connection-groups'

function makeConnection(
  overrides: Partial<ControllerConnectionDetail> & {
    id: string
    process?: string
    processPath?: string
    sourceIP?: string
  }
): ControllerConnectionDetail {
  const { id, process = 'app.exe', processPath = `C:\\Apps\\${process}`, sourceIP = '127.0.0.1', ...rest } =
    overrides
  return {
    id,
    metadata: {
      network: 'tcp',
      type: 'Mixed',
      sourceIP,
      destinationIP: '1.1.1.1',
      sourcePort: '50000',
      destinationPort: '443',
      host: 'example.com',
      dnsMode: 'normal',
      process,
      processPath,
      remoteDestination: '1.1.1.1',
      uid: 0,
      dscp: 0,
      inboundIP: '127.0.0.1',
      inboundName: 'mixed',
      inboundPort: '7890',
      inboundUser: '',
      sniffHost: '',
      specialProxy: '',
      specialRules: ''
    },
    upload: 0,
    download: 0,
    start: '2026-01-01T00:00:00.000Z',
    chains: ['DIRECT'],
    rule: 'MATCH',
    rulePayload: '',
    isActive: true,
    uploadSpeed: 0,
    downloadSpeed: 0,
    ...rest
  }
}

test('sortConnections handles all 6 fields, asc/desc, and display appNames/deviceNames', () => {
  const a = makeConnection({
    id: '1',
    process: 'zeta.exe',
    processPath: 'C:\\Apps\\zeta.exe',
    start: '2026-01-01T00:00:01.000Z',
    upload: 300,
    download: 100,
    uploadSpeed: 50,
    downloadSpeed: 10
  })
  const b = makeConnection({
    id: '2',
    process: 'alpha.exe',
    processPath: 'C:\\Apps\\alpha.exe',
    start: '2026-01-01T00:00:03.000Z',
    upload: 100,
    download: 300,
    uploadSpeed: 10,
    downloadSpeed: 50
  })
  const c = makeConnection({
    id: '3',
    process: '',
    processPath: '',
    sourceIP: '192.168.1.50',
    start: '2026-01-01T00:00:02.000Z',
    upload: 200,
    download: 200,
    uploadSpeed: 30,
    downloadSpeed: 30
  })

  const deviceNames = new Map([['192.168.1.50', 'Bedroom Phone']])
  const appNames = {
    'C:\\Apps\\zeta.exe': 'Alpha Browser',
    'C:\\Apps\\alpha.exe': 'Zeta Client'
  }

  assert.deepEqual(
    sortConnections([a, b, c], 'time', 'asc').map((x) => x.id),
    ['2', '3', '1']
  )
  assert.deepEqual(
    sortConnections([a, b, c], 'time', 'desc').map((x) => x.id),
    ['1', '3', '2']
  )
  assert.deepEqual(
    sortConnections([a, b, c], 'upload', 'desc').map((x) => x.id),
    ['1', '3', '2']
  )
  assert.deepEqual(
    sortConnections([a, b, c], 'download', 'asc').map((x) => x.id),
    ['1', '3', '2']
  )
  assert.deepEqual(
    sortConnections([a, b, c], 'uploadSpeed', 'desc').map((x) => x.id),
    ['1', '3', '2']
  )
  assert.deepEqual(
    sortConnections([a, b, c], 'downloadSpeed', 'desc').map((x) => x.id),
    ['2', '3', '1']
  )
  assert.equal(resolveConnectionDisplayName(c, deviceNames, appNames), 'Bedroom Phone')
  assert.deepEqual(
    sortConnections([a, b, c], 'process', 'asc', deviceNames, appNames).map((x) => x.id),
    ['1', '3', '2']
  )
  assert.deepEqual(
    sortConnections([a, b, c], 'process', 'desc', deviceNames, appNames).map((x) => x.id),
    ['2', '3', '1']
  )
})

test('buildConnectionGroups sorts groups across all 6 metrics and uses display appNames', () => {
  const c1 = makeConnection({
    id: '1',
    process: 'msedge.exe',
    processPath: 'C:\\Apps\\msedge.exe',
    upload: 10,
    download: 500,
    uploadSpeed: 5,
    downloadSpeed: 100
  })
  const c2 = makeConnection({
    id: '2',
    process: 'msedge.exe',
    processPath: 'C:\\Apps\\msedge.exe',
    upload: 15,
    download: 200,
    uploadSpeed: 5,
    downloadSpeed: 50
  })
  const c3 = makeConnection({
    id: '3',
    process: 'curl.exe',
    processPath: 'C:\\Apps\\curl.exe',
    upload: 1000,
    download: 100,
    uploadSpeed: 400,
    downloadSpeed: 20
  })

  const appNames = {
    'C:\\Apps\\msedge.exe': 'Edge',
    'C:\\Apps\\curl.exe': 'Zoom Curl'
  }

  // Metric sorts match expected group order
  assert.deepEqual(
    buildConnectionGroups([c1, c2, c3], 'count', false).map((g) => g.key),
    ['msedge.exe', 'curl.exe']
  )
  assert.deepEqual(
    buildConnectionGroups([c1, c2, c3], 'upload', false).map((g) => g.key),
    ['curl.exe', 'msedge.exe']
  )
  assert.deepEqual(
    buildConnectionGroups([c1, c2, c3], 'download', false).map((g) => g.key),
    ['msedge.exe', 'curl.exe']
  )
  assert.deepEqual(
    buildConnectionGroups([c1, c2, c3], 'uploadSpeed', false).map((g) => g.key),
    ['curl.exe', 'msedge.exe']
  )
  assert.deepEqual(
    buildConnectionGroups([c1, c2, c3], 'downloadSpeed', false).map((g) => g.key),
    ['msedge.exe', 'curl.exe']
  )
  // Name sort without appNames puts curl before msedge; with appNames puts Edge before Zoom Curl
  assert.deepEqual(
    buildConnectionGroups([c1, c2, c3], 'name', true).map((g) => g.key),
    ['curl.exe', 'msedge.exe']
  )
  assert.deepEqual(
    buildConnectionGroups([c1, c2, c3], 'name', true, undefined, appNames).map((g) => g.key),
    ['msedge.exe', 'curl.exe']
  )

  // Shared metric sort also drives inner connection order when pre-sorted
  const preSorted = sortConnections([c1, c2, c3], 'download', 'asc')
  const groups = buildConnectionGroups(preSorted, 'download', true)
  const edge = groups.find((g) => g.key === 'msedge.exe')!
  assert.deepEqual(
    edge.connections.map((c) => c.id),
    ['2', '1']
  )
  assert.equal(isGroupMetricSort('download'), true)
  assert.equal(isGroupMetricSort('count'), false)
})
