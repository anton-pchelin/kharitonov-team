// Расчёты прогресса: расчётный максимум, рекорды, недельная регулярность.
import type { PastSet, SetResult } from './offline'
import { mondayOf } from './dates'
import { normalizeExerciseName } from '../search'

/** Расчётный 1ПМ по формуле Эпли: вес × (1 + повторы/30); на 1 повтор — сам вес. */
export const epley = (weight: number, reps: number) => (reps > 1 ? weight * (1 + reps / 30) : weight)

/** Одно упражнение в истории: по id из базы, иначе по названию. */
export const exerciseKey = (s: { exercise_id: string | null; name: string }) => s.exercise_id ?? 'name:' + normalizeExerciseName(s.name)

/** После отмены галочки в базе может остаться пустая строка. Введённые числа сохраняем. */
export const hasSetResult = (s: SetResult) => s.done || s.weight != null || s.reps != null || s.time_sec != null ||
  s.meters != null || s.rounds != null || s.calories != null || s.hr != null

/** Запросы передают стабильную сортировку. При ошибке любой страницы не показываем неполные рекорды. */
export async function loadProgressPages<T>(load: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>): Promise<T[]> {
  const rows: T[] = []
  const size = 500
  for (let from = 0; ; from += size) {
    const { data, error } = await load(from, from + size - 1)
    if (error) throw error
    if (!data) throw new Error('Нет данных страницы')
    rows.push(...data)
    if (data.length < size) return rows
  }
}

export type Point = { x: string; y: number }

/** По датам: лучший вес и лучший расчётный 1ПМ (для упражнений с весом). */
export function weightSeries(sets: PastSet[]): { best: Point[]; e1rm: Point[] } {
  const byDate = new Map<string, { best: number; e1rm: number }>()
  for (const s of sets) {
    const w = Number(s.weight ?? 0)
    if (!(w > 0)) continue
    const cur = byDate.get(s.date) ?? { best: 0, e1rm: 0 }
    cur.best = Math.max(cur.best, w)
    if (s.reps != null && s.reps > 0) cur.e1rm = Math.max(cur.e1rm, epley(w, s.reps))
    byDate.set(s.date, cur)
  }
  const dates = [...byDate.keys()].sort()
  return {
    best: dates.map((x) => ({ x, y: byDate.get(x)!.best })),
    e1rm: dates.filter((x) => byDate.get(x)!.e1rm > 0).map((x) => ({ x, y: Math.round(byDate.get(x)!.e1rm * 10) / 10 })),
  }
}

/** По датам: лучшее значение поля (повторы, время, метры). Для времени «лучше» задаёт lowerIsBetter. */
export function fieldSeries(sets: PastSet[], field: 'reps' | 'time_sec' | 'meters' | 'rounds' | 'calories', lowerIsBetter = false): Point[] {
  const byDate = new Map<string, number>()
  for (const s of sets) {
    const v = s[field]
    if (v == null) continue
    const n = Number(v)
    const cur = byDate.get(s.date)
    byDate.set(s.date, cur == null ? n : lowerIsBetter ? Math.min(cur, n) : Math.max(cur, n))
  }
  return [...byDate.keys()].sort().map((x) => ({ x, y: byDate.get(x)! }))
}

export type Records = {
  e1rm?: number; byReps: { reps: number; weight: number }[]; maxReps?: number; bestWeight?: number
  bestTime?: number; bestMeters?: number; bestCalories?: number; bestRounds?: number
}

/** Лучший вес, вес на 1/3/5/10 повторений, 1ПМ и отдельные рекорды по каждому виду результата. */
export function records(sets: PastSet[], lowerIsBetter = false): Records {
  const r: Records = { byReps: [] }
  for (const n of [1, 3, 5, 10]) {
    const w = sets.reduce((best, s) => (s.reps ?? 0) >= n ? Math.max(best, s.weight ?? 0) : best, 0)
    if (w > 0) r.byReps.push({ reps: n, weight: w })
  }
  const e = bestSetMax(sets)
  if (e != null) r.e1rm = Math.round(e * 10) / 10
  for (const s of sets) {
    if (s.weight != null && s.weight > 0) r.bestWeight = Math.max(r.bestWeight ?? 0, s.weight)
    if (!s.weight && s.reps != null) r.maxReps = Math.max(r.maxReps ?? 0, s.reps)
    if (s.meters != null) r.bestMeters = Math.max(r.bestMeters ?? 0, s.meters)
    if (s.calories != null) r.bestCalories = Math.max(r.bestCalories ?? 0, s.calories)
    if (s.rounds != null) r.bestRounds = Math.max(r.bestRounds ?? 0, s.rounds)
    if (s.time_sec != null) r.bestTime = (lowerIsBetter ? Math.min : Math.max)(r.bestTime ?? s.time_sec, s.time_sec)
  }
  return r
}

