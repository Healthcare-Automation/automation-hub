import sql from './db'
import { mergeSalesforceFieldSyncEvents } from './mergeSalesforceFieldEvents'
import type { DayStatus, RunDetail, WeeklySummary } from './types'
import { getDayStatusKind } from './utils'

function generateDays(n: number): string[] {
  const days: string[] = []
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date()
    d.setUTCDate(d.getUTCDate() - i)
    days.push(d.toISOString().split('T')[0])
  }
  return days
}

function toDate(val: unknown): string {
  if (val instanceof Date) return val.toISOString().split('T')[0]
  return String(val).split('T')[0].split(' ')[0]
}

function toISOString(val: unknown): string {
  if (val instanceof Date) return val.toISOString()
  return String(val)
}

function parseQuarantinedFields(raw: unknown): string[] {
  try {
    const v = Array.isArray(raw) ? raw : (typeof raw === 'string' ? JSON.parse(raw) : [])
    if (!Array.isArray(v)) return []
    return v.filter((x): x is string => typeof x === 'string' && x.length > 0)
  } catch {
    return []
  }
}

// Pair each gmail run with its next link_batch that starts within 15 minutes of gmail start.
// Must stay aligned with scrape_gmail_modal._pair_runs (Gmail + Playwright + DB in one Modal run).
const PAIRED_CTE = `
  paired AS (
    SELECT
      g.id           AS gmail_id,
      g.started_at   AS started_at,
      g.finished_at  AS gmail_finished,
      b.id           AS batch_id,
      b.started_at   AS batch_started,
      b.finished_at  AS batch_finished
    FROM scrape_runs g
    LEFT JOIN LATERAL (
      -- COALESCE finished_at with the latest committed event timestamp for
      -- the same run_id. If process_link_scrape_batch crashed before
      -- log_run_finish ran (a one-off bug we patched on 2026-05-20), the
      -- stamp is NULL even though job_content / events landed cleanly. Using
      -- MAX(event timestamp) as a fallback prevents the UI from showing
      -- those orphan rows as Failed.
      SELECT
        b2.id,
        b2.started_at,
        COALESCE(
          b2.finished_at,
          (SELECT MAX(jel2.created_at) FROM job_event_log jel2 WHERE jel2.run_id = b2.id),
          (SELECT MAX(jc2.created_at)  FROM job_content    jc2 WHERE jc2.run_id  = b2.id)
        ) AS finished_at
      FROM scrape_runs b2
      WHERE b2.run_type = 'link_batch'
        AND b2.started_at > g.started_at
        AND b2.started_at < g.started_at + INTERVAL '15 minutes'
      ORDER BY b2.started_at ASC
      LIMIT 1
    ) b ON true
    WHERE g.run_type = 'gmail'
  )
`

/** Include PATCH logs where run_id matches link_batch OR run_id is NULL but job_content ties the job to this batch (manual resync). */
const JEL_ON_BATCH_SQL = sql.unsafe(`(
  jel.run_id = p.batch_id
  OR (
    jel.run_id IS NULL
    AND jel.event_type = 'sf_scrape_fields_patched'
    AND EXISTS (
      SELECT 1 FROM job_content jc_sf
      WHERE jc_sf.run_id = p.batch_id
        AND jc_sf.job_id = jel.job_id
        AND jel.created_at >= jc_sf.created_at - INTERVAL '15 minutes'
        AND jel.created_at <= jc_sf.created_at + INTERVAL '7 days'
    )
  )
)`)

/** Same batch linkage as JEL_ON_BATCH_SQL, for error rows (any event_type) with NULL run_id. */
const ERR_ON_BATCH_SQL = sql.unsafe(`(
  err.run_id = p.batch_id
  OR (
    err.run_id IS NULL
    AND EXISTS (
      SELECT 1 FROM job_content jc_sf
      WHERE jc_sf.run_id = p.batch_id
        AND jc_sf.job_id = err.job_id
        AND err.created_at >= jc_sf.created_at - INTERVAL '15 minutes'
        AND err.created_at <= jc_sf.created_at + INTERVAL '7 days'
    )
  )
)`)

export async function getDailyStatus(): Promise<DayStatus[]> {
  const rows = await sql<Array<{
    day: Date | string
    total_runs: string | number
    completed_runs: string | number
    emails_scraped: string | number
    jobs_scraped: string | number
    sf_patches: string | number
    sf_jobs_created: string | number
    sf_errors: string | number
    sf_recovered: string | number
    sf_quarantined: string | number
    emails_dropped: string | number
    emails_late: string | number
    dropped_job_ids: string[] | null
    late_job_ids: string[] | null
    killed_runs: string | number
  }>>`
    WITH ${sql.unsafe(PAIRED_CTE)}
    SELECT
      date_trunc('day', p.started_at AT TIME ZONE 'UTC')::date AS day,
      count(DISTINCT p.gmail_id) AS total_runs,
      count(DISTINCT p.gmail_id) FILTER (
        WHERE p.gmail_finished IS NOT NULL
          AND (p.batch_id IS NULL OR p.batch_finished IS NOT NULL)
      ) AS completed_runs,
      count(DISTINCT es.id)  AS emails_scraped,
      count(DISTINCT jc.id)  AS jobs_scraped,
      -- Honesty signals (retroactive — derived from what actually happened, not from
      -- whether the run managed to log anything before dying). "Meaningful content"
      -- matches the watchdog/orphan definition; esc.first_content_at comes from the
      -- lateral join below.
      count(DISTINCT es.id) FILTER (
        WHERE COALESCE(es.view_job_link, '') <> '' AND COALESCE(es.job_post_id, '') <> ''
          AND esc.first_content_at IS NULL
          AND es.created_at < NOW() - INTERVAL '60 minutes'    -- give the pipeline its window
      ) AS emails_dropped,
      count(DISTINCT es.id) FILTER (
        WHERE COALESCE(es.view_job_link, '') <> '' AND COALESCE(es.job_post_id, '') <> ''
          AND esc.first_content_at > es.created_at + INTERVAL '60 minutes'
      ) AS emails_late,
      array_agg(DISTINCT es.job_post_id) FILTER (
        WHERE COALESCE(es.view_job_link, '') <> '' AND COALESCE(es.job_post_id, '') <> ''
          AND esc.first_content_at IS NULL
          AND es.created_at < NOW() - INTERVAL '60 minutes'
      ) AS dropped_job_ids,
      array_agg(DISTINCT es.job_post_id) FILTER (
        WHERE COALESCE(es.view_job_link, '') <> '' AND COALESCE(es.job_post_id, '') <> ''
          AND esc.first_content_at > es.created_at + INTERVAL '60 minutes'
      ) AS late_job_ids,
      (
        count(DISTINCT p.gmail_id) FILTER (
          WHERE p.gmail_finished IS NULL AND p.started_at < NOW() - INTERVAL '30 minutes')
        + count(DISTINCT p.batch_id) FILTER (
          WHERE p.batch_finished IS NULL AND p.batch_started < NOW() - INTERVAL '30 minutes')
      ) AS killed_runs,
      count(DISTINCT jel.id) FILTER (WHERE jel.event_type = 'sf_scrape_fields_patched')                           AS sf_patches,
      count(DISTINCT jel.job_id) FILTER (WHERE jel.event_type = 'job_created_in_salesforce')                       AS sf_jobs_created,
      count(DISTINCT jel.id) FILTER (
        WHERE jel.event_type IN ('sf_scrape_fields_error','sf_mapping_pull_failed')
          AND NOT EXISTS (
            SELECT 1 FROM job_event_log ok
            WHERE ok.job_id = jel.job_id
              AND ok.event_type IN ('sf_scrape_fields_patched','sf_scrape_fields_recovered')
              AND ok.created_at >= jel.created_at
          )
      ) AS sf_errors,
      count(DISTINCT jel.id) FILTER (WHERE jel.event_type = 'sf_scrape_fields_recovered') AS sf_recovered,
      count(DISTINCT jel.id) FILTER (WHERE jel.event_type = 'sf_field_quarantined')       AS sf_quarantined
    FROM paired p
    LEFT JOIN email_scrapes es  ON es.run_id  = p.gmail_id
    LEFT JOIN LATERAL (
      SELECT MIN(jm.created_at) AS first_content_at
      FROM job_content jm
      WHERE jm.email_scrape_id = es.id
        AND (COALESCE(NULLIF(jm.title_line, ''), '') <> ''
             OR COALESCE(NULLIF(jm.description_full_text, ''), '') <> ''
             OR COALESCE(NULLIF(jm.job_title, ''), '') <> '')
    ) esc ON true
    LEFT JOIN job_content   jc  ON jc.email_scrape_id = es.id
    LEFT JOIN job_event_log jel ON ${JEL_ON_BATCH_SQL}
    WHERE p.started_at > NOW() - INTERVAL '90 days'
    GROUP BY date_trunc('day', p.started_at AT TIME ZONE 'UTC')::date
    ORDER BY 1 ASC
  `

  const dbMap = new Map<string, typeof rows[0]>()
  for (const row of rows) {
    dbMap.set(toDate(row.day), row)
  }

  return generateDays(90).map(day => {
    const row = dbMap.get(day)
    if (!row) {
      return {
        day,
        totalRuns: 0,
        completedRuns: 0,
        emailsScraped: 0,
        jobsScraped: 0,
        sfPatches: 0,
        sfJobsCreated: 0,
        sfErrors: 0,
        sfRecovered: 0,
        sfQuarantined: 0,
        emailsDropped: 0,
        emailsLate: 0,
        droppedJobIds: [],
        lateJobIds: [],
        killedRuns: 0,
        status: 'no_data' as const,
      }
    }
    const totalRuns = Number(row.total_runs)
    const completedRuns = Number(row.completed_runs)
    const sfErrors = Number(row.sf_errors)
    const sfJobsCreated = Number(row.sf_jobs_created ?? 0)
    const emailsDropped = Number(row.emails_dropped ?? 0)
    const emailsLate = Number(row.emails_late ?? 0)
    const killedRuns = Number(row.killed_runs ?? 0)
    return {
      day,
      totalRuns,
      completedRuns,
      emailsScraped: Number(row.emails_scraped),
      jobsScraped: Number(row.jobs_scraped),
      sfPatches: Number(row.sf_patches),
      sfJobsCreated,
      sfErrors,
      sfRecovered: Number(row.sf_recovered ?? 0),
      sfQuarantined: Number(row.sf_quarantined ?? 0),
      emailsDropped,
      emailsLate,
      droppedJobIds: (row.dropped_job_ids ?? []).map(String),
      lateJobIds: (row.late_job_ids ?? []).map(String),
      killedRuns,
      status: getDayStatusKind({
        totalRuns,
        completedRuns,
        emailsScraped: Number(row.emails_scraped),
        sfErrors,
        emailsDropped,
        emailsLate,
        killedRuns,
      }),
    }
  })
}

