import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { one, pool } from '../../src/db/pool';
import { closeDatabase, resetDatabase } from '../helpers/db';
import {
  activeDocuments,
  districtId,
  makeAccount,
  makeApplication,
  makeBatch,
  makeCentre,
  makePanelUser,
  optionId,
  type TestApplication,
  type TestPanelUser,
} from '../helpers/factory';
import { applicationRow, audits, detailsOf, fieldsOf, get, patch, post, put, UNKNOWN_ID } from './helpers';

afterAll(closeDatabase);

interface Row {
  id: string;
  email: string;
  stage: string;
  [key: string]: unknown;
}
const list = (token: string, query = '') => get(`/manage/applicants${query}`, token);
const ids = async (token: string, query: string) => {
  const res = await list(token, query);
  expect([query, res.status]).toEqual([query, 200]);
  return (res.body.data as Row[]).map((r) => r.id).sort();
};
const sorted = (...students: { id: string }[]) => students.map((s) => s.id).sort();

describe('counts, filters and the list', () => {
  let admin: TestPanelUser;
  let viewer: TestPanelUser;
  let centre: string;
  let puneCentre: string;
  let pending: { id: string };
  let verified: { id: string };
  let basic: TestApplication;
  let main: TestApplication;
  let submitted: TestApplication;
  let ready: TestApplication;
  let waiting: TestApplication;
  let batched: TestApplication;
  let sentBack: TestApplication;
  let batchedToo: TestApplication;
  let batchId: string;

  beforeAll(async () => {
    await resetDatabase();
    admin = await makePanelUser('ADMIN', { name: 'Program Verifier' });
    viewer = await makePanelUser('VIEWER');
    centre = await makeCentre({ name: 'Nashik Center' });
    puneCentre = await makeCentre({ name: 'Pune Center', district: 'PUN', active: false });
    batchId = await makeBatch({ centre, by: admin, name: 'Nashik Batch 1', size: 3 });
    const o = { centre, by: admin, batch: batchId };
    pending = await makeAccount({ verified: false, email: 'pending@example.test' });
    verified = await makeAccount({ first_name: 'Zeenat', last_name: 'Verified' });
    basic = await makeApplication('BASIC_DONE', { ...o, account: { email: 'stepone@example.test' } });
    main = await makeApplication('MAIN_DONE', o);
    submitted = await makeApplication('SUBMITTED', {
      ...o,
      account: { first_name: 'Kavya', last_name: 'Jadhav', mobile: '9765412345' },
      values: { district_id: await districtId('PUN'), centre_id: puneCentre, caste_id: await optionId('CASTE', 'C03') },
    });
    ready = await makeApplication('VERIFIED_DOCS', o);
    waiting = await makeApplication('FINAL_VERIFIED', o);
    batched = await makeApplication('IN_BATCH', o);
    /* Its documents verified, then sent back to the candidate to correct (program/returns). */
    sentBack = await makeApplication('VERIFIED_DOCS', o);
    await pool.query(
      `INSERT INTO application_returns (application_id, reason, panel_user_id, actor_name, email_status)
       VALUES ($1, 'Photo is not clear', $2, $3, 'SENT')`,
      [sentBack.applicationId, admin.id, admin.name],
    );
    batchedToo = await makeApplication('IN_BATCH', o);
  });

  it('counts every student by stage, follow-up and review state, whatever is filtered', async () => {
    expect((await post(`/manage/applicants/${verified.id}/follow-ups`, admin.token, { status: 'CALLED' })).status).toBe(201);
    expect((await post(`/manage/applicants/${verified.id}/follow-ups`, admin.token, { status: 'SECOND_CALL' })).status).toBe(201);
    const deleted = await makeAccount();
    await pool.query(`UPDATE student_accounts SET deleted_at = now() WHERE id = $1`, [deleted.id]);
    const res = await get('/manage/summary', viewer.token);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      total: 10,
      counts: { OTP_PENDING: 1, VERIFIED: 1, BASIC_DONE: 1, MAIN_DONE: 1, SUBMITTED: 6 },
      stages: [
        { code: 'OTP_PENDING', label: 'Account created – OTP not verified', count: 1 },
        { code: 'VERIFIED', label: 'OTP verified – form not started', count: 1 },
        { code: 'BASIC_DONE', label: 'Step 1 filled (Basic Details)', count: 1 },
        { code: 'MAIN_DONE', label: 'Step 2 filled (Main Form)', count: 1 },
        { code: 'SUBMITTED', label: 'Form submitted', count: 6 },
      ],
      follow_ups: { NONE: 9, PENDING: 0, CALLED: 0, SECOND_CALL: 1, FORM_FILLED: 0 },
      approvals: { AWAITING: 2, WITH_CANDIDATE: 1, FINAL_VERIFIED: 1, IN_BATCH: 2 },
    });
  });

  it('offers the choices of the filters', async () => {
    await pool.query(`UPDATE program_options SET is_active = false WHERE kind = 'CASTE' AND code = 'C04'`);
    await pool.query(`UPDATE districts SET is_active = false WHERE code = 'AKO'`);
    const data = (await get('/manage/filters', viewer.token)).body.data;
    expect(Object.keys(data).sort()).toEqual(['categories', 'centres', 'districts', 'follow_ups', 'stages', 'technologies']);
    /* The technologies by name, in their order. */
    expect(data.technologies[0]).toEqual({
      id: await optionId('TECHNOLOGY', 'T01'),
      name: 'Data Analytics & Business Intelligence',
    });
    expect(data.technologies.map((t: { name: string }) => t.name)).toContain('Web Design & Development');
    expect(data.districts).toHaveLength(35);
    expect(data.districts[0]).toEqual({ id: await districtId('AHL'), name: 'Ahilyanagar' });
    const names = data.districts.map((d: { name: string }) => d.name);
    expect(names).toEqual([...names].sort());
    /* The 26 castes by their Marathi names, in their order, also one switched off. */
    expect(data.categories).toHaveLength(26);
    expect(data.categories.slice(0, 2)).toEqual([
      { id: await optionId('CASTE', 'C12'), name: 'ब्राह्मण' },
      { id: await optionId('CASTE', 'C19'), name: 'कायस्थ' },
    ]);
    expect(data.categories).toContainEqual({ id: await optionId('CASTE', 'C04'), name: 'बनिया' });
    expect(data.centres).toEqual([
      { id: centre, name: 'Nashik Center' },
      { id: puneCentre, name: 'Pune Center' },
    ]);
    expect(data.stages).toEqual([
      { code: 'OTP_PENDING', label: 'OTP pending' },
      { code: 'VERIFIED', label: 'Account verified' },
      { code: 'BASIC_DONE', label: 'Step 1 filled' },
      { code: 'MAIN_DONE', label: 'Step 2 filled' },
      { code: 'AWAITING', label: 'Submitted: awaiting verification' },
      { code: 'WITH_CANDIDATE', label: 'Sent back to the candidate' },
      { code: 'FINAL_VERIFIED', label: 'Final verified: waiting for a batch' },
      { code: 'IN_BATCH', label: 'In a batch' },
    ]);
  });

  it('lists every account, newest first, page by page', async () => {
    const all = await list(viewer.token);
    expect(all.body.meta).toEqual({ page: 1, limit: 25, total: 10, totalPages: 1 });
    expect((all.body.data as Row[]).map((r) => r.id)).toEqual([
      batchedToo.student.id,
      sentBack.student.id,
      batched.student.id,
      waiting.student.id,
      ready.student.id,
      submitted.student.id,
      main.student.id,
      basic.student.id,
      verified.id,
      pending.id,
    ]);
    const second = await list(viewer.token, '?page=2&limit=4');
    expect(second.body.meta).toEqual({ page: 2, limit: 4, total: 10, totalPages: 3 });
    expect((second.body.data as Row[]).map((r) => r.id)).toEqual((all.body.data as Row[]).slice(4, 8).map((r) => r.id));
    /* A page beyond the end is empty, with the real number of pages (never 0). */
    const beyond = await list(viewer.token, '?page=9&limit=4');
    expect(beyond.body).toMatchObject({ data: [], meta: { page: 9, limit: 4, total: 10, totalPages: 3 } });
    expect((await list(viewer.token, '?name=nobody')).body.meta).toEqual({ page: 1, limit: 25, total: 0, totalPages: 1 });
    const oldest = await list(viewer.token, '?sortBy=createdAt&sortOrder=asc&limit=2');
    expect((oldest.body.data as Row[]).map((r) => r.id)).toEqual([pending.id, verified.id]);
  });

  it('shows everything of a row', async () => {
    const row = (await list(viewer.token, `?search=${encodeURIComponent('kavya jadhav')}`)).body.data[0];
    const p = await applicationRow(submitted.student.id);
    const { registration_code, registration_number } = (await one<{ registration_code: string; registration_number: string }>(
      `SELECT registration_code, registration_number FROM applications WHERE id = $1`,
      [p.id],
    ))!;
    expect(row).toEqual({
      id: submitted.student.id,
      name: 'Kavya Jadhav',
      email: submitted.student.email,
      mobile_number: '9765412345',
      stage: 'SUBMITTED',
      stage_label: 'Form submitted',
      account_created_at: expect.any(String),
      otp_verified_at: expect.any(String),
      last_login_at: null,
      basic_completed_at: expect.any(String),
      main_completed_at: expect.any(String),
      submitted_at: expect.any(String),
      registration_id: registration_code,
      registration_number,
      district_id: await districtId('PUN'),
      district: 'Pune',
      category: 'अय्यंगार',
      technology: 'Data Analytics & Business Intelligence',
      centre: 'Pune Center',
      centre_id: puneCentre,
      documents: { uploaded: (await activeDocuments()).length, verified: 0 },
      documents_verified: false,
      final_verified: false,
      last_activity_at: expect.any(String),
      follow_up: null,
      can_verify: false,
      can_unverify: false,
      returned_at: null,
      can_delete: true,
      can_batch: false,
      approval: {
        stage: 'AWAITING',
        stage_label: 'Submitted: awaiting verification',
        final_verified: false,
        final_verified_at: null,
        final_verified_by: null,
        last_event: null,
        batch: null,
      },
    });
    expect(row.registration_id).toMatch(/^EDP-\d{6}$/);

    const rows = new Map(((await list(viewer.token)).body.data as Row[]).map((r) => [r.id, r]));
    /* A draft, and an account without a form, have no approval. */
    for (const s of [pending, verified, basic.student, main.student])
      expect(rows.get(s.id)).toMatchObject({
        approval: null,
        registration_id: null,
        submitted_at: null,
        can_verify: false,
        can_unverify: false,
        can_batch: false,
        can_delete: true,
        documents: { uploaded: 0, verified: 0 },
      });
    expect(rows.get(pending.id)).toMatchObject({
      stage: 'OTP_PENDING',
      otp_verified_at: null,
      district: null,
      technology: null,
      centre: null,
      centre_id: null,
    });
    expect(rows.get(verified.id)).toMatchObject({ stage: 'VERIFIED', stage_label: 'OTP verified – form not started' });
    expect(rows.get(basic.student.id)).toMatchObject({ stage: 'BASIC_DONE', main_completed_at: null, district: 'Nashik' });
    expect(rows.get(main.student.id)).toMatchObject({ stage: 'MAIN_DONE', stage_label: 'Step 2 filled (Main Form)' });

    expect(rows.get(ready.student.id)).toMatchObject({
      can_verify: true,
      can_unverify: false,
      can_batch: false,
      documents_verified: true,
      final_verified: false,
      approval: { stage: 'AWAITING', last_event: null },
    });
    expect(rows.get(waiting.student.id)).toMatchObject({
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
        /* The note of the final verification. */
        last_event: { action: 'VERIFY', reason: 'Every document checked', by: 'Program Verifier', at: expect.any(String) },
        batch: null,
      },
    });
    expect(rows.get(batched.student.id)).toMatchObject({
      can_verify: false,
      can_unverify: false,
      can_batch: false,
      can_delete: false,
      final_verified: true,
      approval: {
        stage: 'IN_BATCH',
        stage_label: 'In a batch',
        final_verified: true,
        batch: { id: batchId, name: 'Nashik Batch 1', code: 'EDP-B-0001' },
      },
    });
    /* Sent back: with the candidate, not verifiable until they resubmit it. */
    const back = rows.get(sentBack.student.id)!;
    expect(back).toMatchObject({
      can_verify: false,
      can_unverify: false,
      can_batch: false,
      can_delete: true,
      documents_verified: true,
      approval: { stage: 'WITH_CANDIDATE', stage_label: 'Sent back to the candidate', final_verified: false, batch: null },
    });
    expect(back.returned_at).toEqual(expect.any(String));
  });

  it('filters by stage, approval, documents and the final verification', async () => {
    const T = viewer.token;
    expect(await ids(T, '?stage=SUBMITTED')).toEqual(
      sorted(...[submitted, ready, waiting, batched, sentBack, batchedToo].map((a) => a.student)),
    );
    expect(await ids(T, '?stage=BASIC_DONE')).toEqual([basic.student.id]);
    expect(await ids(T, '?application_stage=OTP_PENDING')).toEqual([pending.id]);
    expect(await ids(T, '?application_stage=VERIFIED')).toEqual([verified.id]);
    expect(await ids(T, '?application_stage=MAIN_DONE')).toEqual([main.student.id]);
    expect(await ids(T, '?application_stage=AWAITING')).toEqual(sorted(submitted.student, ready.student));
    expect(await ids(T, '?application_stage=WITH_CANDIDATE')).toEqual([sentBack.student.id]);
    expect(await ids(T, '?application_stage=FINAL_VERIFIED')).toEqual([waiting.student.id]);
    expect(await ids(T, '?application_stage=IN_BATCH')).toEqual(sorted(batched.student, batchedToo.student));
    expect(await ids(T, '?approval=AWAITING')).toEqual(sorted(submitted.student, ready.student));
    expect(await ids(T, '?approval=WITH_CANDIDATE')).toEqual([sentBack.student.id]);
    expect(await ids(T, '?approval=FINAL_VERIFIED')).toEqual([waiting.student.id]);
    expect(await ids(T, '?approval=IN_BATCH')).toEqual(sorted(batched.student, batchedToo.student));
    /* Both together: what both say. */
    expect(await ids(T, '?approval=IN_BATCH&stage=SUBMITTED&district_id=' + (await districtId('PUN')))).toEqual([]);
    expect(await ids(T, '?documents=VERIFIED')).toEqual(
      sorted(...[ready, waiting, batched, sentBack, batchedToo].map((a) => a.student)),
    );
    expect(await ids(T, '?documents=NOT_VERIFIED')).toEqual(
      sorted(pending, verified, basic.student, main.student, submitted.student),
    );
    expect(await ids(T, '?final=VERIFIED')).toEqual(sorted(waiting.student, batched.student, batchedToo.student));
    expect(await ids(T, '?final=NOT_VERIFIED')).toHaveLength(7);
  });

  it('filters by the form, the name, the mobile number and the follow-up', async () => {
    const T = viewer.token;
    expect(await ids(T, `?district_id=${await districtId('PUN')}`)).toEqual([submitted.student.id]);
    expect(await ids(T, `?caste_id=${await optionId('CASTE', 'C03')}`)).toEqual([submitted.student.id]);
    expect(await ids(T, `?centre_id=${puneCentre}`)).toEqual([submitted.student.id]);
    /* By the Technology chosen in the form (kept there as the choice's code). */
    const t01 = await ids(T, `?technology_id=${await optionId('TECHNOLOGY', 'T01')}`);
    expect(t01).toContain(submitted.student.id);
    expect(t01).not.toContain(verified.id);
    expect(await ids(T, `?technology_id=${await optionId('TECHNOLOGY', 'T02')}`)).toEqual([]);
    expect(await ids(T, `?technology_id=${await optionId('TECHNOLOGY', 'T01')}&centre_id=${puneCentre}`)).toEqual([
      submitted.student.id,
    ]);
    expect(await ids(T, '?name=ZEENAT%20ver')).toEqual([verified.id]);
    expect(await ids(T, '?mobile=654123')).toEqual([submitted.student.id]);
    expect(await ids(T, '?follow_up=SECOND_CALL')).toEqual([verified.id]);
    /* Only the latest follow-up counts. */
    expect(await ids(T, '?follow_up=CALLED')).toEqual([]);
    expect(await ids(T, '?follow_up=NONE')).toHaveLength(9);
    const [row] = (await list(T, '?follow_up=SECOND_CALL')).body.data;
    expect(row.follow_up).toEqual({
      status: 'SECOND_CALL',
      status_label: 'Second follow-up',
      note: null,
      at: expect.any(String),
      by: 'Program Verifier',
    });
    /* All together, and blank ones are the same as none. */
    expect(await ids(T, `?district_id=${await districtId('PUN')}&name=kavya&stage=SUBMITTED&final=NOT_VERIFIED`)).toEqual([
      submitted.student.id,
    ]);
    expect(await ids(T, `?district_id=${await districtId('PUN')}&name=zeenat`)).toEqual([]);
    expect(
      await ids(
        T,
        '?name=&mobile=&district_id=&documents=&final=&application_stage=&stage=&follow_up=&approval=&search=&page=&limit=',
      ),
    ).toHaveLength(10);
  });

  it('searches name, email, mobile and registration ID; wildcards are literal', async () => {
    const T = viewer.token;
    expect(await ids(T, '?search=pending@')).toEqual([pending.id]);
    expect(await ids(T, '?search=KAVYA')).toEqual([submitted.student.id]);
    expect(await ids(T, '?search=97654123')).toEqual([submitted.student.id]);
    const code = (await list(T, '?name=kavya')).body.data[0].registration_id as string;
    expect(await ids(T, `?search=${code.toLowerCase()}`)).toEqual([submitted.student.id]);
    expect(await ids(T, '?search=%25')).toEqual([]);
    expect(await ids(T, '?search=_')).toEqual([]);
    /* With a middle name, also without it. */
    await pool.query(`UPDATE student_accounts SET middle_name = 'Suresh' WHERE id = $1`, [submitted.student.id]);
    expect(await ids(T, '?search=kavya%20suresh%20jad')).toEqual([submitted.student.id]);
    expect(await ids(T, '?search=kavya%20jad')).toEqual([submitted.student.id]);
    expect(await ids(T, '?name=kavya%20jad')).toEqual([submitted.student.id]);
    expect((await list(T, '?search=kavya')).body.data[0].name).toBe('Kavya Suresh Jadhav');
  });

  it('refuses wrong filters with the field that is wrong', async () => {
    const bad = await list(
      viewer.token,
      '?mobile=abc&district_id=x&caste_id=x&technology_id=x&centre_id=x&documents=MAYBE&final=x&stage=x&application_stage=SUBMITTED&approval=x&page=0&limit=101&sortBy=email',
    );
    expect(bad.status).toBe(422);
    expect(fieldsOf(bad)).toEqual(
      [
        'application_stage',
        'approval',
        'caste_id',
        'centre_id',
        'district_id',
        'documents',
        'final',
        'limit',
        'mobile',
        'page',
        'sortBy',
        'stage',
        'technology_id',
      ].map((f) => `query.${f}`),
    );
    expect(detailsOf(await list(viewer.token, '?mobile=98x'))).toEqual([
      { field: 'query.mobile', message: 'Mobile number must be digits' },
    ]);
    expect(fieldsOf(await list(viewer.token, `?search=${'x'.repeat(101)}`))).toEqual(['query.search']);
    expect(fieldsOf(await list(viewer.token, `?name=${'x'.repeat(101)}`))).toEqual(['query.name']);
    /* What the database would refuse is refused here, never a 500. */
    expect(fieldsOf(await list(viewer.token, '?search=a%00b&name=%00'))).toEqual(['query.name', 'query.search']);
    /* A follow-up status is a code of a list that changes: an unknown one finds nobody, one that cannot be a code is refused. */
    expect((await list(viewer.token, '?follow_up=x')).body.meta.total).toBe(0);
    expect(fieldsOf(await list(viewer.token, `?follow_up=a%00b`))).toEqual(['query.follow_up']);
    expect(fieldsOf(await list(viewer.token, `?follow_up=${'x'.repeat(121)}`))).toEqual(['query.follow_up']);
    expect(fieldsOf(await list(viewer.token, '?page=1e300'))).toEqual(['query.page']);
    /* Unknown parameters are ignored. */
    expect((await list(viewer.token, '?colour=red')).status).toBe(200);
  });
});

