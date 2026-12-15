import { useState, type FormEvent } from 'react'
import type { Profile } from '../supabase'
import { Logo } from '../App'

const FIELDS: [keyof Profile, string, boolean][] = [
  ['name', 'Имя и фамилия', false],
  ['city', 'Город', false],
  ['timezone', 'Часовой пояс', false],
  ['goals', 'Цели', true],
  ['equipment', 'Оборудование (что есть дома / в зале)', true],
  ['health_limits', 'Ограничения по здоровью', true],
]

/** Анкета атлета (и имя тренера). first — первый вход: спрашиваем только имя. */
export function MyProfile({ profile, onSave, first }: { profile: Profile; onSave: (p: Partial<Profile>) => Promise<void>; first?: boolean }) {
  const [form, setForm] = useState(profile)
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const fields = first ? FIELDS.slice(0, 1) : FIELDS

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setSaved(false)
    if (!form.name.trim()) return setError('Введите имя.')
    setBusy(true)
    setError('')
    const patch = Object.fromEntries(fields.map(([k]) => [k, String(form[k] ?? '').trim()])) as Partial<Profile>
    if (first) patch.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
    try {
      await onSave(patch)
      setSaved(true)
    } catch {
      setError('Сохранение анкеты не подтверждено. Проверьте связь и повторите.')
    } finally { setBusy(false) }
  }

  const body = (
    <form onSubmit={submit} onChange={() => { setSaved(false); setError('') }}>
      {first && <h2>Как вас зовут?</h2>}
      {fields.map(([k, label, multi]) => (
        <label key={k}>{label}
          {multi
            ? <textarea rows={3} disabled={busy} value={String(form[k] ?? '')} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
            : <input required={k === 'name'} disabled={busy} value={String(form[k] ?? '')} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />}
        </label>
      ))}
      {error && <p className="error" role="alert">{error}</p>}
      <button className="btn" disabled={busy}>{busy ? 'Сохраняю…' : first ? 'Продолжить' : saved ? 'Сохранено ✓' : 'Сохранить'}</button>
    </form>
  )

  if (!first) return body
  return (
    <div className="page">
      <header className="top"><Logo /></header>
      <main className="narrow">{body}</main>
    </div>
  )
}
