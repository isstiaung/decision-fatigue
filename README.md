# decision-fatigue

A Claude Code mod that tracks how much deciding you have done across all your Claude Code sessions and shows it as one decision-fatigue level.

Every session that loads the mod adds to the same tally, so the level reflects the whole day, not one conversation.

https://github.com/user-attachments/assets/d8dd8c38-d305-4569-b26d-46cfc8598434

The video is 48 seconds and has no sound; the words on screen carry it. It shows two terminal sessions on a sample working day: the level rises from 5% to 12% as a command is allowed and a plan approved, reads the same in the second session, and reaches 62% tired after Claude asks a question. The second session then shows the nudge, `/fatigue` prints the day's report, and a check-in brings the reading to 55%.

## What you see

- **Status line**, in every session: `decision-fatigue: ▰▰▱▱▱ 42% steady`. It refreshes each minute, so decisions made in other sessions show up and the level drops as you rest.
- **`/fatigue`**: the level, today's decisions by kind and by number of sessions, the day's peak, how long until the level recovers, and earlier days.
- **`/fatigue feel fresh|steady|tired|fried`**: tell it how you actually feel. If the reading disagrees, the capacity moves just enough to agree, for every session. One check-in halves or doubles the capacity at most, so one odd day does not rescale everything. `/fatigue feel reset` forgets what it learned.
- **`/fatigue reset`**: clears the level to 0%. Today's counts are kept.
- **A toast** when the level crosses into `tired` (60%) or `fried` (90%), shown in every open session within a minute, at most once per band every 45 minutes.

## How it counts

This is a heuristic, not a measurement.

| Decision | Points |
| --- | --- |
| A permission prompt put to you | 1 |
| A message you type that decides or directs | 1 |
| A plan put to you for approval | 2 |
| Each question Claude asks you through its question dialog | 2 |

Points add to one running level, and the level halves every 60 minutes with nothing added. 40 points is 100% until you teach it otherwise. The bands are `fresh` (under 30%), `steady`, `tired` (60%) and `fried` (90%). A day runs from 04:00 to 04:00.

What is not a decision:

- **A message that only asks, remarks or reports.** "Why did that fail?" or "thanks" is noted and not counted. A small, fast model call reads each message you type, beside the end of what Claude last said, and labels it. That is the one place the mod uses a model; everything else is arithmetic. The call uses a little of your usage per message. Turn it off in the settings and every typed message counts.
- **Anything decided for you.** A permission that a rule, a mode or auto mode's classifier settles never reaches you and is not counted.
- **A dialog you opened yourself**, such as `/config`.
- **Slash commands and prompts a machine made**: scheduled tasks, background notifications, `claude -p` runs and other sessions with nobody at them.

## What leaves your computer

- **The tally stays local.** Counts, the level and your check-ins are kept in one file under `~/.claude/plugins/store/` on this computer. The mod has no server and sends the tally nowhere.
- **Each message you type is sent to a Claude model to be labelled.** To tell a decision from a remark, the mod sends the start and end of the message (up to 600 characters), with the last 300 characters of what Claude said before it, to a small Claude model through your own Claude Code account. That text is already going to Claude as your prompt; this is a second, separate call. Turn off "Tell decisions from remarks" in the settings and the mod makes no model calls at all.

## How a check-in teaches it

The level is a percentage: points counted right now, divided by your capacity. The points are counted; the capacity is a guess, 40 by default. `/fatigue feel fresh|steady|tired|fried` corrects the guess. It changes one number, the capacity, and never the points.

```mermaid
flowchart TD
    A["You run /fatigue feel tired"] --> B["Reading now = points / capacity<br/>16 / 40 = 40%, steady"]
    B --> C{"Is the reading in the<br/>band you named?"}
    C -- "yes" --> D["Capacity stays.<br/>The check-in is kept as agreement."]
    C -- "no" --> E{"At least 3 points<br/>counted right now?"}
    E -- "no" --> F["Capacity stays.<br/>Too little counted to learn from."]
    E -- "yes" --> G["Aim just inside the band you named,<br/>5% in from its nearer edge.<br/>Tired is 60 to 90%, so aim for 65%"]
    G --> H["New capacity = points / target<br/>16 / 0.65 = 24.6"]
    H --> I["Limit the move: at most half or double<br/>the old capacity, and within 5 to 1000"]
    I --> J["Saved in the shared tally.<br/>Every session now reads 65%, tired"]
```

- **Which way it moves.** Saying you feel more tired than the reading lowers the capacity, so the same points read higher. Saying you feel fresher raises it.
- **How far.** The least that makes the reading agree: 5% inside the band you named, from the side the reading was on. A reading of 40% and `feel tired` aims for 65%; a reading of 95% and `feel tired` aims for 85%.
- **The limit.** One check-in halves or doubles the capacity at most. If that is not enough to reach the band you named, the reply says so and a second check-in finishes the move.
- **It lasts.** The learned capacity replaces the default in every session, today and on later days, until another check-in moves it or `/fatigue feel reset` forgets it.
- **What it is not.** There is no model here and no averaging: each check-in adjusts the capacity from where it stands. The last 20 check-ins are kept in the tally, and `/fatigue` says how many you have made.

## Across sessions

- **One tally.** Sessions write to one store with a compare-and-set, so decisions made in two sessions at the same moment both land.
- **Which sessions.** Terminal sessions count, once the mod is installed at user scope; that is tested with several sessions writing at once. Sessions in the desktop app, in an editor, and driven from a phone on this computer are built to count the same way but have not been tested. A session that was already open when you installed it joins after `/reload-plugins` or a restart.
- **Updates.** Sessions reload one by one. Each shape of the tally has a store key of its own, so a session still running an older build cannot write over a newer build's tally; it keeps counting into its own until it reloads.
- **Not seen.** Chats on claude.ai, the mobile app's own chats, cloud sessions and other computers keep no tally here.
- **Separate tallies.** A session started with `--plugin-dir` shares a tally with other such sessions, separate from the installed mod's.

## Settings

Set these in `/config` once the mod is installed.

| Setting | Default | What it does |
| --- | --- | --- |
| Capacity | 40 | How many points read as 100%, until `/fatigue feel` teaches it. |
| Recovery half-life (minutes) | 60 | How fast the level drops. |
| Tell decisions from remarks | on | One small model call per typed message. Off, every typed message counts. |
| Ask Claude to ease off when tired | off | At 60% and above, adds a hidden note to your prompts, at most once every 20 minutes per session, asking Claude to pick sensible defaults and ask you less. |

## Install

At the prompt of a terminal session:

```
/plugin install decision-fatigue --marketplace isstiaung/decision-fatigue
```

Answer `y` to add the marketplace, then pick the user scope so every session loads the mod. From a shell, the same line is `claude plugin install decision-fatigue --marketplace isstiaung/decision-fatigue`.

Sessions that were already open join after `/reload-plugins` or a restart.

## Develop

- `hooks/fatigue.ts`: the model. What a decision costs, how the level recovers, how a check-in moves the capacity, and the text shown.
- `hooks/register.ts`: the hooks. It listens for decisions and writes them to the mod's store, which sessions share.
- `hooks/register.test.ts`: the tests.

To run it from a working copy instead of the installed one, in one session:

```sh
claude --plugin-dir /path/to/decision-fatigue
```

To check a change:

```sh
claude plugin validate .
claude plugin test .
```