describe('last activity', () => {
  it('is what the student did last: made the account, verified it, signed in or changed the form', async () => {
    await resetDatabase();
    const admin = await makePanelUser();
    const centre = await makeCentre();
    const { student, applicationId } = await makeApplication('SUBMITTED', { centre, by: admin });
    const at = async () => (await list(admin.token)).body.data[0].last_activity_at as string;
    const set = async (account: Record<string, string | null>, active: string) => {
      await pool.query(`UPDATE student_accounts SET created_at = $2, verified_at = $3, last_login_at = $4 WHERE id = $1`, [
        student.id,
        account.created,
        account.verified,
        account.login,
      ]);
      await pool.query(`UPDATE applications SET student_active_at = $2 WHERE id = $1`, [applicationId, active]);
    };
    const [d1, d2, d3, d4] = [1, 2, 3, 4].map((d) => `2026-06-0${d}T10:00:00.000Z`) as [string, string, string, string];
    await set({ created: d1, verified: d2, login: null }, d1);
    expect(await at()).toBe(d2);
    await set({ created: d1, verified: d2, login: d4 }, d3);
    expect(await at()).toBe(d4);
    await set({ created: d1, verified: d2, login: d3 }, d4);
    expect(await at()).toBe(d4);
    /* Not what the panel does. */
    await post(`/manage/applicants/${student.id}/follow-ups`, admin.token, { status: 'CALLED' });
    await post(`/manage/applicants/${student.id}/documents/PHOTO/verify`, admin.token, { verified: true });
    const edit = await put(`/manage/applicants/${student.id}/form`, admin.token, { data: { landmark: 'Near the temple' } });
    expect(edit.status).toBe(200);
    expect(await at()).toBe(d4);
  });
});

