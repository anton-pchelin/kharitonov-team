import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors } from '@dnd-kit/core'
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { DiagnosticButton, recordFailure } from '../lib/diagnostics'
import { supabase } from '../supabase'
import { Markup } from '../lib/markup'
import { Video } from '../lib/video'
import { fmtNum, fmtTime, parseNum, parseTime } from '../lib/format'
import { MAX_RESULT_ROWS, complexPerRound, complexRounds, complexTimerRounds, isComplex, itemLabels, resultLabel, type ResultType, type Workout, type WorkoutItem } from '../lib/workout'
import { previousSets, type Comment, type PastSet, type SetResult } from '../lib/offline'
import { bestSetMax, exerciseKey, isRecordSet, matchSet, maxFor, pctWeight, type MaxRecord } from '../lib/progress'
import { platesFor } from '../lib/plates'
import { Icon } from '../lib/icons'
import { cardioLines, hrOk } from '../lib/cardio'

export type ViewProps = {
  workout: Workout
  results: SetResult[]
  comments: Comment[]
  history: PastSet[]
  me: string
  names: Record<string, string>
  editable: boolean
  gym?: { bar: number; plates: number[] }
  maxes?: MaxRecord[]  // рекорды вручную; нет — это экран тренера, показываем только «70% от 1ПМ»
  onMax?: (item: WorkoutItem, weight: number) => void
  onSet?: (r: SetResult) => void
  onUnset?: (itemId: string, setNo: number) => void
  onComment?: (itemId: string | null, text: string, id: string) => void | Promise<void>
  onVideo?: (itemId: string, text: string, file: File) => Promise<void>  // атлет прикладывает видео подхода
  extra?: (item: WorkoutItem) => ReactNode  // доп. кнопки задания (видео, таймер — следующие этапы)
  onEdit?: (item: WorkoutItem) => void
  onReorder?: (itemIds: string[]) => void
  itemEditor?: (item: WorkoutItem) => ReactNode
  onDelete?: (item: WorkoutItem | null) => void  // атлет удаляет своё: задание «сам» или (null) свою тренировку
}

type Field = 'weight' | 'reps' | 'time_sec' | 'meters' | 'calories' | 'rounds' | 'hr'
const FIELDS: Record<ResultType, Field[]> = {
  weight_reps: ['weight', 'reps'], reps: ['reps'], weight: ['weight'], time: ['time_sec'],
  meters: ['meters'], calories: ['calories'], rounds: ['rounds'], check: [], cardio: ['time_sec', 'meters', 'hr'],
}
const UNIT: Record<Field, string> = { weight: 'кг', reps: 'повт', time_sec: 'мм:сс', meters: 'м', calories: 'ккал', rounds: 'кругов', hr: 'пульс' }
const HEADING: Record<Field, string> = { weight: 'Вес, кг', reps: 'Повторы', time_sec: 'Время', meters: 'Метры', calories: 'Ккал', rounds: 'Круги', hr: 'Пульс' }
const SHORT_LABEL: Partial<Record<ResultType, string>> = { weight_reps: 'Вес и повторы', weight: 'Вес', cardio: 'Кардио' }
const show = (f: Field, v: number | null | undefined) => (f === 'time_sec' ? fmtTime(v) : fmtNum(v))
function parse(f: Field, text: string) {
  if (f === 'time_sec') {
    const [minutes, seconds] = text.split(':')
    return minutes || seconds ? parseTime(`${minutes || '0'}:${seconds || '0'}`) : null
  }
  const value = parseNum(text)
  return value != null && (f === 'reps' || f === 'rounds' || f === 'hr') ? Math.round(value) : value
}

function fieldError(f: Field, text?: string) {
  if (!text?.trim() || (f === 'time_sec' && text === ':')) return ''
  const n = parse(f, text)
  if (n == null || (f !== 'time_sec' && !/^\d*([.,]\d*)?$/.test(text.trim()))) return 'Проверьте число. Результат не сохранён.'
  if (f === 'weight' && n >= 1000) return 'Вес должен быть меньше 1000 кг.'
  if (f === 'reps' && n >= 10000) return 'Укажите не больше 9999 повторений.'
  if (f === 'hr' && n > 300) return 'Пульс не может превышать 300 уд/мин.'
  if ((f === 'rounds' || f === 'time_sec') && n > 2147483647) return 'Значение слишком велико.'
  return ''
}

