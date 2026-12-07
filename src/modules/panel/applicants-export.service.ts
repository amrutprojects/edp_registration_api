import { Readable } from 'node:stream';
import type { Response } from 'express';
import { env } from '../../config/env';
import { rows, transaction, type Db } from '../../db/pool';
import type { PanelUser } from '../../http/auth';
import { maskAadhaar } from '../../lib/aadhaar';
import { XLSX_MIME, xlsx, type XlsxSheet, type XlsxValue } from '../../lib/xlsx';
import {
  APPLICATION_STAGES,
  FOLLOW_UP_KIND,
  REVIEW_STATES,
  STAGES,
  type ApplicationStage,
  type VerificationAction,
} from '../../program/constants';
import { loadProgram, shownName, type Program, type ProgramDocument } from '../../program/masters';
import {
  answersOf,
  dateOf,
  dateTimeOf,
  day,
  deletedOwnFields,
  documentColumns,
  fieldColumns,
  MISSING,
  orMissing,
  referenceMaps,
  storedValues,
  timeOf,
  type ReferenceMaps,
} from './export-common';
import { disposition, send } from './files.service';
import { followUpLabel } from './follow-ups.service';
import { findAllStudents, type ExportStudentRow } from './students.repository';
import { checkDates, type StudentExportQuery } from './students.schemas';

/*
 * Every applicant the tracking panel's list finds with its current filters, search, follow-up filter and order, as an Excel
 * workbook (GET /manage/applicants.xlsx), all pages; never the Trash. Read in one read-only snapshot; nothing is changed.
 *
 * Applicants: one row each: the account, every field of the form (as in the batch export: every active field and any other
 *   one answered, by the field's key; the Aadhaar number masked as on the student's page), where the form is, its
 *   verification, its batch and its latest follow-up.
 * Documents: per applicant, every document asked for now and any other one they uploaded: uploaded or not, verified or not
 *   (document_checks), when and by whom. Never a file name, link, storage path or the file itself.
 * Verification History: what was recorded, oldest first: each document verified or taken back (the audit log), each final
 *   verification or its taking back (verification_events), each time the form was sent back to the candidate and resubmitted
 *   (application_returns).
 * Follow-ups: every follow-up of each applicant, oldest first.
 * Summary: when, by whom, how many applicants, and with which filters.
 */

const yesNo = (v: boolean) => (v ? 'Yes' : 'No');
const verifiedOrNot = (v: boolean) => (v ? 'Verified' : 'Not verified');
const heading = (value: string): XlsxValue => ({ value, style: 'heading' });
const bold = (value: string): XlsxValue => ({ value, style: 'bold' });

/* The file's name: EDP_All_Applicants_<today where the program is run>.xlsx. */
export function applicantsFileName(now = new Date()): string {
  const [d, m, y] = dateOf(now).split('/');
  return `EDP_All_Applicants_${y}-${m}-${d}.xlsx`;
}

/* ----------------------------------------------------------------------------------------------------- related records */

interface FileRow {
  application_id: string;
  document_code: string;
  uploaded_at: Date;
}
interface CheckRow {
  application_id: string;
  document_code: string;
  verified_at: Date;
  by: string | null;
}
interface EventRow {
  application_id: string;
  action: VerificationAction;
  reason: string | null;
  by: string | null;
  at: Date;
}
interface ReturnRow {
  application_id: string;
  reason: string;
  by: string;
  at: Date;
  resubmitted_at: Date | null;
}
interface DocumentAuditRow {
  account_id: string;
  action: 'edp.document.verify' | 'edp.document.unverify';
  document_code: string | null;
  by: string | null;
  at: Date;
}
interface FollowUpRow {
  account_id: string;
  label: string;
  note: string | null;
  by: string | null;
  at: Date;
}

