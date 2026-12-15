import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { DndContext, PointerSensor, KeyboardSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core'
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { createCatalogExercise, supabase } from '../supabase'
import { exactExercise, normalizeExerciseName as norm, searchExercises, type Exercise } from '../search'
import { fmtNum, parseNum } from '../lib/format'
import { fmtDay, mondayOf } from '../lib/dates'
import { COMPLEX_RESULTS, MAX_RESULT_ROWS, RESULT_TYPES, appendItems, complexName, complexPerRound, complexRounds, complexTimerRounds, complexTitle, isComplex, isGroupStart, itemLabels, type ResultType, type Workout, type WorkoutItem } from '../lib/workout'
import { TimerFields } from './TimerFields'
import { RequestTimeout, withDeadline } from '../lib/request'
import { PickWorkout } from './WeekTools'
import { draftKey, readDraft, type Draft } from '../lib/workoutDraft'
import { DiagnosticButton, recordFailure } from '../lib/diagnostics'

export type { Draft } from '../lib/workoutDraft'

type Suggestion = {
  name: string
  exercise_id: string | null
  plan_text: string
  video_url: string | null
  result_type: ResultType
  planned_sets: number
}
type Template = Suggestion & { id: string }

const blank = (s: Partial<Suggestion> & { name: string }, position: number): WorkoutItem => ({
  id: crypto.randomUUID(),
  position,
  exercise_id: s.exercise_id ?? null,
  name: s.name,
  plan_text: s.plan_text ?? '',
  video_url: s.video_url ?? null,
  result_type: s.result_type ?? 'weight_reps',
  planned_sets: s.planned_sets ?? (s.result_type === 'check' ? 1 : 3),
  superset: null,
  block_note: '',
})

const usesWeight = (type: ResultType) => type === 'weight_reps' || type === 'weight'

/** Снимок тренировки для шаблона или дня программы — без id, чтобы копии не путались с оригиналом. */
export const snapshot = (items: WorkoutItem[]) =>
  items.filter((i) => !i.self).sort((a, b) => a.position - b.position)
    .map(({ id: _id, workout_id: _w, self: _s, ...rest }, position) => ({ ...rest, position }))

export function WorkoutEditor({ athleteId, athleteName = '', date = '', workout, template, heading, save: saveOverride, draftScope, existingId, exercises, onCatalog, recordedItems, onClose, onSaved }: {
  athleteId?: string
  athleteName?: string
  date?: string
  workout: Workout | null
  template?: { title: string; prescription: string; items: Partial<WorkoutItem>[] }  // «Из шаблона» / день программы
  heading?: string
  save?: (d: Draft, id: string, signal: AbortSignal) => Promise<string | null>
  draftScope: readonly (string | number)[]
  existingId?: string
  exercises: Exercise[] | null
  onCatalog: (exercise: Exercise) => void
  recordedItems?: Set<string>
  onClose: () => void
  onSaved: () => void
}) {
  const initial = useState(() => ({
    title: workout?.title ?? template?.title ?? '',
    prescription: workout?.prescription ?? template?.prescription ?? '',
    published: workout?.published ?? true,
    items: workout ? (workout.workout_items ?? []).filter((i) => !i.self).sort((a, b) => a.position - b.position)
      : (template?.items ?? []).map((i, position) => ({ ...blank({ name: '', ...i } as Suggestion, position), ...i, id: crypto.randomUUID() }) as WorkoutItem),
  }))[0]
  const key = draftKey(draftScope)
  const [stored, setStored] = useState(() => readDraft(localStorage, key))
  const [id, setId] = useState(() => workout?.id ?? existingId ?? crypto.randomUUID())
  const wasStored = useRef(false)
  const [storageError, setStorageError] = useState(false)
  const [title, setTitle] = useState(initial.title)
  const [prescription, setPrescription] = useState(initial.prescription)
  const [published, setPublished] = useState(initial.published)
  const [items, setItems] = useState<WorkoutItem[]>(initial.items)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [picking, setPicking] = useState(false)
  const [newItem, setNewItem] = useState<string | null>(null)
  const [addingExercise, setAddingExercise] = useState(false)
  const [choosing, setChoosing] = useState(false)
  const errorText = useRef<HTMLParagraphElement>(null)
  useEffect(() => { if (error) errorText.current?.scrollIntoView({ block: 'nearest' }) }, [error])
  const box = useRef<HTMLElement>(null)
  useEffect(() => { box.current?.scrollIntoView({ block: 'start' }) }, [])  // на телефоне редактор ниже всей недели
  const dirty = JSON.stringify({ title, prescription, published, items }) !== JSON.stringify(initial)

  useLayoutEffect(() => {
    if (stored || (!dirty && !wasStored.current)) return
    try {
      localStorage.setItem(key, JSON.stringify({ id, title, prescription, published, items }))
      wasStored.current = true
      setStorageError(false)
    } catch { setStorageError(true) }
  }, [key, id, title, prescription, published, items, stored, dirty])

  const deleteDraft = () => {
    try { localStorage.removeItem(key); return true } catch { setStorageError(true); return false }
  }
  const restore = () => {
    if (!stored) return
    wasStored.current = true
    setId(stored.id)
    setTitle(stored.title)
    setPrescription(stored.prescription)
    setPublished(stored.published)
    setItems(stored.items.map((item) => {
      if (!recordedItems?.has(item.id)) return item
      const current = initial.items.find((i) => i.id === item.id)
      if (!current) return item
      // Атлет мог записать результат уже после сохранения черновика.
      return { ...item, name: current.name, exercise_id: current.exercise_id, result_type: current.result_type }
    }))
    setStored(null)
  }

  useEffect(() => {
    if (!dirty || !storageError) return
    const f = (e: BeforeUnloadEvent) => e.preventDefault()
    addEventListener('beforeunload', f)
    return () => removeEventListener('beforeunload', f)
  }, [dirty, storageError])

  const close = () => {
    if (!dirty || !storageError || confirm('Черновик не записался в телефон. Закрыть редактор?')) onClose()
  }

  const update = (id: string, patch: Partial<WorkoutItem>) => setItems((l) => l.map((i) => (i.id === id ? { ...i, ...patch } : i)))
  const labels = itemLabels(items)

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return
    setItems((l) => arrayMove(l, l.findIndex((i) => i.id === active.id), l.findIndex((i) => i.id === over.id)))
  }

  const menu = {
    superset: (i: number) => setItems((l) => {
      const next = l[i + 1]
      if (!next) return l
      const group = l[i].superset ?? next.superset ?? Math.max(0, ...l.map((x) => x.superset ?? 0)) + 1
      return l.map((x, j) => (j === i || j === i + 1 ? { ...x, superset: group } : x))
    }),
    unsuperset: (i: number) => setItems((l) => l.map((x, j) => (j === i ? { ...x, superset: null, block_note: '' } : x))),
    duplicate: (i: number) => setItems((l) => [...l.slice(0, i + 1), { ...l[i], id: crypto.randomUUID() }, ...l.slice(i + 1)]),
    remove: (i: number) => setItems((l) => l.filter((_, j) => j !== i)),
    toTemplate: async (it: WorkoutItem) => {
      const { error } = await supabase.from('item_templates').insert({
        name: it.name, exercise_id: it.exercise_id, plan_text: it.plan_text, video_url: it.video_url,
        result_type: it.result_type, planned_sets: it.planned_sets,
      })
      alert(error ? 'Не сохранилось: ' + error.message : `«${it.name}» сохранено в «Мои шаблоны»`)
    },
  }

  const addItem = (suggestion: Parameters<typeof blank>[0]) => {
    const item = blank(suggestion, items.length)
    setItems((list) => [...list, item])
    setNewItem(item.id)
  }

  const save = async () => {
    if (!items.length && !workout) return setError('Добавьте хотя бы одно задание')
    if (items.some((i) => !i.name.trim())) return setError('У каждого задания должно быть название')
    if (items.some((i) => usesWeight(i.result_type) && i.pct != null && !(i.pct > 0 && i.pct <= 200)))
      return setError('Укажите процент от 1ПМ больше нуля и не выше 200 или очистите поле.')
    setBusy(true)
    setError('')
    const clean = items.map((i, position) => {
      const complex = isComplex(i)
      const title = complex ? complexTitle(i.name) : ''
      const rounds = complex && complexPerRound(i.result_type) ? complexTimerRounds(i.timer) : null
      return { ...i, position, pct: !complex && usesWeight(i.result_type) ? i.pct : null,
        name: title || rounds != null ? complexName(rounds ?? complexRounds(i.name), title.trim()) : i.name.trim() }
    })
    try {
      await withDeadline(async (signal) => {
        if (saveOverride) {
          const error = await saveOverride({ title: title.trim(), prescription, published, items: clean }, id, signal)
          if (error) throw new Error(error)
        } else {
          const { error } = await supabase.rpc('save_workout', {
            w: { id, athlete_id: athleteId, date: workout?.date ?? date, title: title.trim(), prescription, published },
            items: clean,
          }).abortSignal(signal)
          if (error) throw error
        }
      })
      deleteDraft()
      onSaved()
    } catch (cause) {
      recordFailure('Редактор тренировки', 'Сохранение', cause)
      setError(cause instanceof RequestTimeout
        ? 'Не сохранилось. Сервер не ответил за 20 секунд. Нажмите «Сохранить» ещё раз.'
        : 'Не сохранилось. Проверьте связь и повторите.')
    } finally {
      setBusy(false)
    }
  }

  if (stored) return <section ref={box} className="editor card">
    <div className="row-between"><b>Есть черновик на этом телефоне</b><button className="back" onClick={close}>✕</button></div>
    <div className="row">
      <button className="btn" onClick={restore}>Восстановить</button>
      <button className="btn secondary" onClick={() => { if (deleteDraft()) setStored(null) }}>Удалить черновик</button>
    </div>
    {storageError && <p className="error">Не удалось удалить черновик с телефона.</p>}
  </section>

  return (
    <section ref={box} className="editor card">
      <div className="row-between">
        <b>{heading ?? `${fmtDay(workout?.date ?? date)} — ${athleteName}`}</b>
        <button className="back" onClick={close} disabled={busy || addingExercise}>✕</button>
      </div>
      <fieldset disabled={busy} className="workout-fields">
      {!saveOverride && (
        <div className="segmented">
          <button className={!published ? 'active' : ''} onClick={() => setPublished(false)}>Черновик</button>
          <button className={published ? 'active' : ''} onClick={() => setPublished(true)}>Опубликовано</button>
        </div>
      )}
      <input placeholder="Название тренировки" value={title} onChange={(e) => setTitle(e.target.value)} />
      <textarea rows={2} placeholder="Предписание к тренировке" value={prescription} onChange={(e) => setPrescription(e.target.value)} />

      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
        <SortableContext items={items.map((i) => i.id)} strategy={verticalListSortingStrategy}>
          {items.map((it, i) => (
            <ItemRow key={it.id} item={it} label={labels[i]} groupStart={isGroupStart(items, i)}
              inGroup={labels[i].length > String(parseInt(labels[i])).length}
              hasNext={i < items.length - 1} revealDescription={it.id === newItem}
              exercises={exercises ?? []} recorded={!!recordedItems?.has(it.id)}
              onChange={(p) => update(it.id, p)}
              onMenu={(action) => (action === 'template' ? menu.toTemplate(it) : menu[action](i))} />
          ))}
        </SortableContext>
      </DndContext>

      <AddItem athleteId={athleteId} exercises={exercises} onAdd={addItem} onCatalog={onCatalog} open={choosing} setOpen={setChoosing}
        busy={addingExercise} setBusy={setAddingExercise} />
      {athleteId && (picking
        ? <PickWorkout athleteId={athleteId} monday={mondayOf(workout?.date ?? date)}
            onPick={(w) => { setItems((l) => appendItems(l, w.workout_items ?? [])); setPicking(false) }} onCancel={() => setPicking(false)} />
        : <button className="btn secondary" onClick={() => setPicking(true)}>Вставить из другой тренировки</button>)}

      </fieldset>
      {storageError && <p className="error">Не удалось записать черновик на телефон. Сохраните тренировку перед выходом.</p>}
      {error && <><p ref={errorText} className="error" role="alert">{error}</p><DiagnosticButton /></>}
      <button className="btn" onClick={save} disabled={busy || choosing}>{busy ? 'Сохраняю…' : 'Сохранить'}</button>
    </section>
  )
}

