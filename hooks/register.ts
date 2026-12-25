import type { EngineInterface, Register, SessionState, Timer } from 'claude-code'

import {
  added,
  BANDS,
  capacityOf,
  cleared,
  DECIDES,
  DECIDES_NOTHING,
  decisionsIn,
  easeNote,
  felt,
  framed,
  levelAt,
  MAX_CAPACITY,
  MIN_CAPACITY,
  NEWER,
  NUDGE_SHOWN_MS,
  nudgeFor,
  nudgeText,
  parse,
  percentOf,
  report,
  rolled,
  skipped,
  statusLine,
  TIRED,
  unlearned,
  USAGE,
} from './fatigue'
import type { Band, Kind, Settings, Tally } from './fatigue'

type Engine = Pick<
  EngineInterface,
  'clock' | 'model' | 'session' | 'store' | 'ui'
>

// What one load of the module remembers between hooks.
type Memo = {
  // The toast last shown here, by the time it was raised, in any session.
  nudgeAt: number | null
}

type Written = { before: Tally; after: Tally; now: number }

// One key holds the tally: sessions share the mod's store, so every session
// adds to the same level. The key names the tally's shape, so a session still
// running a build with another shape reads and writes a key of its own and
// can never write over this one.
const KEY = 'tally.v2'
// Where the builds before this one kept it: read once, to carry it over.
const EARLIER_KEY = 'tally'
// How often a write is tried again when another session's landed first.
const TRIES = 12
// How often it is tried again when the store could not be reached.
const FAILURES = 3
const REFRESH_MS = 60_000
const EASE_EVERY_MS = 20 * 60_000
// A toast another session raised is shown here too, while it is still news.
const NUDGE_FRESH_MS = 3 * 60_000
// How far back to look for the last thing Claude said.
const RECENT_ROWS = 12
const MIN_HALF_LIFE_MINUTES = 1
const MAX_HALF_LIFE_MINUTES = 7 * 24 * 60

const within = (
  value: unknown,
  [least, most]: readonly [number, number],
  otherwise: number,
): number =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.min(most, Math.max(least, value))
    : otherwise

// Whether a person is at this session: a terminal, the desktop app, an
// editor or a phone draws it. A `claude -p` run or a script draws nowhere,
// and what answers its prompts is not counted as anybody's decision.
const hasPerson = async ($: Engine): Promise<boolean> =>
  (await $.session.surface()) !== null

// Runs work the hook does not wait for, and asks a run with no screen to
// wait for it before it exits.
const later = ($: Engine, work: Promise<void>): void => {
  try {
    void $.session.waitUntil(work)
  } catch {
    // The work runs either way.
  }
}

// What the store holds for the tally: this shape's own key, or, until
// something is written there, what an earlier build left under its key.
const held = async (
  $: Engine,
): Promise<{ value: unknown; version: number }> => {
  const own = await $.store.get(KEY, { isVersioned: true })

  return own.value === undefined
    ? { value: await $.store.get(EARLIER_KEY), version: own.version }
    : own
}

const read = async ($: Engine): Promise<{ tally: Tally | null; now: number }> => {
  const { value } = await held($)
  const now = await $.clock.now()
  const tally = parse(value, now)

  return { tally: tally === null ? null : rolled(tally, now), now }
}

// Shows the level as the store has it: other sessions add to it, and it
// recovers by itself as time passes. A toast another session raised in the
// last few minutes is raised here as well, once, in the same words.
const refresh = async (
  $: Engine,
  settings: Settings,
  memo: Memo,
): Promise<void> => {
  try {
    const { tally, now } = await read($)

    if (tally === null) {
      $.ui.status(NEWER)

      return
    }

    $.ui.status(statusLine(tally, now, settings))

    const raisedAt = tally.nudge?.at ?? 0
    const isNews =
      memo.nudgeAt !== null &&
      raisedAt > memo.nudgeAt &&
      now - raisedAt < NUDGE_FRESH_MS

    if (isNews) {
      $.ui.toast(nudgeText(tally, now, settings), { timeoutMs: NUDGE_SHOWN_MS })
    }

    memo.nudgeAt = raisedAt
  } catch {
    // A store that could not be read leaves the line as it was.
  }
}

// Changes the tally with a compare-and-set, so two sessions that write at
// the same moment both land. Resolves undefined when nothing was written:
// the store stayed busy, or holds a later version's tally. Rejects when
// `change` does.
const write = async (
  $: Engine,
  change: (tally: Tally, now: number) => Tally,
): Promise<Written | undefined> => {
  let failures = 0

  for (let attempt = 0; attempt < TRIES; attempt += 1) {
    let was: { value: unknown; version: number }

    try {
      was = await held($)
    } catch {
      failures += 1

      if (failures >= FAILURES) {
        return undefined
      }

      continue
    }

    // Read after the store, so a day another session has opened is never
    // met with an earlier clock.
    const now = await $.clock.now()
    const before = parse(was.value, now)

    if (before === null) {
      return undefined
    }

    const after = change(before, now)

    try {
      const { isSet } = await $.store.set(KEY, after, { ifVersion: was.version })

      if (isSet) {
        return { before, after, now }
      }
    } catch {
      failures += 1

      if (failures >= FAILURES) {
        return undefined
      }
    }
  }

  return undefined
}