/** Сколько заданий сделано: у задания есть хотя бы один отмеченный или заполненный подход. */
export function progress(items: WorkoutItem[], results: SetResult[]) {
  const done = items.filter((i) => results.some((r) => r.item_id === i.id && (r.done || FIELDS[i.result_type].some((f) => r[f] != null)))).length
  const tonnage = results.reduce((s, r) => s + (r.weight ?? 0) * (r.reps ?? 0), 0)
  return { done, total: items.length, tonnage }
}

/** Тренировка глазами атлета («Список») — у атлета с вводом, у тренера только чтение и комментарии. */
export function WorkoutView(p: ViewProps) {
  const items = [...(p.workout.workout_items ?? [])].sort((a, b) => a.position - b.position)
  const plan = items.filter((i) => !i.self)
  const own = items.filter((i) => i.self)
  const labels = itemLabels(plan)
  const workoutComments = p.comments.filter((c) => c.workout_id === p.workout.id && !c.item_id)

  return (
    <article className="workout">
      <div className="row-between">
        <h3>{p.workout.title || 'Тренировка'} {p.workout.self && <span className="tag">сам</span>}</h3>
        {p.workout.self && p.onDelete && (
          <details className="menu">
            <summary aria-label="Меню тренировки">⋯</summary>
            <div className="menu-list"><button onClick={() => p.onDelete!(null)}>Удалить</button></div>
          </details>
        )}
      </div>
      {p.workout.prescription && <Markup text={p.workout.prescription} />}
      {plan.map((it, i) => (
        <ItemView key={it.id} {...p} item={it} label={labels[i]}
          note={it.superset != null && plan[i - 1]?.superset !== it.superset ? it.block_note : ''} />
      ))}
      {own.length > 0 && <div className="divider">моё</div>}
      {p.editable && p.onReorder && own.length > 1
        ? <SortableOwnItems items={own} view={p} onReorder={p.onReorder} />
        : own.map((it, i) => <ItemView key={it.id} {...p} item={it} label={String(i + 1)} note="" />)}
      <Comments {...p} itemId={null} list={workoutComments} />
    </article>
  )
}

function SortableOwnItems({ items, view, onReorder }: {
  items: WorkoutItem[]; view: ViewProps; onReorder: (ids: string[]) => void
}) {
  const ids = items.map((item) => item.id)
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  return <DndContext sensors={sensors} collisionDetection={closestCenter}
    accessibility={{ screenReaderInstructions: { draggable: 'Нажмите пробел, чтобы взять упражнение. Стрелки меняют позицию, пробел сохраняет, Escape отменяет.' }, announcements: {
      onDragStart: () => 'Упражнение взято.',
      onDragOver: ({ over }) => over ? 'Позиция ' + (ids.indexOf(String(over.id)) + 1) : undefined,
      onDragEnd: () => 'Перетаскивание завершено.',
      onDragCancel: () => 'Перетаскивание отменено.',
    } }}
    onDragEnd={({ active, over }) => {
      const from = ids.indexOf(String(active.id))
      const to = ids.indexOf(String(over?.id))
      if (from >= 0 && to >= 0 && from !== to) onReorder(arrayMove(ids, from, to))
    }}>
    <SortableContext items={ids} strategy={verticalListSortingStrategy}>
      {items.map((item, i) => <SortableOwnItem key={item.id} view={view} item={item} label={String(i + 1)} />)}
    </SortableContext>
  </DndContext>
}

function SortableOwnItem({ view, item, label }: { view: ViewProps; item: WorkoutItem; label: string }) {
  const { attributes, listeners, setActivatorNodeRef, setNodeRef, transform, transition, isDragging } = useSortable({ id: item.id })
  return <div ref={setNodeRef} className={isDragging ? 'moving-task' : undefined}
    style={{ transform: CSS.Transform.toString(transform), transition }}>
    <ItemView {...view} item={item} label={label} note="" handle={
      <button type="button" className="handle" ref={setActivatorNodeRef} {...attributes} {...listeners}
        aria-label={'Перетащить «' + item.name + '»'}>⋮⋮</button>
    } />
  </div>
}

