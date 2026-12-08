import { native } from './native'
import { operationData, validateWebhookTarget, webhookOperationCategories } from './webhook-shared'
import type { AndroidRuntime } from './runtime'

export class AndroidWebhook {
  private session = crypto.randomUUID()
  private sequence = 0
  private targets = new Map<string, { pending: number; tail: Promise<void> }>()
  constructor(private runtime: AndroidRuntime) {}

  private event(category: WebhookCategory, action: string, data: WebhookEvent['data'], status: WebhookEvent['status']): WebhookEvent {
    return { schemaVersion: 1, id: crypto.randomUUID(), sessionId: this.session, sequence: ++this.sequence,
      timestamp: new Date().toISOString(), name: '', version: this.runtime.info.version, platform: 'android',
      category, action, status, source: 'ipc', data }
  }
  private async send(target: WebhookTarget, event: WebhookEvent): Promise<void> {
    validateWebhookTarget(target)
    await native('fetch', { url: target.url, method: 'POST', body: JSON.stringify({ ...event, name: target.name ?? '' }),
      headers: { 'Content-Type': 'application/json', ...(target.token ? { Authorization: `Bearer ${target.token}` } : {}) },
      noRedirects: true, timeout: target.timeout ?? 3000 })
  }
  test(target: WebhookTarget): Promise<void> {
    return this.send(target, this.event('application', 'webhook.test', {}, 'success'))
  }
  async flush(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([Promise.all([...this.targets.values()].map((target) => target.tail)), new Promise<void>((resolve) => { timer = setTimeout(resolve, 8000) })]).finally(() => clearTimeout(timer))
  }
  private emit(event: WebhookEvent): void {
    for (const target of this.runtime.state.app.webhook?.targets ?? []) {
      if (target.enabled === false || !target.url || (target.categories && !target.categories.includes(event.category))) continue
      const queue = this.targets.get(target.id) ?? { pending: 0, tail: Promise.resolve() }
      if (queue.pending >= 100) continue
      queue.pending++
      queue.tail = queue.tail.catch(() => {}).then(async () => {
        const current = this.runtime.state.app.webhook?.targets?.find((item) => item.id === target.id)
        if (!current || current.enabled === false || current.url !== target.url) return
        await this.send(current, event)
      }).catch(() => {}).finally(() => { queue.pending--; if (!queue.pending) this.targets.delete(target.id) })
      this.targets.set(target.id, queue)
    }
  }
  async run<T>(channel: string, args: unknown[], call: () => T | Promise<T>): Promise<T> {
    const category = webhookOperationCategories.get(channel)
    if (!category) return call()
    const started = Date.now()
    let status: WebhookEvent['status'] = 'success'
    try { return await call() }
    catch (error) { status = 'failure'; throw error }
    finally { this.emit(this.event(category, channel, { ...operationData(channel, args), durationMs: Date.now()-started }, status)) }
  }
}
