import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  attachSendConfirmations,
  buildActivitySeries,
  buildOverview,
  classifyEmail,
  emailFilterCounts,
  emailRows,
  filterEmailRows,
  filterProspects,
  formatRate,
  integerTicks,
  isEmailReply,
  isVerificationHold,
  kstDayKey,
  linkedinCounts,
  parseTimestamp,
  pipelineBreakdown,
  queueSnapshot,
  recordedSends,
  replyKind,
  replyMetric,
  resolvePeriod,
  sentMetric,
  trackedOutcomes,
  type EmailFact,
  type ProspectLike,
  type ReplyFact,
} from '../lib/outreachMetrics'

// Monday 2026-10-12 17:30 KST.
const NOW = Date.parse('2026-10-12T08:30:00Z')

let nextId = 1
function email(over: Partial<EmailFact> = {}): EmailFact {
  return {
    id: nextId++, company_id: 1, company_name: 'Acme', company_lead_score: 70, company_do_not_contact: false,
    contact_name: 'Pat Doe', contact_email: 'pat@acme.test', contact_email_status: 'verified',
    subject: 'Hello', status: 'approved', sent_at: null, created_at: '2026-10-01T00:00:00Z',
    step_number: 1, qa_notes: null, sender_confirmed: false, ...over,
  }
}
function reply(over: Partial<ReplyFact> = {}): ReplyFact {
  return {
    id: nextId++, company_id: 1, contact_id: null, email_id: null, channel: 'email',
    classification: 'positive_interest', received_at: '2026-10-08T00:00:00Z', ...over,
  }
}

// --- timestamps and KST boundaries -----------------------------------------------------------

test('parseTimestamp reads the shapes the mirror actually holds', () => {
  const expected = Date.parse('2026-10-06T12:04:28.875Z')
  assert.equal(parseTimestamp('2026-10-06T12:04:28.875343+00:00'), expected)
  assert.equal(parseTimestamp('2026-10-06 12:04:28+00'), Date.parse('2026-10-06T12:04:28Z'))
  assert.equal(parseTimestamp('2026-10-06 12:04:28'), Date.parse('2026-10-06T12:04:28Z'), 'naive SQLite time is UTC')
  assert.equal(parseTimestamp('2026-10-06T21:04:28+09:00'), Date.parse('2026-10-06T12:04:28Z'))
  assert.equal(parseTimestamp('2026-10-06T08:04:28-0400'), Date.parse('2026-10-06T12:04:28Z'))
})

test('parseTimestamp rejects missing and malformed values instead of guessing a day', () => {
  for (const bad of [null, undefined, '', 'yesterday', '2026-10-06', '2026-13-01T00:00:00Z',
    '2026-02-31T00:00:00Z', '2026-10-06T25:00:00Z', '06/10/2026 12:00']) {
    assert.equal(parseTimestamp(bad as string | null), null, String(bad))
  }
})

test('an instant is bucketed by KST calendar day, not UTC day', () => {
  // 14:59:59 UTC is 23:59:59 KST the same day; 15:00:00 UTC is already midnight KST the next day.
  assert.equal(kstDayKey(Date.parse('2026-10-06T14:59:59Z')), '2026-10-06')
  assert.equal(kstDayKey(Date.parse('2026-10-06T15:00:00Z')), '2026-10-07')
})

test('a 7 day period is the last seven KST days including today', () => {
  const p = resolvePeriod('7d', NOW)
  assert.equal(p.startDay, '2026-10-06')
  assert.equal(p.endDay, '2026-10-12')
  assert.equal(p.startMs, Date.parse('2026-10-05T15:00:00Z'), 'starts at 00:00 KST on Oct 6')
  assert.equal(p.rangeLabel, 'Oct 6 to Oct 12, 2026 KST')
})

test('sends just inside and just outside the KST midnight boundary land on the right side', () => {
  const emails = [
    email({ company_id: 1, status: 'sent', sent_at: '2026-10-05T14:59:59+00:00' }), // Oct 5 23:59 KST: outside 7d
    email({ company_id: 2, status: 'sent', sent_at: '2026-10-05T15:00:00+00:00' }), // Oct 6 00:00 KST: inside
  ]
  const week = sentMetric(emails, resolvePeriod('7d', NOW))
  assert.equal(week.total, 1)
  assert.equal(sentMetric(emails, resolvePeriod('30d', NOW)).total, 2)

  const series = buildActivitySeries(emails, [], resolvePeriod('7d', NOW))
  assert.equal(series.points.length, 7)
  assert.equal(series.points[0].startDay, '2026-10-06')
  assert.equal(series.points[0].firstTouches, 1)
})

