import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import type { On } from 'claude-code'

import type { HudPlan } from '../types'
import {
  EMPTY_PLAN,
  EMPTY_TOKENS,
  addTokens,
  formatMoney,
  limitRows,
  monthSpan,
  planFromConfig,
  planKind,
  planLabel,
  spendForecast,
  spendLine,
  spendPercent,
} from '../hooks/plan'
import { limitName } from '../hooks/lib'
import { dispatches } from '../hooks/panels'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const NOW = Date.parse('2026-12-29T12:00:00.000Z')

const PANE_PROPS = {
  title: 'Session',
  isFocused: false,
  bodyColumns: 40,
  placement: 'dock',
  scroll: { offset: 0, bodyRows: 40 },
  view: {},
} as const

/** The windows a usage reading carries, every one null: the shape an organization billed by the token has. */
const NULL_WINDOWS = {
  five_hour: null,
  seven_day: null,
  seven_day_oauth_apps: null,
  seven_day_opus: null,
  seven_day_sonnet: null,
  seven_day_cowork: null,
  seven_day_omelette: null,
}

/** A config file as Claude Code writes it for an organization billed by the token: no plan window, a monthly cap. */
const ENTERPRISE = {
  numStartups: 12,
  oauthAccount: {
    accountUuid: 'acc-1',
    emailAddress: 'someone@example.com',
    organizationType: 'claude_enterprise',
    billingType: 'stripe_subscription_contracted',
  },
  cachedUsageUtilization: {
    fetchedAtMs: NOW - 5 * MIN,
    accountUuid: 'acc-1',
    utilization: {
      ...NULL_WINDOWS,
      extra_usage: { is_enabled: true, monthly_limit: 18000, used_credits: 664, utilization: 3.69, currency: 'USD', decimal_places: 2 },
      limits: [],
      spend: {
        used: { amount_minor: 664, currency: 'USD', exponent: 2 },
        limit: { amount_minor: 18000, currency: 'USD', exponent: 2 },
        percent: 4,
        enabled: true,
      },
    },
  },
}

/** A subscription's config: 5-hour and 7-day windows, the per-model weekly window, and the server's label for its model. */
const SUBSCRIPTION = {
  oauthAccount: { accountUuid: 'acc-2', organizationType: 'claude_max' },
  cachedUsageUtilization: {
    fetchedAtMs: NOW - 2 * MIN,
    accountUuid: 'acc-2',
    utilization: {
      ...NULL_WINDOWS,
      five_hour: { utilization: 42, resets_at: new Date(NOW + 125 * MIN).toISOString() },
      seven_day: { utilization: 7, resets_at: new Date(NOW + 3 * DAY).toISOString() },
      seven_day_overage_included: { utilization: 61.04, resets_at: new Date(NOW + 3 * DAY).toISOString() },
      limits: [{ label: 'Fable', utilization: 61, resets_at: new Date(NOW + 3 * DAY).toISOString() }],
      extra_usage: { is_enabled: false },
    },
  },
}

// ---------------------------------------------------------------- reading the config

test('an organization billed by the token: no plan window, the month spend against its cap, and never a name or an email', () => {
  const plan = planFromConfig(JSON.stringify(ENTERPRISE))!
  expect(plan).toEqual({
    hasReading: true,
    fetchedAt: NOW - 5 * MIN,
    orgType: 'claude_enterprise',
    windows: [],
    buckets: [],
    spend: { used: 6.64, cap: 180, currency: 'USD' },
  })
  expect(JSON.stringify(plan)).not.toMatch(/someone|example\.com/)
  expect(planKind([], plan, undefined)).toBe('metered')
})

test('the older extra_usage block stands in where the reading has no spend block', () => {
  const { spend: _spend, ...older } = ENTERPRISE.cachedUsageUtilization.utilization
  const config = { ...ENTERPRISE, cachedUsageUtilization: { ...ENTERPRISE.cachedUsageUtilization, utilization: older } }
  expect(planFromConfig(JSON.stringify(config))?.spend).toEqual({ used: 6.64, cap: 180, currency: 'USD' })
})

test('a subscription: its windows in the Hub order, and the per-model limit by the server label', () => {
  const plan = planFromConfig(JSON.stringify(SUBSCRIPTION))!
  expect(plan.windows.map(w => [w.kind, w.percentUsed])).toEqual([
    ['five_hour', 42],
    ['seven_day', 7],
    ['seven_day_overage_included', 61],
  ])
  expect(plan.buckets).toEqual([{ kind: 'seven_day_fable', percentUsed: 61, resetsAt: new Date(NOW + 3 * DAY).toISOString(), label: 'Fable' }])
  expect(plan.spend).toBeUndefined()
  expect(planKind([], plan, undefined)).toBe('subscription')
})

