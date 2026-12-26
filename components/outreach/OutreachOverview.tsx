'use client'

import { useId } from 'react'
import type { SendingReadiness } from '@/lib/outreachQueries'
import {
  PERIOD_KEYS, PERIOD_LABEL, formatAge, formatKstDateTime, formatRate, parseTimestamp,
  type LinkedinCounts, type Overview, type PeriodKey,
} from '@/lib/outreachMetrics'
import { ActivityChart, PipelineChart } from './OutreachCharts'
import SendingReadinessPanel from './SendingReadinessPanel'
import { CARD, FOCUS } from './labels'

/** The mirror is refreshed from the VPS working DB; past a day old the numbers are stale enough
 *  to say so. */
const STALE_AFTER_MS = 24 * 60 * 60 * 1000

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export interface SyncInfo { loaded: boolean; at: string | null }

function InfoTip({ label, align, children }: { label: string; align: 'left' | 'right'; children: React.ReactNode }) {
  const id = useId()
  return (
    // Not `relative` on purpose: the tooltip anchors to the KPI card. Left-column cards open it
    // rightwards and right-column cards leftwards, so it is wide enough to read in a narrow 2x2
    // card and still never extends past the viewport edge.
    <span className="group/tip inline-flex">
      <button type="button" aria-label={label} aria-describedby={id}
        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold text-zinc-500 ring-1 ring-zinc-300 hover:text-zinc-800 dark:ring-zinc-600 dark:hover:text-zinc-200 ${FOCUS}`}>
        i
      </button>
      <span id={id} role="tooltip"
        className={`pointer-events-none invisible absolute top-12 z-20 w-64 max-w-[calc(100vw-3.5rem)] whitespace-normal rounded-lg bg-zinc-900 px-3 py-2 text-[12px] font-normal normal-case leading-relaxed tracking-normal text-zinc-100 opacity-0 shadow-lg transition-opacity group-focus-within/tip:visible group-focus-within/tip:opacity-100 group-hover/tip:visible group-hover/tip:opacity-100 dark:bg-zinc-100 dark:text-zinc-900 ${
          align === 'right' ? 'right-3' : 'left-3'}`}>
        {children}
      </span>
    </span>
  )
}

function KpiCard({
  label, scope, value, help, tipAlign, children,
}: {
  label: string
  /** "30 days" for period metrics, "Now" for current snapshots. */
  scope: string
  /** null = the source could not be loaded. Never rendered as 0. */
  value: number | null
  /** The full definition and its limits. Kept in the tooltip so the card itself stays short. */
  help: string
  tipAlign: 'left' | 'right'
  children: React.ReactNode
}) {
  return (
    <section aria-label={label} className={`${CARD} relative flex min-w-0 flex-col p-3.5 sm:p-5`}>
      {/* Two-line label height on narrow cards so the four numbers line up in the 2x2 grid. */}
      <h3 className="flex min-h-8 items-start justify-between gap-1.5 text-[11px] font-semibold uppercase leading-4 tracking-wide text-zinc-500 sm:min-h-0 sm:justify-start">
        <span>{label}</span>
        <InfoTip label={`What ${label.toLowerCase()} means`} align={tipAlign}>{help}</InfoTip>
      </h3>
      <div className="mt-1 flex flex-wrap items-baseline justify-between gap-x-2">
        {value === null ? (
          <p className="text-[18px] font-semibold leading-[2.3] text-zinc-400 sm:text-[22px] sm:leading-[1.9] dark:text-zinc-500">Unavailable</p>
        ) : (
          <p className="text-[32px] font-semibold leading-tight tracking-tight tabular-nums text-zinc-900 sm:text-[34px] dark:text-white">{value}</p>
        )}
        <span className="shrink-0 rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">{scope}</span>
      </div>
      <div className="mt-1.5 space-y-0.5 text-[12.5px] leading-snug text-zinc-600 dark:text-zinc-400">
        {value === null ? <p>Could not load. Refresh to retry.</p> : children}
      </div>
    </section>
  )
}

function Fact({ label, value, note, tone = 'default' }: {
  label: string; value: string; note?: string; tone?: 'default' | 'warn' | 'muted'
}) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">{label}</dt>
      <dd className={`mt-0.5 text-[14px] font-medium ${
        tone === 'warn' ? 'text-amber-700 dark:text-amber-300'
        : tone === 'muted' ? 'text-zinc-400 dark:text-zinc-500' : 'text-zinc-900 dark:text-zinc-100'}`}>
        {value}
      </dd>
      {note && <dd className="text-[12px] leading-snug text-zinc-500">{note}</dd>}
    </div>
  )
}

export default function OutreachOverview({
  overview, period, onPeriod, onView, readiness, linkedin, sync, nowMs, failedSources,
}: {
  overview: Overview
  period: PeriodKey
  onPeriod: (p: PeriodKey) => void
  onView: (v: 'emails' | 'prospects') => void
  readiness: SendingReadiness | null
  linkedin: LinkedinCounts | null
  sync: SyncInfo
  nowMs: number
  /** Human names of sources that failed to load this request. */
  failedSources: string[]
}) {
  const { sent, replies, outcomes, queue, activity, pipeline } = overview
  const periodLabel = PERIOD_LABEL[period]
  const syncedMs = parseTimestamp(sync.at)
  const stale = syncedMs !== null && nowMs - syncedMs > STALE_AFTER_MS

  // Attention is reserved for things that are actually wrong, never for routine state.
  const issues: string[] = []
  if (failedSources.length > 0) issues.push(`Could not load ${failedSources.join(', ')}. Affected numbers show as unavailable.`)
  if (stale && syncedMs !== null) issues.push(`Data was last synced ${formatAge(syncedMs, nowMs)}, so recent sends and replies may be missing.`)
  for (const d of latestDomainChecks(readiness)) {
    if (!(d.spf_ok && d.dkim_ok && d.dmarc_ok && d.mx_ok)) issues.push(`The latest authentication check for ${d.domain} did not fully pass.`)
  }
  if (sent && sent.uncertain > 0) issues.push(`${plural(sent.uncertain, 'email')} ${sent.uncertain === 1 ? 'was' : 'were'} claimed by the sender with no confirmed send. Not counted as sent. Check the Sent folder, then see Emails, filter "Needs a check".`)
  if (replies && replies.receivedUnclassified > 0) issues.push(`${plural(replies.receivedUnclassified, 'email reply', 'email replies')} in this period ${replies.receivedUnclassified === 1 ? 'has' : 'have'} no recognised classification yet, so ${replies.receivedUnclassified === 1 ? 'it is' : 'they are'} not counted as human or positive.`)
  if (sent && sent.undated > 0) issues.push(`${plural(sent.undated, 'email')} marked sent without a usable send time ${sent.undated === 1 ? 'is' : 'are'} not counted.`)

  const headline = !queue ? 'Queue unavailable'
    : queue.approved > 0 ? `${plural(queue.approved, 'approved email')} in the queue`
    : 'No approved emails in the queue'
  const dot = !queue ? 'bg-zinc-400' : queue.approved > 0 ? 'bg-emerald-500' : 'bg-zinc-400'

  const coverage = [
    'Opens, inbox placement and spend are not measured, so they are not shown. A send with no bounce is not proof it reached the inbox.',
    'Approved means cleared by QA. The sender applies its own window, daily cap and pacing rules at send time, so approved is not the same as scheduled.',
    'Verification holds cover the contact address check only. Other sender rules can also hold an email.',
    'An email counts as sent only when the sender confirmed it: status sent, replied or bounced, or a logged completed send for that exact email. A send time on its own is just the sender claiming the row before it tries, so it is shown as unconfirmed.',
    'Positive replies are positive interest or meeting intent, counted once per company. Out of office, automated, bounce and negative replies are excluded. Replies with no recognised classification are not counted as human until classified.',
    'Meetings and opportunities are stages tracked in the pipeline today. They are not dated and not checked against calendar bookings.',
    'LinkedIn activity and contact made before this system are kept out of every email number.',
  ]
  if (replies && replies.undated > 0) coverage.push(`${plural(replies.undated, 'email reply', 'email replies')} with no usable received time ${replies.undated === 1 ? 'is' : 'are'} not placed in any period.`)

  return (
    <div className="space-y-6">
      {/* Only real problems earn a line above the results. Routine state never shows here. */}
      {issues.length > 0 && (
        <section aria-label="Needs attention"
          className="rounded-xl bg-amber-50 px-4 py-3 text-[13px] text-amber-900 ring-1 ring-amber-200 dark:bg-amber-500/10 dark:text-amber-200 dark:ring-amber-500/25">
          <h2 className="font-semibold">Needs attention</h2>
          <ul className="mt-1 list-disc space-y-1 pl-4">
            {issues.map(i => <li key={i}>{i}</li>)}
          </ul>
        </section>
      )}

      {/* Performance */}
      <section aria-labelledby="perf-heading" className="space-y-3">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 id="perf-heading" className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">Performance</h2>
            <p className="mt-0.5 text-[13px] text-zinc-700 dark:text-zinc-300" data-testid="period-range">{overview.period.rangeLabel}</p>
          </div>
          <div role="group" aria-label="Reporting period"
            className="flex gap-0.5 rounded-lg border border-zinc-200 bg-white p-1 text-[12.5px] shadow-sm dark:border-zinc-700/60 dark:bg-zinc-900/60 dark:shadow-none">
            {PERIOD_KEYS.map(k => (
              <button key={k} type="button" aria-pressed={period === k} onClick={() => onPeriod(k)}
                className={`rounded-md px-3 py-1.5 font-medium whitespace-nowrap ${FOCUS} ${
                  period === k ? 'bg-zinc-900 text-white dark:bg-white dark:text-zinc-900'
                    : 'text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white'}`}>
                {k === 'all' ? 'All time' : k}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2.5 sm:gap-3 xl:grid-cols-4">
          <KpiCard label="Emails sent" scope={periodLabel} value={sent ? sent.total : null} tipAlign="left"
            help="Emails the sender confirmed as sent in this period. A send time alone is not enough: the sender writes it before trying, so unconfirmed attempts are excluded and flagged. Reaching the inbox and opens are not measured.">
            {sent && (
              <>
                <p>{sent.firstTouches} first, {plural(sent.followUps, 'follow-up')}</p>
                <p>{plural(sent.companies, 'company', 'companies')}</p>
                {sent.bounced > 0 && <p className="text-amber-700 dark:text-amber-300">{sent.bounced} bounced</p>}
              </>
            )}
          </KpiCard>

          <KpiCard label="Positive replies" scope={periodLabel} value={replies ? replies.positiveCompanies : null} tipAlign="right"
            help="Companies first emailed in this period that replied by email with positive interest or meeting intent by period end. One company counts once, however many people or replies. The second line is separate: human email replies received in the period, from anyone.">
            {replies && (
              <>
                <p>
                  {replies.positiveRate === null
                    ? 'No rate: none first emailed'
                    : `${formatRate(replies.positiveRate)} of ${replies.cohortCompanies} first emailed`}
                </p>
                <p>{plural(replies.receivedHuman, 'human reply', 'human replies')}</p>
              </>
            )}
          </KpiCard>

          <KpiCard label="Meetings tracked" scope="Now" value={outcomes.meetings} tipAlign="left"
            help="Companies at the meeting stage in the pipeline right now. Not tied to the period, not checked against calendar bookings, and a company that has moved on is no longer counted here.">
            <p>{outcomes.partial ? 'One source down, may be low' : 'At meeting stage today'}</p>
          </KpiCard>

          <KpiCard label="Active opportunities" scope="Now" value={outcomes.opportunities} tipAlign="right"
            help="Companies tracked as an open opportunity right now. Not tied to the period and not a count of past deals. Deal value is not tracked, so none is shown.">
            <p>{outcomes.partial ? 'One source down, may be low' : 'Open in pipeline today'}</p>
          </KpiCard>
        </div>
      </section>

      {/* Queue, holds and freshness, directly under the results. */}
      <section aria-label="Queue and data status" className={`${CARD} p-4 sm:p-5`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <span aria-hidden className={`h-2.5 w-2.5 shrink-0 rounded-full ${dot}`} />
            <div className="min-w-0">
              <h2 className="text-[16px] font-semibold text-zinc-900 dark:text-white">{headline}</h2>
              <p className="text-[12.5px] text-zinc-500">
                Approved means cleared by QA. The sender decides when each one goes out; its live state is not shown here.
              </p>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <button type="button" onClick={() => onView('prospects')}
              className={`rounded-lg bg-zinc-100 px-3.5 py-2 text-[13px] font-medium text-zinc-800 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 ${FOCUS}`}>
              View prospects
            </button>
            <button type="button" onClick={() => onView('emails')}
              className={`rounded-lg bg-emerald-700 px-3.5 py-2 text-[13px] font-medium text-white hover:bg-emerald-800 dark:bg-emerald-600 dark:hover:bg-emerald-500 ${FOCUS}`}>
              View emails
            </button>
          </div>
        </div>

        <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-4 border-t border-zinc-100 pt-4 lg:grid-cols-4 dark:border-zinc-800/70">
          {queue ? (
            <Fact label="Approved queue" value={String(queue.approved)}
              note={queue.approved > 0
                ? `${plural(queue.approvedFirstTouches, 'first touch', 'first touches')}, ${plural(queue.approvedFollowUps, 'follow-up')}`
                : queue.pending > 0 ? `${queue.pending} pending QA` : 'Nothing waiting to send'} />
          ) : <Fact label="Approved queue" value="Unavailable" tone="muted" />}
          {queue ? (
            <Fact label="Verification holds" value={String(queue.verificationHolds)}
              note={queue.verificationHolds > 0
                ? `Approved, but the contact email is not verified (${plural(queue.verificationHoldCompanies, 'company', 'companies')})`
                : 'No approved email is held on an unverified address'} />
          ) : <Fact label="Verification holds" value="Unavailable" tone="muted" />}
          {!sync.loaded ? <Fact label="Data synced" value="Unavailable" tone="muted" />
            : syncedMs === null ? <Fact label="Data synced" value="Not recorded" tone="muted" />
            : <Fact label="Data synced" value={formatAge(syncedMs, nowMs)} tone={stale ? 'warn' : 'default'}
                note={formatKstDateTime(syncedMs)} />}
          {linkedin ? (
            <Fact label="LinkedIn (manual)" value={`${linkedin.pendingRequests} pending, ${linkedin.connected} accepted`}
              note={`Connection requests. ${plural(linkedin.notSent, 'note')} drafted, not sent`} />
          ) : <Fact label="LinkedIn (manual)" value="Unavailable" tone="muted" />}
        </dl>
      </section>

      {/* Charts */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-5">
        <section aria-labelledby="activity-heading" className={`${CARD} min-w-0 p-4 sm:p-5 lg:col-span-3`}>
          <h2 id="activity-heading" className="text-[14px] font-semibold text-zinc-900 dark:text-white">
            {activity?.bucket === 'week' ? 'Weekly' : 'Daily'} email activity
          </h2>
          <p className="mb-3 text-[12px] text-zinc-500">Emails sent per day in KST. {overview.period.rangeLabel}.</p>
          {activity
            ? <ActivityChart series={activity} withReplies={overview.activityHasReplies} rangeLabel={overview.period.rangeLabel} />
            : <p className="py-10 text-center text-[13px] text-zinc-500">Email activity is unavailable right now. Refresh to retry.</p>}
          {activity && !overview.activityHasReplies && (
            <p className="mt-2 text-[12px] text-zinc-500">Replies are unavailable right now, so only sends are drawn.</p>
          )}
        </section>

        <section aria-labelledby="pipeline-heading" className={`${CARD} min-w-0 p-4 sm:p-5 lg:col-span-2`}>
          <div className="flex items-baseline justify-between gap-2">
            <h2 id="pipeline-heading" className="text-[14px] font-semibold text-zinc-900 dark:text-white">Current pipeline</h2>
            {pipeline && <span className="text-[12px] text-zinc-500">{plural(pipeline.total, 'company', 'companies')}</span>}
          </div>
          <p className="mb-3 text-[12px] text-zinc-500">Where every company sits today. A snapshot, not a funnel.</p>
          {pipeline
            ? <PipelineChart groups={pipeline.groups} total={pipeline.total} />
            : <p className="py-10 text-center text-[13px] text-zinc-500">Pipeline stages are unavailable right now. Refresh to retry.</p>}
          {pipeline && (
            <p className="mt-3 text-[12px] leading-snug text-zinc-500">
              Contacted includes companies reached before this system and over LinkedIn, so it is larger than emails sent.
            </p>
          )}
        </section>
      </div>

      <SendingReadinessPanel readiness={readiness} linkedin={linkedin} coverage={coverage} />
    </div>
  )
}

function latestDomainChecks(readiness: SendingReadiness | null): SendingReadiness['domainHealth'] {
  const seen = new Set<string>()
  // getSendingReadiness returns checks newest first; the first row per domain is the current one.
  return (readiness?.domainHealth ?? []).filter(d => {
    const key = d.domain ?? 'unknown'
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
