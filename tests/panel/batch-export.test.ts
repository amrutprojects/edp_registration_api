import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { one, pool, rows } from '../../src/db/pool';
import { exportFileName } from '../../src/modules/panel/batch-export.service';
import { closeDatabase, resetDatabase } from '../helpers/db';
import {
  makeApplication,
  makeBatch,
  makeCentre,
  makePanelUser,
  optionId,
  request,
  type TestApplication,
  type TestPanelUser,
} from '../helpers/factory';
import { bytes, get, patch, post, UNKNOWN_ID, unzip } from './helpers';

/*
 * GET /manage/batches/:id/students.xlsx: the batch's students as a real .xlsx file, opened here part by part (the ZIP and
 * its sheet's XML) and read cell by cell.
 */

let admin: TestPanelUser;
let viewer: TestPanelUser;
let centre: string;
let batchId: string;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN');
  viewer = await makePanelUser('VIEWER');
  centre = await makeCentre({ name: 'Nashik Center', code: 'NC-1' });
  batchId = await makeBatch({ centre, by: admin, name: 'Nashik Batch: 1/A', size: 30 });
  await pool.query(
    `UPDATE batches SET start_date = '2026-12-15', end_date = '2027-01-30', delivery_mode = 'BLENDED', technology_id = $2 WHERE id = $1`,
    [batchId, await optionId('TECHNOLOGY', 'T01')],
  );
});
afterAll(closeDatabase);

const url = (id = batchId) => `/manage/batches/${id}/students.xlsx`;
const inBatch = (o: Partial<Parameters<typeof makeApplication>[1]> = {}, batch = batchId) =>
  makeApplication('IN_BATCH', { centre, by: admin, batch, ...o });

const unescapeXml = (s: string) =>
  s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[e]!);
const columnIndex = (letters: string) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

interface Sheet {
  /* The rows as read (a missing cell = null); a number stays a number. */
  rows: (string | number | null)[][];
  /* Every part of the file as text (to look for what must not be in it). */
  text: string;
  parts: string[];
}

/* Opens an .xlsx: its parts, then the cells of its one sheet. */
async function readXlsx(data: Buffer): Promise<Sheet> {
  const parts = await unzip(data);
  const sheet = parts.find((p) => p.name === 'xl/worksheets/sheet1.xml')!.content.toString('utf8');
  const out: (string | number | null)[][] = [];
  for (const [, rowNo, inner] of sheet.matchAll(/<row r="(\d+)"[^>]*>(.*?)<\/row>/gs)) {
    const row: (string | number | null)[] = [];
    for (const [, col, attrs, body] of inner!.matchAll(/<c r="([A-Z]+)\d+"([^>]*)>(.*?)<\/c>/gs)) {
      const value = attrs!.includes('t="inlineStr"')
        ? unescapeXml(/<t[^>]*>(.*?)<\/t>/s.exec(body!)?.[1] ?? '')
        : Number(/<v>(.*?)<\/v>/s.exec(body!)?.[1]);
      row[columnIndex(col!)] = value;
    }
    out[Number(rowNo) - 1] = Array.from({ length: row.length }, (_, i) => row[i] ?? null);
  }
  return {
    rows: Array.from({ length: out.length }, (_, i) => out[i] ?? []),
    text: parts.map((p) => p.content.toString('utf8')).join('\n'),
    parts: parts.map((p) => p.name),
  };
}

/* The export as a table: the summary, then the students by their registration ID (column → value). */
async function exported(token = admin.token, id = batchId) {
  const res = await bytes(url(id), token);
  expect(res.status).toBe(200);
  const sheet = await readXlsx(res.body as Buffer);
  const titleAt = sheet.rows.findIndex((r) => r[0] === 'Students in this batch');
  const header = sheet.rows[titleAt + 1] as string[];
  const students = sheet.rows.slice(titleAt + 2).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
  const summary = Object.fromEntries(
    sheet.rows
      .slice(0, titleAt)
      .filter((r) => r.length)
      .map((r) => [r[0], r[1]]),
  );
  return { res, sheet, header, students, summary, byId: new Map(students.map((s) => [s['Registration ID'] as string, s])) };
}