// Counts decisions. Never rejects: the tally never holds up a prompt, a
// dialog or a tool call, and a decision that could not be stored goes
// uncounted.
const record = async (
  $: Engine,
  settings: Settings,
  memo: Memo,
  kind: Kind,
  count: number,
): Promise<void> => {
  try {
    const session = await $.session.id()
    let isNews = false
    const written = await write($, (tally, now) => {
      const counted = added(tally, { kind, count, session, now }, settings.halfLifeMs)
      const nudge = nudgeFor(tally, counted, settings)
      isNews = nudge !== null

      return nudge === null ? counted : { ...counted, nudge }
    })

    if (written === undefined) {
      return
    }

    const { after, now } = written
    $.ui.status(statusLine(after, now, settings))

    if (isNews) {
      memo.nudgeAt = after.nudge?.at ?? now
      $.ui.toast(nudgeText(after, now, settings), { timeoutMs: NUDGE_SHOWN_MS })
    }
  } catch {
    // Left uncounted.
  }
}

// The end of the conversation as it stands: what Claude last said to the
// person, or nothing where it has said nothing yet.
const lastWords = async ($: Engine): Promise<string> => {
  try {
    const rows = await $.session.messages({ last: RECENT_ROWS })

    if (!Array.isArray(rows)) {
      return ''
    }

    return (
      rows.findLast(row => row.role === 'assistant' && row.text.trim() !== '')
        ?.text ?? ''
    )
  } catch {
    return ''
  }
}

// A message the person typed: a decision when it decides or directs, and
// nothing when it asks, remarks or reports. A small model call tells which,
// reading the message beside what Claude last said; where that is off or
// fails, the message counts.
const weigh = async (
  $: Engine,
  settings: Settings,
  memo: Memo,
  typed: { text: string; said: string },
  shouldClassify: boolean,
): Promise<void> => {
  try {
    let decides = true

    if (shouldClassify && typed.text.trim() !== '') {
      try {
        const label = await $.model.classify(framed(typed.said, typed.text), [
          DECIDES,
          DECIDES_NOTHING,
        ])
        decides = label !== DECIDES_NOTHING
      } catch {
        // No answer: the message counts.
      }
    }

    if (decides) {
      await record($, settings, memo, 'message', 1)

      return
    }

    const session = await $.session.id()
    await write($, (tally, now) => skipped(tally, session, now))
  } catch {
    // Left uncounted.
  }
}

// What the dialog a permission request opens asks of the person.
const asked = (tool: string, input: unknown): { kind: Kind; count: number } => {
  if (tool === 'ExitPlanMode') {
    return { kind: 'plan', count: 1 }
  }
  if (tool !== 'AskUserQuestion') {
    return { kind: 'permission', count: 1 }
  }

  const questions =
    typeof input === 'object' && input !== null && 'questions' in input
      ? input.questions
      : undefined

  return {
    kind: 'question',
    count: Array.isArray(questions) ? Math.max(1, questions.length) : 1,
  }
}

// What a wait asks of the person, for the waits whose dialogs raise no event
// of their own. A tool's permission prompt, a question and a plan do raise
// one and are counted there, and there alone; a dialog the person opened
// themselves, such as /config, asks nothing of them.
const kindOfBareWait = (waitingFor: SessionState['waitingFor']): Kind | null => {
  switch (waitingFor) {
    case 'sandbox request':
    case 'worker request':
      return 'permission'
    case 'goal proposal':
      return 'plan'
    default:
      return null
  }
}

const command = async (
  $: Engine,
  settings: Settings,
  args: string,
): Promise<string> => {
  const [verb, object, ...rest] = args.trim().toLowerCase().split(/\s+/).filter(Boolean)

  if (verb === undefined) {
    const { tally, now } = await read($)

    return tally === null ? NEWER : report(tally, now, settings)
  }

  let text = USAGE
  let change: ((tally: Tally, now: number) => Tally) | undefined

  if (rest.length > 0) {
    return USAGE
  }

  if (verb === 'reset' && object === undefined) {
    text = 'Decision fatigue cleared to 0%. Today\u2019s counts are kept.'
    change = cleared
  } else if (verb === 'feel' && object === 'reset') {
    text = `Check-ins forgotten: capacity is back to the default, ${settings.capacity} points.`
    change = unlearned
  } else if (verb === 'feel' && BANDS.includes(object as Band)) {
    change = (tally, now) => {
      const checked = felt(tally, object as Band, now, settings)
      text = checked.text

      return checked.tally
    }
  }

  if (change === undefined) {
    return USAGE
  }

  const written = await write($, change)

  if (written === undefined) {
    return 'The tally was busy, or another session runs a newer version of this mod, so nothing changed. Try again.'
  }

  $.ui.status(statusLine(written.after, written.now, settings))

  return text
}

