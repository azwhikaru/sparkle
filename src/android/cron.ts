/** Coalesce missed cron ticks into one run after Android wakes the worker. */
export function cronDue(expression: string, last: number, now: number): boolean {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) throw new Error('定时任务需要五段 Cron 表达式')
  const match = (field: string, value: number, min: number, max: number): boolean =>
    field.split(',').some((part) => {
      const [range, stepText] = part.split('/')
      const step = stepText ? Number(stepText) : 1
      const [start, end] = range === '*' ? [min, max] : range.includes('-') ? range.split('-').map(Number) : [Number(range), stepText ? max : Number(range)]
      if (!Number.isInteger(step) || step <= 0 || !Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max) throw new Error('Cron 表达式无效')
      return value >= start && value <= end && (value-start)%step === 0
    })
  const end = Math.floor(now / 60000)
  const start = Math.max(Math.floor(last / 60000) + 1, end - 1440)
  for (let minute = end; minute >= start; minute--) {
    const date = new Date(minute*60000)
    const dom = match(fields[2], date.getDate(), 1, 31)
    const dow = match(fields[4], date.getDay(), 0, 7) || (date.getDay() === 0 && match(fields[4], 7, 0, 7))
    const day = fields[2] === '*' ? dow : fields[4] === '*' ? dom : dom || dow
    if (day && match(fields[0], date.getMinutes(), 0, 59) && match(fields[1], date.getHours(), 0, 23) && match(fields[3], date.getMonth()+1, 1, 12)) return true
  }
  return false
}
