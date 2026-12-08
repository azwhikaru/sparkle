// Pure validation and operation metadata, kept identical to the desktop webhook implementation.
export function validateWebhookTarget(config: WebhookTarget): void {
  if (config.url) {
    let url: URL
    try {
      url = new URL(config.url)
    } catch {
      throw new Error('Webhook 地址无效')
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Webhook 仅支持 HTTP/HTTPS，请使用访问令牌认证')
    }
  } else {
    throw new Error('请先填写 Webhook 地址')
  }
  if (config.token && /[\r\n]/.test(config.token)) throw new Error('Webhook 访问令牌无效')
  if (
    config.timeout !== undefined &&
    (!Number.isInteger(config.timeout) || config.timeout < 1000 || config.timeout > 10000)
  ) {
    throw new Error('Webhook 超时应为 1000–10000 毫秒')
  }
  if (config.categories?.some((category) => !Object.hasOwn(operations, category)))
    throw new Error('Webhook 事件类别无效')
}

export function validateWebhookConfig(config: WebhookConfig): void {
  const ids = new Set<string>()
  for (const target of config.targets ?? []) {
    if (!target.id || ids.has(target.id)) throw new Error('Webhook 目标标识无效或重复')
    ids.add(target.id)
    if (target.url || target.enabled !== false) validateWebhookTarget(target)
  }
}


export function operationData(action: string, args: unknown[]): WebhookEvent['data'] {
  const first = args[0]
  if (action === 'setCurrentProfileRules') {
    return { ruleCount: Array.isArray(first) ? first.length : undefined }
  }
  if (
    (action.startsWith('patch') || action.startsWith('set')) &&
    first &&
    typeof first === 'object'
  ) {
    const patch = first as {
      tun?: { enable?: boolean }
      dns?: { enable?: boolean }
      sniffer?: { enable?: boolean }
      sysProxy?: { enable?: boolean }
      mode?: string
    }
    return {
      fields: Object.keys(first),
      tunEnabled: patch.tun?.enable,
      dnsEnabled: patch.dns?.enable,
      sniffEnabled: patch.sniffer?.enable,
      sysProxyEnabled: patch.sysProxy?.enable,
      mode: patch.mode
    }
  }
  if (action === 'triggerSysProxy') return { enabled: first }
  if (action === 'mihomoChangeProxy') return { group: args[0], proxy: args[1] }
  if (
    /^(changeCurrentProfile|removeProfileItem|removeOverrideItem|setProfileStr|setOverride)$/.test(
      action
    )
  )
    return { id: first }
  return {}
}


const operations: Record<WebhookCategory, string[]> = {
  lifecycle: ['restartCore', 'stopCore', 'quitWithoutCore'],
  network: [
    'patchControledMihomoConfig',
    'patchMihomoConfig',
    'triggerSysProxy',
    'mihomoChangeProxy',
    'mihomoUnfixedProxy',
    'mihomoUpdateProxyProviders',
    'mihomoUpdateRuleProviders',
    'mihomoProxyDelay',
    'mihomoGroupDelay',
    'startNetworkDetection',
    'stopNetworkDetection'
  ],
  profiles: [
    'setProfileConfig',
    'addProfileItem',
    'removeProfileItem',
    'updateProfileItem',
    'changeCurrentProfile',
    'setProfileStr',
    'setCurrentProfileRules',
    'setFileStr',
    'saveFileStrWithElevation',
    'setOverrideConfig',
    'addOverrideItem',
    'removeOverrideItem',
    'updateOverrideItem',
    'setOverride'
  ],
  connections: [
    'mihomoCloseConnection',
    'mihomoCloseConnections',
    'mihomoRulesDisable',
    'clearCachedMihomoLogs'
  ],
  settings: [
    'patchAppConfig',
    'resetAppConfig',
    'enableAutoRun',
    'disableAutoRun',
    'registerShortcut',
    'writeTheme',
    'importThemes'
  ],
  service: [
    'initService',
    'installService',
    'uninstallService',
    'startService',
    'restartService',
    'stopService',
    'manualGrantCorePermition',
    'revokeCorePermission',
    'deleteElevateTask',
    'setupFirewall'
  ],
  tools: [
    'webdavBackup',
    'webdavRestore',
    'webdavDelete',
    'startSubStoreFrontendServer',
    'stopSubStoreFrontendServer',
    'startSubStoreBackendServer',
    'stopSubStoreBackendServer',
    'downloadSubStore',
    'mihomoUpgrade',
    'mihomoUpgradeGeo',
    'mihomoUpgradeUI',
    'downloadAndInstallUpdate',
    'cancelUpdate',
    'copyEnv',
    'openFile',
    'openUWPTool',
    'createHeapSnapshot',
    'generateAgeKeyPair'
  ],
  application: [
    'setAlwaysOnTop',
    'setDockVisible',
    'showTrayIcon',
    'closeTrayIcon',
    'showMainWindow',
    'closeMainWindow',
    'triggerMainWindow',
    'showFloatingWindow',
    'closeFloatingWindow',
    'openDevTools',
    'relaunchApp',
    'quitApp',
    'notDialogQuit'
  ]
}

export const webhookOperationCategories = new Map(
  Object.entries(operations).flatMap(([category, actions]) =>
    actions.map((action) => [action, category as WebhookCategory] as const)
  )
)