export async function getRecentRuns(limit = 20, offset = 0): Promise<RunDetail[]> {
  const rows = await sql<Array<{
    gmail_id:           number | string
    batch_id:           number | string | null
    started_at:         Date | string
    gmail_finished:     Date | string | null
    batch_finished:     Date | string | null
    gmail_secs:         string | number | null
    batch_secs:         string | number | null
    total_secs:         string | number | null
    email_count:        string | number
    job_count:          string | number
    sf_patch_count:     string | number
    sf_jobs_pushed:     string | number
    sf_jobs_recovered:  string | number
    sf_jobs_created_count: string | number
    sf_worksites_created_count: string | number
    recovered_later_count: string | number
    sf_error_count:     string | number
    sf_recovered_count: string | number
    sf_quarantined_count: string | number
    sf_quarantined_fields: unknown
    ext_job_id_swap_count: string | number
    unresolved_failed_job_count: string | number
    sf_error_details:   unknown
  }>>`
    WITH ${sql.unsafe(PAIRED_CTE)}
    SELECT
      p.gmail_id,
      p.batch_id,
      p.started_at,
      p.gmail_finished,
      p.batch_finished,
      EXTRACT(EPOCH FROM (p.gmail_finished  - p.started_at))    AS gmail_secs,
      EXTRACT(EPOCH FROM (p.batch_finished  - p.batch_started)) AS batch_secs,
      EXTRACT(EPOCH FROM (
        COALESCE(p.batch_finished, p.gmail_finished) - p.started_at
      )) AS total_secs,
      count(DISTINCT es.id)  AS email_count,
      count(DISTINCT jc.id)  AS job_count,
      count(DISTINCT jel.id) FILTER (WHERE jel.event_type = 'sf_scrape_fields_patched') AS sf_patch_count,
      -- Job-anchored push counts: a gmail run's SF write often lands in a LATER
      -- link_batch than the 15-min pairing captures, so a run with no paired batch
      -- shows "—" even though its job WAS pushed. Anchor to the jobs THIS run scraped
      -- and count distinct ones that landed a patch / recovery near their scrape time.
      -- Keeps "new updates" (patched) separate from "quarantine re-runs" (recovered).
      count(DISTINCT jc.job_id) FILTER (WHERE EXISTS (
        SELECT 1 FROM job_event_log pp
        WHERE pp.job_id = jc.job_id AND pp.event_type = 'sf_scrape_fields_patched'
          AND pp.created_at >= jc.created_at - INTERVAL '2 minutes'
          AND pp.created_at <= jc.created_at + INTERVAL '1 hour'
      )) AS sf_jobs_pushed,
      count(DISTINCT jc.job_id) FILTER (WHERE EXISTS (
        SELECT 1 FROM job_event_log pr
        WHERE pr.job_id = jc.job_id AND pr.event_type = 'sf_scrape_fields_recovered'
          AND pr.created_at >= jc.created_at - INTERVAL '2 minutes'
          AND pr.created_at <= jc.created_at + INTERVAL '1 hour'
      )) AS sf_jobs_recovered,
      count(DISTINCT jel.job_id) FILTER (WHERE jel.event_type = 'job_created_in_salesforce') AS sf_jobs_created_count,
      count(DISTINCT jel.job_id) FILTER (WHERE jel.event_type = 'worksite_created')           AS sf_worksites_created_count,
      -- Jobs that hit a SF-side failure during this run AND were later recovered
      -- by ANY subsequent successful event (regardless of which run patched).
      count(DISTINCT jel.job_id) FILTER (
        WHERE (
          (jel.event_type IN ('sf_mapping_pull_failed','sf_sync_skipped_no_mapping','sf_scrape_fields_error')
            AND EXISTS (
              SELECT 1 FROM job_event_log ok
              WHERE ok.job_id = jel.job_id
                AND ok.event_type IN (
                  'sf_scrape_fields_patched','sf_ids_update','job_created_in_salesforce',
                  'sf_scrape_fields_recovered','worksite_created','mapping_ai_match'
                )
                AND ok.created_at > jel.created_at
            ))
          OR
          -- Silent failure fixed late (the #20046 shape): mapped this run, but NOT synced
          -- promptly (no field-sync within 10 min of mapping) yet eventually synced. No
          -- error was logged at the time, so surface it as Recovered — the failure is not
          -- hidden behind a clean Success. (Excludes normal jobs synced right away.)
          (jel.event_type = 'sf_ids_update'
            AND COALESCE(jel.payload->'next'->>'sf_job_id','') <> ''
            AND NOT EXISTS (
              SELECT 1 FROM job_event_log prompt
              WHERE prompt.job_id = jel.job_id
                AND prompt.event_type IN ('sf_scrape_fields_patched','sf_scrape_fields_recovered','sf_scrape_fields_skip')
                AND prompt.created_at >= jel.created_at - INTERVAL '5 minutes'
                AND prompt.created_at <= jel.created_at + INTERVAL '10 minutes'
            )
            AND EXISTS (
              SELECT 1 FROM job_event_log late
              WHERE late.job_id = jel.job_id
                AND late.event_type IN ('sf_scrape_fields_patched','sf_scrape_fields_recovered','sf_scrape_fields_skip')
                AND late.created_at > jel.created_at + INTERVAL '10 minutes'
            ))
        )
      ) AS recovered_later_count,
      count(DISTINCT jel.id) FILTER (
        WHERE jel.event_type IN ('sf_scrape_fields_error', 'sf_mapping_pull_failed')
          AND NOT EXISTS (
            SELECT 1 FROM job_event_log ok
            WHERE ok.job_id = jel.job_id
              AND ok.event_type IN ('sf_scrape_fields_patched','sf_scrape_fields_recovered')
              AND ok.created_at >= jel.created_at
          )
      ) AS sf_error_count,
      count(DISTINCT jel.id) FILTER (WHERE jel.event_type = 'sf_scrape_fields_recovered') AS sf_recovered_count,
      count(DISTINCT jel.id) FILTER (WHERE jel.event_type = 'sf_field_quarantined')       AS sf_quarantined_count,
      count(DISTINCT jel.payload->>'sf_job_id') FILTER (
        WHERE jel.event_type = 'sf_scrape_fields_patched'
          AND jel.payload->'fields_changed' ? 'External_Job_ID__c'
          AND COALESCE(jel.payload->'prev'->>'External_Job_ID__c', '') <> ''
          AND COALESCE(jel.payload->'prev'->>'External_Job_ID__c', '')
              <> COALESCE(jel.payload->'next'->>'External_Job_ID__c', '')
      ) AS ext_job_id_swap_count,
      count(DISTINCT jel.job_id) FILTER (
        WHERE (
          (jel.event_type IN ('job_create_failed', 'worksite_create_failed')
            AND NOT EXISTS (
              SELECT 1 FROM job_event_log ok
              WHERE ok.job_id = jel.job_id
                AND ok.event_type = 'job_created_in_salesforce'
                AND ok.created_at >= jel.created_at
            )
            AND NOT EXISTS (
              SELECT 1 FROM job_event_log rs
              WHERE rs.job_id = jel.job_id
                AND rs.event_type IN ('manual_rescrape_completed', 'auto_retry_completed')
                AND rs.created_at >= jel.created_at
                AND COALESCE(rs.payload->>'action', '') IN ('re_scraped', 're_scraped_with_warning')
            )
            AND NOT EXISTS (
              SELECT 1 FROM job_content jc_ok2
              WHERE jc_ok2.job_id = jel.job_id
                AND jc_ok2.created_at > jel.created_at
                AND COALESCE(jc_ok2.title_line, '') <> ''
                AND COALESCE(jc_ok2.description_full_text, '') <> ''
            )
          )
          OR
          -- Mapped to Salesforce but its fields were never written (no field-sync
          -- resolution yet) — the silent #20046 failure. Counts as Failed until the
          -- backstop sweep re-syncs it, then it drops out and the run flips to Successful.
          (jel.event_type = 'sf_ids_update'
            AND COALESCE(jel.payload->'next'->>'sf_job_id', '') <> ''
            AND NOT EXISTS (
              SELECT 1 FROM job_event_log fs
              WHERE fs.job_id = jel.job_id
                AND fs.event_type IN ('sf_scrape_fields_patched', 'sf_scrape_fields_recovered', 'sf_scrape_fields_skip')
                AND fs.created_at >= jel.created_at - INTERVAL '5 minutes'
            )
          )
        )
      ) AS unresolved_failed_job_count,
      (
        SELECT COALESCE(json_agg(DISTINCT q.payload->>'field'), '[]'::json)
        FROM job_event_log q
        WHERE q.event_type = 'sf_field_quarantined'
          AND (
            q.run_id = p.batch_id
            OR (q.run_id IS NULL AND EXISTS (
              SELECT 1 FROM job_content jc_q
              WHERE jc_q.run_id = p.batch_id
                AND jc_q.job_id = q.job_id
                AND q.created_at >= jc_q.created_at - INTERVAL '15 minutes'
                AND q.created_at <= jc_q.created_at + INTERVAL '7 days'
            ))
          )
      ) AS sf_quarantined_fields,
      (
        SELECT COALESCE(
          json_agg(json_build_object(
            'jobId',     err.job_id,
            'eventType', err.event_type,
            'error',     COALESCE(
                           err.payload->>'error',
                           err.payload->>'detail',
                           err.payload->>'message',
                           'Salesforce sync failed'
                         )
          ) ORDER BY err.created_at),
          '[]'::json
        )
        FROM job_event_log err
        WHERE ${ERR_ON_BATCH_SQL}
          AND err.event_type IN ('sf_scrape_fields_error', 'sf_mapping_pull_failed')
          AND NOT EXISTS (
            SELECT 1 FROM job_event_log ok
            WHERE ok.job_id = err.job_id
              AND ok.event_type IN ('sf_scrape_fields_patched','sf_scrape_fields_recovered')
              AND ok.created_at >= err.created_at
          )
        LIMIT 10
      ) AS sf_error_details
    FROM paired p
    LEFT JOIN email_scrapes es  ON es.run_id  = p.gmail_id
    LEFT JOIN job_content   jc  ON jc.email_scrape_id = es.id
    LEFT JOIN job_event_log jel ON ${JEL_ON_BATCH_SQL}
    GROUP BY p.gmail_id, p.batch_id, p.started_at, p.gmail_finished,
             p.batch_started, p.batch_finished
    ORDER BY p.started_at DESC
    LIMIT ${limit}
    OFFSET ${offset}
  `

  return rows.map(row => {
    const startedAt  = toISOString(row.started_at)
    const gmailFinished = row.gmail_finished ? toISOString(row.gmail_finished) : null
    const batchFinished = row.batch_finished ? toISOString(row.batch_finished) : null
    const finishedAt = batchFinished ?? gmailFinished

    const gmailDurationSeconds = row.gmail_secs != null ? Math.round(Number(row.gmail_secs)) : null
    const batchDurationSeconds = row.batch_secs != null ? Math.round(Number(row.batch_secs)) : null
    const durationSeconds      = row.total_secs != null ? Math.round(Number(row.total_secs)) : null

    let status: RunDetail['status'] = 'running'
    if (gmailFinished && (row.batch_id === null || batchFinished)) {
      status = 'completed'
    } else {
      const ageMs = Date.now() - new Date(startedAt).getTime()
      if (ageMs > 60 * 60 * 1000) status = 'error'
    }

    let sfErrorDetails: import('./types').SFErrorDetail[] = []
    try {
      const raw = row.sf_error_details
      sfErrorDetails = Array.isArray(raw) ? raw : (typeof raw === 'string' ? JSON.parse(raw) : [])
    } catch { sfErrorDetails = [] }

    return {
      id:                   Number(row.gmail_id),
      batchId:              row.batch_id != null ? Number(row.batch_id) : null,
      startedAt,
      finishedAt,
      gmailDurationSeconds,
      batchDurationSeconds,
      durationSeconds,
      emailCount:           Number(row.email_count),
      jobCount:             Number(row.job_count),
      sfPatchCount:         Number(row.sf_patch_count),
      sfJobsPushed:         Number(row.sf_jobs_pushed ?? 0),
      sfJobsRecovered:      Number(row.sf_jobs_recovered ?? 0),
      sfJobsCreatedCount:   Number(row.sf_jobs_created_count ?? 0),
      worksitesCreatedCount: Number(row.sf_worksites_created_count ?? 0),
      recoveredLaterCount:   Number(row.recovered_later_count ?? 0),
      sfErrorCount:         Number(row.sf_error_count),
      sfRecoveredCount:     Number(row.sf_recovered_count ?? 0),
      sfQuarantinedCount:   Number(row.sf_quarantined_count ?? 0),
      sfQuarantinedFields:  parseQuarantinedFields(row.sf_quarantined_fields),
      extJobIdSwapCount:    Number(row.ext_job_id_swap_count ?? 0),
      unresolvedFailedJobCount: Number(row.unresolved_failed_job_count ?? 0),
      status,
      sfErrorDetails,
    }
  })
}

