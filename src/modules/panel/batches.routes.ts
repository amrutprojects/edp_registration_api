import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { created, ok } from '../../http/respond';
import { XLSX_MIME } from '../../lib/xlsx';
import { sendBatchWorkbook } from './batch-export.service';
import { batchListQuery, batchParams, batchRunBody, createBatchBody, updateBatchBody } from './batches.schemas';
import { batch, createBatch, endBatch, listBatches, startBatch, updateBatch } from './batches.service';

export const batchesApi = new Api('Panel: batches');
const api = batchesApi;
const NOT_FOUND = 'Batch not found';

api.get(
  '/manage/batches',
  {
    auth: 'panel',
    summary: 'The batches, newest first; search by code, name, center or district',
    returns: 'Batch[], with meta { page, limit, total, totalPages, size: the default batch size }',
    query: batchListQuery,
  },
  async ({ res, query }) => {
    const { items, meta } = await listBatches(query);
    ok(res, items, undefined, meta);
  },
);

api.post(
  '/manage/batches',
  {
    auth: 'admin',
    summary:
      'Makes a batch of final verified students of one district, exactly as many as its batch size',
    returns: 'BatchDetail',
    body: createBatchBody,
    status: 201,
  },
  async ({ req, res, body }) =>
    created(res, await createBatch(req, panelOf(res), body), 'Batch created'),
);

api.get(
  '/manage/batches/:id',
  { auth: 'panel', summary: 'One batch with its students', returns: 'BatchDetail', params: batchParams, notFound: NOT_FOUND },
  async ({ res, params }) => ok(res, await batch(params.id)),
);

api.get(
  '/manage/batches/:id/students.xlsx',
  {
    auth: 'panel',
    summary:
      'The batch and all its students as an Excel workbook (<batch name>_Students.xlsx): every active field of the form, ' +
      'any other one they answered, and per document Yes / No (uploaded or not)',
    file: XLSX_MIME,
    params: batchParams,
    notFound: NOT_FOUND,
  },
  ({ res, params }) => sendBatchWorkbook(res, params.id),
);

api.patch(
  '/manage/batches/:id',
  {
    auth: 'admin',
    summary: 'Changes the name, center, dates, delivery mode or technology of a batch (its students are fixed)',
    returns: 'BatchDetail',
    params: batchParams,
    notFound: NOT_FOUND,
    body: updateBatchBody,
  },
  async ({ req, res, params, body }) => ok(res, await updateBatch(req, panelOf(res), params.id, body), 'Batch saved'),
);

api.post(
  '/manage/batches/:id/start',
  {
    auth: 'admin',
    limited: true,
    summary:
      'Starts the batch at the given date and time; the e-mail and password of the signed-in user confirm it (422 when wrong)',
    returns: 'BatchDetail',
    params: batchParams,
    notFound: NOT_FOUND,
    body: batchRunBody,
  },
  async ({ req, res, params, body }) => ok(res, await startBatch(req, panelOf(res), params.id, body), 'Batch started'),
);

api.post(
  '/manage/batches/:id/end',
  {
    auth: 'admin',
    limited: true,
    summary:
      'Ends an ongoing batch at the given date and time; the e-mail and password of the signed-in user confirm it (422 when wrong)',
    returns: 'BatchDetail',
    params: batchParams,
    notFound: NOT_FOUND,
    body: batchRunBody,
  },
  async ({ req, res, params, body }) => ok(res, await endBatch(req, panelOf(res), params.id, body), 'Batch ended'),
);
