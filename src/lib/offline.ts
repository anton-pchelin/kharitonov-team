// Данные атлета без интернета: тренировки ±2 недели, результаты и история лежат в телефоне (localStorage),
// всё введённое сразу пишется туда и встаёт в очередь отправки. Очередь уходит, как только есть сеть.
import { supabase } from '../supabase'
import { addDays, today } from './dates'
import { isComplex, type Workout, type WorkoutItem } from './workout'
import type { MaxRecord } from './progress'
import { delBlob, getBlob, videoExt } from './videoUpload'

export type SetResult = {
  item_id: string
  set_no: number
  weight?: number | null
  reps?: number | null
  time_sec?: number | null
  meters?: number | null
  calories?: number | null
  rounds?: number | null
  hr?: number | null  // средний пульс (кардио)
  done: boolean
}
export type Comment = {
  id: string; workout_id: string; item_id: string | null; author_id: string; text: string; created_at: string
  video_path?: string | null  // 'local:…' — ещё в телефоне, ждёт сети
  video_deleted?: boolean
}
/** Подход из прошлых тренировок — для подсказки «прошлый раз» и графиков. */
export type PastSet = SetResult & { date: string; name: string; exercise_id: string | null }

export type Cache = { workouts: Workout[]; results: SetResult[]; comments: Comment[]; history: PastSet[]; records: MaxRecord[]; syncedAt: string | null }
export type ItemEdit = Pick<WorkoutItem, 'name' | 'exercise_id' | 'plan_text' | 'result_type' | 'planned_sets' | 'timer'>

export type Op =
  | { t: 'set'; row: SetResult; at?: string }
  | { t: 'unset'; item_id: string; set_no: number; at?: string }
  | { t: 'comment'; row: Comment }
  | { t: 'workout'; row: Workout }
  | { t: 'item'; row: WorkoutItem & { workout_id: string } }
  | { t: 'edit_item'; id: string; workout_id: string; patch: ItemEdit }
  | { t: 'reorder_items'; workout_id: string; item_ids: string[] }
  | { t: 'complete'; id: string; at: string }
  | { t: 'record'; row: MaxRecord & { id: string; athlete_id: string } }
  | { t: 'video'; row: Comment }  // файл лежит в IndexedDB под ключом row.id
  | { t: 'delete_workout'; id: string }  // только своя тренировка атлета
  | { t: 'delete_item'; id: string; workout_id: string }  // только своё задание («+ моё упражнение»)

const empty = (): Cache => ({ workouts: [], results: [], comments: [], history: [], records: [], syncedAt: null })
const sameSet = (a: { item_id: string; set_no: number }, b: { item_id: string; set_no: number }) =>
  a.item_id === b.item_id && a.set_no === b.set_no

function withCompletion(cache: Cache, workoutId: string | undefined, at = new Date().toISOString()): Cache {
  if (!workoutId) return cache
  const workout = cache.workouts.find((w) => w.id === workoutId)
  if (!workout) return cache
  const ids = new Set(workout.workout_items?.map((item) => item.id))
  const completed_at = cache.results.some((r) => r.done && ids.has(r.item_id))
    ? workout.completed_at ?? at : null
  return workout.completed_at === completed_at ? cache : {
    ...cache, workouts: cache.workouts.map((w) => w.id === workoutId ? { ...w, completed_at } : w),
  }
}

const workoutFor = (cache: Cache, itemId: string) =>
  cache.workouts.find((w) => w.workout_items?.some((i) => i.id === itemId))?.id

