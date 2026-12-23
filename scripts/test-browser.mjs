import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { chromium, webkit } from 'playwright'
import { build, preview } from 'vite'

const base = 'http://127.0.0.1:4178'
const coach = '00000000-0000-4000-8000-000000000001'
const a = '00000000-0000-4000-8000-000000000002'
const b = '00000000-0000-4000-8000-000000000003'
const monday = '2026-11-23'
const plan = '#/plan/' + a + '/' + monday
const athleteRows = [{ athlete_id: a, profiles: { name: 'Первый атлет' } }, { athlete_id: b, profiles: { name: 'Второй атлет' } }]
const failure = { status: 403, json: { code: '42501', message: 'Тестовая ошибка. Секретный текст.' } }
const mockReply = (endpoint) =>
  endpoint === 'profiles' ? { id: coach, name: 'Тренер', role: 'coach', palette: 'Сталь', theme: 'light' }
    : endpoint === 'my_access' ? null : endpoint === 'coach_athletes' ? athleteRows : []
const workout = (title, athlete = a) => ({
  id: 'w1', name: title, title, athlete_id: athlete, date: monday, completed_at: monday, published: true,
  self: false, prescription: '', workout_items: [], profiles: { name: 'Атлет' },
})
function hold() {
  let release
  const wait = new Promise((resolve) => { release = resolve })
  return { wait, release }
}
let dir, server
before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'trainer-browser-'))
  process.env.VITE_SUPABASE_URL = base + '/mock'
  process.env.VITE_SUPABASE_ANON_KEY = 'test-key'
  process.env.VITE_BUILD_VERSION = 'browser-test'
  await build({ build: { outDir: dir }, logLevel: 'error' })
  server = await preview({
    build: { outDir: dir },
    preview: { host: '127.0.0.1', port: 4178, strictPort: true },
    logLevel: 'error',
    plugins: [{
      name: 'mock-api',
      configurePreviewServer({ middlewares }) {
        // В WebKit запросы под управлением сервис-воркера обходят page.route.
        middlewares.use('/mock', (req, res) => {
          const endpoint = new URL(req.url, base).pathname.replace(/^\/(rest|auth)\/v1\//, '')
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify(mockReply(endpoint)))
        })
      },
    }],
  })
})
after(async () => {
  if (server) await new Promise((resolve) => server.httpServer.close(resolve))
  if (dir) await rm(dir, { recursive: true, force: true })
})

function sessionFor(id) {
  const enc = (data) => Buffer.from(JSON.stringify(data)).toString('base64url')
  const expires_in = 7200
  const expires_at = Math.floor(Date.now() / 1000) + expires_in
  return {
    access_token: enc({ alg: 'HS256', typ: 'JWT' }) + '.' + enc({ sub: id, exp: expires_at }) + '.c2ln',
    refresh_token: 'local-refresh', expires_at, expires_in, token_type: 'bearer',
    user: { id, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {} },
  }
}

async function visit(browser, hash, respond = () => undefined, athleteView = false,
  { serviceWorkers = 'block', session = sessionFor(coach) } = {}) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers })
  page.setDefaultTimeout(5000)
  await page.addInitScript(({ session, athleteView }) => {
    if (athleteView) localStorage.setItem('viewAs', 'athlete')
    if (session) localStorage.setItem('sb-127-auth-token', JSON.stringify(session))
  }, { session, athleteView })
  await page.route('**/mock/**', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const endpoint = url.pathname.replace(/^\/mock\/(rest|auth)\/v1\//, '')
    const result = await respond(endpoint, url, req)
    if (result?.abort) return route.abort().catch(() => {})
    const json = result?.json ?? mockReply(endpoint)
    await route.fulfill({ status: result?.status ?? 200, json }).catch(() => {})
  })
  await page.goto(base + '/' + hash)
  return page
}

async function openEditor(page) {
  await page.getByRole('button', { name: /Добавить тренировку/ }).first().click()
  await page.getByRole('button', { name: 'Пустая тренировка' }).click()
}

// Настоящие формы атлета, отдельная тренировочная сессия и запись только в память теста.
async function athleteWorkout(browser, entries, history = []) {
  const date = new Date().toLocaleDateString('sv-SE')
  const items = entries.map(({ result, ...item }, position) => ({
    id: 'item-' + position, position, exercise_id: null, planned_sets: 1, plan_text: '', name: 'Задание ' + position,
    self: false, video_url: null, superset: null, block_note: '', ...item,
  }))
  const saved = new Map()
  const records = []
  for (const [i, { result }] of entries.entries()) {
    if (result) saved.set(items[i].id + ':1', { item_id: items[i].id, set_no: 1, done: false, ...result })
  }
  const page = await visit(browser, '#/today/' + date, (endpoint, _, req) => {
    if (endpoint === 'profiles') return { json: { id: a, name: 'Атлет', role: 'athlete', palette: 'Классика мягкая', theme: 'light', bar: 20 } }
    if (endpoint === 'rpc/my_access') return { json: { coach_id: coach, until: null } }
    if (endpoint === 'workouts') return { json: [{ ...workout('Силовая'), completed_at: null, date, workout_items: items }] }
    if (endpoint === 'records') {
      if (req.method() === 'POST') records.push(req.postDataJSON())
      return { json: records }
    }
    if (endpoint === 'set_results') {
      if (req.method() === 'POST') {
        const row = req.postDataJSON()
        saved.set(row.item_id + ':' + row.set_no, row)
        return { status: 201 }
      }
      return { json: [...history, ...[...saved.values()].map((row) => ({ ...row,
        workout_items: { ...items.find((it) => it.id === row.item_id), workouts: { date } },
      }))] }
    }
  }, false, { session: sessionFor(a) })
  return { page, saved, records }
}

async function erase(field) {
  await field.press('End')
  await field.press('Backspace')
  assert.equal(await field.inputValue(), '')
}

async function checkWorkoutLayout(page, width) {
  await page.setViewportSize({ width, height: 844 })
  const issues = await page.locator('.task').evaluateAll((cards) => {
    const issues = []
    for (const card of cards) {
      const bounds = card.getBoundingClientRect()
      if (bounds.right > innerWidth || card.scrollWidth > card.clientWidth + 1) issues.push('карточка за краем')
      for (const grid of card.querySelectorAll('.set-grid, .pct-ask')) {
        if (grid.scrollWidth > grid.clientWidth + 2) issues.push(`переполнение ${grid.className} на ${grid.scrollWidth - grid.clientWidth} пикселей`)
        const controls = [...grid.querySelectorAll('input, button')].map((el) => el.getBoundingClientRect())
        for (const [i, box] of controls.entries()) {
          if (box.left < bounds.left || box.right > bounds.right || box.width < 32) issues.push('ширина поля')
          if (i && (Math.abs(box.top - controls[0].top) > 2 || box.left < controls[i - 1].right)) issues.push('перенос или наложение')
        }
      }
    }
    return issues
  })
  assert.deepEqual(issues, [], 'Вёрстка на ширине ' + width + ' пикселей')
}

