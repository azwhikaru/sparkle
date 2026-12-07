import { Button, Select, ListBox, Separator, Switch } from '@heroui/react'
import BasePage from '@renderer/components/base/base-page'
import { BaseEditor } from '@renderer/components/base/base-editor-lazy'
import SettingCard from '@renderer/components/base/base-setting-card'
import SettingItem from '@renderer/components/base/base-setting-item'
import {
  POST_PROXY_TEMPLATES,
  getPostProxyProtocolWarning,
  hasDomainProxyServer
} from '@renderer/components/preproxy/pre-proxy-templates'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { useControledMihomoConfig } from '@renderer/hooks/use-controled-mihomo-config'
import { updateProxySettings } from '@renderer/utils/ipc'
import { notify } from '@renderer/utils/notification'
import { dump, load } from 'js-yaml'
import React, { useEffect, useMemo, useRef, useState } from 'react'

const DEFAULT_NODE: Record<string, unknown> = {
  type: 'socks5',
  server: '127.0.0.1',
  port: 1080,
  udp: true
}

function stringifyNode(node: Record<string, unknown>): string {
  return dump(node, { noRefs: true, lineWidth: -1 })
}

function parseNode(source: string): Record<string, unknown> {
  const parsed = load(source)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('配置必须是一个 YAML 对象')
  }
  const node = { ...(parsed as Record<string, unknown>) }
  if (typeof node.type !== 'string' || node.type.trim() === '') {
    throw new Error('必须填写 Mihomo 代理类型 type')
  }
  delete node.name
  delete node['dialer-proxy']
  return node
}