const registrationId = async (a: TestApplication) =>
  (await one<{ registration_code: string }>(`SELECT registration_code FROM applications WHERE id = $1`, [a.applicationId]))!
    .registration_code;
const setData = (a: TestApplication, values: Record<string, unknown>) =>
  pool.query(`UPDATE applications SET data = data || $2::jsonb WHERE id = $1`, [a.applicationId, JSON.stringify(values)]);
const fieldId = async (key: string) => (await one<{ id: string }>(`SELECT id FROM program_fields WHERE key = $1`, [key]))!.id;
const addField = async (body: object) => {
  const res = await post('/manage/fields', admin.token, { step: 2, type: 'TEXT', ...body });
  expect(res.status).toBe(201);
  return res.body.data as { id: string; key: string };
};
const addDocument = async (body: object) => {
  const res = await post('/manage/documents', admin.token, { required: false, ...body });
  expect(res.status).toBe(201);
  return res.body.data as { id: string; code: string };
};

/* A fingerprint of what the export reads: the same before and after it, so nothing was written. */
const snapshot = async () =>
  rows(
    `SELECT (SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t.id), '')) FROM applications t) AS applications,
            (SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t.id), '')) FROM batches t) AS batches,
            (SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t.id), '')) FROM program_fields t) AS fields,
            (SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t.id), '')) FROM program_documents t) AS documents,
            (SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t.id), '')) FROM application_files t) AS files,
            (SELECT count(*) FROM audit_logs) AS audits`,
  );

