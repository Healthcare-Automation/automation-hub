'use client'

import { useMemo, useState } from 'react'
import type { OutreachCompanyRow } from '@/lib/outreachQueries'
import { filterProspects, type OriginFilter } from '@/lib/outreachMetrics'
import { BADGE, CARD, FOCUS, INPUT, stageLabel, stageTone } from './labels'

const ORIGIN_LABEL: Record<OutreachCompanyRow['contact_origin'], string> = {
  platform: 'Emailed or connected here',
  historical: 'Contacted before this system',
  not_contacted: 'Not contacted yet',
}

const EMAIL_LABEL: Record<string, string> = {
  sent: 'Sent', replied: 'Replied', bounced: 'Bounced', approved: 'Approved',
  qa_pending: 'Pending QA', draft: 'Pending QA', qa_failed: 'Rejected or retired',
}
const LINKEDIN_LABEL: Record<string, string> = {
  queued: 'Note drafted', approved: 'Ready to send', connection_sent: 'Request pending',
  connected: 'Connected', rejected: 'Rejected', skipped: 'Skipped', done: 'Done',
}

function scoreColor(score: number | null) {
  if (score === null) return 'text-zinc-400 dark:text-zinc-500'
  if (score >= 85) return 'text-emerald-700 dark:text-emerald-300'
  if (score >= 70) return 'text-cyan-700 dark:text-cyan-300'
  return 'text-zinc-600 dark:text-zinc-400'
}

const COLS = 'md:grid-cols-[minmax(0,2.2fr)_3.5rem_minmax(0,1.6fr)_minmax(0,1.5fr)_minmax(0,1.7fr)]'

/**
 * The full outreach list: every company, with nothing hidden by default. Companies contacted
 * before this system, suppressed and not-a-fit rows all stay visible and are narrowed only by the
 * filters here. Clicking a row opens the detail panel (score, emails, LinkedIn, replies, research).
 */
export default function OutreachProspects({
  companies, onOpen,
}: { companies: OutreachCompanyRow[] | null; onOpen: (companyId: number) => void }) {
  const [query, setQuery] = useState('')
  const [stage, setStage] = useState('all')
  const [origin, setOrigin] = useState<OriginFilter>('all')

  const stages = useMemo(() => Array.from(new Set((companies ?? []).map(c => c.pipeline_stage))).sort(), [companies])
  const filtered = useMemo(() => filterProspects(companies ?? [], { query, stage, origin }), [companies, query, stage, origin])

  if (!companies) {
    return <p className={`${CARD} px-4 py-10 text-center text-[13px] text-zinc-500`}>Prospects are unavailable right now. Refresh to retry.</p>
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <input type="search" value={query} onChange={e => setQuery(e.target.value)}
          aria-label="Search prospects by company, industry or contact"
          placeholder="Search company, industry or contact"
          className={`min-w-0 flex-1 basis-56 ${INPUT}`} />
        <select value={stage} onChange={e => setStage(e.target.value)} aria-label="Filter by stage" className={`min-w-0 ${INPUT}`}>
          <option value="all">All stages</option>
          {stages.map(s => <option key={s} value={s}>{stageLabel(s)}</option>)}
        </select>
        <select value={origin} onChange={e => setOrigin(e.target.value as OriginFilter)} aria-label="Filter by contact history"
          className={`min-w-0 ${INPUT}`}>
          <option value="all">Any contact history</option>
          <option value="platform">{ORIGIN_LABEL.platform}</option>
          <option value="historical">{ORIGIN_LABEL.historical}</option>
          <option value="not_contacted">{ORIGIN_LABEL.not_contacted}</option>
        </select>
        <span className="ml-auto text-[12px] tabular-nums text-zinc-500" data-testid="prospect-count">
          {filtered.length} of {companies.length} companies
        </span>
      </div>

      <div className={`${CARD} overflow-hidden`}>
        <div aria-hidden className={`hidden gap-x-4 border-b border-zinc-200 bg-zinc-50 px-4 py-2 text-[11px] font-semibold uppercase tracking-wide text-zinc-500 md:grid dark:border-zinc-800/70 dark:bg-zinc-900/60 ${COLS}`}>
          <span>Company</span><span>Score</span><span>Stage</span><span>Contact</span><span>Outreach</span>
        </div>
        <ul className="divide-y divide-zinc-100 dark:divide-zinc-800/70">
          {filtered.map(c => {
            const email = c.email_status_current ? EMAIL_LABEL[c.email_status_current] ?? c.email_status_current : 'No draft'
            const li = c.linkedin_status ? LINKEDIN_LABEL[c.linkedin_status] ?? c.linkedin_status : 'No draft'
            return (
              <li key={c.id}>
                <button type="button" onClick={() => onOpen(c.id)} data-company-id={c.id}
                  className={`grid w-full grid-cols-1 gap-x-4 gap-y-1.5 px-4 py-3 text-left text-[13px] hover:bg-zinc-50 md:items-center dark:hover:bg-zinc-800/40 ${COLS} ${FOCUS} focus-visible:-outline-offset-2`}>
                  <span className="min-w-0">
                    <span className="block truncate text-[14px] font-medium text-zinc-900 dark:text-zinc-100">{c.name}</span>
                    <span className="block truncate text-[12px] text-zinc-500">
                      {[c.industry, c.service_type].filter(Boolean).join(' · ') || 'No industry recorded'}
                    </span>
                  </span>
                  <span className={`font-semibold tabular-nums ${scoreColor(c.lead_score)}`}>
                    <span className="font-normal text-zinc-500 md:hidden">Score </span>{c.lead_score ?? 'None'}
                  </span>
                  <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className={`${BADGE} ${stageTone(c.pipeline_stage)}`}>{stageLabel(c.pipeline_stage)}</span>
                    {c.do_not_contact && (
                      <span className={`${BADGE} bg-red-50 text-red-700 ring-red-200 dark:bg-red-500/10 dark:text-red-300 dark:ring-red-500/25`}>Do not contact</span>
                    )}
                    <span className="basis-full text-[12px] text-zinc-500">{ORIGIN_LABEL[c.contact_origin]}</span>
                  </span>
                  <span className="min-w-0 text-zinc-700 dark:text-zinc-300">
                    <span className="block truncate">{c.contact_name ?? 'No contact yet'}</span>
                    {c.contact_title && <span className="block truncate text-[12px] text-zinc-500">{c.contact_title}</span>}
                  </span>
                  <span className="min-w-0 text-[12.5px] text-zinc-600 dark:text-zinc-400">
                    <span className="block truncate">Email: <span className="text-zinc-800 dark:text-zinc-200">{email}</span>
                      {c.sequence_progress ? ` (${c.sequence_progress} steps)` : ''}</span>
                    <span className="block truncate">LinkedIn: <span className="text-zinc-800 dark:text-zinc-200">{li}</span></span>
                    {c.reply_classification && <span className="block truncate">Last reply: {c.reply_classification.replaceAll('_', ' ')}</span>}
                  </span>
                </button>
              </li>
            )
          })}
          {filtered.length === 0 && (
            <li className="px-4 py-10 text-center text-[13px] text-zinc-500">
              {companies.length === 0 ? 'No companies yet.' : 'No companies match these filters.'}
            </li>
          )}
        </ul>
      </div>
    </div>
  )
}