/* What the applicants' forms and accounts have besides the form: one query each for all of them (no query per applicant). */
async function relatedRecords(students: ExportStudentRow[], db: Db) {
  const applications = students.flatMap((s) => (s.application_id ? [s.application_id] : []));
  const accounts = students.map((s) => s.id);
  const of = <T extends object>(ids: string[], sql: string) => (ids.length ? rows<T>(sql, [ids], db) : Promise.resolve([]));
  return {
    files: await of<FileRow>(
      applications,
      `SELECT application_id, document_code, uploaded_at FROM application_files WHERE application_id = ANY($1::uuid[])`,
    ),
    checks: await of<CheckRow>(
      applications,
      `SELECT c.application_id, c.document_code, c.verified_at, u.name AS by
       FROM document_checks c LEFT JOIN panel_users u ON u.id = c.verified_by WHERE c.application_id = ANY($1::uuid[])`,
    ),
    events: await of<EventRow>(
      applications,
      `SELECT e.application_id, e.action, e.reason, coalesce(e.actor_name, u.name) AS by, e.created_at AS at
       FROM verification_events e LEFT JOIN panel_users u ON u.id = e.panel_user_id
       WHERE e.application_id = ANY($1::uuid[]) ORDER BY e.seq`,
    ),
    returns: await of<ReturnRow>(
      applications,
      `SELECT application_id, reason, actor_name AS by, created_at AS at, resubmitted_at
       FROM application_returns WHERE application_id = ANY($1::uuid[]) ORDER BY seq`,
    ),
    /* A document verified or taken back is recorded only in the audit log (document_checks holds the current state). */
    documentAudits: await of<DocumentAuditRow>(
      accounts,
      `SELECT l.resource_id AS account_id, l.action, l.details ->> 'document' AS document_code, u.name AS by, l.created_at AS at
       FROM audit_logs l LEFT JOIN panel_users u ON u.id = l.actor_id AND l.actor_kind = 'PANEL'
       WHERE l.resource = 'student_account' AND l.resource_id = ANY($1::text[])
         AND l.action IN ('edp.document.verify', 'edp.document.unverify')
       ORDER BY l.id`,
    ),
    followUps: await of<FollowUpRow>(
      accounts,
      `SELECT f.account_id, ${followUpLabel('f')} AS label, f.note, u.name AS by, f.created_at AS at
       FROM follow_ups f LEFT JOIN panel_users u ON u.id = f.panel_user_id
       WHERE f.account_id = ANY($1::uuid[]) ORDER BY f.seq`,
    ),
  };
}
type Related = Awaited<ReturnType<typeof relatedRecords>>;

const groupBy = <T>(list: T[], key: (t: T) => string) => {
  const out = new Map<string, T[]>();
  for (const t of list) {
    const k = key(t);
    const group = out.get(k);
    if (group) group.push(t);
    else out.set(k, [t]);
  }
  return out;
};

/* --------------------------------------------------------------------------------------------------------------- sheets */

/* The account's own name, e-mail and mobile number where the form has none yet (e.g. a form not started). */
const ACCOUNT_VALUES: [key: string, of: (s: ExportStudentRow) => string][] = [
  ['first_name', (s) => s.first_name],
  ['last_name', (s) => s.last_name],
  ['email', (s) => s.email],
  ['mobile_number', (s) => s.mobile],
];

