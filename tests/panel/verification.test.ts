import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { one, pool } from '../../src/db/pool';
import { FINAL_VERIFIED } from '../../src/modules/panel/common';
import { closeDatabase, resetDatabase } from '../helpers/db';
import {
  activeDocuments,
  addFile,
  FILES,
  makeAccount,
  makeApplication,
  makeBatch,
  makeCentre,
  makePanelUser,
  request,
  type TestPanelUser,
} from '../helpers/factory';
import { applicationRow, audits, detailsOf, eventsOf, get, post, put, UNKNOWN_ID } from './helpers';

/*
 * The program team's checks of a submitted form: each uploaded document, then the form's final verification (which can be
 * taken back, with a reason, while the student is in no batch). There is no approval by officers after it.
 */
let admin: TestPanelUser;
let centre: string;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN', { name: 'Program Verifier' });
  centre = await makeCentre();
});
afterAll(closeDatabase);

const NOTE = 'Every document checked against the originals';
const finalVerify = (id: string, token = admin.token, body: object = {}) => post(`/manage/applicants/${id}/final-verify`, token, body);
const finalVerifySelected = (ids: unknown, token = admin.token, reason?: unknown) =>
  post('/manage/applicants/final-verify-selected', token, (reason === undefined ? { ids } : { ids, reason }) as object);
const undo = (id: string, reason: unknown = 'Photo does not match the Aadhaar card', token = admin.token) =>
  post(`/manage/applicants/${id}/final-verify/undo`, token, { reason } as object);
const verify = (id: string, code: string, verified: unknown = true, token = admin.token) =>
  post(`/manage/applicants/${id}/documents/${code}/verify`, token, { verified } as object);
interface Listed {
  can_verify: boolean;
  can_unverify: boolean;
  can_batch: boolean;
  can_delete: boolean;
  documents_verified: boolean;
  final_verified: boolean;
  documents: { uploaded: number; verified: number };
  approval: {
    stage: string;
    stage_label: string;
    final_verified: boolean;
    final_verified_at: string | null;
    final_verified_by: string | null;
    last_event: { action: string; reason: string | null; by: string; at: string } | null;
    batch: { id: string; name: string; code: string } | null;
  } | null;
}
const listed = async (id: string) =>
  ((await get('/manage/applicants?limit=100', admin.token)).body.data as ({ id: string } & Listed)[]).find((r) => r.id === id)!;
const historyOf = async (id: string) => (await get(`/manage/applicants/${id}`, admin.token)).body.data.history;

