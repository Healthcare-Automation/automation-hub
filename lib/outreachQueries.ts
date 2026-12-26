import { outreachSql as sql } from './outreachDb'
import type { EmailFact, OpportunityFact, ReplyFact } from './outreachMetrics'

/**
 * Read-only queries against the outreach_* mirror tables (see lib/outreachDb.ts
 * for why this is a mirror, not the source of truth — SQLite on the VPS is).
 * Every function here is defensive: a missing/renamed column or an empty
 * mirror should degrade to an empty result, never throw and blank the page.
 */

export type PipelineStage =
  | 'discovered' | 'researching' | 'qualified' | 'needs_contact_data'
  | 'ready_for_review' | 'approved' | 'scheduled' | 'contacted'
  | 'following_up' | 'replied' | 'qualified_conversation' | 'meeting'
  | 'opportunity' | 'nurture' | 'closed_won' | 'closed_lost' | 'not_fit'
  | 'suppressed' | 'blocked_deliverability'

export interface OutreachCompanyRow {
  id: number
  name: string
  website: string | null
  domain: string | null
  industry: string | null
  service_type: string | null
  size_bucket: string | null
  pipeline_stage: string
  lead_score: number | null
  research_tier: string | null
  do_not_contact: boolean
  do_not_contact_reason: string | null
  historical_priority: string | null
  historical_pipeline_stage: string | null
  is_locked_historical: boolean
  updated_at: string | null
  open_roles_count: number | null
  open_roles_titles: string | null       // JSON array, most recent job-signal scan
  open_roles_last_checked: string | null
  referral_note: string | null
  referral_strength: string | null       // warm_intro | mutual_connection | cold
  // joined
  contact_name: string | null
  contact_title: string | null
  contact_email: string | null
  contact_email_status: string | null
  email_status_current: string | null   // status of the most actionable email row, if any
  email_subject_current: string | null  // subject of that same row
  email_draft_count: number             // total email drafts on file (0 = no email draft yet)
  linkedin_status: string | null        // status of most recent linkedin_action row, if any
  linkedin_draft_count: number          // total LinkedIn actions on file (0 = no LinkedIn draft yet)
  reply_classification: string | null   // most recent reply classification, if any
  sequence_status: string | null        // draft | active | paused | stopped | completed
  sequence_progress: string | null      // e.g. "1/3" — steps done vs total
  /** 'historical' = already marked Contacted in Andy's old sheet before this system ever
   * touched it (no email sent or LinkedIn connection actually accepted through here yet).
   * 'platform' = an email was actually sent, or a LinkedIn connection was actually accepted
   * (status = 'connected'), through this pipeline. 'not_contacted' = neither -- this is what
   * Andy should actually be working from. A LinkedIn connection note being sent
   * (status = 'connection_sent') does NOT count as contacted: per Andy, sending the note is a
   * request, not a reach-out -- nobody has actually connected until they accept. Lets the hub
   * separate "already reached out before we existed" from "reached out using this platform"
   * instead of collapsing both into one 'contacted' bucket. */
  contact_origin: 'historical' | 'platform' | 'not_contacted'
}

export async function getOutreachSummary() {
  const [row] = await sql<{ total: number; contactable: number; needs_review: number;
    contacted: number; contacted_historical: number; contacted_platform: number;
    linkedin_connection_sent: number;
    replied: number; do_not_contact: number; last_synced_at: string | null }[]>`
    select
      (select count(*)::int from outreach_companies) as total,
      (select count(*)::int from outreach_companies where do_not_contact = 0
        and pipeline_stage not in ('contacted','suppressed','not_fit','closed_won','closed_lost')) as contactable,
      (select count(distinct company_id)::int from outreach_emails where status in ('qa_pending','draft')) as needs_review,
      (select count(*)::int from outreach_companies where pipeline_stage in
        ('contacted','following_up','replied','qualified_conversation','meeting','opportunity')) as contacted,
      -- already marked Contacted in Andy's old sheet, never touched by this platform
      (select count(*)::int from outreach_companies c where c.historical_pipeline_stage = 'Contacted'
        and not exists (
          select 1 from outreach_emails where company_id = c.id and status in ('sent','replied','bounced')
          union all
          select 1 from outreach_linkedin_actions where company_id = c.id and status = 'connected'
        )) as contacted_historical,
      -- an email actually sent, or a LinkedIn connection actually ACCEPTED (not just note-sent),
      -- through this system
      (select count(*)::int from outreach_companies c where exists (
          select 1 from outreach_emails where company_id = c.id and status in ('sent','replied','bounced')
          union all
          select 1 from outreach_linkedin_actions where company_id = c.id and status = 'connected'
        )) as contacted_platform,
      -- LinkedIn connection note sent but NOT yet accepted -- a real, distinct in-flight state.
      -- Not counted as "contacted": per Andy, the note is a request, not a reach-out.
      (select count(*)::int from outreach_linkedin_actions where status = 'connection_sent') as linkedin_connection_sent,
      (select count(*)::int from outreach_companies where pipeline_stage in
        ('replied','qualified_conversation','meeting','opportunity')) as replied,
      (select count(*)::int from outreach_companies where do_not_contact = 1) as do_not_contact,
      (select last_synced_at::text from outreach_sync_meta where id = 1) as last_synced_at
  `
  return row
}