function applicantsSheet(students: ExportStudentRow[], fieldsAnswers: ReturnType<typeof formAnswers>): XlsxSheet {
  const { fields, answers } = fieldsAnswers;
  const columns = fieldColumns(fields, answers);
  const header = [
    'Sr. No.',
    'Applicant ID',
    'Registration ID',
    'Registration Number',
    ...columns.map((f) => f.labelEn),
    'Account Created Date',
    'OTP Verification Status',
    'OTP Verified Date',
    'Last Login',
    'Step 1 Completion Status',
    'Step 1 Completion Date',
    'Step 2 Completion Status',
    'Step 2 Completion Date',
    'Form Submission Status',
    'Form Submission Date',
    'Current Application Stage',
    'Current Verification Stage',
    'Documents Verification Status',
    'Documents Verified By',
    'Documents Verified Date',
    'Final Verification Status',
    'Final Verified By',
    'Final Verification Date',
    'Batch Name',
    'Batch Assignment Date',
    'Follow-up Status',
    'Last Follow-up Date',
    'Last Follow-up By',
    'Last Follow-up Notes',
  ];
  const body = students.map((s, i): XlsxValue[] => {
    const submitted = s.status === 'SUBMITTED';
    return [
      i + 1,
      s.id,
      orMissing(s.registration_code),
      orMissing(s.registration_number),
      ...columns.map((f) => orMissing(answers[i]!.get(f.key))),
      dateTimeOf(s.created_at),
      s.verified_at ? 'Verified' : 'Not verified',
      dateTimeOf(s.verified_at),
      dateTimeOf(s.last_login_at),
      s.basic_completed_at ? 'Completed' : 'Not completed',
      dateTimeOf(s.basic_completed_at),
      s.main_completed_at ? 'Completed' : 'Not completed',
      dateTimeOf(s.main_completed_at),
      submitted ? 'Submitted' : 'Not submitted',
      dateTimeOf(s.submitted_at),
      STAGES[s.stage],
      submitted ? REVIEW_STATES[s.review_state] : MISSING,
      s.documents_verified_at ? 'Verified' : submitted ? 'Not verified' : MISSING,
      orMissing(s.documents_verified_at ? s.documents_verified_by_name : null),
      dateTimeOf(s.documents_verified_at),
      s.final_verified_at ? 'Final verified' : submitted ? 'Not final verified' : MISSING,
      orMissing(s.final_verified_at ? s.final_verified_by_name : null),
      dateTimeOf(s.final_verified_at),
      orMissing(s.batch_name),
      dateTimeOf(s.batch_id ? s.batch_created_at : null),
      s.follow_up_status ? (s.follow_up_label ?? s.follow_up_status) : 'Not followed up yet',
      dateTimeOf(s.follow_up_at),
      orMissing(s.follow_up_status ? s.follow_up_by : null),
      orMissing(s.follow_up_note),
    ];
  });
  return { name: 'Applicants', rows: [header.map(heading), ...body], freezeRows: 1 };
}

/* Who an applicant is in the sheets after the first: ID, registration ID, name. */
const who = (s: ExportStudentRow): XlsxValue[] => [s.id, orMissing(s.registration_code), s.full_name];

function documentsSheet(program: Program, students: ExportStudentRow[], related: Related): XlsxSheet {
  const files = groupBy(related.files, (f) => f.application_id);
  const checks = new Map(related.checks.map((c) => [`${c.application_id}/${c.document_code}`, c]));
  const body: XlsxValue[][] = [];
  for (const s of students) {
    const mine = s.application_id ? (files.get(s.application_id) ?? []) : [];
    const documents: ProgramDocument[] = documentColumns(
      program,
      mine.map((f) => f.document_code),
    );
    for (const d of documents) {
      const file = mine.find((f) => f.document_code.toUpperCase() === d.code.toUpperCase());
      const check = file ? checks.get(`${s.application_id}/${file.document_code}`) : undefined;
      body.push([
        ...who(s),
        orMissing(s.registration_number),
        d.nameEn,
        d.required ? 'Mandatory' : 'Optional',
        yesNo(!!file),
        file ? verifiedOrNot(!!check) : MISSING,
        dateTimeOf(file?.uploaded_at),
        orMissing(check?.by),
        dateTimeOf(check?.verified_at),
      ]);
    }
  }
  const header = [
    'Applicant ID',
    'Applicant Registration ID',
    'Applicant Name',
    'Registration Number',
    'Document Name',
    'Mandatory / Optional',
    'Upload Status',
    'Verification Status',
    'Uploaded Date',
    'Verified By',
    'Verified Date',
  ];
  return { name: 'Documents', rows: [header.map(heading), ...body], freezeRows: 1 };
}