export async function getAllRuns(): Promise<RunDetail[]> {
  const rows = await sql<Array<{
    gmail_id:           number | string
    batch_id:           number | string | null
    started_at:         Date | string
    gmail_finished:     Date | string | null
    batch_finished:     Date | string | null
    gmail_secs:         string | number | null
    batch_secs:         string | number | null
    total_secs:         string | number | null
    email_count:        string | number
    job_count:          string | number
    sf_patch_count:     string | number
    sf_jobs_pushed:     string | number
    sf_jobs_recovered:  string | number
    sf_jobs_created_count: string | number
    sf_worksites_created_count: string | number
    recovered_later_count: string | number
    sf_error_count:     string | number
    sf_recovered_count: string | number
    sf_quarantined_count: string | number
    sf_quarantined_fields: unknown
    ext_job_id_swap_count: string | number
    unresolved_failed_job_count: string | number
    sf_error_details:   unknown
  }>>`
    WITH ${sql.unsafe(PAIRED_CTE)}
    SELECT
      p.gmail_id,
      p.batch_id,
      p.started_at,
      p.gmail_finished,
      p.batch_finished,
      EXTRACT(EPOCH FROM (p.gmail_finished  - p.started_at))    AS gmail_secs,
      EXTRACT(EPOCH FROM (p.batch_finished  - p.batch_started)) AS batch_secs,
      EXTRACT(EPOCH FROM (
        COALESCE(p.batch_finished, p.gmail_finished) - p.started_at
      )) AS total_secs,
      count(DISTINCT es.id)  AS email_count,
      count(DISTINCT jc.id)  AS job_count,
      count(DISTINCT jel.id) FILTER (WHERE jel.event_type = 'sf_scrape_fields_patched') AS sf_patch_count,
      -- Job-anchored push counts: a gmail run's SF write often lands in a LATER
      -- link_batch than the 15-min pairing captures, so a run with no paired batch
      -- shows "—" even though its job WAS pushed. Anchor to the jobs THIS run scraped
      -- and count distinct ones that landed a patch / recovery near their scrape time.
      -- Keeps "new updates" (patched) separate from "quarantine re-runs" (recovered).
      count(DISTINCT jc.job_id) FILTER (WHERE EXISTS (
        SELECT 1 FROM job_event_log pp
        WHERE pp.job_id = jc.job_id AND pp.event_type = 'sf_scrape_fields_patched'
          AND pp.created_at >= jc.created_at - INTERVAL '2 minutes'
          AND pp.created_at <= jc.created_at + INTERVAL '1 hour'
      )) AS sf_jobs_pushed,
      count(DISTINCT jc.job_id) FILTER (WHERE EXISTS (
        SELECT 1 FROM job_event_log pr
        WHERE pr.job_id = jc.job_id AND pr.event_type = 'sf_scrape_fields_recovered'
          AND pr.created_at >= jc.created_at - INTERVAL '2 minutes'
          AND pr.created_at <= jc.created_at + INTERVAL '1 hour'
      )) AS sf_jobs_recovered,
      count(DISTINCT jel.job_id) FILTER (WHERE jel.event_type = 'job_created_in_salesforce') AS sf_jobs_created_count,
      count(DISTINCT jel.job_id) FILTER (WHERE jel.event_type = 'worksite_created')           AS sf_worksites_created_count,
      -- Jobs that hit a SF-side failure during this run AND were later recovered
      -- by ANY subsequent successful event (regardless of which run patched).
      count(DISTINCT jel.job_id) FILTER (
        WHERE (
          (jel.event_type IN ('sf_mapping_pull_failed','sf_sync_skipped_no_mapping','sf_scrape_fields_error')
            AND EXISTS (
              SELECT 1 FROM job_event_log ok
              WHERE ok.job_id = jel.job_id
                AND ok.event_type IN (
                  'sf_scrape_fields_patched','sf_ids_update','job_created_in_salesforce',
                  'sf_scrape_fields_recovered','worksite_created','mapping_ai_match'
                )
                AND ok.created_at > jel.created_at
            ))
          OR
          -- Silent failure fixed late (the #20046 shape): mapped this run, but NOT synced
          -- promptly (no field-sync within 10 min of mapping) yet eventually synced. No
          -- error was logged at the time, so surface it as Recovered — the failure is not
          -- hidden behind a clean Success. (Excludes normal jobs synced right away.)
          (jel.event_type = 'sf_ids_update'
            AND COALESCE(jel.payload->'next'->>'sf_job_id','') <> ''
            AND NOT EXISTS (
              SELECT 1 FROM job_event_log prompt
              WHERE prompt.job_id = jel.job_id
                AND prompt.event_type IN ('sf_scrape_fields_patched','sf_scrape_fields_recovered','sf_scrape_fields_skip')
                AND prompt.created_at >= jel.created_at - INTERVAL '5 minutes'
                AND prompt.created_at <= jel.created_at + INTERVAL '10 minutes'
            )
            AND EXISTS (
              SELECT 1 FROM job_event_log late
              WHERE late.job_id = jel.job_id
                AND late.event_type IN ('sf_scrape_fields_patched','sf_scrape_fields_recovered','sf_scrape_fields_skip')
                AND late.created_at > jel.created_at + INTERVAL '10 minutes'
            ))
        )
      ) AS recovered_later_count,
      count(DISTINCT jel.id) FILTER (
        WHERE jel.event_type IN ('sf_scrape_fields_error', 'sf_mapping_pull_failed')
          AND NOT EXISTS (
            SELECT 1 FROM job_event_log ok
            WHERE ok.job_id = jel.job_id
              AND ok.event_type IN ('sf_scrape_fields_patched','sf_scrape_fields_recovered')
              AND ok.created_at >= jel.created_at
          )
      ) AS sf_error_count,
      count(DISTINCT jel.id) FILTER (WHERE jel.event_type = 'sf_scrape_fields_recovered') AS sf_recovered_count,
      count(DISTINCT jel.id) FILTER (WHERE jel.event_type = 'sf_field_quarantined')       AS sf_quarantined_count,
      count(DISTINCT jel.payload->>'sf_job_id') FILTER (
        WHERE jel.event_type = 'sf_scrape_fields_patched'
          AND jel.payload->'fields_changed' ? 'External_Job_ID__c'
          AND COALESCE(jel.payload->'prev'->>'External_Job_ID__c', '') <> ''
          AND COALESCE(jel.payload->'prev'->>'External_Job_ID__c', '')
              <> COALESCE(jel.payload->'next'->>'External_Job_ID__c', '')
      ) AS ext_job_id_swap_count,
      count(DISTINCT jel.job_id) FILTER (
        WHERE (
          (jel.event_type IN ('job_create_failed', 'worksite_create_failed')
            AND NOT EXISTS (
              SELECT 1 FROM job_event_log ok
              WHERE ok.job_id = jel.job_id
                AND ok.event_type = 'job_created_in_salesforce'
                AND ok.created_at >= jel.created_at
            )
            AND NOT EXISTS (
              SELECT 1 FROM job_event_log rs
              WHERE rs.job_id = jel.job_id
                AND rs.event_type IN ('manual_rescrape_completed', 'auto_retry_completed')
                AND rs.created_at >= jel.created_at
                AND COALESCE(rs.payload->>'action', '') IN ('re_scraped', 're_scraped_with_warning')
            )
            AND NOT EXISTS (
              SELECT 1 FROM job_content jc_ok2
              WHERE jc_ok2.job_id = jel.job_id
                AND jc_ok2.created_at > jel.created_at
                AND COALESCE(jc_ok2.title_line, '') <> ''
                AND COALESCE(jc_ok2.description_full_text, '') <> ''
            )
          )
          OR
          -- Mapped to Salesforce but its fields were never written (no field-sync
          -- resolution yet) — the silent #20046 failure. Counts as Failed until the
          -- backstop sweep re-syncs it, then it drops out and the run flips to Successful.
          (jel.event_type = 'sf_ids_update'
            AND COALESCE(jel.payload->'next'->>'sf_job_id', '') <> ''
            AND NOT EXISTS (
              SELECT 1 FROM job_event_log fs
              WHERE fs.job_id = jel.job_id
                AND fs.event_type IN ('sf_scrape_fields_patched', 'sf_scrape_fields_recovered', 'sf_scrape_fields_skip')
                AND fs.created_at >= jel.created_at - INTERVAL '5 minutes'
            )
          )
        )
      ) AS unresolved_failed_job_count,
      (
        SELECT COALESCE(json_agg(DISTINCT q.payload->>'field'), '[]'::json)
        FROM job_event_log q
        WHERE q.event_type = 'sf_field_quarantined'
          AND (
            q.run_id = p.batch_id
            OR (q.run_id IS NULL AND EXISTS (
              SELECT 1 FROM job_content jc_q
              WHERE jc_q.run_id = p.batch_id
                AND jc_q.job_id = q.job_id
                AND q.created_at >= jc_q.created_at - INTERVAL '15 minutes'
                AND q.created_at <= jc_q.created_at + INTERVAL '7 days'
            ))
          )
      ) AS sf_quarantined_fields,
      (
        SELECT COALESCE(
          json_agg(json_build_object(
            'jobId',     err.job_id,
            'eventType', err.event_type,
            'error',     COALESCE(
                           err.payload->>'error',
                           err.payload->>'detail',
                           err.payload->>'message',
                           'Salesforce sync failed'
                         )
          ) ORDER BY err.created_at),
          '[]'::json
        )
        FROM job_event_log err
        WHERE ${ERR_ON_BATCH_SQL}
          AND err.event_type IN ('sf_scrape_fields_error', 'sf_mapping_pull_failed')
          AND NOT EXISTS (
            SELECT 1 FROM job_event_log ok
            WHERE ok.job_id = err.job_id
              AND ok.event_type IN ('sf_scrape_fields_patched','sf_scrape_fields_recovered')
              AND ok.created_at >= err.created_at
          )
        LIMIT 10
      ) AS sf_error_details
    FROM paired p
    LEFT JOIN email_scrapes es  ON es.run_id  = p.gmail_id
    LEFT JOIN job_content   jc  ON jc.email_scrape_id = es.id
    LEFT JOIN job_event_log jel ON ${JEL_ON_BATCH_SQL}
    GROUP BY p.gmail_id, p.batch_id, p.started_at, p.gmail_finished,
             p.batch_started, p.batch_finished
    ORDER BY p.started_at DESC
  `

  // Same mapping logic as getRecentRuns
  return rows.map(row => {
    const startedAt  = toISOString(row.started_at)
    const gmailFinished = row.gmail_finished ? toISOString(row.gmail_finished) : null
    const batchFinished = row.batch_finished ? toISOString(row.batch_finished) : null
    const finishedAt = batchFinished ?? gmailFinished

    const gmailDurationSeconds = row.gmail_secs != null ? Math.round(Number(row.gmail_secs)) : null
    const batchDurationSeconds = row.batch_secs != null ? Math.round(Number(row.batch_secs)) : null
    const durationSeconds      = row.total_secs != null ? Math.round(Number(row.total_secs)) : null

    let status: RunDetail['status'] = 'running'
    if (gmailFinished && (row.batch_id === null || batchFinished)) {
      status = 'completed'
    } else {
      const ageMs = Date.now() - new Date(startedAt).getTime()
      if (ageMs > 60 * 60 * 1000) status = 'error'
    }

    let sfErrorDetails: import('./types').SFErrorDetail[] = []
    try {
      const raw = row.sf_error_details
      sfErrorDetails = Array.isArray(raw) ? raw : (typeof raw === 'string' ? JSON.parse(raw) : [])
    } catch { sfErrorDetails = [] }

    return {
      id:                   Number(row.gmail_id),
      batchId:              row.batch_id != null ? Number(row.batch_id) : null,
      startedAt,
      finishedAt,
      gmailDurationSeconds,
      batchDurationSeconds,
      durationSeconds,
      emailCount:           Number(row.email_count),
      jobCount:             Number(row.job_count),
      sfPatchCount:         Number(row.sf_patch_count),
      sfJobsPushed:         Number(row.sf_jobs_pushed ?? 0),
      sfJobsRecovered:      Number(row.sf_jobs_recovered ?? 0),
      sfJobsCreatedCount:   Number(row.sf_jobs_created_count ?? 0),
      worksitesCreatedCount: Number(row.sf_worksites_created_count ?? 0),
      recoveredLaterCount:   Number(row.recovered_later_count ?? 0),
      sfErrorCount:         Number(row.sf_error_count),
      sfRecoveredCount:     Number(row.sf_recovered_count ?? 0),
      sfQuarantinedCount:   Number(row.sf_quarantined_count ?? 0),
      sfQuarantinedFields:  parseQuarantinedFields(row.sf_quarantined_fields),
      extJobIdSwapCount:    Number(row.ext_job_id_swap_count ?? 0),
      unresolvedFailedJobCount: Number(row.unresolved_failed_job_count ?? 0),
      status,
      sfErrorDetails,
    }
  })
}