for (const [name, engine] of Object.entries({ chromium, webkit })) {
  test(name, { timeout: 80_000 }, async (suite) => {
    const browser = await engine.launch()
    try {
      for (const signedIn of [true, false]) {
        await suite.test('приглашение открывает тренировки ' + (signedIn ? 'при активной сессии' : 'после входа через Telegram'), async () => {
          const token = '00000000-0000-4000-8000-000000000004'
          const accepted = []
          const page = await visit(browser, '#/invite/' + token, (endpoint, _, req) => {
            if (endpoint === '/mock/functions/v1/telegram') {
              const { action, code } = req.postDataJSON()
              if (action === 'start') return { json: { bot: 'test_bot', code: 'local-code' } }
              if (action === 'check' && code === 'local-code') return { json: { status: 'ok', token_hash: 'local-hash' } }
            }
            if (endpoint === 'verify') return { json: sessionFor(a) }
            if (endpoint === 'rpc/accept_invite') {
              accepted.push(req.postDataJSON().p_token)
              return { json: 'ok' }
            }
            if (endpoint === 'profiles') return { json: { ...mockReply('profiles'), id: a, role: 'athlete', name: 'Атлет' } }
            if (endpoint === 'rpc/my_access') return { json: { coach_id: coach, until: null } }
            if (endpoint === 'rpc/my_coach_id') return { json: coach }
          }, false, { session: signedIn ? sessionFor(a) : null })
          try {
            if (!signedIn) {
              await page.evaluate(() => { window.open = () => null })
              await page.getByRole('button', { name: 'Войти через Telegram' }).click()
            }
            await page.getByText('Отдых — тренировок на этот день нет.').waitFor()
            assert.equal(new URL(page.url()).hash, '#/')
            assert.deepEqual(accepted, [token])
            assert.equal(await page.evaluate(() => localStorage.getItem('inviteToken')), null)
            assert.deepEqual(await page.pageErrors(), [])
            await page.reload()
            await page.getByText('Отдых — тренировок на этот день нет.').waitFor()
            assert.deepEqual(accepted, [token])
          } finally { await page.context().close() }
        })
      }

      await suite.test('ошибка профиля и повтор без входа', async () => {
        let profiles = 0
        const page = await visit(browser, '#/feed', (endpoint) => endpoint === 'profiles' && ++profiles === 1 ? failure : undefined)
        try {
          await page.getByText('Не удалось загрузить профиль', { exact: true }).waitFor()
          await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
            configurable: true, value: { writeText: (text) => { window.copiedDiagnostic = text } },
          }))
          await page.getByRole('button', { name: 'Скопировать сведения о сбое' }).click()
          const report = await page.evaluate(() => window.copiedDiagnostic)
          assert.match(report, /browser-test/)
          assert.match(report, /42501/)
          assert.doesNotMatch(report, /Секретный текст/)
          await page.getByRole('button', { name: 'Повторить', exact: true }).click()
          await page.getByRole('button', { name: 'Все события' }).waitFor()
          assert.equal(profiles, 2)
        } finally { await page.context().close() }
      })

      await suite.test('программа после ошибки открывается повторной загрузкой', async () => {
        let loads = 0
        const page = await visit(browser, '#/programs/test-program', (endpoint) => {
          if (endpoint !== 'programs') return
          return ++loads === 1 ? failure : { json: { id: 'test-program', name: 'Тестовая программа', weeks: 1 } }
        })
        try {
          await page.getByText('Не удалось загрузить программу', { exact: true }).waitFor()
          await page.getByRole('button', { name: 'Повторить', exact: true }).click()
          await page.getByRole('heading', { name: 'Тестовая программа' }).waitFor()
          assert.equal(loads, 2)
        } finally { await page.context().close() }
      })

      await suite.test('поздние ответы недели не меняют карточки нового выбора', async () => {
        const requested = hold()
        const delayed = hold()
        const initialResponse = hold()
        const page = await visit(browser, plan, async (endpoint, url) => {
          if (endpoint !== 'workouts') return
          const athlete = url.searchParams.get('athlete_id')
          const date = url.searchParams.get('date')
          if (athlete === 'eq.' + a) {
            requested.release()
            await delayed.wait
            initialResponse.release()
            return { json: [workout('Прежний план')] }
          }
          const w = workout('План выбранной недели', b)
          w.date = date.slice(4)
          return { json: [w] }
        })
        try {
          await requested.wait
          await page.getByLabel('Атлет', { exact: true }).selectOption(b)
          await page.getByRole('button', { name: 'Следующая неделя' }).click()
          await page.getByText('План выбранной недели', { exact: true }).waitFor()
          delayed.release()
          await initialResponse.wait
          assert.equal(await page.getByLabel('Атлет', { exact: true }).inputValue(), b)
          assert.equal(await page.getByText('Прежний план').count(), 0)
        } finally { delayed.release(); await page.context().close() }
      })

      await suite.test('черновик восстанавливается, а повтор обновляет ту же тренировку', async () => {
        const saves = []
        const page = await visit(browser, plan, (endpoint, _, req) => {
          if (endpoint === 'rpc/save_workout') {
            saves.push(req.postDataJSON())
            return saves.length === 1 ? { abort: true } : { json: saves[0].w.id }
          }
        })
        try {
          await openEditor(page)
          await page.getByPlaceholder('Название тренировки').fill('Вернуть после перезапуска')
          await page.getByRole('button', { name: '+ Комплекс', exact: true }).click()
          await page.waitForFunction(() => {
            const rect = document.querySelector('.editor .plan-text')?.getBoundingClientRect()
            return rect && rect.top >= 0 && rect.top < window.innerHeight
          })
          await page.getByLabel('Описание задания').fill('Текст комплекса')
          const complexTitle = page.getByRole('textbox', { name: 'Название комплекса' })
          await complexTitle.fill('Утренний комплекс')
          await page.getByRole('button', { name: 'Больше раундов' }).click()
          await page.reload()
          await openEditor(page)
          await page.getByRole('button', { name: 'Восстановить', exact: true }).click()
          assert.equal(await page.getByLabel('Описание задания').inputValue(), 'Текст комплекса')
          assert.equal(await complexTitle.inputValue(), 'Утренний комплекс')
          await page.getByLabel('Результат комплекса').selectOption('reps')
          await page.getByLabel('Таймер', { exact: true }).selectOption('tabata')
          await page.getByLabel('Раундов', { exact: true }).fill('6')
          await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
          await page.getByRole('alert').filter({ hasText: 'Не сохранилось' }).waitFor()
          await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
          await page.getByPlaceholder('Название тренировки').waitFor({ state: 'detached' })
          assert.equal(saves.length, 2)
          assert.ok(saves[0].w.id)
          assert.deepEqual(saves[0], saves[1])
          assert.equal(saves[1].w.title, 'Вернуть после перезапуска')
          assert.equal(saves[1].items[0].name, 'Комплекс · 6 раундов · Утренний комплекс')
          assert.equal(saves[1].items[0].result_type, 'reps')
          await openEditor(page)
          assert.equal(await page.getByRole('button', { name: 'Восстановить', exact: true }).count(), 0)
        } finally { await page.context().close() }
      })

      await suite.test('при отсутствии ответа редактор возвращает кнопку сохранения и сохраняет комплекс', async () => {
        const response = hold()
        const requested = hold()
        const page = await visit(browser, plan, async (endpoint) => {
          if (endpoint === 'rpc/save_workout') {
            requested.release()
            await response.wait
            return { json: 'saved' }
          }
        })
        try {
          await page.clock.install()
          await openEditor(page)
          await page.getByRole('button', { name: '+ Комплекс', exact: true }).click()
          await page.getByLabel('Описание задания').fill('Данные остаются в редакторе')
          await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
          await requested.wait
          assert.equal(await page.getByRole('button', { name: 'Сохраняю…' }).isDisabled(), true)
          await page.clock.fastForward(20_100)
          await page.getByRole('alert').filter({ hasText: '20 секунд' }).waitFor()
          assert.equal(await page.getByRole('button', { name: 'Сохранить', exact: true }).isEnabled(), true)
          assert.equal(await page.getByLabel('Описание задания').inputValue(), 'Данные остаются в редакторе')
        } finally { response.release(); await page.context().close() }
      })

      await suite.test('новое упражнение защищено от двойного нажатия и потери ответа', async () => {
        const writes = []
        const arrived = hold()
        const release = hold()
        const page = await visit(browser, plan, async (endpoint, _, req) => {
          if (endpoint !== 'exercises' || req.method() !== 'POST') return
          writes.push(req.postDataJSON())
          if (writes.length === 1) {
            arrived.release()
            await release.wait
            return { abort: true }
          }
          return { status: 201, json: null }
        })
        try {
          await openEditor(page)
          await page.getByRole('button', { name: '+ Упражнение', exact: true }).click()
          await page.getByRole('searchbox', { name: 'Название упражнения' }).fill('Тестовый присед')
          await page.getByRole('button', { name: /Новое упражнение/ }).click()
          await arrived.wait
          assert.equal(await page.getByRole('button', { name: 'Добавляю…', exact: true }).isDisabled(), true)
          release.release()
          await page.getByText('Не удалось добавить упражнение.', { exact: false }).waitFor()
          await page.getByRole('button', { name: /Новое упражнение/ }).click()
          await page.getByLabel('Описание задания').waitFor()
          assert.equal(writes.length, 2)
          assert.deepEqual(writes[0], writes[1])
        } finally { release.release(); await page.context().close() }
      })

      await suite.test('тренер дожидается базы и не меняет связь упражнения с уже записанным подходом', async () => {
        const delay = hold()
        const bench = { id: 'press', name: 'Жим лёжа', aliases: [], source: 'base' }
        const squat = { id: 'squat', name: 'Присед', aliases: [], source: 'base' }
        const item = { id: 'p', exercise_id: bench.id, name: bench.name, result_type: 'weight_reps', planned_sets: 3,
          position: 0, self: false, block_note: '', plan_text: '', superset: null, pct: 80 }
        const planned = { ...workout('Силовая'), completed_at: null, workout_items: [item] }
        let recorded = false
        let sent
        const page = await visit(browser, plan, async (endpoint, _, req) => {
          if (endpoint === 'workouts') return { json: [planned] }
          if (endpoint === 'exercises') { await delay.wait; return { json: [bench, squat] } }
          if (endpoint === 'set_results' && recorded) return { json: [{ item_id: item.id, set_no: 1, weight: 70, reps: 4, done: true }] }
          if (endpoint === 'rpc/save_workout') { sent = req.postDataJSON(); return { json: planned.id } }
        })
        try {
          const edit = () => page.getByRole('button', { name: /Силовая/ }).first().click()
          await edit()
          await page.getByRole('button', { name: '+ Упражнение' }).click()
          await page.getByRole('searchbox').fill('Жим лёжа')
          await page.getByText('Загружаю базу упражнений…').waitFor()
          assert.equal(await page.getByRole('button', { name: /Новое упражнение/ }).count(), 0)
          const save = page.getByRole('button', { name: 'Сохранить', exact: true })
          assert.equal(await save.isDisabled(), true)
          delay.release()
          await page.getByRole('button', { name: bench.name, exact: true }).waitFor()
          await page.getByRole('button', { name: 'Отмена', exact: true }).click()
          const name = page.getByRole('textbox', { name: 'Название упражнения' })
          const type = page.getByLabel('Тип результата')
          await name.fill('Присед')
          await type.selectOption('time')
          recorded = true
          await page.reload()
          await edit()
          await page.getByRole('button', { name: 'Восстановить', exact: true }).click()
          assert.equal(await name.inputValue(), 'Жим лёжа')
          assert.equal(await type.isDisabled(), true)
          await save.click()
          await save.waitFor({ state: 'detached' })
          assert.equal(sent.items[0].exercise_id, bench.id)
          assert.equal(sent.items[0].result_type, 'weight_reps')
        } finally { delay.release(); await page.context().close() }
      })

      await suite.test('тренер назначает упражнения из базы, по названию и из истории, атлет видит свои рекорды', async () => {
        const date = new Date().toLocaleDateString('sv-SE')
        const bench = { id: 'bench', name: 'Жим лёжа', aliases: [], source: 'base', video_url: null }
        const last = { name: 'Шаги на тумбу', exercise_id: null, plan_text: 'С гантелями', result_type: 'reps',
          planned_sets: 2, self: true, workouts: { athlete_id: a, date: monday } }
        const catalog = [bench]
        const results = new Map()
        let session
        const page = await visit(browser, plan, (endpoint, _, req) => {
          if (endpoint === 'exercises') {
            if (req.method() === 'POST') catalog.push({ ...req.postDataJSON(), aliases: [] })
            return { json: catalog }
          }
          if (endpoint === 'workout_items') return { json: [last] }
          if (endpoint === 'rpc/save_workout') {
            session = req.postDataJSON()
            return { json: session.w.id }
          }
        })
        try {
          await openEditor(page)
          const search = async (text) => {
            await page.getByRole('button', { name: '+ Упражнение', exact: true }).click()
            await page.getByRole('searchbox', { name: 'Название упражнения' }).fill(text)
          }
          await search('жим  лежа')
          await page.getByRole('button', { name: bench.name, exact: true }).click()
          await page.getByLabel('% от 1ПМ').pressSequentially('72,5')
          await page.getByLabel('% от 1ПМ').blur()
          assert.equal(await page.getByLabel('% от 1ПМ').inputValue(), '72,5')
          await search('Шаги')
          await page.getByRole('button', { name: /Шаги на тумбу/ }).click()
          await search('Стойка у стены')
          await page.getByRole('button', { name: 'Только в тренировку' }).click()
          await page.getByLabel('Тип результата').nth(2).selectOption('time')
          await search('Специальный присед')
          await page.getByRole('button', { name: /Новое упражнение/ }).click()
          await page.getByLabel('Тип результата').nth(3).selectOption('weight')
          await page.getByRole('button', { name: '+ Комплекс', exact: true }).click()
          await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
          await page.getByPlaceholder('Название тренировки').waitFor({ state: 'detached' })
          assert.equal(catalog.length, 2)
          assert.equal(catalog[1].source, 'coach')
          assert.deepEqual(session.items.map((i) => i.exercise_id), ['bench', null, null, catalog[1].id, null])
          assert.deepEqual(session.items.map((i) => i.result_type), ['weight_reps', 'reps', 'time', 'weight', 'time'])
          assert.equal(session.items[0].pct, 72.5)
          assert.equal(session.items[1].planned_sets, 2)
          await openEditor(page)
          await search('специальный присед')
          await page.getByRole('button', { name: catalog[1].name, exact: true }).waitFor()
          assert.equal(await page.getByRole('button', { name: /Новое упражнение/ }).count(), 0)
        } finally { await page.context().close() }

        const athlete = await visit(browser, '#/today/' + date, (endpoint, url, req) => {
          if (endpoint === 'rpc/my_access') return { json: { coach_id: b, until: null } }
          if (endpoint === 'workouts') return { json: [{ ...session.w, date, self: false, workout_items: session.items }] }
          if (endpoint === 'exercises') return { json: url.searchParams.has('lower_is_better') ? [] : catalog }
          if (endpoint === 'set_results') {
            if (req.method() === 'POST') {
              const row = req.postDataJSON()
              results.set(row.item_id, row)
              return { status: 201 }
            }
            return { json: [...results.values()].map((row) => ({ ...row,
              workout_items: { ...session.items.find((i) => i.id === row.item_id), workouts: { date } },
            })) }
          }
        }, true)
        try {
          const card = (name) => athlete.locator('.task').filter({ hasText: name })
          const record = async (name, label, value) => {
            const field = card(name).getByLabel(label + ', подход 1', { exact: true })
            await field.fill(value)
            const sent = athlete.waitForResponse((r) => r.url().includes('/set_results') && r.request().method() === 'POST')
            await field.press('Enter')
            await sent
            await athlete.getByText('✓ отправлено', { exact: true }).waitFor()
          }
          await record('Шаги на тумбу', 'повт', '16')
          await record('Стойка у стены', 'Секунды', '42')
          await record('Специальный присед', 'кг', '84,5')
          await record('Комплекс', 'Секунды', '25')
          await athlete.getByRole('link', { name: 'Прогресс', exact: true }).click()
          await athlete.reload()
          await athlete.getByRole('button', { name: 'Рекорды', exact: true }).click()
          for (const [name, value] of [['Шаги на тумбу', '16 повт'], ['Стойка у стены', '0:42'], ['Специальный присед', '84,5 кг']]) {
            await athlete.locator('.card').filter({ hasText: name }).getByText(value, { exact: false }).waitFor()
          }
          assert.equal(await athlete.locator('.card').filter({ hasText: 'Комплекс' }).count(), 0)
        } finally { await athlete.context().close() }
      })

      await suite.test('из плана можно повторить отправку комментария без повторного ввода', async () => {
        const writes = []
        const page = await visit(browser, plan + '/w1', (endpoint, _, req) => {
          if (endpoint === 'workouts') return { json: [workout('Тренировка из плана')] }
          if (endpoint === 'comments' && req.method() === 'POST') {
            writes.push(req.postDataJSON())
            return writes.length === 1 ? failure : { status: 201, json: null }
          }
        })
        try {
          await page.getByRole('button', { name: /Комментарий к тренировке/ }).click()
          const field = page.getByPlaceholder('Например: резина синяя')
          await field.fill('Комментарий из плана')
          await page.getByRole('button', { name: 'Отправить', exact: true }).click()
          await page.getByText('Не удалось отправить комментарий.', { exact: true }).waitFor()
          assert.equal(await field.inputValue(), 'Комментарий из плана')
          await page.getByRole('button', { name: 'Повторить', exact: true }).click()
          await field.waitFor({ state: 'detached' })
          assert.equal(writes.length, 2)
          assert.deepEqual(writes[0], writes[1])
        } finally { await page.context().close() }
      })

      await suite.test('из своей тренировки можно пополнить базу, изменить и удалить задание', async () => {
        const currentDate = new Date().toLocaleDateString('sv-SE')
        const workouts = []
        const items = []
        const writes = []
        const page = await visit(browser, '#/today/' + currentDate, (endpoint, url, req) => {
          const id = url.searchParams.get('id')?.slice(3)
          const method = req.method()
          if (endpoint === 'rpc/my_access') return { json: { coach_id: b, until: null } }
          if (endpoint === 'exercises' && method === 'POST') {
            writes.push(req.postDataJSON())
            return { status: 201 }
          }
          if (endpoint === 'workouts') {
            if (method === 'POST') { workouts.push(req.postDataJSON()); return { status: 201 } }
            return { json: workouts.map((w) => ({ ...w, workout_items: items.filter((i) => i.workout_id === w.id) })) }
          }
          if (endpoint === 'workout_items') {
            if (method === 'POST') { items.push(req.postDataJSON()); return { status: 201 } }
            const i = items.findIndex((item) => item.id === id)
            if (method === 'PATCH') {
              items[i] = { ...items[i], ...req.postDataJSON() }
              return { json: [{ id }] }
            }
            if (method === 'DELETE') {
              assert.ok(i >= 0)
              items.splice(i, 1)
              return { json: [] }
            }
          }
        }, true)
        try {
          page.on('dialog', (dialog) => dialog.accept())
          await page.getByRole('button', { name: '+ своя тренировка' }).click()
          await page.getByPlaceholder('Например: Бег 5 км, 28:30').fill('Самостоятельная тренировка')
          await page.getByRole('button', { name: '+ моё упражнение' }).click()
          assert.equal(await page.getByRole('button', { name: 'Добавить тренировку' }).isDisabled(), true)
          await page.getByRole('searchbox', { name: 'Название упражнения' }).fill('Присед из тренировки')
          await page.getByRole('button', { name: 'В базу и в тренировку' }).click()
          await page.getByRole('button', { name: 'Редактировать', exact: true }).waitFor()
          assert.equal(writes.length, 1)
          assert.equal(writes[0].source, 'coach')
          const saved = page.waitForResponse((r) => r.url().includes('/workout_items') && r.request().method() === 'POST')
          await page.getByRole('button', { name: 'Добавить тренировку' }).click()
          await saved
          assert.equal(items[0].exercise_id, writes[0].id)
          const itemId = items[0].id
          await page.getByRole('button', { name: 'Редактировать «Присед из тренировки»' }).click()
          await page.getByLabel('Описание задания').fill('Изменённое описание')
          await page.getByLabel('Таймер', { exact: true }).selectOption('emom')
          await page.getByLabel('Интервал · минуты').fill('6')
          await page.getByLabel('Раундов').fill('5')
          const edited = page.waitForResponse((r) => r.url().includes('/workout_items') && r.request().method() === 'PATCH')
          await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
          await edited
          assert.equal(items[0].id, itemId)
          assert.deepEqual(items[0].timer, { kind: 'emom', intervalSec: 360, rounds: 5 })
          await page.getByText('Изменённое описание', { exact: true }).waitFor()
          const deleted = page.waitForResponse((r) => r.url().includes('/workout_items') && r.request().method() === 'DELETE')
          await page.getByRole('button', { name: 'Удалить «Присед из тренировки»' }).click()
          await deleted
          assert.equal(items.length, 0)
          await page.getByRole('heading', { name: /Самостоятельная тренировка/ }).waitFor()
        } finally { await page.context().close() }
      })

      await suite.test('ранее записанные упражнения и комплексы редактируются прямо в карточке', async () => {
        const date = new Date().toLocaleDateString('sv-SE')
        const catalogId = 'catalog-lift'
        const lift = { id: 'lift', position: 0, exercise_id: catalogId, name: 'Жим', result_type: 'weight_reps', planned_sets: 1,
          plan_text: '', video_url: null, superset: null, block_note: '', self: true }
        const complex = { ...lift, id: 'complex', position: 1, exercise_id: null, name: 'Комплекс · 3 раунда', result_type: 'check', plan_text: 'Старое описание' }
        const items = [lift, complex]
        const saved = []
        const page = await visit(browser, '#/today/' + date, (endpoint, url, req) => {
          if (endpoint === 'rpc/my_access') return { json: { coach_id: b, until: null } }
          if (endpoint === 'workouts') return { json: [{ ...workout('Готовая тренировка', coach), self: true, date, workout_items: items }] }
          if (endpoint === 'set_results') return { json: items.map((i) => ({
            item_id: i.id, set_no: 1, weight: i.id === 'lift' ? 50 : null, reps: i.id === 'lift' ? 5 : null, done: true,
            workout_items: { name: i.name, exercise_id: i.exercise_id, workouts: { date } },
          })) }
          if (endpoint === 'workout_items' && req.method() === 'PATCH') {
            const id = url.searchParams.get('id')?.slice(3)
            const patch = req.postDataJSON()
            saved.push({ id, ...patch })
            Object.assign(items.find((i) => i.id === id), patch)
            return { json: [{ id }] }
          }
        }, true)
        try {
          const liftEdit = page.getByRole('button', { name: 'Редактировать «Жим»' })
          const liftCard = page.locator('.task').filter({ has: liftEdit })
          await liftEdit.click()
          assert.equal(await liftCard.getByLabel('Тип результата').isDisabled(), true)
          await liftCard.getByLabel('Название упражнения').fill('Жим лёжа')
          const liftSaved = page.waitForResponse((r) => r.url().includes('id=eq.lift') && r.request().method() === 'PATCH')
          await liftCard.getByRole('button', { name: 'Сохранить' }).click()
          await liftSaved
          assert.equal(saved[0].name, 'Жим лёжа')
          assert.equal(saved[0].exercise_id, catalogId)
          assert.equal(saved[0].result_type, 'weight_reps')
          assert.equal(await page.getByLabel('кг, подход 1', { exact: true }).inputValue(), '50')
          const complexEdit = page.getByRole('button', { name: 'Редактировать «Комплекс · 3 раунда»' })
          const complexCard = page.locator('.task').filter({ has: complexEdit })
          await complexEdit.click()
          await complexCard.getByRole('textbox', { name: 'Название комплекса' }).fill('Вечерний комплекс')
          await complexCard.getByLabel('Описание задания').fill('Новое описание')
          const complexSaved = page.waitForResponse((r) => r.url().includes('id=eq.complex') && r.request().method() === 'PATCH')
          await complexCard.getByRole('button', { name: 'Сохранить' }).click()
          await complexSaved
          assert.equal(saved[1].name, 'Комплекс · 3 раунда · Вечерний комплекс')
          assert.equal(saved[1].result_type, 'check')
          assert.equal(saved[1].plan_text, 'Новое описание')
          await page.getByText('Новое описание', { exact: true }).waitFor()
          await page.getByRole('button', { name: 'Редактировать «Комплекс · 3 раунда · Вечерний комплекс»' }).click()
          assert.equal(await page.getByRole('textbox', { name: 'Название комплекса' }).inputValue(), 'Вечерний комплекс')
        } finally { await page.context().close() }
      })

      await suite.test('перетаскивание переносит третье своё упражнение на четвёртое место и сохраняет порядок', async () => {
        const date = new Date().toLocaleDateString('sv-SE')
        const names = ['Первое', 'Второе', 'Третье', 'Четвёртое']
        const items = ['Задание тренера', ...names].map((name, i) => ({
          id: 'task-' + i, position: i === 0 ? 1 : 999 + i, name, self: i > 0,
          exercise_id: null, result_type: i === 3 ? 'weight_reps' : 'check', planned_sets: 1,
          plan_text: '', video_url: null, superset: null, block_note: '',
        }))
        let sent
        const page = await visit(browser, '#/today/' + date, (endpoint, _, req) => {
          if (endpoint === 'rpc/my_access') return { json: { coach_id: b, until: null } }
          if (endpoint === 'workouts') return { json: [{ ...workout('Порядок упражнений', coach), date, workout_items: items }] }
          if (endpoint === 'set_results') return { json: [{
            item_id: 'task-3', set_no: 1, weight: 65, reps: 6, done: true,
            workout_items: { name: 'Третье', exercise_id: null, workouts: { date } },
          }] }
          if (endpoint === 'rpc/reorder_own_workout_items') {
            sent = req.postDataJSON()
            sent.p_items.forEach((id, i) => { items.find((item) => item.id === id).position = 1000 + i })
            return { json: null }
          }
        }, true)
        try {
          const third = page.getByRole('button', { name: 'Перетащить «Третье»' })
          const fourth = page.getByRole('button', { name: 'Перетащить «Четвёртое»' })
          const fromCard = page.locator('.task').filter({ has: third })
          const toCard = page.locator('.task').filter({ has: fourth })
          await third.evaluate((node) => node.scrollIntoView({ block: 'center' }))
          const from = await third.boundingBox()
          const source = await fromCard.boundingBox()
          const target = await toCard.boundingBox()
          const x = from.x + from.width / 2
          const y = from.y + from.height / 2
          const distance = target.y + target.height / 2 - (source.y + source.height / 2)
          await page.mouse.move(x, y)
          await page.mouse.down()
          await page.mouse.move(x, y + 10)
          await page.locator('.moving-task').waitFor()
          await page.mouse.move(x, y + distance, { steps: 18 })
          await page.getByText('Позиция 4', { exact: true }).waitFor({ state: 'attached' })
          await Promise.all([
            page.waitForResponse((r) => r.url().endsWith('/rpc/reorder_own_workout_items')),
            page.mouse.up(),
          ])
          assert.deepEqual(sent, { p_workout: 'w1', p_items: ['task-1', 'task-2', 'task-4', 'task-3'] })
          await page.reload()
          await third.waitFor()
          assert.deepEqual(await page.locator('.task-name').allTextContents(), ['Задание тренера', 'Первое', 'Второе', 'Четвёртое', 'Третье'])
          assert.equal(await page.locator('.task').filter({ has: third }).getByLabel('кг, подход 1').inputValue(), '65')
        } finally { await page.context().close() }
      })

      await suite.test('точное название жима использует существующую запись каталога', async () => {
        const date = new Date().toLocaleDateString('sv-SE')
        const bench = { id: 'bench-press', name: 'Жим штанги лёжа', aliases: [] }
        const variants = Array.from({ length: 7 }, (_, i) => ({ ...bench, id: 'variant-' + i, name: bench.name + ' вариант ' + i }))
        const writes = []
        const page = await visit(browser, '#/today/' + date, (endpoint, _, req) => {
          if (endpoint === 'rpc/my_access') return { json: { coach_id: b, until: null } }
          if (endpoint === 'workouts') return { json: [{ ...workout('Жим', coach), date }] }
          if (endpoint === 'exercises') {
            assert.equal(req.method(), 'GET')
            return { json: [...variants, bench] }
          }
          if (endpoint === 'workout_items' && req.method() === 'POST') { writes.push(req.postDataJSON()); return { status: 201 } }
        }, true)
        try {
          await page.getByRole('button', { name: '+ моё упражнение' }).click()
          await page.getByRole('searchbox', { name: 'Название упражнения' }).fill('жим штанги лежа')
          await page.getByRole('button', { name: bench.name, exact: true }).waitFor()
          assert.equal(await page.locator('.suggest button').first().textContent(), bench.name)
          assert.equal(await page.getByRole('button', { name: 'В базу и в тренировку' }).count(), 0)
          const saved = page.waitForResponse((r) => r.url().includes('/workout_items') && r.request().method() === 'POST')
          await page.getByRole('button', { name: 'Добавить', exact: true }).click()
          await saved
          assert.equal(writes[0].exercise_id, bench.id)
        } finally { await page.context().close() }
      })

      await suite.test('комплекс сохраняет отдельные повторы по раундам и время в минутах и секундах', async () => {
        const date = new Date().toLocaleDateString('sv-SE')
        const complex = { id: 'tabata', position: 0, exercise_id: null, name: 'Комплекс · 5 раундов', result_type: 'time', planned_sets: 1,
          plan_text: 'Приседания', video_url: null, superset: null, block_note: '', self: true }
        const timed = { ...complex, id: 'timed', position: 1, name: 'Бег', self: false }
        const results = new Map()
        const page = await visit(browser, '#/today/' + date, (endpoint, _, req) => {
          if (endpoint === 'rpc/my_access') return { json: { coach_id: b, until: null } }
          if (endpoint === 'workouts') return { json: [{ ...workout('Интервалы', coach), date, workout_items: [complex, timed] }] }
          if (endpoint === 'workout_items' && req.method() === 'PATCH') {
            Object.assign(complex, req.postDataJSON())
            return { json: [{ id: complex.id }] }
          }
          if (endpoint === 'set_results') {
            if (req.method() === 'POST') {
              const row = req.postDataJSON()
              results.set(`${row.item_id}:${row.set_no}`, row)
              return { status: 201 }
            }
            return { json: [...results.values()].map((row) => ({ ...row,
              workout_items: { name: row.item_id === complex.id ? complex.name : timed.name, exercise_id: null, workouts: { date } },
            })) }
          }
        }, true)
        try {
          await page.clock.install()
          await page.getByRole('button', { name: 'Редактировать «Комплекс · 5 раундов»' }).click()
          const type = page.getByLabel('Тип результата')
          await type.selectOption('rounds')
          await type.selectOption('reps')
          await page.getByLabel('Таймер', { exact: true }).selectOption('tabata')
          await page.getByLabel('Раундов', { exact: true }).fill('3')
          const blocks = page.getByLabel('Блоков', { exact: true })
          assert.equal(await blocks.inputValue(), '1')
          await blocks.press('End')
          await blocks.press('Backspace')
          assert.equal(await blocks.inputValue(), '')
          await blocks.press('4')
          await blocks.blur()
          assert.equal(await blocks.inputValue(), '4')
          await blocks.fill('2')
          await page.getByLabel('Работа · секунды').fill('1')
          await page.getByLabel('Отдых · секунды', { exact: true }).fill('0')
          await page.getByLabel('Отдых между блоками · минуты').fill('0')
          await page.getByLabel('Подготовка · секунды').fill('0')
          const saved = page.waitForResponse((r) => r.url().includes('/workout_items') && r.request().method() === 'PATCH')
          await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
          await saved
          assert.equal(complex.result_type, 'reps')
          assert.equal(complex.name, 'Комплекс · 6 раундов')
          await page.getByLabel('повт, раунд 6', { exact: true }).waitFor()
          assert.equal(await page.getByLabel('повт, раунд 7', { exact: true }).count(), 0)
          await page.getByRole('button', { name: '▶ Таймер' }).click()
          await page.getByRole('button', { name: '▶ Старт' }).click()
          await page.clock.fastForward(6500)
          await page.getByRole('button', { name: 'К результатам' }).click()
          assert.equal(results.size, 0)
          for (const [round, reps] of [[1, 13], [6, 9]]) {
            const field = page.getByLabel(`повт, раунд ${round}`, { exact: true })
            await field.fill(String(reps))
            const posted = page.waitForResponse((r) => r.url().includes('/set_results') && r.request().method() === 'POST')
            await field.press('Enter')
            await posted
            await page.getByText('✓ отправлено', { exact: true }).waitFor()
          }
          const minutes = page.getByLabel('Минуты, подход 1', { exact: true })
          const seconds = page.getByLabel('Секунды, подход 1', { exact: true })
          await minutes.fill('2')
          await seconds.fill('35')
          assert.equal(results.size, 2)
          const posted = page.waitForResponse((r) => r.url().includes('/set_results') && r.request().method() === 'POST')
          await seconds.press('Enter')
          await posted
          assert.equal(results.get('tabata:1').reps, 13)
          assert.equal(results.get('tabata:6').reps, 9)
          assert.equal(results.get('timed:1').time_sec, 155)
          await page.reload()
          await page.waitForFunction(() => document.querySelector('[aria-label="повт, раунд 6"]')?.value === '9')
          assert.equal(await minutes.inputValue(), '2')
          assert.equal(await seconds.inputValue(), '35')
        } finally { await page.context().close() }
      })

      await suite.test('отказ сервера не стирает подход, повтор сохраняет результат и снятие галочки не придумывает повторы', async () => {
        const date = new Date().toLocaleDateString('sv-SE')
        const item = { id: 'deadlift', name: 'Становая тяга', position: 0, exercise_id: 'lift', result_type: 'weight_reps',
          planned_sets: 2, plan_text: '', self: false, video_url: null, superset: null, block_note: '' }
        const saved = new Map([[1, { item_id: item.id, set_no: 1, weight: 100, reps: 5, done: true }],
          [2, { item_id: item.id, set_no: 2, weight: 90, reps: null, done: true }]])
        const writes = []
        const page = await visit(browser, '#/today/' + date, (endpoint, _, req) => {
          if (endpoint === 'rpc/my_access') return { json: { coach_id: b, until: null } }
          if (endpoint === 'workouts') return { json: [{ ...workout('Тяга', coach), date, workout_items: [item] }] }
          if (endpoint === 'set_results') {
            if (req.method() === 'POST') {
              const row = req.postDataJSON()
              writes.push(row)
              if (writes.length === 1 || writes.length === 4 || (writes.length >= 5 && writes.length <= 7)) return failure
              saved.set(row.set_no, row)
              return { status: 201 }
            }
            return { json: [...saved.values()].map((row) => ({ ...row, workout_items: { ...item, workouts: { date } } })) }
          }
        }, true)
        try {
          const weight = page.getByLabel('кг, подход 2', { exact: true })
          await weight.fill('100..')
          await weight.press('Enter')
          await page.getByText(/Проверьте число/).waitFor()
          assert.equal(writes.length, 0)
          await weight.fill('92,5')
          await weight.press('Enter')
          const retry = page.getByRole('button', { name: 'Повторить отправку' })
          await retry.waitFor()
          await page.reload()
          await retry.waitFor()
          assert.equal(await weight.inputValue(), '92,5')
          assert.equal(await page.getByText('✓ отправлено', { exact: true }).count(), 0)
          await retry.click()
          await page.getByText('✓ отправлено', { exact: true }).waitFor()
          assert.equal(saved.get(2).weight, 92.5)
          const sent = page.waitForResponse((r) => r.url().includes('/set_results') && r.request().method() === 'POST')
          await page.getByRole('button', { name: 'Подход 2 выполнен', exact: true }).click()
          await sent
          assert.equal(saved.get(2).done, false)
          assert.equal(saved.get(2).reps, null)
          await page.getByText('✓ отправлено', { exact: true }).waitFor()
          await weight.fill('96')
          await weight.press('Enter')
          await retry.waitFor()
          // Пока пользователь решал, повторить ли отправку, на другом устройстве сохранили новый результат.
          saved.set(2, { ...saved.get(2), weight: 99 })
          await retry.click()
          await retry.waitFor({ state: 'detached' })
          assert.equal(await weight.inputValue(), '99')
          assert.equal(writes.length, 4)
          await page.getByRole('alert').filter({ hasText: '96 кг' }).waitFor()
          page.once('dialog', (dialog) => dialog.accept())
          await page.getByRole('button', { name: 'Убрать местную копию' }).click()
          await page.getByText('✓ отправлено', { exact: true }).waitFor()
          assert.equal(await weight.inputValue(), '99')
          await page.context().setOffline(true)
          await weight.fill('85')
          await weight.press('Enter')
          const reps = page.getByLabel('повт, подход 2', { exact: true })
          await reps.fill('6')
          await reps.press('Enter')
          await page.getByRole('button', { name: 'Подход 2 выполнен', exact: true }).click()
          await page.context().setOffline(false)
          await retry.waitFor()
          assert.equal(await weight.inputValue(), '85')
          assert.equal(await reps.inputValue(), '6')
          await retry.click()
          await page.getByText('✓ отправлено', { exact: true }).waitFor()
          assert.equal(saved.get(2).weight, 85)
          assert.equal(saved.get(2).reps, 6)
          assert.equal(saved.get(2).done, true)
        } finally { await page.context().close() }
      })

      await suite.test('подбор блинов включается в настройках, раскрывается под подходом и не сдвигает галочку', async () => {
        const { page, records, saved } = await athleteWorkout(browser, [
          { result_type: 'weight_reps', planned_sets: 3, pct: 80, name: 'Тяга с остановкой выше колена + взятие на грудь + присед со штангой на груди',
            plan_text: 'Первый подход разминочный.\nОтдыхайте между подходами и запишите рабочий вес.' },
          { result_type: 'weight' }, { result_type: 'cardio' }, { result_type: 'check' },
        ])
        try {
          const card = page.locator('.task').first()
          const plates = page.getByRole('button', { name: 'Какие блины повесить' })
          const toggle = page.getByRole('checkbox', { name: 'Подбор блинов' })
          const maximum = card.getByLabel('Ваш максимум, кг')
          await maximum.waitFor()
          assert.equal(await plates.count(), 0)
          await maximum.fill('1')
          await erase(maximum)
          assert.equal(records.length, 0)
          await page.getByRole('link', { name: 'Настройки' }).click()
          assert.equal(await toggle.isChecked(), false)
          await toggle.check()
          await page.reload()
          assert.equal(await toggle.isChecked(), true)
          await page.getByRole('link', { name: 'Тренировки' }).click()
          await plates.first().waitFor()
          assert.equal(await plates.count(), 4)
          const first = card.locator('.set-row').first()
          const geometry = () => first.locator('.set-grid > *').evaluateAll((els) => els.map((el) => {
            const r = el.getBoundingClientRect()
            return [r.x, Math.round(r.y + scrollY), r.width, r.height]
          }))
          for (const width of [320, 360, 375, 393, 430, 768, 1280]) {
            await checkWorkoutLayout(page, width)
            const title = await card.locator('.task-name').boundingBox()
            const meta = await card.locator('.task-meta').boundingBox()
            assert.ok(title.width > (await card.boundingBox()).width * .7 && meta.y >= title.y + title.height - 1)
            await first.evaluate((el) => el.scrollIntoView({ block: 'center' }))
            const before = await geometry()
            await plates.first().click()
            await first.getByText(/Введите вес штанги/).waitFor()
            assert.deepEqual(await geometry(), before)
            await plates.first().click()
            assert.deepEqual(await geometry(), before)
          }
          await checkWorkoutLayout(page, 320)
          await maximum.fill('100')
          await card.getByRole('button', { name: 'Сохранить' }).click()
          await card.getByText('80% от 100 кг').waitFor()
          await page.getByText('✓ отправлено', { exact: true }).waitFor()
          assert.equal(records[0].weight, 100)
          const weight = first.getByLabel('кг, подход 1')
          await weight.fill('82,5')
          await plates.first().click()
          await first.getByText('25 + 5 + 1,25 кг').waitFor()
          await first.getByRole('button', { name: 'Гриф 15 кг' }).click()
          await first.getByText('25 + 5 + 2,5 + 1,25 кг').waitFor()
          await checkWorkoutLayout(page, 320)
          await weight.fill('1000000000')
          await first.getByRole('alert').waitFor()
          assert.equal(await first.getByLabel('Подход 1 выполнен').isDisabled(), true)
          await weight.fill('82,5')
          await first.getByLabel('повт, подход 1').fill('3')
          await first.getByLabel('Подход 1 выполнен').click()
          await page.getByText('✓ отправлено', { exact: true }).waitFor()
          assert.equal(saved.get('item-0:1').weight, 82.5)
          assert.equal(saved.get('item-0:1').reps, 3)
          assert.equal(saved.get('item-0:1').done, true)
          await page.getByRole('link', { name: 'Настройки' }).click()
          await toggle.uncheck()
          await page.getByRole('link', { name: 'Тренировки' }).click()
          await page.reload()
          await weight.waitFor()
          assert.equal(await plates.count(), 0)
          assert.equal(await weight.inputValue(), '82,5')
          await checkWorkoutLayout(page, 320)
        } finally { await page.context().close() }
      })

      await suite.test('атлет стирает последнюю цифру, галочка и перезагрузка не возвращают старые результаты', async () => {
        const entries = [
          ['weight_reps', 'повт', 'reps', { weight: 85 }], ['weight', 'кг', 'weight'], ['reps', 'повт', 'reps'],
          ['meters', 'м', 'meters'], ['calories', 'ккал', 'calories'], ['rounds', 'кругов', 'rounds'],
          ['time', 'Секунды', 'time_sec'], ['cardio', 'пульс', 'hr', { meters: 500, time_sec: 60 }],
        ]
        const { page, saved } = await athleteWorkout(browser,
          entries.map(([result_type, , f, other]) => ({ result_type, planned_sets: 2, result: { [f]: 1, ...other } })),
          entries.flatMap(([, , f, other], i) => [1, 2].map((set_no) => ({ item_id: 'past-' + i, set_no, [f]: 1, ...other, done: true,
            workout_items: { name: 'Задание ' + i, exercise_id: null, workouts: { date: '2025-01-01' } } }))))
        try {
          const task = (i) => page.locator('.task').nth(i)
          const field = (i, label) => task(i).getByLabel(label + ', подход 1', { exact: true })
          for (const [i, [, label, f, other]] of entries.entries()) {
            const input = field(i, label)
            if (f === 'time_sec') await input.fill('1')
            await erase(input)
            await task(i).getByLabel('Подход 1 выполнен').click()
            await page.getByText('✓ отправлено', { exact: true }).waitFor()
            const row = saved.get('item-' + i + ':1')
            assert.equal(row[f], null, f)
            assert.equal(row.done, true)
            for (const [k, v] of Object.entries(other ?? {})) assert.equal(row[k], v)
          }
          await erase(field(7, 'Минуты'))
          await field(7, 'Минуты').press('Enter')
          await page.getByText('✓ отправлено', { exact: true }).waitFor()
          assert.equal(saved.get('item-7:1').time_sec, null)
          assert.equal(saved.get('item-7:1').meters, 500)
          const suggested = task(2).getByLabel('повт, подход 2')
          assert.equal(await suggested.getAttribute('placeholder'), '≈ 1')
          await suggested.press('Backspace')
          await task(2).getByLabel('Подход 2 выполнен').click()
          await page.getByText('✓ отправлено', { exact: true }).waitFor()
          assert.equal(saved.get('item-2:2').reps, null)
          await page.reload()
          for (const [i, [, label]] of entries.entries()) {
            assert.equal(await field(i, label).inputValue(), '')
            assert.equal(await field(i, label).getAttribute('placeholder'), '—')
          }
          const check = task(0).getByLabel('Подход 1 выполнен')
          await check.click()
          await check.click()
          await page.getByText('✓ отправлено', { exact: true }).waitFor()
          assert.equal(saved.get('item-0:1').reps, null)
          assert.equal(saved.get('item-0:1').weight, 85)
        } finally { await page.context().close() }
      })

      await suite.test('подходы, раунды, рекорды и замеры позволяют стереть единицу и набрать новое число', async () => {
        const { page } = await athleteWorkout(browser, [{ result_type: 'check' }])
        try {
          for (const complex of [false, true]) {
            await page.getByRole('button', { name: complex ? '+ комплекс' : '+ моё упражнение', exact: true }).click()
            await page.getByLabel(complex ? 'Описание задания' : 'Название упражнения', { exact: true }).fill('Подъём')
            const field = page.getByLabel(complex ? 'Раундов' : 'Подходов', { exact: true })
            const add = page.getByRole('button', { name: complex ? 'Добавить' : 'Только в тренировку', exact: true })
            await field.fill('1')
            await erase(field)
            await field.blur()
            assert.equal(await field.inputValue(), '')
            assert.equal(await add.isDisabled(), true)
            await field.fill(complex ? '101' : '51')
            assert.equal(await add.isDisabled(), true)
            await field.fill('12')
            assert.equal(await field.inputValue(), '12')
            assert.equal(await add.isEnabled(), true)
            await page.getByRole('button', { name: 'Отмена', exact: true }).click()
          }
          await page.getByRole('button', { name: 'Свободный таймер' }).click()
          const timer = page.getByLabel('Таймер', { exact: true })
          await timer.selectOption('tabata')
          for (const label of ['Раундов', 'Блоков', 'Работа · секунды', 'Отдых · секунды', 'Подготовка · секунды']) {
            const field = page.getByLabel(label, { exact: true })
            await field.fill('1')
            await erase(field)
            await field.fill('12')
            assert.equal(await field.inputValue(), '12')
          }
          await page.getByRole('button', { name: 'Отмена', exact: true }).click()
          await page.getByRole('link', { name: 'Прогресс', exact: true }).click()
          await page.setViewportSize({ width: 320, height: 700 })
          for (const name of ['Рекорды', 'Замеры']) {
            await page.getByRole('button', { name, exact: true }).click()
            assert.ok((await page.getByLabel('Дата', { exact: true }).boundingBox()).width >= 170)
            for (const label of name === 'Рекорды' ? ['Вес, кг', 'Повторы'] : ['Значение, кг']) {
              const field = page.getByLabel(label, { exact: true })
              await field.fill('1')
              await erase(field)
              await field.fill('12')
              assert.equal(await field.inputValue(), '12')
            }
          }
        } finally { await page.context().close() }
      })

      await suite.test('свой таймер на плане тренера не меняет задание, раунды и первый результат', async () => {
        const date = new Date().toLocaleDateString('sv-SE')
        const hold = { id: 'hold', name: 'Планка', position: 0, exercise_id: 'static', result_type: 'time',
          planned_sets: 3, plan_text: 'На локтях', self: false, video_url: null, superset: null, block_note: '' }
        const circuit = { ...hold, id: 'circuit', name: 'Комплекс · 3 раунда', position: 1, exercise_id: null,
          planned_sets: 1, result_type: 'reps', timer: { kind: 'tabata', rounds: 3 } }
        const saved = [{ item_id: hold.id, set_no: 1, time_sec: 40, done: true }]
        const writes = []
        const page = await visit(browser, '#/today/' + date, (endpoint, _, req) => {
          if (endpoint === 'rpc/my_access') return { json: { coach_id: b, until: null } }
          if (endpoint === 'workouts') return { json: [{ ...workout('Интервалы', coach), date, workout_items: [hold, circuit] }] }
          if (req.method() !== 'GET' && ['workout_items', 'rpc/save_workout'].includes(endpoint)) writes.push(endpoint)
          if (endpoint === 'set_results') {
            if (req.method() === 'POST') { saved.push(req.postDataJSON()); return { status: 201 } }
            return { json: saved.map((row) => ({ ...row, workout_items: { ...hold, workouts: { date } } })) }
          }
        }, true)
        try {
          await page.clock.install()
          const card = (title) => page.locator('.task').filter({ hasText: title })
          const click = (where, name) => where.getByRole('button', { name, exact: true }).click()
          const dialog = page.getByRole('dialog')
          const plank = card(hold.name)
          const rounds = card(circuit.name)
          await click(plank, 'Мой таймер')
          await page.context().setOffline(true)
          await plank.getByLabel('Подготовка · секунды').fill('0')
          await click(plank, 'Сохранить таймер')
          await click(plank, '▶ Мой таймер')
          await click(dialog, '▶ Старт')
          await page.clock.fastForward(5000)
          await click(dialog, 'Пауза')
          await page.context().setOffline(false)
          await page.reload()
          await click(plank, '▶ Мой таймер')
          await click(dialog, 'Продолжить')
          await page.clock.fastForward(2000)
          await click(dialog, 'Финиш')
          const target = dialog.getByLabel('Куда записать результат')
          assert.equal(await target.inputValue(), '2')
          assert.equal(await target.locator('option[value="1"]').count(), 0)
          await target.selectOption('3')
          const sent = page.waitForResponse((r) => r.url().includes('/set_results') && r.request().method() === 'POST')
          await click(dialog, 'Записать в задание')
          await sent
          assert.equal(saved[1].item_id, hold.id)
          assert.equal(saved[1].set_no, 3)
          assert.ok(saved[1].time_sec >= 7 && saved[1].time_sec < 12)
          assert.equal(await plank.getByLabel('Секунды, подход 1').inputValue(), '40')
          await click(rounds, 'Мой таймер')
          await rounds.getByLabel('Раундов', { exact: true }).fill('2')
          await rounds.getByLabel('Работа · секунды').fill('1')
          await rounds.getByLabel('Отдых · секунды', { exact: true }).fill('0')
          await rounds.getByLabel('Подготовка · секунды').fill('0')
          await click(rounds, 'Сохранить таймер')
          await page.reload()
          await click(rounds, '▶ Мой таймер')
          await click(dialog, '▶ Старт')
          await page.clock.fastForward(2500)
          await click(dialog, 'К результатам')
          assert.equal(await rounds.locator('.set-row').count(), 3)
          await click(rounds, 'Изменить таймер')
          await click(rounds, 'Удалить таймер')
          await page.reload()
          await click(rounds, '▶ Таймер')
          await dialog.getByText(/Табата 20\/10 × 3/).waitFor()
          await click(dialog, 'Закрыть таймер')
          assert.equal(await rounds.getByRole('button', { name: '▶ Мой таймер' }).count(), 0)
          assert.equal(await plank.getByRole('button', { name: '▶ Мой таймер' }).count(), 1)
          await click(plank, '▶ Мой таймер')
          await click(dialog, '▶ Старт')
          await page.clock.fastForward(2500)
          await click(dialog, 'Финиш')
          await click(dialog, 'Закрыть таймер')
          hold.exercise_id = 'run'
          hold.name = 'Бег'
          await page.reload()
          await click(card('Бег'), '▶ Мой таймер')
          await dialog.getByRole('button', { name: '▶ Старт' }).waitFor()
          assert.equal(saved.length, 2)
          assert.deepEqual(writes, [])
        } finally { await page.context().close() }
      })

      await suite.test('свободный таймер удерживает экран во время работы и снимает удержание на паузе', async () => {
        const currentDate = new Date().toLocaleDateString('sv-SE')
        const page = await visit(browser, '#/today/' + currentDate, (endpoint) =>
          endpoint === 'rpc/my_access' ? { json: { coach_id: b, until: null } } : undefined, true)
        try {
          await page.clock.install()
          await page.evaluate(() => {
            const locks = window.testScreenLocks = []
            Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: {
              async request(type) {
                const lock = Object.assign(new EventTarget(), { type, released: false, async release() {
                  this.released = true
                  this.dispatchEvent(new Event('release'))
                } })
                locks.push(lock)
                return lock
              },
            } })
          })
          await page.getByRole('button', { name: 'Свободный таймер', exact: true }).click()
          await page.getByLabel('Подготовка · секунды').fill('0')
          await page.getByRole('button', { name: 'Открыть таймер' }).click()
          const timer = page.getByRole('dialog')
          assert.equal(await page.evaluate(() => window.testScreenLocks.length), 0)
          await timer.getByRole('button', { name: '▶ Старт' }).click()
          await page.waitForFunction(() => window.testScreenLocks[0]?.type === 'screen')
          await page.evaluate(async () => {
            await window.testScreenLocks[0].release()
            document.dispatchEvent(new Event('visibilitychange'))
          })
          await page.waitForFunction(() => window.testScreenLocks.length === 2)
          await page.clock.fastForward(2000)
          await timer.getByRole('button', { name: 'Пауза', exact: true }).click()
          await page.waitForFunction(() => window.testScreenLocks[1]?.released)
          const readout = timer.locator('.timer-big')
          const paused = await readout.textContent()
          await page.clock.fastForward(3000)
          assert.equal(await readout.textContent(), paused)
          await timer.getByRole('button', { name: 'Продолжить', exact: true }).click()
          await page.waitForFunction(() => window.testScreenLocks.length === 3)
          await page.clock.fastForward(2000)
          await page.waitForFunction((previous) => document.querySelector('.timer-big')?.textContent !== previous, paused)
          await timer.getByRole('button', { name: 'Финиш', exact: true }).click()
          await page.waitForFunction(() => window.testScreenLocks[2]?.released)
          await timer.getByRole('button', { name: 'Готово', exact: true }).click()
          await timer.waitFor({ state: 'detached' })
        } finally { await page.context().close() }
      })

      await suite.test('анкета подтверждает только запись на сервере и сохраняет поля для повтора', async () => {
        const writes = []
        const page = await visit(browser, '#/profile', (endpoint, _, req) => {
          if (endpoint === 'rpc/my_access') return { json: { coach_id: b, until: null } }
          if (endpoint === 'profiles' && req.method() === 'PATCH') {
            writes.push(req.postDataJSON())
            if (writes.length === 1) return failure
            return { json: writes.length === 2 ? [] : { id: coach } }
          }
        }, true)
        try {
          const city = page.getByLabel('Город')
          await city.fill('Проверка анкеты')
          const save = page.getByRole('button', { name: 'Сохранить', exact: true })
          for (let n = 0; n < 2; n++) {
            await save.click()
            await page.getByRole('alert').filter({ hasText: /Сохранение анкеты не подтверждено/ }).waitFor()
            assert.equal(await city.inputValue(), 'Проверка анкеты')
            assert.equal(await page.getByText('Сохранено ✓', { exact: true }).count(), 0)
          }
          await save.click()
          await page.getByText('Сохранено ✓', { exact: true }).waitFor()
          assert.equal(writes.length, 3)
          assert.deepEqual(writes[0], writes[2])
        } finally { await page.context().close() }
      })

      await suite.test('новый вопрос после просмотра возвращает тренировку в очередь тренера', async () => {
        const reviewed_at = '2026-11-23T09:00:00Z'
        const days = ['До просмотра', 'После просмотра', 'Ответ тренера'].map((title, i) => ({
          ...workout(title), id: 'day' + i, reviewed_at,
        }))
        let reviewed
        const page = await visit(browser, '#/feed', (endpoint, _, req) => {
          if (endpoint === 'workouts' && req.method() === 'PATCH') {
            reviewed = req.postDataJSON().reviewed_at
            days[1].reviewed_at = reviewed
            return { status: 201 }
          }
          if (endpoint === 'workouts') return { json: days }
          if (endpoint === 'comments') return { json: [...days.map((w, i) => ({
            id: 'note' + i, workout_id: w.id, item_id: null, author_id: i === 2 ? coach : a,
            created_at: i === 0 ? '2026-11-23T11:00:00+03:00' : '2026-11-23T13:00:00+03:00', text: 'Уточнение',
          })), ...(reviewed ? [{ id: 'later', workout_id: 'day1', item_id: null, author_id: a,
            created_at: '2026-11-23T13:00:01+03:00', text: 'Ещё один вопрос' }] : [])] }
        })
        try {
          await page.getByRole('button', { name: 'Ждут ответа · 1' }).click()
          await page.getByRole('button', { name: /После просмотра/ }).waitFor()
          assert.equal(await page.locator('.feed-card').count(), 1)
          await page.getByRole('button', { name: /После просмотра/ }).click()
          await page.getByRole('button', { name: 'Просмотрено', exact: true }).click()
          await page.getByText('Ещё один вопрос', { exact: false }).waitFor()
          assert.equal(reviewed, '2026-11-23T13:00:00+03:00')
        } finally { await page.context().close() }
      })

      await suite.test('лента доступна без проверки рекорда, комментарий повторяется с прежним ID', async () => {
        const records = hold()
        const requested = hold()
        const writes = []
        const page = await visit(browser, '#/feed', async (endpoint, _, req) => {
          if (endpoint === 'workouts') return req.method() === 'PATCH' ? { json: null } : { json: [workout('Карточка для комментария')] }
          if (endpoint === 'rpc/workout_records') { requested.release(); await records.wait; return { json: [] } }
          if (endpoint === 'comments' && req.method() === 'POST') {
            writes.push(req.postDataJSON())
            return writes.length === 1 ? { abort: true } : { status: 201, json: null }
          }
        })
        try {
          await requested.wait
          await page.getByRole('button', { name: /Карточка для комментария/ }).click()
          await page.getByRole('button', { name: /Комментарий к тренировке/ }).click()
          const field = page.getByPlaceholder('Например: резина синяя')
          await field.fill('Сохранить этот ответ')
          await page.getByRole('button', { name: 'Отправить', exact: true }).click()
          await page.getByText('Не удалось отправить комментарий.', { exact: true }).waitFor()
          assert.equal(await field.inputValue(), 'Сохранить этот ответ')
          await page.getByRole('button', { name: 'Повторить', exact: true }).click()
          await field.waitFor({ state: 'detached' })
          assert.equal(writes.length, 2)
          assert.deepEqual(writes[0], writes[1])
          records.release()
        } finally { records.release(); await page.context().close() }
      })
    } finally { await browser.close() }
  })
}