function historySheet(program: Program, students: ExportStudentRow[], related: Related): XlsxSheet {
  const events = groupBy(related.events, (e) => e.application_id);
  const returns = groupBy(related.returns, (r) => r.application_id);
  const audits = groupBy(related.documentAudits, (a) => a.account_id);
  const AWAITING = REVIEW_STATES.AWAITING;
  const WITH_CANDIDATE = REVIEW_STATES.WITH_CANDIDATE;
  const body: XlsxValue[][] = [];
  for (const s of students) {
    /* [when, order among the same moment, the row] */
    const entries: [Date, number, XlsxValue[]][] = [];
    const push = (
      at: Date,
      stage: string,
      action: string,
      document: string | null,
      before: string,
      after: string,
      by: string | null,
      remarks: string | null,
    ) =>
      entries.push([
        at,
        entries.length,
        [...who(s), stage, action, orMissing(document), before, after, orMissing(by), dateTimeOf(at), orMissing(remarks)],
      ]);
    for (const a of audits.get(s.id) ?? []) {
      const verified = a.action === 'edp.document.verify';
      push(
        a.at,
        'Document verification',
        verified ? 'Document verified' : 'Document verification taken back',
        a.document_code ? program.documentName(a.document_code) : null,
        verifiedOrNot(!verified),
        verifiedOrNot(verified),
        a.by,
        null,
      );
    }
    if (s.application_id) {
      for (const e of events.get(s.application_id) ?? []) {
        const verified = e.action === 'VERIFY';
        push(
          e.at,
          'Final verification',
          verified ? 'Final verified' : 'Final verification taken back',
          null,
          verifiedOrNot(!verified),
          verifiedOrNot(verified),
          e.by,
          e.reason,
        );
      }
      for (const r of returns.get(s.application_id) ?? []) {
        push(r.at, 'Review', 'Sent back to the candidate', null, AWAITING, WITH_CANDIDATE, r.by, r.reason);
        if (r.resubmitted_at)
          push(
            r.resubmitted_at,
            'Review',
            'Resubmitted by the candidate',
            null,
            WITH_CANDIDATE,
            AWAITING,
            `${s.full_name} (candidate)`,
            null,
          );
      }
    }
    entries.sort((x, y) => x[0].getTime() - y[0].getTime() || x[1] - y[1]);
    body.push(...entries.map(([, , row]) => row));
  }
  const header = [
    'Applicant ID',
    'Applicant Registration ID',
    'Applicant Name',
    'Verification Stage',
    'Verification Action',
    'Document Name',
    'Previous Status',
    'New Status',
    'Verified By',
    'Verification Date',
    'Remarks',
  ];
  return { name: 'Verification History', rows: [header.map(heading), ...body], freezeRows: 1 };
}

function followUpsSheet(students: ExportStudentRow[], related: Related): XlsxSheet {
  const followUps = groupBy(related.followUps, (f) => f.account_id);
  const body = students.flatMap((s) =>
    (followUps.get(s.id) ?? []).map((f): XlsxValue[] => [
      ...who(s),
      f.label,
      dateOf(f.at),
      timeOf(f.at),
      orMissing(f.note),
      orMissing(f.by),
      dateTimeOf(f.at),
    ]),
  );
  const header = [
    'Applicant ID',
    'Applicant Registration ID',
    'Applicant Name',
    'Follow-up Status',
    'Follow-up Date',
    'Follow-up Time',
    'Follow-up Notes',
    'Created By',
    'Created Date',
  ];
  return { name: 'Follow-ups', rows: [header.map(heading), ...body], freezeRows: 1 };
}

/* The filters the list had, as people read them (none = every applicant). */
function filterLines(program: Program, refs: ReferenceMaps, q: StudentExportQuery): [string, string][] {
  const option = (kind: string, id: string | undefined) => {
    const o = id ? program.allOf(kind).find((x) => x.id === id.toLowerCase()) : undefined;
    return o ? shownName(o) : (id ?? '');
  };
  const stage = (code: string | undefined) => (code ? (APPLICATION_STAGES[code as ApplicationStage] ?? code) : '');
  const followUp =
    q.follow_up === 'NONE'
      ? 'Not followed up yet'
      : q.follow_up
        ? (program.optionName(FOLLOW_UP_KIND, q.follow_up) ?? q.follow_up)
        : '';
  const checked = (v: string | undefined) => (v === 'VERIFIED' ? 'Verified' : v === 'NOT_VERIFIED' ? 'Not verified' : '');
  const lines: [string, string | undefined][] = [
    ['Search', q.search],
    ['Name', q.name],
    ['District', q.district_id ? (refs.districts.get(q.district_id.toLowerCase()) ?? q.district_id) : ''],
    ['Category', option('CASTE', q.caste_id)],
    ['Technology', option('TECHNOLOGY', q.technology_id)],
    ['Centre', q.centre_id ? (refs.centres.get(q.centre_id.toLowerCase()) ?? q.centre_id) : ''],
    ['Stage of application', stage(q.application_stage) || (q.stage ? STAGES[q.stage] : '')],
    ['Approval', q.approval ? REVIEW_STATES[q.approval] : ''],
    ['Documents', checked(q.documents)],
    ['Mobile no.', q.mobile],
    ['Final verification', checked(q.final)],
    ['Start date (account created)', q.created_from ? day(q.created_from) : ''],
    ['End date (account created)', q.created_to ? day(q.created_to) : ''],
    ['Follow-up', followUp],
  ];
  return lines.filter((l): l is [string, string] => !!l[1]);
}

