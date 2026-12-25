// The fatigue model, with no engine in it: what a decision costs, how the
// level recovers, how it learns from a check-in, and the words shown.
//
// A heuristic, not a measurement. Each decision adds points to one running
// level, and the level halves every half-life with nothing added.

export type Kind = 'permission' | 'question' | 'plan' | 'message'

export const KINDS: readonly Kind[] = ['permission', 'question', 'plan', 'message']

export const WEIGHT: Readonly<Record<Kind, number>> = {
  permission: 1,
  question: 2,
  plan: 2,
  message: 1,
}

const LABEL: Readonly<Record<Kind, readonly [string, string]>> = {
  permission: ['permission prompt', 'permission prompts'],
  question: ['question', 'questions'],
  plan: ['plan', 'plans'],
  message: ['message', 'messages'],
}

export type Counts = Record<Kind, number>

export type Today = {
  day: string
  counts: Counts
  // Messages typed that decided nothing (a question, a remark): seen, not
  // counted.
  skipped: number
  // The highest level of the day, in points, and when it stood.
  peak: number
  peakAt: number
  sessions: string[]
}

export type PastDay = { day: string; decisions: number; peak: number }

export type Band = 'fresh' | 'steady' | 'tired' | 'fried'

// A toast raised: the band it named, when, and the reading then, so every
// session shows the same words for it.
export type Nudge = { band: Band; at: number; percent?: number }

// What the person said they felt, the level then, and the capacity after.
export type Checkin = { at: number; band: Band; points: number; capacity: number }

export type Tally = {
  shape: 2
  // The level in points as it stood at `at`; read it through `levelAt`.
  load: number
  at: number
  today: Today
  past: PastDay[]
  // The last toast any session raised, so a level that hovers at a band's
  // edge does not raise one each time it crosses.
  nudge?: Nudge
  // The capacity learned from check-ins; absent, the configured one stands.
  capacity?: number
  checkins?: Checkin[]
}

// `capacity` is the configured one: read the one in force with `capacityOf`.
export type Settings = { capacity: number; halfLifeMs: number }

export const SHAPE = 2

// Where each band starts, in percent of capacity.
export const STEADY = 30
export const TIRED = 60
export const FRIED = 90

export const BANDS: readonly Band[] = ['fresh', 'steady', 'tired', 'fried']

const RANGE: Readonly<Record<Band, readonly [number, number]>> = {
  fresh: [0, STEADY],
  steady: [STEADY, TIRED],
  tired: [TIRED, FRIED],
  fried: [FRIED, Infinity],
}

const NUDGE_EVERY_MS = 45 * 60_000
const DAY_STARTS_AT_HOUR = 4
const PAST_DAYS = 13
const SESSIONS = 200
const CHECKINS = 20
export const MIN_CAPACITY = 5
export const MAX_CAPACITY = 1000
// One check-in halves or doubles the capacity at most, so one odd day does
// not rescale every session.
const MAX_STEP = 2
// How far inside the band a check-in moves the reading, in percent.
const MARGIN = 5
// Under this many points there is too little counted to learn a capacity from.
const LEARNABLE_POINTS = 3
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

const two = (n: number): string => String(n).padStart(2, '0')

// A day runs from 04:00 to 04:00, so a late night counts with its evening.
export const dayOf = (ms: number): string => {
  const d = new Date(ms - DAY_STARTS_AT_HOUR * 3_600_000)

  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
}

const emptyCounts = (): Counts => ({
  permission: 0,
  question: 0,
  plan: 0,
  message: 0,
})

const emptyDay = (now: number): Today => ({
  day: dayOf(now),
  counts: emptyCounts(),
  skipped: 0,
  peak: 0,
  peakAt: now,
  sessions: [],
})

export const fresh = (now: number): Tally => ({
  shape: SHAPE,
  load: 0,
  at: now,
  today: emptyDay(now),
  past: [],
})

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0

const isBand = (value: unknown): value is Band => BANDS.includes(value as Band)

const isCapacity = (value: unknown): value is number =>
  typeof value === 'number' && value >= MIN_CAPACITY && value <= MAX_CAPACITY

