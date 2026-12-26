'use client'

import { useMemo, useState } from 'react'
import {
  EMAIL_FILTER_LABEL, EMAIL_STATE_LABEL, TOUCH_LABEL, emailFilterCounts, emailRows, filterEmailRows,
  formatKstDateTime, type EmailFact, type EmailRow, type EmailStateFilter, type TouchFilter,
} from '@/lib/outreachMetrics'
import { BADGE, CARD, EMAIL_STATE_TONE, FOCUS, INPUT } from './labels'

const STATE_FILTERS: EmailStateFilter[] = ['all', 'sent', 'approved', 'pending', 'rejected', 'check']

function when(row: EmailRow): string {
  if (row.state === 'uncertain') return 'Claimed by the sender, send not confirmed. Check the Sent folder before any retry'
  if (row.activityMs === null) return row.state === 'sent_undated' ? 'Send time missing' : 'No date recorded'
  return `${row.sentMs !== null ? 'Sent' : 'Drafted'} ${formatKstDateTime(row.activityMs)}`
}

/**
 * Every email row in the mirror: first touches and follow-ups, sent, approved, pending and
 * rejected. The default filter is All, and the performance period on the overview never applies
 * here, so an old draft cannot silently disappear. Clicking a row opens that exact email in the
 * company panel.
 */
export default function OutreachEmails({
  emails, onOpen,
}: { emails: EmailFact[] | null; onOpen: (companyId: number, emailId: number) => void }) {
  const [query, setQuery] = useState('')
  const [state, setState] = useState<EmailStateFilter>('all')
  const [touch, setTouch] = useState<TouchFilter>('all')

  const rows = useMemo(() => (emails ? emailRows(emails) : []), [emails])
  const counts = useMemo(() => emailFilterCounts(rows), [rows])
  const filtered = useMemo(() => filterEmailRows(rows, { state, touch, query }), [rows, state, touch, query])

  if (!emails) {
    return <p className={`${CARD} px-4 py-10 text-center text-[13px] text-zinc-500`}>Emails are unavailable right now. Refresh to retry.</p>
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <input type="search" value={query} onChange={e => setQuery(e.target.value)}
          aria-label="Search emails by company, contact or subject"
          placeholder="Search company, contact or subject"
          className={`min-w-0 flex-1 basis-56 ${INPUT}`} />
        <select value={touch} onChange={e => setTouch(e.target.value as TouchFilter)} aria-label="Filter by touch"
          className={INPUT}>
          <option value="all">All touches</option>
          <option value="first">First touches</option>
          <option value="followup">Follow-ups</option>
        </select>
      </div>

      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by status">
        {STATE_FILTERS.filter(f => f !== 'check' || counts.check > 0).map(f => (
          <button key={f} type="button" aria-pressed={state === f} onClick={() => setState(f)}
            className={`rounded-full px-3 py-1.5 text-[12.5px] font-medium ring-1 ${FOCUS} ${
              state === f ? 'bg-zinc-900 text-white ring-zinc-900 dark:bg-white dark:text-zinc-900 dark:ring-white'
                : 'bg-white text-zinc-700 ring-zinc-200 hover:bg-zinc-50 dark:bg-zinc-900/60 dark:text-zinc-300 dark:ring-zinc-700/60 dark:hover:bg-zinc-800/60'}`}>
            {EMAIL_FILTER_LABEL[f]} <span className="tabular-nums opacity-70">{counts[f]}</span>
          </button>
        ))}
        <span className="ml-auto text-[12px] tabular-nums text-zinc-500" data-testid="email-count">
          {filtered.length} of {rows.length} emails
        </span>
      </div>

      <ul className={`${CARD} divide-y divide-zinc-100 overflow-hidden dark:divide-zinc-800/70`}>
        {filtered.map(row => (
          <li key={row.id}>
            <button type="button" onClick={() => onOpen(row.company_id, row.id)} data-email-id={row.id}
              className={`grid w-full grid-cols-1 gap-x-4 gap-y-1.5 px-4 py-3 text-left hover:bg-zinc-50 md:grid-cols-[minmax(0,1fr)_auto] md:items-center dark:hover:bg-zinc-800/40 ${FOCUS} focus-visible:-outline-offset-2`}>
              <span className="min-w-0">
                <span className="block truncate text-[14px] font-medium text-zinc-900 dark:text-zinc-100">
                  {row.subject?.trim() || '(no subject)'}
                </span>
                <span className="mt-0.5 block truncate text-[12.5px] text-zinc-600 dark:text-zinc-400">
                  {row.company_name ?? `Company ${row.company_id}`}
                  {row.contact_name ? ` · ${row.contact_name}` : ''}
                  {row.contact_email ? ` · ${row.contact_email}` : ''}
                </span>
                <span className="mt-0.5 block text-[12px] text-zinc-500">
                  {when(row)}
                  {row.verificationHold && <span className="text-amber-700 dark:text-amber-300"> · Held: contact email not verified</span>}
                </span>
              </span>
              <span className="flex flex-wrap items-center gap-1.5 md:justify-end">
                <span className="text-[12px] text-zinc-500">
                  {TOUCH_LABEL[row.touch]}{row.step_number ? ` (step ${row.step_number})` : ''}
                </span>
                <span className={`${BADGE} ${EMAIL_STATE_TONE[row.state]}`}>{EMAIL_STATE_LABEL[row.state]}</span>
              </span>
            </button>
          </li>
        ))}
        {filtered.length === 0 && (
          <li className="px-4 py-10 text-center text-[13px] text-zinc-500">
            {rows.length === 0 ? 'No emails have been drafted yet.' : 'No emails match these filters.'}
          </li>
        )}
      </ul>
    </div>
  )
}
