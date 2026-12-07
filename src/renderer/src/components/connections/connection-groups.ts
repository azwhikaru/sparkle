import { deviceAddressKey } from '../../utils/gateway-devices'

export type ConnectionOrderBy =
  | 'time'
  | 'upload'
  | 'download'
  | 'uploadSpeed'
  | 'downloadSpeed'
  | 'process'

export type ConnectionDirection = 'asc' | 'desc'

export type ConnectionGroupSort =
  | 'name'
  | 'count'
  | 'upload'
  | 'download'
  | 'uploadSpeed'
  | 'downloadSpeed'

export interface ConnectionGroup {
  key: string
  label: string
  process: string
  processPath: string
  sourceIP: string
  count: number
  upload: number
  download: number
  uploadSpeed: number
  downloadSpeed: number
  connections: ControllerConnectionDetail[]
}

export function isGroupMetricSort(
  sort: ConnectionGroupSort
): sort is 'upload' | 'download' | 'uploadSpeed' | 'downloadSpeed' {
  return (
    sort === 'upload' ||
    sort === 'download' ||
    sort === 'uploadSpeed' ||
    sort === 'downloadSpeed'
  )
}

export function resolveConnectionDisplayName(
  conn: ControllerConnectionDetail,
  deviceNames?: ReadonlyMap<string, string>,
  appNames?: Readonly<Record<string, string>>
): string {
  const deviceName = deviceNames?.get(deviceAddressKey(conn.metadata.sourceIP || ''))
  if (deviceName) return deviceName
  const path = conn.metadata.processPath || ''
  if (path && appNames?.[path]) return appNames[path]
  return conn.metadata.process || ''
}

export function sortConnections(
  connections: ControllerConnectionDetail[],
  orderBy: ConnectionOrderBy | undefined,
  direction: ConnectionDirection,
  deviceNames?: ReadonlyMap<string, string>,
  appNames?: Readonly<Record<string, string>>
): ControllerConnectionDetail[] {
  if (!orderBy) return connections
  const dir = direction === 'asc' ? 1 : -1
  let primary: (a: ControllerConnectionDetail, b: ControllerConnectionDetail) => number
  switch (orderBy) {
    case 'time':
      primary = (a, b) => (Date.parse(b.start) - Date.parse(a.start)) * dir
      break
    case 'upload':
      primary = (a, b) => (a.upload - b.upload) * dir
      break
    case 'download':
      primary = (a, b) => (a.download - b.download) * dir
      break
    case 'uploadSpeed':
      primary = (a, b) => ((a.uploadSpeed || 0) - (b.uploadSpeed || 0)) * dir
      break
    case 'downloadSpeed':
      primary = (a, b) => ((a.downloadSpeed || 0) - (b.downloadSpeed || 0)) * dir
      break
    case 'process':
      primary = (a, b) =>
        resolveConnectionDisplayName(a, deviceNames, appNames)
          .toLowerCase()
          .localeCompare(resolveConnectionDisplayName(b, deviceNames, appNames).toLowerCase()) * dir
      break
    default:
      return connections
  }
  return [...connections].sort((a, b) => {
    const diff = primary(a, b)
    if (diff !== 0) return diff
    return Date.parse(b.start) - Date.parse(a.start) || a.id.localeCompare(b.id)
  })
}

export function groupKey(conn: ControllerConnectionDetail): string {
  const process = conn.metadata.process || ''
  return process !== '' ? process : conn.metadata.sourceIP || ''
}

export function buildConnectionGroups(
  connections: ControllerConnectionDetail[],
  sort: ConnectionGroupSort,
  asc: boolean,
  deviceNames?: ReadonlyMap<string, string>,
  appNames?: Readonly<Record<string, string>>
): ConnectionGroup[] {
  const groups = new Map<string, ConnectionGroup>()

  for (const conn of connections) {
    const key = groupKey(conn)
    const process = conn.metadata.process || ''
    let group = groups.get(key)
    if (!group) {
      group = {
        key,
        label:
          process ||
          deviceNames?.get(deviceAddressKey(conn.metadata.sourceIP || '')) ||
          conn.metadata.sourceIP ||
          '',
        process,
        processPath: conn.metadata.processPath || '',
        sourceIP: conn.metadata.sourceIP || '',
        count: 0,
        upload: 0,
        download: 0,
        uploadSpeed: 0,
        downloadSpeed: 0,
        connections: []
      }
      groups.set(key, group)
    }

    group.count += 1
    group.upload += conn.upload || 0
    group.download += conn.download || 0
    group.uploadSpeed += conn.uploadSpeed || 0
    group.downloadSpeed += conn.downloadSpeed || 0
    group.connections.push(conn)
    if (!group.processPath && conn.metadata.processPath) {
      group.processPath = conn.metadata.processPath
    }
  }

  const rows = Array.from(groups.values())
  sortGroups(rows, sort, asc, appNames)
  return rows
}

function groupSortName(
  group: ConnectionGroup,
  appNames?: Readonly<Record<string, string>>
): string {
  const appName = group.processPath ? appNames?.[group.processPath] : undefined
  const baseName = appName || group.label.replace(/\.exe$/, '') || '未知进程'
  return baseName.toLowerCase()
}

function sortGroups(
  rows: ConnectionGroup[],
  sort: ConnectionGroupSort,
  asc: boolean,
  appNames?: Readonly<Record<string, string>>
): void {
  const dir = asc ? 1 : -1
  let primary: (a: ConnectionGroup, b: ConnectionGroup) => number
  switch (sort) {
    case 'count':
      primary = (a, b) => (a.count - b.count) * dir
      break
    case 'upload':
      primary = (a, b) => (a.upload - b.upload) * dir
      break
    case 'download':
      primary = (a, b) => (a.download - b.download) * dir
      break
    case 'uploadSpeed':
      primary = (a, b) => (a.uploadSpeed - b.uploadSpeed) * dir
      break
    case 'downloadSpeed':
      primary = (a, b) => (a.downloadSpeed - b.downloadSpeed) * dir
      break
    case 'name':
    default:
      primary = (a, b) =>
        groupSortName(a, appNames).localeCompare(groupSortName(b, appNames)) * dir
      break
  }
  rows.sort((a, b) => {
    const diff = primary(a, b)
    if (diff !== 0) return diff
    return (
      groupSortName(a, appNames).localeCompare(groupSortName(b, appNames)) ||
      a.key.localeCompare(b.key)
    )
  })
}
