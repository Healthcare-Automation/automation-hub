/**
 * Pure aggregation for the Outreach dashboard. No I/O, no clock reads: every function takes the
 * rows (from lib/outreachQueries.ts) and an explicit `nowMs`, so the KPI cards, the charts and the
 * Emails/Prospects lists all derive from the same tested rules and cannot drift apart.
 *
 * Ground rules, all enforced here rather than in components:
 *  - Reporting days are KST calendar days (UTC+9, no DST).
 *  - A recorded send needs positive evidence, not just a sent_at: the sender writes sent_at to
 *    claim a row before SMTP, so a timestamp on its own is an unconfirmed attempt (classifyEmail).
 *  - "Prospect" means company. Replies are attributed by company_id, since manually logged replies
 *    can have a null contact_id / email_id.
 *  - `null` always means "source unavailable" and is never rendered as zero.
 */

export const REPORTING_TZ_LABEL = 'KST'
const KST_OFFSET_MS = 9 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export type PeriodKey = '7d' | '30d' | '90d' | 'all'
export const PERIOD_KEYS: PeriodKey[] = ['7d', '30d', '90d', 'all']
export const PERIOD_LABEL: Record<PeriodKey, string> = {
  '7d': '7 days', '30d': '30 days', '90d': '90 days', all: 'All time',
}
const PERIOD_DAYS: Record<Exclude<PeriodKey, 'all'>, number> = { '7d': 7, '30d': 30, '90d': 90 }

export const DEFAULT_PERIOD: PeriodKey = '30d'

export type OutreachViewKey = 'overview' | 'emails' | 'prospects'
export function isOutreachViewKey(v: unknown): v is OutreachViewKey {
  return v === 'overview' || v === 'emails' || v === 'prospects'
}

export function isPeriodKey(v: unknown): v is PeriodKey {
  return typeof v === 'string' && (PERIOD_KEYS as string[]).includes(v)
}

// ---------------------------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------------------------

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i

/**
 * Parses the timestamp shapes that actually occur in the mirror: ISO with an offset
 * (emails.sent_at is TEXT written by Python isoformat()), Postgres `::text` output
 * ("2026-10-06 12:04:31+00"), and SQLite's naive "YYYY-MM-DD HH:MM:SS", which is UTC by SQLite
 * convention. Anything else (empty, date-only, junk, impossible dates) is null so the caller can
 * report it as a coverage gap instead of silently placing it on a wrong day.
 */
export function parseTimestamp(value: string | Date | null | undefined): number | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) {
    const t = value.getTime()
    return Number.isFinite(t) ? t : null
  }
  const m = TS_RE.exec(String(value).trim())
  if (!m) return null
  const [, y, mo, d, h, mi, s, frac, tz] = m
  const year = Number(y), month = Number(mo), day = Number(d)
  const hour = Number(h), minute = Number(mi), second = s ? Number(s) : 0
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return null
  const ms = frac ? Math.floor(Number(`0.${frac}`) * 1000) : 0
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, ms)
  // Date.UTC rolls 2026-02-31 over into March; reject instead of accepting a shifted day.
  const check = new Date(utc)
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null
  let offsetMin = 0
  if (tz && tz.toUpperCase() !== 'Z') {
    const sign = tz[0] === '-' ? -1 : 1
    const digits = tz.slice(1).replace(':', '')
    const oh = Number(digits.slice(0, 2)), om = digits.length > 2 ? Number(digits.slice(2, 4)) : 0
    if (oh > 14 || om > 59) return null
    offsetMin = sign * (oh * 60 + om)
  }
  return utc - offsetMin * 60 * 1000
}

/** KST calendar day ("YYYY-MM-DD") that an instant falls on. */
export function kstDayKey(ms: number): string {
  return new Date(ms + KST_OFFSET_MS).toISOString().slice(0, 10)
}

/** The instant a KST calendar day starts (00:00 KST). */
export function kstDayStartMs(dayKey: string): number {
  return Date.parse(`${dayKey}T00:00:00Z`) - KST_OFFSET_MS
}

