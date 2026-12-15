import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { personalTimerId, readPersonalTimer, savePersonalTimer } from './personalTimer'

const storage = new Map<string, string>()
const config = { kind: 'tabata', rounds: 4, rest: 15 } as const
const runKey = 'timer:' + personalTimerId('a', 'lift')

beforeEach(() => {
  storage.clear()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  })
})
afterEach(() => { vi.unstubAllGlobals() })

it('личная настройка привязана к атлету и заданию, отсчёт тренера независим', () => {
  storage.set('timer:lift', 'отсчёт тренера')
  savePersonalTimer('a', 'lift', config)
  expect(readPersonalTimer('a', 'lift')).toEqual(config)
  expect(readPersonalTimer('b', 'lift')).toBeNull()
  expect(readPersonalTimer('a', 'run')).toBeNull()
  storage.set(runKey, 'личный отсчёт')
  savePersonalTimer('a', 'lift', null)
  expect(readPersonalTimer('a', 'lift')).toBeNull()
  expect(storage.has(runKey)).toBe(false)
  expect(storage.get('timer:lift')).toBe('отсчёт тренера')
})

it('при сохранении прежних интервалов отсчёт сохраняется, при смене сбрасывается', () => {
  savePersonalTimer('a', 'lift', config)
  storage.set(runKey, 'пауза')
  savePersonalTimer('a', 'lift', { ...config, prepSec: 3 })
  expect(storage.get(runKey)).toBe('пауза')
  savePersonalTimer('a', 'lift', { ...config, prepSec: 5 })
  expect(storage.has(runKey)).toBe(false)
})

it('повреждённые настройки не мешают открыть тренировку', () => {
  for (const raw of ['{', '{"kind":"none"}', '{"kind":"intervals","phases":[null]}']) {
    storage.set('personal-timer:v1:a:lift', raw)
    expect(readPersonalTimer('a', 'lift')).toBeNull()
  }
})

it('при переполнении хранилища остаются предыдущие настройки и отсчёт', () => {
  savePersonalTimer('a', 'lift', config)
  storage.set(runKey, 'пауза')
  localStorage.setItem = () => { throw new Error('Нет места') }
  expect(() => savePersonalTimer('a', 'lift', { kind: 'emom' })).toThrow()
  expect(readPersonalTimer('a', 'lift')).toEqual(config)
  expect(storage.get(runKey)).toBe('пауза')
})