function ItemView(p: ViewProps & { item: WorkoutItem; label: string; note: string; handle?: ReactNode }) {
  const { item } = p
  const mine = p.results.filter((r) => r.item_id === item.id)
  const prev = previousSets(p.history, item, p.workout.date)
  const earlier = p.history.filter((h) => h.date < p.workout.date && exerciseKey(h) === exerciseKey(item))
  const sameExercise = new Set((p.workout.workout_items ?? [])
    .filter((i) => i.result_type === 'weight_reps' && exerciseKey(i) === exerciseKey(item)).map((i) => i.id))
  const currentSets = p.results.filter((r) => sameExercise.has(r.item_id))
  const [visibleRows, setVisibleRows] = useState(0)
  const complex = isComplex(item)
  const perRound = complex && complexPerRound(item.result_type)
  const planned = perRound ? complexTimerRounds(item.timer) ?? complexRounds(item.name) ?? item.planned_sets : item.planned_sets
  const rows = Math.min(MAX_RESULT_ROWS, Math.max(planned, ...mine.map((r) => r.set_no), visibleRows, 1))
  const completed = mine.filter((r) => r.done).length
  const max = item.pct != null && p.maxes ? maxFor(item, p.history, p.maxes) : null
  const pctKg = item.pct != null && max ? pctWeight(item.pct, max) : null
  const withPlates = !!p.gym && FIELDS[item.result_type].includes('weight')

  const put = (setNo: number, patch: Partial<SetResult>) => {
    const cur = mine.find((r) => r.set_no === setNo) ?? { item_id: item.id, set_no: setNo, done: false }
    p.onSet?.({ ...cur, ...patch })
  }

  return (
    <section className={'task' + (item.superset != null ? ' superset' : '')}>
      {p.note && <div className="block-label">{p.note}</div>}
      <div className="task-head">
        {p.handle}
        {item.result_type === 'check' ? (
          <button className={'round-check' + (mine[0]?.done ? ' on' : '')} disabled={!p.editable} aria-label="Выполнено" aria-pressed={!!mine[0]?.done}
            onClick={() => put(1, { done: !mine[0]?.done })}><Icon name="check" /></button>
        ) : <b className="item-label">{p.label}</b>}
        <div className="task-title">
          <b className="task-name">{item.name}</b>
          {item.result_type !== 'check' && <div className="task-meta">
            <span>{SHORT_LABEL[item.result_type] ?? resultLabel(item.result_type)}</span>
            <span>{perRound ? 'Раунды' : 'Подходы'} {completed}/{rows}</span>
          </div>}
        </div>
      </div>
      <Markup text={item.plan_text} />
      {item.pct != null && <PctHint pct={item.pct} max={max} pctKg={pctKg} onSave={p.maxes && p.onMax ? (weight) => p.onMax!(item, weight) : undefined} />}
      {item.self && p.editable && (p.onEdit || p.onDelete) && <div className="workout-item-actions">
        {p.onEdit && <button className="link-btn" onClick={() => p.onEdit!(item)} aria-label={'Редактировать «' + item.name + '»'}>Редактировать</button>}
        {p.onDelete && <button className="link-btn" onClick={() => p.onDelete!(item)} aria-label={'Удалить «' + item.name + '»'}>Удалить</button>}
      </div>}
      {item.self && p.editable && p.itemEditor?.(item)}
      <div className="row-wrap task-tools">
        <Video url={item.video_url} />
        {p.extra?.(item)}
      </div>
      {item.result_type !== 'check' && <div className={'result-table result-' + item.result_type + (withPlates ? ' with-plates' : '')}>
        <div className="set-grid set-head" aria-hidden="true">
          <span>№</span>
          {FIELDS[item.result_type].map((f) => <Fragment key={f}>
            {f === 'time_sec' && p.editable
              ? <span className="set-time"><span>Мин</span><span>Сек</span></span>
              : <span>{HEADING[f]}</span>}
            {f === 'weight' && withPlates && <span />}
          </Fragment>)}
          <span>Готово</span>
        </div>
        {Array.from({ length: rows }, (_, k) => {
          const n = k + 1
          const value = mine.find((r) => r.set_no === n)
          const lines = item.result_type === 'cardio' && value ? cardioLines(value, earlier) : []
          return <Fragment key={item.result_type + n}>
            <SetRow n={n} perRound={perRound} type={item.result_type} value={value} hint={prev.find((r) => r.set_no === n)}
              bestMax={item.result_type === 'weight_reps' && !complex
                ? bestSetMax([...earlier, ...currentSets.filter((r) => r.item_id !== item.id || r.set_no !== n)]) : null}
              record={!complex && isRecordSet(value?.weight, value?.reps, earlier)}
              gym={withPlates ? p.gym : undefined} pctKg={pctKg}
              editable={p.editable} onPut={(patch) => put(n, patch)} />
            {lines.map((line, i) => <small key={i} className="cardio-line">{line}</small>)}
          </Fragment>
        })}
      </div>}
      {item.result_type !== 'check' && prev.length > 0 && (
        <small className="past-sets">В прошлый раз — {prev.map((s) => FIELDS[item.result_type].map((f) => show(f, s[f])).filter(Boolean).join(item.result_type === 'cardio' ? ' · ' : ' × ')).join(', ')}</small>
      )}
      <Comments {...p} itemId={item.id} list={p.comments.filter((c) => c.item_id === item.id)}
        add={p.editable && item.result_type !== 'check' && rows < MAX_RESULT_ROWS &&
          <button className="link-btn" aria-label={perRound ? 'Добавить раунд' : 'Добавить подход'}
            onClick={() => setVisibleRows(rows + 1)}><Icon name="plus" />{perRound ? 'Раунд' : 'Подход'}</button>} />
    </section>
  )
}

