import { Readable } from 'node:stream';
import type { Response } from 'express';
import { rows, transaction, type Db } from '../../db/pool';
import { AppError } from '../../http/errors';
import { maskAadhaar } from '../../lib/aadhaar';
import { XLSX_MIME, xlsx, type XlsxValue } from '../../lib/xlsx';
import type { DeliveryMode } from '../../program/constants';
import { loadProgram } from '../../program/masters';
import { findBatch, type BatchRow } from './batches.repository';
import {
  answersOf,
  day,
  deletedOwnFields,
  documentColumns,
  fieldColumns,
  MISSING,
  orMissing,
  referenceMaps,
  storedValues,
} from './export-common';
import { disposition, send } from './files.service';

/*
 * A batch's students as an Excel workbook (GET /manage/batches/:id/students.xlsx): the batch's details, then one row per
 * student of the batch (all of them, whatever their stage) with every field of the form and, per document, whether a file
 * was uploaded. Read on each request from what is saved, in one read-only snapshot; nothing is changed.
 *
 * The columns follow the masters as they are now (Masters → Form fields, Masters → Documents): every active field and
 * document, and a switched-off or deleted one that a student of this batch still has an answer or a file of (export-common).
 * A field's answer reads as on the student's page (names of choices, the Aadhaar number masked); a document is only Yes or
 * No: never a file name, link or storage path.
 */

export const DELIVERY_LABEL: Record<DeliveryMode, string> = {
  OFFLINE: 'Offline (classroom)',
  ONLINE: 'Online',
  BLENDED: 'Blended',
};

interface MemberRow {
  id: string;
  data: Record<string, unknown>;
  aadhaar_last4: string | null;
  registration_code: string | null;
  email: string;
}

/* The students of the batch, as its page lists them (by name): every one, at any stage, each once (one form per account). */
const findStudents = (batchId: string, db: Db) =>
  rows<MemberRow>(
    `SELECT p.id, p.data, p.aadhaar_last4, p.registration_code, a.email
     FROM applications p JOIN student_accounts a ON a.id = p.account_id AND a.deleted_at IS NULL
     WHERE p.batch_id = $1 AND p.deleted_at IS NULL ORDER BY a.first_name, a.last_name, a.id`,
    [batchId],
    db,
  );

/* Which document each student has a file of (the code only: nothing of the file itself). */
const uploadsOf = (applicationIds: string[], db: Db) =>
  applicationIds.length
    ? rows<{ application_id: string; document_code: string }>(
        `SELECT application_id, document_code FROM application_files WHERE application_id = ANY($1::uuid[])`,
        [applicationIds],
        db,
      )
    : Promise.resolve([]);

/* The file's name: the batch's saved name in letters a file name may hold, e.g. Nashik_Batch_1_Students.xlsx. */
export function exportFileName(batchName: string): string {
  const base = [...batchName.normalize('NFC')]
    .map((ch) => {
      const c = ch.codePointAt(0) ?? 0;
      return c < 0x20 || (c >= 0x7f && c <= 0x9f) || '<>:"/\\|?*'.includes(ch) ? '_' : ch;
    })
    .join('')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_.]+|[_.]+$/g, '')
    .slice(0, 100);
  return `${base || 'Batch'}_Students.xlsx`;
}

const bold = (value: string | number): XlsxValue => ({ value, style: 'bold' });
const heading = (value: string): XlsxValue => ({ value, style: 'heading' });

function summaryRows(b: BatchRow, students: number): XlsxValue[][] {
  return [
    [bold('Batch name'), b.name],
    [bold('Centre'), b.centre_code ? `${b.centre_name} (${b.centre_code})` : b.centre_name],
    [bold('Start date'), day(b.start_date)],
    [bold('End date'), day(b.end_date)],
    [bold('Delivery mode'), DELIVERY_LABEL[b.delivery_mode] ?? b.delivery_mode],
    [bold('Technology'), b.technology_name ? `${b.technology_name} (${b.technology_code})` : MISSING],
    [bold('Total students in this batch'), students],
  ];
}

/* The workbook of a batch and its file name; 404 for a batch that does not exist (or was deleted). */
export async function batchWorkbook(batchId: string): Promise<{ fileName: string; content: Buffer }> {
  const sheet = await transaction(async (db) => {
    /* One consistent picture of the batch, its students, the masters and the files; and nothing can be written. */
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const b = await findBatch(batchId, db);
    if (!b) throw AppError.notFound('Batch not found');
    const students = await findStudents(batchId, db);
    const program = await loadProgram(db);
    const forms = students.map((s) => storedValues(s.data));
    const fields = [...program.fields, ...(await deletedOwnFields(program, forms, db))];
    const uploads = await uploadsOf(
      students.map((s) => s.id),
      db,
    );
    const refs = await referenceMaps(db);

    /* Every field's answer of every student, as their page shows it ('' = none). */
    const answers = students.map((s, i) => {
      const form = forms[i]!;
      /* As on the student's page: the sign-in e-mail when the form has none of its own. */
      if (program.field('email')?.isActive) form.email ||= s.email;
      return answersOf(program, fields, form, refs, maskAadhaar(s.aadhaar_last4));
    });

    const uploaded = new Set(uploads.map((u) => `${u.application_id}/${u.document_code}`));
    const fieldCols = fieldColumns(fields, answers);
    const documentCols = documentColumns(
      program,
      uploads.map((u) => u.document_code),
    );
    const header = ['Sr. No.', 'Registration ID', ...fieldCols.map((f) => f.labelEn), ...documentCols.map((d) => d.nameEn)];
    const body = students.map((s, i): XlsxValue[] => [
      i + 1,
      orMissing(s.registration_code),
      ...fieldCols.map((f) => orMissing(answers[i]!.get(f.key))),
      ...documentCols.map((d) => (uploaded.has(`${s.id}/${d.code}`) ? 'Yes' : 'No')),
    ]);
    return {
      name: b.name,
      rows: [...summaryRows(b, students.length), [], [bold('Students in this batch')], header.map(heading), ...body],
    };
  });
  return { fileName: exportFileName(sheet.name), content: await xlsx({ name: 'Students', rows: sheet.rows }) };
}

/* Sends the workbook as a download. */
export async function sendBatchWorkbook(res: Response, batchId: string): Promise<void> {
  const { fileName, content } = await batchWorkbook(batchId);
  res.setHeader('Content-Length', String(content.length));
  await send(res, Readable.from([content]), XLSX_MIME, disposition('attachment', fileName));
}