function addDays(dayKey: string, n: number): string {
  return new Date(Date.parse(`${dayKey}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10)
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS)
}

/** "Oct 6" or "Oct 6, 2026". Hand-rolled so server and browser render identical text. */
export function formatDay(dayKey: string, withYear = false): string {
  const [y, m, d] = dayKey.split('-').map(Number)
  return `${MONTHS[m - 1]} ${d}${withYear ? `, ${y}` : ''}`
}

/** "Oct 6, 2026, 21:04 KST" for an instant. */
export function formatKstDateTime(ms: number): string {
  const iso = new Date(ms + KST_OFFSET_MS).toISOString()
  return `${formatDay(iso.slice(0, 10), true)}, ${iso.slice(11, 16)} ${REPORTING_TZ_LABEL}`
}

export function formatAge(fromMs: number, nowMs: number): string {
  const min = Math.max(0, Math.round((nowMs - fromMs) / 60000))
  if (min < 1) return 'just now'
  if (min < 60) return `${min} min ago`
  const h = Math.round(min / 60)
  if (h < 48) return `${h} h ago`
  return `${Math.round(h / 24)} days ago`
}

export interface Period {
  key: PeriodKey
  /** Inclusive lower bound, or null for all time (no lower bound). */
  startMs: number | null
  /** Inclusive upper bound: the moment the page data was generated. */
  endMs: number
  /** First and last KST day charted. For all time this starts at the earliest recorded activity. */
  startDay: string
  endDay: string
  /** e.g. "Oct 6 to Oct 12, 2026 KST", or "All time: Oct 6 to Oct 12, 2026 KST". */
  rangeLabel: string
}

/**
 * N-day periods are the last N KST calendar days including today, so "7 days" on Oct 12 is
 * Oct 6 00:00 KST through now. All time has no lower bound; `earliestActivityMs` only decides
 * where the chart's x axis begins.
 */
export function resolvePeriod(key: PeriodKey, nowMs: number, earliestActivityMs: number | null = null): Period {
  const endDay = kstDayKey(nowMs)
  let startDay: string
  let startMs: number | null
  if (key === 'all') {
    startDay = earliestActivityMs !== null && earliestActivityMs <= nowMs ? kstDayKey(earliestActivityMs) : endDay
    startMs = null
  } else {
    startDay = addDays(endDay, -(PERIOD_DAYS[key] - 1))
    startMs = kstDayStartMs(startDay)
  }
  const sameYear = startDay.slice(0, 4) === endDay.slice(0, 4)
  const range = startDay === endDay
    ? formatDay(endDay, true)
    : `${formatDay(startDay, !sameYear)} to ${formatDay(endDay, true)}`
  return {
    key, startMs, endMs: nowMs, startDay, endDay,
    // All time is labelled as such: its dates can coincide with a shorter period's.
    rangeLabel: `${key !== 'all' ? range
      : earliestActivityMs === null ? `All time through ${formatDay(endDay, true)}`
      : `All time: ${range}`} ${REPORTING_TZ_LABEL}`,
  }
}

function inPeriod(ms: number, p: Period): boolean {
  return (p.startMs === null || ms >= p.startMs) && ms <= p.endMs
}

// ---------------------------------------------------------------------------------------------
// Emails
// ---------------------------------------------------------------------------------------------

export interface EmailFact {
  id: number
  company_id: number
  company_name: string | null
  company_lead_score: number | null
  company_do_not_contact: boolean
  contact_name: string | null
  contact_email: string | null
  contact_email_status: string | null
  subject: string | null
  status: string
  sent_at: string | null
  created_at: string | null
  step_number: number | null
  qa_notes: string | null
  /** True when a cold_email_sent event exists for this exact email id. null = events unavailable. */
  sender_confirmed: boolean | null
}

/**
 * sent          a confirmed outbound send with a usable time (see classifyEmail). Not proof of delivery.
 * sent_undated  known to have gone out, but sent_at is missing or unparseable
 * uncertain     the sender claimed the row (sent_at written) but nothing confirms it went out,
 *               or the status itself says the outcome is unknown. Never counted as a send and
 *               never offered as available queue.
 * approved      cleared by QA and unclaimed. Approved is not the same as scheduled or eligible.
 * pending       draft or awaiting QA
 * rejected      failed QA, retired, or auto-held when a sequence stopped
 */
export type EmailState = 'sent' | 'sent_undated' | 'uncertain' | 'approved' | 'pending' | 'rejected' | 'other'
export type Touch = 'first' | 'followup' | 'unknown'

export const EMAIL_STATE_LABEL: Record<EmailState, string> = {
  sent: 'Sent', sent_undated: 'Sent, time missing', uncertain: 'Send unconfirmed',
  approved: 'Approved', pending: 'Pending QA', rejected: 'Rejected or retired', other: 'Other',
}

const SENT_STATUSES = new Set(['sent', 'replied', 'bounced'])
const UNCERTAIN_STATUSES = new Set(['send_uncertain', 'error', 'reserved'])
/** Appended to qa_notes by the sender when SMTP fails with an unknown outcome. */
const SEND_ERROR_NOTE = /SEND ERROR/i

/**
 * sent_at alone is NOT a send. The sender (outreach_automation/scripts/cold_send.py) writes
 * message_id and sent_at to claim a row BEFORE it talks to SMTP, so a crash can never double-send.
 * If SMTP then fails with an unknown outcome the row keeps status 'approved', keeps its sent_at,
 * and gets "SEND ERROR, verify in Sent folder before any retry" in qa_notes. Only after SMTP
 * succeeds does the sender set status 'sent' and log a cold_email_sent event for that email id.
 *
 * So a row counts as sent only on positive evidence:
 *  - its status is sent / replied / bounced (bounced is an attempt, not a delivery), or
 *  - `sender_confirmed` is true: the cold_email_sent event for this exact email exists. That
 *    covers a mirror status that is stale because Postgres preserves hub-edited statuses.
 * A claimed row without that evidence is uncertain, whatever its status. `sender_confirmed`
 * null or undefined means the events source was unavailable, which is not evidence.
 */
export function classifyEmail(
  e: Pick<EmailFact, 'status' | 'sent_at'> & { sender_confirmed?: boolean | null; qa_notes?: string | null },
): { state: EmailState; sentMs: number | null } {
  const status = (e.status ?? '').trim().toLowerCase()
  if (UNCERTAIN_STATUSES.has(status)) return { state: 'uncertain', sentMs: null }
  const claimed = (e.sent_at ?? '').trim() !== ''
  const sentMs = parseTimestamp(e.sent_at)
  if (SENT_STATUSES.has(status) || e.sender_confirmed === true) {
    return sentMs !== null ? { state: 'sent', sentMs } : { state: 'sent_undated', sentMs: null }
  }
  if (claimed || SEND_ERROR_NOTE.test(e.qa_notes ?? '')) return { state: 'uncertain', sentMs: null }
  if (status === 'approved') return { state: 'approved', sentMs: null }
  if (status === 'draft' || status === 'qa_pending') return { state: 'pending', sentMs: null }
  if (status === 'qa_failed') return { state: 'rejected', sentMs: null }
  return { state: 'other', sentMs: null }
}

/**
 * Stamps each email with whether the sender logged a completed send for that exact email id.
 * `confirmedIds` null means the events source could not be read: every row is then "unknown"
 * (null), which classifyEmail treats as no evidence rather than as a failed or a successful send.
 */
export function attachSendConfirmations(emails: EmailFact[], confirmedIds: number[] | null): EmailFact[] {
  if (confirmedIds === null) return emails.map(e => ({ ...e, sender_confirmed: null }))
  const ids = new Set(confirmedIds)
  return emails.map(e => ({ ...e, sender_confirmed: ids.has(e.id) }))
}

export function touchOf(stepNumber: number | null): Touch {
  if (stepNumber === null || stepNumber === undefined) return 'unknown'
  return stepNumber <= 1 ? 'first' : 'followup'
}

export const TOUCH_LABEL: Record<Touch, string> = { first: 'First touch', followup: 'Follow-up', unknown: 'Touch' }

export interface SendRecord {
  emailId: number
  companyId: number
  sentMs: number
  day: string
  touch: 'first' | 'followup'
  bounced: boolean
}

/**
 * Every confident send, oldest first. A send whose sequence step is unknown is a first touch only
 * if nothing was recorded as sent to that company before it.
 */
export function recordedSends(emails: EmailFact[]): SendRecord[] {
  const dated = emails
    .map(e => ({ e, c: classifyEmail(e) }))
    .filter((x): x is { e: EmailFact; c: { state: 'sent'; sentMs: number } } => x.c.state === 'sent' && x.c.sentMs !== null)
    .sort((a, b) => a.c.sentMs - b.c.sentMs || a.e.id - b.e.id)
  const seenCompany = new Set<number>()
  return dated.map(({ e, c }) => {
    const byStep = touchOf(e.step_number)
    const touch = byStep === 'unknown' ? (seenCompany.has(e.company_id) ? 'followup' : 'first') : byStep
    seenCompany.add(e.company_id)
    return {
      emailId: e.id, companyId: e.company_id, sentMs: c.sentMs, day: kstDayKey(c.sentMs), touch,
      bounced: (e.status ?? '').toLowerCase() === 'bounced',
    }
  })
}

/** When each company was first emailed through this system (earliest recorded send, any step). */
export function firstEmailedAt(sends: SendRecord[]): Map<number, number> {
  const first = new Map<number, number>()
  for (const s of sends) {
    const prev = first.get(s.companyId)
    if (prev === undefined || s.sentMs < prev) first.set(s.companyId, s.sentMs)
  }
  return first
}

// ---------------------------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------------------------

export interface ReplyFact {
  id: number
  company_id: number
  contact_id: number | null
  email_id: number | null
  channel: string | null
  classification: string | null
  received_at: string | null
}

/** positive: wants to talk. human: a person answered with another known intent (including a no).
 *  automated: out of office, bounce, auto-responder. unclassified: no label, 'other', or unknown. */
export type ReplyKind = 'positive' | 'human' | 'automated' | 'unclassified'

const POSITIVE_CLASSES = new Set(['positive_interest', 'meeting_intent'])
const AUTOMATED_CLASSES = new Set(['ooo', 'bounce', 'automated'])
/** The known human intents from the replies.classification taxonomy (db/schema.sql). */
const HUMAN_CLASSES = new Set(['question', 'soft_interest', 'not_now', 'objection', 'already_solved',
  'wrong_person', 'referral', 'unsubscribe', 'negative'])

/** Only labels the taxonomy defines are trusted. A blank label, 'other', or anything unrecognised
 *  is unclassified: it is surfaced for attention, never counted as a human or positive reply. */
export function replyKind(classification: string | null): ReplyKind {
  const c = (classification ?? '').trim().toLowerCase()
  if (POSITIVE_CLASSES.has(c)) return 'positive'
  if (AUTOMATED_CLASSES.has(c)) return 'automated'
  if (HUMAN_CLASSES.has(c)) return 'human'
  return 'unclassified'
}

/** LinkedIn replies and old-sheet history stay out of every email metric. A reply with no channel
 *  counts as email only when it is tied to a specific email row. */
export function isEmailReply(r: Pick<ReplyFact, 'channel' | 'email_id'>): boolean {
  const ch = (r.channel ?? '').trim().toLowerCase()
  if (ch) return ch === 'email'
  return r.email_id !== null && r.email_id !== undefined
}

// ---------------------------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------------------------

export interface CompanyStageFact { id: number; pipeline_stage: string }
export interface OpportunityFact { id: number; company_id: number; stage: string | null }

export interface SentMetric {
  total: number
  firstTouches: number
  followUps: number
  /** Distinct companies with at least one recorded send in the period. */
  companies: number
  bounced: number
  /** Coverage gaps, all time, never included in `total`. */
  undated: number
  uncertain: number
}

export interface ReplyMetric {
  /** Companies whose FIRST email through this system was sent in the period. */
  cohortCompanies: number
  /** Cohort companies with a positive email reply received after that first email and by period end. */
  positiveCompanies: number
  /** positiveCompanies / cohortCompanies, or null when the cohort is empty (never 100% or 0%). */
  positiveRate: number | null
  /** Cohort companies with any human email reply by period end. */
  repliedCompanies: number
  /** Activity, a different question: email replies RECEIVED in the period, whoever they came from. */
  receivedHuman: number
  receivedPositive: number
  receivedAutomated: number
  receivedUnclassified: number
  /** Email replies with no usable received_at; not placed in any period. */
  undated: number
}

export interface OutcomeMetric {
  /** Distinct companies currently tracked at the meeting stage. null = no source available. */
  meetings: number | null
  /** Distinct companies currently tracked as an open opportunity. null = no source available. */
  opportunities: number | null
  /** True when only one of the two sources (company stages, opportunity rows) loaded. */
  partial: boolean
}

/**
 * Current tracked pipeline outcomes. A company counts once per outcome, from either its own
 * pipeline_stage or an outreach_opportunities row. These are present-tense stages: a company that
 * moved past "meeting" no longer counts as one, nothing is dated, and nothing is checked against
 * a calendar. A meeting does not require a recorded positive reply.
 */
export function trackedOutcomes(
  companies: CompanyStageFact[] | null, opportunities: OpportunityFact[] | null,
): OutcomeMetric {
  if (companies === null && opportunities === null) return { meetings: null, opportunities: null, partial: false }
  const meetings = new Set<number>(), opps = new Set<number>()
  for (const c of companies ?? []) {
    if (c.pipeline_stage === 'meeting') meetings.add(c.id)
    if (c.pipeline_stage === 'opportunity') opps.add(c.id)
  }
  for (const o of opportunities ?? []) {
    const stage = (o.stage ?? '').trim().toLowerCase()
    if (stage === 'meeting') meetings.add(o.company_id)
    if (stage === 'opportunity') opps.add(o.company_id)
  }
  return { meetings: meetings.size, opportunities: opps.size, partial: companies === null || opportunities === null }
}

export function sentMetric(emails: EmailFact[], period: Period): SentMetric {
  const sends = recordedSends(emails).filter(s => inPeriod(s.sentMs, period))
  let undated = 0, uncertain = 0
  for (const e of emails) {
    const state = classifyEmail(e).state
    if (state === 'sent_undated') undated++
    if (state === 'uncertain') uncertain++
  }
  return {
    total: sends.length,
    firstTouches: sends.filter(s => s.touch === 'first').length,
    followUps: sends.filter(s => s.touch === 'followup').length,
    companies: new Set(sends.map(s => s.companyId)).size,
    bounced: sends.filter(s => s.bounced).length,
    undated, uncertain,
  }
}

export function replyMetric(emails: EmailFact[], replies: ReplyFact[], period: Period): ReplyMetric {
  const firstAt = firstEmailedAt(recordedSends(emails))
  const cohort = new Map<number, number>()
  for (const [companyId, ms] of firstAt) if (inPeriod(ms, period)) cohort.set(companyId, ms)

  const positive = new Set<number>(), replied = new Set<number>()
  let receivedHuman = 0, receivedPositive = 0, receivedAutomated = 0, receivedUnclassified = 0, undated = 0
  for (const r of replies) {
    if (!isEmailReply(r)) continue
    const ms = parseTimestamp(r.received_at)
    if (ms === null) { undated++; continue }
    const kind = replyKind(r.classification)
    if (inPeriod(ms, period)) {
      if (kind === 'positive') { receivedPositive++; receivedHuman++ }
      else if (kind === 'human') receivedHuman++
      else if (kind === 'automated') receivedAutomated++
      else receivedUnclassified++
    }
    // Cohort conversion: the reply must come after that company's first email and by period end.
    const firstMs = cohort.get(r.company_id)
    if (firstMs !== undefined && ms >= firstMs && ms <= period.endMs) {
      if (kind === 'positive') { positive.add(r.company_id); replied.add(r.company_id) }
      else if (kind === 'human') replied.add(r.company_id)
    }
  }
  return {
    cohortCompanies: cohort.size,
    positiveCompanies: positive.size,
    positiveRate: cohort.size > 0 ? positive.size / cohort.size : null,
    repliedCompanies: replied.size,
    receivedHuman, receivedPositive, receivedAutomated, receivedUnclassified, undated,
  }
}

export function formatRate(rate: number | null): string | null {
  if (rate === null) return null
  const pct = rate * 100
  return `${pct > 0 && pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`
}

// ---------------------------------------------------------------------------------------------
// Activity chart
// ---------------------------------------------------------------------------------------------

export interface ActivityPoint {
  /** First KST day in the bucket. */
  startDay: string
  endDay: string
  label: string
  firstTouches: number
  followUps: number
  humanReplies: number
}
export interface ActivitySeries {
  bucket: 'day' | 'week'
  points: ActivityPoint[]
  /** Tallest bar (sends or replies), for the y axis. 0 when nothing happened. */
  max: number
}

const MAX_DAILY_POINTS = 92

/**
 * One point per KST day, every day present (a quiet day is a real zero, never interpolated).
 * Ranges longer than about three months are summed into 7-day buckets so bars stay readable.
 * `replies` null means the replies source is unavailable; reply counts then stay 0 and the caller
 * hides the series.
 */
export function buildActivitySeries(emails: EmailFact[], replies: ReplyFact[] | null, period: Period): ActivitySeries {
  const totalDays = daysBetween(period.startDay, period.endDay) + 1
  const bucket: 'day' | 'week' = totalDays > MAX_DAILY_POINTS ? 'week' : 'day'
  const size = bucket === 'week' ? 7 : 1
  const points: ActivityPoint[] = []
  for (let offset = 0; offset < totalDays; offset += size) {
    const startDay = addDays(period.startDay, offset)
    const endDay = addDays(period.startDay, Math.min(offset + size, totalDays) - 1)
    points.push({
      startDay, endDay,
      label: startDay === endDay ? formatDay(startDay) : `${formatDay(startDay)} to ${formatDay(endDay)}`,
      firstTouches: 0, followUps: 0, humanReplies: 0,
    })
  }
  const pointFor = (ms: number) => {
    if (!inPeriod(ms, period)) return null
    const idx = Math.floor(daysBetween(period.startDay, kstDayKey(ms)) / size)
    return points[idx] ?? null
  }
  for (const s of recordedSends(emails)) {
    const p = pointFor(s.sentMs)
    if (!p) continue
    if (s.touch === 'first') p.firstTouches++
    else p.followUps++
  }
  for (const r of replies ?? []) {
    if (!isEmailReply(r)) continue
    const kind = replyKind(r.classification)
    if (kind !== 'positive' && kind !== 'human') continue
    const ms = parseTimestamp(r.received_at)
    const p = ms === null ? null : pointFor(ms)
    if (p) p.humanReplies++
  }
  const max = points.reduce((m, p) => Math.max(m, p.firstTouches + p.followUps, p.humanReplies), 0)
  return { bucket, points, max }
}

/** Integer y-axis ticks from a zero baseline: [0, ..., top] with a whole-number step. */
export function integerTicks(max: number, target = 4): number[] {
  if (max <= 0) return [0, 1]
  const step = Math.max(1, Math.ceil(max / target))
  const top = Math.ceil(max / step) * step
  const ticks: number[] = []
  for (let v = 0; v <= top; v += step) ticks.push(v)
  return ticks
}

// ---------------------------------------------------------------------------------------------
// Pipeline snapshot
// ---------------------------------------------------------------------------------------------

export interface PipelineGroup { key: string; label: string; hint: string; count: number }

const PIPELINE_GROUPS: { key: string; label: string; hint: string; stages: string[] }[] = [
  { key: 'building', label: 'Researching', hint: 'Found, being researched, qualified, or missing contact data',
    stages: ['discovered', 'researching', 'qualified', 'needs_contact_data'] },
  { key: 'drafted', label: 'Drafted, not contacted', hint: 'Has outreach drafted or approved, nothing sent yet',
    stages: ['ready_for_review', 'approved', 'scheduled'] },
  { key: 'contacted', label: 'Contacted', hint: 'Marked contacted or in follow-up. Includes contact made before this system and over LinkedIn',
    stages: ['contacted', 'following_up'] },
  { key: 'conversation', label: 'In conversation', hint: 'Replied or in a qualified conversation',
    stages: ['replied', 'qualified_conversation'] },
  { key: 'meeting', label: 'Meeting', hint: 'Currently tracked at the meeting stage', stages: ['meeting'] },
  { key: 'opportunity', label: 'Opportunity', hint: 'Currently tracked as an open opportunity', stages: ['opportunity'] },
  { key: 'won', label: 'Won', hint: 'Closed won', stages: ['closed_won'] },
  { key: 'out', label: 'Not pursuing', hint: 'Not a fit, suppressed, closed lost, nurture, or blocked',
    stages: ['not_fit', 'suppressed', 'closed_lost', 'nurture', 'blocked_deliverability'] },
]

/**
 * Where every company sits right now. Each company is in exactly one group, so the counts sum to
 * the company total. This is a snapshot of current stages, not a funnel: later groups are not
 * subsets of earlier ones.
 */
export function pipelineBreakdown(companies: CompanyStageFact[]): { groups: PipelineGroup[]; total: number } {
  const counts = new Map<string, number>()
  let other = 0
  for (const c of companies) {
    const g = PIPELINE_GROUPS.find(x => x.stages.includes(c.pipeline_stage))
    if (g) counts.set(g.key, (counts.get(g.key) ?? 0) + 1)
    else other++
  }
  const groups: PipelineGroup[] = PIPELINE_GROUPS.map(g => ({ key: g.key, label: g.label, hint: g.hint, count: counts.get(g.key) ?? 0 }))
  if (other > 0) groups.push({ key: 'other', label: 'Other', hint: 'A stage this dashboard does not recognise', count: other })
  return { groups, total: companies.length }
}

// ---------------------------------------------------------------------------------------------
// Queue snapshot
// ---------------------------------------------------------------------------------------------

export interface QueueSnapshot {
  /** Approved and not sent. Not a schedule: the sender applies its own gates at send time. */
  approved: number
  approvedFirstTouches: number
  approvedFollowUps: number
  /** Approved emails whose contact address is not verified, so the sender will not send them. */
  verificationHolds: number
  verificationHoldCompanies: number
  pending: number
}

/** Mirrors the sender's contact gate only: verified, or catch-all for a company scored 85+.
 *  The sender has more gates (window, cap, pacing, suppression) that the mirror cannot show. */
export function isVerificationHold(e: Pick<EmailFact, 'contact_email' | 'contact_email_status' | 'company_lead_score'>): boolean {
  if (!e.contact_email) return true
  const status = (e.contact_email_status ?? '').toLowerCase()
  if (status === 'verified') return false
  if (status === 'catch-all' && (e.company_lead_score ?? 0) >= 85) return false
  return true
}

export function queueSnapshot(emails: EmailFact[]): QueueSnapshot {
  const snap: QueueSnapshot = { approved: 0, approvedFirstTouches: 0, approvedFollowUps: 0,
    verificationHolds: 0, verificationHoldCompanies: 0, pending: 0 }
  const holdCompanies = new Set<number>()
  for (const e of emails) {
    const state = classifyEmail(e).state
    if (state === 'pending') snap.pending++
    if (state !== 'approved') continue
    snap.approved++
    if (touchOf(e.step_number) === 'followup') snap.approvedFollowUps++
    else snap.approvedFirstTouches++
    if (isVerificationHold(e)) { snap.verificationHolds++; holdCompanies.add(e.company_id) }
  }
  snap.verificationHoldCompanies = holdCompanies.size
  return snap
}

// ---------------------------------------------------------------------------------------------
// Overview bundle
// ---------------------------------------------------------------------------------------------

export interface OverviewInput {
  emails: EmailFact[] | null
  replies: ReplyFact[] | null
  companies: CompanyStageFact[] | null
  opportunities: OpportunityFact[] | null
}

export interface Overview {
  period: Period
  /** null = emails source unavailable. */
  sent: SentMetric | null
  /** null = emails or replies source unavailable. */
  replies: ReplyMetric | null
  outcomes: OutcomeMetric
  activity: ActivitySeries | null
  /** False when the replies source is unavailable, so the chart must not draw a zero reply line. */
  activityHasReplies: boolean
  pipeline: { groups: PipelineGroup[]; total: number } | null
  queue: QueueSnapshot | null
}

export function earliestActivityMs(emails: EmailFact[] | null, replies: ReplyFact[] | null): number | null {
  let min: number | null = null
  const consider = (ms: number | null) => { if (ms !== null && (min === null || ms < min)) min = ms }
  for (const s of emails ? recordedSends(emails) : []) consider(s.sentMs)
  for (const r of replies ?? []) if (isEmailReply(r)) consider(parseTimestamp(r.received_at))
  return min
}

export function buildOverview(input: OverviewInput, periodKey: PeriodKey, nowMs: number): Overview {
  const { emails, replies, companies, opportunities } = input
  const period = resolvePeriod(periodKey, nowMs, earliestActivityMs(emails, replies))
  return {
    period,
    sent: emails ? sentMetric(emails, period) : null,
    replies: emails && replies ? replyMetric(emails, replies, period) : null,
    outcomes: trackedOutcomes(companies, opportunities),
    activity: emails ? buildActivitySeries(emails, replies, period) : null,
    activityHasReplies: replies !== null,
    pipeline: companies ? pipelineBreakdown(companies) : null,
    queue: emails ? queueSnapshot(emails) : null,
  }
}

// ---------------------------------------------------------------------------------------------
// Emails list
// ---------------------------------------------------------------------------------------------

export interface EmailRow extends EmailFact {
  state: EmailState
  touch: Touch
  sentMs: number | null
  /** Send time if sent, otherwise when the draft was written. Drives ordering and the date shown. */
  activityMs: number | null
  verificationHold: boolean
}

export type EmailStateFilter = 'all' | 'sent' | 'approved' | 'pending' | 'rejected' | 'check'
export type TouchFilter = 'all' | 'first' | 'followup'

export const EMAIL_FILTER_LABEL: Record<EmailStateFilter, string> = {
  all: 'All', sent: 'Sent', approved: 'Approved', pending: 'Pending QA',
  rejected: 'Rejected or retired', check: 'Needs a check',
}

function matchesStateFilter(state: EmailState, filter: EmailStateFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'check') return state === 'sent_undated' || state === 'uncertain' || state === 'other'
  return state === filter
}

/** Every email row, newest activity first. Nothing is dropped here: filtering is explicit. */
export function emailRows(emails: EmailFact[]): EmailRow[] {
  const sendTouch = new Map(recordedSends(emails).map(s => [s.emailId, s.touch] as const))
  return emails
    .map(e => {
      const { state, sentMs } = classifyEmail(e)
      return {
        ...e, state, sentMs,
        touch: sendTouch.get(e.id) ?? touchOf(e.step_number),
        activityMs: sentMs ?? parseTimestamp(e.created_at),
        verificationHold: state === 'approved' && isVerificationHold(e),
      }
    })
    // Rows with no usable date sort last (0 keeps the comparator free of Infinity - Infinity).
    .sort((a, b) => (b.activityMs ?? 0) - (a.activityMs ?? 0)
      || (a.company_name ?? '').localeCompare(b.company_name ?? '')
      || (a.step_number ?? 0) - (b.step_number ?? 0) || a.id - b.id)
}

export function emailFilterCounts(rows: EmailRow[]): Record<EmailStateFilter, number> {
  const counts: Record<EmailStateFilter, number> = { all: rows.length, sent: 0, approved: 0, pending: 0, rejected: 0, check: 0 }
  for (const r of rows) {
    for (const f of ['sent', 'approved', 'pending', 'rejected', 'check'] as const) {
      if (matchesStateFilter(r.state, f)) counts[f]++
    }
  }
  return counts
}

export function filterEmailRows(
  rows: EmailRow[], opts: { state?: EmailStateFilter; touch?: TouchFilter; query?: string } = {},
): EmailRow[] {
  const state = opts.state ?? 'all', touch = opts.touch ?? 'all'
  const q = (opts.query ?? '').trim().toLowerCase()
  return rows.filter(r => {
    if (!matchesStateFilter(r.state, state)) return false
    if (touch !== 'all' && r.touch !== touch) return false
    if (!q) return true
    return [r.company_name, r.contact_name, r.contact_email, r.subject]
      .some(v => (v ?? '').toLowerCase().includes(q))
  })
}

// ---------------------------------------------------------------------------------------------
// Prospects list
// ---------------------------------------------------------------------------------------------

export interface ProspectLike {
  name: string
  industry: string | null
  contact_name: string | null
  contact_email: string | null
  pipeline_stage: string
  contact_origin: 'historical' | 'platform' | 'not_contacted'
}

export type OriginFilter = 'all' | 'platform' | 'historical' | 'not_contacted'

/** Defaults show every company: previously contacted and do-not-contact rows are never hidden
 *  unless a filter is chosen. */
export function filterProspects<T extends ProspectLike>(
  rows: T[], opts: { query?: string; stage?: string; origin?: OriginFilter } = {},
): T[] {
  const stage = opts.stage ?? 'all', origin = opts.origin ?? 'all'
  const q = (opts.query ?? '').trim().toLowerCase()
  return rows.filter(c => {
    if (stage !== 'all' && c.pipeline_stage !== stage) return false
    if (origin !== 'all' && c.contact_origin !== origin) return false
    if (!q) return true
    return [c.name, c.industry, c.contact_name, c.contact_email].some(v => (v ?? '').toLowerCase().includes(q))
  })
}

// ---------------------------------------------------------------------------------------------
// LinkedIn (manual channel)
// ---------------------------------------------------------------------------------------------

export interface LinkedinCounts {
  /** Drafted or approved notes Andy has not sent yet. */
  notSent: number
  /** Connection request sent, not accepted. A request is not a connection. */
  pendingRequests: number
  /** Request accepted. */
  connected: number
  rejected: number
}

export function linkedinCounts(rows: { status: string; n: number }[]): LinkedinCounts {
  const out: LinkedinCounts = { notSent: 0, pendingRequests: 0, connected: 0, rejected: 0 }
  for (const r of rows) {
    if (r.status === 'connection_sent') out.pendingRequests += r.n
    else if (r.status === 'connected') out.connected += r.n
    else if (r.status === 'rejected' || r.status === 'skipped') out.rejected += r.n
    else if (r.status === 'queued' || r.status === 'approved') out.notSent += r.n
  }
  return out
}