describe('GET /manage/batches/:id/students.xlsx', () => {
  it('is a real workbook named after the saved batch, with the batch details and its count', async () => {
    const a = await inBatch({ account: { first_name: 'Rahul', last_name: 'Patil' } });
    const b = await inBatch({ account: { first_name: 'Amit', last_name: 'Shinde' } });
    const { res, sheet, summary, students } = await exported();
    expect(res.headers['content-type']).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="Nashik_Batch_1_A_Students.xlsx"; filename*=UTF-8''Nashik_Batch_1_A_Students.xlsx`,
    );
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(sheet.parts).toEqual([
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/workbook.xml',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/worksheets/sheet1.xml',
    ]);
    expect(sheet.rows.slice(0, 9)).toEqual([
      ['Batch name', 'Nashik Batch: 1/A'],
      ['Centre', 'Nashik Center (NC-1)'],
      ['Start date', '15/12/2026'],
      ['End date', '30/01/2027'],
      ['Delivery mode', 'Blended'],
      ['Technology', 'Data Analytics & Business Intelligence (T01)'],
      ['Total students in this batch', 2],
      [],
      ['Students in this batch'],
    ]);
    expect(summary['Total students in this batch']).toBe(students.length);
    /* By name, as the batch's page lists them; numbered from 1. */
    expect(students.map((s) => [s['Sr. No.'], s['First Name'], s['Last Name']])).toEqual([
      [1, 'Amit', 'Shinde'],
      [2, 'Rahul', 'Patil'],
    ]);
    expect(students.map((s) => s['Registration ID'])).toEqual([await registrationId(b), await registrationId(a)]);

    /* The saved name, read at each export: a rename shows in the next one. */
    expect((await patch(`/manage/batches/${batchId}`, admin.token, { name: 'पुणे बॅच २' })).status).toBe(200);
    const renamed = (await exported()).res.headers['content-disposition'];
    const name = 'पुणे_बॅच_२_Students.xlsx';
    expect(renamed).toBe(
      `attachment; filename="${name.replace(/[^A-Za-z0-9._-]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    );
  });

  it('has each student of this batch once, across more than a page of the lists, and none of other batches', async () => {
    const other = await makeBatch({ centre, by: admin, name: 'Other batch' });
    /* More than the 25 a page of the panel's lists holds. */
    const mine: TestApplication[] = [];
    for (let i = 0; i < 26; i += 6)
      mine.push(...(await Promise.all(Array.from({ length: Math.min(6, 26 - i) }, () => inBatch()))));
    const elsewhere = await inBatch({}, other);
    const waiting = await makeApplication('FINAL_VERIFIED', { centre, by: admin });
    /* Whatever else is true of a student in the batch (here: documents no longer marked verified), they are in it. */
    await pool.query(`UPDATE applications SET documents_verified_at = NULL WHERE id = $1`, [mine[0]!.applicationId]);

    const { students, summary } = await exported();
    const ids = students.map((s) => s['Registration ID']);
    expect(ids).toHaveLength(26);
    expect(new Set(ids).size).toBe(26);
    expect(new Set(ids)).toEqual(new Set(await Promise.all(mine.map(registrationId))));
    expect(ids).not.toContain(await registrationId(elsewhere));
    expect(ids).not.toContain(await registrationId(waiting));
    expect(summary['Total students in this batch']).toBe(26);
    expect(students.map((s) => s['Sr. No.'])).toEqual(Array.from({ length: 26 }, (_, i) => i + 1));

    /* A batch without students: its details and the heading row only. */
    const empty = await makeBatch({ centre, by: admin, name: 'Empty batch' });
    const none = await exported(admin.token, empty);
    expect(none.summary['Total students in this batch']).toBe(0);
    expect(none.students).toEqual([]);
    expect(none.header.slice(0, 3)).toEqual(['Sr. No.', 'Registration ID', 'First Name']);
  });

  it('has a column for every active field, answered or not, with the answers as their page shows them', async () => {
    const a = await inBatch({ account: { first_name: 'Rahul', last_name: 'Patil' } });
    const { header, byId } = await exported();
    const active = await rows<{ label_en: string }>(
      `SELECT label_en FROM program_fields WHERE is_active AND deleted_at IS NULL ORDER BY step, display_order, created_at, key`,
    );
    const documents = await rows<{ name_en: string }>(
      `SELECT name_en FROM program_documents WHERE is_active AND deleted_at IS NULL ORDER BY display_order, created_at, code`,
    );
    expect(header).toEqual(['Sr. No.', 'Registration ID', ...active.map((f) => f.label_en), ...documents.map((d) => d.name_en)]);
    const row = byId.get(await registrationId(a))!;
    expect(row).toMatchObject({
      'First Name': 'Rahul',
      Email: a.student.email,
      District: 'Nashik',
      'Center Name': 'Nashik Center',
      /* Not answered (optional). */
      Landmark: '-',
      /* Names of choices, not their codes or IDs. */
      Gender: 'Female',
      /* The Aadhaar number masked, as everywhere in the panel. */
      'Aadhaar Number': `XXXX-XXXX-${a.aadhaar.slice(-4)}`,
    });
    expect(String(row['Caste'])).not.toMatch(/^[0-9a-f-]{36}$/);
  });

  it('keeps answers with their field through a rename, a switch-off and a delete, and leaves out unused old fields', async () => {
    const a = await inBatch({ account: { first_name: 'Rahul', last_name: 'Patil' } });
    /* Added to the form after Rahul submitted; Amit answered it. */
    const college = await addField({ label_en: 'College Name' });
    const b = await inBatch({ account: { first_name: 'Amit', last_name: 'Shinde' } });
    await setData(b, { [college.key]: 'ABC College' });
    /* Renamed: matched by its key, not its label. */
    expect(
      (await patch(`/manage/fields/${await fieldId('father_name')}`, admin.token, { label_en: "Father's Full Name" })).status,
    ).toBe(200);
    /* Switched off with answers: kept. Switched off without any: left out. */
    expect((await patch(`/manage/fields/${await fieldId('last_name')}`, admin.token, { is_active: false })).status).toBe(200);
    expect((await patch(`/manage/fields/${await fieldId('landmark')}`, admin.token, { is_active: false })).status).toBe(200);
    /* Deleted own fields: one answered by a student of the batch (kept), one answered by nobody (left out). */
    const hobby = await addField({ label_en: 'Hobby' });
    const unused = await addField({ label_en: 'Unused Question' });
    await setData(a, { [hobby.key]: 'Cricket' });
    for (const f of [hobby, unused]) expect((await request('delete', `/manage/fields/${f.id}`, admin.token)).status).toBe(200);

    const { header, byId } = await exported();
    expect(header).toContain('College Name');
    expect(header).toContain("Father's Full Name");
    expect(header).not.toContain('Father Name');
    expect(header).toContain('Last Name');
    expect(header).toContain('Hobby');
    expect(header).not.toContain('Landmark');
    expect(header).not.toContain('Unused Question');
    /* In the form's order: Last Name stays where it was. */
    expect(header.indexOf('Last Name')).toBe(header.indexOf('First Name') + 1);
    const rahul = byId.get(await registrationId(a))!;
    const amit = byId.get(await registrationId(b))!;
    expect([rahul['First Name'], rahul['Last Name'], rahul['College Name'], rahul['Hobby']]).toEqual([
      'Rahul',
      'Patil',
      '-',
      'Cricket',
    ]);
    expect([amit['First Name'], amit['Last Name'], amit['College Name'], amit['Hobby']]).toEqual([
      'Amit',
      'Shinde',
      'ABC College',
      '-',
    ]);
    expect(rahul["Father's Full Name"]).toBe('Ramesh Testkar');
  });

  it('writes values exactly: 0, No and false, leading zeros, Marathi, and none as -', async () => {
    const numbers = await addField({ label_en: 'Siblings' });
    const flag = await addField({ label_en: 'Has Laptop' });
    const a = await inBatch({
      account: { first_name: 'अमित', last_name: 'शिंदे' },
      values: { pin_code: '012345', bank_account_number: '000012345678', disability_status: 'No', father_name: 'रमेश शिंदे' },
    });
    const b = await inBatch();
    await setData(a, { [numbers.key]: '0', [flag.key]: 'false' });
    /* Old forms may hold a number or yes/no that is not text: written as it is too. */
    await setData(b, { [numbers.key]: 0, [flag.key]: false, landmark: '   ' });

    const { sheet, byId } = await exported();
    const r = byId.get(await registrationId(a))!;
    expect(r).toMatchObject({
      'First Name': 'अमित',
      'Last Name': 'शिंदे',
      'Father Name': 'रमेश शिंदे',
      'PIN Code': '012345',
      'Account Number': '000012345678',
      'Person with Disability': 'No',
      Siblings: '0',
      'Has Laptop': 'false',
      Religion: 'हिंदू',
    });
    expect(byId.get(await registrationId(b))).toMatchObject({ Siblings: '0', 'Has Laptop': 'false', Landmark: '-' });
    /* Identifiers are text cells (not numbers): Excel keeps their zeros. */
    expect(sheet.text).toContain('<t xml:space="preserve">000012345678</t>');
    expect(sheet.text).not.toContain('<v>12345678</v>');
  });

  it('says Yes or No per document from the uploads, never a file name, path or link', async () => {
    const a = await inBatch();
    const b = await inBatch();
    const [first] = await rows<{ code: string; name_en: string }>(
      `SELECT code, name_en FROM program_documents WHERE is_active ORDER BY display_order LIMIT 1`,
    );
    /* b's file of the first document is gone. */
    await pool.query(`DELETE FROM application_files WHERE application_id = $1 AND document_code = $2`, [
      b.applicationId,
      first!.code,
    ]);
    /* Asked for after both submitted: No for both. */
    const newDoc = await addDocument({ name_en: 'Income Certificate' });
    /* Switched off: kept while a student of the batch has a file of it, left out otherwise. */
    const old = await addDocument({ name_en: 'Old Ration Card' });
    const unused = await addDocument({ name_en: 'Unused Document' });
    await pool.query(
      `INSERT INTO application_files (application_id, document_code, storage_key, original_name, mime_type, size_bytes, sha256)
       VALUES ($1, $2, 'drafts/secret-key/ration.pdf', 'my ration card.pdf', 'application/pdf', 10, repeat('a', 64))`,
      [a.applicationId, old.code],
    );
    for (const d of [old, unused])
      expect((await patch(`/manage/documents/${d.id}`, admin.token, { is_active: false })).status).toBe(200);

    const { header, byId, sheet } = await exported();
    expect(header).toContain('Income Certificate');
    expect(header).toContain('Old Ration Card');
    expect(header).not.toContain('Unused Document');
    const ra = byId.get(await registrationId(a))!;
    const rb = byId.get(await registrationId(b))!;
    expect([ra[first!.name_en], rb[first!.name_en]]).toEqual(['Yes', 'No']);
    expect([ra['Income Certificate'], rb['Income Certificate']]).toEqual(['No', 'No']);
    expect([ra['Old Ration Card'], rb['Old Ration Card']]).toEqual(['Yes', 'No']);
    void newDoc;

    /* Nothing of the files: names, storage keys, links, sizes or digests. */
    const files = await rows<{ storage_key: string; original_name: string; sha256: string }>(
      `SELECT storage_key, original_name, sha256 FROM application_files WHERE application_id = ANY($1::uuid[])`,
      [[a.applicationId, b.applicationId]],
    );
    for (const f of files) {
      expect(sheet.text).not.toContain(f.storage_key);
      expect(sheet.text).not.toContain(f.original_name);
      expect(sheet.text).not.toContain(f.sha256);
    }
    expect(sheet.text).not.toMatch(/https?:\/\/(?!schemas\.openxmlformats\.org)/);
    expect(sheet.text).not.toContain('/files/');
    /* Nor the Aadhaar number in full. */
    expect(sheet.text).not.toContain(a.aadhaar);
  });

  it('reads only: nothing is changed or logged by an export', async () => {
    await inBatch();
    await inBatch();
    const before = await snapshot();
    await exported();
    await exported(viewer.token);
    expect(await snapshot()).toEqual(before);
  });

  it('is for signed-in panel accounts only, of a batch that exists', async () => {
    await inBatch();
    /* A viewer may view and download. */
    expect((await exported(viewer.token)).students).toHaveLength(1);
    expect((await get(url(), undefined)).status).toBe(401);
    const student = await inBatch();
    expect((await get(url(), student.student.token)).status).toBe(401);
    expect((await get(url(), 'not-a-token')).status).toBe(401);
    /* A switched-off panel account. */
    await pool.query(`UPDATE panel_users SET is_active = false WHERE id = $1`, [viewer.id]);
    expect((await get(url(), viewer.token)).status).toBe(401);
    for (const id of [UNKNOWN_ID, 'abc', '1; DROP TABLE batches']) {
      const res = await get(url(encodeURIComponent(id)), admin.token);
      expect([res.status, res.body.message]).toEqual([404, 'Batch not found']);
    }
    await pool.query(`UPDATE batches SET deleted_at = now() WHERE id = $1`, [batchId]);
    expect((await get(url(), admin.token)).status).toBe(404);
  });
});

describe('exportFileName', () => {
  it('keeps the saved name, with what a file name cannot hold replaced', () => {
    expect(exportFileName('Nashik Batch 1')).toBe('Nashik_Batch_1_Students.xlsx');
    expect(exportFileName('A<b>:c"d/e\\f|g?h*i')).toBe('A_b_c_d_e_f_g_h_i_Students.xlsx');
    expect(exportFileName('  ..Batch.. ')).toBe('Batch_Students.xlsx');
    expect(exportFileName('पुणे बॅच')).toBe('पुणे_बॅच_Students.xlsx');
    expect(exportFileName('???')).toBe('Batch_Students.xlsx');
    expect(exportFileName('x'.repeat(200))).toBe(`${'x'.repeat(100)}_Students.xlsx`);
  });
});
