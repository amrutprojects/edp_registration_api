import { z } from 'zod';
import { AppError } from '../../http/errors';
import { hasControlChars } from '../../lib/text';
import { APPLICATION_STAGES, APPROVAL_FILTERS, STAGES, type ApplicationStage, type Stage } from '../../program/constants';
import { studentFilterFields } from '../../program/filters';
import { given, panelListQuery, searchText } from './common';

const codes = <T extends string>(of: Record<T, string>) => Object.keys(of) as [T, ...T[]];

/* A day of the calendar, YYYY-MM-DD (a day where the program is run: Asia/Kolkata). */
const isRealDay = (v: string) => {
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
};
/* One message a value: the form, else whether the day exists. */
const day = (label: string) =>
  given(
    z
      .string()
      .trim()
      .superRefine((v, ctx) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(v))
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${label} must be a date (YYYY-MM-DD)` });
        else if (!isRealDay(v)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${label} must be a real date` });
      })
      .optional(),
  );

/*
 * The student list: search, the filters of every student list, how far a form got, its approval, its follow-up status and
 * the days the account was created between. Sorted by when the account was created (newest first) or by name.
 */
export const studentListQuery = panelListQuery(['createdAt', 'name'] as const).extend({
  ...studentFilterFields,
  name: searchText('Name'),
  /* How far the form got, then whom it is with. */
  application_stage: given(
    z.enum(codes<ApplicationStage>(APPLICATION_STAGES), { errorMap: () => ({ message: 'Choose a stage' }) }).optional(),
  ),
  stage: given(z.enum(codes<Stage>(STAGES), { errorMap: () => ({ message: 'Choose a stage' }) }).optional()),
  /* The current follow-up status (a code of Masters → Follow-up status); NONE = not followed up yet. */
  follow_up: given(
    z
      .string()
      .trim()
      .max(120, 'Choose a follow-up status')
      .refine((v) => !hasControlChars(v), 'Choose a follow-up status')
      .optional(),
  ),
  /* Where a submitted form is: awaiting verification, with the candidate, final verified, in a batch. */
  approval: given(z.enum(APPROVAL_FILTERS, { errorMap: () => ({ message: 'Choose a stage' }) }).optional()),
  /* Accounts created on or after this day … */
  created_from: day('Start date'),
  /* … and on or before this one. */
  created_to: day('End date'),
});
export type StudentListQuery = z.infer<typeof studentListQuery>;

/* The export of the list (GET /manage/applicants.xlsx): the same filters, search and order, every page. */
export const studentExportQuery = studentListQuery.omit({ page: true, limit: true });
export type StudentExportQuery = z.infer<typeof studentExportQuery>;

/* The end date may not be before the start date (checked apart: the documentation needs the query as a plain object). */
export function checkDates(q: Pick<StudentListQuery, 'created_from' | 'created_to'>): void {
  if (q.created_from && q.created_to && q.created_to < q.created_from)
    throw AppError.validation([{ field: 'query.created_to', message: 'End date cannot be before the start date' }]);
}