export async function getOutreachCompanies(): Promise<OutreachCompanyRow[]> {
  const rows = await sql<OutreachCompanyRow[]>`
    select
      c.id, c.name, c.website, c.domain, c.industry, c.service_type, c.size_bucket,
      c.pipeline_stage, c.lead_score, c.research_tier,
      (c.do_not_contact = 1) as do_not_contact, c.do_not_contact_reason,
      c.historical_priority, c.historical_pipeline_stage,
      (c.is_locked_historical = 1) as is_locked_historical,
      c.updated_at::text as updated_at,
      c.open_roles_count, c.open_roles_titles, c.open_roles_last_checked,
      c.referral_note, c.referral_strength,
      pc.full_name as contact_name, pc.title as contact_title,
      pc.email as contact_email, pc.email_status as contact_email_status,
      le.status as email_status_current, le.subject as email_subject_current, le.n as email_draft_count,
      la.status as linkedin_status, la.n as linkedin_draft_count,
      lr.classification as reply_classification,
      seq.status as sequence_status,
      seq.progress as sequence_progress,
      -- 'platform' wins whenever ANY email/LinkedIn action actually went out through this
      -- system, even for a company whose old sheet already said Contacted (a re-touch still
      -- counts as platform work). Only falls back to 'historical' when the sheet already had
      -- it as Contacted and nothing has been sent here since. Everything else is genuinely new.
      case
        when pa.platform_touched then 'platform'
        when c.historical_pipeline_stage = 'Contacted' then 'historical'
        else 'not_contacted'
      end as contact_origin
    from outreach_companies c
    left join lateral (
      select full_name, title, email, email_status from outreach_contacts
      where company_id = c.id and is_primary_decision_maker = 1
      order by id desc limit 1
    ) pc on true
    left join lateral (
      -- The badge must answer "is there something for me to do here?", so a company's state
      -- comes from its most actionable email, not its newest: a rejected (qa_failed) draft
      -- written after a pending one must not hide it, and must never itself read as pending.
      -- n counts only live drafts, so a company whose drafts were all rejected shows "Rejected".
      select status, subject, (count(*) filter (where status <> 'qa_failed') over ())::int as n
      from outreach_emails where company_id = c.id
      order by case status
        when 'qa_pending' then 0 when 'draft' then 0 when 'approved' then 1
        when 'replied' then 2 when 'sent' then 3 when 'bounced' then 4 else 5 end,
        created_at desc
      limit 1
    ) le on true
    left join lateral (
      select status, count(*) over ()::int as n from outreach_linkedin_actions where company_id = c.id
      order by created_at desc limit 1
    ) la on true
    left join lateral (
      select classification from outreach_replies where company_id = c.id
      order by received_at desc limit 1
    ) lr on true
    left join lateral (
      select s.status,
        (select count(*)::int from outreach_sequence_steps where sequence_id = s.id
          and status in ('sent', 'completed', 'cancelled')) || '/' ||
        (select count(*)::int from outreach_sequence_steps where sequence_id = s.id) as progress
      from outreach_sequences s where s.company_id = c.id
      order by s.created_at desc limit 1
    ) seq on true
    left join lateral (
      select exists (
        select 1 from outreach_emails where company_id = c.id and status in ('sent', 'replied', 'bounced')
        union all
        select 1 from outreach_linkedin_actions where company_id = c.id and status = 'connected'
      ) as platform_touched
    ) pa on true
    order by (c.lead_score is null), c.lead_score desc, c.name asc
  `
  return rows.map(r => ({ ...r, email_draft_count: r.email_draft_count ?? 0,
    linkedin_draft_count: r.linkedin_draft_count ?? 0 }))
}

