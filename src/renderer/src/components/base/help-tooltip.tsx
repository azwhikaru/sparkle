import { Button, Popover, Tooltip } from '@heroui/react'
import { isAndroid } from '@renderer/utils/init'
import React from 'react'
import { IoIosHelpCircle } from 'react-icons/io'

interface HelpTooltipProps {
  content: React.ReactNode
  ariaLabel?: string
  trigger?: React.ReactNode
  delay?: number | null
}

const HelpTooltip: React.FC<HelpTooltipProps> = ({
  content,
  ariaLabel = '说明',
  trigger,
  delay = 0
}) => {
  if (!isAndroid) {
    return (
      <Tooltip {...(delay !== null ? { delay } : {})}>
        {trigger ? (
          <Tooltip.Trigger>{trigger}</Tooltip.Trigger>
        ) : (
          <Button aria-label={ariaLabel} isIconOnly size="sm" variant="ghost" data-color="default">
            <IoIosHelpCircle className="text-lg" />
          </Button>
        )}
        <Tooltip.Content>{content}</Tooltip.Content>
      </Tooltip>
    )
  }

  return (
    <Popover>
      {trigger ? (
        <Popover.Trigger onContextMenu={(e) => e.preventDefault()}>{trigger}</Popover.Trigger>
      ) : (
        <Button
          aria-label={ariaLabel}
          isIconOnly
          size="sm"
          variant="ghost"
          data-color="default"
          onContextMenu={(e) => e.preventDefault()}
        >
          <IoIosHelpCircle className="text-lg" />
        </Button>
      )}
      <Popover.Content
        placement="top"
        offset={6}
        shouldFlip
        containerPadding={12}
        className="rounded-xl max-w-[min(18rem,calc(100vw-24px))]"
      >
        <Popover.Dialog className="px-3 py-2 text-xs leading-relaxed text-foreground">
          {content}
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  )
}

export default HelpTooltip