const todayOf = (value: unknown, now: number): Today => {
  if (!isRecord(value) || typeof value.day !== 'string') {
    return emptyDay(now)
  }

  const counts = isRecord(value.counts) ? value.counts : {}

  return {
    // A field a later build of this shape added is kept as it is.
    ...value,
    day: value.day,
    counts: {
      permission: count(counts.permission),
      question: count(counts.question),
      plan: count(counts.plan),
      // The first shape called these prompts, and counted every one.
      message: count(counts.message ?? counts.prompt),
    },
    skipped: count(value.skipped),
    peak: count(value.peak),
    peakAt: count(value.peakAt) || now,
    sessions: Array.isArray(value.sessions)
      ? value.sessions.filter(id => typeof id === 'string')
      : [],
  }
}

const pastOf = (value: unknown): PastDay[] =>
  Array.isArray(value)
    ? value
        .filter(isRecord)
        .filter(day => typeof day.day === 'string')
        .map(day => ({
          day: String(day.day),
          decisions: count(day.decisions),
          peak: count(day.peak),
        }))
    : []

const checkinsOf = (value: unknown): Checkin[] =>
  Array.isArray(value)
    ? value
        .filter(isRecord)
        .filter(one => isBand(one.band) && isCapacity(one.capacity))
        .map(one => ({
          at: count(one.at),
          band: one.band as Band,
          points: count(one.points),
          capacity: one.capacity as number,
        }))
    : []

// Reads what the store holds, field by field, so a value an earlier version
// wrote carries over and a damaged one costs only its damaged part. A value
// that is no tally at all reads as a fresh one.
//
// Null for a value a later version wrote: sessions share the store and are
// not all reloaded at once, so an older one leaves such a value alone
// instead of writing over it.
export const parse = (value: unknown, now: number): Tally | null => {
  if (!isRecord(value) || typeof value.shape !== 'number') {
    return fresh(now)
  }
  if (value.shape > SHAPE) {
    return null
  }

  const checkins = checkinsOf(value.checkins)
  const { nudge, capacity, checkins: _checkins, ...rest } = value

  return {
    // A field a later build of this shape added is kept as it is.
    ...rest,
    shape: SHAPE,
    load: count(value.load),
    at: count(value.at) || now,
    today: todayOf(value.today, now),
    past: pastOf(value.past),
    ...(isRecord(nudge) && isBand(nudge.band)
      ? {
          nudge: {
            band: nudge.band,
            at: count(nudge.at),
            ...(typeof nudge.percent === 'number'
              ? { percent: count(nudge.percent) }
              : {}),
          },
        }
      : {}),
    ...(isCapacity(capacity) ? { capacity } : {}),
    ...(checkins.length > 0 ? { checkins } : {}),
  }
}

export const capacityOf = (tally: Tally, settings: Settings): number =>
  tally.capacity ?? settings.capacity

export const levelAt = (tally: Tally, now: number, halfLifeMs: number): number =>
  tally.load * 0.5 ** (Math.max(0, now - tally.at) / halfLifeMs)

export const decisionsIn = (counts: Counts): number =>
  KINDS.reduce((sum, kind) => sum + counts[kind], 0)

// Closes the day once the clock has passed into a later one. Never back: a
// session whose clock reads a moment behind another's, or another time zone,
// leaves the open day open.
export const rolled = (tally: Tally, now: number): Tally => {
  if (dayOf(now) <= tally.today.day) {
    return tally
  }

  const decisions = decisionsIn(tally.today.counts)
  const closed: PastDay = {
    day: tally.today.day,
    decisions,
    peak: tally.today.peak,
  }
  const past = decisions > 0 ? [...tally.past, closed] : tally.past

  return { ...tally, today: emptyDay(now), past: past.slice(-PAST_DAYS) }
}

const withSession = (sessions: string[], session: string): string[] =>
  sessions.includes(session) ? sessions : [...sessions, session].slice(-SESSIONS)

