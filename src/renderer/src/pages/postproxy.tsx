import { Button, Select, ListBox } from '@heroui/react'
import BasePage from '@renderer/components/base/base-page'
import { BaseEditor } from '@renderer/components/base/base-editor-lazy'
import SettingCard from '@renderer/components/base/base-setting-card'
import SettingItem from '@renderer/components/base/base-setting-item'
import { PRE_PROXY_TEMPLATES } from '@renderer/components/preproxy/pre-proxy-templates'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { restartCore } from '@renderer/utils/ipc'
import { notify } from '@renderer/utils/notification'
import { dump, load } from 'js-yaml'
import React, { useEffect, useRef, useState } from 'react'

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
  const { appConfig, patchAppConfig } = useAppConfig()
  const initialized = useRef(false)
  const [source, setSource] = useState(stringifyNode(DEFAULT_NODE))
  const [savedSource, setSavedSource] = useState(source)
  const [saving, setSaving] = useState(false)
  const postProxy = appConfig?.postProxy ?? { enable: false, node: DEFAULT_NODE }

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
      const config = await patchAppConfig({ postProxy: { ...postProxy, node } })
      if (!config) return
      if (postProxy.enable) await restartCore()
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
          <SettingItem compatKey="legacy" title="配置模板">
            <Select
              aria-label="配置模板"
              placeholder="选择协议"
              className="w-50"
              variant="secondary"
              onChange={(selection) => {
                if (Array.isArray(selection) || selection == null) return
                const key = String(selection)
                const template = PRE_PROXY_TEMPLATES.find((item) => item.key === key)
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
                  {PRE_PROXY_TEMPLATES.map((template) => (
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
          <div className="min-h-0 flex-1 overflow-hidden rounded-medium">
            <BaseEditor language="yaml" value={source} onChange={setSource} />
          </div>
        </SettingCard>
      </div>
    </BasePage>
  )
}

export default PostProxy
