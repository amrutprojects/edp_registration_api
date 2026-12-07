import { env } from '../../config/env';
import { one, rows, type Db } from '../../db/pool';
import { offset } from '../../lib/paging';
import { STAGES, type ApprovalFilter, type Stage } from '../../program/constants';
import { DOCUMENT_COUNTS } from '../../program/document-checks';
import { FILTER_COLUMNS, FILTER_JOINS, filterSql, type FilterRow } from '../../program/filters';
import { REVIEW_COLUMNS, REVIEW_CONDITION, REVIEW_JOINS, REVIEW_STATE_SQL, type ReviewRow } from '../../program/verification';
import { followUpLabel } from './follow-ups.service';
import type { StudentExportQuery, StudentListQuery } from './students.schemas';

/* The SQL of the student list and its counts, over student_accounts `a` and its application `p` (may be missing). */

const APPLICATION = `LEFT JOIN applications p ON p.account_id = a.id AND p.deleted_at IS NULL`;
const PEOPLE = `student_accounts a ${APPLICATION}`;

/* How far each student got: the first that is true. */
const STAGE = `CASE
  WHEN a.verified_at IS NULL THEN 'OTP_PENDING'
  WHEN p.status = 'SUBMITTED' THEN 'SUBMITTED'
  WHEN p.main_completed_at IS NOT NULL THEN 'MAIN_DONE'
  WHEN p.basic_completed_at IS NOT NULL THEN 'BASIC_DONE'
  ELSE 'VERIFIED' END`;

/* In a batch (over applications `p`): such a record cannot be moved to the Trash (a batch's students are fixed). */
export const IN_A_BATCH = `coalesce(p.batch_id IS NOT NULL, false)`;

/* A follow-up status is the one of the latest follow-up. */
const FOLLOW_UP = `(SELECT f.status FROM follow_ups f WHERE f.account_id = a.id ORDER BY f.seq DESC LIMIT 1)`;

const approvalSql = (filter: ApprovalFilter): string => ` AND ${REVIEW_CONDITION[filter]}`;

const isStage = (v: string): v is Stage => v in STAGES;

function conditions(q: StudentExportQuery, params: unknown[]): string {
  const add = (v: unknown) => `$${params.push(v)}`;
  let where = filterSql(q, params);
  const at = q.application_stage;
  if (at && isStage(at)) where += ` AND ${STAGE} = ${add(at)}`;
  else if (at) where += approvalSql(at);
  if (q.stage) where += ` AND ${STAGE} = ${add(q.stage)}`;
  if (q.approval) where += approvalSql(q.approval);
  if (q.follow_up === 'NONE') where += ` AND NOT EXISTS (SELECT 1 FROM follow_ups f WHERE f.account_id = a.id)`;
  else if (q.follow_up) where += ` AND ${FOLLOW_UP} = ${add(q.follow_up)}`;
  /* Days where the program is run: from the start of the first to the end of the last. */
  if (q.created_from || q.created_to) {
    const zone = add(env.APP_TIMEZONE);
    if (q.created_from) where += ` AND a.created_at >= (${add(q.created_from)}::date)::timestamp AT TIME ZONE ${zone}`;
    if (q.created_to) where += ` AND a.created_at < (${add(q.created_to)}::date + 1)::timestamp AT TIME ZONE ${zone}`;
  }
  return where;
}

/* The list's order: by name (A–Z or Z–A, then newest first), or by when the account was created. */
const orderOf = (q: StudentExportQuery) => {
  const direction = q.sortOrder === 'ASC' ? 'ASC' : 'DESC';
  return q.sortBy === 'name'
    ? `lower(a.full_name) ${direction}, a.created_at DESC, a.id`
    : `a.created_at ${direction}, a.id`;
};

export interface StudentRow extends ReviewRow, FilterRow {
  id: string;
  full_name: string;
  email: string;
  mobile: string;
  stage: Stage;
  created_at: Date;
  verified_at: Date | null;
  last_login_at: Date | null;
  status: 'DRAFT' | 'SUBMITTED' | null;
  basic_completed_at: Date | null;
  main_completed_at: Date | null;
  submitted_at: Date | null;
  centre_id: string | null;
  registration_number: string | null;
  last_activity_at: Date;
  uploaded: number;
  verified: number;
  follow_up_status: string | null;
  follow_up_label: string | null;
  follow_up_note: string | null;
  follow_up_at: Date | null;
  follow_up_by: string | null;
  /* Sent back to the candidate, not resubmitted yet (program/returns). */
  returned_at: Date | null;
  /* In a batch: the record cannot be deleted. */
  in_batch: boolean;
}

/*
 * One page of students, and how many there are. The page's accounts are chosen first; everything else is read for them alone,
 * so a page far down the list costs no more than the first.
 */
