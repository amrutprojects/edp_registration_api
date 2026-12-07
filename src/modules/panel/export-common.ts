import { env } from '../../config/env';
import { rows, type Db } from '../../db/pool';
import { CUSTOM_KEY_PREFIX, type Form } from '../../program/constants';
import { fieldText, namesOf } from '../../program/form';
import type { Program, ProgramDocument, ProgramField } from '../../program/masters';

/*
 * What the Excel exports of the panel share (a batch's students, all applicants): how a form's answers are read and written,
 * which fields and documents get a column, and how dates are written. Answers are matched by the field's key and files by the
 * document's code, never by their labels, so a renamed field keeps its answers.
 */

/* A missing value. */
export const MISSING = '-';

/* A stored value as text: text as it is, a number or yes/no as written (0 and false are values), anything else none. */
function textOf(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

/* A form as it is stored, every value as text. */
export const storedValues = (data: Record<string, unknown> | null): Form =>
  Object.fromEntries(Object.entries(data ?? {}).map(([k, v]) => [k, textOf(v)]));

/* Anything but empty or blank text is an answer. */
export const answered = (text: string | null | undefined) => (text ?? '').trim() !== '';
/* A value, or - when there is none. */
export const orMissing = (text: string | null | undefined) => (answered(text) ? text! : MISSING);

/* A day YYYY-MM-DD as DD/MM/YYYY; anything else as it is. */
export const day = (iso: string | null | undefined): string => {
  const m = iso ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso) : null;
  return m ? `${m[3]}/${m[2]}/${m[1]}` : orMissing(iso);
};

/* A moment as the program reads it (APP_TIMEZONE): DD/MM/YYYY, HH:mm (24 hours), or both. */
const parts = (d: Date) => {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: env.APP_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const of = (t: string) => f.find((p) => p.type === t)?.value ?? '';
  return { date: `${of('day')}/${of('month')}/${of('year')}`, time: `${of('hour')}:${of('minute')}` };
};
export const dateOf = (d: Date | null | undefined) => (d ? parts(d).date : MISSING);
export const timeOf = (d: Date | null | undefined) => (d ? parts(d).time : MISSING);
export const dateTimeOf = (d: Date | null | undefined) => (d ? `${parts(d).date} ${parts(d).time}` : MISSING);

/* The names of every centre and district, read once for all the forms of an export. */
export async function referenceMaps(db: Db) {
  const [centres, districts] = await Promise.all([
    rows<{ id: string; name: string }>(`SELECT id::text, name FROM centres`, [], db),
    rows<{ id: string; name: string }>(`SELECT id::text, name FROM districts`, [], db),
  ]);
  return {
    centres: new Map(centres.map((c) => [c.id, c.name])),
    districts: new Map(districts.map((d) => [d.id, d.name])),
  };
}
export type ReferenceMaps = Awaited<ReturnType<typeof referenceMaps>>;

/* Own fields deleted in Masters → Form fields (the program does not load them) that one of these forms still answers. */
export function deletedOwnFields(program: Program, forms: Form[], db: Db): Promise<ProgramField[]> {
  const keys = [...new Set(forms.flatMap((f) => Object.keys(f).filter((k) => k.startsWith(CUSTOM_KEY_PREFIX))))].filter(
    (k) => !program.field(k) && forms.some((f) => answered(f[k])),
  );
  return keys.length
    ? rows<ProgramField>(
        `SELECT id, key, step, type, label_en AS "labelEn", label_mr AS "labelMr", required, is_active AS "isActive",
                display_order AS "displayOrder", is_custom AS "isCustom", help_en AS "helpEn", help_mr AS "helpMr", validation,
                true AS "isDeleted"
         FROM program_fields WHERE deleted_at IS NOT NULL AND is_custom AND key = ANY($1::text[])`,
        [keys],
        db,
      )
    : Promise.resolve([]);
}

/*
 * Every field's answer of one form as the student's page shows it (names of choices, the Aadhaar number masked), a date as
 * DD/MM/YYYY; '' = none.
 */
export function answersOf(
  program: Program,
  fields: ProgramField[],
  form: Form,
  refs: ReferenceMaps,
  aadhaarMasked: string | null,
): Map<string, string> {
  /* As uuid_or_null reads them: in any case of letters. */
  const names = namesOf(program, form, {
    centre: refs.centres.get((form.centre_id ?? '').trim().toLowerCase()) ?? null,
    district: refs.districts.get((form.district_id ?? '').trim().toLowerCase()) ?? null,
  });
  return new Map(
    fields.map((f) => {
      const text = fieldText(program, f, form, names, aadhaarMasked);
      return [f.key, f.type === 'DATE' && /^\d{4}-\d{2}-\d{2}$/.test(text) ? day(text) : text];
    }),
  );
}

/* The columns of the fields: in the form's order, every active field, and any other that one of these forms answered. */
export function fieldColumns(fields: ProgramField[], answers: Map<string, string>[]): ProgramField[] {
  return fields
    .map((f, i) => ({ f, i }))
    .sort((a, b) => a.f.step - b.f.step || a.f.displayOrder - b.f.displayOrder || a.i - b.i)
    .map(({ f }) => f)
    .filter((f) => (f.isActive && !f.isDeleted) || answers.some((a) => answered(a.get(f.key))));
}

/* The documents: the ones asked for now, then any other that one of these forms has a file of, in order. */
export function documentColumns(program: Program, uploadedCodes: Iterable<string>): ProgramDocument[] {
  const order = program.documentOrder();
  const codes = new Set([...program.documents().map((d) => d.code), ...uploadedCodes]);
  return [...codes].flatMap((c) => program.document(c) ?? []).sort((a, b) => (order.get(a.code) ?? 0) - (order.get(b.code) ?? 0));
}