test('the per-model weekly limit named under its scope, as the server lists it beside the session and weekly ones', () => {
  const resets_at = new Date(NOW + 3 * DAY).toISOString()
  const utilization = {
    ...NULL_WINDOWS,
    five_hour: { utilization: 2, resets_at },
    seven_day: { utilization: 81, resets_at },
    limits: [
      { kind: 'session', group: 'session', percent: 2, resets_at, scope: null },
      { kind: 'weekly_all', group: 'weekly', percent: 81, resets_at, scope: null },
      { kind: 'weekly_scoped', group: 'weekly', percent: 35, resets_at, scope: { model: { id: null, display_name: 'Fable' }, surface: null } },
      // scoped to something other than a model: no name to show it by
      { kind: 'weekly_scoped', group: 'weekly', percent: 9, resets_at, scope: { model: null, surface: 'web' } },
    ],
  }
  const plan = planFromConfig(JSON.stringify({ cachedUsageUtilization: { utilization } }))!
  expect(plan.buckets).toEqual([{ kind: 'seven_day_fable', percentUsed: 35, resetsAt: resets_at, label: 'Fable' }])
  // a row of its own under the engine's two live windows
  const live = [{ kind: 'five_hour', percentUsed: 2 }, { kind: 'seven_day', percentUsed: 81 }]
  expect(limitRows(live, plan).map(l => [limitName(l.kind, l.label), l.percentUsed])).toEqual([
    ['5h', 2],
    ['7d', 81],
    ['7d fable', 35],
  ])
})

test('a reading for another account, no reading, or text that is not a config read as nothing to go by', () => {
  const switched = { ...SUBSCRIPTION, oauthAccount: { accountUuid: 'acc-3', organizationType: 'claude_team' } }
  expect(planFromConfig(JSON.stringify(switched))).toEqual({ ...EMPTY_PLAN, orgType: 'claude_team' })
  expect(planFromConfig(JSON.stringify({ oauthAccount: {} }))).toEqual(EMPTY_PLAN)
  expect(planFromConfig('{ not json')).toBeUndefined()
  expect(planFromConfig('[1, 2]')).toBeUndefined()
  // a shape this code does not know is no figure, not a crash or a NaN
  const odd = { cachedUsageUtilization: { utilization: { five_hour: { utilization: 'high' }, limits: [{ label: 7 }, null, 'Fable'], spend: { enabled: true } } } }
  expect(planFromConfig(JSON.stringify(odd))).toEqual({ ...EMPTY_PLAN, hasReading: true })
})

test('the other spellings the reading may use are read the same, and a field missing falls back', () => {
  const utilization = {
    // percent_used and resetsAt instead of utilization and resets_at; a window with no reset; one whose reset is no date
    five_hour: { percent_used: 12, resetsAt: new Date(NOW + HOUR).toISOString() },
    seven_day: { percent: 3, reset_at: new Date(NOW + DAY).toISOString() },
    seven_day_opus: { utilization: 20 },
    seven_day_sonnet: { utilization: 30, resets_at: 'soon' },
    // the per-model limit's figure in a window under it, named by its display name
    limits: [{ display_name: 'Fable 5', window: { utilization: 50 } }],
    // used and cap only under spent and cap, in credits; no currency anywhere
    spend: { enabled: true, spent: { credits: { amount_minor: 250 } }, cap: { credits: { amount_minor: 1000, exponent: 2 } } },
  }
  const plan = planFromConfig(JSON.stringify({ cachedUsageUtilization: { utilization } }))!
  expect(plan.windows).toEqual([
    { kind: 'five_hour', percentUsed: 12, resetsAt: new Date(NOW + HOUR).toISOString() },
    { kind: 'seven_day', percentUsed: 3, resetsAt: new Date(NOW + DAY).toISOString() },
    { kind: 'seven_day_opus', percentUsed: 20 },
    { kind: 'seven_day_sonnet', percentUsed: 30 },
  ])
  expect(plan.buckets).toEqual([{ kind: 'seven_day_fable_5', percentUsed: 50, label: 'Fable 5' }])
  expect(plan.spend).toEqual({ used: 2.5, cap: 10, currency: 'USD' })
  // money under spent and cap by its money field, the currency on the limit alone
  const money = { enabled: true, spent: { money: { amount_minor: 100 } }, cap: { money: { amount_minor: 900 } }, limit: { currency: 'EUR' } }
  expect(planFromConfig(JSON.stringify({ cachedUsageUtilization: { utilization: { spend: money } } }))?.spend).toEqual({ used: 1, cap: 9, currency: 'EUR' })
  // no cap at all: the amount alone
  const uncapped = { enabled: true, used: { amount_minor: 100, currency: 'USD' } }
  expect(planFromConfig(JSON.stringify({ cachedUsageUtilization: { utilization: { spend: uncapped } } }))?.spend).toEqual({ used: 1, currency: 'USD' })
  // a spend block with no amount gives way to extra_usage, here with no decimal places, cap or currency
  const older = { spend: { enabled: true, used: {} }, extra_usage: { is_enabled: true, used_credits: 300 } }
  expect(planFromConfig(JSON.stringify({ cachedUsageUtilization: { utilization: older } }))?.spend).toEqual({ used: 3, currency: 'USD' })
  // extra_usage on with no amount: no spend
  const empty = { extra_usage: { is_enabled: true } }
  expect(planFromConfig(JSON.stringify({ cachedUsageUtilization: { utilization: empty } }))?.spend).toBeUndefined()
})