describe('GET /manage/applicants/:id', () => {
  let admin: TestPanelUser;
  let viewer: TestPanelUser;
  let centre: string;
  beforeEach(async () => {
    await resetDatabase();
    admin = await makePanelUser('ADMIN', { name: 'Program Verifier' });
    viewer = await makePanelUser('VIEWER');
    centre = await makeCentre({ name: 'Nashik Center' });
  });
  const view = (id: string, token = viewer.token) => get(`/manage/applicants/${id}`, token);

  it('shows a submitted student in full, the Aadhaar only masked', async () => {
    const s = await makeApplication('IN_BATCH', {
      centre,
      by: admin,
      batch: await makeBatch({ centre, by: admin, name: 'Batch A' }),
      account: { first_name: 'Kavya', last_name: 'Jadhav' },
      values: {
        disability_status: 'Yes',
        disability_type: 'Locomotor',
        disability_certificate_number: 'UDID1234',
        taluka: 'Haveli',
      },
    });
    const res = await view(s.student.id, admin.token);
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(Object.keys(d).sort()).toEqual(
      [
        'account',
        'status',
        'steps',
        'registration',
        'aadhaar_masked',
        'form',
        'display',
        'view_fields',
        'documents',
        'documents_verified',
        'edits',
        'can_edit',
        'locked_fields',
        'returned',
        'approval',
        'history',
      ].sort(),
    );
    expect(d.account).toEqual({
      id: s.student.id,
      name: 'Kavya Jadhav',
      email: s.student.email,
      mobile_number: s.student.mobile,
      created_at: expect.any(String),
      email_verified_at: expect.any(String),
      last_login_at: null,
    });
    expect(d.status).toBe('SUBMITTED');
    expect(d.steps).toEqual({
      basic_completed_at: expect.any(String),
      main_completed_at: expect.any(String),
      submitted_at: expect.any(String),
    });
    expect(d.registration).toEqual({
      registration_id: expect.stringMatching(/^EDP-\d{6}$/),
      registration_number: expect.stringMatching(/^\d{16}$/),
    });
    expect(d.aadhaar_masked).toBe(`XXXX-XXXX-${s.aadhaar.slice(-4)}`);
    expect(JSON.stringify(d)).not.toContain(s.aadhaar);
    /* Every field of the form is there, also without a value (and one switched off); the email is the account's. */
    expect(Object.keys(d.form)).toHaveLength(41);
    expect(d.form).toMatchObject({
      aadhaar_number: '',
      email: s.student.email,
      disability_type: 'Locomotor',
      landmark: '',
      cgpa_scale: '',
      educational_status: '',
      blood_group_id: await optionId('BLOOD_GROUP', 'O_POS'),
      bank_name: 'State Bank of India',
      bank_ifsc_code: 'SBIN0001234',
    });
    expect(d.display).toMatchObject({
      caste: 'राजपूत',
      course_centre: 'Nashik',
      education: 'BCA',
      centre: 'Nashik Center',
      district: 'Nashik',
      taluka: 'Haveli',
      religion: 'हिंदू',
      technology: 'Data Analytics & Business Intelligence',
      gender: 'Female',
      marital_status: 'Unmarried',
    });
    /* The fields the form asks for: not Educational Status, which is switched off and has no value. */
    expect(d.view_fields).toHaveLength(40);
    const fields = new Map((d.view_fields as { key: string }[]).map((f) => [f.key, f]));
    expect(fields.has('educational_status')).toBe(false);
    expect(fields.get('caste_id')).toEqual({
      key: 'caste_id',
      step: 1,
      label_en: 'Caste',
      label_mr: 'जात',
      type: 'DROPDOWN',
      value: await optionId('CASTE', 'C02'),
      text: 'राजपूत',
      custom: false,
    });
    expect(fields.get('blood_group_id')).toMatchObject({ value: await optionId('BLOOD_GROUP', 'O_POS'), text: 'O+' });
    expect(fields.get('bank_account_number')).toMatchObject({ step: 1, value: '123456789012', text: '123456789012' });
    expect(fields.get('aadhaar_number')).toMatchObject({ value: '', text: d.aadhaar_masked });
    expect(fields.get('date_of_birth')).toMatchObject({ value: '2003-04-15', text: '2003-04-15' });

    const codes = await activeDocuments();
    expect(d.documents.map((x: { code: string }) => x.code)).toEqual([
      ...codes.slice(0, 4),
      'APPLICANT_VIDEO',
      ...codes.slice(4),
    ]);
    expect(d.documents[0]).toEqual({
      code: 'PHOTO',
      name: 'Photo',
      name_mr: 'छायाचित्र',
      required: true,
      kind: 'DOCUMENT',
      file: {
        doc_type: 'PHOTO',
        name: 'Photo',
        original_name: 'photo.pdf',
        mime_type: 'application/pdf',
        size_bytes: expect.any(Number),
        uploaded_at: expect.any(String),
      },
      verified: { verified: true, at: expect.any(String), by: 'Program Verifier' },
    });
    expect(d.documents[4]).toMatchObject({
      code: 'APPLICANT_VIDEO',
      required: false,
      kind: 'VIDEO',
      file: null,
      verified: { verified: false, at: null, by: null },
    });
    expect(d.documents_verified).toEqual({ verified: true, at: expect.any(String), by: 'Program Verifier' });
    expect(d).toMatchObject({
      edits: [],
      /* Final verified: no longer changed; in a batch, its district is fixed too. */
      can_edit: false,
      locked_fields: ['email', 'district_id'],
      returned: null,
      approval: {
        stage: 'IN_BATCH',
        final_verified: true,
        final_verified_by: 'Program Verifier',
        batch: { name: 'Batch A' },
        last_event: { action: 'VERIFY', reason: 'Every document checked' },
      },
    });
    /* The verification history, newest first. */
    expect(d.history).toEqual([{ action: 'VERIFY', reason: 'Every document checked', by: 'Program Verifier', at: expect.any(String) }]);
  });

  it('shows a draft, and an account that has no form yet', async () => {
    const draft = await makeApplication('BASIC_DONE', { centre });
    const d = (await view(draft.student.id)).body.data;
    expect(d).toMatchObject({
      status: 'DRAFT',
      registration: null,
      aadhaar_masked: `XXXX-XXXX-${draft.aadhaar.slice(-4)}`,
      approval: null,
      history: [],
      edits: [],
      can_edit: false,
      locked_fields: ['email'],
      documents_verified: { verified: false, at: null, by: null },
    });
    expect(d.form.father_name).toBe('Ramesh Testkar');
    expect(JSON.stringify(d)).not.toContain(draft.aadhaar);
    const account = await makeAccount();
    const empty = (await view(account.id, admin.token)).body.data;
    expect(empty).toMatchObject({
      status: 'DRAFT',
      steps: { basic_completed_at: null, main_completed_at: null, submitted_at: null },
      registration: null,
      aadhaar_masked: null,
      approval: null,
      history: [],
      edits: [],
      can_edit: false,
      locked_fields: ['email'],
      documents_verified: { verified: false, at: null, by: null },
    });
    expect(empty.form).toMatchObject({ first_name: '', email: account.email });
    expect(empty.documents).toHaveLength(11);
    expect(empty.documents.every((x: { file: null; verified: { verified: boolean } }) => !x.file && !x.verified.verified)).toBe(
      true,
    );
    /* Looking changes nothing: no form is made. */
    expect(await one(`SELECT 1 FROM applications WHERE account_id = $1`, [account.id])).toBe(null);
    expect(Object.keys(empty).sort()).toEqual(Object.keys(d).sort());
  });

  it('keeps showing choices, fields and documents that were switched off or deleted since', async () => {
    const s = await makeApplication('VERIFIED_DOCS', { centre, by: admin, values: { gender: 'Female', x_hobby: 'Chess' } });
    await pool.query(`UPDATE program_options SET is_active = false WHERE kind = 'GENDER' AND code = 'Female'`);
    await pool.query(
      `UPDATE program_options SET is_active = false, deleted_at = now() WHERE kind = 'TECHNOLOGY' AND code = 'T01'`,
    );
    await pool.query(`UPDATE program_fields SET is_active = false WHERE key = 'marital_status'`);
    await pool.query(`UPDATE program_fields SET is_active = false WHERE key = 'landmark'`);
    await pool.query(`UPDATE program_documents SET is_active = false WHERE code = 'PHOTO'`);
    await pool.query(`UPDATE centres SET is_active = false, deleted_at = now() WHERE id = $1`, [centre]);
    const d = (await view(s.student.id)).body.data;
    const fields = new Map((d.view_fields as { key: string; text: string }[]).map((f) => [f.key, f.text]));
    expect(fields.get('gender')).toBe('Female');
    expect(fields.get('technology')).toBe('Data Analytics & Business Intelligence');
    expect(fields.get('centre_id')).toBe('Nashik Center');
    /* A switched-off field only with a value; a value without a field only in the form. */
    expect(fields.get('marital_status')).toBe('Unmarried');
    expect(fields.has('landmark')).toBe(false);
    expect(fields.has('x_hobby')).toBe(false);
    expect(d.form.x_hobby).toBe('Chess');
    /* A document no longer asked for is last. */
    expect(d.documents.at(-1)).toMatchObject({
      code: 'PHOTO',
      file: { original_name: 'photo.pdf' },
      verified: { verified: true },
    });
  });

  it('answers 404 for an unknown, malformed or deleted student', async () => {
    const s = await makeApplication('SUBMITTED', { centre });
    await pool.query(`UPDATE student_accounts SET deleted_at = now() WHERE id = $1`, [s.student.id]);
    for (const id of [UNKNOWN_ID, 'abc', s.student.id]) {
      const res = await view(id);
      expect([id, res.status, res.body.message, res.body.error.code]).toEqual([id, 404, 'Student not found', 'NOT_FOUND']);
    }
    expect(await ids(viewer.token, '')).toEqual([]);
  });

  it('says at which stage it can be changed: until the final verification, by an ADMIN', async () => {
    const batch = await makeBatch({ centre, by: admin });
    for (const [state, can, locked] of [
      ['MAIN_DONE', false, ['email']],
      ['SUBMITTED', true, ['email']],
      ['VERIFIED_DOCS', true, ['email']],
      ['FINAL_VERIFIED', false, ['email']],
      ['IN_BATCH', false, ['email', 'district_id']],
    ] as const) {
      const s = await makeApplication(state, { centre, by: admin, batch });
      const d = (await view(s.student.id, admin.token)).body.data;
      expect([state, d.can_edit, d.locked_fields]).toEqual([state, can, locked]);
      if (can) expect((await view(s.student.id, viewer.token)).body.data.can_edit).toBe(false);
    }
  });
});

