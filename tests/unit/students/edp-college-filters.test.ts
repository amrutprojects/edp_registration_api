/* College Name on the EDP form, and the query of the tracking panel's Applications filters. */
import { manageListQuery, mainStep } from '../../../src/modules/students/edp/edp.validation';

const ID = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;
const step2 = (over: Record<string, string> = {}) => ({
  region_id: ID(1),
  technology: 'T03',
  education_id: ID(2),
  centre_id: ID(3),
  qualification_name: 'Bachelor of Commerce',
  qualification_stream: 'Commerce',
  qualification_board: 'Savitribai Phule Pune University',
  qualification_completed_on: '2023-05-31',
  grading_type: 'PERCENTAGE',
  cgpa_scale: '',
  score: '72.5',
  qualification_class: 'First Class',
  ...over,
});

describe('College Name on step 2', () => {
  it('is optional: a form without it (saved before the field existed) or with it blank completes the step', () => {
    expect(mainStep.safeParse(step2()).success).toBe(true);
    const blank = mainStep.safeParse(step2({ college_name: '   ' }));
    expect(blank.success && blank.data.college_name).toBe('');
  });

  it('is kept trimmed, with runs of spaces made one', () => {
    const r = mainStep.safeParse(step2({ college_name: '  Fergusson \t  College ' }));
    expect(r.success && r.data.college_name).toBe('Fergusson College');
  });

  it('takes at most 200 characters and no control characters', () => {
    const long = mainStep.safeParse(step2({ college_name: 'A'.repeat(201) }));
    expect(!long.success && long.error.issues[0]!.message).toBe('College name must be at most 200 characters');
    expect(mainStep.safeParse(step2({ college_name: 'A'.repeat(200) })).success).toBe(true);
    expect(mainStep.safeParse(step2({ college_name: 'ABC\u0000College' })).success).toBe(false);
  });
});

describe('Applications list filters (query)', () => {
  it('treats blank filters as none', () => {
    const q = manageListQuery.parse({ name: ' ', mobile: '', district_id: '', caste_id: '', technology: '', centre_id: '', college: '  ' });
    expect(q).toMatchObject({ name: undefined, mobile: undefined, district_id: undefined, college: undefined, technology: undefined });
  });

  it('keeps the digits of a mobile number (a whole one pasted with +91 or 0 as its ten digits) and collapses spaces in text', () => {
    expect(manageListQuery.parse({ mobile: '77678' }).mobile).toBe('77678');
    expect(manageListQuery.parse({ mobile: '+91 77678-41795' }).mobile).toBe('7767841795');
    expect(manageListQuery.parse({ mobile: '07767841795' }).mobile).toBe('7767841795');
    expect(manageListQuery.parse({ college: '  Fergusson   College ', name: ' Asha  Patil' })).toMatchObject({
      college: 'Fergusson College',
      name: 'Asha Patil',
    });
  });

  it('takes ids in any case and refuses what is not a choice', () => {
    expect(manageListQuery.parse({ district_id: ID(1).toUpperCase() }).district_id).toBe(ID(1));
    expect(manageListQuery.safeParse({ district_id: 'Pune' }).success).toBe(false);
    expect(manageListQuery.safeParse({ technology: 'T99' }).success).toBe(false);
    expect(manageListQuery.parse({ technology: 'T03' }).technology).toBe('T03');
    expect(manageListQuery.safeParse({ mobile: 'abc' }).success).toBe(false);
  });
});
