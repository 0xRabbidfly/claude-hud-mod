/**
 * What the session is billed by, and the figures that go with it.
 *
 * The engine tells a person's mod no plan type (`$.session.identity()` is refused to it), and no
 * usage reading but the 5-hour and 7-day windows on a subscription. Claude Code itself keeps a
 * copy of the claude.ai usage reading in its config file (`~/.claude.json`,
 * `cachedUsageUtilization`, beside the login record `oauthAccount`), refreshed as it fetches
 * one. That copy holds what the HUD cannot get otherwise: a per-model weekly limit (Fable) on a
 * subscription, and the month's spend against its cap where an organization pays by the token.
 * The file is undocumented, so every field is checked before use, and a shape this code does
 * not know reads as nothing. Only the plan and usage fields are read: never a name or an email.
 *
 * Then the arithmetic the Hub draws from it: which kind of plan the session is on, its limit
 * rows, the spend meter, the month's pace against the cap, the session's burn rate and its token
 * totals. Nothing here touches the engine.
 */
import type { HudLimit, HudPlan, HudSpend, HudTokens } from '../types'
import type { LimitForecast } from './aria'
import { formatSpan } from './lib'

/** The plan before any reading: nothing to go by. */
export const EMPTY_PLAN: HudPlan = { hasReading: false, fetchedAt: 0, orgType: '', windows: [], buckets: [] }

/** No tokens counted yet. */
export const EMPTY_TOKENS: HudTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, since: 0 }

/**
 * The window the engine keeps a per-model weekly limit in: Fable's, on a plan that has one. The
 * engine calls it overage-included; the model's name comes from the server, in the reading.
 */
export const MODEL_WEEKLY = 'seven_day_overage_included'

/** The model a per-model weekly limit is taken to be for while the reading names none: the one the server names today. */
export const MODEL_WEEKLY_LABEL = 'Fable'

/** The reading's windows the Hub shows, in its order; the others it carries (a product's own, a promotion's) are left out. */
const WINDOWS = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', MODEL_WEEKLY] as const

const DAY_MS = 24 * 60 * 60_000

type Fields = Record<string, unknown>

const isFields = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v)
const numberIn = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const textIn = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)

/** A reset time as ISO 8601: an ISO string kept as it is, epoch seconds turned into one; undefined for anything else. */
function resetIn(v: unknown): string | undefined {
  const seconds = numberIn(v)
  if (seconds !== undefined) return new Date(seconds * 1000).toISOString()
  const text = textIn(v)
  return text !== undefined && !Number.isNaN(Date.parse(text)) ? text : undefined
}

/**
 * One window of the reading as a limit: `{ utilization, resets_at }`, utilization a percent
 * (0-100, as the reading gives it), rounded to one decimal as the engine rounds its own windows.
 * Undefined for a window with no figure, which the reading writes `null` where the plan has none.
 */
function windowIn(kind: string, value: unknown, label?: string): HudLimit | undefined {
  if (!isFields(value)) return undefined
  const percent = numberIn(value.utilization) ?? numberIn(value.percent_used) ?? numberIn(value.percent)
  if (percent === undefined) return undefined
  const resetsAt = resetIn(value.resets_at) ?? resetIn(value.resetsAt) ?? resetIn(value.reset_at)
  return {
    kind,
    percentUsed: Math.round(percent * 10) / 10,
    ...(resetsAt === undefined ? {} : { resetsAt }),
    ...(label === undefined ? {} : { label }),
  }
}

/**
 * One entry of the reading's list of per-model limits, which names its model by a label the
 * server supplies (`Fable`): its window, keyed `seven_day_<label>`. Undefined for an entry with
 * no label or no figure. The figure may sit on the entry itself or in a `window` under it.
 */
function bucketIn(entry: unknown): HudLimit | undefined {
  if (!isFields(entry)) return undefined
  const label = textIn(entry.label) ?? textIn(entry.display_name) ?? textIn(entry.name) ?? textIn(entry.model)
  if (label === undefined) return undefined
  const kind = `seven_day_${label.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`
  return windowIn(kind, isFields(entry.window) ? entry.window : entry, label)
}

/** An amount as the reading writes money, `{ amount_minor, exponent }`: 664 at exponent 2 is 6.64. */
function amountIn(v: unknown): number | undefined {
  if (!isFields(v)) return undefined
  const minor = numberIn(v.amount_minor)
  return minor === undefined ? undefined : minor / 10 ** (numberIn(v.exponent) ?? 2)
}