describe('the check of each document', () => {
  it('a form can be final verified only when every uploaded document is verified', async () => {
    const s = await makeApplication('SUBMITTED', { centre });
    const id = s.student.id;
    const codes = await activeDocuments();
    const n = codes.length;
    expect(await listed(id)).toMatchObject({
      documents: { uploaded: n, verified: 0 },
      can_verify: false,
      can_unverify: false,
      documents_verified: false,
    });
    const none = await finalVerify(id);
    expect(none.status).toBe(409);
    expect(none.body).toMatchObject({
      message: `Verify every document first (0 of ${n} verified).`,
      error: { code: 'CONFLICT' },
    });

    for (const [i, code] of codes.slice(0, n - 1).entries()) {
      const res = await verify(id, code);
      expect(res.status).toBe(200);
      expect(res.body.message).toBe('Document marked as verified');
      expect(res.body.data).toEqual({
        verified: true,
        at: expect.any(String),
        by: 'Program Verifier',
        documents: { uploaded: n, verified: i + 1 },
      });
    }
    expect((await finalVerify(id)).body.message).toBe(`Verify every document first (${n - 1} of ${n} verified).`);
    expect((await finalVerifySelected([id])).body.data).toEqual({ verified: 0, skipped: 1 });

    /* The last one marks the form; any case of the code will do. */
    expect((await verify(id, codes[n - 1]!.toLowerCase())).body.data.documents).toEqual({ uploaded: n, verified: n });
    expect(await listed(id)).toMatchObject({ documents: { verified: n }, can_verify: true, documents_verified: true });
    expect(await applicationRow(id)).toMatchObject({ documents_verified_at: expect.any(Date), documents_verified_by: admin.id });

    /* Taken back: the form's mark goes too. */
    const undone = await verify(id, 'PHOTO', false);
    expect(undone.body.message).toBe('Document marked as not verified');
    expect(undone.body.data).toEqual({ verified: false, at: null, by: null, documents: { uploaded: n, verified: n - 1 } });
    expect(await applicationRow(id)).toMatchObject({ documents_verified_at: null, documents_verified_by: null });
    expect((await finalVerify(id)).status).toBe(409);
    expect((await verify(id, 'PHOTO')).status).toBe(200);
    expect((await finalVerify(id)).status).toBe(200);
    expect((await listed(id)).approval!.stage).toBe('FINAL_VERIFIED');
  });

  it('keeps who verified first when it is verified again, and records only real changes', async () => {
    const s = await makeApplication('SUBMITTED', { centre });
    const first = (await verify(s.student.id, 'PHOTO')).body.data;
    const second = await makePanelUser('ADMIN', { name: 'Second Verifier' });
    expect((await verify(s.student.id, 'PHOTO', true, second.token)).body.data).toEqual(first);
    await verify(s.student.id, 'PHOTO', false, second.token);
    await verify(s.student.id, 'PHOTO', false, second.token);
    expect((await verify(s.student.id, 'PHOTO', true, second.token)).body.data.by).toBe('Second Verifier');
    const log = [...(await audits('edp.document.verify')), ...(await audits('edp.document.unverify'))];
    expect(log.map((a) => [a.action, a.actor_id])).toEqual([
      ['edp.document.verify', admin.id],
      ['edp.document.verify', second.id],
      ['edp.document.unverify', second.id],
    ]);
    expect(log[0]).toMatchObject({
      resource: 'student_account',
      resource_id: s.student.id,
      actor_kind: 'PANEL',
      details: { applicationId: s.applicationId, document: 'PHOTO' },
      request_id: expect.any(String),
    });
  });

  it('is possible from the submission until the final verification, and refused after it', async () => {
    for (const state of ['SUBMITTED', 'VERIFIED_DOCS'] as const) {
      const s = await makeApplication(state, { centre, by: admin });
      expect([state, (await verify(s.student.id, 'PHOTO', state === 'SUBMITTED')).status]).toEqual([state, 200]);
    }
    const batch = await makeBatch({ centre, by: admin });
    for (const state of ['FINAL_VERIFIED', 'IN_BATCH'] as const) {
      const s = await makeApplication(state, { centre, by: admin, batch });
      for (const verified of [false, true]) {
        const refused = await verify(s.student.id, 'PHOTO', verified);
        expect([state, refused.status, refused.body.message]).toEqual([state, 409, FINAL_VERIFIED]);
      }
    }
    const draft = await makeApplication('MAIN_DONE', { centre });
    await addFile(draft.applicationId, 'PHOTO');
    for (const id of [draft.student.id, (await makeAccount()).id]) {
      const res = await verify(id, 'PHOTO');
      expect(res.status).toBe(409);
      expect(res.body.message).toBe("Only a submitted form's documents can be verified.");
    }
  });

  it('answers 404 for an unknown student or a document without a file, and 422 for a wrong body', async () => {
    const s = await makeApplication('SUBMITTED', { centre });
    for (const id of [UNKNOWN_ID, 'abc']) {
      const res = await verify(id, 'PHOTO');
      expect([res.status, res.body.message]).toEqual([404, 'Student not found']);
    }
    for (const code of ['APPLICANT_VIDEO', 'FITNESS', 'not%20a%20code', '%00', 'x'.repeat(41)]) {
      const res = await verify(s.student.id, code);
      expect([code, res.status, res.body.message]).toEqual([code, 404, 'No file has been uploaded for this document']);
    }
    expect(detailsOf(await verify(s.student.id, 'PHOTO', 'yes'))).toEqual([
      { field: 'body.verified', message: 'verified must be true or false' },
    ]);
    expect(detailsOf(await post(`/manage/applicants/${s.student.id}/documents/PHOTO/verify`, admin.token, {}))).toEqual([
      { field: 'body.verified', message: 'verified is required' },
    ]);
  });

  it('counts a document that is no longer asked for, as long as it has a file', async () => {
    const s = await makeApplication('VERIFIED_DOCS', { centre, by: admin });
    await pool.query(`UPDATE program_documents SET is_active = false WHERE code = 'DOMICILE'`);
    const n = (await activeDocuments()).length + 1;
    expect((await verify(s.student.id, 'DOMICILE', false)).body.data.documents).toEqual({ uploaded: n, verified: n - 1 });
    expect((await finalVerify(s.student.id)).status).toBe(409);
    expect((await verify(s.student.id, 'DOMICILE')).status).toBe(200);
    expect((await finalVerify(s.student.id)).status).toBe(200);
  });

  it('a document added to a form with every other one verified must be verified too', async () => {
    const s = await makeApplication('VERIFIED_DOCS', { centre, by: admin });
    await addFile(s.applicationId, 'APPLICANT_VIDEO', FILES.mp4, 'video.mp4');
    const n = (await activeDocuments()).length + 1;
    expect((await finalVerify(s.student.id)).body.message).toBe(`Verify every document first (${n - 1} of ${n} verified).`);
    expect((await verify(s.student.id, 'APPLICANT_VIDEO')).status).toBe(200);
    expect((await finalVerify(s.student.id)).status).toBe(200);
  });
});

