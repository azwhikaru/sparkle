export function mergeProxySettings(
  config: AppConfig,
  patch: ProxySettingsPatch,
  defaults: { preProxy: IPreProxyConfig; postProxy: IPostProxyConfig }
): AppConfig {
  // The editor supplies a complete node. Its omitted fields are deletions.
  return {
    ...config,
    preProxy: patch.preProxy
      ? { ...(config.preProxy ?? defaults.preProxy), ...patch.preProxy }
      : config.preProxy,
    postProxy: patch.postProxy
      ? { ...(config.postProxy ?? defaults.postProxy), ...patch.postProxy }
      : config.postProxy
  }
}