export type SearchRunsParams = {
  /** Kimedics job_id — exact match. */
  jobId?: string
  /** Salesforce Job__c id — exact match. */
  sfJobId?: string
  /** Practice value — case-insensitive partial match (ILIKE %practice%). */
  practice?: string
}

/** Escape SQL LIKE/ILIKE wildcards so user input is matched literally. */
function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => '\\' + c)
}

/** Tokenize a practice query: split on whitespace, drop empties, escape wildcards. */
function practiceTokens(raw: string): string[] {
  return raw.split(/\s+/).map((t) => t.trim()).filter(Boolean).map(escapeLike)
}

export async function searchRuns(params: SearchRunsParams): Promise<RunDetail[]> {
  const jobId = params.jobId?.trim() || undefined
  const sfJobId = params.sfJobId?.trim() || undefined
  const practiceRaw = params.practice?.trim() || undefined

  if (!jobId && !sfJobId && !practiceRaw) return []

  const practiceTokensList = practiceRaw ? practiceTokens(practiceRaw) : []
  // Reject too-broad practice queries to avoid runaway result sets.
  if (practiceRaw && (practiceTokensList.length === 0 || practiceTokensList.every((t) => t.length < 2))) {
    return []
  }
  const practicePatterns = practiceTokensList.map((t) => `%${t}%`)

  // Build matching predicate. Two parallel fragments because the err-details
  // subquery needs an `jc_in`-aliased copy. Practice mode uses ILIKE ALL(array)
  // so every whitespace-separated token must appear (order-independent).
  const jcMatch = jobId
    ? sql`jc.job_id = ${jobId}`
    : sfJobId
      ? sql`jc.sf_job_id = ${sfJobId}`
      : sql`jc.practice_value ILIKE ALL(${practicePatterns})`

  const jcMatchInner = jobId
    ? sql`jc_in.job_id = ${jobId}`
    : sfJobId
      ? sql`jc_in.sf_job_id = ${sfJobId}`
      : sql`jc_in.practice_value ILIKE ALL(${practicePatterns})`

  const matchedJobIdsForRun = sql`
    SELECT DISTINCT jc_in.job_id
    FROM job_content jc_in
    JOIN email_scrapes es_in ON es_in.id = jc_in.email_scrape_id
    WHERE es_in.run_id = p.gmail_id AND ${jcMatchInner}
  `

  const rows = await sql<Array<{
    gmail_id:           number | string
    batch_id:           number | string | null
    started_at:         Date | string
    gmail_finished:     Date | string | null
    batch_finished:     Date | string | null
    gmail_secs:         string | number | null
    batch_secs:         string | number | null
    total_secs:         string | number | null
    email_count:        string | number
    job_count:          string | number
    sf_patch_count:     string | number
    sf_jobs_pushed:     string | number
    sf_jobs_recovered:  string | number
    sf_jobs_created_count: string | number
    sf_worksites_created_count: string | number
    recovered_later_count: string | number
    sf_error_count:     string | number
    sf_recovered_count: string | number
    sf_quarantined_count: string | number
    sf_quarantined_fields: unknown
    ext_job_id_swap_count: string | number
    unresolved_failed_job_count: string | number
    sf_error_details:   unknown
  }>>`
    WITH ${sql.unsafe(PAIRED_CTE)}
    SELECT
      p.gmail_id,
      p.batch_id,
      p.started_at,
      p.gmail_finished,
      p.batch_finished,
      EXTRACT(EPOCH FROM (p.gmail_finished  - p.started_at))    AS gmail_secs,
      EXTRACT(EPOCH FROM (p.batch_finished  - p.batch_started)) AS batch_secs,
      EXTRACT(EPOCH FROM (
        COALESCE(p.batch_finished, p.gmail_finished) - p.started_at
      )) AS total_secs,
      count(DISTINCT es.id)  AS email_count,
      count(DISTINCT jc.id)  AS job_count,
      count(DISTINCT jel.id) FILTER (WHERE jel.event_type = 'sf_scrape_fields_patched') AS sf_patch_count,
      -- Job-anchored push counts: a gmail run's SF write often lands in a LATER
      -- link_batch than the 15-min pairing captures, so a run with no paired batch
      -- shows "—" even though its job WAS pushed. Anchor to the jobs THIS run scraped
      -- and count distinct ones that landed a patch / recovery near their scrape time.
      -- Keeps "new updates" (patched) separate from "quarantine re-runs" (recovered).
      count(DISTINCT jc.job_id) FILTER (WHERE EXISTS (
        SELECT 1 FROM job_event_log pp
        WHERE pp.job_id = jc.job_id AND pp.event_type = 'sf_scrape_fields_patched'
          AND pp.created_at >= jc.created_at - INTERVAL '2 minutes'
          AND pp.created_at <= jc.created_at + INTERVAL '1 hour'
      )) AS sf_jobs_pushed,
      count(DISTINCT jc.job_id) FILTER (WHERE EXISTS (
        SELECT 1 FROM job_event_log pr
        WHERE pr.job_id = jc.job_id AND pr.event_type = 'sf_scrape_fields_recovered'
          AND pr.created_at >= jc.created_at - INTERVAL '2 minutes'
          AND pr.created_at <= jc.created_at + INTERVAL '1 hour'
      )) AS sf_jobs_recovered,
      count(DISTINCT jel.job_id) FILTER (WHERE jel.event_type = 'job_created_in_salesforce') AS sf_jobs_created_count,
      count(DISTINCT jel.job_id) FILTER (WHERE jel.event_type = 'worksite_created')           AS sf_worksites_created_count,
      -- Jobs that hit a SF-side failure during this run AND were later recovered
      -- by ANY subsequent successful event (regardless of which run patched).
      count(DISTINCT jel.job_id) FILTER (
        WHERE (
          (jel.event_type IN ('sf_mapping_pull_failed','sf_sync_skipped_no_mapping','sf_scrape_fields_error')
            AND EXISTS (
              SELECT 1 FROM job_event_log ok
              WHERE ok.job_id = jel.job_id
                AND ok.event_type IN (
                  'sf_scrape_fields_patched','sf_ids_update','job_created_in_salesforce',
                  'sf_scrape_fields_recovered','worksite_created','mapping_ai_match'
                )
                AND ok.created_at > jel.created_at
            ))
          OR
          -- Silent failure fixed late (the #20046 shape): mapped this run, but NOT synced
          -- promptly (no field-sync within 10 min of mapping) yet eventually synced. No
          -- error was logged at the time, so surface it as Recovered — the failure is not
          -- hidden behind a clean Success. (Excludes normal jobs synced right away.)
          (jel.event_type = 'sf_ids_update'
            AND COALESCE(jel.payload->'next'->>'sf_job_id','') <> ''
            AND NOT EXISTS (
              SELECT 1 FROM job_event_log prompt
              WHERE prompt.job_id = jel.job_id
                AND prompt.event_type IN ('sf_scrape_fields_patched','sf_scrape_fields_recovered','sf_scrape_fields_skip')
                AND prompt.created_at >= jel.created_at - INTERVAL '5 minutes'
                AND prompt.created_at <= jel.created_at + INTERVAL '10 minutes'
            )
            AND EXISTS (
              SELECT 1 FROM job_event_log late
              WHERE late.job_id = jel.job_id
                AND late.event_type IN ('sf_scrape_fields_patched','sf_scrape_fields_recovered','sf_scrape_fields_skip')
                AND late.created_at > jel.created_at + INTERVAL '10 minutes'
            ))
        )
      ) AS recovered_later_count,
      count(DISTINCT jel.id) FILTER (
        WHERE jel.event_type IN ('sf_scrape_fields_error', 'sf_mapping_pull_failed')
          AND NOT EXISTS (
            SELECT 1 FROM job_event_log ok
            WHERE ok.job_id = jel.job_id
              AND ok.event_type IN ('sf_scrape_fields_patched','sf_scrape_fields_recovered')
              AND ok.created_at >= jel.created_at
          )
      ) AS sf_error_count,
      count(DISTINCT jel.id) FILTER (WHERE jel.event_type = 'sf_scrape_fields_recovered') AS sf_recovered_count,
      count(DISTINCT jel.id) FILTER (WHERE jel.event_type = 'sf_field_quarantined')       AS sf_quarantined_count,
      count(DISTINCT jel.payload->>'sf_job_id') FILTER (
        WHERE jel.event_type = 'sf_scrape_fields_patched'
          AND jel.payload->'fields_changed' ? 'External_Job_ID__c'
          AND COALESCE(jel.payload->'prev'->>'External_Job_ID__c', '') <> ''
          AND COALESCE(jel.payload->'prev'->>'External_Job_ID__c', '')
              <> COALESCE(jel.payload->'next'->>'External_Job_ID__c', '')
      ) AS ext_job_id_swap_count,
      count(DISTINCT jel.job_id) FILTER (
        WHERE (
          (jel.event_type IN ('job_create_failed', 'worksite_create_failed')
            AND NOT EXISTS (
              SELECT 1 FROM job_event_log ok
              WHERE ok.job_id = jel.job_id
                AND ok.event_type = 'job_created_in_salesforce'
                AND ok.created_at >= jel.created_at
            )
            AND NOT EXISTS (
              SELECT 1 FROM job_event_log rs
              WHERE rs.job_id = jel.job_id
                AND rs.event_type IN ('manual_rescrape_completed', 'auto_retry_completed')
                AND rs.created_at >= jel.created_at
                AND COALESCE(rs.payload->>'action', '') IN ('re_scraped', 're_scraped_with_warning')
            )
            AND NOT EXISTS (
              SELECT 1 FROM job_content jc_ok2
              WHERE jc_ok2.job_id = jel.job_id
                AND jc_ok2.created_at > jel.created_at
                AND COALESCE(jc_ok2.title_line, '') <> ''
                AND COALESCE(jc_ok2.description_full_text, '') <> ''
            )
          )
          OR
          -- Mapped to Salesforce but its fields were never written (no field-sync
          -- resolution yet) — the silent #20046 failure. Counts as Failed until the
          -- backstop sweep re-syncs it, then it drops out and the run flips to Successful.
          (jel.event_type = 'sf_ids_update'
            AND COALESCE(jel.payload->'next'->>'sf_job_id', '') <> ''
            AND NOT EXISTS (
              SELECT 1 FROM job_event_log fs
              WHERE fs.job_id = jel.job_id
                AND fs.event_type IN ('sf_scrape_fields_patched', 'sf_scrape_fields_recovered', 'sf_scrape_fields_skip')
                AND fs.created_at >= jel.created_at - INTERVAL '5 minutes'
            )
          )
        )
      ) AS unresolved_failed_job_count,
      (
        SELECT COALESCE(json_agg(DISTINCT q.payload->>'field'), '[]'::json)
        FROM job_event_log q
        WHERE q.event_type = 'sf_field_quarantined'
          AND (
            q.run_id = p.batch_id
            OR (q.run_id IS NULL AND EXISTS (
              SELECT 1 FROM job_content jc_q
              WHERE jc_q.run_id = p.batch_id
                AND jc_q.job_id = q.job_id
                AND q.created_at >= jc_q.created_at - INTERVAL '15 minutes'
                AND q.created_at <= jc_q.created_at + INTERVAL '7 days'
            ))
          )
      ) AS sf_quarantined_fields,
      (
        SELECT COALESCE(
          json_agg(json_build_object(
            'jobId',     err.job_id,
            'eventType', err.event_type,
            'error',     COALESCE(
                           err.payload->>'error',
                           err.payload->>'detail',
                           err.payload->>'message',
                           'Salesforce sync failed'
                         )
          ) ORDER BY err.created_at),
          '[]'::json
        )
        FROM job_event_log err
        WHERE ${ERR_ON_BATCH_SQL}
          AND err.job_id IN (${matchedJobIdsForRun})
          AND err.event_type IN ('sf_scrape_fields_error', 'sf_mapping_pull_failed')
        LIMIT 10
      ) AS sf_error_details
    FROM paired p
    LEFT JOIN email_scrapes es  ON es.run_id = p.gmail_id
    LEFT JOIN job_content   jc  ON jc.email_scrape_id = es.id AND ${jcMatch}
    LEFT JOIN job_event_log jel ON jel.job_id = jc.job_id AND ${JEL_ON_BATCH_SQL}
    WHERE jc.id IS NOT NULL
    GROUP BY p.gmail_id, p.batch_id, p.started_at, p.gmail_finished,
             p.batch_started, p.batch_finished
    ORDER BY p.started_at DESC
  `

  // Reuse mapping logic from getRecentRuns
  return rows.map(row => {
    const startedAt  = toISOString(row.started_at)
    const gmailFinished = row.gmail_finished ? toISOString(row.gmail_finished) : null
    const batchFinished = row.batch_finished ? toISOString(row.batch_finished) : null
    const finishedAt = batchFinished ?? gmailFinished

    const gmailDurationSeconds = row.gmail_secs != null ? Math.round(Number(row.gmail_secs)) : null
    const batchDurationSeconds = row.batch_secs != null ? Math.round(Number(row.batch_secs)) : null
    const durationSeconds      = row.total_secs != null ? Math.round(Number(row.total_secs)) : null

    let status: RunDetail['status'] = 'running'
    if (gmailFinished && (row.batch_id === null || batchFinished)) {
      status = 'completed'
    } else {
      const ageMs = Date.now() - new Date(startedAt).getTime()
      if (ageMs > 60 * 60 * 1000) status = 'error'
    }

    let sfErrorDetails: import('./types').SFErrorDetail[] = []
    try {
      const raw = row.sf_error_details
      sfErrorDetails = Array.isArray(raw) ? raw : (typeof raw === 'string' ? JSON.parse(raw) : [])
    } catch { sfErrorDetails = [] }

    return {
      id:                   Number(row.gmail_id),
      batchId:              row.batch_id != null ? Number(row.batch_id) : null,
      startedAt,
      finishedAt,
      gmailDurationSeconds,
      batchDurationSeconds,
      durationSeconds,
      emailCount:           Number(row.email_count),
      jobCount:             Number(row.job_count),
      sfPatchCount:         Number(row.sf_patch_count),
      sfJobsPushed:         Number(row.sf_jobs_pushed ?? 0),
      sfJobsRecovered:      Number(row.sf_jobs_recovered ?? 0),
      sfJobsCreatedCount:   Number(row.sf_jobs_created_count ?? 0),
      worksitesCreatedCount: Number(row.sf_worksites_created_count ?? 0),
      recoveredLaterCount:   Number(row.recovered_later_count ?? 0),
      sfErrorCount:         Number(row.sf_error_count),
      sfRecoveredCount:     Number(row.sf_recovered_count ?? 0),
      sfQuarantinedCount:   Number(row.sf_quarantined_count ?? 0),
      sfQuarantinedFields:  parseQuarantinedFields(row.sf_quarantined_fields),
      extJobIdSwapCount:    Number(row.ext_job_id_swap_count ?? 0),
      unresolvedFailedJobCount: Number(row.unresolved_failed_job_count ?? 0),
      status,
      sfErrorDetails,
    }
  })
}