test('the band says a limit has been reached, and names the cap where usage is billed by the token', () => {
  const quiet = { uncommitted: { files: 0, lines: 0 }, stale: { count: 0, memMb: 0 }, update: '' }
  expect(dispatches({ ...quiet, limit: { ms: 0, name: 'cap', resetsInMs: 2 * DAY } })[0]?.text).toBe('cap reached · resets 2d 0h')
  expect(dispatches({ ...quiet, limit: { ms: 3 * DAY, name: 'cap' } })[0]?.text).toBe('cap in ~3d 0h')
  expect(dispatches({ ...quiet, limit: { ms: 0 } })[0]?.text).toBe('5h limit reached')
})

test('a reset given in epoch seconds reads as the same moment', () => {
  const at = Math.floor((NOW + HOUR) / 1000)
  const config = { cachedUsageUtilization: { utilization: { five_hour: { utilization: 10, resets_at: at } } } }
  expect(planFromConfig(JSON.stringify(config))?.windows[0]?.resetsAt).toBe(new Date(at * 1000).toISOString())
})

// ---------------------------------------------------------------- what the session is billed by

test('the engine plan windows say subscription first; then the reading; with neither, a priced reply says metered', () => {
  const five = [{ kind: 'five_hour', percentUsed: 10 }]
  const metered = planFromConfig(JSON.stringify(ENTERPRISE))!
  expect(planKind(five, metered, 1)).toBe('subscription')
  expect(planKind([], metered, undefined)).toBe('metered')
  // an API key or a cloud provider: no reading, and a reply priced with no window on it
  expect(planKind([], EMPTY_PLAN, 0.42)).toBe('metered')
  // a gateway's spend limit is no plan window
  expect(planKind([{ kind: 'spend_limit', percentUsed: 20 }], EMPTY_PLAN, 0.42)).toBe('metered')
  expect(planKind([], EMPTY_PLAN, undefined)).toBe('unknown')
  expect(planKind([], EMPTY_PLAN, 0)).toBe('unknown')
})

test('a subscription rows: the live windows, the reading before the first reply, and the weekly Fable limit once', () => {
  const plan = planFromConfig(JSON.stringify(SUBSCRIPTION))!
  // before the first reply the engine has no window: the reading stands in
  expect(limitRows([], plan).map(l => limitName(l.kind, l.label))).toEqual(['5h', '7d', '7d fable'])
  // live windows win over the reading's, and the per-model window takes the one label
  const live = [
    { kind: 'five_hour', percentUsed: 44 },
    { kind: 'seven_day', percentUsed: 8 },
    { kind: 'seven_day_overage_included', percentUsed: 63 },
  ]
  const rows = limitRows(live, plan)
  expect(rows.map(l => [limitName(l.kind, l.label), l.percentUsed])).toEqual([
    ['5h', 44],
    ['7d', 8],
    ['7d fable', 63],
  ])
  // with no label in the reading the per-model window is still called Fable
  expect(limitRows(live, EMPTY_PLAN).map(l => limitName(l.kind, l.label))).toEqual(['5h', '7d', '7d fable'])
  // a bucket alone (no per-model window) is listed by its label
  const bucketOnly: HudPlan = { ...plan, windows: plan.windows.slice(0, 2) }
  expect(limitRows([], bucketOnly).map(l => limitName(l.kind, l.label))).toEqual(['5h', '7d', '7d fable'])
})

