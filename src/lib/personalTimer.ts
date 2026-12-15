import { createTimer, TIMER_KINDS, type TimerCfg } from './timer'

// Состояние отсчёта хранит Timer. Его ключ не должен совпадать с таймером тренера.
export const personalTimerId = (athleteId: string, itemId: string) => `personal:${athleteId}:${itemId}`
const configKey = (athleteId: string, itemId: string) => `personal-timer:v1:${athleteId}:${itemId}`

export function readPersonalTimer(athleteId: string, itemId: string): TimerCfg | null {
  try {
    const cfg = JSON.parse(localStorage.getItem(configKey(athleteId, itemId)) ?? 'null') as TimerCfg | null
    if (!cfg || !TIMER_KINDS.some(([kind]) => kind === cfg.kind)) return null
    if (cfg.phases != null && (!Array.isArray(cfg.phases) || !cfg.phases.every((p) =>
      (p?.phase === 'work' || p?.phase === 'rest') && Number.isFinite(p.seconds)))) return null
    return cfg
  } catch { return null }
}

/** При ошибке записи форма остаётся открытой и показывает сообщение. */
export function savePersonalTimer(athleteId: string, itemId: string, cfg: TimerCfg | null) {
  const key = configKey(athleteId, itemId)
  const previous = readPersonalTimer(athleteId, itemId)
  if (cfg) localStorage.setItem(key, JSON.stringify(cfg))
  else localStorage.removeItem(key)
  if (!cfg || !previous || createTimer(cfg).signature !== createTimer(previous).signature) {
    localStorage.removeItem('timer:' + personalTimerId(athleteId, itemId))
  }
}