describe('the final verification of one form', () => {
  it('marks it as waiting for a batch, keeps it in the history and audits it', async () => {
    const s = await makeApplication('VERIFIED_DOCS', { centre, by: admin });
    const res = await finalVerify(s.student.id, admin.token, { reason: NOTE });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ message: 'Final verification done', data: { verified: 1 } });
    expect(await applicationRow(s.student.id)).toMatchObject({
      batch_id: null,
      final_verified_at: expect.any(Date),
      final_verified_by: admin.id,
    });
    expect(await eventsOf(s.student.id)).toEqual([{ action: 'VERIFY', reason: NOTE, panel_user_id: admin.id }]);
    const [event] = await audits('edp.application.final_verify');
    expect(event).toMatchObject({
      resource: 'student_account',
      resource_id: s.student.id,
      actor_kind: 'PANEL',
      actor_id: admin.id,
      details: { applicationId: s.applicationId },
    });
    /* The note is free text: kept in the history, not in the audit. */
    expect(JSON.stringify(event)).not.toContain(NOTE);
    expect(await historyOf(s.student.id)).toEqual([{ action: 'VERIFY', reason: NOTE, by: 'Program Verifier', at: expect.any(String) }]);
    expect(await listed(s.student.id)).toMatchObject({
      can_verify: false,
      can_unverify: true,
      can_batch: true,
      can_delete: true,
      final_verified: true,
      approval: {
        stage: 'FINAL_VERIFIED',
        stage_label: 'Final verified: waiting for a batch',
        final_verified: true,
        final_verified_at: expect.any(String),
        final_verified_by: 'Program Verifier',
        last_event: { action: 'VERIFY', reason: NOTE, by: 'Program Verifier', at: expect.any(String) },
        batch: null,
      },
    });
    /* The candidate reads it as Verified. */
    expect((await request('get', '/application', s.student.token)).body.data.registration.status).toBe('VERIFIED');
  });

  it('needs no note; one given must be 3 to 500 characters, kept trimmed in the history', async () => {
    const s = await makeApplication('VERIFIED_DOCS', { centre, by: admin });
    const id = s.student.id;
    const refused = async (reason: unknown) => {
      const res = await finalVerify(id, admin.token, { reason });
      expect(res.status).toBe(422);
      return detailsOf(res);
    };
    expect(await refused('  ok  ')).toEqual([{ field: 'body.reason', message: 'Note must be at least 3 characters' }]);
    expect(await refused('x'.repeat(501))).toEqual([{ field: 'body.reason', message: 'Note must be at most 500 characters' }]);
    expect(await refused(42)).toEqual([{ field: 'body.reason', message: 'Note must be text' }]);
    expect(await refused('bad\u0000text')).toEqual([{ field: 'body.reason', message: 'Note contains characters that cannot be saved' }]);
    expect(detailsOf(await finalVerify(id, admin.token, { note: NOTE }))).toEqual([{ field: 'body.note', message: 'Unknown field' }]);
    /* Nothing was verified by a refused call. */
    expect(await eventsOf(id)).toEqual([]);

    expect((await finalVerify(id)).status).toBe(200);
    expect(await historyOf(id)).toEqual([expect.objectContaining({ action: 'VERIFY', reason: null })]);

    const other = await makeApplication('VERIFIED_DOCS', { centre, by: admin });
    expect((await finalVerify(other.student.id, admin.token, { reason: `  ${'y'.repeat(500)}  ` })).status).toBe(200);
    expect(await historyOf(other.student.id)).toEqual([expect.objectContaining({ action: 'VERIFY', reason: 'y'.repeat(500) })]);
  });

  it('is refused with the reason', async () => {
    const batch = await makeBatch({ centre, by: admin });
    const reasonOf = async (id: string) => {
      const res = await finalVerify(id);
      return [res.status, res.body.message];
    };
    for (const state of ['DRAFT', 'BASIC_DONE', 'MAIN_DONE'] as const)
      expect(await reasonOf((await makeApplication(state, { centre })).student.id)).toEqual([
        409,
        'Only a submitted form can be verified.',
      ]);
    expect(await reasonOf((await makeAccount()).id)).toEqual([409, 'Only a submitted form can be verified.']);
    for (const state of ['FINAL_VERIFIED', 'IN_BATCH'] as const)
      expect(await reasonOf((await makeApplication(state, { centre, by: admin, batch })).student.id)).toEqual([
        409,
        'This form already has its final verification.',
      ]);
    const bare = await makeApplication('SUBMITTED', { centre });
    await pool.query(`DELETE FROM application_files WHERE application_id = $1`, [bare.applicationId]);
    expect(await reasonOf(bare.student.id)).toEqual([409, 'No document has been uploaded for this form, so it cannot be verified.']);
    expect(await reasonOf(UNKNOWN_ID)).toEqual([404, 'Student not found']);
    expect(await reasonOf('abc')).toEqual([404, 'Student not found']);
    const deleted = await makeApplication('VERIFIED_DOCS', { centre, by: admin });
    await pool.query(`UPDATE student_accounts SET deleted_at = now() WHERE id = $1`, [deleted.student.id]);
    expect(await reasonOf(deleted.student.id)).toEqual([404, 'Student not found']);
    expect(await audits('edp.application.final_verify')).toEqual([]);
  });

  it('is refused while the form is with the candidate to correct', async () => {
    const s = await makeApplication('VERIFIED_DOCS', { centre, by: admin });
    await pool.query(
      `INSERT INTO application_returns (application_id, reason, panel_user_id, actor_name, email_status)
       VALUES ($1, 'Marks card is not clear', $2, $3, 'SENT')`,
      [s.applicationId, admin.id, admin.name],
    );
    expect(await listed(s.student.id)).toMatchObject({ can_verify: false, approval: { stage: 'WITH_CANDIDATE' } });
    const res = await finalVerify(s.student.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('WITH_CANDIDATE');
    expect((await finalVerifySelected([s.student.id])).body.data).toEqual({ verified: 0, skipped: 1 });
    expect(await eventsOf(s.student.id)).toEqual([]);
    /* Resubmitted: with the program team again. */
    await pool.query(`UPDATE application_returns SET resubmitted_at = now() WHERE application_id = $1`, [s.applicationId]);
    expect((await listed(s.student.id)).can_verify).toBe(true);
    expect((await finalVerify(s.student.id)).status).toBe(200);
  });

  it('happens once, however often it is asked for at the same moment', async () => {
    const s = await makeApplication('VERIFIED_DOCS', { centre, by: admin });
    const all = await Promise.all([
      finalVerify(s.student.id),
      finalVerify(s.student.id),
      finalVerifySelected([s.student.id]),
      finalVerify(s.student.id),
    ]);
    expect(all.filter((r) => r.status === 200 && r.body.data.verified === 1)).toHaveLength(1);
    expect(
      all.filter((r) => r.status === 409).every((r) => r.body.message === 'This form already has its final verification.'),
    ).toBe(true);
    expect(await eventsOf(s.student.id)).toHaveLength(1);
  });

  it('never verifies a form whose document is taken back at the same moment', async () => {
    for (let round = 0; round < 5; round++) {
      const s = await makeApplication('VERIFIED_DOCS', { centre, by: admin });
      const [verified, undone] = await Promise.all([finalVerify(s.student.id), verify(s.student.id, 'PHOTO', false)]);
      const events = await eventsOf(s.student.id);
      if (verified.status === 200) {
        /* The final verification came first: the document stays verified. */
        expect([undone.status, undone.body.message]).toEqual([409, FINAL_VERIFIED]);
        expect(events).toHaveLength(1);
      } else {
        expect(undone.status).toBe(200);
        expect(verified.body.message).toMatch(/^Verify every document first \(\d+ of \d+ verified\)\.$/);
        expect(events).toHaveLength(0);
        expect((await applicationRow(s.student.id)).final_verified_at).toBe(null);
      }
    }
  });
});