function ItemRow({ item, label, groupStart, inGroup, hasNext, revealDescription, exercises, recorded, onChange, onMenu }: {
  item: WorkoutItem
  exercises: Exercise[]
  recorded: boolean
  label: string
  groupStart: boolean
  inGroup: boolean
  hasNext: boolean
  revealDescription: boolean
  onChange: (p: Partial<WorkoutItem>) => void
  onMenu: (a: 'superset' | 'unsuperset' | 'duplicate' | 'remove' | 'template') => void
}) {
  const { attributes, listeners, setNodeRef, transform, transition } = useSortable({ id: item.id })
  const plan = useRef<HTMLTextAreaElement>(null)
  const [percent, setPercent] = useState<string>()
  useEffect(() => {
    if (revealDescription) plan.current?.scrollIntoView({ block: 'center' })
  }, [revealDescription])
  const wrap = (mark: string) => {
    const t = plan.current
    if (!t) return
    const { selectionStart: a, selectionEnd: b, value } = t
    onChange({ plan_text: value.slice(0, a) + mark + value.slice(a, b) + mark + value.slice(b) })
  }
  const list = () => onChange({ plan_text: item.plan_text.split('\n').map((l) => (l.startsWith('- ') ? l : '- ' + l)).join('\n') })

  const complex = isComplex(item)
  const rounds = Math.min(MAX_RESULT_ROWS, complexRounds(item.name) ?? 5)
  const title = complex ? complexTitle(item.name) : ''
  const timerRounds = complex && complexPerRound(item.result_type) ? complexTimerRounds(item.timer) : null

  return (
    <div ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }}
      className={'item' + (inGroup ? ' superset' : '')}>
      {groupStart && (
        <input className="block-note" placeholder="Подпись суперсета: 5 раундов, отдых 2 мин" value={item.block_note}
          onChange={(e) => onChange({ block_note: e.target.value })} />
      )}
      <div className="item-head">
        <button className="handle" {...attributes} {...listeners} aria-label="Перетащить">⋮⋮</button>
        <b className="item-label">{label}</b>
        {complex ? <input className="item-name" aria-label="Название комплекса" placeholder="Название комплекса" value={title}
          onChange={(e) => onChange({ name: complexName(item.result_type === 'rounds' ? null : rounds, e.target.value) })} />
          : <input className="item-name" value={item.name} aria-label="Название упражнения" readOnly={recorded}
              onChange={(e) => {
                const name = e.target.value
                const exercise_id = exactExercise(exercises, name)?.id ?? null
                if (!isComplex({ name: name.trim(), exercise_id })) onChange({ name, exercise_id })
              }} />}
        <details className="menu">
          <summary aria-label="Меню задания">⋯</summary>
          <div className="menu-list">
            {hasNext && <button onClick={() => onMenu('superset')}>В суперсет со следующим</button>}
            {inGroup && <button onClick={() => onMenu('unsuperset')}>Убрать из суперсета</button>}
            <button onClick={() => onMenu('duplicate')}>Дублировать</button>
            <button onClick={() => onMenu('template')}>Сохранить в шаблоны</button>
            <button onClick={() => onMenu('remove')}>Удалить</button>
          </div>
        </details>
      </div>
      {!complex && <small className="muted">{recorded ? 'Уже есть результаты. Название и тип результата закреплены.'
        : item.exercise_id ? 'Из базы · история по упражнению' : 'История по названию упражнения'}</small>}
      <div className="format-bar">
        <button type="button" onClick={() => wrap('**')}><b>Ж</b></button>
        <button type="button" onClick={() => wrap('*')}><i>К</i></button>
        <button type="button" onClick={list}>• список</button>
      </div>
      <label>Описание задания
      <textarea ref={plan} className="plan-text" rows={6} placeholder={complex ? 'Что делать: 10 подтягиваний, 15 приседов, 200 м бег' : 'Текст плана'} value={item.plan_text} onChange={(e) => onChange({ plan_text: e.target.value })} /></label>
      <TimerFields cfg={item.timer} onChange={(timer) => onChange({ timer })} />
      <input type="url" inputMode="url" placeholder="Видео: ссылка Rutube / VK / YouTube" value={item.video_url ?? ''}
        onChange={(e) => onChange({ video_url: e.target.value || null })} />
      {complex ? (
        <div className="row">
          <select value={item.result_type} disabled={recorded} aria-label="Результат комплекса" onChange={(e) => {
            const t = e.target.value as ResultType
            onChange({ result_type: t, name: complexName(t === 'rounds' ? null : rounds, title) })
          }}>
            {COMPLEX_RESULTS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
          {timerRounds != null && <small className="muted">Раундов для записи: {Math.min(timerRounds, MAX_RESULT_ROWS)}{timerRounds > MAX_RESULT_ROWS && ` из ${timerRounds}`}</small>}
          {item.result_type !== 'rounds' && timerRounds == null && (
            <div className="stepper">
              <button type="button" onClick={() => onChange({ name: complexName(Math.max(1, rounds - 1), title) })} aria-label="Меньше раундов">−</button>
              <span>{rounds} р.</span>
              <button type="button" onClick={() => onChange({ name: complexName(rounds + 1, title) })} disabled={rounds >= MAX_RESULT_ROWS} aria-label="Больше раундов">+</button>
            </div>
          )}
        </div>
      ) : <div className="row exercise-result">
        <select value={item.result_type} disabled={recorded} onChange={(e) => {
          const result_type = e.target.value as ResultType
          onChange({ result_type, pct: usesWeight(result_type) ? item.pct : null })
        }} aria-label="Тип результата">
          {RESULT_TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        {usesWeight(item.result_type) && (
          <label className="pct-input">
            <input inputMode="decimal" placeholder="%" value={percent ?? fmtNum(item.pct)} aria-label="% от 1ПМ"
              onBlur={() => setPercent(undefined)} onChange={(e) => {
                const raw = e.target.value
                if (!/^\d*([.,]\d*)?$/.test(raw)) return
                setPercent(raw)
                onChange({ pct: parseNum(raw) })
              }} />
            <span className="muted">% 1ПМ</span>
          </label>
        )}
        <div className="stepper">
          <button type="button" onClick={() => onChange({ planned_sets: Math.max(0, item.planned_sets - 1) })} aria-label="Меньше подходов">−</button>
          <span>{item.planned_sets}</span>
          <button type="button" onClick={() => onChange({ planned_sets: Math.min(50, item.planned_sets + 1) })} aria-label="Больше подходов">+</button>
        </div>
      </div>}
    </div>
  )
}

