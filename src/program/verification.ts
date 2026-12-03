import { pool, rows, type Db } from '../db/pool';
import { REVIEW_STATES, type ReviewState, type VerificationAction } from './constants';
import { OPEN_RETURN } from './returns';

/*
 * Where a submitted form is in the panel (program/constants REVIEW_STATES): awaiting verification, sent back to the
 * candidate, finally verified (waiting for a batch) or in a batch. There is no approval by officers in this program: the
 * final verification is the program team's own, and a batch is where a form ends.
 */

/* The state of a submitted form `p`, as SQL (over applications `p`). */
export const REVIEW_STATE_SQL = (alias = 'p') => `CASE
  WHEN ${alias}.batch_id IS NOT NULL THEN 'IN_BATCH'
  WHEN ${alias}.final_verified_at IS NOT NULL THEN 'FINAL_VERIFIED'
  WHEN ${OPEN_RETURN(alias)} THEN 'WITH_CANDIDATE'
  ELSE 'AWAITING' END`;

/* The conditions of each state (over applications `p`, of a submitted form). */
export const REVIEW_CONDITION: Record<ReviewState, string> = {
  AWAITING: `p.status = 'SUBMITTED' AND p.final_verified_at IS NULL AND NOT ${OPEN_RETURN('p')}`,
  WITH_CANDIDATE: `p.status = 'SUBMITTED' AND p.final_verified_at IS NULL AND ${OPEN_RETURN('p')}`,
  FINAL_VERIFIED: `p.status = 'SUBMITTED' AND p.final_verified_at IS NOT NULL AND p.batch_id IS NULL`,
  IN_BATCH: `p.status = 'SUBMITTED' AND p.batch_id IS NOT NULL`,
};

/*
 * A submitted form's state as the lists show it: the final verification (who, when), the latest verification event (with
 * the reason of one taken back) and its batch. Over applications `p`.
 */
export const REVIEW_JOINS = `
  LEFT JOIN panel_users fvu ON fvu.id = p.final_verified_by
  LEFT JOIN batches bt ON bt.id = p.batch_id AND bt.deleted_at IS NULL
  LEFT JOIN LATERAL (
    SELECT e.action, e.reason, e.created_at, coalesce(e.actor_name, eu.name) AS by_name
    FROM verification_events e LEFT JOIN panel_users eu ON eu.id = e.panel_user_id
    WHERE e.application_id = p.id ORDER BY e.seq DESC LIMIT 1
  ) ev ON true`;

export const REVIEW_COLUMNS = `${REVIEW_STATE_SQL('p')} AS review_state, p.final_verified_at, fvu.name AS final_verified_by_name,
  ev.action AS last_action, ev.reason AS last_reason, ev.created_at AS last_at, ev.by_name AS last_by,
  bt.id AS batch_id, bt.name AS batch_name, bt.code AS batch_code`;

export interface ReviewRow {
  review_state: ReviewState;
  final_verified_at: Date | null;
  final_verified_by_name: string | null;
  last_action: VerificationAction | null;
  last_reason: string | null;
  last_at: Date | null;
  last_by: string | null;
  batch_id: string | null;
  batch_name: string | null;
  batch_code: string | null;
}

export const reviewDto = (r: ReviewRow) => ({
  stage: r.review_state,
  stage_label: REVIEW_STATES[r.review_state],
  /* The final verification: null = not given (or taken back). */
  final_verified: !!r.final_verified_at,
  final_verified_at: r.final_verified_at,
  final_verified_by: r.final_verified_by_name,
  /* The latest final verification or its taking back (with the reason given). */
  last_event: r.last_action ? { action: r.last_action, reason: r.last_reason, by: r.last_by, at: r.last_at } : null,
  batch: r.batch_id ? { id: r.batch_id, name: r.batch_name, code: r.batch_code } : null,
});

/* Every final verification of one application and every one taken back, newest first. */
export async function verificationHistory(applicationId: string, db: Db = pool) {
  return rows<{ action: VerificationAction; reason: string | null; by: string | null; at: Date }>(
    `SELECT e.action, e.reason, coalesce(e.actor_name, u.name) AS by, e.created_at AS at
     FROM verification_events e LEFT JOIN panel_users u ON u.id = e.panel_user_id
     WHERE e.application_id = $1 ORDER BY e.seq DESC`,
    [applicationId],
    db,
  );
}

/* Records a final verification or its taking back (inside the transaction that makes it). */
export async function recordVerification(
  db: Db,
  e: { applicationId: string; action: VerificationAction; reason?: string | null; by: { id: string; name: string } },
): Promise<void> {
  await db.query(
    `INSERT INTO verification_events (application_id, action, reason, panel_user_id, actor_name) VALUES ($1, $2, $3, $4, $5)`,
    [e.applicationId, e.action, e.reason ?? null, e.by.id, e.by.name],
  );
}

/* How many students each batch has. */
export async function batchCounts(ids: string[], db: Db = pool): Promise<Map<string, number>> {
  const out = new Map<string, number>(ids.map((id) => [id, 0]));
  if (!ids.length) return out;
  const counts = await rows<{ batch_id: string; n: number }>(
    `SELECT p.batch_id, count(*)::int AS n FROM applications p
     WHERE p.batch_id = ANY($1::uuid[]) AND p.deleted_at IS NULL GROUP BY 1`,
    [ids],
    db,
  );
  for (const r of counts) out.set(r.batch_id, r.n);
  return out;
}