/**
 * The month's spend against the cap, where usage credits are on: from the reading's `spend`
 * block, or failing that its older `extra_usage` one. Undefined where neither is on.
 */
function spendIn(u: Fields): HudSpend | undefined {
  const s = u.spend
  if (isFields(s) && s.enabled === true) {
    const spent = isFields(s.spent) ? s.spent : {}
    const capped = isFields(s.cap) ? s.cap : {}
    const used = amountIn(s.used) ?? amountIn(spent.money) ?? amountIn(spent.credits)
    const cap = amountIn(s.limit) ?? amountIn(capped.money) ?? amountIn(capped.credits)
    const currency = (isFields(s.used) ? textIn(s.used.currency) : undefined) ?? (isFields(s.limit) ? textIn(s.limit.currency) : undefined) ?? 'USD'
    if (used !== undefined) return { used, ...(cap === undefined ? {} : { cap }), currency }
  }
  const x = u.extra_usage
  if (isFields(x) && x.is_enabled === true) {
    const scale = 10 ** (numberIn(x.decimal_places) ?? 2)
    const used = numberIn(x.used_credits)
    const cap = numberIn(x.monthly_limit)
    if (used !== undefined) return { used: used / scale, ...(cap === undefined ? {} : { cap: cap / scale }), currency: textIn(x.currency) ?? 'USD' }
  }
  return undefined
}

/**
 * The plan from the text of Claude Code's config file: the login's organization type, and the
 * cached usage reading's windows, per-model limits and spend. Undefined for text that is not a
 * JSON object. A reading cached for another account than the login's (a switched login) is not
 * this one's, so the plan then has no reading.
 */
export function planFromConfig(text: string): HudPlan | undefined {
  let config: unknown
  try {
    config = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isFields(config)) return undefined
  const account = isFields(config.oauthAccount) ? config.oauthAccount : {}
  const cached = isFields(config.cachedUsageUtilization) ? config.cachedUsageUtilization : {}
  const owner = textIn(cached.accountUuid)
  const login = textIn(account.accountUuid)
  const isOwn = owner === undefined || login === undefined || owner === login
  const u = isOwn && isFields(cached.utilization) ? cached.utilization : undefined
  const orgType = textIn(account.organizationType) ?? ''
  if (u === undefined) return { ...EMPTY_PLAN, orgType }
  const spend = spendIn(u)
  return {
    hasReading: true,
    fetchedAt: numberIn(cached.fetchedAtMs) ?? 0,
    orgType,
    windows: WINDOWS.flatMap(kind => windowIn(kind, u[kind]) ?? []),
    buckets: Array.isArray(u.limits) ? u.limits.flatMap(entry => bucketIn(entry) ?? []) : [],
    ...(spend === undefined ? {} : { spend }),
  }
}

/**
 * What the session is billed by: `subscription` where plan limits apply, `metered` where it is
 * billed by the token, `unknown` before anything says.
 */
export type PlanKind = 'subscription' | 'metered' | 'unknown'

/**
 * Which kind of plan the session is on. A subscription when the engine reports a 5-hour or
 * 7-day window, or the reading has a figure for any plan window. Metered when the reading has
 * none, or with no reading to go by (an API key, a cloud provider, a gateway) once a reply has
 * been priced with no window on it. Unknown until then.
 */
export function planKind(limits: readonly HudLimit[], plan: HudPlan, costUsd: number | undefined): PlanKind {
  if (limits.some(l => l.kind === 'five_hour' || l.kind === 'seven_day')) return 'subscription'
  if (plan.hasReading) return plan.windows.length > 0 || plan.buckets.length > 0 ? 'subscription' : 'metered'
  return (costUsd ?? 0) > 0 ? 'metered' : 'unknown'
}

/**
 * A subscription's limit rows: the engine's live windows, then those the reading has that the
 * engine has not reported yet (before the first reply), then the reading's per-model limits. The
 * per-model weekly window carries the server's label: the one per-model limit's when the reading
 * lists exactly one (which is then not listed twice), else `MODEL_WEEKLY_LABEL`.
 */
