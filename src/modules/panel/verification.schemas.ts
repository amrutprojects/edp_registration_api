import { z } from 'zod';
import { content } from '../../lib/text';
import { studentIds } from './common';

/*
 * The final verification of a submitted form: an optional note (3 to 500 characters), kept in the form's verification
 * history; the same note is kept for each form of "Final verify selected". Taking a final verification back needs a reason.
 */
export const VERIFICATION_REASON_MIN = 3;
export const VERIFICATION_REASON_MAX = 500;

export const finalVerifyBody = z
  .object({ reason: content('Note', VERIFICATION_REASON_MAX, VERIFICATION_REASON_MIN).optional() })
  .strict();

export const finalVerifySelectedBody = z
  .object({
    ids: studentIds({ max: 500, twice: 'Each student may be selected only once', list: 'ids must be a list' }),
    reason: content('Note', VERIFICATION_REASON_MAX, VERIFICATION_REASON_MIN).optional(),
  })
  .strict();

export const undoFinalVerifyBody = z
  .object({ reason: content('Reason', VERIFICATION_REASON_MAX, VERIFICATION_REASON_MIN) })
  .strict();

export const verifyDocumentBody = z
  .object({
    verified: z.boolean({ required_error: 'verified is required', invalid_type_error: 'verified must be true or false' }),
  })
  .strict();