describe('the final verification of the selected forms', () => {
  it('verifies what can be verified and skips the rest', async () => {
    const batch = await makeBatch({ centre, by: admin });
    const o = { centre, by: admin, batch };
    const a = await makeApplication('VERIFIED_DOCS', o);
    const b = await makeApplication('VERIFIED_DOCS', o);
    const unverified = await makeApplication('SUBMITTED', o);
    const draft = await makeApplication('MAIN_DONE', o);
    const done = await makeApplication('FINAL_VERIFIED', o);
    const inBatch = await makeApplication('IN_BATCH', o);
    const res = await finalVerifySelected(
      [...[a, b, unverified, draft, done, inBatch].map((x) => x.student.id), UNKNOWN_ID],
      admin.token,
      NOTE,
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ message: '2 form(s) final verified', data: { verified: 2, skipped: 5 } });
    for (const x of [a, b]) expect((await applicationRow(x.student.id)).final_verified_by).toBe(admin.id);
    for (const x of [unverified, draft]) expect((await applicationRow(x.student.id)).final_verified_at).toBe(null);
    /* Verified before: still the one event. */
    expect(await eventsOf(done.student.id)).toHaveLength(1);
    const [event] = await audits('edp.application.final_verify_selected');
    expect(event).toMatchObject({
      resource: 'application',
      resource_id: null,
      actor_id: admin.id,
      details: { count: 2, selected: 7, applicationIds: expect.arrayContaining([a.applicationId, b.applicationId]) },
    });
    /* The note is free text: kept in the history, not in the audit. */
    expect(JSON.stringify(event)).not.toContain(NOTE);
    /* Each form verified keeps the one note in its own history. */
    for (const x of [a, b])
      expect(await historyOf(x.student.id)).toEqual([{ action: 'VERIFY', reason: NOTE, by: 'Program Verifier', at: expect.any(String) }]);

    const again = await finalVerifySelected([a.student.id]);
    expect(again.body).toMatchObject({
      message: 'None of the selected forms was waiting for verification',
      data: { verified: 0, skipped: 1 },
    });
    expect(await audits('edp.application.final_verify_selected')).toHaveLength(1);
  });

  it('checks the selection and the note', async () => {
    const id = UNKNOWN_ID;
    expect(detailsOf(await finalVerifySelected([]))).toEqual([{ field: 'body.ids', message: 'Select at least one student' }]);
    expect(detailsOf(await post('/manage/applicants/final-verify-selected', admin.token, {}))).toEqual([
      { field: 'body.ids', message: 'Select at least one student' },
    ]);
    expect(detailsOf(await finalVerifySelected('all'))).toEqual([{ field: 'body.ids', message: 'ids must be a list' }]);
    expect(detailsOf(await finalVerifySelected([id, id.toUpperCase()]))).toEqual([
      { field: 'body.ids', message: 'Each student may be selected only once' },
    ]);
    expect(detailsOf(await finalVerifySelected(['abc']))).toEqual([{ field: 'body.ids.0', message: 'Student is not valid' }]);
    expect(detailsOf(await finalVerifySelected([id], admin.token, 'no'))).toEqual([
      { field: 'body.reason', message: 'Note must be at least 3 characters' },
    ]);
    /* No note is needed (unknown here: skipped). */
    expect((await finalVerifySelected([id])).body.data).toEqual({ verified: 0, skipped: 1 });
    const many = Array.from({ length: 501 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    expect(detailsOf(await finalVerifySelected(many))).toEqual([{ field: 'body.ids', message: 'At most 500 students at a time' }]);
    expect((await finalVerifySelected(many.slice(0, 500))).body.data).toEqual({ verified: 0, skipped: 500 });
  });

  it('gives each form one event when two selections overlap', async () => {
    const students = await Promise.all([1, 2, 3, 4].map(() => makeApplication('VERIFIED_DOCS', { centre, by: admin })));
    const ids = students.map((s) => s.student.id);
    const both = await Promise.all([finalVerifySelected(ids), finalVerifySelected([...ids].reverse())]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(both.reduce((n, r) => n + r.body.data.verified, 0)).toBe(4);
    for (const id of ids) expect(await eventsOf(id)).toHaveLength(1);
  });
});

describe('taking the final verification back', () => {
  it('needs a reason, and leaves the form awaiting verification again with its documents verified', async () => {
    const s = await makeApplication('FINAL_VERIFIED', { centre, by: admin });
    const id = s.student.id;
    expect(detailsOf(await post(`/manage/applicants/${id}/final-verify/undo`, admin.token, {}))).toEqual([
      { field: 'body.reason', message: 'Reason is required' },
    ]);
    for (const [reason, message] of [
      ['no', 'Reason must be at least 3 characters'],
      ['x'.repeat(501), 'Reason must be at most 500 characters'],
      [7, 'Reason must be text'],
    ] as const)
      expect(detailsOf(await undo(id, reason))).toEqual([{ field: 'body.reason', message }]);
    expect((await applicationRow(id)).final_verified_at).not.toBe(null);

    const second = await makePanelUser('ADMIN', { name: 'Second Verifier' });
    const res = await undo(id, '  Photo does not match the Aadhaar card  ', second.token);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ message: 'Final verification taken back', data: { verified: 0 } });
    expect(await applicationRow(id)).toMatchObject({
      final_verified_at: null,
      final_verified_by: null,
      documents_verified_at: expect.any(Date),
    });
    expect(await eventsOf(id)).toEqual([
      { action: 'VERIFY', reason: 'Every document checked', panel_user_id: admin.id },
      { action: 'UNVERIFY', reason: 'Photo does not match the Aadhaar card', panel_user_id: second.id },
    ]);
    /* The history, newest first. */
    expect((await historyOf(id)).map((e: { action: string; by: string }) => [e.action, e.by])).toEqual([
      ['UNVERIFY', 'Second Verifier'],
      ['VERIFY', 'Program Verifier'],
    ]);
    const [event] = await audits('edp.application.final_verify_undo');
    expect(event).toMatchObject({
      resource: 'student_account',
      resource_id: id,
      actor_id: second.id,
      details: { applicationId: s.applicationId },
    });
    expect(JSON.stringify(event)).not.toContain('Aadhaar card');
    expect(await listed(id)).toMatchObject({
      can_verify: true,
      can_unverify: false,
      can_batch: false,
      final_verified: false,
      approval: {
        stage: 'AWAITING',
        stage_label: 'Submitted: awaiting verification',
        final_verified: false,
        final_verified_at: null,
        final_verified_by: null,
        last_event: { action: 'UNVERIFY', reason: 'Photo does not match the Aadhaar card', by: 'Second Verifier' },
      },
    });
    expect((await request('get', '/application', s.student.token)).body.data.registration.status).toBe('SUBMITTED');

    /* Its documents and its form can be changed again, and it can be verified again. */
    expect((await verify(id, 'PHOTO', false)).status).toBe(200);
    expect((await put(`/manage/applicants/${id}/form`, admin.token, { data: { father_name: 'Suresh Testkar' } })).status).toBe(200);
    expect((await verify(id, 'PHOTO')).status).toBe(200);
    expect((await finalVerify(id)).status).toBe(200);
    expect((await eventsOf(id)).map((e) => e.action)).toEqual(['VERIFY', 'UNVERIFY', 'VERIFY']);
  });

  it('is refused without a final verification, and while the student is in a batch', async () => {
    const batch = await makeBatch({ centre, by: admin });
    for (const state of ['SUBMITTED', 'VERIFIED_DOCS', 'MAIN_DONE'] as const) {
      const s = await makeApplication(state, { centre, by: admin });
      const res = await undo(s.student.id);
      expect([state, res.status, res.body.message]).toEqual([state, 409, 'This form has no final verification to take back.']);
    }
    const inBatch = await makeApplication('IN_BATCH', { centre, by: admin, batch });
    const res = await undo(inBatch.student.id);
    expect([res.status, res.body.message]).toEqual([409, 'This student is in a batch: the students of a batch are fixed.']);
    expect((await listed(inBatch.student.id)).can_unverify).toBe(false);
    expect((await applicationRow(inBatch.student.id)).final_verified_at).not.toBe(null);
    for (const id of [UNKNOWN_ID, 'abc']) expect((await undo(id)).status).toBe(404);
    expect(await audits('edp.application.final_verify_undo')).toEqual([]);
    expect(await one(`SELECT 1 FROM verification_events WHERE action = 'UNVERIFY'`)).toBe(null);
  });
});

