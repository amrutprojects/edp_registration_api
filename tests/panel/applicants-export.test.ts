import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { one, pool, rows } from '../../src/db/pool';
import { applicantsFileName } from '../../src/modules/panel/applicants-export.service';
import { closeDatabase, resetDatabase } from '../helpers/db';
import {
  activeDocuments,
  addFile,
  makeAccount,
  makeApplication,
  makeBatch,
  makeCentre,
  makePanelUser,
  optionId,
  request,
  type TestApplication,
  type TestPanelUser,
} from '../helpers/factory';
import { bytes, get, patch, post, put, UNKNOWN_ID, unzip } from './helpers';

/*
 * GET /manage/applicants.xlsx: every applicant the tracking panel's list finds with the same query, as a real .xlsx file of
 * five sheets, opened here part by part (the ZIP, the workbook and each sheet's XML) and read cell by cell.
 */

let admin: TestPanelUser;
let viewer: TestPanelUser;
let centre: string;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN', { name: 'Program Verifier' });
  viewer = await makePanelUser('VIEWER', { name: 'Read Only' });
  centre = await makeCentre({ name: 'Nashik Center', code: 'NC-1' });
});
afterAll(closeDatabase);

const SHEETS = ['Applicants', 'Documents', 'Verification History', 'Follow-ups', 'Summary'];

const unescapeXml = (s: string) =>
  s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[e]!);
const columnIndex = (letters: string) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
type Cell = string | number | null;

/* The cells of a sheet's XML: rows of values (a missing cell = null; a number stays a number). */
function cellsOf(xml: string): Cell[][] {
  const out: Cell[][] = [];
  for (const [, rowNo, inner] of xml.matchAll(/<row r="(\d+)"[^>]*>(.*?)<\/row>/gs)) {
    const row: Cell[] = [];
    for (const [, col, attrs, body] of inner!.matchAll(/<c r="([A-Z]+)\d+"([^>]*)>(.*?)<\/c>/gs)) {
      row[columnIndex(col!)] = attrs!.includes('t="inlineStr"')
        ? unescapeXml(/<t[^>]*>(.*?)<\/t>/s.exec(body!)?.[1] ?? '')
        : Number(/<v>(.*?)<\/v>/s.exec(body!)?.[1]);
    }
    out[Number(rowNo) - 1] = Array.from({ length: row.length }, (_, i) => row[i] ?? null);
  }
  return Array.from({ length: out.length }, (_, i) => out[i] ?? []);
}

/* Opens the workbook: its sheets by name (in order, as workbook.xml lists them and its relationships point to them). */
async function readWorkbook(data: Buffer) {
  const parts = await unzip(data);
  const part = (name: string) => parts.find((p) => p.name === name)!.content.toString('utf8');
  const targets = new Map(
    [...part('xl/_rels/workbook.xml.rels').matchAll(/<Relationship Id="([^"]+)" Type="[^"]+" Target="([^"]+)"/g)].map((m) => [
      m[1]!,
      m[2]!,
    ]),
  );
  const sheets = [...part('xl/workbook.xml').matchAll(/<sheet name="([^"]+)" sheetId="\d+" r:id="([^"]+)"\/>/g)].map((m) => ({
    name: unescapeXml(m[1]!),
    xml: part(`xl/${targets.get(m[2]!)!}`),
  }));
  return {
    names: sheets.map((s) => s.name),
    sheet: (name: string) => cellsOf(sheets.find((s) => s.name === name)!.xml),
    xml: (name: string) => sheets.find((s) => s.name === name)!.xml,
    /* Every part of the file as text (to look for what must not be in it). */
    text: parts.map((p) => p.content.toString('utf8')).join('\n'),
  };
}

/* A sheet as records: its first row is the heading. */
const table = (cells: Cell[][]) => {
  const [header, ...body] = cells as [string[], ...Cell[][]];
  return { header, records: body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? null]))) };
};

const qs = (q: Record<string, string> = {}) => new URLSearchParams(q).toString();

