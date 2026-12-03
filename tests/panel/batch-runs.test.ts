import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { one, pool } from '../../src/db/pool';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { makeApplication, makeBatch, makeCentre, makePanelUser, PASSWORD, type TestPanelUser } from '../helpers/factory';
import { audits, detailsOf, fieldsOf, get, post } from './helpers';

/* Starting and ending a batch (POST /manage/batches/:id/start and /end), confirmed with the e-mail and password. */
let admin: TestPanelUser;
let viewer: TestPanelUser;
let centre: string;
let batchId: string;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN', { name: 'Program Verifier' });
  viewer = await makePanelUser('VIEWER');
  centre = await makeCentre({ name: 'Nashik Center', code: 'NC-1' });
  batchId = await makeBatch({ centre, by: admin, size: 2 });
  await makeApplication('IN_BATCH', { centre, by: admin, batch: batchId });
  await makeApplication('IN_BATCH', { centre, by: admin, batch: batchId });
});
afterAll(closeDatabase);

/* Now: the batch was made a moment ago, and a batch cannot start before it was made. */
const justNow = () => new Date().toISOString();
const confirm = (over: object = {}, who: TestPanelUser = admin) => ({ email: who.email, password: PASSWORD, at: justNow(), ...over });
const start = (body: object = confirm(), token = admin.token, id = batchId) => post(`/manage/batches/${id}/start`, token, body);
const end = (body: object = confirm(), token = admin.token) => post(`/manage/batches/${batchId}/end`, token, body);
const runOf = async (id = batchId) => (await get(`/manage/batches/${id}`, admin.token)).body.data;

describe('starting and ending a batch', () => {
  it('starts a batch that has students, at the given time, and ends it after it', async () => {
    let b = await runOf();
    expect(b.run).toEqual({ status: 'NOT_STARTED', ready: true, started_at: null, started_by: null, ended_at: null, ended_by: null });
    expect(b.runs).toEqual([]);
    const startedAt = justNow();
    let res = await start(confirm({ at: startedAt }));
    expect(res.status).toBe(200);
    expect(res.body.data.run).toMatchObject({ status: 'ONGOING', started_by: 'Program Verifier', ended_at: null });
    expect(new Date(res.body.data.run.started_at).toISOString()).toBe(startedAt);
    /* Only once. */
    expect((await start()).status).toBe(409);
    /* The list shows it too. */
    const listed = (await get('/manage/batches', admin.token)).body.data.find((x: { id: string }) => x.id === batchId);
    expect(listed.run.status).toBe('ONGOING');

    /* Not before it started. */
    res = await end(confirm({ at: new Date(Date.parse(startedAt) - 60_000).toISOString() }));
    expect([res.status, detailsOf(res)]).toEqual([422, [{ field: 'body.at', message: 'The end cannot be before the batch started.' }]]);
    const endedAt = new Date().toISOString();
    res = await end(confirm({ at: endedAt }));
    expect(res.status).toBe(200);
    expect(res.body.data.run).toMatchObject({ status: 'ENDED', ended_by: 'Program Verifier' });
    expect((await end()).status).toBe(409);

    /* The history keeps both, oldest first. */
    b = await runOf();
    expect(b.runs.map((r: { action: string; by: string; at: string }) => [r.action, r.by, new Date(r.at).toISOString()])).toEqual([
      ['START', 'Program Verifier', startedAt],
      ['END', 'Program Verifier', endedAt],
    ]);
    /* Each is audited. */
    expect((await audits('edp.batch.start')).map((a) => a.resource_id)).toEqual([batchId]);
    expect((await audits('edp.batch.end')).map((a) => a.resource_id)).toEqual([batchId]);
  });

  it('never starts a batch without students', async () => {
    const empty = await makeBatch({ centre, by: admin, size: 2 });
    expect((await runOf(empty)).run).toMatchObject({ status: 'NOT_STARTED', ready: false });
    const res = await start(confirm(), admin.token, empty);
    expect([res.status, res.body.message]).toEqual([409, 'A batch without students cannot start.']);
    expect((await runOf(empty)).runs).toEqual([]);
    expect(await audits('edp.batch.start')).toEqual([]);
  });

  it('asks the e-mail and password of the signed-in user, and keeps them signed in when they are wrong', async () => {
    const other = await makePanelUser('ADMIN');
    for (const body of [confirm({ password: 'wrong-password' }), confirm({ email: other.email })]) {
      const res = await start(body);
      expect(res.status).toBe(422);
      expect(detailsOf(res)).toEqual([
        { field: 'body.password', message: 'The email or password is not right. Enter the ones you are signed in with.' },
      ]);
    }
    expect((await runOf()).run.status).toBe('NOT_STARTED');
    /* The e-mail in any case. */
    expect((await start(confirm({ email: admin.email.toUpperCase() }))).status).toBe(200);
  });

  it('refuses a time in the future or before the batch was made, missing fields, and a viewer', async () => {
    let res = await start(confirm({ at: new Date(Date.now() + 86_400_000).toISOString() }));
    expect(detailsOf(res)).toEqual([{ field: 'body.at', message: 'The start cannot be in the future.' }]);
    res = await start(confirm({ at: '2020-01-01T10:00:00.000Z' }));
    expect(detailsOf(res)).toEqual([{ field: 'body.at', message: 'The start cannot be before the batch was created.' }]);
    res = await start({ email: admin.email });
    expect(res.status).toBe(422);
    expect(fieldsOf(res)).toEqual(['body.at', 'body.password']);
    expect((await start(confirm({}, viewer), viewer.token)).status).toBe(403);
    expect((await end()).status).toBe(409);
    expect((await runOf()).runs).toEqual([]);
  });

  it('keeps the history as it was written', async () => {
    await start();
    await expect(pool.query(`UPDATE batch_runs SET actor_name = 'Someone else'`)).rejects.toThrow(/append-only/);
    expect((await one<{ n: number }>(`SELECT count(*)::int AS n FROM batch_runs`))!.n).toBe(1);
  });
});