test('установленная версия предлагает обновление и восстанавливает черновик', { timeout: 60_000 }, async () => {
  const browsers = []
  try {
    const pages = []
    for (const engine of [chromium, webkit]) {
      const browser = await engine.launch()
      browsers.push(browser)
      const page = await visit(browser, plan, undefined, false, { serviceWorkers: 'allow' })
      pages.push(page)
      await openEditor(page)
      await page.getByPlaceholder('Название тренировки').fill('Черновик перед обновлением')
      await page.waitForFunction(() => !!navigator.serviceWorker.controller, undefined, { timeout: 15_000 })
    }

    process.env.VITE_BUILD_VERSION = 'browser-test-next'
    await build({ build: { outDir: dir, emptyOutDir: false }, logLevel: 'error' })

    for (const page of pages) {
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
      const update = page.getByRole('button', { name: 'Обновить приложение' })
      await update.waitFor({ timeout: 15_000 })
      assert.equal(await page.getByPlaceholder('Название тренировки').inputValue(), 'Черновик перед обновлением')
      await Promise.all([page.waitForEvent('domcontentloaded'), update.click()])
      await openEditor(page)
      await page.getByRole('button', { name: 'Восстановить' }).click()
      assert.equal(await page.getByPlaceholder('Название тренировки').inputValue(), 'Черновик перед обновлением')
      await page.locator('.tabs').getByRole('link', { name: 'Настройки' }).click()
      await page.getByText('Версия browser-test-next', { exact: true }).waitFor()
    }
  } finally {
    await Promise.all(browsers.map((browser) => browser.close()))
  }
})

