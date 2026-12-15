import type { SetResult } from './offline'
import type { TimerCfg } from './timer'
import { MAX_RESULT_ROWS, type WorkoutItem } from './workout'

/** Выбирать можно только свободный подход. В кардио дописываем время к метрам и пульсу. */
export function timerTarget(item: Pick<WorkoutItem, 'id' | 'result_type' | 'planned_sets'>, cfg: TimerCfg, results: SetResult[]) {
  const type = item.result_type
  const field = type === 'check' ? 'done' : type === 'time' || type === 'cardio' ? 'time_sec'
    : type === 'rounds' && cfg.kind === 'amrap' ? 'rounds' : null
  if (!field) return null
  const mine = new Map(results.filter((r) => r.item_id === item.id).map((r) => [r.set_no, r]))
  const limit = field === 'done' ? 1 : Math.min(MAX_RESULT_ROWS, Math.max(item.planned_sets, ...mine.keys(), 1))
  const available: number[] = []
  for (let n = 1; n <= limit; n++) {
    const row = mine.get(n)
    if (!row?.done && (field === 'done' || row?.[field] == null)) available.push(n)
  }
  if (!available.length && field !== 'done' && limit < MAX_RESULT_ROWS) available.push(limit + 1)
  return { field, available }
}