type ValidationSqlRow = {
  id: number | string
  job_id: string
  job_post_id: string | null
  kimedics_link: string | null
  sf_job_id: string | null
  title_line: string | null
  location_line: string | null
  job_title: string | null
  practice_value: string | null
  city: string | null
  state: string | null
  posting_org: string | null
  priority: string | null
  status: string | null
  point_of_contact: string | null
  provider_start_date: string | null
  provider_end_date: string | null
  avg_patients_per_day: string | null
  roster_only: string | null
  description_full_text: string | null
  raw_columns_json: unknown
  created_at: Date | string
  run_id: number | string | null
  email_scrape_id: number | string | null
  email_subject: string | null
  email_action_or_change: string | null
  email_created_at: Date | string | null
  scrape_change_summary?: string | null
  events_this_run: unknown
  events_history: unknown
}

function isMissingScrapeChangeSummaryColumnError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  if (!/scrape_change_summary/i.test(msg)) return false
  if (/does not exist/i.test(msg)) return true
  const code = (err as { code?: string })?.code
  return code === '42703'
}

type ValidationFilters = {
  jobId?: string
  sfJobId?: string
  practice?: string
}

async function fetchValidationSqlRows(
  runId: number,
  filters: ValidationFilters,
  includeScrapeChangeSummary: boolean,
): Promise<ValidationSqlRow[]> {
  const summaryCol = includeScrapeChangeSummary ? sql`jc.scrape_change_summary,` : sql``

  const { jobId, sfJobId, practice } = filters
  const practiceTokensList = practice ? practiceTokens(practice) : []
  const practicePatterns = practiceTokensList.map((t) => `%${t}%`)
  // Practice filter only applies if at least one >= 2 char token
  const practiceUsable = practiceTokensList.length > 0 && practiceTokensList.some((t) => t.length >= 2)

  const jobIdFilter = jobId ? sql`AND jc.job_id = ${jobId}` : sql``
  const sfJobIdFilter = sfJobId ? sql`AND jc.sf_job_id = ${sfJobId}` : sql``
  const practiceFilter = practiceUsable
    ? sql`AND jc.practice_value ILIKE ALL(${practicePatterns})`
    : sql``

  return sql<ValidationSqlRow[]>`
    WITH ranked_cards AS (
    SELECT
      jc.id,
      jc.job_id,
      jc.job_post_id,
      es.view_job_link as kimedics_link,
      es.subject as email_subject,
      es.action_or_change as email_action_or_change,
      es.created_at as email_created_at,
      ${summaryCol}
      jc.sf_job_id,
      jc.title_line,
      jc.location_line,
      jc.job_title,
      jc.practice_value,
      jc.city,
      jc.state,
      jc.posting_org,
      jc.priority,
      jc.status,
      jc.point_of_contact,
      jc.provider_start_date,
      jc.provider_end_date,
      jc.avg_patients_per_day,
      jc.roster_only,
      jc.description_full_text,
      jc.raw_columns_json,
      jc.created_at,
      jc.run_id,
      jc.email_scrape_id,
      COALESCE(ev_this.events, '[]'::json)    AS events_this_run,
      COALESCE(ev_hist.events, '[]'::json)    AS events_history,
      -- Used by the outer ORDER BY to keep popup display order stable
      -- (latest activity first across the whole popup).
      GREATEST(
        COALESCE(ev_latest.latest_event_at, '-infinity'::timestamptz),
        COALESCE(es.created_at,             '-infinity'::timestamptz),
        COALESCE(jc.created_at,             '-infinity'::timestamptz)
      ) AS _sort_key,
      -- Dedup: when multiple JCs reference the same job (e.g. a rescrape
      -- created a new JC for the same gmail scrape), keep the one tied to
      -- the latest pipeline run. Earlier attempts' events still appear in
      -- events_history (which is cross-run by design).
      ROW_NUMBER() OVER (
        PARTITION BY jc.job_id
        ORDER BY jc.run_id DESC, jc.id DESC
      ) AS _rn
    FROM job_content jc
    LEFT JOIN email_scrapes es ON es.id = jc.email_scrape_id
    LEFT JOIN LATERAL (
      SELECT COALESCE(
        json_agg(
          json_build_object(
            'id',        jel.id,
            'runId',     jel.run_id,
            'eventType', jel.event_type,
            'payload',   jel.payload,
            'createdAt', jel.created_at
          ) ORDER BY jel.created_at
        ),
        '[]'::json
      ) AS events
      FROM job_event_log jel
      WHERE jel.job_id = jc.job_id
        -- Strict run-pair scope: include ONLY events whose run_id matches
        -- this card's pipeline run (either the link_batch leg or the gmail
        -- leg). All event types are kept (errors, recoveries, manual
        -- rescrapes, etc.) -- we just exclude events tagged with a DIFFERENT
        -- run_id, plus events with run_id IS NULL (untagged push events from
        -- recovery / out-of-band paths). The full per-job history is still
        -- available via the events_history LATERAL below.
        AND jel.run_id IS NOT NULL
        AND jel.run_id IN (jc.run_id, es.run_id)
    ) ev_this ON true
    LEFT JOIN LATERAL (
      SELECT COALESCE(
        json_agg(
          json_build_object(
            'id',        jel.id,
            'runId',     jel.run_id,
            'eventType', jel.event_type,
            'payload',   jel.payload,
            'createdAt', jel.created_at
          ) ORDER BY jel.created_at DESC
        ),
        '[]'::json
      ) AS events
      FROM (
        SELECT *
        FROM job_event_log jel
        WHERE jel.job_id = jc.job_id
          AND jel.event_type IN (
            'mapping_cache_hit','sf_mapping_skipped','sf_mapping_pull_failed',
            'mapping_ambiguous','mapping_ai_match','mapping_no_match',
            'sf_ids_update',
            'job_created_in_salesforce','job_create_failed','job_create_skipped',
            'worksite_created','worksite_create_failed',
            'sf_sync_skipped_no_mapping','sf_scrape_fields_skip',
            'sf_scrape_fields_error','sf_scrape_fields_patched',
            'sf_scrape_fields_recovered','sf_field_quarantined','sf_push_unhandled_error',
            'job_current_sf_ids_changed','job_current_upsert'
          )
        ORDER BY jel.created_at DESC
        LIMIT 50
      ) jel
    ) ev_hist ON true
    LEFT JOIN LATERAL (
      -- Most recent activity timestamp on this job_content row (e.g. a manual
      -- rescrape can update / patch an old row long after the email arrived).
      -- We use this as the primary ORDER BY key so the card showing the most
      -- recent run lands at the top of the popup, regardless of which email
      -- originally produced the row.
      SELECT MAX(jel.created_at) AS latest_event_at
      FROM job_event_log jel
      WHERE jel.job_id = jc.job_id
        AND jel.event_type IN (
          'mapping_cache_hit','sf_mapping_skipped','sf_mapping_pull_failed',
          'mapping_ambiguous','mapping_ai_match','mapping_no_match',
          'sf_ids_update',
          'job_created_in_salesforce','job_create_failed','job_create_skipped',
          'worksite_created','worksite_create_failed',
          'sf_sync_skipped_no_mapping','sf_scrape_fields_skip',
          'sf_scrape_fields_error','sf_scrape_fields_patched',
          'sf_scrape_fields_recovered','sf_field_quarantined','sf_push_unhandled_error',
          'job_current_sf_ids_changed','job_current_upsert',
          'manual_rescrape_completed','auto_retry_completed'
        )
    ) ev_latest ON true
    WHERE (
      jc.run_id = ${runId}
      OR (es.run_id = ${runId} AND jc.email_scrape_id = es.id)
    )
    ${jobIdFilter}
    ${sfJobIdFilter}
    ${practiceFilter}
    )
    SELECT * FROM ranked_cards
    WHERE _rn = 1
    ORDER BY _sort_key DESC
  `
}