describe('follow-ups', () => {
  let admin: TestPanelUser;
  let student: { id: string };
  beforeEach(async () => {
    await resetDatabase();
    admin = await makePanelUser('ADMIN', { name: 'Follow Admin' });
    student = await makeAccount({ verified: false });
  });
  const url = (id = student.id) => `/manage/applicants/${id}/follow-ups`;

  it('are kept, newest first, and the newest is the current one', async () => {
    const first = await post(url(), admin.token, { status: 'CALLED', note: '  Did not pick up; call again tomorrow  ' });
    expect(first.status).toBe(201);
    expect(first.body.message).toBe('Follow-up saved');
    expect(first.body.data).toEqual([
      {
        status: 'CALLED',
        status_label: 'Follow-up call',
        note: 'Did not pick up; call again tomorrow',
        at: expect.any(String),
        by: 'Follow Admin',
      },
    ]);
    const second = await post(url(), admin.token, { status: 'SECOND_CALL' });
    expect(second.body.data.map((f: { status: string; note: string | null }) => [f.status, f.note])).toEqual([
      ['SECOND_CALL', null],
      ['CALLED', 'Did not pick up; call again tomorrow'],
    ]);
    expect((await get(url(), admin.token)).body.data).toEqual(second.body.data);
    expect((await list(admin.token)).body.data[0].follow_up).toEqual(second.body.data[0]);
    /* Recorded without the note. */
    const [event] = await audits('edp.follow_up.create');
    expect(event).toMatchObject({
      resource: 'student_account',
      resource_id: student.id,
      actor_id: admin.id,
      details: { status: 'CALLED', hasNote: true },
    });
    expect(JSON.stringify(event)).not.toContain('pick up');
  });

  it('check the status and the note', async () => {
    /* The note's length first, then whether the status is one of the list. */
    expect(detailsOf(await post(url(), admin.token, { status: 'MAYBE', note: 'x'.repeat(1001) }))).toEqual([
      { field: 'body.note', message: 'Note must be at most 1000 characters' },
    ]);
    expect(detailsOf(await post(url(), admin.token, { status: 'MAYBE' }))).toEqual([
      { field: 'body.status', message: 'Choose a follow-up status' },
    ]);
    expect(detailsOf(await post(url(), admin.token, {}))).toEqual([
      { field: 'body.status', message: 'Choose a follow-up status' },
    ]);
    expect(detailsOf(await post(url(), admin.token, { status: 'CALLED', note: 'a\u0000b' }))).toEqual([
      { field: 'body.note', message: 'Note contains characters that cannot be saved' },
    ]);
    expect(detailsOf(await post(url(), admin.token, { status: 'CALLED', by: 'me' }))).toEqual([
      { field: 'body.by', message: 'Unknown field' },
    ]);
    const lines = await post(url(), admin.token, { status: 'CALLED', note: 'line one\nline two' });
    expect(lines.body.data[0].note).toBe('line one\nline two');
    const blank = await post(url(), admin.token, { status: 'PENDING', note: '   ' });
    expect(blank.body.data[0]).toMatchObject({ status: 'PENDING', note: null });
    expect((await post(url(), admin.token, { status: 'FORM_FILLED', note: 'x'.repeat(1000) })).status).toBe(201);
  });

  it('answer 404 for an unknown, malformed or deleted student', async () => {
    await pool.query(`UPDATE student_accounts SET deleted_at = now() WHERE id = $1`, [student.id]);
    for (const id of [UNKNOWN_ID, 'abc', student.id]) {
      for (const res of [await get(url(id), admin.token), await post(url(id), admin.token, { status: 'PENDING' })]) {
        expect([id, res.status, res.body.message]).toEqual([id, 404, 'Student not found']);
      }
    }
    expect(await audits('edp.follow_up.create')).toEqual([]);
  });

  it('stay when the one who recorded them is gone', async () => {
    const gone = await makePanelUser('ADMIN');
    await post(url(), gone.token, { status: 'FORM_FILLED', note: 'Done' });
    await pool.query(`UPDATE panel_users SET deleted_at = now(), is_active = false WHERE id = $1`, [gone.id]);
    expect((await get(url(), admin.token)).body.data).toEqual([
      expect.objectContaining({ status: 'FORM_FILLED', note: 'Done', by: gone.name }),
    ]);
  });
});

