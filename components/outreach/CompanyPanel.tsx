'use client'

import { useEffect, useRef, useState } from 'react'
import type { CompanyDetail } from '@/lib/outreachQueries'
import { EMAIL_STATE_LABEL, classifyEmail, formatKstDateTime, parseTimestamp } from '@/lib/outreachMetrics'
import { formatChannelPlan } from '@/lib/outreachFormatting'

type Tab = 'score' | 'emails' | 'linkedin' | 'replies' | 'research'

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <p className="text-[10px] font-semibold uppercase tracking-wide text-zinc-500">{title}</p>
      {children}
    </div>
  )
}

function ScoreBar({ label, value, max }: { label: string; value: number | null; max: number }) {
  const v = value ?? 0
  const pct = max > 0 ? Math.min(100, Math.round((v / max) * 100)) : 0
  return (
    <div>
      <div className="flex items-center justify-between text-[11px]">
        <span className="text-zinc-600 dark:text-zinc-400">{label}</span>
        <span className="tabular-nums text-zinc-700 dark:text-zinc-300">{value ?? '—'} / {max}</span>
      </div>
      <div className="mt-1 h-1.5 rounded-full bg-zinc-200 dark:bg-zinc-800">
        <div className="h-1.5 rounded-full bg-cyan-500/70" style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}

const CONFIDENCE_TONE: Record<string, string> = {
  High: 'text-emerald-700 dark:text-emerald-300', Medium: 'text-amber-700 dark:text-amber-300', Low: 'text-red-600 dark:text-red-400',
}

function LinkedinCard({
  action, isAdmin, companyId, onDecision, onMarkSent, onMarkConnected,
}: {
  action: CompanyDetail['linkedinActions'][number]
  isAdmin: boolean
  companyId: number
  onDecision: (id: number, decision: 'approved' | 'rejected', note: string | null) => Promise<boolean>
  onMarkSent: (id: number, companyId: number) => Promise<boolean>
  onMarkConnected: (id: number, companyId: number) => Promise<boolean>
}) {
  const [rejecting, setRejecting] = useState(false)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const decided = action.status === 'approved' || action.status === 'rejected'
  // Two distinct completion states: the note went out (a request), vs the other person actually
  // accepted (a real connection). Per Andy, only the latter counts as "reached out" -- sending
  // the note is not the same as being connected.
  const noteSent = action.status === 'connection_sent'
  const connected = action.status === 'connected'

  return (
    <div className="rounded-lg bg-zinc-50 ring-zinc-200 dark:bg-zinc-800/30 dark:ring-zinc-800/60 p-3 ring-1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-[12.5px] font-medium text-zinc-800 dark:text-zinc-200">{action.contact_name ?? 'Unnamed contact'}</p>
          {action.linkedin_url && (
            <a href={action.linkedin_url} target="_blank" rel="noreferrer"
               className="text-[11px] text-cyan-600 dark:text-cyan-400 hover:underline">{action.linkedin_url}</a>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
          <span className="rounded-full bg-zinc-200/70 dark:bg-zinc-700/40 px-2 py-0.5 text-zinc-600 dark:text-zinc-400">{action.recommended_action}</span>
          <span className="rounded-full bg-zinc-200/70 dark:bg-zinc-700/40 px-2 py-0.5 text-zinc-600 dark:text-zinc-400">urgency: {action.urgency}</span>
          <span className={`rounded-full bg-zinc-200/70 dark:bg-zinc-700/40 px-2 py-0.5 ${CONFIDENCE_TONE[action.profile_confidence ?? ''] ?? 'text-zinc-600 dark:text-zinc-400'}`}>
            match confidence: {action.profile_confidence ?? 'unknown'}
          </span>
        </div>
      </div>

      {/* Fast side-by-side compare: what LinkedIn shows vs. what the company's own site/page
          confirms, so Andy can verify the match without opening a new tab. */}
      {(action.profile_summary || action.site_evidence) && (
        <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="rounded-md bg-white ring-zinc-200 dark:bg-zinc-900/50 dark:ring-zinc-800/50 p-2.5 ring-1">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-zinc-500">On LinkedIn</p>
            <p className="mt-1 text-[11px] leading-relaxed text-zinc-700 dark:text-zinc-300">{action.profile_summary ?? '—'}</p>
          </div>
          <div className="rounded-md bg-white ring-zinc-200 dark:bg-zinc-900/50 dark:ring-zinc-800/50 p-2.5 ring-1">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-zinc-500">Confirmed by company site</p>
            <p className="mt-1 text-[11px] leading-relaxed text-zinc-700 dark:text-zinc-300">{action.site_evidence ?? '—'}</p>
          </div>
        </div>
      )}

      <div className="mt-2.5 space-y-2 text-[11.5px]">
        <div>
          <p className="text-zinc-500">Connection note</p>
          <p className="mt-0.5 whitespace-pre-wrap text-zinc-700 dark:text-zinc-300">{action.connection_note}</p>
        </div>
        {action.dm_draft && (
          <div>
            <p className="text-zinc-500">DM draft</p>
            <p className="mt-0.5 whitespace-pre-wrap text-zinc-700 dark:text-zinc-300">{action.dm_draft}</p>
          </div>
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <span className={`text-[11px] font-medium ${
          action.status === 'connected' ? 'text-emerald-700 dark:text-emerald-300'
          : action.status === 'connection_sent' ? 'text-cyan-700 dark:text-cyan-300'
          : action.status === 'approved' ? 'text-emerald-700 dark:text-emerald-300'
          : action.status === 'rejected' ? 'text-red-600 dark:text-red-400' : 'text-amber-700 dark:text-amber-300'
        }`}>
          {action.status === 'queued' ? 'Awaiting your review'
            : action.status === 'connection_sent' ? 'Connection request sent — awaiting accept'
            : action.status === 'connected' ? 'Connected'
            : action.status}
          {action.verification_note && ` — ${action.verification_note}`}
        </span>

        {isAdmin && !decided && !noteSent && !connected && !rejecting && (
          <div className="flex gap-1.5">
            <button
              disabled={busy}
              onClick={async () => {
                setBusy(true); setError(null)
                const ok = await onDecision(action.id, 'approved', null)
                setBusy(false)
                if (!ok) setError('Could not save — try again.')
              }}
              className="rounded-md bg-emerald-600/80 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
            >
              Approve profile match
            </button>
            <button
              disabled={busy}
              onClick={() => setRejecting(true)}
              className="rounded-md bg-zinc-200 hover:bg-zinc-300 dark:bg-zinc-700/60 dark:hover:bg-zinc-700 px-2.5 py-1 text-[11px] font-medium text-zinc-800 dark:text-zinc-200"
            >
              Reject
            </button>
          </div>
        )}
        {isAdmin && action.status === 'approved' && !noteSent && !connected && (
          <button
            disabled={busy}
            onClick={async () => {
              setBusy(true); setError(null)
              const ok = await onMarkSent(action.id, companyId)
              setBusy(false)
              if (!ok) setError('Could not save — try again.')
            }}
            className="rounded-md bg-cyan-600/80 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-cyan-600 disabled:opacity-50"
          >
            Mark connection note as sent
          </button>
        )}
        {isAdmin && noteSent && (
          <button
            disabled={busy}
            onClick={async () => {
              setBusy(true); setError(null)
              const ok = await onMarkConnected(action.id, companyId)
              setBusy(false)
              if (!ok) setError('Could not save — try again.')
            }}
            className="rounded-md bg-emerald-600/80 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
            title="Click once you've checked LinkedIn yourself and confirmed they accepted the request."
          >
            Mark as connected
          </button>
        )}
        {isAdmin && rejecting && (
          <div className="flex flex-1 items-center gap-1.5">
            <input
              value={note}
              onChange={e => setNote(e.target.value)}
              placeholder="Why is this the wrong person?"
              className="flex-1 rounded-md border border-zinc-200 bg-white placeholder:text-zinc-400 dark:border-zinc-700/60 dark:bg-zinc-900/60 dark:placeholder:text-zinc-600 px-2 py-1 text-[11px] text-zinc-800 dark:text-zinc-200"
            />
            <button
              disabled={busy || note.trim().length === 0}
              onClick={async () => {
                setBusy(true); setError(null)
                const ok = await onDecision(action.id, 'rejected', note.trim())
                setBusy(false)
                if (ok) setRejecting(false)
                else setError('Could not save — try again.')
              }}
              className="rounded-md bg-red-600/80 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-red-600 disabled:opacity-50"
            >
              Confirm reject
            </button>
            <button onClick={() => setRejecting(false)}
              className="rounded-md px-2 py-1 text-[11px] text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-300">Cancel</button>
          </div>
        )}
      </div>
      {error && <p className="mt-1.5 text-[11px] text-red-600 dark:text-red-400">{error}</p>}
      {!isAdmin && !decided && (
        <p className="mt-2 text-[10.5px] text-zinc-500 dark:text-zinc-600">Log in as admin on the hub to approve/reject this match.</p>
      )}
    </div>
  )
}

function EmailCard({
  email, isAdmin, selected = false, onDecision, onSaveEdit,
}: {
  email: CompanyDetail['emails'][number]
  isAdmin: boolean
  /** The email the user clicked in the Emails list: pinned first and outlined. */
  selected?: boolean
  onDecision: (id: number, decision: 'approved' | 'qa_failed', note: string | null) => Promise<boolean>
  onSaveEdit: (id: number, subject: string, body: string) => Promise<boolean>
}) {
  const [failing, setFailing] = useState(false)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draftSubject, setDraftSubject] = useState(email.subject ?? '')
  const [draftBody, setDraftBody] = useState(email.body ?? '')
  // Same rules as the Emails list and KPIs (lib/outreachMetrics.ts): sent needs confirmation,
  // and a row the sender has claimed (sent or unconfirmed) never offers Approve, Edit or rewrite.
  const { state, sentMs } = classifyEmail(email)
  const wentOut = state === 'sent' || state === 'sent_undated' || state === 'uncertain'
  const decided = state !== 'pending'
  const statusLabel = state === 'sent' && email.status === 'replied' ? 'Replied'
    : state === 'sent' && email.status === 'bounced' ? 'Bounced' : EMAIL_STATE_LABEL[state]
  const createdMs = parseTimestamp(email.created_at)

  const mailtoHref = `mailto:${encodeURIComponent(email.to_email ?? '')}` +
    `?subject=${encodeURIComponent(email.subject ?? '')}&body=${encodeURIComponent((email.body ?? '').replace(/\n/g, '\r\n'))}`

  function startEditing() {
    setDraftSubject(email.subject ?? '')
    setDraftBody(email.body ?? '')
    setEditing(true)
  }

  return (
    <div data-email-card={email.id} data-selected={selected || undefined}
      className={`rounded-lg p-3.5 ${selected
        ? 'bg-white ring-2 ring-emerald-500/70 dark:bg-zinc-800/50 dark:ring-emerald-400/60'
        : 'bg-zinc-50 ring-1 ring-zinc-200 dark:bg-zinc-800/30 dark:ring-zinc-800/60'}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[12px] font-medium text-zinc-500">
          {selected && <span className="text-emerald-700 dark:text-emerald-300">Selected email · </span>}
          {email.step_number ? (email.step_number === 1 ? 'First touch (step 1)' : `Follow-up (step ${email.step_number})`) : 'Touch'} · {email.channel === 'email' ? 'Email' : email.channel ?? 'Email'}
        </p>
        <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
          state === 'approved' ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
          : state === 'rejected' ? 'bg-red-500/10 text-red-600 dark:text-red-400'
          : state === 'sent' ? 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300'
          : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
        }`}>{statusLabel}</span>
      </div>

      {/* Rendered like a real mail client compose window: From/To/Subject header block,
          divider, serif body with paragraph spacing — not a raw text blob. */}
      {!editing ? (
        <div className="mt-2.5 overflow-hidden rounded-md border border-zinc-300 bg-white shadow-sm dark:border-zinc-700 dark:bg-zinc-950">
          <table className="w-full border-collapse text-[12px]">
            <tbody>
              <tr className="border-b border-zinc-100 dark:border-zinc-800">
                <td className="w-16 px-3 py-1.5 align-top text-zinc-400 dark:text-zinc-600">From</td>
                <td className="px-3 py-1.5 text-zinc-800 dark:text-zinc-200">Andy Lee &lt;andy@meetuzu.studio&gt;</td>
              </tr>
              <tr className="border-b border-zinc-100 dark:border-zinc-800">
                <td className="px-3 py-1.5 align-top text-zinc-400 dark:text-zinc-600">To</td>
                <td className="px-3 py-1.5 text-zinc-800 dark:text-zinc-200">
                  {email.to_name ?? 'Unknown contact'}
                  {email.to_email ? ` <${email.to_email}>` : ' — no email on file'}
                </td>
              </tr>
              <tr className="border-b border-zinc-200 dark:border-zinc-800">
                <td className="px-3 py-1.5 align-top text-zinc-400 dark:text-zinc-600">Subject</td>
                <td className="px-3 py-1.5 font-medium text-zinc-900 dark:text-zinc-100">{email.subject}</td>
              </tr>
            </tbody>
          </table>
          <div className="px-4 py-4">
            {(email.body ?? '').split(/\n{2,}/).map((para, i) => (
              <p key={i} className="mb-3 whitespace-pre-wrap font-serif text-[13.5px] leading-[1.7] text-zinc-800 last:mb-0 dark:text-zinc-200">
                {para}
              </p>
            ))}
          </div>
        </div>
      ) : (
        <div className="mt-2.5 overflow-hidden rounded-md border border-cyan-400 bg-white shadow-sm dark:border-cyan-700 dark:bg-zinc-950">
          <div className="flex items-center gap-2 border-b border-zinc-200 dark:border-zinc-800 px-3 py-1.5">
            <span className="w-16 shrink-0 text-[12px] text-zinc-400 dark:text-zinc-600">Subject</span>
            <input
              value={draftSubject}
              onChange={e => setDraftSubject(e.target.value)}
              className="flex-1 bg-transparent text-[12px] font-medium text-zinc-900 dark:text-zinc-100 focus:outline-none"
            />
          </div>
          <textarea
            value={draftBody}
            onChange={e => setDraftBody(e.target.value)}
            rows={10}
            className="w-full resize-y bg-transparent px-4 py-4 font-serif text-[13.5px] leading-[1.7] text-zinc-800 dark:text-zinc-200 focus:outline-none"
          />
        </div>
      )}

      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {!editing ? (
          <>
            <a
              href={email.to_email ? mailtoHref : undefined}
              aria-disabled={!email.to_email}
              onClick={e => { if (!email.to_email) e.preventDefault() }}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium ${
                email.to_email
                  ? 'bg-cyan-600/80 text-white hover:bg-cyan-600'
                  : 'bg-zinc-200 text-zinc-400 cursor-not-allowed dark:bg-zinc-800 dark:text-zinc-600'
              }`}
            >
              Open in mail app
            </a>
            <button
              onClick={async () => {
                await navigator.clipboard.writeText(email.body ?? '')
                setCopied(true); setTimeout(() => setCopied(false), 1500)
              }}
              className="rounded-md bg-zinc-200 hover:bg-zinc-300 dark:bg-zinc-700/60 dark:hover:bg-zinc-700 px-2.5 py-1 text-[11px] font-medium text-zinc-800 dark:text-zinc-200"
            >
              {copied ? 'Copied' : 'Copy body'}
            </button>
            {isAdmin && !wentOut && (
              <button
                onClick={startEditing}
                className="rounded-md bg-zinc-200 hover:bg-zinc-300 dark:bg-zinc-700/60 dark:hover:bg-zinc-700 px-2.5 py-1 text-[11px] font-medium text-zinc-800 dark:text-zinc-200"
              >
                Edit
              </button>
            )}
          </>
        ) : (
          <>
            <button
              disabled={busy || draftSubject.trim().length === 0 || draftBody.trim().length === 0}
              onClick={async () => {
                setBusy(true); setError(null)
                const ok = await onSaveEdit(email.id, draftSubject.trim(), draftBody)
                setBusy(false)
                if (ok) setEditing(false)
                else setError('Could not save — try again.')
              }}
              className="rounded-md bg-emerald-600/80 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
            >
              Save draft
            </button>
            <button
              onClick={() => setEditing(false)}
              className="rounded-md px-2.5 py-1 text-[11px] text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-300"
            >
              Cancel
            </button>
          </>
        )}
      </div>

      <p className="mt-2 text-[10.5px] text-zinc-500 dark:text-zinc-600">
        {sentMs !== null ? `sent ${formatKstDateTime(sentMs)}`
          : email.sent_at ? `sent ${email.sent_at}`
          : `drafted ${createdMs !== null ? formatKstDateTime(createdMs) : email.created_at ?? ''}`}
      </p>
      {state === 'uncertain' && (
        <p className="mt-2 rounded-md bg-amber-500/10 px-2.5 py-1.5 text-[11.5px] text-amber-800 ring-1 ring-amber-500/25 dark:text-amber-300">
          The sender claimed this email but no completed send is recorded. It is not counted as sent.
          Check the Sent folder before any retry.
        </p>
      )}
      {email.qa_notes && (
        <details className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-500">
          <summary className="cursor-pointer hover:text-zinc-800 dark:hover:text-zinc-300">QA notes</summary>
          <p className="mt-1 whitespace-pre-wrap break-words leading-relaxed">{email.qa_notes}</p>
        </details>
      )}

      {isAdmin && !editing && !decided && !failing && (
        <div className="mt-2.5 flex gap-1.5">
          <button
            disabled={busy}
            onClick={async () => {
              setBusy(true); setError(null)
              const ok = await onDecision(email.id, 'approved', null)
              setBusy(false)
              if (!ok) setError('Could not save — try again.')
            }}
            className="rounded-md bg-emerald-600/80 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
          >
            Approve copy
          </button>
          <button
            disabled={busy}
            onClick={() => setFailing(true)}
            className="rounded-md bg-zinc-200 hover:bg-zinc-300 dark:bg-zinc-700/60 dark:hover:bg-zinc-700 px-2.5 py-1 text-[11px] font-medium text-zinc-800 dark:text-zinc-200"
          >
            Needs rewrite
          </button>
        </div>
      )}
      {isAdmin && failing && (
        <div className="mt-2.5 flex items-center gap-1.5">
          <input
            value={note}
            onChange={e => setNote(e.target.value)}
            placeholder="What's wrong with it?"
            className="flex-1 rounded-md border border-zinc-200 bg-white placeholder:text-zinc-400 dark:border-zinc-700/60 dark:bg-zinc-900/60 dark:placeholder:text-zinc-600 px-2 py-1 text-[11px] text-zinc-800 dark:text-zinc-200"
          />
          <button
            disabled={busy || note.trim().length === 0}
            onClick={async () => {
              setBusy(true); setError(null)
              const ok = await onDecision(email.id, 'qa_failed', note.trim())
              setBusy(false)
              if (ok) setFailing(false)
              else setError('Could not save — try again.')
            }}
            className="rounded-md bg-red-600/80 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-red-600 disabled:opacity-50"
          >
            Confirm
          </button>
          <button onClick={() => setFailing(false)}
            className="rounded-md px-2 py-1 text-[11px] text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-300">Cancel</button>
        </div>
      )}
      {error && <p className="mt-1.5 text-[11px] text-red-600 dark:text-red-400">{error}</p>}
      {!email.to_email && (
        <p className="mt-2 text-[10px] text-amber-700 dark:text-amber-400">
          No verified email on file for this contact yet — Open in mail app is disabled until one's added.
        </p>
      )}
    </div>
  )
}

const CLASSIFICATIONS = [
  'positive_interest', 'meeting_intent', 'question', 'soft_interest', 'not_now',
  'objection', 'already_solved', 'wrong_person', 'referral', 'unsubscribe',
  'negative', 'ooo', 'bounce', 'automated', 'other',
] as const

function LogReplyForm({ companyId, onLogged }: { companyId: number; onLogged: () => void }) {
  const [channel, setChannel] = useState('email')
  const [text, setText] = useState('')
  const [classification, setClassification] = useState<string>('question')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  return (
    <div className="rounded-lg bg-zinc-50 ring-zinc-200 dark:bg-zinc-800/30 dark:ring-zinc-800/60 p-3.5 ring-1 space-y-2">
      <p className="text-[10px] font-semibold uppercase tracking-wide text-zinc-500">Log a reply</p>
      <div className="flex gap-2">
        <select value={channel} onChange={e => setChannel(e.target.value)}
          className="rounded-md border border-zinc-200 bg-white dark:border-zinc-700/60 dark:bg-zinc-900/60 px-2 py-1 text-[11px] text-zinc-800 dark:text-zinc-200">
          <option value="email">Email</option>
          <option value="linkedin">LinkedIn</option>
        </select>
        <select value={classification} onChange={e => setClassification(e.target.value)}
          className="flex-1 rounded-md border border-zinc-200 bg-white dark:border-zinc-700/60 dark:bg-zinc-900/60 px-2 py-1 text-[11px] text-zinc-800 dark:text-zinc-200">
          {CLASSIFICATIONS.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
      </div>
      <textarea
        value={text}
        onChange={e => setText(e.target.value)}
        placeholder="Paste what they replied…"
        rows={3}
        className="w-full rounded-md border border-zinc-200 bg-white placeholder:text-zinc-400 dark:border-zinc-700/60 dark:bg-zinc-900/60 dark:placeholder:text-zinc-600 px-2 py-1.5 text-[11.5px] text-zinc-800 dark:text-zinc-200"
      />
      {classification !== 'bounce' && classification !== 'ooo' && classification !== 'automated' && (
        <p className="text-[10.5px] text-amber-700 dark:text-amber-400">
          Logging this will pause the sequence and cancel any pending follow-up/LinkedIn steps.
        </p>
      )}
      <div className="flex items-center gap-2">
        <button
          disabled={busy || text.trim().length === 0}
          onClick={async () => {
            setBusy(true); setError(null)
            const res = await fetch('/api/outreach/log-reply', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ companyId, channel, text: text.trim(), classification }),
            })
            setBusy(false)
            if (res.ok) { setText(''); onLogged() } else setError('Could not save — try again.')
          }}
          className="rounded-md bg-cyan-600/80 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-cyan-600 disabled:opacity-50"
        >
          Log reply
        </button>
        {error && <p className="text-[11px] text-red-600 dark:text-red-400">{error}</p>}
      </div>
    </div>
  )
}

function GenerateDraftButton({
  companyId, channel, label, alreadyQueued, onQueued,
}: {
  companyId: number
  channel: 'email' | 'linkedin'
  label: string
  alreadyQueued: boolean
  onQueued: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (alreadyQueued) {
    return (
      <p className="rounded-lg bg-amber-500/10 ring-1 ring-amber-500/25 px-3 py-2.5 text-[12px] text-amber-700 dark:text-amber-300">
        Generating — Hermes picks up queued requests roughly every 20 minutes. Check back shortly.
      </p>
    )
  }

  return (
    <div className="rounded-lg bg-zinc-50 ring-zinc-200 dark:bg-zinc-800/30 dark:ring-zinc-800/60 p-3.5 ring-1 text-center">
      <p className="mb-2 text-[12px] text-zinc-500 dark:text-zinc-600">No draft yet.</p>
      <button
        disabled={busy}
        onClick={async () => {
          setBusy(true); setError(null)
          const res = await fetch('/api/outreach/generate-draft', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ companyId, channel }),
          })
          setBusy(false)
          if (res.ok) onQueued()
          else setError('Could not queue — try again.')
        }}
        className="rounded-md bg-cyan-600/80 px-3 py-1.5 text-[12px] font-medium text-white hover:bg-cyan-600 disabled:opacity-50"
      >
        {busy ? 'Queuing…' : label}
      </button>
      {error && <p className="mt-1.5 text-[11px] text-red-600 dark:text-red-400">{error}</p>}
    </div>
  )
}

function ReferralNoteEditor({
  companyId, note, strength, isAdmin, onSaved,
}: {
  companyId: number
  note: string | null
  strength: string | null
  isAdmin: boolean
  onSaved: (note: string | null, strength: string | null) => void
}) {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(note ?? '')
  const [level, setLevel] = useState(strength ?? 'mutual_connection')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!isAdmin && !note) return null

  if (!editing) {
    return note ? (
      <Section title="Referral / mutual connection">
        <div className={`rounded-lg p-3 ring-1 ${
          strength === 'warm_intro' ? 'bg-emerald-500/5 ring-emerald-500/20'
          : strength === 'mutual_connection' ? 'bg-cyan-500/5 ring-cyan-500/20'
          : 'bg-zinc-100 ring-zinc-200 dark:bg-zinc-800/40 dark:ring-zinc-800/60'
        }`}>
          <p className="text-[11.5px] text-zinc-700 dark:text-zinc-300">{note}</p>
          {isAdmin && (
            <button onClick={() => setEditing(true)}
              className="mt-1.5 text-[10.5px] text-cyan-600 dark:text-cyan-400 hover:underline">Edit</button>
          )}
        </div>
      </Section>
    ) : isAdmin ? (
      <button onClick={() => setEditing(true)}
        className="rounded-md bg-zinc-200 hover:bg-zinc-300 dark:bg-zinc-700/60 dark:hover:bg-zinc-700 px-2.5 py-1 text-[11px] font-medium text-zinc-800 dark:text-zinc-200">
        + Add referral / mutual connection
      </button>
    ) : null
  }

  return (
    <Section title="Referral / mutual connection">
      <div className="space-y-1.5">
        <select value={level} onChange={e => setLevel(e.target.value)}
          className="rounded-md border border-zinc-200 bg-white dark:border-zinc-700/60 dark:bg-zinc-900/60 px-2 py-1 text-[11px] text-zinc-800 dark:text-zinc-200">
          <option value="warm_intro">Warm intro (someone will introduce us)</option>
          <option value="mutual_connection">Mutual connection (we both know someone)</option>
          <option value="cold">No connection</option>
        </select>
        <textarea
          value={text}
          onChange={e => setText(e.target.value)}
          placeholder="e.g. Sean knows the CFO from college"
          rows={2}
          className="w-full rounded-md border border-zinc-200 bg-white placeholder:text-zinc-400 dark:border-zinc-700/60 dark:bg-zinc-900/60 dark:placeholder:text-zinc-600 px-2 py-1.5 text-[11.5px] text-zinc-800 dark:text-zinc-200"
        />
        <div className="flex items-center gap-1.5">
          <button
            disabled={busy}
            onClick={async () => {
              setBusy(true); setError(null)
              const res = await fetch('/api/outreach/referral-note', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ companyId, note: text.trim() || null, strength: text.trim() ? level : null }),
              })
              setBusy(false)
              if (res.ok) { onSaved(text.trim() || null, text.trim() ? level : null); setEditing(false) }
              else setError('Could not save — try again.')
            }}
            className="rounded-md bg-emerald-600/80 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
          >
            Save
          </button>
          <button onClick={() => setEditing(false)}
            className="rounded-md px-2 py-1 text-[11px] text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-300">Cancel</button>
          {error && <p className="text-[11px] text-red-600 dark:text-red-400">{error}</p>}
        </div>
      </div>
    </Section>
  )
}

export default function CompanyPanel({
  id, isAdmin, onClose, initialTab, initialEmailId,
}: {
  id: number
  isAdmin: boolean
  onClose: () => void
  /** Tab to open on. Defaults to Score & fit, as before. */
  initialTab?: Tab
  /** Opens the Emails tab with this exact email pinned first, so a click on one email in the
   * Emails list never lands on a different draft for the same company. */
  initialEmailId?: number
}) {
  const startTab: Tab = initialTab ?? (initialEmailId !== undefined ? 'emails' : 'score')
  const [data, setData] = useState<CompanyDetail | null>(null)
  const [failReason, setFailReason] = useState<'none' | 'unauthorized' | 'error'>('none')
  const [tab, setTab] = useState<Tab>(startTab)
  const closeRef = useRef<HTMLButtonElement>(null)

  // Modal focus: move into the panel on open, hand focus back to the row that opened it on close.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null
    closeRef.current?.focus()
    return () => opener?.focus?.()
  }, [])

  function refetch() {
    fetch(`/api/outreach/company/${id}`)
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then(d => setData(d))
      .catch(() => {})
  }

  useEffect(() => {
    let live = true
    setData(null)
    setFailReason('none')
    setTab(startTab)
    fetch(`/api/outreach/company/${id}`)
      .then(r => {
        if (r.status === 401) return Promise.reject(new Error('unauthorized'))
        if (!r.ok) return Promise.reject(new Error(String(r.status)))
        return r.json()
      })
      .then(d => live && setData(d))
      .catch(err => live && setFailReason(err?.message === 'unauthorized' ? 'unauthorized' : 'error'))
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset only when the company changes
  }, [id])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  async function handleDecision(actionId: number, decision: 'approved' | 'rejected', note: string | null): Promise<boolean> {
    const res = await fetch('/api/outreach/linkedin-decision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: actionId, decision, note }),
    })
    if (res.ok && data) {
      setData({
        ...data,
        linkedinActions: data.linkedinActions.map(a =>
          a.id === actionId ? { ...a, status: decision, verification_note: note } : a),
      })
      return true
    }
    return false
  }

  async function handleMarkSent(actionId: number, companyId: number): Promise<boolean> {
    const res = await fetch('/api/outreach/linkedin-mark-sent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: actionId, companyId }),
    })
    if (res.ok) {
      refetch()
      return true
    }
    return false
  }

  async function handleMarkConnected(actionId: number, companyId: number): Promise<boolean> {
    const res = await fetch('/api/outreach/linkedin-mark-connected', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: actionId, companyId }),
    })
    if (res.ok) {
      refetch()
      return true
    }
    return false
  }

  async function handleEmailDecision(emailId: number, decision: 'approved' | 'qa_failed', note: string | null): Promise<boolean> {
    const res = await fetch('/api/outreach/email-decision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: emailId, decision, note }),
    })
    if (res.ok && data) {
      setData({
        ...data,
        emails: data.emails.map(e =>
          e.id === emailId ? { ...e, status: decision, qa_notes: note } : e),
      })
      return true
    }
    return false
  }

  async function handleSaveEmailEdit(emailId: number, subject: string, body: string): Promise<boolean> {
    const res = await fetch('/api/outreach/email-edit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: emailId, subject, text: body }),
    })
    if (res.ok && data) {
      setData({
        ...data,
        emails: data.emails.map(e =>
          e.id === emailId ? { ...e, subject, body, status: 'qa_pending', qa_notes: null } : e),
      })
      return true
    }
    return false
  }

  const TABS: { key: Tab; label: string; count?: number }[] = data ? [
    { key: 'score', label: 'Score & fit' },
    { key: 'emails', label: 'Emails', count: data.emails.length },
    { key: 'linkedin', label: 'LinkedIn', count: data.linkedinActions.length },
    { key: 'replies', label: 'Replies', count: data.replies.length },
    { key: 'research', label: 'Research', count: data.findings.length },
  ] : []

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-zinc-900/40 dark:bg-black/50 backdrop-blur-[2px]" onClick={onClose}>
      <div
        role="dialog" aria-modal="true" aria-label={data ? `${data.company.name} details` : 'Prospect details'}
        className="flex h-full w-full max-w-2xl flex-col border-l border-zinc-200 bg-white dark:border-zinc-700 dark:bg-zinc-900 shadow-2xl"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4 border-b border-zinc-200 dark:border-zinc-800 px-5 py-4">
          <div className="min-w-0">
            <h3 className="truncate text-[15px] font-semibold text-zinc-900 dark:text-zinc-100">
              {data?.company.name ?? 'Loading…'}
            </h3>
            {data && (
              <p className="mt-0.5 text-[11px] leading-snug text-zinc-500">
                {[data.company.industry, data.company.service_type, data.company.size_bucket]
                  .filter(Boolean).join(' · ')}
                {data.company.website && (
                  <> · <a href={data.company.website} target="_blank" rel="noreferrer"
                    className="text-cyan-600 dark:text-cyan-400 hover:underline">{data.company.website}</a></>
                )}
              </p>
            )}
          </div>
          <button ref={closeRef} onClick={onClose}
            className="shrink-0 rounded-md px-2 py-1 text-[12px] text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-600 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-200">
            Close
          </button>
        </div>

        {failReason === 'unauthorized' ? (
          <p className="px-5 py-10 text-center text-[12px] text-amber-700 dark:text-amber-300/80">
            Log in as admin on the hub to view this prospect's contact details and drafts.
          </p>
        ) : failReason === 'error' ? (
          <p className="px-5 py-10 text-center text-[12px] text-amber-700 dark:text-amber-300/80">
            The database was busy. Close and try again in a few seconds.
          </p>
        ) : !data ? (
          <p className="px-5 py-10 text-center text-[12px] text-zinc-500 dark:text-zinc-600">Loading…</p>
        ) : (
          <>
            <div className="flex shrink-0 gap-1 overflow-x-auto border-b border-zinc-200 dark:border-zinc-800 px-5 pt-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {TABS.map(t => (
                <button
                  key={t.key}
                  onClick={() => setTab(t.key)}
                  className={`shrink-0 whitespace-nowrap rounded-t-md px-3 py-1.5 text-[12px] font-medium transition-colors ${
                    tab === t.key
                      ? 'bg-zinc-100 text-zinc-900 dark:bg-zinc-800 dark:text-white'
                      : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-300'
                  }`}
                >
                  {t.label}{t.count !== undefined ? ` (${t.count})` : ''}
                </button>
              ))}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
              {tab === 'score' && (
                <div className="space-y-4">
                  <div className="flex items-center gap-4 rounded-lg bg-zinc-50 ring-zinc-200 dark:bg-zinc-800/30 dark:ring-zinc-800/60 p-3.5 ring-1">
                    <p className="text-[30px] font-semibold tabular-nums text-cyan-700 dark:text-cyan-300">
                      {data.company.lead_score ?? '—'}
                    </p>
                    <div className="text-[11px] text-zinc-500">
                      <p>pipeline stage: <span className="text-zinc-700 dark:text-zinc-300">{data.company.pipeline_stage}</span></p>
                      <p>research tier: <span className="text-zinc-700 dark:text-zinc-300">{data.company.research_tier ?? '—'}</span></p>
                      {data.company.do_not_contact && <p className="text-red-600 dark:text-red-400">DO NOT CONTACT{data.company.do_not_contact_reason ? `: ${data.company.do_not_contact_reason}` : ''}</p>}
                    </div>
                  </div>

                  {data.scoreBreakdown && (
                    <Section title="Score breakdown">
                      <div className="space-y-2.5">
                        <ScoreBar label="Business model fit" value={data.scoreBreakdown.business_model_fit} max={20} />
                        <ScoreBar label="Operational opportunity" value={data.scoreBreakdown.operational_opportunity} max={25} />
                        <ScoreBar label="Economic importance" value={data.scoreBreakdown.economic_importance} max={15} />
                        <ScoreBar label="UZU credibility" value={data.scoreBreakdown.uzu_credibility} max={15} />
                        <ScoreBar label="Decision-maker access" value={data.scoreBreakdown.decision_maker_access} max={10} />
                        <ScoreBar label="Timing / trigger" value={data.scoreBreakdown.timing_trigger} max={5} />
                        <ScoreBar label="Personalization evidence" value={data.scoreBreakdown.personalization_evidence} max={10} />
                      </div>
                      {data.scoreBreakdown.rationale && (
                        <p className="mt-2 text-[11.5px] leading-relaxed text-zinc-600 dark:text-zinc-400">{data.scoreBreakdown.rationale}</p>
                      )}
                    </Section>
                  )}

                  {(data.company.open_roles_count ?? 0) > 0 && (
                    <Section title="Live hiring signal">
                      <div className="rounded-lg bg-emerald-500/5 ring-1 ring-emerald-500/20 p-3">
                        <p className="text-[11.5px] text-zinc-700 dark:text-zinc-300">
                          <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                            {data.company.open_roles_count} open role{data.company.open_roles_count === 1 ? '' : 's'}
                          </span> found on the company's own careers page
                          {data.company.open_roles_last_checked && (
                            <span className="text-zinc-500"> — checked {data.company.open_roles_last_checked}</span>
                          )}
                        </p>
                        {data.company.open_roles_titles && (
                          <p className="mt-1 text-[11px] text-zinc-600 dark:text-zinc-400">
                            {(() => {
                              try { return (JSON.parse(data.company.open_roles_titles) as string[]).join(' · ') }
                              catch { return data.company.open_roles_titles }
                            })()}
                          </p>
                        )}
                      </div>
                    </Section>
                  )}

                  <ReferralNoteEditor
                    companyId={id} note={data.company.referral_note} strength={data.company.referral_strength}
                    isAdmin={isAdmin}
                    onSaved={(note, strength) => setData({ ...data, company: { ...data.company, referral_note: note, referral_strength: strength } })}
                  />

                  {data.hypothesis && (
                    <Section title="Opportunity hypothesis">
                      <div className="space-y-2 text-[11.5px] leading-relaxed text-zinc-700 dark:text-zinc-300">
                        {data.hypothesis.problem_hypothesis && <p><span className="text-zinc-500">Problem: </span>{data.hypothesis.problem_hypothesis}</p>}
                        {data.hypothesis.opportunity_hypothesis && <p><span className="text-zinc-500">Opportunity: </span>{data.hypothesis.opportunity_hypothesis}</p>}
                        {data.hypothesis.why_uzu && <p><span className="text-zinc-500">Why UZU: </span>{data.hypothesis.why_uzu}</p>}
                        {data.hypothesis.why_now && <p><span className="text-zinc-500">Why now: </span>{data.hypothesis.why_now}</p>}
                        {data.hypothesis.confidence && <p className="text-zinc-500">Confidence: {data.hypothesis.confidence}</p>}
                      </div>
                    </Section>
                  )}

                  {data.company.contact_name && (
                    <Section title="Decision maker">
                      <p className="text-[11.5px] text-zinc-700 dark:text-zinc-300">
                        {data.company.contact_name}{data.company.contact_title ? ` — ${data.company.contact_title}` : ''}
                      </p>
                      <p className="text-[11px] text-zinc-500">
                        {data.company.contact_email ?? 'no email'} · status: {data.company.contact_email_status ?? 'unknown'}
                      </p>
                    </Section>
                  )}
                </div>
              )}

              {tab === 'emails' && (
                <div className="space-y-3">
                  <p className="rounded-lg bg-cyan-500/5 ring-1 ring-cyan-500/20 px-3 py-2 text-[11px] leading-relaxed text-zinc-600 dark:text-zinc-400">
                    Each card is the exact email as written. Approved emails are sent automatically from
                    andy@meetuzu.studio when the sender&apos;s rules allow, so there is nothing to send by hand.
                    Edit or reject a draft here only if something looks wrong.
                  </p>
                  {data.sequence && (
                    <div className="rounded-lg bg-zinc-50 ring-zinc-200 dark:bg-zinc-800/30 dark:ring-zinc-800/60 p-3 ring-1 flex flex-wrap items-center justify-between gap-2">
                      <p className="text-[11px] text-zinc-600 dark:text-zinc-400">
                        Sequence: <span className="font-medium text-zinc-800 dark:text-zinc-200">{data.sequence.status}</span>
                        {data.sequence.channel_plan && ` · ${formatChannelPlan(data.sequence.channel_plan)}`}
                      </p>
                      {data.sequence.status === 'paused' && (
                        <span className="text-[10.5px] text-amber-700 dark:text-amber-400">paused — human reply detected</span>
                      )}
                    </div>
                  )}
                  {data.emails.length === 0 && (
                    <GenerateDraftButton
                      companyId={id} channel="email" label="Generate draft"
                      alreadyQueued={data.pendingDraftRequests.some(r => r.channel === 'email' || r.channel === 'both')}
                      onQueued={refetch}
                    />
                  )}
                  {initialEmailId !== undefined && !data.emails.some(e => e.id === initialEmailId) && (
                    <p className="rounded-lg bg-amber-500/10 px-3 py-2 text-[12px] text-amber-700 ring-1 ring-amber-500/25 dark:text-amber-300">
                      That email is no longer on file for this company. Showing the emails that are.
                    </p>
                  )}
                  {/* The clicked email first, then the rest in their existing order. */}
                  {[...data.emails.filter(e => e.id === initialEmailId), ...data.emails.filter(e => e.id !== initialEmailId)].map(e => (
                    <EmailCard key={e.id} email={e} isAdmin={isAdmin} selected={e.id === initialEmailId}
                      onDecision={handleEmailDecision} onSaveEdit={handleSaveEmailEdit} />
                  ))}
                </div>
              )}

              {tab === 'linkedin' && (
                <div className="space-y-3">
                  <p className="rounded-lg bg-cyan-500/5 ring-1 ring-cyan-500/20 px-3 py-2 text-[11px] leading-relaxed text-zinc-600 dark:text-zinc-400">
                    LinkedIn has no send API here on purpose — sending automatically is what gets accounts
                    flagged. This tab stages a connection note (and DM once connected) for Andy to copy and
                    send manually from his own LinkedIn. Approve the profile match, send the note yourself
                    and mark it sent, then check back on LinkedIn later and mark it connected once they
                    actually accept — sending the note isn't the same as being reached out to.
                  </p>
                  {data.linkedinActions.length === 0 && (
                    <GenerateDraftButton
                      companyId={id} channel="linkedin" label="Generate LinkedIn draft"
                      alreadyQueued={data.pendingDraftRequests.some(r => r.channel === 'linkedin' || r.channel === 'both')}
                      onQueued={refetch}
                    />
                  )}
                  {data.linkedinActions.map(a => (
                    <LinkedinCard key={a.id} action={a} isAdmin={isAdmin} companyId={id}
                      onDecision={handleDecision} onMarkSent={handleMarkSent} onMarkConnected={handleMarkConnected} />
                  ))}
                </div>
              )}

              {tab === 'replies' && (
                <div className="space-y-3">
                  {isAdmin && <LogReplyForm companyId={id} onLogged={refetch} />}
                  {data.replies.length === 0 && <p className="text-[12px] text-zinc-500 dark:text-zinc-600">No replies yet.</p>}
                  {data.replies.map(r => (
                    <div key={r.id} className="rounded-lg bg-zinc-50 ring-zinc-200 dark:bg-zinc-800/30 dark:ring-zinc-800/60 p-3.5 ring-1">
                      <div className="flex items-center justify-between">
                        <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
                          {r.classification ?? 'unclassified'}
                        </span>
                        <span className="text-[10.5px] text-zinc-500 dark:text-zinc-600">{r.channel} · {r.received_at}</span>
                      </div>
                      {r.body && <p className="mt-2 whitespace-pre-wrap text-[11.5px] text-zinc-700 dark:text-zinc-300">{r.body}</p>}
                      {r.next_action && <p className="mt-2 text-[11px] text-cyan-700 dark:text-cyan-300">Next: {r.next_action}</p>}
                    </div>
                  ))}
                </div>
              )}

              {tab === 'research' && (
                <div className="space-y-2">
                  {data.findings.length === 0 && <p className="text-[12px] text-zinc-500 dark:text-zinc-600">No findings recorded.</p>}
                  {data.findings.map((f, i) => (
                    <div key={i} className="rounded-lg bg-zinc-50 ring-zinc-200 dark:bg-zinc-800/30 dark:ring-zinc-800/60 p-3 ring-1">
                      <div className="flex items-center justify-between">
                        <span className="text-[10.5px] uppercase tracking-wide text-zinc-500">{f.category ?? 'general'}</span>
                        <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                          f.evidence_label === 'FACT' ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : f.evidence_label === 'INFERENCE' ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                          : 'bg-zinc-200/70 text-zinc-600 dark:bg-zinc-700/40 dark:text-zinc-400'
                        }`}>{f.evidence_label}</span>
                      </div>
                      <p className="mt-1.5 text-[11.5px] leading-relaxed text-zinc-700 dark:text-zinc-300">{f.finding}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