export async function getValidationData(runId: number, filters: ValidationFilters = {}) {
  // Get detailed job validation data for a specific run
  console.log('=== getValidationData Debug ===')
  console.log('Querying for runId:', runId)

  // Note: UI passes a pipeline "run id" (gmail anchor). Depending on how the
  // automation writes data, job_content may be keyed by either gmail run or
  // the paired link_batch run. This query tolerates both.
  let rows: ValidationSqlRow[]
  try {
    rows = await fetchValidationSqlRows(runId, filters, true)
  } catch (err) {
    if (isMissingScrapeChangeSummaryColumnError(err)) {
      console.warn(
        '[getValidationData] job_content.scrape_change_summary missing; retrying without it. Run proxi_salesforce_automation ensure_tables / migration.',
      )
      rows = await fetchValidationSqlRows(runId, filters, false)
    } else {
      throw err
    }
  }

  console.log('Raw SQL result:', rows.length, 'rows found')
  if (rows.length > 0) {
    console.log('First row sample:', {
      id: rows[0].id,
      job_id: rows[0].job_id,
      sf_job_id: rows[0].sf_job_id,
      kimedics_link: rows[0].kimedics_link
    })
  }

  return rows.map(row => {
    type RawEvent = { id?: number; runId?: number; eventType: string; payload?: any; createdAt: string }
    const parseEvents = (raw: unknown): RawEvent[] => {
      try {
        const v = Array.isArray(raw) ? raw : (typeof raw === 'string' ? JSON.parse(raw) : [])
        return Array.isArray(v) ? (v as RawEvent[]) : []
      } catch {
        return []
      }
    }

    const eventsThisRun = parseEvents(row.events_this_run)
    const eventsHistory = parseEvents(row.events_history)

    let rawData: Record<string, any> = {}
    try {
      rawData = typeof row.raw_columns_json === 'string' ? JSON.parse(row.raw_columns_json) : row.raw_columns_json || {}
    } catch {
      rawData = {}
    }

    // Family A: Salesforce ID resolution ("mapping") events
    const mappingEvents = eventsThisRun.filter(e =>
      ['mapping_cache_hit', 'sf_mapping_skipped', 'sf_mapping_pull_failed',
       'mapping_ambiguous', 'mapping_ai_match', 'mapping_no_match'].includes(e.eventType)
    )

    // Family B: Supabase mapping field update audit (prev/next)
    const mappingUpdateEvents = eventsThisRun.filter(e => e.eventType === 'sf_ids_update')

    // Family C: Salesforce PATCH of "scrape-sync" fields (client-visible field diffs).
    // Include matching rows from events_history when strict run_id anchoring dropped them.
    const salesforceFieldEvents = mergeSalesforceFieldSyncEvents(eventsThisRun, eventsHistory)

    const jobCreatedEvents = eventsThisRun.filter(e => e.eventType === 'job_created_in_salesforce')
    const jobCreatedSorted = [...jobCreatedEvents].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    )
    const latestJobCreated = jobCreatedSorted[0]
    const salesforceJobCreated = latestJobCreated
      ? {
          eventId: latestJobCreated.id,
          runId: latestJobCreated.runId,
          createdAt: latestJobCreated.createdAt,
          sfJobId: String(latestJobCreated.payload?.sf_job_id ?? '').trim() || null,
          sfWorksiteAccountId:
            String(latestJobCreated.payload?.sf_worksite_account_id ?? '').trim() || null,
          automationKind: String(latestJobCreated.payload?.automation_kind ?? '').trim() || null,
          summary: String(latestJobCreated.payload?.summary ?? '').trim() || null,
        }
      : null

    // Extract mapping resolution details
    const mappingResolution = mappingUpdateEvents.map(e => ({
      eventId: e.id,
      runId: e.runId,
      createdAt: e.createdAt,
      source: e.payload?.source || 'unknown',
      detail: e.payload?.mapping_detail || '',
      status: e.payload?.mapping_status || '',
      fieldsChanged: e.payload?.fields_changed || [],
      prev: e.payload?.prev || {},
      next: e.payload?.next || {},
      updatedRows: e.payload?.updated_rows || {}
    }))[0] // Take the first one since there's usually only one per job

    // Extract Salesforce field changes with before/after (full audit: all compared fields, not only PATCH body)
    const patchedRows = salesforceFieldEvents
      .filter(e => e.eventType === 'sf_scrape_fields_patched')
      .map(e => ({
        ...e.payload,
        eventId: e.id,
        runId: e.runId,
        createdAt: e.createdAt,
        sfJobId: e.payload?.sf_job_id,
        fieldsChanged: e.payload?.fields_changed || [],
        fieldsCompared: e.payload?.fields_compared?.length
          ? e.payload.fields_compared
          : (e.payload?.fields_changed || []),
        prev: e.payload?.prev || {},
        next: e.payload?.next || {},
        auditOnly: false,
      }))

    const auditRows = salesforceFieldEvents
      .filter(e =>
        e.eventType === 'sf_scrape_fields_skip' &&
        e.payload?.reason === 'already_matches_salesforce' &&
        Array.isArray(e.payload?.fields_compared) &&
        e.payload.fields_compared.length > 0
      )
      .map(e => ({
        ...e.payload,
        eventId: e.id,
        runId: e.runId,
        createdAt: e.createdAt,
        sfJobId: e.payload?.sf_job_id,
        fieldsChanged: e.payload?.fields_changed || [],
        fieldsCompared: e.payload?.fields_compared || [],
        prev: e.payload?.prev || {},
        next: e.payload?.next || {},
        auditOnly: true,
        skipReason: e.payload?.reason,
      }))

    const salesforceFieldPatches = [...patchedRows, ...auditRows].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    )

    // Extract skip/error reasons by family.
    //
    // `mapping_no_match` and `sf_sync_skipped_no_mapping` are TRANSITIONAL states,
    // not failures: the resolver couldn't find an existing SF record at first, so
    // either the create-new-job flow ran (success) or the row still has no
    // sf_job_id (already counted as `failed` below). When a Job__c was eventually
    // auto-created in this run, those two events were resolved by the create and
    // should not pull the status into Partial.
    const autoCreateResolved = Boolean(salesforceJobCreated) || Boolean(row.sf_job_id)
    const mappingIssues = mappingEvents
      .filter(e => ['sf_mapping_skipped', 'sf_mapping_pull_failed', 'mapping_no_match', 'mapping_ambiguous'].includes(e.eventType))
      .filter(e => !(autoCreateResolved && e.eventType === 'mapping_no_match'))
      .map(e => ({
        type: e.eventType,
        message: e.payload?.error || e.payload?.reason || e.eventType,
        details: e.payload
      }))

    const salesforceIssues = salesforceFieldEvents
      .filter(e => ['sf_sync_skipped_no_mapping', 'sf_scrape_fields_skip', 'sf_scrape_fields_error'].includes(e.eventType))
      .filter(e => !(autoCreateResolved && e.eventType === 'sf_sync_skipped_no_mapping'))
      .reduce((acc, e) => {
        const key = `${e.eventType}_${e.payload?.reason || 'unknown'}`
        const existing = acc.find(item => item.key === key)
        if (existing) {
          existing.count += 1
          existing.details.fields = existing.details.fields || []
          if (e.payload?.field && !existing.details.fields.includes(e.payload.field)) {
            existing.details.fields.push(e.payload.field)
          }
        } else {
          acc.push({
            key,
            type: e.eventType,
            message:
              e.payload?.detail ||
              e.payload?.error ||
              e.payload?.reason ||
              e.eventType,
            count: 1,
            details: {
              ...e.payload,
              fields: e.payload?.field ? [e.payload.field] : []
            }
          })
        }
        return acc
      }, [] as Array<{key: string, type: string, message: string, count: number, details: any}>)

    // Legacy error extraction for backward compatibility
    const errors = [...mappingIssues, ...salesforceIssues].map(issue => issue.message).filter(Boolean)

    // A job is "success" ONLY if its scrape fields actually reached Salesforce — i.e.
    // the field sync produced a terminal resolution (patched, recovered, or a deliberate
    // skip such as "already matches" / "writes disabled"). A job that is MAPPED but has
    // NO field-sync event of any kind never had its details written and must read FAILED,
    // not Success — this is the silent #20046 failure (a swallowed sync crash left an
    // sf_job_id and no error, so the old rule called it Success).
    const FIELD_SYNC_RESOLVED = ['sf_scrape_fields_patched', 'sf_scrape_fields_recovered', 'sf_scrape_fields_skip']
    const hasFieldSyncResolution = salesforceFieldEvents.some(e => FIELD_SYNC_RESOLVED.includes(e.eventType))

    let status: 'success' | 'failed' | 'partial'
    if (!row.sf_job_id) {
      status = 'failed'                      // never mapped to a Salesforce record
    } else if (!hasFieldSyncResolution) {
      status = 'failed'                      // mapped, but its details were never written to Salesforce
    } else if (errors.length > 0) {
      status = 'partial'                     // synced, but with a recoverable issue (e.g. a field dropped)
    } else {
      status = 'success'
    }

    // Build Kimedics data from job_content fields
    const kimedicsData: Record<string, any> = {
      title: row.title_line || row.job_title,
      location: row.location_line || `${row.city || ''}, ${row.state || ''}`.trim().replace(/^,|,$/, ''),
      practice: row.practice_value,
      posting_org: row.posting_org,
      priority: row.priority,
      status: row.status,
      point_of_contact: row.point_of_contact,
      provider_start_date: row.provider_start_date,
      provider_end_date: row.provider_end_date,
      avg_patients_per_day: row.avg_patients_per_day,
      roster_only: row.roster_only,
      description: row.description_full_text,
      ...rawData // Include any additional scraped fields
    }

    // Extract fields that have actual values (for comparison)
    const fieldsUpdated = Object.keys(kimedicsData).filter(key =>
      kimedicsData[key] &&
      kimedicsData[key] !== '' &&
      !['id', 'created_at', 'updated_at'].includes(key)
    )

    // Build comprehensive automation audit data
    return {
      id: String(row.id),
      jobId: String(row.job_id),
      jobPostId: row.job_post_id ? String(row.job_post_id) : null,
      runId: row.run_id != null ? Number(row.run_id) : null,
      emailScrapeId: row.email_scrape_id != null ? Number(row.email_scrape_id) : null,
      emailSubject: row.email_subject ?? null,
      emailActionOrChange: row.email_action_or_change ?? null,
      emailCreatedAt: row.email_created_at ? toISOString(row.email_created_at) : null,
      scrapeChangeSummary: row.scrape_change_summary ?? null,
      kimedicsLink: row.kimedics_link || '',
      sfJobId: row.sf_job_id,
      status,
      fieldsUpdated,
      kimedicsData,
      salesforceData: kimedicsData, // Will be enhanced with actual SF data in UI

      // Primary timeline source: only events attributable to this run_id
      eventsThisRun,

      // Family A + B: Salesforce Mapping
      mappingResolution,
      mappingIssues,

      // Family C: Salesforce Field Updates
      salesforceFieldPatches,
      salesforceIssues,

      // New Job__c auto-created (no prior 1:1 match)
      salesforceJobCreated,

      // Raw events for debugging
      mappingEvents,
      salesforceFieldEvents,
      eventsHistory,

      // Legacy for backward compatibility
      errors,
      createdAt: toISOString(row.created_at),
    }
  })
}

