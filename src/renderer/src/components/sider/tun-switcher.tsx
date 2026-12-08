import { Button, Card } from '@heroui/react'

import { useControledMihomoConfig } from '@renderer/hooks/use-controled-mihomo-config'
import BorderSwitch from '@renderer/components/base/border-swtich'
import { TbDeviceIpadHorizontalBolt } from 'react-icons/tb'
import { useLocation } from 'react-router-dom'
import { restartCore } from '@renderer/utils/ipc'
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import React, { useRef, useState } from 'react'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import SiderItem from './sider-item'
import { notify } from '@renderer/utils/notification'
import { isAndroid } from '@renderer/utils/init'

interface Props {
  iconOnly?: boolean
  expanded?: boolean
}

const TunSwitcher: React.FC<Props> = (props) => {
  const { iconOnly, expanded } = props
  const title = isAndroid ? 'VPN' : '虚拟网卡'
  const location = useLocation()
  const match = location.pathname.includes('/tun') || false
  const { appConfig } = useAppConfig()
  const { tunCardStatus = isAndroid ? 'col-span-2' : 'col-span-1', disableAnimation = false } =
    appConfig || {}
  const { controledMihomoConfig, patchControledMihomoConfig } = useControledMihomoConfig()
  const { tun } = controledMihomoConfig || {}
  const { enable } = tun || {}
  const [changing, setChanging] = useState(false)
  const changingRef = useRef(false)
  const {
    attributes,
    listeners,
    setNodeRef,
    transform: tf,
    transition,
    isDragging
  } = useSortable({
    id: 'tun'
  })
  const transform = tf ? { x: tf.x, y: tf.y, scaleX: 1, scaleY: 1 } : null
  const onChange = async (enable: boolean): Promise<void> => {
    if (changingRef.current) return
    changingRef.current = true
    setChanging(true)
    try {
      if (enable) {
        await patchControledMihomoConfig({ tun: { enable }, dns: { enable: true } })
      } else {
        await patchControledMihomoConfig({ tun: { enable } })
      }
      await restartCore()
    } catch (error) {
      notify(error, { variant: 'danger' })
    } finally {
      changingRef.current = false
      setChanging(false)
      window.electron.ipcRenderer.send('updateFloatingWindow')
      window.electron.ipcRenderer.send('updateTrayMenu')
    }
  }

  if (iconOnly) {
    return (
      <SiderItem
        className={tunCardStatus}
        title={title}
        route="/tun"
        icon={<TbDeviceIpadHorizontalBolt className="text-[20px]" />}
        expanded={expanded}
      >
        <BorderSwitch
          isShowBorder={match && enable}
          isSelected={enable}
          isDisabled={changing || !controledMihomoConfig}
          onValueChange={onChange}
        />
      </SiderItem>
    )
  }

  return (
    <div
      ref={setNodeRef}
      style={{
        position: 'relative',
        transform: CSS.Transform.toString(transform),
        transition,
        zIndex: isDragging ? 'calc(infinity)' : undefined
      }}
      className={`${tunCardStatus} tun-card`}
    >
      <Card
        {...attributes}
        {...listeners}
        className={[
          'w-full',
          `${match ? 'bg-primary' : 'hover:bg-primary/30'} ${isDragging ? `${disableAnimation ? '' : 'scale-[0.95]'} tap-highlight-transparent` : ''}`
        ]
          .filter(Boolean)
          .join(' ')}
      >
        {isAndroid && tunCardStatus === 'col-span-2' ? (
          <Card.Content className="py-2 px-0 overflow-y-visible">
            <div className="flex justify-between items-center h-8">
              <Button
                isIconOnly
                className="bg-transparent pointer-events-none"
                variant="secondary"
                data-color="default"
              >
                <TbDeviceIpadHorizontalBolt
                  className={`${match ? 'text-primary-foreground' : 'text-foreground'} text-[24px] font-bold`}
                />
              </Button>
              <h3
                className={`mr-auto text-md font-bold ${match ? 'text-primary-foreground' : 'text-foreground'}`}
              >
                {title}
              </h3>
              <BorderSwitch
                isShowBorder={match && enable}
                isSelected={enable}
                isDisabled={changing || !controledMihomoConfig}
                onValueChange={onChange}
              />
            </div>
          </Card.Content>
        ) : (
          <>
            <Card.Content className="pb-1 pt-0 px-0 overflow-y-visible">
              <div className="flex justify-between">
                <Button
                  isIconOnly
                  variant="secondary"
                  data-color="default"
                  className="bg-transparent pointer-events-none"
                >
                  <TbDeviceIpadHorizontalBolt
                    className={`${match ? 'text-primary-foreground' : 'text-foreground'} text-[24px] font-bold`}
                  />
                </Button>
                <BorderSwitch
                  isShowBorder={match && enable}
                  isSelected={enable}
                  isDisabled={changing || !controledMihomoConfig}
                  onValueChange={onChange}
                />
              </div>
            </Card.Content>
            <Card.Footer className="pt-1">
              <h3
                className={`text-md font-bold ${match ? 'text-primary-foreground' : 'text-foreground'}`}
              >
                {title}
              </h3>
            </Card.Footer>
          </>
        )}
      </Card>
    </div>
  )
}

export default TunSwitcher
