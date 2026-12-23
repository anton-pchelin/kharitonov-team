import { useState } from 'react'
import { readPersonalTimer, savePersonalTimer } from '../lib/personalTimer'
import { defaultTimer, timerLabel, type TimerCfg } from '../lib/timer'
import type { WorkoutItem } from '../lib/workout'
import { TimerFields } from './TimerFields'
import { Icon } from '../lib/icons'

/** Личная настройка для задания тренера. В план и очередь синхронизации не попадает. */
export function PersonalTimer({ athleteId, item, onOpen }: {
  athleteId: string
  item: WorkoutItem
  onOpen: (cfg: TimerCfg, personal: boolean) => void
}) {
  const [mine, setMine] = useState(() => readPersonalTimer(athleteId, item.id))
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<TimerCfg | null>(null)
  const [error, setError] = useState('')
  const planned = item.timer?.kind ? item.timer : null
  const edit = () => {
    setDraft(mine ?? planned ?? defaultTimer('fortime'))
    setError('')
    setEditing(true)
  }
  const save = (cfg: TimerCfg | null) => {
    try {
      savePersonalTimer(athleteId, item.id, cfg)
      setMine(cfg)
      setEditing(false)
    } catch {
      setError(cfg ? 'Не удалось сохранить таймер. Проверьте свободное место на устройстве.'
        : 'Не удалось удалить таймер. Проверьте доступ к хранилищу устройства.')
    }
  }

  return <div className="personal-timer">
    {editing ? <div className="personal-timer-form own-form" role="group" aria-label="Мой таймер">
      <b>Мой таймер</b>
      <small className="muted">Сохраняется только на этом устройстве. План тренера останется прежним.</small>
      <TimerFields cfg={draft} onChange={(cfg) => { setDraft(cfg); setError('') }} />
      {error && <p className="error" role="alert">{error}</p>}
      <button type="button" className="btn" disabled={!draft} onClick={() => save(draft)}>Сохранить таймер</button>
      <div className="personal-timer-actions row-wrap">
        <button type="button" className="btn small secondary" onClick={() => setEditing(false)}>Отмена</button>
        {mine && <button type="button" className="link-btn danger" onClick={() => save(null)}>Удалить таймер</button>}
      </div>
    </div> : <>
      <div className="personal-timer-actions row-wrap">
        {planned && <button type="button" className="btn small" onClick={() => onOpen(planned, false)}>▶ Таймер</button>}
        {mine && <button type="button" className="btn small" onClick={() => onOpen(mine, true)}>▶ Мой таймер</button>}
        <button type="button" className={mine ? 'link-btn' : 'btn small timer-add'} onClick={edit}>
          {mine ? 'Изменить таймер' : <><Icon name="timer" />Мой таймер</>}
        </button>
      </div>
      {mine && <small className="personal-timer-label muted">{planned && 'Мой таймер · '}{timerLabel(mine)}</small>}
    </>}
  </div>
}