/** Подход — новый рекорд, если его 1ПМ выше всех прошлых подходов этого упражнения. */
export function isRecordSet(weight: number | null | undefined, reps: number | null | undefined, earlier: PastSet[]): boolean {
  if (!weight || !reps) return false
  const best = Math.max(0, ...earlier.filter((s) => s.weight && s.reps).map((s) => epley(Number(s.weight), s.reps!)))
  return best > 0 && epley(Number(weight), reps) > best
}

export type Week = { monday: string; workouts: number; tonnage: number }

/** Регулярность и объём по неделям: сколько тренировок с результатами и сколько поднято. */
export function weeklyStats(sets: (PastSet & { workout_id?: string })[]): Week[] {
  const map = new Map<string, { workouts: Set<string>; tonnage: number }>()
  for (const s of sets) {
    const m = mondayOf(s.date)
    const cur = map.get(m) ?? { workouts: new Set(), tonnage: 0 }
    cur.workouts.add(s.workout_id ?? s.date)
    cur.tonnage += Number(s.weight ?? 0) * (s.reps ?? 0)
    map.set(m, cur)
  }
  return [...map.keys()].sort().map((monday) => ({ monday, workouts: map.get(monday)!.workouts.size, tonnage: Math.round(map.get(monday)!.tonnage) }))
}

export type MaxRecord = { exercise_id: string | null; name: string; weight: number | null; reps: number | null }

/** Максимум атлета в упражнении: лучший расчётный 1ПМ из истории и рекордов вручную. */
export function maxFor(item: { exercise_id: string | null; name: string }, history: PastSet[], manual: MaxRecord[]): number | null {
  const key = exerciseKey(item)
  const vals = [
    ...history.filter((h) => exerciseKey(h) === key && h.weight && h.reps).map((h) => epley(Number(h.weight), h.reps!)),
    ...manual.filter((r) => exerciseKey(r) === key && r.weight).map((r) => epley(Number(r.weight), r.reps ?? 1)),
  ]
  return vals.length ? Math.max(...vals) : null
}

/** Вес от % максимума, округление до 2,5 кг. */
export const pctWeight = (pct: number, max: number) => Math.round((max * pct) / 100 / 2.5) * 2.5

type WeightReps = { weight?: number | null; reps?: number | null }

/** Сравниваем целые фактические подходы, а не вес или номер подхода сами по себе. */
export function bestSetMax(sets: readonly WeightReps[]): number | null {
  let best = 0
  for (const { weight, reps } of sets) {
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0 ||
        typeof reps !== 'number' || !Number.isInteger(reps) || reps <= 0) continue
    const max = epley(weight, reps)
    if (Number.isFinite(max)) best = Math.max(best, max)
  }
  return best || null
}

/** Из лучшего расчётного 1ПМ обратно в вес или повторы по той же формуле Эпли. */
export function matchSet(max: number | null, { weight, reps }: WeightReps): { weight?: number; reps?: number } {
  if (max == null || !Number.isFinite(max) || max <= 0) return {}
  if (weight == null && typeof reps === 'number' && Number.isInteger(reps) && reps > 0) {
    const raw = reps === 1 ? max : max / (1 + reps / 30)
    const rounded = Math.round(raw / 2.5) * 2.5
    const load = rounded > max ? Math.floor(max / 2.5) * 2.5 : rounded
    return load > 0 && load < 1000 ? { weight: load } : {}
  }
  if (reps == null && typeof weight === 'number' && Number.isFinite(weight) && weight > 0 && weight <= max) {
    const predicted = Math.max(1, Math.round(30 * (max / weight - 1)))
    return predicted < 10000 ? { reps: predicted } : {}
  }
  return {}
}