function PctHint({ pct, max, pctKg, onSave }: {
  pct: number; max: number | null; pctKg: number | null; onSave?: (weight: number) => void
}) {
  const [v, setV] = useState('')
  const weight = parseNum(v)
  const valid = weight != null && weight > 0 && !fieldError('weight', v)
  if (max && pctKg != null) return <div className="pct pct-result">
    <span>{fmtNum(pct)}% от {fmtNum(Math.round(max * 10) / 10)} кг</span><b>≈ {fmtNum(pctKg)} кг</b>
  </div>
  if (!onSave) return <span className="pct">{fmtNum(pct)}% от 1ПМ</span>
  return (
    <form className="pct pct-ask" onSubmit={(e) => { e.preventDefault(); if (valid) onSave(weight) }}>
      <div className="pct-result">
        <span>{fmtNum(pct)}% от максимума</span>
        {valid && <b>≈ {fmtNum(pctWeight(pct, weight))} кг</b>}
      </div>
      <input inputMode="decimal" aria-label="Ваш максимум, кг" placeholder="Максимум, кг" value={v}
        onChange={(e) => setV(e.target.value)} aria-invalid={!!v && !valid} />
      <button className="btn small" disabled={!valid}>Сохранить</button>
      {!!v && !valid && <small role="alert">Укажите вес больше 0 и меньше 1000 кг.</small>}
    </form>
  )
}

