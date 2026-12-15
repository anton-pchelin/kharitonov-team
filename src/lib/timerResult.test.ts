import { expect, it } from 'vitest'
import { timerTarget } from './timerResult'
import type { SetResult } from './offline'

const item = { id: 'a', planned_sets: 3, result_type: 'time' } as const
const cfg = { kind: 'fortime' } as const
const row = (n: number): SetResult => ({ item_id: item.id, set_no: n, done: false })

it('не перезаписывает время и выполненные подходы при повторном финише', () => {
  const history = [{ ...row(1), time_sec: 0 }, { ...row(3), done: true }, { ...row(2), done: true, item_id: 'b' }]
  expect(timerTarget(item, cfg, history)?.available).toEqual([2])
  expect(timerTarget(item, cfg, [...history, { ...row(2), time_sec: 35 }])?.available).toEqual([4])
  const full = Array.from({ length: 100 }, (_, i) => ({ ...row(i + 1), time_sec: 70 }))
  expect(timerTarget(item, cfg, full)?.available).toEqual([])
})

it('кардио допускает дополнение времени, круги доступны только для АМРАП', () => {
  const results = [{ ...row(1), hr: 140, meters: 200 }]
  expect(timerTarget({ ...item, result_type: 'cardio' }, cfg, results)).toEqual({ field: 'time_sec', available: [1, 2, 3] })
  const rounds = { ...item, result_type: 'rounds' } as const
  expect(timerTarget(rounds, cfg, [])).toBeNull()
  expect(timerTarget(rounds, { kind: 'amrap' }, [{ ...row(1), rounds: 4 }])).toEqual({ field: 'rounds', available: [2, 3] })
})

it('не отмечает пустой силовой подход или вторую галочку за одно задание', () => {
  expect(timerTarget({ ...item, result_type: 'weight_reps' }, cfg, [])).toBeNull()
  const check = { ...item, result_type: 'check' } as const
  expect(timerTarget(check, cfg, [])?.available).toEqual([1])
  expect(timerTarget(check, cfg, [{ ...row(1), done: true }])?.available).toEqual([])
})