export interface CompanyDetail {
  company: OutreachCompanyRow & { business_model_notes: string | null; operational_hypothesis: string | null }
  scoreBreakdown: {
    business_model_fit: number | null; operational_opportunity: number | null
    economic_importance: number | null; uzu_credibility: number | null
    decision_maker_access: number | null; timing_trigger: number | null
    personalization_evidence: number | null; total: number | null; rationale: string | null
  } | null
  hypothesis: {
    problem_hypothesis: string | null; opportunity_hypothesis: string | null
    economic_importance: string | null; why_uzu: string | null; why_now: string | null
    confidence: string | null
  } | null
  emails: { id: number; subject: string | null; body: string | null; status: string;
    sent_at: string | null; created_at: string | null; step_number: number | null;
    channel: string | null; qa_notes: string | null;
    to_name: string | null; to_email: string | null;
    /** A cold_email_sent event exists for this exact email (see getOutreachSendConfirmedEmailIds). */
    sender_confirmed?: boolean | null }[]
  linkedinActions: { id: number; recommended_action: string | null; connection_note: string | null;
    dm_draft: string | null; urgency: string | null; profile_confidence: string | null;
    profile_summary: string | null; site_evidence: string | null;
    status: string; verification_note: string | null; contact_name: string | null;
    linkedin_url: string | null; step_number: number | null }[]
  sequence: { id: number; status: string; channel_plan: string | null } | null
  replies: { id: number; channel: string | null; body: string | null; classification: string | null;
    recommended_response: string | null; next_action: string | null; received_at: string | null }[]
  findings: { category: string | null; finding: string; evidence_label: string }[]
  pendingDraftRequests: { id: number; channel: string; status: string; created_at: string | null }[]
}