describe('a form with its final verification', () => {
  it('can no longer be changed by the panel', async () => {
    const s = await makeApplication('FINAL_VERIFIED', { centre, by: admin });
    const edit = await put(`/manage/applicants/${s.student.id}/form`, admin.token, { data: { father_name: 'Suresh Testkar' } });
    expect([edit.status, edit.body.message]).toEqual([409, FINAL_VERIFIED]);
    expect((await get(`/manage/applicants/${s.student.id}`, admin.token)).body.data.can_edit).toBe(false);
  });

  it('keeps the history of verifications as it was written', async () => {
    const s = await makeApplication('FINAL_VERIFIED', { centre, by: admin });
    await expect(pool.query(`DELETE FROM verification_events WHERE application_id = $1`, [s.applicationId])).rejects.toThrow(
      /append-only/,
    );
    await expect(pool.query(`UPDATE verification_events SET reason = 'x'`)).rejects.toThrow(/append-only/);
  });
});

describe('access', () => {
  it('a viewer reads but cannot verify; without a session nothing is answered', async () => {
    const viewer = await makePanelUser('VIEWER');
    const s = await makeApplication('VERIFIED_DOCS', { centre, by: admin });
    const id = s.student.id;
    const calls = (token?: string) => [
      verify(id, 'PHOTO', false, token),
      finalVerify(id, token),
      finalVerifySelected([id], token),
      undo(id, 'Wrong photo', token),
    ];
    for (const res of await Promise.all(calls(viewer.token))) expect(res.status).toBe(403);
    for (const res of await Promise.all(calls(''))) expect(res.status).toBe(401);
    expect((await listed(id)).documents_verified).toBe(true);
    expect(await eventsOf(id)).toEqual([]);
    expect((await get(`/manage/applicants/${id}`, viewer.token)).status).toBe(200);
  });
});
