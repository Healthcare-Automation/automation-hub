import type { SendingReadiness } from '@/lib/outreachQueries'
import type { LinkedinCounts } from '@/lib/outreachMetrics'
import { FOCUS } from './labels'

/**
 * Sending setup and data coverage, collapsed by default. Routine cold email is autonomous now, so
 * this is reference detail rather than a gate Andy has to clear before anything happens.
 *
 * Everything here is what the Postgres mirror actually holds. The mirror does not carry the
 * sender's live state (whether cold sending is armed, today's cap, the next send window), so none
 * of that is shown or implied; sending_accounts.daily_limit is deliberately not presented as a cap.
 */
export default function SendingReadinessPanel({
  readiness, linkedin, coverage,
}: {
  readiness: SendingReadiness | null
  linkedin: LinkedinCounts | null
  /** Plain-language limits of the numbers above, plus any real gaps found in the data. */
  coverage: string[]
}) {
  // Latest check per domain: the table keeps history, only the newest row is current.
  const latestByDomain = new Map<string, SendingReadiness['domainHealth'][number]>()
  for (const d of readiness?.domainHealth ?? []) {
    const key = d.domain ?? 'unknown'
    if (!latestByDomain.has(key)) latestByDomain.set(key, d)
  }

  return (
    <details className="group rounded-xl ring-1 ring-zinc-200 dark:ring-zinc-800/60">
      <summary className={`cursor-pointer rounded-xl px-4 py-3 text-[13px] font-medium text-zinc-700 hover:text-zinc-900 dark:text-zinc-300 dark:hover:text-white ${FOCUS}`}>
        Sending setup and data coverage
      </summary>
      <div className="grid grid-cols-1 gap-x-8 gap-y-5 border-t border-zinc-200 px-4 py-4 text-[13px] sm:grid-cols-2 dark:border-zinc-800/60">
        <Block title="Sending mailbox">
          {!readiness ? <Unavailable />
            : readiness.sendingAccounts.length === 0 ? <p>No sending mailbox is registered.</p>
            : readiness.sendingAccounts.map(a => (
              <p key={a.id} className="break-words">
                {a.email_address ?? a.domain ?? 'Mailbox'}: recorded status <Code>{a.status ?? 'unknown'}</Code>
                {a.purpose ? <>, purpose <Code>{a.purpose}</Code></> : null}
              </p>
            ))}
          <Note>Whether cold sending is armed, the daily cap and the next send window live on the sender and are not mirrored here.</Note>
        </Block>

        <Block title="Domain authentication">
          {!readiness ? <Unavailable />
            : latestByDomain.size === 0 ? <p>No domain check recorded.</p>
            : Array.from(latestByDomain.values()).map(d => (
              <p key={d.domain ?? 'unknown'} className="break-words">
                {d.domain}: {[['SPF', d.spf_ok], ['DKIM', d.dkim_ok], ['DMARC', d.dmarc_ok], ['MX', d.mx_ok]]
                  .map(([name, ok]) => `${name} ${ok ? 'pass' : 'fail'}`).join(', ')}
                {d.checked_at ? <span className="text-zinc-500"> (checked {d.checked_at.slice(0, 10)})</span> : null}
              </p>
            ))}
        </Block>

        <Block title="Contacts and suppression">
          {!readiness ? <Unavailable /> : (
            <>
              <p>{readiness.pendingVerification} contact{readiness.pendingVerification === 1 ? '' : 's'} with an unknown or risky email address. The sender never emails these.</p>
              <p>{readiness.suppressionCount} address{readiness.suppressionCount === 1 ? '' : 'es'} on the suppression list.</p>
            </>
          )}
        </Block>

        <Block title="LinkedIn (manual)">
          {!linkedin ? <Unavailable /> : (
            <>
              <p>{linkedin.pendingRequests} connection request{linkedin.pendingRequests === 1 ? '' : 's'} sent and still pending.</p>
              <p>{linkedin.connected} accepted connection{linkedin.connected === 1 ? '' : 's'}.</p>
              <p>{linkedin.notSent} note{linkedin.notSent === 1 ? '' : 's'} drafted, not sent yet.</p>
            </>
          )}
          <Note>LinkedIn is never sent automatically. Open a prospect to copy a note and record what you sent.</Note>
        </Block>

        <div className="sm:col-span-2">
          <Block title="What these numbers do and do not cover">
            <ul className="list-disc space-y-1 pl-4">
              {coverage.map(line => <li key={line}>{line}</li>)}
            </ul>
          </Block>
        </div>
      </div>
    </details>
  )
}

function Block({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <h3 className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">{title}</h3>
      <div className="mt-1.5 space-y-1 leading-relaxed text-zinc-700 dark:text-zinc-300">{children}</div>
    </div>
  )
}

function Note({ children }: { children: React.ReactNode }) {
  return <p className="text-[12px] text-zinc-500">{children}</p>
}

function Code({ children }: { children: React.ReactNode }) {
  return <code className="rounded bg-zinc-100 px-1 py-0.5 text-[12px] dark:bg-zinc-800">{children}</code>
}

function Unavailable() {
  return <p className="text-zinc-500">Unavailable right now. Refresh to retry.</p>
}