/** Применить действие к данным в телефоне (и при вводе, и поверх свежих данных с сервера). */
export function applyLocal(c: Cache, op: Op): Cache {
  switch (op.t) {
    case 'set': {
      const wasDone = c.results.some((r) => r.done && sameSet(r, op.row))
      const next = { ...c, results: [...c.results.filter((r) => !sameSet(r, op.row)), op.row] }
      return wasDone === op.row.done ? next : withCompletion(next, workoutFor(c, op.row.item_id), op.at)
    }
    case 'unset': {
      const wasDone = c.results.some((r) => r.done && sameSet(r, op))
      const next = { ...c, results: c.results.filter((r) => !sameSet(r, op)) }
      return wasDone ? withCompletion(next, workoutFor(c, op.item_id), op.at) : next
    }
    case 'comment': return c.comments.some((x) => x.id === op.row.id) ? c : { ...c, comments: [...c.comments, op.row] }
    case 'workout': return c.workouts.some((w) => w.id === op.row.id) ? c : { ...c, workouts: [...c.workouts, op.row] }
    case 'item': return {
      ...c,
      workouts: c.workouts.map((w) => w.id !== op.row.workout_id || w.workout_items?.some((i) => i.id === op.row.id) ? w
        : { ...w, workout_items: [...(w.workout_items ?? []), op.row] }),
    }
    case 'edit_item': return {
      ...c,
      workouts: c.workouts.map((w) => w.id === op.workout_id
        ? { ...w, workout_items: w.workout_items?.map((item) => item.id === op.id && item.self ? { ...item, ...op.patch } : item) }
        : w),
    }
    case 'reorder_items': {
      const positions = new Map(op.item_ids.map((id, i) => [id, 1000 + i]))
      return {
        ...c,
        workouts: c.workouts.map((w) => w.id === op.workout_id
          ? { ...w, workout_items: w.workout_items?.map((item) => {
            const position = positions.get(item.id)
            return item.self && position !== undefined ? { ...item, position } : item
          }) }
          : w),
      }
    }
    case 'complete': return c  // совместимость с очередью старой версии, новых ручных отметок нет
    case 'record': return { ...c, records: [...(c.records ?? []), op.row] }
    case 'video': return c.comments.some((x) => x.id === op.row.id) ? c : { ...c, comments: [...c.comments, { ...op.row, video_path: 'local:' + op.row.id }] }
    case 'delete_workout': {
      const items = new Set(c.workouts.find((w) => w.id === op.id)?.workout_items?.map((i) => i.id))
      return {
        ...c,
        workouts: c.workouts.filter((w) => w.id !== op.id),
        results: c.results.filter((r) => !items.has(r.item_id)),
        comments: c.comments.filter((x) => x.workout_id !== op.id),
      }
    }
    case 'delete_item': return withCompletion({
      ...c,
      workouts: c.workouts.map((w) => (w.id === op.workout_id ? { ...w, workout_items: w.workout_items?.filter((i) => i.id !== op.id) } : w)),
      results: c.results.filter((r) => r.item_id !== op.id),
      comments: c.comments.map((c) => c.item_id === op.id ? { ...c, item_id: null } : c),
    }, op.workout_id)
  }
}

const isNetworkError = (e: { code?: string; message?: string }) => !navigator.onLine || !e.code

