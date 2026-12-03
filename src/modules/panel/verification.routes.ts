import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { ok } from '../../http/respond';
import { documentParams, STUDENT_NOT_FOUND, studentParams } from './common';
import { finalVerifyBody, finalVerifySelectedBody, undoFinalVerifyBody, verifyDocumentBody } from './verification.schemas';
import { finalVerify, finalVerifySelected, undoFinalVerify, verifyDocument } from './verification.service';

export const verificationApi = new Api('Panel: verification');
const api = verificationApi;

api.post(
  '/manage/applicants/final-verify-selected',
  {
    auth: 'admin',
    summary:
      'Gives the selected forms their final verification, each with the same optional note; one that cannot be verified is skipped',
    returns: '{ verified, skipped }',
    body: finalVerifySelectedBody,
  },
  async ({ req, res, body }) => {
    const result = await finalVerifySelected(req, panelOf(res), body.ids, body.reason ?? null);
    ok(
      res,
      result,
      result.verified ? `${result.verified} form(s) final verified` : 'None of the selected forms was waiting for verification',
    );
  },
);

api.post(
  '/manage/applicants/:id/final-verify',
  {
    auth: 'admin',
    summary: 'Gives one submitted form, whose uploaded documents are all verified, its final verification (409 says why not)',
    returns: '{ verified: 1 }',
    params: studentParams,
    notFound: STUDENT_NOT_FOUND,
    body: finalVerifyBody,
  },
  async ({ req, res, params, body }) =>
    ok(res, await finalVerify(req, panelOf(res), params.id, body.reason ?? null), 'Final verification done'),
);

api.post(
  '/manage/applicants/:id/final-verify/undo',
  {
    auth: 'admin',
    summary: 'Takes a final verification back, with a reason (3–500 characters), while the student is in no batch',
    returns: '{ verified: 0 }',
    params: studentParams,
    notFound: STUDENT_NOT_FOUND,
    body: undoFinalVerifyBody,
  },
  async ({ req, res, params, body }) =>
    ok(res, await undoFinalVerify(req, panelOf(res), params.id, body.reason), 'Final verification taken back'),
);

api.post(
  '/manage/applicants/:id/documents/:docType/verify',
  {
    auth: 'admin',
    summary: 'Marks an uploaded document as verified, or takes the mark back',
    returns: '{ verified, at, by, documents: { uploaded, verified } }',
    params: documentParams,
    notFound: STUDENT_NOT_FOUND,
    body: verifyDocumentBody,
  },
  async ({ req, res, params, body }) =>
    ok(
      res,
      await verifyDocument(req, panelOf(res), params.id, params.docType, body.verified),
      body.verified ? 'Document marked as verified' : 'Document marked as not verified',
    ),
);
