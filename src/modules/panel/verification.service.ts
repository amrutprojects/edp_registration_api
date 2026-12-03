import type { Request } from 'express';
import type { PoolClient } from 'pg';
import { rows, transaction } from '../../db/pool';
import type { PanelUser } from '../../http/auth';
import { AppError } from '../../http/errors';
import {
  allVerified,
  DOCUMENT_COUNTS,
  documentChecks,
  notVerifiedMessage,
  syncDocumentsVerified,
  type DocumentCounts,
} from '../../program/document-checks';
import { OPEN_RETURN, openReturn, WITH_CANDIDATE } from '../../program/returns';
import { recordVerification } from '../../program/verification';
import { audit } from '../../services/audit';
import { actor, applicationOf, FINAL_VERIFIED, IN_BATCH, lockedApplication, NO_FILE, studentAccount } from './common';

/*
 * The program team's checks of a submitted form: each uploaded document, then the form's final verification. There is no
 * approval after it: a finally verified student waits for a batch, and the batch is where the form ends.
 */

/*
 * Gives the final verification to the submitted forms that are with the panel (not sent back to the candidate, not verified
 * already), once every uploaded document is verified. `waiting` = forms with a document still to verify (or none at all).
 */
async function verifyForms(
  db: PoolClient,
  user: PanelUser,
  accountIds: string[],
  reason: string | null,
): Promise<{ verified: string[]; waiting: DocumentCounts[] }> {
  /* Locked first, then counted: a document being replaced or checked meanwhile is counted as it ends up. */
  const locked = await rows<{ id: string }>(
    `SELECT p.id FROM applications p JOIN student_accounts a ON a.id = p.account_id AND a.deleted_at IS NULL
     WHERE p.account_id = ANY($1::uuid[]) AND p.deleted_at IS NULL AND p.status = 'SUBMITTED' AND p.final_verified_at IS NULL
       AND NOT ${OPEN_RETURN('p')}
     ORDER BY p.id FOR UPDATE OF p`,
    [accountIds],
    db,
  );
  const counted = await rows<DocumentCounts & { id: string }>(
    `SELECT p.id, dc.uploaded, dc.verified FROM applications p${DOCUMENT_COUNTS} WHERE p.id = ANY($1::uuid[])`,
    [locked.map((r) => r.id)],
    db,
  );
  const ready = counted.filter(allVerified).map((r) => r.id);
  const done = await rows<{ id: string }>(
    `UPDATE applications SET final_verified_at = now(), final_verified_by = $1 WHERE id = ANY($2::uuid[]) RETURNING id`,
    [user.id, ready],
    db,
  );
  for (const p of done) await recordVerification(db, { applicationId: p.id, action: 'VERIFY', reason, by: user });
  return { verified: done.map((r) => r.id), waiting: counted.filter((r) => !allVerified(r)) };
}

/* One form; says why it cannot be given its final verification (409). */
export async function finalVerify(req: Request, user: PanelUser, accountId: string, reason: string | null) {
  return transaction(async (db) => {
    await studentAccount(accountId, db);
    const { verified, waiting } = await verifyForms(db, user, [accountId], reason);
    if (waiting[0]) throw AppError.conflict(notVerifiedMessage(waiting[0]));
    if (!verified.length) {
      const p = await applicationOf(accountId, db);
      /* Sent back to the candidate (program/returns): with them until they resubmit it. */
      if (p && (await openReturn(db, p.id))) throw AppError.conflict(WITH_CANDIDATE, 'WITH_CANDIDATE');
      throw AppError.conflict(
        p?.final_verified_at ? 'This form already has its final verification.' : 'Only a submitted form can be verified.',
      );
    }
    await audit.inTx(db, req, {
      action: 'edp.application.final_verify',
      resource: 'student_account',
      resourceId: accountId,
      actor: actor(user),
      details: { applicationId: verified[0] },
    });
    return { verified: 1 };
  });
}

/*
 * The selected forms, each with the same note. One that cannot be verified (not submitted, a document still to verify,
 * verified already, with the candidate, unknown) is skipped.
 */
export async function finalVerifySelected(req: Request, user: PanelUser, accountIds: string[], reason: string | null) {
  return transaction(async (db) => {
    const { verified } = await verifyForms(db, user, accountIds, reason);
    if (verified.length)
      await audit.inTx(db, req, {
        action: 'edp.application.final_verify_selected',
        resource: 'application',
        resourceId: null,
        actor: actor(user),
        details: { count: verified.length, selected: accountIds.length, applicationIds: verified },
      });
    return { verified: verified.length, skipped: accountIds.length - verified.length };
  });
}

/* Takes a final verification back, with the reason, while the student is in no batch (a batch's students are fixed). */
export async function undoFinalVerify(req: Request, user: PanelUser, accountId: string, reason: string) {
  return transaction(async (db) => {
    await studentAccount(accountId, db);
    const p = await lockedApplication(accountId, db);
    if (!p?.final_verified_at) throw AppError.conflict('This form has no final verification to take back.');
    if (p.batch_id) throw AppError.conflict(IN_BATCH);
    await db.query(`UPDATE applications SET final_verified_at = NULL, final_verified_by = NULL WHERE id = $1`, [p.id]);
    await recordVerification(db, { applicationId: p.id, action: 'UNVERIFY', reason, by: user });
    await audit.inTx(db, req, {
      action: 'edp.application.final_verify_undo',
      resource: 'student_account',
      resourceId: accountId,
      actor: actor(user),
      details: { applicationId: p.id },
    });
    return { verified: 0 };
  });
}

/*
 * Marks one uploaded document of a submitted form as verified, or takes the mark back; the form's own mark follows. Verifying
 * it again keeps who verified it first, and when. Not once the form has its final verification.
 */
export async function verifyDocument(req: Request, user: PanelUser, accountId: string, code: string, verified: boolean) {
  return transaction(async (db) => {
    await studentAccount(accountId, db);
    const p = await lockedApplication(accountId, db);
    if (p?.status !== 'SUBMITTED') throw AppError.conflict("Only a submitted form's documents can be verified.");
    if (p.final_verified_at) throw AppError.conflict(FINAL_VERIFIED);
    const file = await rows(`SELECT 1 FROM application_files WHERE application_id = $1 AND document_code = $2`, [p.id, code], db);
    if (!file.length) throw AppError.notFound(NO_FILE);
    const { rowCount } = verified
      ? await db.query(
          `INSERT INTO document_checks (application_id, document_code, verified_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
          [p.id, code, user.id],
        )
      : await db.query(`DELETE FROM document_checks WHERE application_id = $1 AND document_code = $2`, [p.id, code]);
    const documents = await syncDocumentsVerified(db, p.id, user.id);
    if (rowCount)
      await audit.inTx(db, req, {
        action: verified ? 'edp.document.verify' : 'edp.document.unverify',
        resource: 'student_account',
        resourceId: accountId,
        actor: actor(user),
        details: { applicationId: p.id, document: code },
      });
    return { ...(await documentChecks(p.id, db))(code), documents };
  });
}
