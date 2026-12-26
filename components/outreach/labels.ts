import type { EmailState } from '@/lib/outreachMetrics'

/** Shared wording and tones for the Outreach views, so a stage or status reads the same in the
 *  overview, the lists and the detail panel. */

export const CARD = 'rounded-xl bg-white shadow-sm ring-1 ring-zinc-200 dark:bg-zinc-900/40 dark:shadow-none dark:ring-zinc-800/60'
export const FOCUS = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-600 dark:focus-visible:outline-emerald-400'
export const INPUT = `rounded-lg border border-zinc-200 bg-white px-3 py-2 text-[13px] text-zinc-800 placeholder:text-zinc-400 dark:border-zinc-700/60 dark:bg-zinc-900/60 dark:text-zinc-200 dark:placeholder:text-zinc-500 ${FOCUS}`

export const STAGE_LABEL: Record<string, string> = {
  discovered: 'Discovered', researching: 'Researching', qualified: 'Qualified fit',
  needs_contact_data: 'Missing contact info', ready_for_review: 'Draft ready',
  approved: 'Approved to send', scheduled: 'Scheduled', contacted: 'Contacted',
  following_up: 'Following up', replied: 'Replied',
  qualified_conversation: 'Qualified conversation', meeting: 'Meeting',
  opportunity: 'Opportunity', nurture: 'Nurture', closed_won: 'Won',
  closed_lost: 'Closed lost', not_fit: 'Not a fit', suppressed: 'Suppressed',
  blocked_deliverability: 'Blocked (deliverability)',
}
export const stageLabel = (stage: string) => STAGE_LABEL[stage] ?? stage

const NEUTRAL = 'bg-zinc-100 text-zinc-600 ring-zinc-200 dark:bg-zinc-700/30 dark:text-zinc-300 dark:ring-zinc-700/50'
const CYAN = 'bg-cyan-50 text-cyan-800 ring-cyan-200 dark:bg-cyan-500/15 dark:text-cyan-300 dark:ring-cyan-500/30'
const EMERALD = 'bg-emerald-50 text-emerald-800 ring-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-500/30'
const AMBER = 'bg-amber-50 text-amber-800 ring-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:ring-amber-500/30'
const RED = 'bg-red-50 text-red-700 ring-red-200 dark:bg-red-500/10 dark:text-red-300 dark:ring-red-500/25'

const STAGE_TONE: Record<string, string> = {
  contacted: CYAN, following_up: CYAN,
  replied: EMERALD, qualified_conversation: EMERALD, meeting: EMERALD, opportunity: EMERALD, closed_won: EMERALD,
  suppressed: RED, blocked_deliverability: RED,
}
export const stageTone = (stage: string) => STAGE_TONE[stage] ?? NEUTRAL

export const EMAIL_STATE_TONE: Record<EmailState, string> = {
  sent: CYAN, approved: EMERALD, pending: AMBER, rejected: NEUTRAL,
  sent_undated: AMBER, uncertain: AMBER, other: NEUTRAL,
}

export const BADGE = 'inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 text-[11.5px] font-medium ring-1'