export async function getCompanyDetail(id: number): Promise<CompanyDetail | null> {
  const [company] = await sql<(OutreachCompanyRow & { business_model_notes: string | null;
    operational_hypothesis: string | null })[]>`
    select
      c.id, c.name, c.website, c.domain, c.industry, c.service_type, c.size_bucket,
      c.pipeline_stage, c.lead_score, c.research_tier,
      (c.do_not_contact = 1) as do_not_contact, c.do_not_contact_reason,
      c.historical_priority, c.historical_pipeline_stage,
      (c.is_locked_historical = 1) as is_locked_historical,
      c.updated_at::text as updated_at, c.business_model_notes, c.operational_hypothesis,
      c.open_roles_count, c.open_roles_titles, c.open_roles_last_checked,
      c.referral_note, c.referral_strength,
      pc.full_name as contact_name, pc.title as contact_title,
      pc.email as contact_email, pc.email_status as contact_email_status,
      null as email_status_current, null as email_subject_current, 0 as email_draft_count,
      null as linkedin_status, 0 as linkedin_draft_count, null as reply_classification
    from outreach_companies c
    left join lateral (
      select full_name, title, email, email_status from outreach_contacts
      where company_id = c.id and is_primary_decision_maker = 1
      order by id desc limit 1
    ) pc on true
    where c.id = ${id}
  `
  if (!company) return null

  const scoreRows = await sql<NonNullable<CompanyDetail['scoreBreakdown']>[]>`
    select business_model_fit, operational_opportunity, economic_importance, uzu_credibility,
           decision_maker_access, timing_trigger, personalization_evidence, total, rationale
    from outreach_lead_scores where company_id = ${id} order by scored_at desc limit 1
  `
  const scoreBreakdown = scoreRows[0] ?? null
  const hypRows = await sql<NonNullable<CompanyDetail['hypothesis']>[]>`
    select problem_hypothesis, opportunity_hypothesis, economic_importance, why_uzu, why_now, confidence
    from outreach_opportunity_hypotheses where company_id = ${id} order by created_at desc limit 1
  `
  const hypothesis = hypRows[0] ?? null
  const emails = await sql<CompanyDetail['emails']>`
    select e.id, e.subject, e.body, e.status, e.sent_at, e.created_at::text as created_at,
           ss.step_number, ss.channel, e.qa_notes,
           coalesce(ct.full_name, pc.full_name) as to_name,
           coalesce(ct.email, pc.email) as to_email,
           exists (
             select 1 from outreach_events ev
             where ev.event_type = 'cold_email_sent' and ev.company_id = e.company_id
               and ev.detail like 'email#' || e.id || ' step%'
           ) as sender_confirmed
    from outreach_emails e
    left join outreach_sequence_steps ss on ss.id = e.sequence_step_id
    left join outreach_contacts ct on ct.id = e.contact_id
    left join lateral (
      select full_name, email from outreach_contacts
      where company_id = e.company_id and is_primary_decision_maker = 1
      order by id desc limit 1
    ) pc on true
    where e.company_id = ${id}
    -- rejected drafts sink to the bottom so the one awaiting review is always first
    order by (e.status = 'qa_failed') asc, coalesce(ss.step_number, 0) asc, e.created_at desc
  `
  const linkedinActions = await sql<CompanyDetail['linkedinActions']>`
    select la.id, la.recommended_action, la.connection_note, la.dm_draft, la.urgency,
           la.profile_confidence, la.profile_summary, la.site_evidence,
           la.status, la.verification_note,
           ct.full_name as contact_name, ct.linkedin_url, ss.step_number
    from outreach_linkedin_actions la
    left join outreach_contacts ct on ct.id = la.contact_id
    left join outreach_sequence_steps ss on ss.id = la.sequence_step_id
    where la.company_id = ${id} order by la.created_at desc
  `
  const seqRows = await sql<NonNullable<CompanyDetail['sequence']>[]>`
    select id, status, channel_plan
    from outreach_sequences where company_id = ${id} order by created_at desc limit 1
  `
  const sequence = seqRows[0] ?? null
  const replies = await sql<CompanyDetail['replies']>`
    select id, channel, body, classification, recommended_response, next_action,
           received_at::text as received_at
    from outreach_replies where company_id = ${id} order by received_at desc
  `
  const findings = await sql<CompanyDetail['findings']>`
    select category, finding, evidence_label
    from outreach_research_findings where company_id = ${id} order by created_at desc
  `
  const pendingDraftRequests = await sql<CompanyDetail['pendingDraftRequests']>`
    select id, channel, status, created_at::text as created_at
    from outreach_draft_requests where company_id = ${id} and status in ('pending','in_progress')
    order by created_at desc
  `
  return { company, scoreBreakdown: scoreBreakdown ?? null, hypothesis: hypothesis ?? null,
    emails, linkedinActions, sequence, replies, findings, pendingDraftRequests }
}

/** Andy clicking "Generate draft" / "Generate LinkedIn draft" on a company with no draft yet.
 * Just queues the request -- see draft_requests table comment in db/schema.sql for why this
 * can't happen synchronously (drafting needs the real research + copywriting skill chain, not
 * a raw LLM call the hub could make itself). A Hermes cron job drains this queue. */
export async function createDraftRequest(companyId: number, channel: 'email' | 'linkedin' | 'both') {
  await sql`
    insert into outreach_draft_requests (company_id, channel, status, requested_by, created_at)
    values (${companyId}, ${channel}, 'pending', 'andy', now())
  `
}

/** Andy manually noting a warm intro / mutual connection on a prospect -- this is
 * relationship intel only Andy has, not something research can discover. Shown as a badge
 * on the main pipeline table and a highlighted note in the Score & fit tab. */
export async function setReferralNote(
  companyId: number, note: string | null, strength: 'warm_intro' | 'mutual_connection' | 'cold' | null
) {
  await sql`
    update outreach_companies set referral_note = ${note}, referral_strength = ${strength}
    where id = ${companyId}
  `
}

export async function setEmailDecision(
  id: number, status: 'approved' | 'qa_failed', note: string | null
) {
  await sql`
    update outreach_emails
    set status = ${status}, qa_notes = ${note}
    where id = ${id}
  `
}

/** Andy hand-editing a draft in the hub before sending. Resets status to qa_pending
 * so an edited draft always gets a fresh look before Approve is valid again. */
export async function updateEmailDraft(id: number, subject: string, body: string) {
  await sql`
    update outreach_emails
    set subject = ${subject}, body = ${body}, status = 'qa_pending', qa_notes = null
    where id = ${id}
  `
}

