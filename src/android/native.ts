export type NativeEvent = { event: string; args: unknown[] }
type NativeReply = { id: string; result?: unknown; error?: string }

declare global {
  interface Window {
    SparkleNative: { postMessage(text: string): void }
    __sparkleReceive?: (message: NativeReply | NativeEvent) => void
    sparkleBack?: () => boolean
    __sparkleSiderOpen?: boolean
    __sparkleDismissOverlay?: () => boolean
  }
}

type Listener = (event: unknown, ...args: unknown[]) => void
type ListenerCountCallback = (count: number) => void
export class IpcEvents {
  private listeners = new Map<string, Set<Listener>>()
  private countWatchers = new Map<string, Set<ListenerCountCallback>>()

  private notifyCount(channel: string): void {
    const count = this.listenerCount(channel)
    for (const cb of [...(this.countWatchers.get(channel) ?? [])]) cb(count)
  }

  listenerCount(channel: string): number {
    return this.listeners.get(channel)?.size ?? 0
  }

  onListenerChange(channel: string, cb: ListenerCountCallback): () => void {
    const watchers = this.countWatchers.get(channel) ?? new Set<ListenerCountCallback>()
    watchers.add(cb)
    this.countWatchers.set(channel, watchers)
    return () => {
      watchers.delete(cb)
    }
  }

  on(channel: string, listener: Listener): () => void {
    const listeners = this.listeners.get(channel) ?? new Set<Listener>()
    listeners.add(listener)
    this.listeners.set(channel, listeners)
    this.notifyCount(channel)
    return () => {
      listeners.delete(listener)
      this.notifyCount(channel)
    }
  }
  once(channel: string, listener: Listener): () => void {
    const unsubscribe = this.on(channel, (event, ...args) => {
      unsubscribe()
      listener(event, ...args)
    })
    return unsubscribe
  }
  removeListener(channel: string, listener: Listener): void {
    const set = this.listeners.get(channel)
    if (!set) return
    if (set.delete(listener)) this.notifyCount(channel)
  }
  removeAllListeners(channel: string): void {
    if (this.listeners.delete(channel)) this.notifyCount(channel)
  }
  emit(channel: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(channel) ?? [])]) listener({}, ...args)
  }
}

export const events = new IpcEvents()
const pending = new Map<
  string,
  {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }
>()
let sequence = 0

export function installNativeReceiver(): void {
  window.__sparkleReceive = (message): void => {
    if ('event' in message) {
      if (message.event === 'mihomoLogsBatch' && Array.isArray(message.args[0])) {
        for (const item of message.args[0]) events.emit('mihomoLogs', item)
        return
      }
      events.emit(message.event, ...message.args)
      return
    }
    const request = pending.get(message.id)
    if (!request) return
    pending.delete(message.id)
    clearTimeout(request.timer)
    if (message.error) request.reject(new Error(message.error))
    else request.resolve(message.result)
  }
}

export function native<T = unknown>(
  method: string,
  params: Record<string, unknown> = {}
): Promise<T> {
  return new Promise((resolve, reject) => {
    const id = String(++sequence)
    const timer = setTimeout(
      () => {
        pending.delete(id)
        reject(new Error(`Android 调用超时：${method}`))
      },
      ['startVpn', 'showFloating', 'wifiPermission', 'autoRun', 'installUpdate'].includes(method) ? 240_000 : 120_000
    )
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer })
    try {
      window.SparkleNative.postMessage(JSON.stringify({ id, method, params }))
    } catch (error) {
      clearTimeout(timer)
      pending.delete(id)
      reject(error)
    }
  })
}

export async function controller<T = unknown>(
  path: string,
  method = 'GET',
  body?: unknown
): Promise<T> {
  const text = await native<string>('controller', {
    path,
    method,
    ...(body === undefined ? {} : { body })
  })
  return (text ? JSON.parse(text) : undefined) as T
}