async function send(op: Op, userId: string): Promise<{ error: { code?: string; message: string } | null }> {
  switch (op.t) {
    case 'set': return supabase.from('set_results').upsert({ ...op.row, updated_at: new Date().toISOString() }, { onConflict: 'item_id,set_no' })
    case 'unset': return supabase.from('set_results').delete().eq('item_id', op.item_id).eq('set_no', op.set_no)
    case 'comment': return supabase.from('comments').upsert(op.row, { onConflict: 'id', ignoreDuplicates: true })
    case 'workout': {
      const { workout_items: _, ...row } = op.row
      return supabase.from('workouts').upsert({ ...row, self: true, published: true }, { onConflict: 'id', ignoreDuplicates: true })
    }
    case 'item': return supabase.from('workout_items').upsert({ ...op.row, self: true }, { onConflict: 'id', ignoreDuplicates: true })
    case 'edit_item': {
      const { data, error } = await supabase.from('workout_items').update(op.patch).eq('id', op.id)
        .eq('workout_id', op.workout_id).eq('self', true).select('id').maybeSingle()
      return { error: error ?? (data ? null : { code: 'PGRST116', message: 'Задание уже удалено или недоступно' }) }
    }
    case 'reorder_items': return supabase.rpc('reorder_own_workout_items', { p_workout: op.workout_id, p_items: op.item_ids })
    case 'complete': return { error: null }  // устаревшие ручные отметки не переотправляем
    case 'record': return supabase.from('records').upsert(op.row, { onConflict: 'id', ignoreDuplicates: true })
    case 'delete_workout': return supabase.from('workouts').delete().eq('id', op.id).eq('self', true)
    case 'delete_item': return supabase.from('workout_items').delete().eq('id', op.id).eq('self', true)
    case 'video': {
      const blob = await getBlob(op.row.id)
      if (!blob) return { error: null }  // уже ушло раньше
      const path = `${userId}/${op.row.id}.${videoExt(blob.type)}`
      const up = await supabase.storage.from('videos').upload(path, blob, { contentType: blob.type || 'video/mp4', upsert: true })
      // ответ хранилища с кодом (нет прав, слишком большой файл) — не сеть, повтор не поможет
      if (up.error) return { error: { message: up.error.message, code: 'status' in up.error ? String(up.error.status) : undefined } }
      const r = await supabase.from('comments').upsert({ ...op.row, video_path: path }, { onConflict: 'id' })
      if (!r.error) await delBlob(op.row.id)
      return r
    }
  }
}

export type Status = 'synced' | 'pending' | 'offline'

/** Хранилище одного атлета. Экран подписывается через useSyncExternalStore. */
export class OfflineStore {
  private cache: Cache
  private queue: Op[]
  private listeners = new Set<() => void>()
  private flushing = false
  status: Status = 'pending'
  lastError = ''

  constructor(private userId: string) {
    this.cache = this.read('cache', empty())
    this.queue = this.read('queue', [])
    addEventListener('online', () => this.flush())
    addEventListener('offline', () => this.emit())
    this.emit()
  }

  private key = (k: string) => `${k}:v1:${this.userId}`
  private read<T>(k: string, fallback: T): T {
    try { return JSON.parse(localStorage.getItem(this.key(k)) ?? '') as T } catch { return fallback }
  }
  private save() {
    localStorage.setItem(this.key('cache'), JSON.stringify(this.cache))
    localStorage.setItem(this.key('queue'), JSON.stringify(this.queue))
  }
  private emit() {
    this.status = !navigator.onLine ? 'offline' : this.queue.length ? 'pending' : 'synced'
    this.snapshot = { ...this.cache }
    this.listeners.forEach((f) => f())
  }

  snapshot: Cache = empty()
  subscribe = (f: () => void) => { this.listeners.add(f); return () => { this.listeners.delete(f) } }
  getSnapshot = () => this.snapshot

  /** Ввод атлета: сразу в телефон, потом — на сервер. */
  do(...ops: Op[]) {
    this.cache = ops.reduce(applyLocal, this.cache)
    this.queue.push(...ops)
    this.save()
    this.emit()
    this.flush()
  }

  async flush() {
    if (this.flushing) return
    this.flushing = true
    try {
      while (this.queue.length && navigator.onLine) {
        const { error } = await send(this.queue[0], this.userId)
        if (error && isNetworkError(error)) break
        // ошибка самой базы (нет прав, неверные данные) повторами не лечится — снимаем, чтобы не держать очередь
        if (error) this.lastError = error.message
        this.queue.shift()
        this.save()
      }
      if (!this.queue.length && navigator.onLine) await this.refresh()
    } finally {
      this.flushing = false
      this.emit()
    }
  }