export async function logReply(
  companyId: number,
  contactId: number | null,
  channel: string,
  body: string,
  classification: string
) {
  await sql`
    insert into outreach_replies (company_id, contact_id, channel, body, classification, received_at)
    values (${companyId}, ${contactId}, ${channel}, ${body}, ${classification}, now())
  `
  // Reply-intelligence hard rule: any human reply pauses the sequence and cancels pending steps.
  if (classification !== 'bounce' && classification !== 'ooo' && classification !== 'automated') {
    await sql`
      update outreach_sequences set status = 'paused'
      where company_id = ${companyId} and status not in ('paused', 'stopped', 'completed')
    `
    await sql`
      update outreach_sequence_steps ss
      set status = 'cancelled'
      from outreach_sequences s
      where ss.sequence_id = s.id and s.company_id = ${companyId}
        and ss.status in ('pending', 'ready')
    `
  }
  if (classification === 'unsubscribe' || classification === 'negative') {
    await sql`
      update outreach_companies set pipeline_stage = 'suppressed', do_not_contact = 1,
        do_not_contact_reason = ${'reply: ' + classification}
      where id = ${companyId}
    `
  } else {
    await sql`
      update outreach_companies set pipeline_stage = 'replied' where id = ${companyId}
    `
  }
}

export async function setLinkedinActionDecision(
  id: number, status: 'approved' | 'rejected', note: string | null
) {
  await sql`
    update outreach_linkedin_actions
    set status = ${status}, verification_note = ${note}
    where id = ${id}
  `
}

/**
 * Marks a LinkedIn connection note as actually sent by Andy (manual send in his own browser,
 * per uzu-account-safety -- the hub only stages drafts, it never sends). This does NOT advance
 * the company's pipeline_stage: sending the note is a request, not a completed reach-out --
 * nobody has actually connected until the other person accepts. Andy explicitly flagged the
 * previous version of this (which jumped straight to pipeline_stage='contacted' and status='done'
 * on send) as wrong, since every LinkedIn touch so far was a note sent, not an accepted
 * connection. Use markLinkedinActionConnected once the request is actually accepted.
 */
export async function markLinkedinActionSent(id: number, companyId: number) {
  await sql`update outreach_linkedin_actions set status = 'connection_sent' where id = ${id}`
  await sql`
    insert into outreach_events (company_id, event_type, detail, created_at)
    values (${companyId}, 'linkedin_connection_sent', 'LinkedIn connection note sent by Andy manually -- awaiting accept', now())
  `
}

/**
 * Marks a LinkedIn connection as actually ACCEPTED by the other person. This is the real
 * "reached out" moment -- advances pipeline_stage to 'contacted' and logs the event, same as
 * the old markLinkedinActionSent used to do prematurely on send. Andy checks LinkedIn himself
 * and reports back which requests were accepted; there's no API-based way to detect this.
 */
export async function markLinkedinActionConnected(id: number, companyId: number) {
  await sql`update outreach_linkedin_actions set status = 'connected' where id = ${id}`
  await sql`
    update outreach_companies set pipeline_stage = 'contacted'
    where id = ${companyId} and pipeline_stage not in ('contacted', 'following_up', 'replied',
      'qualified_conversation', 'meeting', 'opportunity', 'closed_won', 'closed_lost', 'suppressed')
  `
  await sql`
    insert into outreach_events (company_id, event_type, detail, created_at)
    values (${companyId}, 'contacted', 'LinkedIn connection request accepted', now())
  `
}

export interface SendingReadiness {
  sendingAccounts: { id: number; email_address: string | null; domain: string | null;
    purpose: string | null; daily_limit: number | null; status: string | null }[]
  domainHealth: { domain: string | null; checked_at: string | null; spf_ok: boolean | null;
    dkim_ok: boolean | null; dmarc_ok: boolean | null; mx_ok: boolean | null; notes: string | null }[]
  suppressionCount: number
  pendingVerification: number   // contacts with email_status in ('unknown', 'risky')
}

/**
 * Global send-readiness snapshot (not per-company): are we actually allowed to send yet?
 * Per uzu-deliverability-guardian, the hard gate is: primary mailbox never used for scaled
 * cold outreach, a separate sending domain/mailbox must exist, be authenticated (SPF/DKIM/
 * DMARC), and warmed before any cold send. Empty sendingAccounts/domainHealth means the whole
 * system is correctly still in draft-only mode.
 */