// ---------------------------------------------------------------- the spend and the session

test('the spend in percent and in a few characters', () => {
  expect(spendPercent({ used: 6.64, cap: 180, currency: 'USD' })).toBe(3.7)
  expect(spendPercent({ used: 6.64, currency: 'USD' })).toBeUndefined()
  expect(spendPercent({ used: 200, cap: 180, currency: 'USD' })).toBe(111.1)
  expect(formatMoney(6.64)).toBe('$6.64')
  expect(formatMoney(180)).toBe('$180')
  expect(formatMoney(6.6)).toBe('$6.60')
  expect(formatMoney(1234.5)).toBe('$1.2k')
  expect(formatMoney(6.64, 'EUR')).toBe('EUR 6.64')
})

test('the cap at the month pace: safe, hits in so long, reached, steady, learning, or no forecast without a cap', () => {
  expect(monthSpan(NOW)).toEqual({ start: Date.parse('2026-12-01T00:00:00Z'), end: Date.parse('2027-01-01T00:00:00Z') })
  // $6.64 in 28.5 days runs a $180 cap out in years: safe this month
  expect(spendForecast({ used: 6.64, cap: 180, currency: 'USD' }, NOW)).toEqual({ kind: 'safe' })
  // $171 in 28.5 days is $6 a day: the last $9 goes in a day and a half, before the month ends
  const hits = spendForecast({ used: 171, cap: 180, currency: 'USD' }, NOW)
  expect(hits?.kind).toBe('hits')
  expect(Math.round(hits?.kind === 'hits' ? hits.ms : 0)).toBe(1.5 * DAY)
  expect(spendLine(hits!)).toBe('cap in ~1d 12h')
  expect(spendLine(spendForecast({ used: 180, cap: 180, currency: 'USD' }, NOW)!)).toBe('cap reached')
  expect(spendLine(spendForecast({ used: 0, cap: 180, currency: 'USD' }, NOW)!)).toBe('nothing spent this month')
  expect(spendLine(spendForecast({ used: 5, cap: 180, currency: 'USD' }, Date.parse('2026-12-01T06:00:00Z'))!)).toBe('cap learning the pace')
  expect(spendLine({ kind: 'safe' })).toBe('cap safe this month')
  expect(spendForecast({ used: 5, currency: 'USD' }, NOW)).toBeUndefined()
  expect(spendForecast(undefined, NOW)).toBeUndefined()
})

test('the tokens add up without NaN, and the plan reads in a word', () => {
  const once = addTokens(EMPTY_TOKENS, { input_tokens: 1_200, output_tokens: 800 })
  expect(addTokens(once, { output_tokens: 200 })).toEqual({ input: 1_200, output: 1_000, since: 0 })
  expect(addTokens(once, { input_tokens: 5 })).toEqual({ input: 1_205, output: 800, since: 0 })
  expect(planLabel('claude_enterprise')).toBe('Enterprise')
  expect(planLabel('claude_team')).toBe('Team')
  expect(planLabel('')).toBe('API')
})

// ---------------------------------------------------------------- the Hub

/** Answers the HUD's state reads with `values` by key, the rest as stored. */
function seed(on: On, values: Record<string, unknown>): void {
  on('state.get', ($, e, next) => (e.key in values ? { value: { value: values[e.key], version: 1 } } : next(e)))
}

const META = {
  cwd: 'C:/work/site',
  home: '',
  id: '',
  name: '',
  remote: '',
  model: 'claude-opus-5-5',
  effort: 'high',
  version: '2.1.358',
  hudVersion: '1.2.0',
  latest: '',
  committedAt: 0,
  startedAt: NOW - 2 * HOUR,
  turns: 9,
  minute: Math.floor(NOW / MIN),
}