const SORT_LABEL = (q: StudentExportQuery) =>
  q.sortBy === 'name'
    ? q.sortOrder === 'ASC'
      ? 'Alphabetically (A-Z)'
      : 'Alphabetically (Z-A)'
    : q.sortOrder === 'ASC'
      ? 'Date (Old First)'
      : 'Date (New First)';

function summarySheet(
  program: Program,
  refs: ReferenceMaps,
  q: StudentExportQuery,
  total: number,
  user: PanelUser,
  at: Date,
): XlsxSheet {
  const filters = filterLines(program, refs, q);
  return {
    name: 'Summary',
    rows: [
      [bold('Exported on'), `${dateTimeOf(at)} (${env.APP_TIMEZONE})`],
      [bold('Exported by'), user.name],
      [bold('Total applicants exported'), total],
      [bold('Sort'), SORT_LABEL(q)],
      [],
      [bold('Filters')],
      ...(filters.length ? filters.map(([label, value]) => [label, value]) : [['None: every applicant (Trash not included)']]),
    ],
  };
}

/* Every applicant's answers to the fields: the fields that may get a column, and per applicant key → text. */
function formAnswers(
  program: Program,
  students: ExportStudentRow[],
  deleted: Awaited<ReturnType<typeof deletedOwnFields>>,
  refs: ReferenceMaps,
  forms: ReturnType<typeof storedValues>[],
) {
  const fields = [...program.fields, ...deleted];
  const answers = students.map((s, i) => {
    const form = forms[i]!;
    for (const [key, of] of ACCOUNT_VALUES) if (program.field(key)?.isActive && !(form[key] ?? '').trim()) form[key] = of(s);
    return answersOf(program, fields, form, refs, maskAadhaar(s.aadhaar_last4));
  });
  return { fields, answers };
}

/* The workbook, its file name and how many applicants it has. */
export async function applicantsWorkbook(
  q: StudentExportQuery,
  user: PanelUser,
  now = new Date(),
): Promise<{ fileName: string; content: Buffer; total: number }> {
  checkDates(q);
  const sheets = await transaction(async (db) => {
    /* One consistent picture of every record read; and nothing can be written. */
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const students = await findAllStudents(q, db);
    const program = await loadProgram(db);
    const refs = await referenceMaps(db);
    const forms = students.map((s) => storedValues(s.data));
    const deleted = await deletedOwnFields(program, forms, db);
    const related = await relatedRecords(students, db);
    return {
      total: students.length,
      list: [
        applicantsSheet(students, formAnswers(program, students, deleted, refs, forms)),
        documentsSheet(program, students, related),
        historySheet(program, students, related),
        followUpsSheet(students, related),
        summarySheet(program, refs, q, students.length, user, now),
      ],
    };
  });
  return { fileName: applicantsFileName(now), content: await xlsx(...sheets.list), total: sheets.total };
}

/* Sends the workbook as a download; X-Total-Count = how many applicants it has. */
export async function sendApplicantsWorkbook(res: Response, q: StudentExportQuery, user: PanelUser): Promise<void> {
  const { fileName, content, total } = await applicantsWorkbook(q, user);
  res.setHeader('Content-Length', String(content.length));
  res.setHeader('X-Total-Count', String(total));
  await send(res, Readable.from([content]), XLSX_MIME, disposition('attachment', fileName));
}