test('подсказка веса и повторов берёт лучший 1ПМ из всей истории упражнения', { timeout: 45_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const day = (offset) => {
      const d = new Date()
      d.setDate(d.getDate() + offset)
      return d.toLocaleDateString('sv-SE')
    }
    const date = day(0)
    const lift = { id: 'lift', position: 0, exercise_id: 'lift-catalog', name: 'Жим', result_type: 'weight_reps', planned_sets: 3,
      plan_text: '', video_url: null, superset: null, block_note: '', self: true }
    const set = (id, set_no, weight, reps, date, other = false) => ({
      item_id: id, set_no, weight, reps, done: true,
      workout_items: { name: other ? 'Другое упражнение' : lift.name, exercise_id: other ? 'other' : lift.exercise_id, workouts: { date } },
    })
    let lastPageRead = false
    const saved = new Map()
    const firstPage = [set('last', 2, 90, 3, day(-1)), set('single', 1, 110, 1, day(-2)),
      ...Array.from({ length: 498 }, (_, i) => set('other-' + i, 1, 250, 5, day(-3), true))]
    const page = await visit(browser, '#/today/' + date, (endpoint, url, req) => {
      if (endpoint === 'rpc/my_access') return { json: { coach_id: b, until: null } }
      if (endpoint === 'workouts') return { json: [{ ...workout('Силовая', coach), self: true, date, workout_items: [lift] }] }
      if (endpoint === 'set_results') {
        if (req.method() === 'POST') {
          const r = req.postDataJSON()
          saved.set(r.set_no, { ...set(r.item_id, r.set_no, r.weight, r.reps, date), done: r.done })
          return { status: 201 }
        }
        if (url.searchParams.get('offset') === '500') {
          lastPageRead = true
          return { json: [set('strongest', 1, 100, 5, day(-10)), ...saved.values()] }
        }
        return { json: firstPage }
      }
    }, true)
    try {
      const reps = (n) => page.getByRole('textbox', { name: 'повт, подход ' + n, exact: true })
      const weight = (n) => page.getByRole('textbox', { name: 'кг, подход ' + n, exact: true })
      await reps(2).fill('8')
      await page.waitForFunction(() => document.querySelector('[aria-label="кг, подход 2"]')?.placeholder === '≈ 92,5')
      assert.equal(lastPageRead, true)
      await weight(3).fill('90')
      assert.equal(await reps(3).getAttribute('placeholder'), '≈ 9')
      await weight(3).fill('120')
      assert.equal(await reps(3).getAttribute('placeholder'), '—')
      await page.getByText('Повторы', { exact: true }).waitFor()
      const posted = page.waitForRequest((req) => req.url().includes('/set_results') && req.method() === 'POST' &&
        req.postDataJSON().set_no === 2 && req.postDataJSON().weight === 92.5)
      await page.getByRole('button', { name: 'Подход 2 выполнен', exact: true }).click()
      assert.equal((await posted).postDataJSON().reps, 8)
    } finally { await page.close() }
  } finally { await browser.close() }
})