describe('follow-up statuses are the list Masters → Follow-up status', () => {
  let admin: TestPanelUser;
  let student: { id: string };
  const LIST = '/manage/masters/FOLLOW_UP_STATUS';

  beforeAll(async () => {
    await resetDatabase();
    admin = await makePanelUser('ADMIN');
    student = await makeAccount();
  });
  const url = () => `/manage/applicants/${student.id}/follow-ups`;
  const entry = async (name: string) =>
    ((await get(`${LIST}?search=${encodeURIComponent(name)}`, admin.token)).body.data as { id: string; in_use: boolean }[])[0]!;

  it('offers a status added to the list; it is found, counted and shown by its current name', async () => {
    const added = await post(LIST, admin.token, { name_en: 'Not reachable' });
    expect(added.status).toBe(201);
    expect(added.body.data).toMatchObject({ code: 'Not reachable', is_active: true, in_use: false });
    const filters = (await get('/manage/filters', admin.token)).body.data as { follow_ups: { name: string }[] };
    expect(filters.follow_ups.map((s) => s.name)).toEqual([
      'Pending follow-up',
      'Follow-up call',
      'Second follow-up',
      'Form filled',
      'Not reachable',
    ]);

    expect((await post(url(), admin.token, { status: 'Not reachable', note: 'Phone off' })).status).toBe(201);
    expect((await entry('Not reachable')).in_use).toBe(true);
    expect(await ids(admin.token, `?follow_up=${encodeURIComponent('Not reachable')}`)).toEqual([student.id]);
    expect(await ids(admin.token, '?follow_up=CALLED')).toEqual([]);
    expect((await get('/manage/summary', admin.token)).body.data.follow_ups).toEqual({
      NONE: 0,
      PENDING: 0,
      CALLED: 0,
      SECOND_CALL: 0,
      FORM_FILLED: 0,
      'Not reachable': 1,
    });

    /* A rename changes the name shown, never the code kept. */
    await patch(`${LIST}/${added.body.data.id}`, admin.token, { name_en: 'Unreachable' });
    const [row] = (await list(admin.token)).body.data as Row[];
    expect(row!.follow_up).toMatchObject({ status: 'Not reachable', status_label: 'Unreachable', note: 'Phone off' });
  });

  it('refuses a status that is switched off or not in the list; a deleted one keeps its name in the history', async () => {
    const { id } = await entry('Unreachable');
    expect((await patch(`${LIST}/${id}`, admin.token, { is_active: false })).status).toBe(200);
    for (const status of ['Not reachable', 'NOPE', '']) {
      const res = await post(url(), admin.token, { status });
      expect([status, res.status, fieldsOf(res)]).toEqual([status, 422, ['body.status']]);
    }
    await pool.query(`UPDATE program_options SET deleted_at = now() WHERE id = $1`, [id]);
    expect((await get(url(), admin.token)).body.data).toEqual([
      expect.objectContaining({ status: 'Not reachable', status_label: 'Unreachable' }),
    ]);
    expect((await get('/manage/filters', admin.token)).body.data.follow_ups).toHaveLength(4);
  });
});

