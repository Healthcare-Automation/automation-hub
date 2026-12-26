'use client'

import { useState } from 'react'
import { CHART, CHART_HOVER } from '@/lib/chartTokens'
import { integerTicks, type ActivityPoint, type ActivitySeries, type PipelineGroup } from '@/lib/outreachMetrics'
import { FOCUS } from './labels'

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function describe(p: ActivityPoint, withReplies: boolean): string {
  const parts = [plural(p.firstTouches, 'first touch', 'first touches'), plural(p.followUps, 'follow-up')]
  if (withReplies) parts.push(plural(p.humanReplies, 'human reply', 'human replies'))
  return `${p.label}: ${parts.join(', ')}`
}

function Swatch({ tone, label }: { tone: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span aria-hidden className={`h-2.5 w-2.5 rounded-sm ${tone}`} />
      {label}
    </span>
  )
}

/**
 * Sends per KST day (first touches stacked under follow-ups) with human replies as a second bar.
 * Bars, not a line: every day is its own real count and nothing is interpolated between days.
 * The readout row replaces a floating tooltip so it works with hover, keyboard focus and touch,
 * and can never push the page wider than the viewport.
 */
export function ActivityChart({
  series, withReplies, rangeLabel,
}: { series: ActivitySeries; withReplies: boolean; rangeLabel: string }) {
  const [active, setActive] = useState<number | null>(null)
  const ticks = integerTicks(series.max)
  const top = ticks[ticks.length - 1]
  const n = series.points.length
  const dense = n > 45
  const totals = series.points.reduce(
    (t, p) => ({ first: t.first + p.firstTouches, follow: t.follow + p.followUps, replies: t.replies + p.humanReplies }),
    { first: 0, follow: 0, replies: 0 })
  const empty = series.max === 0
  // A handful of evenly spaced x labels, always including the first and last bucket.
  const labelCount = Math.min(n, 5)
  const labelIdx = Array.from(new Set(Array.from({ length: labelCount }, (_, i) =>
    labelCount === 1 ? 0 : Math.round((i * (n - 1)) / (labelCount - 1)))))
  const summary = `${series.bucket === 'week' ? 'Weekly' : 'Daily'} email activity, ${rangeLabel}: `
    + `${plural(totals.first, 'first touch', 'first touches')}, ${plural(totals.follow, 'follow-up')}`
    + (withReplies ? `, ${plural(totals.replies, 'human reply', 'human replies')}` : '')

  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-zinc-600 dark:text-zinc-400">
        <Swatch tone={CHART.primaryStrong} label="First touches" />
        <Swatch tone={CHART.neutral} label="Follow-ups" />
        {withReplies && <Swatch tone={CHART.good} label="Human replies" />}
      </div>

      <p aria-live="polite" className="mt-2 min-h-[18px] text-[12px] tabular-nums text-zinc-700 dark:text-zinc-300">
        {active !== null ? describe(series.points[active], withReplies)
          : empty ? 'No recorded sends or replies in this period.'
          : `Total: ${plural(totals.first, 'first touch', 'first touches')}, ${plural(totals.follow, 'follow-up')}`
            + (withReplies ? `, ${plural(totals.replies, 'human reply', 'human replies')}` : '')}
      </p>

      <div className="mt-2 flex gap-2" role="group" aria-label={summary}>
        <div aria-hidden className="relative h-40 w-6 shrink-0 text-[11px] tabular-nums text-zinc-500">
          {ticks.map(t => (
            <span key={t} className="absolute right-0 -translate-y-1/2" style={{ top: `${100 - (t / top) * 100}%` }}>{t}</span>
          ))}
        </div>
        <div className="min-w-0 flex-1">
          <div className="relative h-40">
            {ticks.map(t => (
              <div key={t} aria-hidden
                className={`absolute inset-x-0 border-t ${t === 0 ? 'border-zinc-300 dark:border-zinc-600' : 'border-dashed border-zinc-200 dark:border-zinc-800'}`}
                style={{ top: `${100 - (t / top) * 100}%` }} />
            ))}
            <div className={`absolute inset-0 flex items-end ${dense ? 'gap-px' : 'gap-1 sm:gap-1.5'}`}>
              {series.points.map((p, i) => (
                <button
                  key={p.startDay} type="button" aria-label={describe(p, withReplies)}
                  onMouseEnter={() => setActive(i)} onMouseLeave={() => setActive(null)}
                  onFocus={() => setActive(i)} onBlur={() => setActive(null)}
                  onClick={() => setActive(i)}
                  className={`group flex h-full min-w-0 flex-1 items-end justify-center rounded-sm ${dense ? 'gap-0' : 'gap-0.5'} ${
                    active === i ? 'bg-zinc-100 dark:bg-zinc-800/60' : ''} ${FOCUS}`}
                >
                  <span className="flex h-full w-full max-w-7 flex-col justify-end">
                    {p.followUps > 0 && (
                      <span className={`w-full rounded-t-sm ${CHART.neutral} ${CHART_HOVER.neutral}`}
                        style={{ height: `${(p.followUps / top) * 100}%` }} />
                    )}
                    {p.firstTouches > 0 && (
                      <span className={`w-full ${p.followUps > 0 ? '' : 'rounded-t-sm'} ${CHART.primaryStrong} ${CHART_HOVER.primary}`}
                        style={{ height: `${(p.firstTouches / top) * 100}%` }} />
                    )}
                  </span>
                  {withReplies && p.humanReplies > 0 && (
                    <span className={`w-full max-w-3 rounded-t-sm ${CHART.good} ${CHART_HOVER.good}`}
                      style={{ height: `${(p.humanReplies / top) * 100}%` }} />
                  )}
                </button>
              ))}
            </div>
          </div>
          <div aria-hidden className="relative mt-1.5 h-4 text-[11px] text-zinc-500">
            {labelIdx.map((idx, k) => (
              <span key={idx} className="absolute whitespace-nowrap"
                style={k === 0 ? { left: 0 }
                  : k === labelIdx.length - 1 ? { right: 0 }
                  : { left: `${((idx + 0.5) / n) * 100}%`, transform: 'translateX(-50%)' }}>
                {series.points[idx].label.split(' to ')[0]}
              </span>
            ))}
          </div>
        </div>
      </div>

      <details className="mt-3 text-[12px]">
        <summary className={`inline-block cursor-pointer rounded text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 ${FOCUS}`}>
          Show as table
        </summary>
        <div className="mt-2 max-h-64 overflow-auto rounded-lg ring-1 ring-zinc-200 dark:ring-zinc-800">
          <table className="w-full text-left tabular-nums">
            <caption className="sr-only">{summary}</caption>
            <thead className="sticky top-0 bg-zinc-50 text-zinc-500 dark:bg-zinc-900">
              <tr>
                <th scope="col" className="px-3 py-1.5 font-medium">{series.bucket === 'week' ? 'Week' : 'Day'} (KST)</th>
                <th scope="col" className="px-3 py-1.5 text-right font-medium">First touches</th>
                <th scope="col" className="px-3 py-1.5 text-right font-medium">Follow-ups</th>
                {withReplies && <th scope="col" className="px-3 py-1.5 text-right font-medium">Human replies</th>}
              </tr>
            </thead>
            <tbody className="text-zinc-700 dark:text-zinc-300">
              {series.points.map(p => (
                <tr key={p.startDay} className="border-t border-zinc-100 dark:border-zinc-800">
                  <th scope="row" className="px-3 py-1.5 font-normal">{p.label}</th>
                  <td className="px-3 py-1.5 text-right">{p.firstTouches}</td>
                  <td className="px-3 py-1.5 text-right">{p.followUps}</td>
                  {withReplies && <td className="px-3 py-1.5 text-right">{p.humanReplies}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  )
}

const GROUP_TONE: Record<string, string> = {
  conversation: CHART.good, meeting: CHART.good, opportunity: CHART.good, won: CHART.good,
  out: CHART.reference, other: CHART.reference,
}

/**
 * Where every company sits today. Rendered as a real table (label, bar, count) so the chart is its
 * own accessible fallback. Each company appears in exactly one row; this is not a funnel.
 */
export function PipelineChart({ groups, total }: { groups: PipelineGroup[]; total: number }) {
  const max = Math.max(1, ...groups.map(g => g.count))
  return (
    <table className="w-full text-[13px]">
      <caption className="sr-only">Companies by current pipeline stage, {total} in total</caption>
      <thead className="sr-only">
        <tr><th scope="col">Stage</th><th scope="col">Share</th><th scope="col">Companies</th></tr>
      </thead>
      <tbody>
        {groups.map(g => (
          <tr key={g.key} title={g.hint}>
            <th scope="row" className="w-[42%] py-1.5 pr-3 text-left font-normal text-zinc-700 dark:text-zinc-300">{g.label}</th>
            <td aria-hidden className="py-1.5">
              <div className={`h-2.5 w-full rounded-sm ${CHART.track}`}>
                {g.count > 0 && (
                  <div className={`h-2.5 rounded-sm ${GROUP_TONE[g.key] ?? CHART.primary}`}
                    style={{ width: `${Math.max(2, (g.count / max) * 100)}%` }} />
                )}
              </div>
            </td>
            <td className={`w-10 py-1.5 pl-3 text-right tabular-nums ${g.count > 0 ? 'font-medium text-zinc-900 dark:text-zinc-100' : 'text-zinc-400 dark:text-zinc-600'}`}>
              {g.count}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
