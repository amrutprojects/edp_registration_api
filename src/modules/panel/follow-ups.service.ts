import type { Request } from 'express';
import { one, pool, rows, transaction, type Db } from '../../db/pool';
import { AppError } from '../../http/errors';
import type { PanelUser } from '../../http/auth';
import { FOLLOW_UP_KIND } from '../../program/constants';
import { audit } from '../../services/audit';
import { actor, studentAccount } from './common';
import { CHOOSE_STATUS, type FollowUpBody } from './follow-ups.schemas';

/*
 * The calls made to a student at any stage: each is kept, the newest is the student's current follow-up status. The statuses
 * are the list Masters → Follow-up status; a follow-up keeps the choice's code.
 */

/*
 * The name of the status of follow-up `f`: of the choice with its code, a deleted one only when no other has it (its code
 * itself when no choice has it).
 */
export const followUpLabel = (f: string) => `coalesce((
    SELECT o.name_en FROM program_options o WHERE o.kind = '${FOLLOW_UP_KIND}' AND o.code = ${f}.status
    ORDER BY o.deleted_at NULLS FIRST LIMIT 1), ${f}.status)`;

export interface FollowUpRow {
  status: string;
  status_label: string;
  note: string | null;
  created_at: Date;
  by: string | null;
}
export const followUpDto = (f: FollowUpRow) => ({
  status: f.status,
  status_label: f.status_label,
  note: f.note,
  at: f.created_at,
  by: f.by,
});

/* Newest first. */
export async function followUps(accountId: string, db: Db = pool) {
  await studentAccount(accountId, db);
  const list = await rows<FollowUpRow>(
    `SELECT f.status, ${followUpLabel('f')} AS status_label, f.note, f.created_at, u.name AS by
     FROM follow_ups f LEFT JOIN panel_users u ON u.id = f.panel_user_id
     WHERE f.account_id = $1 ORDER BY f.seq DESC`,
    [accountId],
    db,
  );
  return list.map(followUpDto);
}

/* Records a follow-up with a status that is offered now (active in the list); answers the whole history. */
export async function addFollowUp(req: Request, user: PanelUser, accountId: string, body: FollowUpBody) {
  return transaction(async (db) => {
    await studentAccount(accountId, db);
    const offered = await one(
      `SELECT 1 FROM program_options WHERE kind = $1 AND code = $2 AND is_active AND deleted_at IS NULL`,
      [FOLLOW_UP_KIND, body.status],
      db,
    );
    if (!offered) throw AppError.validation([{ field: 'body.status', message: CHOOSE_STATUS }]);
    const saved = (await one<{ seq: number }>(
      `INSERT INTO follow_ups (account_id, status, note, panel_user_id) VALUES ($1, $2, $3, $4) RETURNING seq`,
      [accountId, body.status, body.note || null, user.id],
      db,
    ))!;
    /* Not the note: it may hold anything about a person. */
    await audit.inTx(db, req, {
      action: 'edp.follow_up.create',
      resource: 'student_account',
      resourceId: accountId,
      actor: actor(user),
      details: { followUp: saved.seq, status: body.status, hasNote: !!body.note },
    });
    return followUps(accountId, db);
  });
}