const PostProxy: React.FC = () => {
  const { appConfig } = useAppConfig()
  const { controledMihomoConfig } = useControledMihomoConfig()
  const initialized = useRef(false)
  const [source, setSource] = useState(stringifyNode(DEFAULT_NODE))
  const [savedSource, setSavedSource] = useState(source)
  const [saving, setSaving] = useState(false)
  const [changingDirect, setChangingDirect] = useState(false)
  const [changingGlobal, setChangingGlobal] = useState(false)
  const postProxy = appConfig?.postProxy ?? { enable: false, node: DEFAULT_NODE }

  const parsedNode = useMemo(() => {
    try {
      const parsed = load(source)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined
    } catch {
      return undefined
    }
  }, [source])

  const protocolWarning = useMemo(() => getPostProxyProtocolWarning(parsedNode), [parsedNode])

  const dnsWarning = useMemo(() => {
    const dns = controledMihomoConfig?.dns
    if (
      !dns?.enable ||
      !dns['respect-rules'] ||
      (Array.isArray(dns['proxy-server-nameserver']) && dns['proxy-server-nameserver'].length > 0) ||
      !hasDomainProxyServer(parsedNode)
    ) {
      return null
    }
    return '当前节点 server 使用域名且已开启 dns.respect-rules，但未配置 proxy-server-nameserver；运行时会自动回退使用 default-nameserver，建议填写 IP 或在 DNS 设置中配置纯 IP 的 proxy-server-nameserver 以防解析死锁。'
  }, [controledMihomoConfig?.dns, parsedNode])

  useEffect(() => {
    if (!appConfig || initialized.current) return
    initialized.current = true
    const saved = stringifyNode(postProxy.node ?? DEFAULT_NODE)
    setSource((draft) => (draft === savedSource ? saved : draft))
    setSavedSource(saved)
  }, [appConfig, postProxy.node, savedSource])

  const saveNode = async (): Promise<void> => {
    setSaving(true)
    try {
      const node = parseNode(source)
      const config = await updateProxySettings({ postProxy: { node } })
      const saved = stringifyNode(config.postProxy?.node ?? node)
      setSavedSource(saved)
      setSource((draft) => (draft === source ? saved : draft))
      notify('后置代理配置已保存', { variant: 'success' })
    } catch (error) {
      notify(error, { variant: 'danger' })
    } finally {
      setSaving(false)
    }
  }

  return (
    <BasePage
      title="后置代理设置"
      contentClassName="no-scrollbar overflow-hidden"
      header={
        source !== savedSource && (
          <Button
            size="sm"
            className="app-nodrag"
            variant="primary"
            isPending={saving}
            isDisabled={saving}
            onPress={saveNode}
          >
            保存
          </Button>
        )
      }
    >
      <div className="flex h-full min-h-0 flex-col gap-2 p-2">
        <SettingCard className="m-0! shrink-0">
          <SettingItem compatKey="legacy" title="直连流量也通过后置代理">
            <Switch
              size="sm"
              aria-label="直连流量也通过后置代理"
              isSelected={postProxy.proxyDirect ?? false}
              isDisabled={changingDirect || !appConfig}
              onChange={async (proxyDirect) => {
                setChangingDirect(true)
                try {
                  await updateProxySettings({ postProxy: { proxyDirect } })
                } catch (error) {
                  notify(error, { variant: 'danger' })
                } finally {
                  setChangingDirect(false)
                }
              }}
            >
              <Switch.Content>
                <Switch.Control>
                  <Switch.Thumb />
                </Switch.Control>
              </Switch.Content>
            </Switch>
          </SettingItem>
          <p className="select-text text-sm leading-5 text-default-500 mt-2 mb-0">
            开启后，DIRECT 流量也会通过后置代理
          </p>
          <Separator className="my-2" />
          <SettingItem compatKey="legacy" title="全局流量也通过后置代理">
            <Switch
              size="sm"
              aria-label="全局流量也通过后置代理"
              isSelected={postProxy.proxyGlobal ?? false}
              isDisabled={changingGlobal || !appConfig}
              onChange={async (proxyGlobal) => {
                setChangingGlobal(true)
                try {
                  await updateProxySettings({ postProxy: { proxyGlobal } })
                } catch (error) {
                  notify(error, { variant: 'danger' })
                } finally {
                  setChangingGlobal(false)
                }
              }}
            >
              <Switch.Content>
                <Switch.Control>
                  <Switch.Thumb />
                </Switch.Control>
              </Switch.Content>
            </Switch>
          </SettingItem>
          <p className="select-text text-sm leading-5 text-default-500 mt-2 mb-0">
            开启后，GLOBAL 流量也会通过后置代理
          </p>
        </SettingCard>
        <SettingCard className="m-0! shrink-0">
          <SettingItem compatKey="legacy" title="配置模板">
            <Select
              aria-label="配置模板"
              placeholder="选择协议"
              className="w-50"
              variant="secondary"
              onChange={(selection) => {
                if (Array.isArray(selection) || selection == null) return
                const key = String(selection)
                const template = POST_PROXY_TEMPLATES.find((item) => item.key === key)
                if (!template) return
                setSource(stringifyNode(template.node))
              }}
            >
              <Select.Trigger>
                <Select.Value />
                <Select.Indicator />
              </Select.Trigger>
              <Select.Popover placement="bottom" shouldFlip containerPadding={56}>
                <ListBox>
                  {POST_PROXY_TEMPLATES.map((template) => (
                    <ListBox.Item key={template.key} id={template.key} textValue={template.label}>
                      {template.label}
                      <ListBox.ItemIndicator />
                    </ListBox.Item>
                  ))}
                </ListBox>
              </Select.Popover>
            </Select>
          </SettingItem>
        </SettingCard>
        <SettingCard className="m-0! flex min-h-0 flex-1">
          <h3 className="select-text text-md font-semibold mb-2">节点配置</h3>
          <p className="select-text text-sm text-default-500 mb-3">作为代理链终点的节点</p>
          {protocolWarning && (
            <p
              className={`select-text mb-2 rounded-medium px-3 py-2 text-xs leading-5 ${
                protocolWarning.level === 'danger'
                  ? 'bg-danger/15 text-danger-600 dark:text-danger-400'
                  : 'bg-warning/15 text-warning-600 dark:text-warning-400'
              }`}
            >
              {protocolWarning.message}
            </p>
          )}
          {dnsWarning && (
            <p className="select-text mb-3 rounded-medium bg-warning/15 px-3 py-2 text-xs leading-5 text-warning-600 dark:text-warning-400">
              {dnsWarning}
            </p>
          )}
          <div className="min-h-0 flex-1 overflow-hidden rounded-medium">
            <BaseEditor language="yaml" value={source} onChange={setSource} />
          </div>
        </SettingCard>
      </div>
    </BasePage>
  )
}

export default PostProxy
