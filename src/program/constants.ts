/* What the Entrepreneurship Development Program is made of: names, kinds of masters, steps and where a form is. */
export const PROGRAM_TITLE = 'Entrepreneurship Development Program';
/* The same in capitals, as the portal's header shows it. */
export const PROGRAM_NAME = 'ENTREPRENEURSHIP DEVELOPMENT PROGRAM';
/* The prefix of registration IDs (EDP-000001) and batch codes (EDP-B-0001). */
export const CODE_PREFIX = 'EDP';
export const ORGANISATION = 'Sumago Infotech Pvt. Ltd.';

/* ---------------------------------------------------------------------------------------------------------- dropdowns */

/* A "linked" kind's value in a form is the choice's id; any other kind's is its code. */
export const LINKED_KINDS = ['CASTE', 'EDUCATION', 'REGION', 'BLOOD_GROUP'] as const;
export const PROGRAM_KINDS = [
  ...LINKED_KINDS,
  'RELIGION',
  'GENDER',
  'MARITAL_STATUS',
  'EDUCATIONAL_STATUS',
  'GRADING_TYPE',
  'CGPA_SCALE',
  'QUALIFICATION_CLASS',
  'TECHNOLOGY',
] as const;
export type ProgramKind = (typeof PROGRAM_KINDS)[number];
export const isLinkedKind = (kind: string) => (LINKED_KINDS as readonly string[]).includes(kind);
export const isProgramKind = (kind: string): kind is ProgramKind => (PROGRAM_KINDS as readonly string[]).includes(kind);
/* Their choices are renamed or switched on and off, never added or deleted: the score is checked by these codes. */
export const FIXED_KINDS: readonly string[] = ['GRADING_TYPE'];
/* Castes and religions are shown by their Marathi name; everything else by the English one. */
export const MARATHI_KINDS: readonly string[] = ['CASTE', 'RELIGION'];

/* The form fields whose choices are a kind (District and Center Name have lists of their own, Disability is Yes / No). */
export const FIELD_KIND: Record<string, ProgramKind> = {
  caste_id: 'CASTE',
  education_id: 'EDUCATION',
  region_id: 'REGION',
  religion: 'RELIGION',
  gender: 'GENDER',
  marital_status: 'MARITAL_STATUS',
  blood_group_id: 'BLOOD_GROUP',
  educational_status: 'EDUCATIONAL_STATUS',
  grading_type: 'GRADING_TYPE',
  cgpa_scale: 'CGPA_SCALE',
  qualification_class: 'QUALIFICATION_CLASS',
  technology: 'TECHNOLOGY',
};
export const YES_NO = ['Yes', 'No'] as const;

/* Longest names and orders of every master. */
export const NAME_MAX = 150;
export const ORDER_MAX = 9999;

/* ---------------------------------------------------------------------------------------------------------------- form */

export const FIELD_TYPES = [
  'TEXT',
  'TEXTAREA',
  'EMAIL',
  'MOBILE',
  'URL',
  'NUMBER',
  'DATE',
  'TIME',
  'MONTH',
  'YEAR',
  'DROPDOWN',
  'RADIO',
  'CHECKBOXES',
  'YES_NO',
  'CONSENT',
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];
export const DOCUMENT_KINDS = ['DOCUMENT', 'VIDEO'] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

/* An own field's key is x_<slug>; its choices are the kind FIELD:x_<slug>. */
export const CUSTOM_KEY_PREFIX = 'x_';
export const CUSTOM_SLUG_MAX = 40;
export const fieldOptionKind = (key: string) => `FIELD:${key}`;
/* The longest value of any field, and the most values of one save. */
export const FORM_VALUE_MAX = 2000;
export const FORM_VALUES_MAX = 200;

export type Form = Record<string, string>;
export type Step = 1 | 2;

/* -------------------------------------------------------------------------------------------------- how far a student got */

export const STAGES = {
  OTP_PENDING: 'Account created – OTP not verified',
  VERIFIED: 'OTP verified – form not started',
  BASIC_DONE: 'Step 1 filled (Basic Details)',
  MAIN_DONE: 'Step 2 filled (Main Form)',
  SUBMITTED: 'Form submitted',
} as const;
export type Stage = keyof typeof STAGES;

/*
 * The follow-up statuses are a list of the Masters (Dropdown lists → Follow-up status): the program team adds, renames,
 * switches off and deletes them. A follow-up keeps the choice's code; a deleted one still shows its name.
 */
export const FOLLOW_UP_KIND = 'FOLLOW_UP_STATUS';
/* The lists of the panel itself, not of the form, with their names. */
export const PANEL_KINDS: readonly { kind: string; name: string }[] = [{ kind: FOLLOW_UP_KIND, name: 'Follow-up status' }];
export const isPanelKind = (kind: string) => PANEL_KINDS.some((k) => k.kind === kind);

/* ---------------------------------------------------------------------------------------------------------- verification */

/*
 * A submitted form, in the panel (there is no approval by officers in this program): the program team verifies each uploaded
 * document, then gives the form its final verification (it can be taken back while the student is in no batch), and puts
 * finally verified students into a batch. While the setting "rejection" is on, a form can be sent back to the candidate to
 * correct (program/returns): it is with them until they resubmit it.
 *
 * Where a submitted form is, as the list's "approval" filter and the summary count it:
 */
export const REVIEW_STATES = {
  AWAITING: 'Submitted: awaiting verification',
  WITH_CANDIDATE: 'Sent back to the candidate',
  FINAL_VERIFIED: 'Final verified: waiting for a batch',
  IN_BATCH: 'In a batch',
} as const;
export type ReviewState = keyof typeof REVIEW_STATES;
export const APPROVAL_FILTERS = Object.keys(REVIEW_STATES) as [ReviewState, ...ReviewState[]];
export type ApprovalFilter = ReviewState;
/* A final verification, or one taken back. */
export type VerificationAction = 'VERIFY' | 'UNVERIFY';
/* The "Stage of application" filter: how far the form got, then where the submitted form is. */
export const APPLICATION_STAGES = {
  OTP_PENDING: 'OTP pending',
  VERIFIED: 'Account verified',
  BASIC_DONE: 'Step 1 filled',
  MAIN_DONE: 'Step 2 filled',
  ...REVIEW_STATES,
} as const;
export type ApplicationStage = keyof typeof APPLICATION_STAGES;

/* --------------------------------------------------------------------------------------------------------------- batches */

export const BATCH_SIZE = { MIN: 1, MAX: 100, DEFAULT: 30 } as const;
export const BATCH_NAME_MAX = 120;
export const DELIVERY_MODES = ['OFFLINE', 'ONLINE', 'BLENDED'] as const;
export type DeliveryMode = (typeof DELIVERY_MODES)[number];