describe('sort, and the days the account was created', () => {
  let admin: TestPanelUser;
  let zoya: { id: string };
  let anu: { id: string };
  let mira: { id: string };

  beforeAll(async () => {
    await resetDatabase();
    admin = await makePanelUser('ADMIN');
    zoya = await makeAccount({ first_name: 'Zoya', last_name: 'Khan' });
    anu = await makeAccount({ first_name: 'anu', last_name: 'Patil' });
    mira = await makeAccount({ first_name: 'Mira', last_name: 'Shah' });
    /* 1 Nov 00:30, 2 Nov 15:30 and 3 Nov 23:30 in India (the first is still 31 Oct in UTC, the last already 3 Nov 18:00). */
    for (const [s, at] of [
      [zoya, '2026-10-31T19:00:00Z'],
      [anu, '2026-11-02T10:00:00Z'],
      [mira, '2026-11-03T18:00:00Z'],
    ] as const)
      await pool.query(`UPDATE student_accounts SET created_at = $2 WHERE id = $1`, [s.id, at]);
  });

  const order = async (query: string) => {
    const res = await list(admin.token, query);
    expect([query, res.status]).toEqual([query, 200]);
    return (res.body.data as Row[]).map((r) => r.id);
  };

  it('sorts by name A–Z and Z–A whatever the case, and by date old or new first (the default)', async () => {
    expect(await order('?sortBy=name&sortOrder=ASC')).toEqual([anu.id, mira.id, zoya.id]);
    expect(await order('?sortBy=name&sortOrder=DESC')).toEqual([zoya.id, mira.id, anu.id]);
    expect(await order('?sortBy=createdAt&sortOrder=ASC')).toEqual([zoya.id, anu.id, mira.id]);
    expect(await order('')).toEqual([mira.id, anu.id, zoya.id]);
  });

  it('keeps the accounts created on the days chosen, where the program is run, both days included', async () => {
    expect(await order('?created_from=2026-11-01&created_to=2026-11-01')).toEqual([zoya.id]);
    expect(await order('?created_from=2026-11-02')).toEqual([mira.id, anu.id]);
    expect(await order('?created_to=2026-11-02')).toEqual([anu.id, zoya.id]);
    expect(await order('?created_from=2026-11-03&created_to=2026-11-03')).toEqual([mira.id]);
    expect(await order('?created_from=2026-11-04')).toEqual([]);
    expect(await order('?created_from=&created_to=')).toHaveLength(3);
    expect((await list(admin.token, '?created_from=2026-11-02&sortBy=name&sortOrder=ASC')).body.meta.total).toBe(2);
  });

  it('refuses a day that is not one, an end before the start, and an unknown sort', async () => {
    const bad = await list(admin.token, '?created_from=2026-02-30&created_to=03-11-2026');
    expect([bad.status, detailsOf(bad)]).toEqual([
      422,
      [
        { field: 'query.created_from', message: 'Start date must be a real date' },
        { field: 'query.created_to', message: 'End date must be a date (YYYY-MM-DD)' },
      ],
    ]);
    const reversed = await list(admin.token, '?created_from=2026-11-03&created_to=2026-11-01');
    expect([reversed.status, detailsOf(reversed)]).toEqual([
      422,
      [{ field: 'query.created_to', message: 'End date cannot be before the start date' }],
    ]);
    expect((await list(admin.token, '?sortBy=email')).status).toBe(422);
  });
});