test('billed by the token, Plan Status shows the plan, the cap and the tokens in place of the 5h and 7d limits', async ($, on) => {
  mock.clock(on, { now: NOW })
  seed(on, {
    meta: META,
    usage: { tokens: 240_000, window: 1_000_000, percent: 24, costUsd: 12.5, limits: [] },
    plan: planFromConfig(JSON.stringify(ENTERPRISE)),
    tokens: { input: 1_200_000, output: 85_000, since: NOW - 2 * HOUR },
  })
  const ui = await $.ui.mount({ plugin: 'session-hud', surface: 'terminal', component: 'Pane', requestId: 'session-hud', props: PANE_PROPS })
  // a stop of its own on the line, under CLAUDE's model and effort
  expect((await ui.find({ key: 'plan-station' }))?.text).toBe(' ○━ Plan Status')
  const rows = await Promise.all(['plan-kind', 'spend', 'tokens-io'].map(key => ui.find({ key })))
  expect(rows.map(r => r?.text)).toEqual([
    'Enterprise · read 5m ago',
    // 3.7% of ten cells rounds to none, as a limit's meter does
    'cap ▱▱▱▱▱▱▱▱▱▱   4%  $6.64/$180',
    'tokens in 1.2M · out 85k',
  ])
  // the session's cost is on its own station, and the cache's tokens are not shown
  expect(await ui.find({ key: 'burn' })).toBeUndefined()
  expect(await ui.find({ key: 'tokens-cache' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /\$12\.50/ })).toBeDefined()
  // the rows ride the track: four columns less than the pane
  for (const row of rows) expect((row?.text ?? '').length).toBeLessThanOrEqual(PANE_PROPS.bodyColumns - 4)
  expect(await ui.find({ type: 'Text', text: /^5h / })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'No limit reading yet.' })).toBeUndefined()
  // ARIA forecasts the cap at the month's pace, quiet while it is safe
  expect((await ui.find({ key: 'aria-forecast' }))?.text).toBe('cap safe this month')
  await ui.unmount()
})

test('a cap the month pace runs out turns ARIA watchful and goes on the band', async ($, on) => {
  mock.clock(on, { now: NOW })
  const plan: HudPlan = { ...planFromConfig(JSON.stringify(ENTERPRISE))!, spend: { used: 171, cap: 180, currency: 'USD' } }
  seed(on, { meta: META, usage: { tokens: 100_000, window: 1_000_000, percent: 10, costUsd: 3, limits: [] }, plan })
  const ui = await $.ui.mount({ plugin: 'session-hud', surface: 'terminal', component: 'Pane', requestId: 'session-hud', props: PANE_PROPS })
  expect((await ui.find({ key: 'spend' }))?.text).toBe('cap ▰▰▰▰▰▰▰▰▰▰  95%  $171/$180')
  expect((await ui.find({ key: 'aria-forecast' }))?.text).toBe('cap in ~1d 12h')
  expect((await ui.find({ key: 'aria-mood' }))?.text).toBe('ARIA · Time to /compact')
  expect((await ui.find({ key: 'dispatch' }))?.text).toMatch(/^▸ cap in ~1d 12h · resets 2d 12h/)
  await ui.unmount()
})

test('on a subscription Plan Status keeps the 5h and 7d limits and adds the weekly Fable limit', async ($, on) => {
  mock.clock(on, { now: NOW })
  seed(on, {
    meta: META,
    usage: {
      tokens: 240_000,
      window: 1_000_000,
      percent: 24,
      costUsd: 12.5,
      limits: [
        { kind: 'five_hour', percentUsed: 42, resetsAt: new Date(NOW + 125 * MIN).toISOString() },
        { kind: 'seven_day', percentUsed: 7, resetsAt: new Date(NOW + 3 * DAY + 4 * HOUR).toISOString() },
      ],
    },
    plan: planFromConfig(JSON.stringify(SUBSCRIPTION)),
  })
  const ui = await $.ui.mount({ plugin: 'session-hud', surface: 'terminal', component: 'Pane', requestId: 'session-hud', props: PANE_PROPS })
  expect((await ui.find({ key: 'plan-station' }))?.text).toBe(' ○━ Plan Status')
  expect((await ui.find({ type: 'Text', text: /^5h / }))?.text).toMatch(/^5h ▰+▱+  42%  ↻ 2h 05m$/)
  expect((await ui.find({ type: 'Text', text: /^7d ▰/ }))?.text).toMatch(/^7d ▰*▱+   7%  ↻ 3d 4h$/)
  expect((await ui.find({ type: 'Text', text: /^7d fable / }))?.text).toBe('7d fable ▰▰▰▰▰▰▱▱▱▱  61%  ↻ 3d 0h')
  expect(await ui.find({ key: 'plan-kind' })).toBeUndefined()
  expect((await ui.find({ key: 'aria-forecast' }))?.text).toBe('5h learning the pace')
  await ui.unmount()
})