export async function findStudents(q: StudentListQuery, trash = false): Promise<{ items: StudentRow[]; total: number }> {
  const params: unknown[] = [];
  const where = conditions(q, params);
  const trashCondition = trash ? 'a.manage_deleted_at IS NOT NULL' : 'a.manage_deleted_at IS NULL';
  const order = orderOf(q);
  const pageParams = [...params];
  const limit = `LIMIT $${pageParams.push(q.limit)} OFFSET $${pageParams.push(offset(q))}`;
  const [count, items] = await Promise.all([
    one<{ total: number }>(`SELECT count(*)::int AS total FROM ${PEOPLE} WHERE a.deleted_at IS NULL AND ${trashCondition}${where}`, params),
    rows<StudentRow>(
      `WITH page AS MATERIALIZED (
         SELECT a.id FROM ${PEOPLE} WHERE a.deleted_at IS NULL AND ${trashCondition}${where} ORDER BY ${order} ${limit}
       )
       SELECT a.id, a.full_name, a.email, a.mobile, ${STAGE} AS stage, a.created_at, a.verified_at, a.last_login_at,
              p.status, p.basic_completed_at, p.main_completed_at, p.submitted_at, p.centre_id, p.registration_number,
              greatest(a.created_at, a.verified_at, a.last_login_at, p.student_active_at) AS last_activity_at,
              dc.uploaded, dc.verified,
              fu.status AS follow_up_status, fu.label AS follow_up_label, fu.note AS follow_up_note, fu.created_at AS follow_up_at,
              fu.by AS follow_up_by,
              ${FILTER_COLUMNS}, ${REVIEW_COLUMNS},
              (SELECT r.created_at FROM application_returns r WHERE r.application_id = p.id AND r.resubmitted_at IS NULL)
                AS returned_at,
              ${IN_A_BATCH} AS in_batch
       FROM page JOIN student_accounts a ON a.id = page.id ${APPLICATION}
       ${FILTER_JOINS}${REVIEW_JOINS}${DOCUMENT_COUNTS}
       LEFT JOIN LATERAL (
         SELECT f.status, ${followUpLabel('f')} AS label, f.note, f.created_at, u.name AS by
         FROM follow_ups f LEFT JOIN panel_users u ON u.id = f.panel_user_id
         WHERE f.account_id = a.id ORDER BY f.seq DESC LIMIT 1
       ) fu ON true
       ORDER BY ${order}`,
      pageParams,
    ),
  ]);
  return { items, total: count!.total };
}

export interface SummaryRow {
  stage: Stage;
  /* A code of Masters → Follow-up status, or NONE. */
  follow_up: string;
  /* null = not submitted. */
  approval: ApprovalFilter | null;
  n: number;
}

/* Every student, counted by stage, follow-up status and where a submitted form is, together. */
export const countStudents = () =>
  rows<SummaryRow>(
    `SELECT ${STAGE} AS stage, coalesce(fu.status, 'NONE') AS follow_up,
            CASE WHEN p.status = 'SUBMITTED' THEN ${REVIEW_STATE_SQL('p')} END AS approval,
            count(*)::int AS n
     FROM ${PEOPLE}
     LEFT JOIN (SELECT DISTINCT ON (account_id) account_id, status FROM follow_ups ORDER BY account_id, seq DESC) fu
       ON fu.account_id = a.id
     WHERE a.deleted_at IS NULL AND a.manage_deleted_at IS NULL GROUP BY 1, 2, 3`,
  );

/* A student as the export of the list has them: the account, the form as stored, where it is, and the latest follow-up. */
export interface ExportStudentRow extends ReviewRow {
  id: string;
  full_name: string;
  first_name: string;
  last_name: string;
  email: string;
  mobile: string;
  stage: Stage;
  created_at: Date;
  verified_at: Date | null;
  last_login_at: Date | null;
  /* null = the form is not started. */
  application_id: string | null;
  status: 'DRAFT' | 'SUBMITTED' | null;
  data: Record<string, unknown> | null;
  aadhaar_last4: string | null;
  basic_completed_at: Date | null;
  main_completed_at: Date | null;
  submitted_at: Date | null;
  registration_code: string | null;
  registration_number: string | null;
  documents_verified_at: Date | null;
  documents_verified_by_name: string | null;
  /* When the student's batch was made: its students are fixed then (they join it with it). */
  batch_created_at: Date | null;
  follow_up_status: string | null;
  follow_up_label: string | null;
  follow_up_note: string | null;
  follow_up_at: Date | null;
  follow_up_by: string | null;
}

/*
 * Every student the list's filters, search and follow-up filter find (every page; never the Trash), in the list's order: for
 * GET /manage/applicants.xlsx. The same conditions and order as findStudents, so the export is what the list shows.
 */
export function findAllStudents(q: StudentExportQuery, db: Db): Promise<ExportStudentRow[]> {
  const params: unknown[] = [];
  const where = conditions(q, params);
  return rows<ExportStudentRow>(
    `SELECT a.id, a.full_name, a.first_name, a.last_name, a.email, a.mobile, ${STAGE} AS stage, a.created_at, a.verified_at,
            a.last_login_at, p.id AS application_id, p.status, p.data, p.aadhaar_last4, p.basic_completed_at, p.main_completed_at,
            p.submitted_at, p.registration_code, p.registration_number, p.documents_verified_at,
            dvu.name AS documents_verified_by_name, ${REVIEW_COLUMNS}, bt.created_at AS batch_created_at,
            fu.status AS follow_up_status, fu.label AS follow_up_label, fu.note AS follow_up_note, fu.created_at AS follow_up_at,
            fu.by AS follow_up_by
     FROM ${PEOPLE}
     LEFT JOIN panel_users dvu ON dvu.id = p.documents_verified_by${REVIEW_JOINS}
     LEFT JOIN LATERAL (
       SELECT f.status, ${followUpLabel('f')} AS label, f.note, f.created_at, u.name AS by
       FROM follow_ups f LEFT JOIN panel_users u ON u.id = f.panel_user_id
       WHERE f.account_id = a.id ORDER BY f.seq DESC LIMIT 1
     ) fu ON true
     WHERE a.deleted_at IS NULL AND a.manage_deleted_at IS NULL${where}
     ORDER BY ${orderOf(q)}`,
    params,
    db,
  );
}