test('all time has no lower bound and charts from the earliest recorded activity', () => {
  const emails = [email({ status: 'sent', sent_at: '2026-03-01T00:00:00Z' })]
  const o = buildOverview({ emails, replies: [], companies: [], opportunities: [] }, 'all', NOW)
  assert.equal(o.period.startMs, null)
  assert.equal(o.period.startDay, '2026-03-01')
  assert.equal(o.sent?.total, 1)
  assert.equal(o.activity?.bucket, 'week', 'long ranges are summed into weeks')
  assert.equal(o.activity?.points.reduce((n, p) => n + p.firstTouches, 0), 1, 'bucketing loses nothing')
})

// --- what counts as a send -------------------------------------------------------------------

test('replied and bounced emails with a send time still count as sends', () => {
  const emails = [
    email({ company_id: 1, status: 'sent', sent_at: '2026-10-06T12:00:00Z' }),
    email({ company_id: 2, status: 'replied', sent_at: '2026-10-07T12:00:00Z' }),
    email({ company_id: 3, status: 'bounced', sent_at: '2026-10-08T12:00:00Z' }),
  ]
  const m = sentMetric(emails, resolvePeriod('30d', NOW))
  assert.equal(m.total, 3)
  assert.equal(m.companies, 3)
  assert.equal(m.bounced, 1)
})

test('a stale approved status with a confirmed send is a send, and is not also in the queue', () => {
  const stale = email({ status: 'approved', sent_at: '2026-10-06T12:00:00Z', sender_confirmed: true })
  assert.equal(classifyEmail(stale).state, 'sent')
  assert.equal(sentMetric([stale], resolvePeriod('30d', NOW)).total, 1)
  assert.equal(queueSnapshot([stale]).approved, 0)
  const counts = emailFilterCounts(emailRows([stale]))
  assert.equal(counts.sent, 1)
  assert.equal(counts.approved, 0)
})

test('sent status without a usable send time is a coverage gap, not a counted send', () => {
  const emails = [
    email({ status: 'sent', sent_at: null }),
    email({ status: 'sent', sent_at: 'not a date' }),
    email({ status: 'sent', sent_at: '2026-10-06T12:00:00Z' }),
  ]
  const m = sentMetric(emails, resolvePeriod('all', NOW))
  assert.equal(m.total, 1)
  assert.equal(m.undated, 2)
  assert.equal(recordedSends(emails).length, 1)
})

test('uncertain, errored and reserved rows are never confident sends, even with a timestamp', () => {
  const emails = ['send_uncertain', 'error', 'reserved'].map(status =>
    email({ status, sent_at: '2026-10-06T12:00:00Z' }))
  const m = sentMetric(emails, resolvePeriod('all', NOW))
  assert.equal(m.total, 0)
  assert.equal(m.uncertain, 3)
  assert.equal(emailFilterCounts(emailRows(emails)).check, 3, 'still listed, under Needs a check')
})

test('first touches and follow-ups are split by sequence step', () => {
  const emails = [
    email({ company_id: 1, step_number: 1, status: 'sent', sent_at: '2026-10-06T12:00:00Z' }),
    email({ company_id: 1, step_number: 2, status: 'sent', sent_at: '2026-10-09T12:00:00Z' }),
    email({ company_id: 2, step_number: 1, status: 'sent', sent_at: '2026-10-07T12:00:00Z' }),
  ]
  const m = sentMetric(emails, resolvePeriod('30d', NOW))
  assert.deepEqual([m.total, m.firstTouches, m.followUps, m.companies], [3, 2, 1, 2])
})

test('a send with no sequence step is a first touch only if nothing was sent to that company before', () => {
  const emails = [
    email({ company_id: 1, step_number: null, status: 'sent', sent_at: '2026-10-06T12:00:00Z' }),
    email({ company_id: 1, step_number: null, status: 'sent', sent_at: '2026-10-08T12:00:00Z' }),
  ]
  const m = sentMetric(emails, resolvePeriod('30d', NOW))
  assert.deepEqual([m.firstTouches, m.followUps], [1, 1])
})

// --- replies: classification, dedupe, cohort vs activity -------------------------------------