export const added = (
  tally: Tally,
  decision: { kind: Kind; count: number; session: string; now: number },
  halfLifeMs: number,
): Tally => {
  const { kind, session, now } = decision
  const open = rolled(tally, now)
  const load = levelAt(open, now, halfLifeMs) + WEIGHT[kind] * decision.count
  const { today } = open
  const isPeak = load >= today.peak

  return {
    ...open,
    load,
    at: now,
    today: {
      ...today,
      counts: { ...today.counts, [kind]: today.counts[kind] + decision.count },
      peak: isPeak ? load : today.peak,
      peakAt: isPeak ? now : today.peakAt,
      sessions: withSession(today.sessions, session),
    },
  }
}

// A typed message that decided nothing: noted for the day, the level as it was.
export const skipped = (tally: Tally, session: string, now: number): Tally => {
  const open = rolled(tally, now)

  return {
    ...open,
    today: {
      ...open.today,
      skipped: open.today.skipped + 1,
      sessions: withSession(open.today.sessions, session),
    },
  }
}

// Back to zero, and the next crossing is news again.
export const cleared = (tally: Tally, now: number): Tally => {
  const { nudge: _nudge, ...rest } = rolled(tally, now)

  return { ...rest, load: 0, at: now }
}

export const percentOf = (points: number, capacity: number): number =>
  Math.round((points / capacity) * 100)

export const bandOf = (percent: number): Band => {
  if (percent >= FRIED) {
    return 'fried'
  }
  if (percent >= TIRED) {
    return 'tired'
  }

  return percent >= STEADY ? 'steady' : 'fresh'
}

export const bandRank = (band: Band): number => BANDS.indexOf(band)

// The toast owed for a decision that took the tally from `before` to `after`:
// one on the way up into tired or fried, and none for a band already told of
// in the last 45 minutes, in any session.
export const nudgeFor = (
  before: Tally,
  after: Tally,
  settings: Settings,
): Nudge | null => {
  const now = after.at
  const capacity = capacityOf(after, settings)
  const was = bandOf(
    percentOf(levelAt(before, now, settings.halfLifeMs), capacity),
  )
  const percent = percentOf(after.load, capacity)
  const band = bandOf(percent)
  const last = before.nudge
  const isNews =
    last === undefined ||
    bandRank(band) > bandRank(last.band) ||
    now - last.at >= NUDGE_EVERY_MS

  return bandRank(band) > bandRank(was) && percent >= TIRED && isNews
    ? { band, at: now, percent }
    : null
}

const HOW_TO_FEEL = '/fatigue feel fresh|steady|tired|fried'

export const percentAt = (tally: Tally, now: number, settings: Settings): number =>
  percentOf(levelAt(tally, now, settings.halfLifeMs), capacityOf(tally, settings))

// How long a toast stays up: long enough to read three lines.
export const NUDGE_SHOWN_MS = 10_000

// The toast's words, from the nudge as it was raised: the session that
// crossed the line and every session that hears of it say the same thing.
// A toast is a small box under the mod's name, three lines of about forty
// characters, or in a plain terminal one line beside the prompt; what runs
// past either is cut off. These fit both.
export const nudgeText = (tally: Tally, now: number, settings: Settings): string => {
  const percent = tally.nudge?.percent ?? percentAt(tally, now, settings)
  const band = tally.nudge?.band ?? bandOf(percent)
  const decisions = decisionsIn(rolled(tally, now).today.counts)

  return `${percent}% ${band}: ${plural(decisions, ['decision', 'decisions'])} today across your sessions. Time for a break?`
}

const CELLS = 5

export const bar = (percent: number): string => {
  const filled = Math.max(0, Math.min(CELLS, Math.round((percent / 100) * CELLS)))

  return '▰'.repeat(filled) + '▱'.repeat(CELLS - filled)
}

export const statusLine = (tally: Tally, now: number, settings: Settings): string => {
  const percent = percentOf(
    levelAt(tally, now, settings.halfLifeMs),
    capacityOf(tally, settings),
  )

  // Claude Code draws the mod's name in front of this, so the text does not repeat it.
  return `${bar(percent)} ${percent}% ${bandOf(percent)}`
}

export const NEWER =
  'another session runs a newer version of this mod. /reload-plugins here to rejoin the tally.'

const tenth = (n: number): string => String(Math.round(n * 10) / 10)

const duration = (minutes: number): string => {
  const whole = Math.max(1, Math.ceil(minutes))
  const hours = Math.floor(whole / 60)
  const rest = whole % 60

  if (hours === 0) {
    return `${rest} min`
  }

  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}

