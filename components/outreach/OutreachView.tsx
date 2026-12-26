'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import type { OutreachCompanyRow, SendingReadiness } from '@/lib/outreachQueries'
import {
  DEFAULT_PERIOD, buildOverview, isOutreachViewKey, isPeriodKey, linkedinCounts,
  type EmailFact, type OpportunityFact, type OutreachViewKey, type PeriodKey, type ReplyFact,
} from '@/lib/outreachMetrics'
import CompanyPanel from './CompanyPanel'
import OutreachEmails from './OutreachEmails'
import OutreachOverview, { type SyncInfo } from './OutreachOverview'
import OutreachProspects from './OutreachProspects'
import { FOCUS } from './labels'

const VIEWS: { key: OutreachViewKey; label: string }[] = [
  { key: 'overview', label: 'Overview' }, { key: 'emails', label: 'Emails' }, { key: 'prospects', label: 'Prospects' },
]
/** Every source is independently nullable: null means that query failed this request, and only
 *  the tiles and lists that depend on it show as unavailable. */
export interface OutreachData {
  companies: OutreachCompanyRow[] | null
  emails: EmailFact[] | null
  /** False when the sender's completion events could not be read this request. */
  confirmationsLoaded: boolean
  replies: ReplyFact[] | null
  opportunities: OpportunityFact[] | null
  linkedin: { status: string; n: number }[] | null
  readiness: SendingReadiness | null
  sync: SyncInfo
}

type Panel = { companyId: number; emailId?: number }

/**
 * Outreach shell: Overview (default), Emails, Prospects. The reporting period only drives the
 * overview's performance numbers; the Emails and Prospects lists always hold every row.
 * View and period live in the URL so a reload or shared link lands on the same screen.
 */
export default function OutreachView({
  data, isAdmin, generatedAtMs, initialView, initialPeriod,
}: {
  data: OutreachData
  isAdmin: boolean
  /** Server clock at render. Passed down so server and browser compute identical periods. */
  generatedAtMs: number
  initialView: OutreachViewKey
  initialPeriod: PeriodKey
}) {
  const [view, setView] = useState<OutreachViewKey>(initialView)
  const [period, setPeriod] = useState<PeriodKey>(initialPeriod)
  const [panel, setPanel] = useState<Panel | null>(null)

  const navigate = useCallback((nextView: OutreachViewKey, nextPeriod: PeriodKey) => {
    setView(nextView)
    setPeriod(nextPeriod)
    const q = new URLSearchParams()
    if (nextView !== 'overview') q.set('view', nextView)
    if (nextPeriod !== DEFAULT_PERIOD) q.set('period', nextPeriod)
    const qs = q.toString()
    window.history.pushState(null, '', qs ? `?${qs}` : window.location.pathname)
  }, [])

  useEffect(() => {
    const onPop = () => {
      const q = new URLSearchParams(window.location.search)
      const v = q.get('view'), p = q.get('period')
      setView(isOutreachViewKey(v) ? v : 'overview')
      setPeriod(isPeriodKey(p) ? p : DEFAULT_PERIOD)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  const overview = useMemo(() => buildOverview({
    emails: data.emails, replies: data.replies, companies: data.companies, opportunities: data.opportunities,
  }, period, generatedAtMs), [data, period, generatedAtMs])
  const linkedin = useMemo(() => (data.linkedin ? linkedinCounts(data.linkedin) : null), [data.linkedin])

  const failedSources = [
    data.emails === null && 'emails', data.replies === null && 'replies',
    data.emails !== null && !data.confirmationsLoaded && 'send confirmations',
    data.companies === null && 'prospects', data.opportunities === null && 'opportunities',
    data.linkedin === null && 'LinkedIn activity', data.readiness === null && 'sending setup',
    !data.sync.loaded && 'sync status',
  ].filter((s): s is string => Boolean(s))

  const closePanel = useCallback(() => setPanel(null), [])

  return (
    <div className="space-y-5">
      <nav aria-label="Outreach views" className="flex gap-1 border-b border-zinc-200 dark:border-zinc-800">
        {VIEWS.map(v => (
          <button key={v.key} type="button" aria-current={view === v.key ? 'page' : undefined}
            onClick={() => navigate(v.key, period)}
            className={`-mb-px rounded-t-md border-b-2 px-3.5 py-2 text-[14px] font-medium ${FOCUS} ${
              view === v.key ? 'border-emerald-600 text-zinc-900 dark:border-emerald-400 dark:text-white'
                : 'border-transparent text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'}`}>
            {v.label}
            {v.key === 'emails' && data.emails && <span className="ml-1.5 text-[12px] tabular-nums text-zinc-400">{data.emails.length}</span>}
            {v.key === 'prospects' && data.companies && <span className="ml-1.5 text-[12px] tabular-nums text-zinc-400">{data.companies.length}</span>}
          </button>
        ))}
      </nav>

      {view === 'overview' && (
        <OutreachOverview
          overview={overview} period={period}
          onPeriod={p => navigate('overview', p)} onView={v => navigate(v, period)}
          readiness={data.readiness} linkedin={linkedin} sync={data.sync}
          nowMs={generatedAtMs} failedSources={failedSources}
        />
      )}
      {view === 'emails' && (
        <OutreachEmails emails={data.emails} onOpen={(companyId, emailId) => setPanel({ companyId, emailId })} />
      )}
      {view === 'prospects' && (
        <OutreachProspects companies={data.companies} onOpen={companyId => setPanel({ companyId })} />
      )}

      {panel && (
        <CompanyPanel
          key={`${panel.companyId}:${panel.emailId ?? ''}`}
          id={panel.companyId} isAdmin={isAdmin} onClose={closePanel}
          initialTab={panel.emailId !== undefined ? 'emails' : undefined} initialEmailId={panel.emailId}
        />
      )}
    </div>
  )
}