test('only positive_interest and meeting_intent are positive; automated classes are not human', () => {
  assert.equal(replyKind('positive_interest'), 'positive')
  assert.equal(replyKind('meeting_intent'), 'positive')
  for (const c of ['ooo', 'bounce', 'automated']) assert.equal(replyKind(c), 'automated', c)
  for (const c of ['negative', 'unsubscribe', 'not_now', 'question', 'soft_interest', 'objection']) {
    assert.equal(replyKind(c), 'human', c)
  }
  assert.equal(replyKind(null), 'unclassified')
})

test('out of office, automated, bounce and negative replies never count as positive', () => {
  const emails = [email({ company_id: 1, status: 'sent', sent_at: '2026-10-06T12:00:00Z' })]
  const replies = ['ooo', 'automated', 'bounce', 'negative'].map(classification =>
    reply({ company_id: 1, classification, received_at: '2026-10-07T00:00:00Z' }))
  const m = replyMetric(emails, replies, resolvePeriod('30d', NOW))
  assert.equal(m.positiveCompanies, 0)
  assert.equal(m.positiveRate, 0)
  assert.equal(m.receivedPositive, 0)
  assert.equal(m.receivedHuman, 1, 'the negative reply is a human reply, the other three are not')
  assert.equal(m.receivedAutomated, 3)
  assert.equal(m.repliedCompanies, 1)
})

test('several positive replies and contacts at one company are one positive company', () => {
  const emails = [
    email({ company_id: 1, status: 'sent', sent_at: '2026-10-06T12:00:00Z' }),
    email({ company_id: 2, status: 'sent', sent_at: '2026-10-06T13:00:00Z' }),
  ]
  const replies = [
    reply({ company_id: 1, contact_id: 10, classification: 'positive_interest', received_at: '2026-10-07T00:00:00Z' }),
    reply({ company_id: 1, contact_id: 11, classification: 'meeting_intent', received_at: '2026-10-08T00:00:00Z' }),
    reply({ company_id: 1, contact_id: null, email_id: null, classification: 'positive_interest', received_at: '2026-10-09T00:00:00Z' }),
  ]
  const m = replyMetric(emails, replies, resolvePeriod('30d', NOW))
  assert.equal(m.cohortCompanies, 2)
  assert.equal(m.positiveCompanies, 1)
  assert.equal(m.positiveRate, 0.5)
  assert.equal(m.receivedPositive, 3, 'activity counts replies, conversion counts companies')
})

test('cohort conversion and replies received in the period are different numbers', () => {
  // Company 1 was first emailed in September, replied positively last week.
  const emails = [
    email({ company_id: 1, status: 'replied', sent_at: '2026-09-10T12:00:00Z' }),
    email({ company_id: 2, status: 'sent', sent_at: '2026-10-08T12:00:00Z' }),
  ]
  const replies = [reply({ company_id: 1, received_at: '2026-10-09T00:00:00Z' })]

  const week = replyMetric(emails, replies, resolvePeriod('7d', NOW))
  assert.equal(week.receivedPositive, 1, 'the reply arrived this week')
  assert.equal(week.cohortCompanies, 1, 'only company 2 was first emailed this week')
  assert.equal(week.positiveCompanies, 0, 'and company 2 has not replied')
  assert.equal(week.positiveRate, 0)

  const quarter = replyMetric(emails, replies, resolvePeriod('90d', NOW))
  assert.equal(quarter.cohortCompanies, 2)
  assert.equal(quarter.positiveCompanies, 1)
})

test('a reply dated before the first email, or after the period end, does not convert the cohort', () => {
  const emails = [email({ company_id: 1, status: 'sent', sent_at: '2026-10-06T12:00:00Z' })]
  const early = [reply({ company_id: 1, received_at: '2026-10-01T00:00:00Z' })]
  assert.equal(replyMetric(emails, early, resolvePeriod('30d', NOW)).positiveCompanies, 0)
  const future = [reply({ company_id: 1, received_at: '2026-10-20T00:00:00Z' })]
  assert.equal(replyMetric(emails, future, resolvePeriod('30d', NOW)).positiveCompanies, 0)
})

test('LinkedIn replies and replies to never-emailed companies stay out of email conversion', () => {
  const emails = [email({ company_id: 1, status: 'sent', sent_at: '2026-10-06T12:00:00Z' })]
  const replies = [
    reply({ company_id: 1, channel: 'linkedin', received_at: '2026-10-07T00:00:00Z' }),
    reply({ company_id: 99, channel: 'email', received_at: '2026-10-07T00:00:00Z' }),
  ]
  const m = replyMetric(emails, replies, resolvePeriod('30d', NOW))
  assert.equal(m.positiveCompanies, 0)
  assert.equal(m.cohortCompanies, 1)
  assert.equal(m.receivedPositive, 1, 'the email reply from company 99 is still activity')
  assert.equal(isEmailReply({ channel: null, email_id: 5 }), true)
  assert.equal(isEmailReply({ channel: null, email_id: null }), false)
})

