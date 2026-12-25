import { expect, mock, test } from 'claude-code/testing'
import type { On, RenderSurface } from 'claude-code'

import {
  added,
  DECIDES,
  DECIDES_NOTHING,
  felt,
  framed,
  fresh,
  levelAt,
  NEWER,
  nudgeText,
  parse,
  percentOf,
  report,
  rolled,
  skipped,
} from './fatigue'
import type { Tally } from './fatigue'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
// Noon on some day, so an hour either way stays inside one 04:00-to-04:00 day.
const NOON = new Date(2026, 11, 25, 12, 0, 0).getTime()
const SETTINGS = { capacity: 40, halfLifeMs: HOUR }
const PRESENTATION = { isFullscreen: false, columns: 100 }
const TYPED = { wait: false, origin: { kind: 'composer' } } as const
const RUN = { command: 'fatigue', origin: TYPED.origin, presentation: PRESENTATION }
// Where this shape's tally is kept, and where the builds before it kept theirs.
const KEY = 'tally.v2'
const EARLIER_KEY = 'tally'

// The clock of the test that is running, set by `engine`.
let clock: ReturnType<typeof mock.clock>

type Stand = {
  entries?: Record<string, unknown>
  // Who draws the session; null is a run with nobody at it.
  surface?: RenderSurface | null
  // What the model says of a typed message; 'fail' is a request that failed.
  label?: string | 'fail'
  // How a hook beneath answers a permission request; none leaves it to the person.
  decision?: { behavior: 'allow' }
  // Another session's write, landing between this one's read and its write.
  rival?: (held: unknown) => unknown
  // How many writes find the store's lock held.
  busy?: number
  onContext?: (context: readonly string[]) => void
  // What Claude last said in the conversation.
  said?: string
}