function SetRow({ n, perRound, type, value, hint, bestMax, record, editable, onPut, gym, pctKg }: {
  n: number; perRound: boolean; type: ResultType; value?: SetResult; hint?: SetResult; bestMax: number | null; record: boolean; editable: boolean; onPut: (p: Partial<SetResult>) => void
  gym?: ViewProps['gym']; pctKg: number | null
}) {
  const fields = FIELDS[type]
  const [draft, setDraft] = useState<Partial<Record<Field, string>>>({})
  // В уже сохранённом подходе пустое поле — часть результата. Галочка не должна заполнять его заново.
  const [cleared, setCleared] = useState(() => value ? fields.filter((f) => value[f] == null) : [])
  const [calc, setCalc] = useState(false)
  const id = useId()
  const invalid = fields.find((f) => fieldError(f, draft[f]))
  const error = invalid && fieldError(invalid, draft[invalid])
  const rowLabel = `${perRound ? 'раунд' : 'подход'} ${n}`
  const text = (f: Field) => draft[f] ?? show(f, value?.[f])
  // Необычные показатели кардио подсвечиваем, но разрешаем сохранять.
  const bad = (f: Field) => type === 'cardio' && value?.[f] != null && (f === 'hr' ? !hrOk(value.hr) : Number(value[f]) <= 0)
  const typed = (f: 'weight' | 'reps') => (draft[f] !== undefined ? parse(f, draft[f]!) : value?.[f]) ?? null
  const matching = type === 'weight_reps' && (typed('weight') != null || typed('reps') != null)
  const match: Partial<Record<Field, number>> = matching ? matchSet(bestMax, { weight: typed('weight'), reps: typed('reps') }) : {}
  const suggestion = (f: Field) => {
    if (!editable || value?.done || draft[f] !== undefined || cleared.includes(f)) return null
    return matching ? match[f] : hint?.[f]
  }
  const plateWeight = typed('weight') ?? suggestion('weight') ?? (draft.weight === undefined && !cleared.includes('weight') ? pctKg : null)
  const commit = (f: Field) => {
    if (draft[f] === undefined || fieldError(f, draft[f])) return
    const v = parse(f, draft[f]!)
    if (v == null && !cleared.includes(f)) setCleared((prev) => [...prev, f])
    setDraft((d) => ({ ...d, [f]: undefined }))
    if (v !== (value?.[f] ?? null)) onPut({ [f]: v })
  }
  const toggleDone = () => {
    if (value?.done) {
      onPut({ done: false })
      return
    }
    const filled = Object.fromEntries(fields.map((f) => [
      f, draft[f] !== undefined ? parse(f, draft[f]!) : value?.[f] ?? suggestion(f) ?? null,
    ]))
    onPut({ ...filled, done: true })
    setDraft({})
  }
  return (
    <div className={'set-row' + (value?.done ? ' done' : '')}>
      <div className="set-grid">
        <span className="set-no">{record ? <span title="Личный рекорд" aria-label="Личный рекорд" role="img">🏆</span> : n}</span>
        {fields.map((f) => {
          const proposed = suggestion(f)
          const change = (t: string) => setDraft((d) => ({ ...d, [f]: t }))
          if (f === 'time_sec' && editable) return (
            <TimeInput key={f} draft={draft[f]} value={value?.[f]} hint={proposed} rowLabel={rowLabel}
              bad={bad(f)} onChange={change} onCommit={() => commit(f)} />
          )
          return <Fragment key={f}>
            <input inputMode={f === 'reps' || f === 'rounds' || f === 'hr' ? 'numeric' : 'decimal'} className={bad(f) ? 'bad' : undefined}
              disabled={!editable} aria-label={`${UNIT[f]}, ${rowLabel}`} aria-invalid={invalid === f}
              aria-describedby={invalid === f ? id + '-error' : undefined}
              placeholder={proposed != null ? '≈ ' + show(f, proposed) : '—'} value={text(f)}
              onChange={(e) => change(e.currentTarget.value)} onBlur={() => commit(f)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur()
                // Удаление в пустом поле не вызывает событие ввода, но отменяет подсказку.
                if ((e.key === 'Backspace' || e.key === 'Delete') && !e.currentTarget.value && proposed != null) change('')
              }} />
            {f === 'weight' && gym && <button type="button" className="plate-btn" aria-label="Какие блины повесить"
              aria-expanded={calc} aria-controls={calc ? id : undefined} onClick={() => setCalc(!calc)}><Icon name="dumbbell" /></button>}
          </Fragment>
        })}
        <button className={'round-check' + (value?.done ? ' on' : '')} disabled={!editable || !!error} aria-pressed={!!value?.done}
          aria-label={`${perRound ? 'Раунд' : 'Подход'} ${n} выполнен`} onClick={toggleDone}><Icon name="check" /></button>
      </div>
      {error && <small id={id + '-error'} className="error" role="alert">{error}</small>}
      {calc && gym && <div id={id} className="plates" aria-live="polite">
        <Plates weight={invalid === 'weight' ? null : plateWeight} gym={gym} />
      </div>}
    </div>
  )
}

function TimeInput({ draft, value, hint, rowLabel, bad, onChange, onCommit }: {
  draft?: string; value?: number | null; hint?: number | null; rowLabel: string; bad: boolean
  onChange: (value: string) => void; onCommit: () => void
}) {
  const parts = (s?: number | null) => s == null ? ['', ''] : [String(Math.floor(s / 60)), String(s % 60).padStart(2, '0')]
  const values = draft === undefined ? parts(value) : draft.split(':')
  const placeholders = parts(hint)
  return <span className="set-time" role="group" aria-label={`Время, ${rowLabel}`}
    onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) onCommit() }}>
    {['Минуты', 'Секунды'].map((unit, i) => (
      <input key={unit} inputMode="numeric" maxLength={i === 0 ? 7 : 2} className={bad ? 'bad' : undefined}
        aria-label={`${unit}, ${rowLabel}`} value={values[i]} placeholder={placeholders[i] || '—'}
        onChange={(e) => {
          const v = e.target.value
          if (!/^\d*$/.test(v)) return
          if (!v && !Number(values[1 - i])) return onChange(':')
          onChange(i === 0 ? `${v}:${values[1]}` : `${values[0]}:${v}`)
        }} onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          if ((e.key === 'Backspace' || e.key === 'Delete') && !values[0] && !values[1] && hint != null) onChange(':')
        }} />
    ))}
  </span>
}