  /** Получаем все страницы годовой истории, иначе сервер обрезает длинный список. */
  private async loadSetHistory() {
    type Row = SetResult & { workout_items: { name: string; exercise_id: string | null; workouts: { date: string } } }
    const rows: Row[] = []
    const from = addDays(today(), -365)
    const size = 500
    for (let offset = 0; ; offset += size) {
      const { data, error } = await supabase.from('set_results')
        .select('item_id, set_no, weight, reps, time_sec, meters, calories, rounds, hr, done, workout_items!inner(name, exercise_id, workouts!inner(date))')
        .eq('athlete_id', this.userId).gte('workout_items.workouts.date', from)
        .order('item_id').order('set_no').range(offset, offset + size - 1)
      if (error) return { rows, error }
      const page = data as unknown as Row[]
      rows.push(...page)
      if (page.length < size) return { rows, error: null }
    }
  }

  /** Свежие данные с сервера + поверх них ещё не отправленное. */
  private async refresh() {
    const from = addDays(today(), -7)
    const to = addDays(today(), 14)
    const [w, r, rec] = await Promise.all([
      supabase.from('workouts').select('*, workout_items(*)').eq('athlete_id', this.userId).gte('date', from).lte('date', to),
      this.loadSetHistory(),
      supabase.from('records').select('exercise_id, name, weight, reps').eq('athlete_id', this.userId),
    ])
    if (w.error || r.error || rec.error) return
    const workouts = w.data as Workout[]
    const ids = workouts.map((x) => x.id)
    const c = ids.length ? await supabase.from('comments').select('*').in('workout_id', ids).order('created_at') : { data: [], error: null }
    if (c.error) return
    const rows = r.rows
    const itemIds = new Set(workouts.flatMap((x) => (x.workout_items ?? []).map((i) => i.id)))
    let cache: Cache = {
      workouts,
      results: rows.filter((x) => itemIds.has(x.item_id)).map(({ workout_items: _, ...s }) => s),
      comments: c.data as Comment[],
      history: rows.map(({ workout_items: i, ...s }) => ({ ...s, name: i.name, exercise_id: i.exercise_id, date: i.workouts.date })),
      records: rec.data as MaxRecord[],
      syncedAt: new Date().toISOString(),
    }
    for (const op of this.queue) cache = applyLocal(cache, op)
    this.cache = cache
    this.save()
  }
}

const norm = (s: string) => s.toLowerCase().replaceAll('ё', 'е').trim()

/** Подходы этого упражнения с прошлой тренировки (раньше даты date). */
export function previousSets(history: PastSet[], item: Pick<WorkoutItem, 'name' | 'exercise_id'>, date: string): PastSet[] {
  if (isComplex(item)) return []  // комплексы все разные — сравнивать не с чем
  const same = history.filter((h) => h.date < date &&
    (item.exercise_id && h.exercise_id ? h.exercise_id === item.exercise_id : norm(h.name) === norm(item.name)))
  const last = same.reduce((d, h) => (h.date > d ? h.date : d), '')
  return same.filter((h) => h.date === last).sort((a, b) => a.set_no - b.set_no)
}

/** Прошлые кардио-подходы атлетов (с пульсом) — тренеру для сравнения «▲ 4% к среднему». */
export async function loadCardioHistory(athleteIds: string[]): Promise<(PastSet & { athlete_id: string })[]> {
  if (!athleteIds.length) return []
  const { data } = await supabase.from('set_results')
    .select('item_id, set_no, time_sec, meters, hr, done, athlete_id, workout_items!inner(name, exercise_id, result_type, workouts!inner(date))')
    .in('athlete_id', athleteIds).not('hr', 'is', null).eq('workout_items.result_type', 'cardio')
  type Row = SetResult & { athlete_id: string; workout_items: { name: string; exercise_id: string | null; workouts: { date: string } } }
  return ((data ?? []) as unknown as Row[]).map(({ workout_items: i, ...s }) => ({ ...s, name: i.name, exercise_id: i.exercise_id, date: i.workouts.date }))
}