test('an empty cohort has no rate: null, never 0% or 100%', () => {
  const m = replyMetric([], [], resolvePeriod('7d', NOW))
  assert.equal(m.cohortCompanies, 0)
  assert.equal(m.positiveRate, null)
  assert.equal(formatRate(m.positiveRate), null)
  assert.equal(formatRate(0), '0%')
  assert.equal(formatRate(0.5), '50%')
  assert.equal(formatRate(1 / 30), '3.3%')
})

// --- empty vs unavailable --------------------------------------------------------------------

test('empty real data is zero', () => {
  const o = buildOverview({ emails: [], replies: [], companies: [], opportunities: [] }, '30d', NOW)
  assert.equal(o.sent?.total, 0)
  assert.equal(o.replies?.positiveCompanies, 0)
  assert.equal(o.replies?.positiveRate, null)
  assert.equal(o.outcomes.meetings, 0)
  assert.equal(o.outcomes.opportunities, 0)
  assert.equal(o.queue?.approved, 0)
  assert.equal(o.activity?.max, 0)
  assert.equal(o.activity?.points.length, 30)
})

test('an unavailable source is null, not zero, and does not take the others down', () => {
  const emails = [email({ status: 'sent', sent_at: '2026-10-06T12:00:00Z' })]
  const o = buildOverview({ emails, replies: null, companies: null, opportunities: null }, '30d', NOW)
  assert.equal(o.sent?.total, 1, 'sends still report when replies are down')
  assert.equal(o.replies, null)
  assert.equal(o.activityHasReplies, false)
  assert.equal(o.outcomes.meetings, null)
  assert.equal(o.outcomes.opportunities, null)
  assert.equal(o.pipeline, null)

  const noEmails = buildOverview({ emails: null, replies: [], companies: [], opportunities: [] }, '30d', NOW)
  assert.equal(noEmails.sent, null)
  assert.equal(noEmails.replies, null)
  assert.equal(noEmails.queue, null)
  assert.equal(noEmails.outcomes.meetings, 0)
})

// --- meetings and opportunities are tracked stages only --------------------------------------

test('meetings and opportunities count distinct companies from stage or opportunity rows', () => {
  const companies = [
    { id: 1, pipeline_stage: 'meeting' },
    { id: 2, pipeline_stage: 'opportunity' },
    { id: 3, pipeline_stage: 'contacted' },
  ]
  const opportunities = [
    { id: 1, company_id: 1, stage: 'meeting' },      // same company as its stage: still one
    { id: 2, company_id: 3, stage: 'opportunity' },
    { id: 3, company_id: 3, stage: 'opportunity' },  // two rows, one company
    { id: 4, company_id: 4, stage: 'closed_lost' },  // closed is not active
  ]
  assert.deepEqual(trackedOutcomes(companies, opportunities), { meetings: 1, opportunities: 2, partial: false })
})

test('a meeting needs no recorded reply, and a company past the meeting stage is no longer one', () => {
  const emails = [email({ company_id: 1, status: 'sent', sent_at: '2026-10-06T12:00:00Z' })]
  const o = buildOverview({
    emails, replies: [],
    companies: [{ id: 1, pipeline_stage: 'meeting' }, { id: 2, pipeline_stage: 'opportunity' }],
    opportunities: [],
  }, '7d', NOW)
  assert.equal(o.outcomes.meetings, 1, 'tracked with zero positive replies recorded')
  assert.equal(o.replies?.positiveCompanies, 0)
  assert.equal(o.outcomes.opportunities, 1, 'company 2 is an opportunity now, not also a meeting')
})

test('tracked outcomes are a current snapshot: the period does not change them', () => {
  const input = { emails: [], replies: [], companies: [{ id: 1, pipeline_stage: 'meeting' }], opportunities: [] }
  assert.equal(buildOverview(input, '7d', NOW).outcomes.meetings, 1)
  assert.equal(buildOverview(input, 'all', NOW).outcomes.meetings, 1)
})

test('one outcome source down still reports the other, flagged partial', () => {
  const partial = trackedOutcomes([{ id: 1, pipeline_stage: 'meeting' }], null)
  assert.deepEqual(partial, { meetings: 1, opportunities: 0, partial: true })
})