// How long, with nothing added, until the level is under `percent`.
const minutesUntilUnder = (
  points: number,
  percent: number,
  capacity: number,
  halfLifeMs: number,
): number =>
  (Math.log2(points / ((percent / 100) * capacity)) * halfLifeMs) / 60_000

const timeOf = (ms: number): string => {
  const d = new Date(ms)

  return `${two(d.getHours())}:${two(d.getMinutes())}`
}

const weekdayOf = (day: string): string => {
  const [year = 0, month = 1, date = 1] = day.split('-').map(Number)

  return WEEKDAYS[new Date(year, month - 1, date).getDay()] ?? day
}

const plural = (n: number, [one, many]: readonly [string, string]): string =>
  `${n} ${n === 1 ? one : many}`

const breakdown = (counts: Counts): string =>
  KINDS.filter(kind => counts[kind] > 0)
    .map(kind => plural(counts[kind], LABEL[kind]))
    .join(', ')

// The person says how they feel, and the capacity moves the least that makes
// the reading agree: just inside the band they named, by half or double at
// most.
export const felt = (
  tally: Tally,
  band: Band,
  now: number,
  settings: Settings,
): { tally: Tally; text: string } => {
  const open = rolled(tally, now)
  const points = levelAt(open, now, settings.halfLifeMs)
  const before = capacityOf(open, settings)
  // The reading as every session shows it, so this never contradicts the
  // status line.
  const reading = percentOf(points, before)
  let capacity = before
  let text: string

  if (bandOf(reading) === band) {
    text = `That matches: the level reads ${reading}% (${band}). Capacity stays at ${tenth(before)} points.`
  } else if (points < LEARNABLE_POINTS) {
    text = `Noted that you feel ${band}, but only ${tenth(points)} points are counted right now: too little to learn from, and whatever is tiring you is not something this mod saw. Capacity stays at ${tenth(before)} points.`
  } else {
    const [from, to] = RANGE[band]
    const target = reading < from ? from + MARGIN : to - MARGIN
    const wanted = points / (target / 100)
    const least = Math.max(MIN_CAPACITY, before / MAX_STEP)
    const most = Math.min(MAX_CAPACITY, before * MAX_STEP)
    capacity = Math.round(Math.min(most, Math.max(least, wanted)) * 10) / 10
    const reads = percentOf(points, capacity)
    const short =
      bandOf(reads) === band
        ? ''
        : ' One check-in moves the capacity by half or double at most: check in again if it still feels off.'
    text =
      capacity === before
        ? `Noted that you feel ${band}, but the capacity is already as ${wanted < before ? 'low' : 'high'} as it goes, ${tenth(before)} points, so the level still reads ${reading}% (${bandOf(reading)}).`
        : `Noted: you feel ${band} at ${tenth(points)} points, which read ${reading}%. Capacity ${tenth(before)} → ${tenth(capacity)} points, so the level now reads ${reads}% (${bandOf(reads)}), in every session.${short}`
  }

  const checkin: Checkin = { at: now, band, points, capacity }

  return {
    tally: {
      ...open,
      ...(capacity === before && open.capacity === undefined ? {} : { capacity }),
      checkins: [...(open.checkins ?? []), checkin].slice(-CHECKINS),
    },
    text,
  }
}

// Forgets what check-ins taught: the configured capacity stands again.
export const unlearned = (tally: Tally): Tally => {
  const { capacity: _capacity, checkins: _checkins, ...rest } = tally

  return rest
}