// Nothing sits beneath the mod in a test: these hooks stand for the engine,
// the store among them, kept here so a test can read what the mod wrote.
const engine = (on: On, stand: Stand = {}) => {
  const statuses: (string | undefined)[] = []
  const toasts: string[] = []
  const classified: string[] = []
  const store = new Map<string, { value: unknown; version: number }>()
  let { rival, busy = 0 } = stand

  for (const [key, value] of Object.entries(stand.entries ?? {})) {
    store.set(key, { value, version: 1 })
  }

  clock = mock.clock(on, { now: NOON })
  on('store.get', (_, e) => {
    const held = store.get(e.key)

    return e.isVersioned === true
      ? { value: held?.value, version: held?.version ?? 0 }
      : { value: held?.value }
  })
  on('store.set', (_, e) => {
    if (busy > 0) {
      busy -= 1
      throw new Error('the store is locked')
    }

    const held = store.get(e.key)

    if (rival !== undefined) {
      store.set(e.key, {
        value: rival(held?.value),
        version: (held?.version ?? 0) + 1,
      })
      rival = undefined
    }

    const version = store.get(e.key)?.version ?? 0

    if (e.ifVersion !== undefined && e.ifVersion !== version) {
      return { value: { isSet: false, version } }
    }

    const value: unknown = JSON.parse(JSON.stringify(e.value))
    store.set(e.key, { value, version: version + 1 })

    return {
      value:
        e.ifVersion === undefined
          ? undefined
          : { isSet: true, version: version + 1 },
    }
  })
  on('command.register', () => ({ value: { command: 'fatigue' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'session-a' }))
  on('session.surface', () => ({
    value: stand.surface === undefined ? 'terminal' : stand.surface,
  }))
  on('session.waitUntil', () => ({ value: undefined }))
  on('session.messages', () => ({
    value: [
      { role: 'user', text: 'earlier', toolUses: [] },
      { role: 'assistant', text: stand.said ?? '', toolUses: [] },
    ],
  }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('classic.PermissionRequest', () =>
    stand.decision === undefined ? {} : { decision: stand.decision },
  )
  on('classic.ElicitationResult', () => ({}))
  on('model.classify', (_, e) => {
    classified.push(e.text)

    if (stand.label === 'fail') {
      throw new Error('the request failed')
    }

    return { value: stand.label ?? DECIDES }
  })
  on('prompt.submit', (_, e) => {
    stand.onContext?.(e.context ?? [])

    return { text: e.text }
  })
  on('ui.status', (_, e) => {
    statuses.push(e.text)

    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })

  return {
    statuses,
    toasts,
    classified,
    raw: (key = KEY) => store.get(key)?.value,
    tally: () => store.get(KEY)?.value as Tally | undefined,
    // Another session writes the store.
    put: (value: unknown) =>
      store.set(KEY, {
        value,
        version: (store.get(KEY)?.version ?? 0) + 1,
      }),
  }
}

const tallyOf = (kind: 'permission' | 'message', count: number, session = 'other') =>
  added(fresh(NOON), { kind, count, session, now: NOON }, HOUR)

test('the level halves each half-life and a day closes at 04:00', () => {
  const one = added(
    fresh(NOON),
    { kind: 'question', count: 2, session: 'a', now: NOON },
    HOUR,
  )

  expect(one.load).toBe(4)
  expect(levelAt(one, NOON + HOUR, HOUR)).toBe(2)
  expect(percentOf(levelAt(one, NOON, HOUR), 40)).toBe(10)

  const nextDay = rolled(one, NOON + 24 * HOUR)

  expect(nextDay.today.counts.question).toBe(0)
  expect(nextDay.past).toEqual([{ day: one.today.day, decisions: 2, peak: 4 }])
})

test('what an earlier version stored carries over, and a damaged value starts fresh', () => {
  const first = {
    shape: 1,
    load: 3,
    at: NOON,
    today: {
      day: fresh(NOON).today.day,
      counts: { permission: 2, question: 0, prompt: 3, dialog: 1 },
      peak: 3,
      peakAt: NOON,
      sessions: ['a'],
    },
    past: [],
  }
  const carried = parse(first, NOON)

  expect(carried?.shape).toBe(2)
  expect(carried?.load).toBe(3)
  expect(carried?.today.counts).toEqual({
    permission: 2,
    question: 0,
    plan: 0,
    message: 3,
  })
  expect(parse({ load: 'much' }, NOON)).toEqual(fresh(NOON))
  expect(parse(undefined, NOON)?.load).toBe(0)
  expect(parse({ shape: 3, load: 1 }, NOON)).toBe(null)

  // A value damaged in part keeps the rest, and a field a later build added
  // is carried along.
  const partly = parse(
    { shape: 2, load: 5, at: NOON, today: { day: first.today.day, counts: { permission: 5 } }, later: 'kept' },
    NOON,
  )

  expect(partly?.today.counts.permission).toBe(5)
  expect(partly?.today.peakAt).toBe(NOON)
  expect((partly as unknown as { later: string }).later).toBe('kept')
  expect(report(partly as Tally, NOON, SETTINGS)).toMatch(/Today: 5 decisions in 1 session /)
})

test('a day never rolls back for a session whose clock is a moment behind', () => {
  const tomorrow = added(fresh(NOON + 24 * HOUR), { kind: 'permission', count: 5, session: 'a', now: NOON + 24 * HOUR }, HOUR)

  expect(rolled(tomorrow, NOON)).toBe(tomorrow)
  expect(added(tomorrow, { kind: 'permission', count: 1, session: 'b', now: NOON }, HOUR).past).toEqual([])
})

test('a permission dialog is one decision, and the wait it opens is not a second', async ($, on) => {
  const { statuses, tally: stored } = engine(on)

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: false })
  await $.session.state({ status: 'busy' })
  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  await clock.advance(30_000)
  await $.session.state({ status: 'busy' })
  await clock.settle()

  const tally = stored()

  expect(tally?.today.counts.permission).toBe(1)
  expect(tally?.today.sessions).toEqual(['session-a'])
  expect(statuses).toContain('decision fatigue ▱▱▱▱▱ 3% fresh')
  expect(statuses.at(-1)).toBe('decision fatigue ▱▱▱▱▱ 2% fresh')
})

test('three dialogs answered inside one wait are three decisions', async ($, on) => {
  const { tally: stored } = engine(on)

  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  await $.classic.PermissionRequest({ tool_name: 'Edit', tool_input: {} })
  await $.classic.PermissionRequest({ tool_name: 'Write', tool_input: {} })
  await $.session.state({ status: 'busy' })
  await clock.settle()

  expect(stored()?.today.counts.permission).toBe(3)
})

test('each question Claude asks is a decision, and a plan to rule on is one', async ($, on) => {
  const { tally: stored } = engine(on)
  const question = { question: 'Which one?', header: 'Pick', options: [] }

  await $.classic.PermissionRequest({
    tool_name: 'AskUserQuestion',
    tool_input: { questions: [question, question] },
  })
  await $.session.state({ status: 'waiting', waitingFor: 'input needed' })
  await $.session.state({ status: 'busy' })
  await $.classic.PermissionRequest({ tool_name: 'ExitPlanMode', tool_input: {} })
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  await $.session.state({ status: 'busy' })
  await clock.settle()

  const tally = stored()

  expect(tally?.today.counts).toEqual({
    permission: 0,
    question: 2,
    plan: 1,
    message: 0,
  })
  expect(tally?.load).toBe(6)
})

test('a request a hook answered is no decision', async ($, on) => {
  const hooked = engine(on, { decision: { behavior: 'allow' } })

  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
  await clock.settle()

  expect(hooked.tally()).toBeUndefined()
})

test('a run with nobody at it counts nothing', async ($, on) => {
  const { tally: stored } = engine(on, { surface: null })

  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  await clock.advance(10_000)
  await $.session.state({ status: 'busy' })
  await $.prompt.submit({ text: 'do the thing', wait: false, origin: { kind: 'sdk' } })
  await clock.settle()

  expect(stored()).toBeUndefined()
})

test('a dialog the person opened is no decision; a wait with no dialog event is one', async ($, on) => {
  const { tally: stored } = engine(on)

  await $.session.state({ status: 'waiting', waitingFor: 'dialog open' })
  await clock.advance(5000)
  await $.session.state({ status: 'idle' })
  await clock.settle()

  expect(stored()).toBeUndefined()

  await clock.advance(5000)
  await $.session.state({ status: 'waiting', waitingFor: 'goal proposal' })
  await clock.advance(5000)
  await $.session.state({ status: 'idle' })
  await clock.settle()

  expect(stored()?.today.counts.plan).toBe(1)
})

test('a message that decides counts; one that asks or remarks is noted and not counted', async ($, on) => {
  const stand: Stand = { label: DECIDES, said: 'Shall I go ahead?' }
  const { tally: stored, classified } = engine(on, stand)

  await $.prompt.submit({ ...TYPED, text: 'yes, do that' })
  await clock.settle()
  stand.label = DECIDES_NOTHING
  await $.prompt.submit({ ...TYPED, text: 'that looks odd' })
  await clock.settle()

  const tally = stored()

  expect(classified).toEqual([
    framed('Shall I go ahead?', 'yes, do that'),
    framed('Shall I go ahead?', 'that looks odd'),
  ])
  expect(classified[0]).toBe(
    'The assistant\'s last words: "Shall I go ahead?"\nThe user\'s message: "yes, do that"',
  )
  expect(tally?.today.counts.message).toBe(1)
  expect(tally?.today.skipped).toBe(1)
  expect(tally?.load).toBe(1)
})

test('a slash command or a machine-made prompt is not weighed at all', async ($, on) => {
  const { tally: stored, classified } = engine(on)

  await $.prompt.submit({
    ...TYPED,
    text: '/help',
    command: { name: 'help', args: '' },
  })
  await $.prompt.submit({
    text: 'a task finished',
    wait: false,
    origin: { kind: 'task-notification' },
  })
  await clock.settle()

  expect(classified).toEqual([])
  expect(stored()).toBeUndefined()
})

test('a message typed in an app counts as one typed at a terminal does', async ($, on) => {
  const { tally: stored } = engine(on, { surface: 'desktop' })

  await $.prompt.submit({ text: 'ship it', wait: false, origin: { kind: 'sdk' } })
  await clock.settle()

  expect(stored()?.today.counts.message).toBe(1)
})

test('a message counts when the model gives no answer', async ($, on) => {
  const { tally: stored } = engine(on, { label: 'fail' })

  await $.prompt.submit({ ...TYPED, text: 'hmm' })
  await clock.settle()

  expect(stored()?.today.counts.message).toBe(1)
})

test('with classify off, every typed message counts and no model is asked', { options: { classify: false } }, async ($, on) => {
  const { tally: stored, classified } = engine(on, { label: DECIDES_NOTHING })

  await $.prompt.submit({ ...TYPED, text: 'thanks' })
  await clock.settle()

  expect(classified).toEqual([])
  expect(stored()?.today.counts.message).toBe(1)
})

test('a decision made in another session at the same moment is kept', async ($, on) => {
  const { tally: stored } = engine(on, {
    rival: held =>
      added(
        parse(held, NOON) ?? fresh(NOON),
        { kind: 'permission', count: 1, session: 'session-b', now: NOON },
        HOUR,
      ),
  })

  await $.prompt.submit({ ...TYPED, text: 'go on' })
  await clock.settle()

  const tally = stored()

  expect(tally?.load).toBe(2)
  expect(tally?.today.sessions).toEqual(['session-b', 'session-a'])
})

test('a decision is still counted when the store is locked for a moment', async ($, on) => {
  const { tally: stored } = engine(on, { busy: 2 })

  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
  await clock.settle()

  expect(stored()?.today.counts.permission).toBe(1)
})

test('a store that stays out of reach costs the decision, and nothing else', async ($, on) => {
  const { tally: stored } = engine(on, { busy: 50 })

  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
  const entered = await $.prompt.submit({ ...TYPED, text: 'go on' })
  await clock.settle()

  expect(entered.text).toBe('go on')
  expect(stored()).toBeUndefined()
})

test('a tally a newer version wrote is left alone, and the session says so', async ($, on) => {
  const newer = { shape: 3, anything: true }
  const { raw, statuses } = engine(on, { entries: { [KEY]: newer } })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: false })
  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
  await $.prompt.submit({ ...TYPED, text: 'go on' })
  await clock.settle()
  const shown = await $.command.run({ ...RUN, args: '' })

  expect(raw()).toEqual(newer)
  expect(statuses.at(-1)).toBe(NEWER)
  expect(shown.text).toBe(NEWER)
})