test('pipeline groups place every company exactly once, including unknown stages', () => {
  const stages = ['discovered', 'needs_contact_data', 'ready_for_review', 'contacted', 'following_up',
    'replied', 'meeting', 'opportunity', 'closed_won', 'not_fit', 'suppressed', 'brand_new_stage']
  const { groups, total } = pipelineBreakdown(stages.map((pipeline_stage, i) => ({ id: i + 1, pipeline_stage })))
  assert.equal(total, 12)
  assert.equal(groups.reduce((n, g) => n + g.count, 0), 12)
  assert.equal(groups.find(g => g.key === 'contacted')?.count, 2)
  assert.equal(groups.find(g => g.key === 'other')?.count, 1)
})

// --- queue and lists -------------------------------------------------------------------------

test('the queue is approved unsent emails; holds follow the sender contact gate', () => {
  const emails = [
    email({ company_id: 1, step_number: 1 }),
    email({ company_id: 1, step_number: 2 }),
    email({ company_id: 2, step_number: 1, contact_email_status: 'risky' }),
    email({ company_id: 2, step_number: 2, contact_email_status: 'risky' }),
    email({ company_id: 3, status: 'qa_failed' }),
    email({ company_id: 4, status: 'qa_pending' }),
    email({ company_id: 5, status: 'sent', sent_at: '2026-10-06T12:00:00Z' }),
  ]
  assert.deepEqual(queueSnapshot(emails), {
    approved: 4, approvedFirstTouches: 2, approvedFollowUps: 2,
    verificationHolds: 2, verificationHoldCompanies: 1, pending: 1,
  })
  assert.equal(isVerificationHold({ contact_email: 'a@b.test', contact_email_status: 'catch-all', company_lead_score: 85 }), false)
  assert.equal(isVerificationHold({ contact_email: 'a@b.test', contact_email_status: 'catch-all', company_lead_score: 84 }), true)
  assert.equal(isVerificationHold({ contact_email: null, contact_email_status: 'verified', company_lead_score: 90 }), true)
})

test('every email is listed by default: sent, approved, pending and rejected alike', () => {
  const emails = [
    email({ status: 'sent', sent_at: '2026-10-06T12:00:00Z', subject: 'sent one' }),
    email({ status: 'approved', subject: 'approved one' }),
    email({ status: 'qa_pending', subject: 'pending one' }),
    email({ status: 'draft', subject: 'draft one' }),
    email({ status: 'qa_failed', subject: 'rejected one' }),
    email({ status: 'something_new', subject: 'odd one' }),
  ]
  const rows = emailRows(emails)
  assert.equal(filterEmailRows(rows).length, emails.length)
  const counts = emailFilterCounts(rows)
  assert.deepEqual(counts, { all: 6, sent: 1, approved: 1, pending: 2, rejected: 1, check: 1 })
  assert.equal(counts.sent + counts.approved + counts.pending + counts.rejected + counts.check, counts.all,
    'the status filters partition the list')
  assert.deepEqual(filterEmailRows(rows, { state: 'rejected' }).map(r => r.subject), ['rejected one'])
})

test('emails filter by touch and search company, contact and subject', () => {
  const rows = emailRows([
    email({ company_name: 'Northwind', contact_name: 'Ana Ruiz', subject: 'Scheduling at Northwind', step_number: 1 }),
    email({ company_name: 'Northwind', contact_name: 'Ana Ruiz', subject: 'Re: quick follow up', step_number: 2 }),
    email({ company_name: 'Globex', contact_name: 'Bo Chen', contact_email: 'bo@globex.test', subject: 'Intake backlog', step_number: 1 }),
  ])
  assert.equal(filterEmailRows(rows, { touch: 'followup' }).length, 1)
  assert.equal(filterEmailRows(rows, { query: 'northwind' }).length, 2)
  assert.equal(filterEmailRows(rows, { query: 'ANA' }).length, 2)
  assert.equal(filterEmailRows(rows, { query: 'backlog' }).length, 1)
  assert.equal(filterEmailRows(rows, { query: 'bo@globex' }).length, 1)
  assert.equal(filterEmailRows(rows, { query: 'northwind', touch: 'first' }).length, 1)
})

test('emails are ordered by latest activity: send time when sent, else draft time', () => {
  const rows = emailRows([
    email({ subject: 'old draft', created_at: '2026-09-01T00:00:00Z' }),
    email({ subject: 'sent later', status: 'sent', created_at: '2026-08-01T00:00:00Z', sent_at: '2026-10-06T12:00:00Z' }),
    email({ subject: 'new draft', created_at: '2026-10-09T00:00:00Z' }),
    email({ subject: 'no dates', created_at: null }),
  ])
  assert.deepEqual(rows.map(r => r.subject), ['new draft', 'sent later', 'old draft', 'no dates'])
})