export const register: Register = (on, options) => {
  const settings: Settings = {
    capacity: within(options.capacity, [MIN_CAPACITY, MAX_CAPACITY], 40),
    halfLifeMs:
      within(
        options.halfLifeMinutes,
        [MIN_HALF_LIFE_MINUTES, MAX_HALF_LIFE_MINUTES],
        60,
      ) * 60_000,
  }
  const shouldEase = options.ease === true
  const shouldClassify = options.classify !== false
  const memo: Memo = { nudgeAt: null }

  // Dialogs the engine has put to the person since this load, by their own
  // event, and how many there were when the last wait ended.
  let dialogs = 0
  let dialogsAtLastWait = 0
  // The wait in progress. One the session was already in when this code
  // loaded began before it could hear the wait's dialog: it is not counted.
  let waiting: {
    kind: Kind | null
    waitingFor: SessionState['waitingFor']
    isInherited: boolean
  } | null = null
  let hasHeardState = false
  let easedAt = 0
  let ticking: Timer | undefined

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'fatigue',
      description: 'Show your decision fatigue across all Claude sessions',
      argumentHint: '[reset | feel fresh|steady|tired|fried]',
    })
    await refresh($, settings, memo)

    // One timer for this load, however often the session starts. It does
    // not keep a run with no screen from exiting.
    ticking?.cancel()
    ticking = $.clock.every(REFRESH_MS, () => void refresh($, settings, memo))

    return next(e)
  })

  on('command.run', { command: 'fatigue' }, async ($, e) => ({
    text: await command($, settings, e.args),
  }))

  // A message the person typed, at a terminal, in an app or from their phone.
  // Slash commands and prompts a machine made are not theirs.
  on('prompt.submit', async ($, e, next) => {
    const isPersons =
      e.origin.kind === 'composer' ||
      e.origin.kind === 'bridge' ||
      (e.origin.kind === 'sdk' && (await hasPerson($)))

    if (!isPersons || e.isMeta === true || e.command !== undefined) {
      return next(e)
    }

    let submitted = e

    if (shouldEase) {
      try {
        const { tally, now } = await read($)

        if (tally !== null) {
          const percent = percentOf(
            levelAt(tally, now, settings.halfLifeMs),
            capacityOf(tally, settings),
          )

          if (percent >= TIRED && now - easedAt >= EASE_EVERY_MS) {
            easedAt = now
            const note = easeNote(percent, decisionsIn(tally.today.counts))
            submitted = { ...e, context: [...(e.context ?? []), note] }
          }
        }
      } catch {
        // The prompt goes as typed.
      }
    }

    // Read before the prompt enters: after it, the conversation moves on.
    const said = shouldClassify ? await lastWords($) : ''
    const entered = await next(submitted)

    if (entered.drop === undefined) {
      // Not waited for: the turn has started, and weighing the message takes
      // a model call.
      later($, weigh($, settings, memo, { text: e.text, said }, shouldClassify))
    }

    return entered
  })

  // The engine raises this once for each dialog it puts to a person: a tool's
  // permission prompt, a question from Claude, a plan to approve. It is not
  // raised where a rule, a mode or auto mode's classifier decides.
  on('classic.PermissionRequest', async ($, e, next) => {
    // Before anything is awaited, so the wait this dialog opens knows of it
    // however the two are ordered.
    dialogs += 1

    const answered = await next(e)

    // A hook that answered left nothing for the person to decide.
    if (answered.decision === undefined && (await hasPerson($))) {
      const { kind, count } = asked(e.tool_name, e.tool_input)
      // Not waited for: the dialog should not wait on the store.
      later($, record($, settings, memo, kind, count))
    }

    return answered
  })

  // A question an MCP server put to the person, once they have answered it.
  on('classic.ElicitationResult', async ($, e, next) => {
    dialogs += 1

    if (await hasPerson($)) {
      later($, record($, settings, memo, 'question', 1))
    }

    return next(e)
  })

  // The session stopped to wait on the person and then moved on. This counts
  // only the waits whose dialogs raise no event of their own, and only where
  // no dialog's event came with the wait. Every change of state also brings
  // the status line up to date.
  on('session.state', async ($, e, next) => {
    // All of this before anything is awaited: the next change may arrive
    // while this one is still being handled.
    const ended = waiting
    const isSameWait =
      ended !== null && e.status === 'waiting' && ended.waitingFor === e.waitingFor
    let kind: Kind | null = null

    // A wait heard again is still the one wait.
    if (!isSameWait) {
      const hadDialog = dialogs > dialogsAtLastWait
      waiting =
        e.status === 'waiting'
          ? {
              kind: kindOfBareWait(e.waitingFor),
              waitingFor: e.waitingFor,
              isInherited: !hasHeardState,
            }
          : null

      // A dialog's event belongs to the wait it came with, never to a later
      // one: outside a wait, what has been heard is settled.
      if (ended !== null || e.status !== 'waiting') {
        dialogsAtLastWait = dialogs
      }

      kind = ended === null || ended.isInherited || hadDialog ? null : ended.kind
    }

    hasHeardState = true

    if (kind !== null && (await hasPerson($))) {
      later($, record($, settings, memo, kind, 1))
    } else {
      later($, refresh($, settings, memo))
    }

    return next(e)
  })
}