/* The export with this query, opened. */
async function exported(q: Record<string, string> = {}, token = admin.token) {
  const res = await bytes(`/manage/applicants.xlsx?${qs(q)}`, token);
  expect(res.status).toBe(200);
  const book = await readWorkbook(res.body as Buffer);
  const sheet = (name: string) => table(book.sheet(name));
  const applicants = sheet('Applicants');
  return {
    res,
    book,
    applicants: applicants.records,
    header: applicants.header,
    ids: applicants.records.map((r) => r['Applicant ID'] as string),
    byId: new Map(applicants.records.map((r) => [r['Applicant ID'] as string, r])),
    documents: sheet('Documents').records,
    history: sheet('Verification History').records,
    followUps: sheet('Follow-ups').records,
    summary: Object.fromEntries(
      book
        .sheet('Summary')
        .filter((r) => r.length > 1)
        .map((r) => [r[0], r[1]]),
    ),
  };
}

/* What the list shows with the same query, every page (100 a page). */
async function listed(q: Record<string, string> = {}) {
  const ids: string[] = [];
  let total = 0;
  for (let page = 1; ; page++) {
    const res = await get(`/manage/applicants?${qs({ ...q, page: String(page), limit: '100' })}`, admin.token);
    expect(res.status).toBe(200);
    ids.push(...(res.body.data as { id: string }[]).map((s) => s.id));
    total = res.body.meta.total;
    if (page >= res.body.meta.totalPages) break;
  }
  return { ids, total };
}

/* A moment as the export writes it, worked out on its own: India is UTC+05:30 all year. */
const ist = (d: Date | string) => {
  const t = new Date(new Date(d).getTime() + 330 * 60_000).toISOString();
  return { date: `${t.slice(8, 10)}/${t.slice(5, 7)}/${t.slice(0, 4)}`, time: t.slice(11, 16) };
};
const istAt = (d: Date | string) => `${ist(d).date} ${ist(d).time}`;

const verifyDocument = (a: TestApplication, code: string, verified: boolean) =>
  post(`/manage/applicants/${a.student.id}/documents/${code}/verify`, admin.token, { verified });
const addFollowUp = (id: string, status: string, note?: string) =>
  post(`/manage/applicants/${id}/follow-ups`, admin.token, note === undefined ? { status } : { status, note });
const setData = (a: TestApplication, values: Record<string, unknown>) =>
  pool.query(`UPDATE applications SET data = data || $2::jsonb WHERE id = $1`, [a.applicationId, JSON.stringify(values)]);
const applicationOf = (a: TestApplication) =>
  one<{
    registration_code: string | null;
    registration_number: string | null;
    submitted_at: Date | null;
    documents_verified_at: Date | null;
    final_verified_at: Date | null;
  }>(
    `SELECT registration_code, registration_number, submitted_at, documents_verified_at, final_verified_at FROM applications WHERE id = $1`,
    [a.applicationId],
  ).then((r) => r!);

/* In chunks: each account hashes a password. */
async function many<T>(n: number, make: (i: number) => Promise<T>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < n; i += 6)
    out.push(...(await Promise.all(Array.from({ length: Math.min(6, n - i) }, (_, j) => make(i + j)))));
  return out;
}

/* A fingerprint of what the export reads: the same before and after it, so nothing was written. */
const snapshot = async () =>
  rows(
    `SELECT ${[
      'student_accounts',
      'applications',
      'application_files',
      'document_checks',
      'program_fields',
      'program_documents',
      'program_options',
      'batches',
    ]
      .map((t) => `(SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) FROM ${t} t) AS ${t}`)
      .join(', ')},
            (SELECT count(*) FROM verification_events) AS events, (SELECT count(*) FROM application_returns) AS returns,
            (SELECT count(*) FROM follow_ups) AS follow_ups, (SELECT count(*) FROM audit_logs) AS audits`,
  );

