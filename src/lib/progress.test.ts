import { describe, expect, it } from 'vitest'
import type { PastSet } from './offline'
import { exerciseKey, fieldSeries, hasSetResult, loadProgressPages, matchSet, records, weightSeries } from './progress'

const set = (values: Partial<PastSet>): PastSet => ({
  item_id: 'a', set_no: 1, date: '2026-12-01', name: 'Жим лёжа', exercise_id: null, done: true, ...values,
})

describe('история упражнения', () => {
  it('показывает повторы без веса отдельно и не предлагает недопустимые значения', () => {
    expect(records([set({ weight: 20, reps: 3 }), set({ reps: 16 })])).toMatchObject({ bestWeight: 20, maxReps: 16 })
    expect(matchSet(117, { weight: 0.25 })).toEqual({})
    expect(matchSet(1110, { reps: 1 })).toEqual({})
  })

  it('объединяет варианты записи названия без привязки и различает идентификаторы каталога', () => {
    const key = exerciseKey(set({}))
    expect(exerciseKey(set({ name: '  ЖИМ   лежа ' }))).toBe(key)
    expect(exerciseKey(set({ exercise_id: 'x' }))).not.toBe(key)
    expect(exerciseKey(set({ exercise_id: 'x' }))).not.toBe(exerciseKey(set({ exercise_id: 'y' })))
    expect(exerciseKey(set({ exercise_id: 'x', name: 'Другая подпись' }))).toBe('x')
  })

  it('отбрасывает снятую галочку без данных, оставляет числа и выполненные задания', () => {
    expect(hasSetResult(set({ done: false, weight: null, reps: null }))).toBe(false)
    expect(hasSetResult(set({ done: false, calories: 0 }))).toBe(true)
    expect(hasSetResult(set({ done: false, reps: 12 }))).toBe(true)
    expect(hasSetResult(set({}))).toBe(true)
  })

  it('показывает максимум веса без вымышленных повторений и расчётного 1ПМ', () => {
    const history = [set({ weight: 85 }), set({ weight: 90.5, reps: null })]
    expect(records(history)).toEqual({ byReps: [], bestWeight: 90.5 })
    expect(weightSeries(history)).toEqual({ best: [{ x: '2026-12-01', y: 90.5 }], e1rm: [] })
    history.push(set({ weight: 60, reps: 5 }))
    expect(records(history)).toMatchObject({ bestWeight: 90.5, e1rm: 70 })
    expect(weightSeries(history).e1rm).toEqual([{ x: '2026-12-01', y: 70 }])
  })

  it('считает рекорды в единицах задания и учитывает направление сравнения времени', () => {
    const history = [
      set({ meters: 500 }), set({ meters: 320 }), set({ calories: 50.5 }), set({ calories: 35 }),
      set({ rounds: 4 }), set({ rounds: 6 }), set({ time_sec: 15 }), set({ time_sec: 40 }),
    ]
    expect(records(history)).toMatchObject({ bestMeters: 500, bestRounds: 6, bestCalories: 50.5, bestTime: 40 })
    expect(records(history, true).bestTime).toBe(15)
    expect(fieldSeries(history, 'calories')).toEqual([{ x: '2026-12-01', y: 50.5 }])
    expect(fieldSeries(history, 'rounds')).toEqual([{ x: '2026-12-01', y: 6 }])
    expect(fieldSeries(history, 'meters')).toEqual([{ x: '2026-12-01', y: 500 }])
  })
})

describe('постраничная загрузка прогресса', () => {
  it.each([999, 1000, 1001])('загружает все %i подходов и находит последний рекорд', async (count) => {
    const history = Array.from({ length: count }, (_, n) => set({ item_id: String(n), meters: n + 1 }))
    const rows = await loadProgressPages(async (from, to) => ({ data: history.slice(from, to + 1), error: null }))
    expect(rows).toEqual(history)
    expect(records(rows).bestMeters).toBe(count)
  })

  it('сбой следующей страницы не выглядит как полная или пустая история', async () => {
    const error = new Error('Без связи')
    await expect(loadProgressPages(async (from, to) => from === 0
      ? { data: Array.from({ length: to + 1 }, () => set({})), error: null }
      : { data: null, error })).rejects.toBe(error)
    await expect(loadProgressPages(async () => ({ data: [], error: null }))).resolves.toEqual([])
  })
})
