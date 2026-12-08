import { native, events, installNativeReceiver } from './native'

installNativeReceiver()
const script = await native<string>('substoreScript')
events.on('substore-request', (_event, value) => {
  const task = value as { id: string; request: unknown; cache: Record<string, string>; proxy?: object }
  const worker = new Worker(new URL('./substore-worker.ts', import.meta.url), { type: 'module' })
  const timer = setTimeout(() => {
    worker.terminate()
    void native('substoreResponse', { id: task.id, response: { status: 504, body: 'Sub-Store 执行超时' } })
  }, 90_000)
  worker.onmessage = (event): void => {
    if (event.data.notification) { void native('notification', event.data.notification); return }
    if (event.data.fetchId) {
      void native('fetch', { ...event.data.params, ...task.proxy })
        .then((result) => worker.postMessage({ fetchId: event.data.fetchId, result }))
        .catch((error) => worker.postMessage({ fetchId: event.data.fetchId, error: String(error) }))
      return
    }
    clearTimeout(timer)
    void native('substoreResponse', { id: task.id, ...event.data })
    worker.terminate()
  }
  worker.onerror = (event): void => {
    clearTimeout(timer)
    void native('substoreResponse', { id: task.id, response: { status: 500, body: event.message } })
    worker.terminate()
  }
  worker.postMessage({ ...task, script })
})
void native('substoreReady')