function Comments(p: ViewProps & { itemId: string | null; list: Comment[]; add?: ReactNode }) {
  const [text, setText] = useState('')
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState('')
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState(false)
  const pendingId = useRef<string | null>(null)
  const canWrite = !!p.onComment
  if (!p.list.length && !canWrite && !p.add) return null
  return (
    <div className="comments">
      {p.list.map((c) => (
        <div key={c.id} className={'comment' + (c.author_id === p.me ? ' mine' : '')}>
          💬 {c.author_id !== p.me && <b>{p.names[c.author_id] ?? ''}: </b>}<span className="pre">{c.text}</span>
          {c.video_path?.startsWith('local:') && <small className="muted"> 🎬 видео отправится, когда появится сеть</small>}
          {c.video_path && !c.video_path.startsWith('local:') && <CommentVideo path={c.video_path} />}
          {c.video_deleted && <small className="muted"> 🎬 видео удалено (старше 30 дней)</small>}
        </div>
      ))}
      {(p.add || (canWrite && !open)) && <div className="comment-actions">
        {p.add}
        {canWrite && !open && <button className="link-btn" onClick={() => setOpen(true)}><Icon name="comment" />{p.itemId ? 'Комментарий' : 'Комментарий к тренировке'}</button>}
      </div>}
      {canWrite && open && (
        <form className="comment-form" onSubmit={async (e) => {
          e.preventDefault()
          if (!text.trim() || sending || busy) return
          const id = pendingId.current ?? crypto.randomUUID()
          pendingId.current = id
          setSending(true)
          try {
            await p.onComment!(p.itemId, text.trim(), id)
            pendingId.current = null
            setFailed(false)
            setText('')
            setOpen(false)
          } catch (cause) {
            recordFailure(p.editable ? 'Тренировки' : location.hash.startsWith('#/plan') ? 'План' : 'Лента', 'Отправка комментария', cause)
            setFailed(true)
          } finally {
            setSending(false)
          }
        }}>
          <textarea rows={2} value={text} autoFocus readOnly={sending || failed} onChange={(e) => setText(e.target.value)} placeholder="Например: резина синяя" />
          <button className="btn small" disabled={sending || !!busy || !text.trim()}>{sending ? 'Отправляю…' : failed ? 'Повторить' : 'Отправить'}</button>
          {failed && <><p className="error" role="alert">Не удалось отправить комментарий.</p><DiagnosticButton /></>}
          {p.onVideo && p.itemId && (
            <label className="btn small secondary">{busy || '🎬 Прикрепить видео'}
              <input type="file" accept="video/*" hidden disabled={!!busy || sending} onChange={async (e) => {
                const f = e.target.files?.[0]
                if (!f) return
                setBusy('Готовлю видео…')
                try {
                  await p.onVideo!(p.itemId!, text.trim(), f)
                  setText('')
                  setOpen(false)
                } catch (err) {
                  alert((err as Error).message)
                } finally {
                  setBusy('')
                }
              }} />
            </label>
          )}
        </form>
      )}
    </div>
  )
}

/** Видео из закрытого хранилища: ссылка на час, плеер открывается в комментарии. */
function CommentVideo({ path }: { path: string }) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    supabase.storage.from('videos').createSignedUrl(path, 3600).then(({ data }) => setUrl(data?.signedUrl ?? ''))
  }, [path])
  return url ? <video className="comment-video" src={url} controls playsInline preload="metadata" /> : <small className="muted"> 🎬 загрузка видео…</small>
}

/** Калькулятор блинов: что повесить на каждую сторону грифа. */
function Plates({ weight, gym }: { weight: number | null; gym: { bar: number; plates: number[] } }) {
  const [bar, setBar] = useState(gym.bar)
  if (!weight || weight >= 1000) return <span>Введите вес штанги в килограммах.</span>
  const r = platesFor(Number(weight), bar, gym.plates)
  return (
    <>
      <div className="plate-bar">
        <span>Гриф</span>
        <div className="segmented">
          {[20, 15, 10].map((b) => <button key={b} type="button" aria-pressed={bar === b} aria-label={`Гриф ${b} кг`}
            className={bar === b ? 'active' : ''} onClick={() => setBar(b)}>{b} кг</button>)}
        </div>
      </div>
      <div className="plate-load">
        <span>{r.perSide.length ? 'На каждую сторону' : 'Только гриф'}</span>
        <b>{r.perSide.length ? r.perSide.map(fmtNum).join(' + ') : fmtNum(bar)} кг</b>
      </div>
      <span>Итого <b>{fmtNum(r.got)} кг</b>{r.diff !== 0 && ` · на ${fmtNum(Math.abs(r.diff))} кг ${r.diff > 0 ? 'меньше' : 'больше'} цели`}</span>
    </>
  )
}