test('prospects default to every company, including contacted before and do-not-contact', () => {
  const prospects: ProspectLike[] = [
    { name: 'Acme', industry: 'Dental', contact_name: 'Pat Doe', contact_email: null, pipeline_stage: 'contacted', contact_origin: 'historical' },
    { name: 'Globex', industry: 'Legal', contact_name: null, contact_email: null, pipeline_stage: 'suppressed', contact_origin: 'not_contacted' },
    { name: 'Initech', industry: 'Staffing', contact_name: 'Bo Chen', contact_email: 'bo@initech.test', pipeline_stage: 'contacted', contact_origin: 'platform' },
  ]
  assert.equal(filterProspects(prospects).length, 3)
  assert.equal(filterProspects(prospects, { origin: 'historical' }).length, 1)
  assert.equal(filterProspects(prospects, { stage: 'contacted' }).length, 2)
  assert.equal(filterProspects(prospects, { query: 'legal' }).length, 1)
  assert.equal(filterProspects(prospects, { query: 'bo chen' }).length, 1)
})

// --- chart helpers and LinkedIn --------------------------------------------------------------

test('the activity chart has one real point per day and counts human replies only', () => {
  const emails = [
    email({ company_id: 1, step_number: 1, status: 'sent', sent_at: '2026-10-06T12:00:00Z' }),
    email({ company_id: 2, step_number: 1, status: 'sent', sent_at: '2026-10-06T13:00:00Z' }),
    email({ company_id: 1, step_number: 2, status: 'sent', sent_at: '2026-10-09T01:00:00Z' }),
  ]
  const replies = [
    reply({ classification: 'question', received_at: '2026-10-09T02:00:00Z' }),
    reply({ classification: 'ooo', received_at: '2026-10-09T02:00:00Z' }),
    reply({ channel: 'linkedin', received_at: '2026-10-09T02:00:00Z' }),
  ]
  const s = buildActivitySeries(emails, replies, resolvePeriod('7d', NOW))
  assert.equal(s.bucket, 'day')
  assert.deepEqual(s.points.map(p => p.firstTouches), [2, 0, 0, 0, 0, 0, 0])
  assert.deepEqual(s.points.map(p => p.followUps), [0, 0, 0, 1, 0, 0, 0])
  assert.deepEqual(s.points.map(p => p.humanReplies), [0, 0, 0, 1, 0, 0, 0])
  assert.equal(s.max, 2)
})

test('axis ticks are whole numbers from a zero baseline', () => {
  assert.deepEqual(integerTicks(0), [0, 1])
  assert.deepEqual(integerTicks(1), [0, 1])
  assert.deepEqual(integerTicks(3), [0, 1, 2, 3])
  assert.deepEqual(integerTicks(9), [0, 3, 6, 9])
  for (const max of [1, 2, 5, 7, 13, 40, 101]) {
    const ticks = integerTicks(max)
    assert.equal(ticks[0], 0)
    assert.ok(ticks[ticks.length - 1] >= max)
    assert.ok(ticks.every(Number.isInteger))
  }
})

test('a LinkedIn request that is sent is pending, not a connection', () => {
  assert.deepEqual(
    linkedinCounts([{ status: 'queued', n: 19 }, { status: 'connection_sent', n: 6 }, { status: 'connected', n: 2 }, { status: 'rejected', n: 1 }]),
    { notSent: 19, pendingRequests: 6, connected: 2, rejected: 1 },
  )
})

test('the all time range is labelled so it cannot be mistaken for a shorter period', () => {
  const first = Date.parse('2026-10-06T12:00:00Z')
  assert.equal(resolvePeriod('all', NOW, first).rangeLabel, 'All time: Oct 6 to Oct 12, 2026 KST')
  assert.equal(resolvePeriod('all', NOW, null).rangeLabel, 'All time through Oct 12, 2026 KST')
  assert.equal(resolvePeriod('90d', NOW).rangeLabel, 'Jul 15 to Oct 12, 2026 KST')
  assert.equal(resolvePeriod('7d', Date.parse('2026-01-02T03:00:00Z')).rangeLabel, 'Dec 27, 2025 to Jan 2, 2026 KST')
})

// --- correction 1: sent_at is the sender's claim, not proof of a send ------------------------
// cold_send.py writes message_id + sent_at BEFORE SMTP. On a generic SMTP error the row stays
// status='approved' with "SEND ERROR, verify in Sent folder before any retry" appended to qa_notes.