export function limitRows(live: readonly HudLimit[], plan: HudPlan): HudLimit[] {
  const rows = [...live, ...plan.windows.filter(w => !live.some(l => l.kind === w.kind))]
  const weekly = rows.findIndex(l => l.kind === MODEL_WEEKLY)
  const only = plan.buckets.length === 1 ? plan.buckets[0] : undefined
  if (weekly >= 0) rows[weekly] = { ...rows[weekly]!, label: only?.label ?? rows[weekly]!.label ?? MODEL_WEEKLY_LABEL }
  const buckets = weekly >= 0 && only !== undefined ? [] : plan.buckets.filter(b => !rows.some(r => r.kind === b.kind))
  return [...rows, ...buckets]
}

/** The spend as a percent of its cap, to one decimal (past 100 once over it); undefined with no cap. */
export function spendPercent(spend: HudSpend | undefined): number | undefined {
  if (spend?.cap === undefined || spend.cap <= 0) return undefined
  return Math.round((spend.used / spend.cap) * 1000) / 10
}

/**
 * An amount of money in a few characters: `$6.64`, `$180` for a whole one, `$1.2k` from a
 * thousand up; another currency by its code, `EUR 6.64`.
 */
export function formatMoney(amount: number, currency = 'USD'): string {
  const lead = currency === 'USD' ? '$' : `${currency} `
  if (amount >= 1000) return `${lead}${Number((amount / 1000).toFixed(1))}k`
  return `${lead}${Number.isInteger(amount) ? amount : amount.toFixed(2)}`
}

/**
 * The window a monthly cap is taken to run over: the calendar month in UTC, from `now`'s
 * month's first moment to the next one's. The reading gives no reset time for the cap.
 */
export function monthSpan(now: number): { start: number; end: number } {
  const d = new Date(now)
  return { start: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1), end: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) }
}

/**
 * When the month's spend reaches its cap, at the month's pace so far (the spend over the time
 * since the month began): `hits` now once at or past it, `steady` with nothing spent, `learning`
 * in the month's first day, `safe` when the month ends first, else `hits` with the milliseconds
 * until it does. Undefined with no cap.
 */
export function spendForecast(spend: HudSpend | undefined, now: number): LimitForecast | undefined {
  if (spend?.cap === undefined || spend.cap <= 0) return undefined
  if (spend.used >= spend.cap) return { kind: 'hits', ms: 0 }
  if (spend.used <= 0) return { kind: 'steady' }
  const { start, end } = monthSpan(now)
  if (now - start < DAY_MS) return { kind: 'learning' }
  const ms = (spend.cap - spend.used) / (spend.used / (now - start))
  return now + ms >= end ? { kind: 'safe' } : { kind: 'hits', ms }
}

/**
 * The cap's forecast in words, ARIA's second row where usage is billed by the token: `cap in
 * ~12d 4h`, `cap reached`, `cap safe this month`, `nothing spent this month`, or `cap learning
 * the pace` in the month's first day.
 */
export function spendLine(forecast: LimitForecast): string {
  if (forecast.kind === 'hits') return forecast.ms <= 0 ? 'cap reached' : `cap in ~${formatSpan(forecast.ms)}`
  if (forecast.kind === 'safe') return 'cap safe this month'
  if (forecast.kind === 'steady') return 'nothing spent this month'
  return 'cap learning the pace'
}

/**
 * The session's cost an hour so far, in dollars. Undefined with no cost, and in the session's
 * first five minutes, when a single reply would read as a rate.
 */
export function burnRate(costUsd: number | undefined, startedAt: number, now: number): number | undefined {
  if (costUsd === undefined || startedAt <= 0 || now - startedAt < 5 * 60_000) return undefined
  return costUsd / ((now - startedAt) / 3_600_000)
}

/** `total` with one reply's API usage added; a field the usage leaves out counts as none, never NaN. */
export function addTokens(
  total: HudTokens,
  usage: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number },
): HudTokens {
  return {
    ...total,
    input: total.input + (usage.input_tokens || 0),
    output: total.output + (usage.output_tokens || 0),
    cacheRead: total.cacheRead + (usage.cache_read_input_tokens || 0),
    cacheWrite: total.cacheWrite + (usage.cache_creation_input_tokens || 0),
  }
}

/**
 * The plan in a word for the Hub: the organization's (`claude_enterprise` → `Enterprise`), or
 * `API` where no organization's plan applies (a key, a cloud provider, a gateway).
 */
export function planLabel(orgType: string): string {
  const name = orgType.replace(/^claude_/, '').replaceAll('_', ' ').trim()
  return name === '' ? 'API' : name.charAt(0).toUpperCase() + name.slice(1)
}