/** Whether `path` is Claude Code's config file, in either kind of slash: the engine hands Windows paths over with backslashes. */
const isConfig = (path: string): boolean => path.replaceAll('\\', '/').endsWith('/.claude.json')

/** Answers what `/hud` and its meta tick ask beside the files: registered before the test's first call on `$`. */
function stubHud(on: On): void {
  on('process.run', () => ({ value: { exitCode: 128, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.cwd', () => ({ value: 'C:\\work\\site' }))
  on('session.turns', () => ({ value: 3 }))
}

/** Runs `/hud`, whose meta tick reads the plan as session.start's does. */
async function openHud($: Engine): Promise<void> {
  await $.command.run({ command: 'hud', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 200 } })
}

test('the meta tick reads the plan from the config file, and every reply adds its tokens', async ($, on) => {
  mock.clock(on, { now: NOW })
  stubHud(on)
  on('turn.complete', () => ({ text: '' }))
  on('env.get', ($, e) => ({ value: e.name === 'USERPROFILE' ? 'C:\\Users\\me' : undefined }))
  on('session.authorize', () => ({ value: { handle: 'h', kind: 'bearer' } }))
  const asked: string[] = []
  on('fs.stat', ($, e) => {
    if (!isConfig(e.path)) throw new Error('ENOENT')
    return { value: { kind: 'file', size: 1, mtimeMs: NOW - MIN, isLink: false } } as never
  })
  on('fs.read', ($, e) => {
    if (!isConfig(e.path)) throw new Error('ENOENT')
    asked.push(e.path.replaceAll('\\', '/'))
    return { value: JSON.stringify(ENTERPRISE) }
  })
  await openHud($)
  expect(asked).toEqual(['C:/Users/me/.claude.json'])
  // the file unchanged, the next tick parses nothing
  await openHud($)
  expect(asked.length).toBe(1)
  const reply = { reason: 'answer', answer: 'done', durationMs: 1_000, isAborted: false, turnId: 't1' } as const
  const usage = { input_tokens: 12_000, output_tokens: 8_000, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 4_000, model: 'claude-opus-5-5' }
  await $.turn.complete({ ...reply, usage })
  // a subagent's reply counts too, as the session's cost counts it
  await $.turn.complete({ ...reply, turnId: 't2', agentId: 'a1', usage: { ...usage, input_tokens: 3_000 } } as never)
  const ui = await $.ui.mount({ plugin: 'session-hud', surface: 'terminal', component: 'Pane', requestId: 'session-hud', props: PANE_PROPS })
  expect((await ui.find({ key: 'plan-kind' }))?.text).toBe('Enterprise · read 5m ago')
  expect((await ui.find({ key: 'spend' }))?.text).toBe('cap ▱▱▱▱▱▱▱▱▱▱   4%  $6.64/$180')
  expect((await ui.find({ key: 'tokens-io' }))?.text).toBe('tokens in 15k · out 16k')
  await ui.unmount()
})

test('a session on an API key takes no plan from a login kept in the config file', async ($, on) => {
  mock.clock(on, { now: NOW })
  // a reply priced with no plan window on it
  seed(on, { usage: { window: 200_000, limits: [], costUsd: 0.42 } })
  stubHud(on)
  on('env.get', ($, e) => ({ value: e.name === 'USERPROFILE' ? 'C:\\Users\\me' : undefined }))
  on('session.authorize', () => ({ value: { handle: 'h', kind: 'api-key' } }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1, mtimeMs: NOW - MIN, isLink: false } }) as never)
  let reads = 0
  on('fs.read', ($, e) => {
    if (!isConfig(e.path)) throw new Error('ENOENT')
    reads++
    return { value: JSON.stringify(SUBSCRIPTION) }
  })
  await openHud($)
  // the file was read, and its subscription login set aside: the key is what the session is billed by
  expect(reads).toBe(1)
  const ui = await $.ui.mount({ plugin: 'session-hud', surface: 'terminal', component: 'Pane', requestId: 'session-hud', props: PANE_PROPS })
  // no reading to date it by
  expect((await ui.find({ key: 'plan-kind' }))?.text).toBe('API')
  expect(await ui.find({ type: 'Text', text: /^7d fable / })).toBeUndefined()
  await ui.unmount()
})