const SEND_ERROR_NOTE = 'weekly batch | SEND ERROR, verify in Sent folder before any retry: [Errno 110] Connection timed out'

test('REGRESSION: an approved row with a reserved sent_at and no completion evidence is uncertain', () => {
  const reserved = email({ company_id: 7, status: 'approved', sent_at: '2026-10-08T12:00:00+00:00', sender_confirmed: false })
  assert.equal(classifyEmail(reserved).state, 'uncertain')

  const period = resolvePeriod('30d', NOW)
  const sent = sentMetric([reserved], period)
  assert.equal(sent.total, 0, 'not an Emails sent KPI')
  assert.equal(sent.companies, 0)
  assert.equal(sent.uncertain, 1, 'raised for attention')
  assert.equal(recordedSends([reserved]).length, 0)

  const queue = queueSnapshot([reserved])
  assert.equal(queue.approved, 0, 'a claimed row is not an available approved queue item')
  assert.equal(queue.verificationHolds, 0)

  const series = buildActivitySeries([reserved], [], period)
  assert.equal(series.max, 0, 'not drawn on the activity chart')

  const replies = [reply({ company_id: 7, received_at: '2026-10-09T00:00:00Z' })]
  const rm = replyMetric([reserved], replies, period)
  assert.equal(rm.cohortCompanies, 0, 'not in the conversion denominator')
  assert.equal(rm.positiveCompanies, 0)
  assert.equal(rm.positiveRate, null)

  const rows = emailRows([reserved])
  const counts = emailFilterCounts(rows)
  assert.deepEqual([counts.sent, counts.approved, counts.check], [0, 0, 1], 'listed only under Needs a check')
  assert.equal(filterEmailRows(rows, { state: 'check' }).length, 1)
  assert.equal(filterEmailRows(rows).length, 1, 'still visible in All')
})

test('REGRESSION: the real SEND ERROR note keeps a claimed row uncertain', () => {
  const errored = email({ status: 'approved', sent_at: '2026-10-08T12:00:00+00:00', qa_notes: SEND_ERROR_NOTE, sender_confirmed: false })
  assert.equal(classifyEmail(errored).state, 'uncertain')
  assert.equal(sentMetric([errored], resolvePeriod('all', NOW)).total, 0)
  // Even without the timestamp reaching the mirror, the error note alone must not read as queue.
  const noteOnly = email({ status: 'approved', sent_at: null, qa_notes: SEND_ERROR_NOTE, sender_confirmed: false })
  assert.equal(classifyEmail(noteOnly).state, 'uncertain')
  assert.equal(queueSnapshot([errored, noteOnly]).approved, 0)
})

test('REGRESSION: a malformed reserved timestamp on a non-sent row is uncertain, not queue', () => {
  for (const sent_at of ['not a date', '2026-10-08', '  ', '0']) {
    const row = email({ status: 'approved', sent_at, sender_confirmed: false })
    const expected = sent_at.trim() === '' ? 'approved' : 'uncertain'
    assert.equal(classifyEmail(row).state, expected, JSON.stringify(sent_at))
  }
  const junk = email({ status: 'approved', sent_at: 'not a date', sender_confirmed: false })
  assert.equal(queueSnapshot([junk]).approved, 0)
  assert.equal(emailFilterCounts(emailRows([junk])).check, 1)
})

test('REGRESSION: unknown confirmation (events unavailable) never upgrades a claim to a send', () => {
  const row = email({ status: 'approved', sent_at: '2026-10-08T12:00:00+00:00', sender_confirmed: null })
  assert.equal(classifyEmail(row).state, 'uncertain')
})

test('REGRESSION: reserved timestamps on pending, draft and retired rows are uncertain too', () => {
  for (const status of ['draft', 'qa_pending', 'qa_failed', 'something_new']) {
    assert.equal(classifyEmail(email({ status, sent_at: '2026-10-08T12:00:00Z', sender_confirmed: false })).state, 'uncertain', status)
  }
})