test('выбранная будущая неделя подгружается отдельно от периода по умолчанию', async () => {
  const browser = await chromium.launch()
  try {
    const now = new Date()
    const date = now.toLocaleDateString('sv-SE')
    now.setDate(now.getDate() + 21)
    const future = now.toLocaleDateString('sv-SE')
    const page = await visit(browser, '#/today/' + date, (endpoint, url) => {
      if (endpoint === 'rpc/my_access') return { json: { coach_id: b, until: null } }
      if (endpoint === 'workouts') {
        const range = url.searchParams.get('or')?.matchAll(/date.gte.([\d-]+),date.lte.([\d-]+)/g)
        const hit = [...range ?? []].some(([, start, end]) => start <= future && future <= end)
        return { json: hit ? [{ ...workout('План через три недели', coach), date: future }] : [] }
      }
    }, true)
    await page.getByText(/Отдых — тренировок/).waitFor()
    await page.context().setOffline(true)
    for (let n = 0; n < 3; n++) await page.getByLabel('Следующая неделя').click()
    await page.getByText(/Эта неделя ещё не загружена/).waitFor()
    await page.context().setOffline(false)
    await page.getByText('План через три недели', { exact: true }).waitFor()
  } finally { await browser.close() }
})

test('тренировка отмечается по подходам без отдельной кнопки, в том числе офлайн', { timeout: 45_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const date = new Date().toLocaleDateString('sv-SE')
    const lift = { id: 'auto-done-lift', position: 0, exercise_id: null, name: 'Подтягивания', result_type: 'reps', planned_sets: 2,
      plan_text: '', video_url: null, superset: null, block_note: '', self: true }
    const saved = new Map()
    const page = await visit(browser, '#/today/' + date, (endpoint, url, req) => {
      if (endpoint === 'rpc/my_access') return { json: { coach_id: b, until: null } }
      if (endpoint === 'workouts') return { json: [{
        ...workout('Подходы с отметкой', coach), self: true, date, workout_items: [lift],
        completed_at: [...saved.values()].some((r) => r.done) ? new Date().toISOString() : null,
      }] }
      if (endpoint === 'set_results') {
        if (req.method() === 'POST') {
          const row = req.postDataJSON()
          saved.set(row.set_no, { ...row, workout_items: { name: lift.name, exercise_id: null, workouts: { date } } })
          return { status: 201 }
        }
        return { json: [...saved.values()] }
      }
    }, true)
    try {
      const currentDay = page.locator('.week-strip [aria-current=date]')
      const note = page.getByText(/^Тренировка выполнена/)
      const toggle = (n) => page.getByRole('button', { name: 'Подход ' + n + ' выполнен', exact: true })
      await toggle(1).waitFor()
      await page.getByText('✓ отправлено', { exact: true }).waitFor()
      assert.equal(await page.getByRole('button', { name: 'Завершить тренировку' }).count(), 0)
      await page.context().setOffline(true)
      await page.getByRole('textbox', { name: 'повт, подход 1' }).fill('8')
      await page.getByRole('textbox', { name: 'повт, подход 1' }).press('Enter')
      assert.equal(await note.count(), 0)
      await toggle(1).click()
      await note.waitFor()
      assert.match(await currentDay.getAttribute('aria-label'), /тренировка выполнена/)
      await toggle(2).click()
      await toggle(1).click()
      assert.equal(await note.count(), 1)
      await toggle(2).click()
      await note.waitFor({ state: 'hidden' })
      assert.match(await currentDay.getAttribute('aria-label'), /есть тренировка/)
      await toggle(1).click()
      await note.waitFor()
      await page.context().setOffline(false)
      await page.getByText('✓ отправлено', { exact: true }).waitFor()
      assert.equal(saved.get(1)?.done, true)
      assert.equal(saved.get(1)?.reps, 8)
      await page.reload()
      await note.waitFor()
    } finally { await page.close() }
  } finally { await browser.close() }
})