export async function getSendingReadiness(): Promise<SendingReadiness> {
  const sendingAccounts = await sql<SendingReadiness['sendingAccounts']>`
    select id, email_address, domain, purpose, daily_limit, status
    from outreach_sending_accounts order by created_at desc
  `
  const domainHealth = await sql<SendingReadiness['domainHealth']>`
    select domain, checked_at::text as checked_at, spf_ok, dkim_ok, dmarc_ok, mx_ok, notes
    from outreach_domain_health order by checked_at desc
  `
  const [{ count: suppressionCount }] = await sql<{ count: number }[]>`
    select count(*)::int as count from outreach_suppression_list
  `
  const [{ count: pendingVerification }] = await sql<{ count: number }[]>`
    select count(*)::int as count from outreach_contacts
    where email_status in ('unknown', 'risky') and email is not null
  `
  return { sendingAccounts, domainHealth, suppressionCount, pendingVerification }
}

// ---------------------------------------------------------------------------------------------
// Performance dashboard facts. Thin row fetches only: every count, rate and period boundary is
// derived in lib/outreachMetrics.ts so the KPIs, charts and lists share one tested definition.
// Each function is called independently by app/outreach/page.tsx, so one failing table degrades
// only the tiles that need it.
// ---------------------------------------------------------------------------------------------

/** Every email row (no body: the detail panel loads that on click), with the context the lists
 * and the sender's contact gate need. sent_at is TEXT in the mirror and is passed through
 * untouched so unparseable values can be reported instead of silently dropped. */
export async function getOutreachEmailFacts(): Promise<EmailFact[]> {
  return sql<EmailFact[]>`
    select e.id, e.company_id, c.name as company_name, c.lead_score as company_lead_score,
           (coalesce(c.do_not_contact, 0) = 1) as company_do_not_contact,
           ct.full_name as contact_name, ct.email as contact_email, ct.email_status as contact_email_status,
           e.subject, e.status, e.sent_at,
           to_char(e.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as created_at,
           ss.step_number, e.qa_notes, null::boolean as sender_confirmed
    from outreach_emails e
    left join outreach_companies c on c.id = e.company_id
    left join outreach_contacts ct on ct.id = e.contact_id
    left join outreach_sequence_steps ss on ss.id = e.sequence_step_id
    order by e.id
  `
}

/**
 * Ids of emails the sender logged as actually sent. cold_send.py writes sent_at to claim a row
 * BEFORE SMTP and only logs `cold_email_sent` (detail "email#<id> step<N> -> ...") after SMTP
 * succeeds, so this event is the positive evidence that separates a completed send from a claim.
 * Matched on event type, company and the exact "email#<id> step" prefix: the space after the id
 * stops email#1 from matching email#10. Kept as its own query so an unreadable events table makes
 * confirmations "unknown" (see attachSendConfirmations) instead of taking the email list down.
 */
export async function getOutreachSendConfirmedEmailIds(): Promise<number[]> {
  const rows = await sql<{ id: number }[]>`
    select e.id
    from outreach_emails e
    where exists (
      select 1 from outreach_events ev
      where ev.event_type = 'cold_email_sent' and ev.company_id = e.company_id
        and ev.detail like 'email#' || e.id || ' step%'
    )
    order by e.id
  `
  return rows.map(r => r.id)
}

export async function getOutreachReplyFacts(): Promise<ReplyFact[]> {
  return sql<ReplyFact[]>`
    select id, company_id, contact_id, email_id, channel, classification,
           to_char(received_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as received_at
    from outreach_replies order by id
  `
}

export async function getOutreachOpportunityFacts(): Promise<OpportunityFact[]> {
  return sql<OpportunityFact[]>`
    select id, company_id, stage from outreach_opportunities order by id
  `
}

export async function getOutreachLinkedinStatusCounts(): Promise<{ status: string; n: number }[]> {
  return sql<{ status: string; n: number }[]>`
    select coalesce(status, 'unknown') as status, count(*)::int as n
    from outreach_linkedin_actions group by 1
  `
}

/** When the SQLite working DB was last mirrored here, as an ISO string (null = never recorded). */
export async function getOutreachLastSyncedAt(): Promise<string | null> {
  const rows = await sql<{ last_synced_at: string | null }[]>`
    select to_char(last_synced_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as last_synced_at
    from outreach_sync_meta where id = 1
  `
  return rows[0]?.last_synced_at ?? null
}