test('a stale approved status counts as sent only with the sender completion event for that email', () => {
  const confirmed = email({ company_id: 8, status: 'approved', sent_at: '2026-10-08T12:00:00+00:00', sender_confirmed: true })
  assert.deepEqual(classifyEmail(confirmed), { state: 'sent', sentMs: Date.parse('2026-10-08T12:00:00Z') })
  assert.equal(sentMetric([confirmed], resolvePeriod('30d', NOW)).total, 1)
  assert.equal(queueSnapshot([confirmed]).approved, 0, 'and it is not double counted as queue')
  assert.equal(replyMetric([confirmed], [], resolvePeriod('30d', NOW)).cohortCompanies, 1)
  // Confirmed but with an unusable time: known sent, cannot be placed on a day.
  assert.equal(classifyEmail(email({ status: 'approved', sent_at: 'garbage', sender_confirmed: true })).state, 'sent_undated')
})

test('sent, replied and bounced statuses with a usable time are sends without needing the event', () => {
  for (const status of ['sent', 'replied', 'bounced']) {
    assert.equal(classifyEmail(email({ status, sent_at: '2026-10-06T12:00:00Z', sender_confirmed: false })).state, 'sent', status)
    assert.equal(classifyEmail(email({ status, sent_at: '2026-10-06T12:00:00Z', sender_confirmed: null })).state, 'sent', status)
  }
})

test('attachSendConfirmations matches by exact email id and keeps unavailable as unknown', () => {
  const emails = [email({ id: 1 }), email({ id: 10 }), email({ id: 11 })]
  const withIds = attachSendConfirmations(emails, [1, 11])
  assert.deepEqual(withIds.map(e => e.sender_confirmed), [true, false, true])
  assert.deepEqual(attachSendConfirmations(emails, null).map(e => e.sender_confirmed), [null, null, null])
})

test('a mixed mirror reconciles: only confirmed or sent-status rows are sends', () => {
  const emails = [
    email({ company_id: 1, status: 'sent', sent_at: '2026-10-06T12:00:00Z', sender_confirmed: true }),
    email({ company_id: 2, status: 'approved', sent_at: '2026-10-07T12:00:00Z', sender_confirmed: true }),   // stale mirror status
    email({ company_id: 3, status: 'approved', sent_at: '2026-10-08T12:00:00Z', sender_confirmed: false, qa_notes: SEND_ERROR_NOTE }),
    email({ company_id: 4, status: 'approved', sent_at: null, sender_confirmed: false }),
    email({ company_id: 5, status: 'qa_failed', sent_at: null, sender_confirmed: false }),
  ]
  const o = buildOverview({ emails, replies: [], companies: [], opportunities: [] }, '30d', NOW)
  assert.deepEqual([o.sent?.total, o.sent?.companies, o.sent?.uncertain], [2, 2, 1])
  assert.equal(o.queue?.approved, 1)
  assert.equal(o.replies?.cohortCompanies, 2)
  assert.deepEqual(emailFilterCounts(emailRows(emails)), { all: 5, sent: 2, approved: 1, pending: 0, rejected: 1, check: 1 })
})

// --- correction 2: only known human labels are human replies ---------------------------------

test('REGRESSION: unknown reply labels and "other" are unclassified, not human', () => {
  for (const c of ['other', 'spam', 'forwarded', 'maybe_later', 'POSITIVE', 'human']) {
    assert.equal(replyKind(c), 'unclassified', c)
  }
  for (const c of ['question', 'soft_interest', 'not_now', 'objection', 'already_solved', 'wrong_person', 'referral', 'unsubscribe', 'negative']) {
    assert.equal(replyKind(c), 'human', c)
  }
  assert.equal(replyKind(' Question '), 'human', 'case and whitespace tolerant')
  assert.equal(replyKind('positive_interest'), 'positive')
  assert.equal(replyKind('meeting_intent'), 'positive')
})

test('REGRESSION: unclassified replies do not inflate human activity or conversion, and are counted for attention', () => {
  const emails = [email({ company_id: 1, status: 'sent', sent_at: '2026-10-06T12:00:00Z' })]
  const replies = [
    reply({ company_id: 1, classification: 'other', received_at: '2026-10-07T00:00:00Z' }),
    reply({ company_id: 1, classification: 'mystery_label', received_at: '2026-10-07T01:00:00Z' }),
    reply({ company_id: 1, classification: null, received_at: '2026-10-07T02:00:00Z' }),
  ]
  const period = resolvePeriod('30d', NOW)
  const m = replyMetric(emails, replies, period)
  assert.equal(m.receivedHuman, 0)
  assert.equal(m.receivedPositive, 0)
  assert.equal(m.repliedCompanies, 0)
  assert.equal(m.positiveCompanies, 0)
  assert.equal(m.receivedUnclassified, 3)
  assert.equal(buildActivitySeries(emails, replies, period).points.reduce((n, p) => n + p.humanReplies, 0), 0)
})