/** Rolling 7-day window (`NOW() - 7 days`) — must match WeeklySummaryCards copy. */
export async function getWeeklySummary(): Promise<WeeklySummary> {
  // A FUNCTION, not a single reused `const sql\`...\`` result: postgres.js tagged-template
  // calls are eagerly-executing thenables, not inert fragments — reusing the same one twice
  // (as this used to) works by accident under a long-lived session connection but hangs
  // under the transaction pooler's per-statement connection handoff (found 2026-09-09 while
  // migrating DATABASE_URL from Supabase's session pooler, port 5432/EMAXCONNSESSION-capped
  // at 15, to the transaction pooler, port 6543 — this function is what made the production
  // build hang indefinitely on the home page). emailOkSql just below already gets this right.
  const runAggSql = () => sql`
    WITH ${sql.unsafe(PAIRED_CTE)}
    SELECT
      count(*)  AS total,
      count(*) FILTER (
        WHERE gmail_finished IS NOT NULL
          AND (batch_id IS NULL OR batch_finished IS NOT NULL)
          AND NOT EXISTS (
            SELECT 1 FROM job_event_log e
            WHERE e.run_id = paired.batch_id
              AND e.event_type IN ('sf_scrape_fields_error', 'sf_mapping_pull_failed')
              AND NOT EXISTS (
                SELECT 1 FROM job_event_log ok
                WHERE ok.job_id = e.job_id
                  AND ok.event_type IN ('sf_scrape_fields_patched','sf_scrape_fields_recovered')
                  AND ok.created_at >= e.created_at
              )
          )
      ) AS completed
    FROM paired
  `

  const [
    emailRes,
    jobRes,
    sfRes,
    runRes,
    allTimeEmailRes,
    allTimeJobRes,
    allTimeSfRes,
    allTimeRunRes,
  ] = await Promise.all([
    sql`SELECT count(*) AS c FROM email_scrapes WHERE created_at > NOW() - INTERVAL '7 days'`,
    sql`SELECT count(*) AS c FROM job_content   WHERE created_at > NOW() - INTERVAL '7 days'`,
    sql`SELECT count(*) AS c FROM job_event_log WHERE event_type = 'sf_scrape_fields_patched' AND created_at > NOW() - INTERVAL '7 days'`,
    sql`${runAggSql()} WHERE started_at > NOW() - INTERVAL '7 days'`,
    sql`SELECT count(*) AS c FROM email_scrapes`,
    sql`SELECT count(*) AS c FROM job_content`,
    sql`SELECT count(*) AS c FROM job_event_log WHERE event_type = 'sf_scrape_fields_patched'`,
    sql`${runAggSql()}`,
  ])

  const totalRuns = Number(runRes[0]?.total ?? 0)
  const completedRuns = Number(runRes[0]?.completed ?? 0)
  const allTimeTotalRuns = Number(allTimeRunRes[0]?.total ?? 0)
  const allTimeCompletedRuns = Number(allTimeRunRes[0]?.completed ?? 0)

  // SUCCESS = updates handled right the first time (meaningful content within 60 min
  // of the email), NOT "runs that finished". Run-completion scored July 2 and July 6 —
  // hours of delayed updates — as 100%, because runs that die before logging anything
  // leave no row to count as failed. Emails younger than 60 min are excluded (still
  // inside their handling window).
  const emailOkSql = (window: ReturnType<typeof sql.unsafe> | null) => sql<Array<{ total: string | number; ok: string | number }>>`
    SELECT count(*) AS total,
           count(*) FILTER (WHERE (
             SELECT MIN(jl.created_at) FROM job_content jl
             WHERE jl.email_scrape_id = es.id
               AND (COALESCE(NULLIF(jl.title_line, ''), '') <> ''
                    OR COALESCE(NULLIF(jl.description_full_text, ''), '') <> ''
                    OR COALESCE(NULLIF(jl.job_title, ''), '') <> '')
           ) <= es.created_at + INTERVAL '60 minutes') AS ok
    FROM email_scrapes es
    WHERE COALESCE(es.view_job_link, '') <> '' AND COALESCE(es.job_post_id, '') <> ''
      AND es.created_at < NOW() - INTERVAL '60 minutes'
      ${window ?? sql.unsafe('')}
  `
  const [weekOk, allOk] = await Promise.all([
    emailOkSql(sql.unsafe(`AND es.created_at > NOW() - INTERVAL '7 days'`)),
    emailOkSql(null),
  ])
  const rate = (r: { total: string | number; ok: string | number } | undefined) => {
    const total = Number(r?.total ?? 0)
    return total > 0 ? Math.round((Number(r?.ok ?? 0) / total) * 100) : 100
  }

  return {
    emailsProcessed: Number(emailRes[0]?.c ?? 0),
    jobsScraped:     Number(jobRes[0]?.c ?? 0),
    sfPatches:       Number(sfRes[0]?.c ?? 0),
    totalRuns,
    completedRuns,
    successRate: rate(weekOk[0]),
    allTime: {
      emailsProcessed: Number(allTimeEmailRes[0]?.c ?? 0),
      jobsScraped:     Number(allTimeJobRes[0]?.c ?? 0),
      sfPatches:       Number(allTimeSfRes[0]?.c ?? 0),
      totalRuns:       allTimeTotalRuns,
      completedRuns:   allTimeCompletedRuns,
      successRate:     rate(allOk[0]),
    },
  }
}