/** Сначала выбираем упражнение. Комплексы и их шаблоны остаются отдельным вариантом. */
function AddItem({ athleteId, exercises, onAdd, onCatalog, busy, setBusy, open, setOpen }: {
  athleteId?: string; exercises: Exercise[] | null; onAdd: (s: Parameters<typeof blank>[0]) => void
  onCatalog: (exercise: Exercise) => void; busy: boolean; setBusy: (busy: boolean) => void
  open: boolean; setOpen: (open: boolean) => void
}) {
  const [q, setQ] = useState('')
  const [error, setError] = useState(false)
  const pending = useRef(new Map<string, string>())
  const [history, setHistory] = useState<Suggestion[]>([])
  const [templates, setTemplates] = useState<Template[]>([])

  useEffect(() => {
    if (athleteId) supabase.from('workout_items')
      .select('name, exercise_id, plan_text, video_url, result_type, planned_sets, workouts!inner(athlete_id, date)')
      .eq('workouts.athlete_id', athleteId).order('workouts(date)', { ascending: false }).limit(1000)
      .then(({ data }) => {
        const rows = ((data ?? []) as unknown as (Suggestion & { workouts: { date: string } })[])
          .sort((a, b) => b.workouts.date.localeCompare(a.workouts.date))
        const seen = new Set<string>()
        setHistory(rows.filter((r) => {
          const key = r.exercise_id ?? norm(r.name)
          if (seen.has(key)) return false
          seen.add(key)
          return true
        }))
      })
    supabase.from('item_templates').select('*').order('name').then(({ data }) => setTemplates((data ?? []) as Template[]))
  }, [athleteId])

  const name = q.trim()
  const matchInCatalog = name && exercises ? exactExercise(exercises, name) : undefined
  const words = norm(q).split(/\s+/).filter(Boolean)
  const match = (name: string) => words.every((w) => norm(name).includes(w))
  const recent = history.filter((h) => !isComplex(h) && match(h.name)).slice(0, 5)
  const saved = templates.filter((t) => !isComplex(t) && match(t.name)).slice(0, 5)
  const complexes = name ? [...templates, ...history].filter((s) => isComplex(s) && match(s.name)).slice(0, 5) : []
  const base = name && exercises ? searchExercises(exercises, name).slice(0, 8) : []

  const close = () => { setOpen(false); setQ(''); setError(false) }
  const pick = (s: Parameters<typeof blank>[0]) => { onAdd(s); close() }
  const pickExercise = (e: Exercise) => pick({
    name: e.name, exercise_id: e.id, video_url: e.video_url, result_type: e.default_result_type ?? 'weight_reps',
    planned_sets: e.default_result_type === 'cardio' || e.default_result_type === 'check' ? 1 : 3,
  })
  const addNew = async () => {
    if (!name || busy || !exercises || matchInCatalog) return
    const key = norm(name)
    const id = pending.current.get(key) ?? crypto.randomUUID()
    pending.current.set(key, id)
    setBusy(true)
    setError(false)
    try {
      const exercise = await createCatalogExercise(id, name, 'coach')
      pending.current.delete(key)
      onCatalog(exercise)
      pickExercise(exercise)
    } catch (cause) {
      recordFailure('Редактор тренировки', 'Добавление упражнения', cause)
      setError(true)
    } finally {
      setBusy(false)
    }
  }

  if (!open) return <div className="row add-types">
    <button type="button" className="btn secondary" onClick={() => setOpen(true)}>+ Упражнение</button>
    <button type="button" className="btn secondary" onClick={() => pick({ name: complexName(5), result_type: 'time', planned_sets: 1 })}>+ Комплекс</button>
  </div>

  return (
    <div className="add-item">
      <label>Название упражнения
        <input autoFocus type="search" placeholder="Поиск или новое название" value={q} disabled={busy}
          onKeyDown={(e) => { if (e.key === 'Escape') close() }}
          onChange={(e) => { setQ(e.target.value); setError(false) }} />
      </label>
      <small className="muted">Выберите знакомое упражнение, чтобы продолжить его историю и обновлять рекорды.</small>
      {(name || recent.length > 0 || saved.length > 0) && (
        <fieldset disabled={busy} className="suggest workout-fields">
          {recent.length > 0 && <small className="muted">История этого атлета</small>}
          {recent.map((h, i) => (
            <button key={'h' + i} onClick={() => pick(h)}><b>{h.name}</b> <span className="muted">{h.plan_text.split('\n')[0]}</span></button>
          ))}
          {saved.length > 0 && <small className="muted">Мои шаблоны</small>}
          {saved.map((t) => <button key={t.id} onClick={() => pick(t)}><b>{t.name}</b> <span className="muted">{t.plan_text.split('\n')[0]}</span></button>)}
          {base.length > 0 && <small className="muted">База упражнений</small>}
          {base.map((e) => <button key={e.id} onClick={() => pickExercise(e)}>{e.name}</button>)}
          {!exercises && <small className="muted">Загружаю базу упражнений…</small>}
          {exercises && name && !matchInCatalog && <>
            <button onClick={addNew}>{busy ? 'Добавляю…' : '+ Новое упражнение «' + name + '» в базу и в тренировку'}</button>
            {!isComplex({ name, exercise_id: null }) && <button onClick={() => pick({ name })}>Только в тренировку</button>}
          </>}
          {complexes.length > 0 && <small className="muted">Комплексы из шаблонов и истории · без рекордов</small>}
          {complexes.map((c, i) => <button key={'c' + i} onClick={() => pick(c)}>{c.name} {c.plan_text.split('\n')[0]}</button>)}
        </fieldset>
      )}
      {error && <><p className="error" role="alert">Не удалось добавить упражнение. Проверьте связь и повторите.</p><DiagnosticButton /></>}
      <button type="button" className="link-btn" disabled={busy} onClick={close}>Отмена</button>
    </div>
  )
}