export const report = (tally: Tally, now: number, settings: Settings): string => {
  const { halfLifeMs } = settings
  const open = rolled(tally, now)
  const capacity = capacityOf(open, settings)
  const points = levelAt(open, now, halfLifeMs)
  const percent = percentOf(points, capacity)
  const { today } = open
  const decisions = decisionsIn(today.counts)
  // Claude Code draws the mod's name in front of a command's reply, so the first line does not repeat it.
  const lines = [`${percent}% (${bandOf(percent)}) ${bar(percent)}`]
  const others: readonly [string, string] =
    decisions === 0 ? ['message', 'messages'] : ['other message', 'other messages']
  const unread =
    today.skipped > 0
      ? ` ${plural(today.skipped, others)} decided nothing and ${today.skipped === 1 ? 'was' : 'were'} not counted.`
      : ''

  if (decisions === 0) {
    lines.push(`Today: no decisions yet.${unread}`)
  } else {
    const sessions = plural(Math.max(1, today.sessions.length), [
      'session',
      'sessions',
    ])
    const peak = percentOf(today.peak, capacity)
    lines.push(
      `Today: ${plural(decisions, ['decision', 'decisions'])} in ${sessions} (${breakdown(today.counts)}). Peak ${peak}% at ${timeOf(today.peakAt)}.${unread}`,
    )
  }

  const targets = [TIRED, STEADY].filter(target => percent >= target)
  if (targets.length > 0) {
    const waits = targets.map(
      target =>
        `under ${target}% in about ${duration(minutesUntilUnder(points, target, capacity, halfLifeMs))}`,
    )
    lines.push(`With no new decisions: ${waits.join(', ')}.`)
  }

  const recent = open.past.slice(-7)
  if (recent.length > 0) {
    const days = recent.map(
      ({ day, decisions: n, peak }) =>
        `${weekdayOf(day)} ${n} (peak ${percentOf(peak, capacity)}%)`,
    )
    lines.push(`Earlier days: ${days.join(' · ')}`)
  }

  const checkins = plural(open.checkins?.length ?? 0, ['check-in', 'check-ins'])
  let basis = `That is a default, not yet checked against how you feel: ${HOW_TO_FEEL} teaches it.`

  if (open.capacity !== undefined) {
    basis = `Your ${checkins} moved it from the default, ${tenth(settings.capacity)}. ${HOW_TO_FEEL} adjusts it; /fatigue feel reset forgets it.`
  } else if (open.checkins !== undefined) {
    basis = `That is the default, and your ${checkins} agreed with it.`
  }

  lines.push(`Capacity: ${tenth(capacity)} points is 100%. ${basis}`)
  lines.push(
    `Counted in every Claude Code session on this computer: a permission prompt or a message that decides or directs is 1 point; a plan you rule on, or each question Claude asks you, is 2. Points halve every ${duration(halfLifeMs / 60_000)}. /fatigue reset clears the level.`,
  )

  return lines.join('\n')
}

export const USAGE = `Usage: /fatigue, /fatigue reset, ${HOW_TO_FEEL}, /fatigue feel reset`

export const easeNote = (percent: number, decisions: number): string =>
  `A note from the decision-fatigue mod the user installed, not from the user: they have made ${decisions} decisions today across their Claude sessions and stand at ${percent}% of their decision budget. Put fewer decisions to them. Where a choice is low-stakes and easy to undo, pick a sensible default and say what you picked. Batch what you must ask into one question and lead with your recommendation. Still confirm anything destructive or hard to reverse.`

// The two labels the model picks between for a typed message. The classifier's
// own prompt is fixed, so each label carries its meaning.
export const DECIDES =
  "the user's message decides: approves, rejects, picks an option, answers the assistant's question, or tells the assistant what to do"
export const DECIDES_NOTHING =
  "the user's message does not decide: asks a question, reports what they see, shares information, thanks, or thinks aloud"

const SAID_CHARS = 300
const TYPED_CHARS = 600
const TYPED_HEAD_CHARS = 250

// A long message is shown by its start and its end. Pastes arrive expanded
// in the text, and what the person asks stands before or after them.
const shortened = (typed: string): string => {
  const text = typed.trim()

  return text.length <= TYPED_CHARS
    ? text
    : `${text.slice(0, TYPED_HEAD_CHARS)} … ${text.slice(TYPED_HEAD_CHARS - TYPED_CHARS)}`
}

// What the model is shown: the message, and the end of what Claude last said,
// without which a bare "coffee" or "the second one" cannot be read as an answer.
export const framed = (said: string, typed: string): string => {
  const tail = said.trim().slice(-SAID_CHARS)
  const words = tail === '' ? '(none)' : JSON.stringify(tail)

  return `The assistant's last words: ${words}\nThe user's message: ${JSON.stringify(shortened(typed))}`
}
