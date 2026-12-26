import { cookies } from 'next/headers'
import { ADMIN_COOKIE_NAME, verifyAdminCookieValue } from '@/lib/adminAuth'
import {
  getOutreachCompanies, getOutreachEmailFacts, getOutreachLastSyncedAt, getOutreachLinkedinStatusCounts,
  getOutreachOpportunityFacts, getOutreachReplyFacts, getOutreachSendConfirmedEmailIds, getSendingReadiness,
} from '@/lib/outreachQueries'
import { isOutreachConfigured } from '@/lib/outreachDb'
import { DEFAULT_PERIOD, attachSendConfirmations, isOutreachViewKey, isPeriodKey } from '@/lib/outreachMetrics'
import OutreachView from '@/components/outreach/OutreachView'
import { HubNav } from '@/components/HubNav'

export const dynamic = 'force-dynamic'

type Loaded<T> = { ok: true; value: T } | { ok: false }

/** One source failing must never blank the page: each query settles on its own, and a failure
 * becomes "unavailable" for just the tiles and lists that read it. */
async function load<T>(label: string, fn: () => Promise<T>): Promise<Loaded<T>> {
  try {
    return { ok: true, value: await fn() }
  } catch (err) {
    console.error(`Failed to load outreach ${label}:`, err)
    return { ok: false }
  }
}
const orNull = <T,>(r: Loaded<T>): T | null => (r.ok ? r.value : null)

/** UZU outreach performance: how the autonomous cold-email engine is doing, plus every email and
 * prospect on demand. Reads the outreach_* mirror tables (synced from the SQLite working DB on
 * the VPS by /root/projects/internal/outreach_automation/scripts/sync_to_postgres.py).
 * Admin-only via proxy.ts; the manual actions in the company panel re-check the admin cookie. */
export default async function OutreachPage({
  searchParams,
}: { searchParams: Promise<{ [key: string]: string | string[] | undefined }> }) {
  const cookieStore = await cookies()
  const isAdmin = await verifyAdminCookieValue(cookieStore.get(ADMIN_COOKIE_NAME)?.value)
  const params = await searchParams

  if (!isOutreachConfigured) {
    return (
      <main className="min-h-screen flex items-center justify-center" style={{ background: 'var(--background)' }}>
        <p className="text-sm text-zinc-500">Set DATABASE_URL to show Outreach here.</p>
      </main>
    )
  }

  const [companies, emails, confirmed, replies, opportunities, linkedin, readiness, lastSynced] = await Promise.all([
    load('companies', getOutreachCompanies),
    load('emails', getOutreachEmailFacts),
    load('send confirmations', getOutreachSendConfirmedEmailIds),
    load('replies', getOutreachReplyFacts),
    load('opportunities', getOutreachOpportunityFacts),
    load('linkedin', getOutreachLinkedinStatusCounts),
    load('readiness', getSendingReadiness),
    load('sync meta', getOutreachLastSyncedAt),
  ])

  return (
    <main className="min-h-screen" style={{ background: 'var(--background)' }}>
      <div className="mx-auto max-w-6xl px-4 py-8 sm:px-8">
        <header className="mb-5 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-xl font-semibold tracking-tight text-zinc-900 dark:text-white">UZU Outreach</h1>
            <p className="mt-1 text-[13px] text-zinc-500">How cold email is performing, with every email and prospect one click away.</p>
          </div>
          {isAdmin && <HubNav active="outreach" />}
        </header>

        <OutreachView
          data={{
            companies: orNull(companies), replies: orNull(replies),
            // Without confirmations a claimed-but-unsent row stays "unconfirmed", never "sent".
            emails: emails.ok ? attachSendConfirmations(emails.value, orNull(confirmed)) : null,
            confirmationsLoaded: confirmed.ok,
            opportunities: orNull(opportunities), linkedin: orNull(linkedin), readiness: orNull(readiness),
            sync: { loaded: lastSynced.ok, at: orNull(lastSynced) },
          }}
          isAdmin={isAdmin}
          generatedAtMs={Date.now()}
          initialView={isOutreachViewKey(params.view) ? params.view : 'overview'}
          initialPeriod={isPeriodKey(params.period) ? params.period : DEFAULT_PERIOD}
        />
      </div>
    </main>
  )
}