test('a level that hovers at the edge of tired raises one toast, not one per crossing', async ($, on) => {
  const { toasts, tally: stored } = engine(on, {
    entries: { [KEY]: tallyOf('permission', 23) },
  })
  const decide = async () => {
    await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
    await clock.settle()
  }

  await decide()
  expect(toasts.length).toBe(1)
  expect(toasts[0]).toBe(
    '60% tired: 24 decisions today across your sessions. Time for a break?',
  )

  // Ten minutes of rest takes it back under 60%; the next decisions cross again.
  await clock.advance(10 * MINUTE)
  await decide()
  await decide()
  await decide()
  expect(percentOf((stored() as Tally).load, 40)).toBe(61)
  expect(toasts.length).toBe(1)

  // An hour on it is news again.
  await clock.advance(HOUR)
  for (let i = 0; i < 12; i += 1) {
    await decide()
  }
  expect(toasts.length).toBe(2)
})

test('a toast another session raised shows here too, once', async ($, on) => {
  const { toasts, put, statuses } = engine(on, {
    entries: { [KEY]: tallyOf('permission', 10) },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(statuses.at(-1)).toBe('decision fatigue ▰▱▱▱▱ 25% fresh')

  // Elsewhere, a decision takes the level to 60%, tired. By the time this
  // session looks it has slipped back under the line.
  const at = NOON + 30_000
  put({
    ...added(
      tallyOf('permission', 10),
      { kind: 'permission', count: 13, session: 'session-b', now: at },
      HOUR,
    ),
    nudge: { band: 'tired', at, percent: 60 },
  })

  await clock.advance(MINUTE)
  expect(toasts.length).toBe(1)
  expect(toasts[0]).toMatch(/^60% tired: 23 decisions today across your sessions\./)
  expect(statuses.at(-1)).toBe('decision fatigue ▰▰▰▱▱ 57% steady')

  await clock.advance(5 * MINUTE)
  expect(toasts.length).toBe(1)
})

test('a session that starts after a toast was raised does not repeat it', async ($, on) => {
  const { toasts } = engine(on, {
    entries: {
      [KEY]: { ...tallyOf('permission', 26), nudge: { band: 'tired', at: NOON - 1000 } },
    },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(2 * MINUTE)

  expect(toasts).toEqual([])
})

test('/fatigue reports every session, and reset clears the level', async ($, on) => {
  const tally = {
    ...added(
      tallyOf('permission', 20, 'a'),
      { kind: 'message', count: 8, session: 'b', now: NOON },
      HOUR,
    ),
  }
  tally.today.skipped = 5
  const { tally: stored } = engine(on, { entries: { tally } })

  const shown = await $.command.run({ ...RUN, args: '' })

  expect(shown.text).toBe(report(tally, NOON, SETTINGS))
  expect(shown.text).toMatch(/^Decision fatigue: 70% \(tired\) ▰▰▰▰▱/)
  expect(shown.text).toMatch(
    /Today: 28 decisions in 2 sessions \(20 permission prompts, 8 messages\)\. Peak 70% at 12:00\. 5 other messages decided nothing and were not counted\./,
  )
  expect(shown.text).toMatch(
    /under 60% in about 14 min, under 30% in about 1 h 14 min/,
  )
  expect(shown.text).toMatch(/Capacity: 40 points is 100%\. That is a default/)

  const reset = await $.command.run({ ...RUN, args: 'reset' })
  const after = stored()

  expect(reset.text).toMatch(/cleared to 0%/)
  expect(after?.load).toBe(0)
  expect(after?.today.counts.permission).toBe(20)
  expect((await $.command.run({ ...RUN, args: 'nonsense' })).text).toMatch(/^Usage:/)
})

test('saying how you feel moves the capacity the least that agrees, for every session', async ($, on) => {
  // 16 points of 40 reads 40%, steady.
  const { tally: stored, statuses } = engine(on, {
    entries: { [KEY]: tallyOf('permission', 16) },
  })

  const same = await $.command.run({ ...RUN, args: 'feel steady' })
  expect(same.text).toBe(
    'That matches: the level reads 40% (steady). Capacity stays at 40 points.',
  )
  expect(stored()?.capacity).toBeUndefined()
  expect((await $.command.run({ ...RUN, args: '' })).text).toMatch(
    /Capacity: 40 points is 100%\. That is the default, and your 1 check-in agreed with it\./,
  )

  const tired = await $.command.run({ ...RUN, args: 'feel tired' })
  expect(tired.text).toBe(
    'Noted: you feel tired at 16 points, which read 40%. Capacity 40 → 24.6 points, so the level now reads 65% (tired), in every session.',
  )
  expect(stored()?.capacity).toBe(24.6)
  expect(statuses.at(-1)).toBe('decision fatigue ▰▰▰▱▱ 65% tired')
  expect((await $.command.run({ ...RUN, args: '' })).text).toMatch(
    /Capacity: 24\.6 points is 100%\. Your 2 check-ins moved it from the default, 40\./,
  )

  const forgot = await $.command.run({ ...RUN, args: 'feel reset' })
  expect(forgot.text).toMatch(/back to the default, 40 points/)
  expect(stored()?.capacity).toBeUndefined()
  expect(stored()?.checkins).toBeUndefined()
})

test('a check-in agrees with the status line at a band edge', () => {
  // 23.8 of 40 points shows as 60%, tired.
  const edge = { ...fresh(NOON), load: 23.8 }

  expect(felt(edge, 'tired', NOON, SETTINGS).text).toMatch(/^That matches: the level reads 60% \(tired\)/)
  expect(felt(edge, 'steady', NOON, SETTINGS).text).toMatch(/Capacity 40 → 43\.3 points, so the level now reads 55% \(steady\)/)
})

test('one check-in halves or doubles the capacity at most, and says so', () => {
  const few = felt(tallyOf('permission', 4), 'fried', NOON, SETTINGS)

  expect(few.tally.capacity).toBe(20)
  expect(few.text).toBe(
    'Noted: you feel fried at 4 points, which read 10%. Capacity 40 → 20 points, so the level now reads 20% (fresh), in every session. One check-in moves the capacity by half or double at most: check in again if it still feels off.',
  )

  const many = felt(tallyOf('permission', 400), 'fresh', NOON, SETTINGS)

  expect(many.tally.capacity).toBe(80)
  expect(many.text).toMatch(/now reads 500% \(fried\), in every session\. One check-in moves/)
})

test('feeling tired with too little counted teaches nothing', () => {
  const said = felt(fresh(NOON), 'tired', NOON, SETTINGS)

  expect(said.tally.capacity).toBeUndefined()
  expect(said.text).toMatch(/is not something this mod saw/)

  const little = felt(tallyOf('permission', 2), 'fried', NOON, SETTINGS)

  expect(little.tally.capacity).toBeUndefined()
  expect(little.text).toMatch(/only 2 points are counted right now/)
})

test("with ease on, a tired person's prompt carries one note to Claude", { options: { ease: true } }, async ($, on) => {
  const contexts: (readonly string[])[] = []
  engine(on, {
    entries: { [KEY]: tallyOf('permission', 28, 'a') },
    onContext: c => contexts.push(c),
  })

  await $.prompt.submit({ ...TYPED, text: 'next' })
  await $.prompt.submit({ ...TYPED, text: 'and then' })
  await clock.settle()

  expect(contexts.map(c => c.length)).toEqual([1, 0])
  expect(contexts[0]?.[0]).toMatch(/28 decisions today .* 70% of their decision budget/)
})

test('with ease off, a prompt goes as typed', async ($, on) => {
  const contexts: (readonly string[])[] = []
  engine(on, {
    entries: { [KEY]: tallyOf('permission', 28, 'a') },
    onContext: c => contexts.push(c),
  })

  await $.prompt.submit({ ...TYPED, text: 'next' })
  await clock.settle()

  expect(contexts).toEqual([[]])
})

test('the tally an earlier build kept is carried over once, and left where it was', async ($, on) => {
  const first = {
    shape: 1,
    load: 3,
    at: NOON,
    today: {
      day: fresh(NOON).today.day,
      counts: { permission: 2, question: 0, prompt: 3, dialog: 0 },
      peak: 3,
      peakAt: NOON,
      sessions: ['old'],
    },
    past: [],
  }
  const { tally: stored, raw, statuses } = engine(on, { entries: { [EARLIER_KEY]: first } })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: false })
  expect(statuses.at(-1)).toBe('decision fatigue ▱▱▱▱▱ 8% fresh')

  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
  await clock.settle()

  expect(stored()?.today.counts).toEqual({ permission: 3, question: 0, plan: 0, message: 3 })
  expect(stored()?.load).toBe(4)
  expect(raw(EARLIER_KEY)).toEqual(first)
})

test('a question an MCP server asked is one decision once answered', async ($, on) => {
  const { tally: stored } = engine(on)

  await $.session.state({ status: 'waiting', waitingFor: 'input needed' })
  await clock.advance(20_000)
  await $.classic.ElicitationResult({ mcp_server_name: 'forms', action: 'accept' })
  await $.session.state({ status: 'busy' })
  await clock.settle()

  expect(stored()?.today.counts.question).toBe(1)
  expect(stored()?.load).toBe(2)
})

test('a dialog is one decision however its event and its wait are ordered or spaced', async ($, on) => {
  const { tally: stored } = engine(on)

  // The wait is heard first, and the dialog's event long after.
  await $.session.state({ status: 'busy' })
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  await clock.advance(10_000)
  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
  await clock.advance(10_000)
  await $.session.state({ status: 'busy' })
  await clock.settle()
  expect(stored()?.today.counts.permission).toBe(1)

  // The event, then a wait heard twice in a row.
  await $.classic.PermissionRequest({ tool_name: 'Edit', tool_input: {} })
  await clock.advance(10_000)
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(stored()?.today.counts.permission).toBe(2)
})

test('a wait with no event of its own is not counted when a dialog event came with it', async ($, on) => {
  const { tally: stored } = engine(on)

  await $.session.state({ status: 'busy' })
  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
  await $.session.state({ status: 'waiting', waitingFor: 'sandbox request' })
  await $.session.state({ status: 'busy' })
  await clock.settle()
  expect(stored()?.today.counts.permission).toBe(1)

  // The next such wait has no event, and counts.
  await $.session.state({ status: 'waiting', waitingFor: 'sandbox request' })
  await $.session.state({ status: 'busy' })
  await clock.settle()
  expect(stored()?.today.counts.permission).toBe(2)
})

test('a wait already under way when the mod loads is not counted', async ($, on) => {
  const { tally: stored } = engine(on)

  // The engine raises the state again for a mod that loads mid-wait.
  await $.session.state({ status: 'waiting', waitingFor: 'goal proposal' })
  await $.session.state({ status: 'busy' })
  await clock.settle()

  expect(stored()).toBeUndefined()
})

test('after a reset, crossing into tired is news again', async ($, on) => {
  const { toasts } = engine(on, { entries: { [KEY]: tallyOf('permission', 23) } })
  const decide = async (times: number) => {
    for (let i = 0; i < times; i += 1) {
      await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
      await clock.settle()
    }
  }

  await decide(1)
  expect(toasts.length).toBe(1)

  await $.command.run({ ...RUN, args: 'reset' })
  await decide(24)
  expect(toasts.length).toBe(2)
})

test('settings out of range are held to what makes sense', { options: { capacity: 0.001, halfLifeMinutes: 1e308 } }, async ($, on) => {
  engine(on, { entries: { [KEY]: tallyOf('permission', 4) } })

  const shown = await $.command.run({ ...RUN, args: '' })

  expect(shown.text).toMatch(/^Decision fatigue: 80% \(tired\)/)
  expect(shown.text).toMatch(/Capacity: 5 points is 100%/)
  expect(shown.text).not.toMatch(/NaN|Infinity/)
})

test('a wait heard again is one wait, and an earlier dialog does not hide a later one', async ($, on) => {
  const { tally: stored } = engine(on, { decision: { behavior: 'allow' } })

  // A request a hook answered: no decision, and no wait.
  await $.session.state({ status: 'busy' })
  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(stored()).toBeUndefined()

  // A later wait with no event of its own counts, once, however often it
  // is heard.
  await $.session.state({ status: 'waiting', waitingFor: 'sandbox request' })
  await $.session.state({ status: 'waiting', waitingFor: 'sandbox request' })
  await $.session.state({ status: 'busy' })
  await clock.settle()
  expect(stored()?.today.counts.permission).toBe(1)
})

test('a long message is judged by its start and its end', () => {
  const paste = 'log line\n'.repeat(400)
  const shown = framed('Done.', `${paste}\nplease fix the failing test above`)

  expect(shown).toMatch(/please fix the failing test above"$/)
  expect(shown).toMatch(/The user's message: "log line/)
  expect(shown.length).toBeLessThan(900)
  expect(framed('', 'short one')).toBe(
    'The assistant\'s last words: (none)\nThe user\'s message: "short one"',
  )
})

test('a check-in at the capacity\'s limit says so', () => {
  const lowest = felt({ ...tallyOf('permission', 4), capacity: 5 }, 'fried', NOON, SETTINGS)

  expect(lowest.tally.capacity).toBe(5)
  expect(lowest.text).toBe(
    'Noted that you feel fried, but the capacity is already as low as it goes, 5 points, so the level still reads 80% (tired).',
  )
})

test('with no decisions yet, messages that decided nothing are not called other', () => {
  const quiet = skipped(fresh(NOON), 'a', NOON)

  expect(report(quiet, NOON, SETTINGS)).toMatch(
    /^Today: no decisions yet\. 1 message decided nothing and was not counted\.$/m,
  )
})

test('the toast fits its box, and one line of a plain terminal', () => {
  // The box wraps at words and cuts off what runs past its third line.
  const lines = (text: string): string[] =>
    text.split(' ').reduce<string[]>((rows, word) => {
      const last = rows.at(-1) ?? ''

      return last !== '' && `${last} ${word}`.length <= 40
        ? [...rows.slice(0, -1), `${last} ${word}`]
        : [...rows.filter(row => row !== ''), word]
    }, [''])
  const worst = {
    ...tallyOf('permission', 999),
    nudge: { band: 'fried' as const, at: NOON, percent: 2498 },
  }
  const usual = {
    ...tallyOf('permission', 24),
    nudge: { band: 'tired' as const, at: NOON, percent: 60 },
  }

  expect(lines(nudgeText(usual, NOON, SETTINGS))).toEqual([
    '60% tired: 24 decisions today across',
    'your sessions. Time for a break?',
  ])
  expect(lines(nudgeText(worst, NOON, SETTINGS)).length).toBeLessThanOrEqual(3)
  // In a plain terminal it is one line after the mod's name, cut at the
  // window's edge: it fits a window eighty columns wide.
  expect(`  decision-fatigue: ${nudgeText(worst, NOON, SETTINGS)}`.length).toBeLessThanOrEqual(96)
  expect(`  decision-fatigue: ${nudgeText(usual, NOON, SETTINGS)}`.length).toBeLessThanOrEqual(90)
})