describe('GET /manage/applicants.xlsx', () => {
  it('is a real workbook of five sheets, named for today, with every applicant once and its count', async () => {
    const batch = await makeBatch({ centre, by: admin, name: 'Nashik Batch 1', size: 5 });
    const otp = await makeAccount({ verified: false });
    const fresh = await makeAccount();
    const draft = await makeApplication('BASIC_DONE', { centre });
    const submitted = await makeApplication('SUBMITTED', { centre });
    const finalVerified = await makeApplication('FINAL_VERIFIED', { centre, by: admin });
    const inBatch = await makeApplication('IN_BATCH', { centre, by: admin, batch });

    const { res, book, applicants, ids, byId, summary } = await exported();
    expect(res.headers['content-type']).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const name = `EDP_All_Applicants_${ist(new Date()).date.split('/').reverse().join('-')}.xlsx`;
    expect(res.headers['content-disposition']).toBe(`attachment; filename="${name}"; filename*=UTF-8''${name}`);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['x-total-count']).toBe('6');
    expect(book.names).toEqual(SHEETS);
    /* The heading row stays in view. */
    expect(book.xml('Applicants')).toContain('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>');

    /* Count = rows = the list's total; each applicant once; in the list's order. */
    expect(applicants).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    expect(ids).toEqual((await listed()).ids);
    expect(summary).toMatchObject({
      'Exported by': 'Program Verifier',
      'Total applicants exported': 6,
      Sort: 'Date (New First)',
    });
    expect(book.sheet('Summary')).toContainEqual(['None: every applicant (Trash not included)']);

    /* Where each one is: the stage and review state the program records. */
    const stageOf = (id: string) => {
      const r = byId.get(id)!;
      return [r['Current Application Stage'], r['Current Verification Stage'], r['Form Submission Status'], r['Batch Name']];
    };
    expect(stageOf(otp.id)).toEqual(['Account created – OTP not verified', '-', 'Not submitted', '-']);
    expect(stageOf(fresh.id)).toEqual(['OTP verified – form not started', '-', 'Not submitted', '-']);
    expect(stageOf(draft.student.id)).toEqual(['Step 1 filled (Basic Details)', '-', 'Not submitted', '-']);
    expect(stageOf(submitted.student.id)).toEqual(['Form submitted', 'Submitted: awaiting verification', 'Submitted', '-']);
    expect(stageOf(finalVerified.student.id)).toEqual([
      'Form submitted',
      'Final verified: waiting for a batch',
      'Submitted',
      '-',
    ]);
    expect(stageOf(inBatch.student.id)).toEqual(['Form submitted', 'In a batch', 'Submitted', 'Nashik Batch 1']);

    expect(byId.get(otp.id)).toMatchObject({
      'OTP Verification Status': 'Not verified',
      'OTP Verified Date': '-',
      'Registration ID': '-',
      'Step 1 Completion Status': 'Not completed',
      'Documents Verification Status': '-',
      'Final Verification Status': '-',
      'Follow-up Status': 'Not followed up yet',
      /* No form yet: the account's own name and number. */
      'First Name': otp.first_name,
      'Mobile Number': otp.mobile,
    });
    const created = (await one<{ created_at: Date }>(`SELECT created_at FROM student_accounts WHERE id = $1`, [otp.id]))!;
    expect(byId.get(otp.id)!['Account Created Date']).toBe(istAt(created.created_at));
    const p = await applicationOf(submitted);
    expect(byId.get(submitted.student.id)).toMatchObject({
      'Registration ID': p.registration_code,
      'Registration Number': p.registration_number,
      'Step 1 Completion Status': 'Completed',
      'Step 2 Completion Status': 'Completed',
      'Form Submission Date': istAt(p.submitted_at!),
      'Documents Verification Status': 'Not verified',
      'Final Verification Status': 'Not final verified',
      'Final Verified By': '-',
    });
    const b = (await one<{ created_at: Date }>(`SELECT created_at FROM batches WHERE id = $1`, [batch]))!;
    expect(byId.get(inBatch.student.id)!['Batch Assignment Date']).toBe(istAt(b.created_at));
  });

  it('has every page: all the applicants, not the 25 of a page', async () => {
    await many(27, () => makeAccount());
    const { applicants, ids, res } = await exported();
    expect(res.headers['x-total-count']).toBe('27');
    expect(applicants).toHaveLength(27);
    expect(new Set(ids).size).toBe(27);
    expect(applicants.map((r) => r['Sr. No.'])).toEqual(Array.from({ length: 27 }, (_, i) => i + 1));
    /* The same applicants, in the same order, as the list's pages one after the other. */
    const pages: string[] = [];
    for (const page of [1, 2, 3]) {
      const res2 = await get(`/manage/applicants?page=${page}&limit=10`, admin.token);
      pages.push(...(res2.body.data as { id: string }[]).map((s) => s.id));
    }
    expect(ids).toEqual(pages);
  });

  it('exports exactly what the list finds with the same filters, search and order', async () => {
    const otherCaste = await optionId('CASTE', 'C06');
    const rahul = await makeApplication('SUBMITTED', {
      centre,
      account: { first_name: 'Rahul', last_name: 'Patil' },
      values: { first_name: 'Rahul', last_name: 'Patil' },
    });
    const amit = await makeApplication('FINAL_VERIFIED', {
      centre,
      by: admin,
      account: { first_name: 'Amit', last_name: 'Shinde' },
      values: { first_name: 'Amit', last_name: 'Shinde', caste_id: otherCaste },
    });
    const zoya = await makeApplication('VERIFIED_DOCS', {
      centre,
      by: admin,
      account: { first_name: 'Zoya', last_name: 'Khan' },
    });
    const neha = await makeAccount({ first_name: 'Neha', last_name: 'Patil' });
    expect((await addFollowUp(rahul.student.id, 'CALLED')).status).toBe(201);
    expect((await addFollowUp(neha.id, 'SECOND_CALL')).status).toBe(201);
    const today = ist(new Date()).date.split('/').reverse().join('-');

    const queries: [Record<string, string>, string[] | null][] = [
      [{ search: 'Patil' }, null],
      [{ name: 'Rahul' }, [rahul.student.id]],
      [{ mobile: amit.student.mobile }, [amit.student.id]],
      [{ follow_up: 'NONE' }, null],
      [{ follow_up: 'CALLED' }, [rahul.student.id]],
      [{ application_stage: 'AWAITING' }, null],
      [{ application_stage: 'FINAL_VERIFIED' }, [amit.student.id]],
      [{ application_stage: 'VERIFIED' }, [neha.id]],
      [{ stage: 'SUBMITTED' }, null],
      [{ documents: 'VERIFIED' }, null],
      [{ final: 'NOT_VERIFIED' }, null],
      [{ caste_id: otherCaste }, [amit.student.id]],
      [{ centre_id: centre }, null],
      [{ sortBy: 'name', sortOrder: 'ASC' }, null],
      [{ sortBy: 'name', sortOrder: 'DESC' }, null],
      [{ sortBy: 'createdAt', sortOrder: 'ASC' }, null],
      [{ created_from: today, created_to: today }, null],
      [{ created_from: '2000-01-01', created_to: '2000-01-02' }, []],
      [{ search: 'Patil', follow_up: 'NONE', sortBy: 'name', sortOrder: 'ASC' }, null],
    ];
    for (const [q, expected] of queries) {
      const list = await listed(q);
      const { ids, res } = await exported(q);
      expect(ids, JSON.stringify(q)).toEqual(list.ids);
      expect(res.headers['x-total-count'], JSON.stringify(q)).toBe(String(list.total));
      if (expected) expect(ids, JSON.stringify(q)).toEqual(expected);
    }
    /* Narrowed, and in the order chosen. */
    expect((await exported({ search: 'Patil' })).ids.sort()).toEqual([rahul.student.id, neha.id].sort());
    expect((await exported({ sortBy: 'name', sortOrder: 'ASC' })).applicants.map((r) => r['First Name'])).toEqual([
      'Amit',
      'Neha',
      'Rahul',
      'Zoya',
    ]);
    expect((await exported({ sortBy: 'name', sortOrder: 'DESC' })).ids[0]).toBe(zoya.student.id);

    /* The Summary names the filters as people read them. */
    const { summary } = await exported({ search: 'Patil', follow_up: 'NONE', caste_id: otherCaste, created_from: today });
    expect(summary).toMatchObject({ Search: 'Patil', 'Follow-up': 'Not followed up yet', 'Total applicants exported': 0 });
    expect(summary['Start date (account created)']).toBe(ist(new Date()).date);
    expect(summary.Category).toBeTruthy();

    /* A wrong query is refused like the list's. */
    const bad = await get(`/manage/applicants.xlsx?created_from=2026-02-10&created_to=2026-02-01`, admin.token);
    expect(bad.status).toBe(422);
    expect((await get(`/manage/applicants.xlsx?district_id=nope`, admin.token)).status).toBe(422);
  });

  it('writes the verification state with its times, and its whole history in order', async () => {
    const s = await makeApplication('SUBMITTED', { centre });
    const [first, ...rest] = await activeDocuments();
    expect((await verifyDocument(s, first!, true)).status).toBe(200);
    expect((await verifyDocument(s, first!, false)).status).toBe(200);
    for (const code of [first!, ...rest]) expect((await verifyDocument(s, code, true)).status).toBe(200);
    expect((await post(`/manage/applicants/${s.student.id}/final-verify`, admin.token, {})).status).toBe(200);
    const undo = await post(`/manage/applicants/${s.student.id}/final-verify/undo`, admin.token, {
      reason: 'Photo does not match',
    });
    expect(undo.status).toBe(200);
    expect((await post(`/manage/applicants/${s.student.id}/final-verify`, admin.token, { reason: 'Checked again' })).status).toBe(
      200,
    );

    /* Sent back to the candidate and resubmitted. */
    expect((await put('/manage/settings/rejection', admin.token, { enabled: true })).status).toBe(200);
    const r = await makeApplication('SUBMITTED', { centre });
    expect(
      (await post(`/manage/applicants/${r.student.id}/return`, admin.token, { reason: 'Aadhaar photo unreadable' })).status,
    ).toBe(200);
    expect((await request('post', '/application/resubmit', r.student.token)).status).toBe(200);

    const { byId, history } = await exported();
    const p = await applicationOf(s);
    expect(byId.get(s.student.id)).toMatchObject({
      'Current Verification Stage': 'Final verified: waiting for a batch',
      'Documents Verification Status': 'Verified',
      'Documents Verified By': 'Program Verifier',
      'Documents Verified Date': istAt(p.documents_verified_at!),
      'Final Verification Status': 'Final verified',
      'Final Verified By': 'Program Verifier',
      'Final Verification Date': istAt(p.final_verified_at!),
    });
    expect(byId.get(r.student.id)).toMatchObject({ 'Current Verification Stage': 'Submitted: awaiting verification' });

    const audits = await rows<{ created_at: Date }>(
      `SELECT created_at FROM audit_logs WHERE resource_id = $1 AND action LIKE 'edp.document.%' ORDER BY id`,
      [s.student.id],
    );
    const events = await rows<{ created_at: Date }>(
      `SELECT created_at FROM verification_events WHERE application_id = $1 ORDER BY seq`,
      [s.applicationId],
    );
    const name = (code: string) =>
      one<{ name_en: string }>(`SELECT name_en FROM program_documents WHERE code = $1`, [code]).then((d) => d!.name_en);
    const mine = history.filter((h) => h['Applicant ID'] === s.student.id);
    expect(
      mine.map((h) => [
        h['Verification Stage'],
        h['Verification Action'],
        h['Document Name'],
        h['Previous Status'],
        h['New Status'],
      ]),
    ).toEqual([
      ['Document verification', 'Document verified', await name(first!), 'Not verified', 'Verified'],
      ['Document verification', 'Document verification taken back', await name(first!), 'Verified', 'Not verified'],
      ...(await Promise.all(
        [first!, ...rest].map(async (c) => [
          'Document verification',
          'Document verified',
          await name(c),
          'Not verified',
          'Verified',
        ]),
      )),
      ['Final verification', 'Final verified', '-', 'Not verified', 'Verified'],
      ['Final verification', 'Final verification taken back', '-', 'Verified', 'Not verified'],
      ['Final verification', 'Final verified', '-', 'Not verified', 'Verified'],
    ]);
    expect(mine.map((h) => h['Verification Date'])).toEqual([...audits, ...events].map((e) => istAt(e.created_at)));
    expect(mine.map((h) => h.Remarks).slice(-3)).toEqual(['-', 'Photo does not match', 'Checked again']);
    expect(new Set(mine.map((h) => h['Verified By']))).toEqual(new Set(['Program Verifier']));
    expect(mine.every((h) => h['Applicant Registration ID'] === p.registration_code)).toBe(true);

    const returned = history.filter((h) => h['Applicant ID'] === r.student.id);
    expect(
      returned.map((h) => [h['Verification Action'], h['Previous Status'], h['New Status'], h['Verified By'], h.Remarks]),
    ).toEqual([
      [
        'Sent back to the candidate',
        'Submitted: awaiting verification',
        'Sent back to the candidate',
        'Program Verifier',
        'Aadhaar photo unreadable',
      ],
      [
        'Resubmitted by the candidate',
        'Sent back to the candidate',
        'Submitted: awaiting verification',
        `${r.student.first_name} ${r.student.last_name} (candidate)`,
        '-',
      ],
    ]);
    /* Nothing invented: an applicant without any record has no history row. */
    const quiet = await makeApplication('SUBMITTED', { centre });
    expect((await exported()).history.filter((h) => h['Applicant ID'] === quiet.student.id)).toEqual([]);
  });

  it('lists every document per applicant: uploaded or not, verified or not, never a file name, path or link', async () => {
    /* Every document asked for now, whatever its kind (a video too), in order. */
    const codes = (await rows<{ code: string }>(`SELECT code FROM program_documents WHERE is_active ORDER BY display_order`)).map(
      (d) => d.code,
    );
    const s = await makeApplication('SUBMITTED', { centre });
    expect((await verifyDocument(s, codes[0]!, true)).status).toBe(200);
    const fresh = await makeAccount();
    /* Asked for after the applicants registered: listed for everyone, not uploaded. */
    const added = await post('/manage/documents', admin.token, { name_en: 'Income Certificate', required: false });
    expect(added.status).toBe(201);
    const income = (added.body.data as { code: string }).code;
    /* Switched off: still listed for whoever uploaded it, not for the others. */
    const old = await post('/manage/documents', admin.token, { name_en: 'Old Marksheet', required: false });
    const oldCode = (old.body.data as { id: string; code: string }).code;
    await addFile(s.applicationId, oldCode, undefined, 'my-secret-marksheet.pdf');
    expect(
      (await patch(`/manage/documents/${(old.body.data as { id: string }).id}`, admin.token, { is_active: false })).status,
    ).toBe(200);

    const { documents, book } = await exported();
    const files = await rows<{ document_code: string; uploaded_at: Date }>(
      `SELECT document_code, uploaded_at FROM application_files WHERE application_id = $1`,
      [s.applicationId],
    );
    const check = (await one<{ verified_at: Date }>(
      `SELECT verified_at FROM document_checks WHERE application_id = $1 AND document_code = $2`,
      [s.applicationId, codes[0]],
    ))!;
    const required = await rows<{ code: string; name_en: string; required: boolean }>(
      `SELECT code, name_en, required FROM program_documents WHERE deleted_at IS NULL`,
    );
    const nameOf = (c: string) => required.find((d) => d.code === c)!.name_en;
    const ofS = documents.filter((d) => d['Applicant ID'] === s.student.id);
    expect(ofS.map((d) => d['Document Name'])).toEqual([...codes, income, oldCode].map(nameOf));
    expect(ofS[0]).toMatchObject({
      'Upload Status': 'Yes',
      'Verification Status': 'Verified',
      'Verified By': 'Program Verifier',
      'Verified Date': istAt(check.verified_at),
      'Uploaded Date': istAt(files.find((f) => f.document_code === codes[0])!.uploaded_at),
      'Mandatory / Optional': required.find((d) => d.code === codes[0])!.required ? 'Mandatory' : 'Optional',
    });
    expect(ofS[1]).toMatchObject({
      'Upload Status': 'Yes',
      'Verification Status': 'Not verified',
      'Verified By': '-',
      'Verified Date': '-',
    });
    expect(ofS.find((d) => d['Document Name'] === 'Income Certificate')).toMatchObject({
      'Upload Status': 'No',
      'Verification Status': '-',
      'Uploaded Date': '-',
      'Mandatory / Optional': 'Optional',
    });
    expect(ofS.find((d) => d['Document Name'] === 'Old Marksheet')).toMatchObject({ 'Upload Status': 'Yes' });
    /* An applicant without a form: every document asked for now, none uploaded. */
    const ofFresh = documents.filter((d) => d['Applicant ID'] === fresh.id);
    expect(ofFresh.map((d) => d['Document Name'])).toEqual([...codes, income].map(nameOf));
    expect(ofFresh.every((d) => d['Upload Status'] === 'No' && d['Applicant Registration ID'] === '-')).toBe(true);

    /* Nothing of the files themselves. */
    const stored = await rows<{ storage_key: string; original_name: string; sha256: string }>(
      `SELECT storage_key, original_name, sha256 FROM application_files`,
    );
    for (const f of stored) {
      expect(book.text).not.toContain(f.storage_key);
      expect(book.text).not.toContain(f.original_name);
      expect(book.text).not.toContain(f.sha256);
    }
    /* No cell holds a link, a path or a file name (the XML's own namespaces are links: only the cells are read). */
    const cells = SHEETS.flatMap((n) => book.sheet(n).flat()).map(String);
    expect(cells.filter((c) => /https?:\/\/|\/files\/|\.(pdf|png|jpe?g|mp4)\b|uploads[\\/]|drafts?[\\/]/i.test(c))).toEqual([]);
  });

  it('has every follow-up oldest first, and the latest one with the applicant; none for one never followed up', async () => {
    const s = await makeApplication('SUBMITTED', { centre });
    const quiet = await makeAccount();
    expect((await addFollowUp(s.student.id, 'CALLED', 'फोन केला, उद्या परत करा')).status).toBe(201);
    expect((await addFollowUp(s.student.id, 'SECOND_CALL')).status).toBe(201);
    expect((await addFollowUp(s.student.id, 'FORM_FILLED', 'Line one\nLine two')).status).toBe(201);
    const saved = await rows<{ created_at: Date }>(`SELECT created_at FROM follow_ups WHERE account_id = $1 ORDER BY seq`, [
      s.student.id,
    ]);
    const label = (code: string) =>
      one<{ name_en: string }>(
        `SELECT name_en FROM program_options WHERE kind = 'FOLLOW_UP_STATUS' AND code = $1 AND deleted_at IS NULL`,
        [code],
      ).then((o) => o!.name_en);

    const { followUps, byId } = await exported();
    expect(followUps.filter((f) => f['Applicant ID'] === s.student.id)).toEqual(
      await Promise.all(
        (
          [
            ['CALLED', 'फोन केला, उद्या परत करा'],
            ['SECOND_CALL', '-'],
            ['FORM_FILLED', 'Line one\nLine two'],
          ] as const
        ).map(async ([code, note], i) => ({
          'Applicant ID': s.student.id,
          'Applicant Registration ID': (await applicationOf(s)).registration_code,
          'Applicant Name': `${s.student.first_name} ${s.student.last_name}`,
          'Follow-up Status': await label(code),
          'Follow-up Date': ist(saved[i]!.created_at).date,
          'Follow-up Time': ist(saved[i]!.created_at).time,
          'Follow-up Notes': note,
          'Created By': 'Program Verifier',
          'Created Date': istAt(saved[i]!.created_at),
        })),
      ),
    );
    expect(byId.get(s.student.id)).toMatchObject({
      'Follow-up Status': await label('FORM_FILLED'),
      'Last Follow-up Date': istAt(saved[2]!.created_at),
      'Last Follow-up By': 'Program Verifier',
      'Last Follow-up Notes': 'Line one\nLine two',
    });
    expect(followUps.filter((f) => f['Applicant ID'] === quiet.id)).toEqual([]);
    expect(byId.get(quiet.id)).toMatchObject({
      'Follow-up Status': 'Not followed up yet',
      'Last Follow-up Date': '-',
      'Last Follow-up By': '-',
      'Last Follow-up Notes': '-',
    });
  });

  it('keeps Marathi, zeros, 0 / No / false and text as typed; masks the Aadhaar number; never writes a formula', async () => {
    const s = await makeApplication('SUBMITTED', {
      centre,
      account: { first_name: 'अमित', last_name: 'शिंदे' },
      values: {
        first_name: 'अमित',
        last_name: 'शिंदे',
        father_name: '=HYPERLINK("http://evil.example","click")',
        mother_name: '+1+2',
        pin_code: '012345',
        bank_account_number: '000012345678',
        disability_status: 'No',
        current_address: '@SUM(A1:A2)',
      },
    });
    await setData(s, { score: 0 });
    expect((await addFollowUp(s.student.id, 'CALLED', '-2+3')).status).toBe(201);

    const { byId, book, followUps } = await exported();
    expect(byId.get(s.student.id)).toMatchObject({
      'First Name': 'अमित',
      'Last Name': 'शिंदे',
      'Father Name': '=HYPERLINK("http://evil.example","click")',
      'Mother Name': '+1+2',
      'Current Address': '@SUM(A1:A2)',
      'PIN Code': '012345',
      'Account Number': '000012345678',
      'Person with Disability': 'No',
      Score: '0',
      Religion: 'हिंदू',
      'Mobile Number': s.student.mobile,
      'Aadhaar Number': `XXXX-XXXX-${s.aadhaar.slice(-4)}`,
    });
    expect(followUps[0]!['Follow-up Notes']).toBe('-2+3');
    /* Text cells (formatted as Text), never a formula or a number. */
    for (const sheet of SHEETS) expect(book.xml(sheet)).not.toMatch(/<f[ >]/);
    expect(book.xml('Applicants')).toContain('<t xml:space="preserve">000012345678</t>');
    expect(book.xml('Applicants')).toContain(`<t xml:space="preserve">${s.student.mobile}</t>`);
    expect(book.xml('Applicants')).not.toContain('<v>12345678</v>');
    expect(book.text).toContain('numFmtId="49"');
    /* The full Aadhaar number is nowhere. */
    expect(book.text).not.toContain(s.aadhaar);
  });

  it('changes nothing', async () => {
    const s = await makeApplication('FINAL_VERIFIED', { centre, by: admin });
    await addFollowUp(s.student.id, 'CALLED', 'note');
    await makeAccount();
    const before = await snapshot();
    await exported();
    await exported({ search: 'Asha', sortBy: 'name', sortOrder: 'ASC' });
    expect(await snapshot()).toEqual(before);
  });

  it('is for signed-in panel users only, who all see the same applicants; never the Trash or a deleted account', async () => {
    const kept = await makeApplication('SUBMITTED', { centre });
    const trashed = await makeAccount();
    const deleted = await makeAccount();
    expect((await request('delete', `/manage/applicants/${trashed.id}`, admin.token)).status).toBe(200);
    await pool.query(`UPDATE student_accounts SET deleted_at = now() WHERE id = $1`, [deleted.id]);

    const asViewer = await exported({}, viewer.token);
    expect(asViewer.ids).toEqual([kept.student.id]);
    expect(asViewer.summary['Exported by']).toBe('Read Only');
    expect((await exported()).ids).toEqual([kept.student.id]);

    expect((await get('/manage/applicants.xlsx')).status).toBe(401);
    expect((await get('/manage/applicants.xlsx', kept.student.token)).status).toBe(401);
    expect((await get('/manage/applicants.xlsx', 'not-a-token')).status).toBe(401);
    await pool.query(`UPDATE panel_users SET is_active = false WHERE id = $1`, [viewer.id]);
    expect((await get('/manage/applicants.xlsx', viewer.token)).status).toBe(401);
    /* Applicant IDs given by the browser are not taken: only the query of the list. */
    expect((await get(`/manage/applicants.xlsx?ids=${UNKNOWN_ID}`, admin.token)).status).toBe(200);
    expect((await exported({ ids: trashed.id } as Record<string, string>)).ids).toEqual([kept.student.id]);
  });

  it('is named for the day in India', () => {
    expect(applicantsFileName(new Date('2026-12-07T20:00:00Z'))).toBe('EDP_All_Applicants_2026-12-08.xlsx');
    expect(applicantsFileName(new Date('2026-01-05T06:00:00Z'))).toBe('EDP_All_Applicants_2026-01-05.xlsx');
  });
});