export interface PipelineBacklog {
  /** Job updates received (email logged) but still not scraped, >20 min old. */
  orphanedCount: number
  /** Jobs linked to Salesforce whose details were never written, >20 min old. */
  unsyncedCount: number
  /** Age in minutes of the oldest stuck item across both sets (0 when clear). */
  oldestAgeMinutes: number
}

/**
 * Work the pipeline has accepted but not finished — the signal the July 2 incident
 * proved the header badge was blind to. A cleanly-finished run with a stuck backlog
 * is NOT "All Systems Operational": these queries mirror the Modal watchdog's
 * definitions (pipeline_watchdog.py) at a shorter 20-min threshold so the hub turns
 * amber/red before the 45-min alert email fires.
 */
export async function getPipelineBacklog(): Promise<PipelineBacklog> {
  const [orphanRes, unsyncedRes] = await Promise.all([
    sql<Array<{ c: string | number; oldest_min: string | number | null }>>`
      SELECT count(*) AS c,
             max(ROUND(EXTRACT(EPOCH FROM (NOW() - es.created_at)) / 60)) AS oldest_min
      FROM email_scrapes es
      WHERE es.created_at BETWEEN NOW() - INTERVAL '48 hours' AND NOW() - INTERVAL '20 minutes'
        AND COALESCE(es.view_job_link, '') <> ''
        AND COALESCE(es.job_post_id, '') <> ''
        AND NOT EXISTS (
          SELECT 1 FROM job_content jc
          WHERE jc.email_scrape_id = es.id
            AND (COALESCE(NULLIF(jc.title_line, ''), '') <> ''
                 OR COALESCE(NULLIF(jc.description_full_text, ''), '') <> ''
                 OR COALESCE(NULLIF(jc.job_title, ''), '') <> '')
        )
    `,
    sql<Array<{ c: string | number; oldest_min: string | number | null }>>`
      SELECT count(*) AS c,
             max(ROUND(EXTRACT(EPOCH FROM (NOW() - jc.created_at)) / 60)) AS oldest_min
      FROM job_content jc
      WHERE jc.id IN (SELECT MAX(id) FROM job_content GROUP BY job_id)
        AND COALESCE(NULLIF(jc.sf_job_id, ''), '') <> ''
        AND jc.created_at < NOW() - INTERVAL '20 minutes'
        AND jc.created_at > NOW() - INTERVAL '21 days'
        AND NOT EXISTS (
          SELECT 1 FROM job_event_log e
          WHERE e.job_id = jc.job_id
            AND e.event_type IN (
                  'sf_scrape_fields_patched', 'sf_scrape_fields_recovered',
                  'sf_scrape_fields_skip', 'sf_scrape_fields_error',
                  'sf_sync_skipped_no_mapping')
            AND e.created_at >= jc.created_at - INTERVAL '5 minutes'
        )
    `,
  ])

  const orphanedCount = Number(orphanRes[0]?.c ?? 0)
  const unsyncedCount = Number(unsyncedRes[0]?.c ?? 0)
  const oldestAgeMinutes = Math.max(
    Number(orphanRes[0]?.oldest_min ?? 0),
    Number(unsyncedRes[0]?.oldest_min ?? 0),
  )
  return { orphanedCount, unsyncedCount, oldestAgeMinutes }
}
