import crypto from 'crypto';
import bcrypt from 'bcrypt';
import type { Request } from 'express';
import { AppDataSource } from '../../../config/database.config';
import { AppError } from '../../../shared/errors/app-error';
import { buildMeta, likePattern, toSkipTake } from '../../../shared/utils/pagination';
import { auditService } from '../../audit';
import { mastersService } from '../../masters';
import { TRACKS } from '../student.constants';
import { EDP_FOLLOW_UP_STATUS, EDP_STAGES, type EdpFollowUpStatus, type EdpStage } from './edp.constants';
import { EdpAccount, EdpAdmin, EdpFollowUp } from './edp.entities';
import { signEdpToken } from './edp.security';
import type { FollowUpBody, ManageListQuery, NewUserBody } from './edp.validation';
import { appConfig } from '../../../config/app.config';

const userDto = (u: EdpAdmin) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  role: u.role,
  is_active: u.isActive,
  last_login_at: u.lastLoginAt,
  created_at: u.createdAt,
});

const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 4);

/* Where each student stands, derived in SQL so the list can be filtered and counted by it. */
const STAGE_SQL = `CASE
  WHEN a."emailVerifiedAt" IS NULL THEN 'OTP_PENDING'
  WHEN p."status" = 'SUBMITTED' THEN 'SUBMITTED'
  WHEN p."mainCompletedAt" IS NOT NULL THEN 'MAIN_DONE'
  WHEN p."basicCompletedAt" IS NOT NULL THEN 'BASIC_DONE'
  ELSE 'VERIFIED' END`;

/* The latest follow-up of each account: its current follow-up status (fu.* null = not followed up yet). */
const FROM = `FROM "edp_accounts" a
  LEFT JOIN "edp_applications" p ON p."accountId" = a."id" AND p."isDelete" = false
  LEFT JOIN "students" s ON s."id" = p."studentId" AND s."isDelete" = false
  LEFT JOIN LATERAL (
    SELECT f."status", f."note", f."createdAt", m."name" AS "byName"
    FROM "edp_follow_ups" f LEFT JOIN "edp_admins" m ON m."id" = f."adminId"
    WHERE f."accountId" = a."id" AND f."isDelete" = false
    ORDER BY f."createdAt" DESC, f."id" DESC
    LIMIT 1
  ) fu ON true
  WHERE a."isDelete" = false`;

/*
 * A form value of the student as the panel shows it: from the application, or for a form submitted before migration
 * 1795600000000 (copied into the student register, no registration ID of its own) from the student register. A value
 * that was never given (a key added to the form later, a blank answer) is NULL, so it matches no chosen filter.
 */
const LEGACY = `(p."status" = 'SUBMITTED' AND p."registrationCode" IS NULL AND s."id" IS NOT NULL)`;
const formValue = (key: string, studentColumn: string) =>
  `(CASE WHEN ${LEGACY} THEN ${studentColumn} ELSE nullif(btrim(p."data" ->> '${key}'), '') END)`;
/* College Name compared without regard to capitals and extra spaces: "ABC  college " is "abc college". */
const collegeKey = (sql: string) => `lower(regexp_replace(btrim(${sql}), '[[:space:]]+', ' ', 'g'))`;
const FILTER_VALUE = {
  district: `lower(${formValue('district_id', 's."districtId"::text')})`,
  caste: `lower(${formValue('caste_id', 's."casteId"::text')})`,
  technology: formValue('technology', 's."trackCode"'),
  centre: `lower(${formValue('centre_id', 's."centreId"::text')})`,
  /* The student register has no College Name. */
  college: collegeKey(formValue('college_name', 'NULL')),
};
const FULL_NAME = `(a."firstName" || ' ' || coalesce(a."middleName" || ' ', '') || a."lastName")`;
const SHORT_NAME = `(a."firstName" || ' ' || a."lastName")`;

/* The list's search and filters as SQL conditions (each starting with AND), their values added to `params`. */
function listConditions(q: ManageListQuery, params: unknown[]): string {
  const add = (v: unknown) => `$${params.push(v)}`;
  let where = '';
  if (q.search) {
    const n = add(likePattern(q.search.trim()));
    where += ` AND (${FULL_NAME} ILIKE ${n} OR ${SHORT_NAME} ILIKE ${n} OR a."email" ILIKE ${n}
      OR a."mobile" LIKE ${n} OR p."registrationCode" ILIKE ${n} OR s."code" ILIKE ${n})`;
  }
  if (q.stage) where += ` AND ${STAGE_SQL} = ${add(q.stage)}`;
  if (q.follow_up === 'NONE') where += ` AND fu."status" IS NULL`;
  else if (q.follow_up) where += ` AND fu."status" = ${add(q.follow_up)}`;
  if (q.name) {
    const n = add(likePattern(q.name));
    where += ` AND (${FULL_NAME} ILIKE ${n} OR ${SHORT_NAME} ILIKE ${n})`;
  }
  if (q.mobile) where += ` AND a."mobile" LIKE ${add(likePattern(q.mobile))}`;
  if (q.district_id) where += ` AND ${FILTER_VALUE.district} = ${add(q.district_id)}`;
  if (q.caste_id) where += ` AND ${FILTER_VALUE.caste} = ${add(q.caste_id)}`;
  if (q.technology) where += ` AND ${FILTER_VALUE.technology} = ${add(q.technology)}`;
  if (q.centre_id) where += ` AND ${FILTER_VALUE.centre} = ${add(q.centre_id)}`;
  if (q.college) where += ` AND ${FILTER_VALUE.college} = ${collegeKey(`${add(q.college)}::text`)}`;
  return where;
}

const followUpDto = (f:{ status: string; note: string | null; createdAt: Date; byName: string | null }) => ({
  status: f.status as EdpFollowUpStatus,
  status_label: EDP_FOLLOW_UP_STATUS[f.status as EdpFollowUpStatus],
  note: f.note,
  at: f.createdAt,
  by: f.byName,
});

interface Row {
  id: string;
  firstName: string;
  middleName: string | null;
  lastName: string;
  email: string;
  mobile: string;
  stage: EdpStage;
  createdAt: Date;
  emailVerifiedAt: Date | null;
  lastLoginAt: Date | null;
  basicCompletedAt: Date | null;
  mainCompletedAt: Date | null;
  submittedAt: Date | null;
  lastActivityAt: Date;
  code: string | null;
  registrationNumber: string | null;
  fuStatus: string | null;
  fuNote: string | null;
  fuAt: Date | null;
  fuBy: string | null;
}

/* The EDP tracking panel (edp.sumago.ai/manage): its own sign-in and read-only views over the portal's tables. */
export const edpManageService = {
  async login(email: string, password: string) {
    const admin = await AppDataSource.getRepository(EdpAdmin)
      .createQueryBuilder('m')
      .addSelect('m.passwordHash')
      .where('m.email = :email AND m.isDelete = false', { email })
      .getOne();
    const ok = await bcrypt.compare(password, admin?.passwordHash ?? DUMMY_HASH);
    if (!admin || !ok || !admin.isActive) throw AppError.unauthorized('Incorrect email or password');
    await AppDataSource.getRepository(EdpAdmin).update(admin.id, { lastLoginAt: new Date() });
    const { token, expiresAt } = signEdpToken('edp-admin', admin.id);
    return { token, expires_at: expiresAt, admin: { id: admin.id, name: admin.name, email: admin.email, role: admin.role } };
  },

  /* Tracking panel users (ADMIN / VIEWER), newest first. */
  async users() {
    const rows = await AppDataSource.getRepository(EdpAdmin).find({ where: { isDelete: false }, order: { createdAt: 'DESC', id: 'DESC' } });
    return rows.map(userDto);
  },

  /* Adds a tracking panel user (an ADMIN's action); the email is unique among users. */
  async addUser(req: Request, by: EdpAdmin, body: NewUserBody) {
    const repo = AppDataSource.getRepository(EdpAdmin);
    if (await repo.exists({ where: { email: body.email, isDelete: false } }))
      throw AppError.conflict('A user with this email already exists');
    const passwordHash = await bcrypt.hash(body.password, appConfig.bcryptRounds);
    let saved: EdpAdmin;
    try {
      saved = await repo.save(repo.create({ name: body.name, email: body.email, passwordHash, role: body.role }));
    } catch (err) {
      if ((err as { driverError?: { code?: string } }).driverError?.code === '23505')
        throw AppError.conflict('A user with this email already exists');
      throw err;
    }
    await auditService.record(req, {
      action: 'edp.user.create',
      resource: 'edp_admin',
      resourceId: saved.id,
      actorUserId: null,
      details: { role: saved.role, byEdpAdminId: by.id },
    });
    return userDto(saved);
  },

  /* Activates or deactivates a user (an ADMIN's action); an admin cannot deactivate their own account. */
  async setUserStatus(req: Request, by: EdpAdmin, id: string, isActive: boolean) {
    const repo = AppDataSource.getRepository(EdpAdmin);
    const user = await repo.findOne({ where: { id, isDelete: false } });
    if (!user) throw AppError.notFound('User not found');
    if (user.id === by.id && !isActive) throw AppError.conflict('You cannot deactivate your own account');
    await repo.update(id, { isActive });
    await auditService.record(req, {
      action: 'edp.user.status',
      resource: 'edp_admin',
      resourceId: id,
      actorUserId: null,
      details: { isActive, byEdpAdminId: by.id },
    });
    return userDto({ ...user, isActive });
  },

  /* Students per stage, plus the total, and per current follow-up status (NONE = not followed up yet). */
  async summary() {
    const rows: { stage: EdpStage; n: number }[] = await AppDataSource.query(
      `SELECT ${STAGE_SQL} AS "stage", count(*)::int AS "n" ${FROM} GROUP BY 1`,
    );
    const counts = Object.fromEntries(Object.keys(EDP_STAGES).map((k) => [k, 0])) as Record<EdpStage, number>;
    for (const r of rows) counts[r.stage] = r.n;
    const fuRows: { status: string; n: number }[] = await AppDataSource.query(
      `SELECT coalesce(fu."status", 'NONE') AS "status", count(*)::int AS "n" ${FROM} GROUP BY 1`,
    );
    const followUps = Object.fromEntries(['NONE', ...Object.keys(EDP_FOLLOW_UP_STATUS)].map((k) => [k, 0])) as Record<
      EdpFollowUpStatus | 'NONE',
      number
    >;
    for (const r of fuRows) followUps[r.status as EdpFollowUpStatus | 'NONE'] = r.n;
    return {
      total: rows.reduce((t, r) => t + r.n, 0),
      counts,
      stages: Object.entries(EDP_STAGES).map(([code, label]) => ({ code, label, count: counts[code as EdpStage] })),
      follow_ups: followUps,
    };
  },

  /* A student's follow-ups, newest first (who recorded each, when, the status and the note). */
  async followUps(accountId: string) {
    const exists = await AppDataSource.getRepository(EdpAccount).exists({ where: { id: accountId, isDelete: false } });
    if (!exists) throw AppError.notFound('Student not found');
    const rows: { status: string; note: string | null; createdAt: Date; byName: string | null }[] = await AppDataSource.query(
      `SELECT f."status", f."note", f."createdAt", m."name" AS "byName"
       FROM "edp_follow_ups" f LEFT JOIN "edp_admins" m ON m."id" = f."adminId"
       WHERE f."accountId" = $1 AND f."isDelete" = false
       ORDER BY f."createdAt" DESC, f."id" DESC`,
      [accountId],
    );
    return rows.map(followUpDto);
  },

  /* Records a follow-up (status + optional note) by the signed-in EDP admin; it becomes the student's current status. */
  async addFollowUp(req: Request, admin: EdpAdmin, accountId: string, body: FollowUpBody) {
    const exists = await AppDataSource.getRepository(EdpAccount).exists({ where: { id: accountId, isDelete: false } });
    if (!exists) throw AppError.notFound('Student not found');
    const note = body.note?.trim() || null;
    const saved = await AppDataSource.getRepository(EdpFollowUp).save(
      AppDataSource.getRepository(EdpFollowUp).create({ accountId, status: body.status, note, adminId: admin.id }),
    );
    await auditService.record(req, {
      action: 'edp.follow_up.create',
      resource: 'edp_account',
      resourceId: accountId,
      actorUserId: null,
      details: { followUpId: saved.id, status: body.status, edpAdminId: admin.id, hasNote: !!note },
    });
    return this.followUps(accountId);
  },

  /*
   * The choices of the Applications list's filters. District, Category, Technology and Centre are the masters' (a
   * deactivated centre stays: students may have chosen it). College Name: every name candidates typed on a form the panel
   * lists, blank ones left out, once each however it was capitalised or spaced (shown as most candidates wrote it),
   * A–Z. Its value is the name itself; the list matches it the same way.
   */
  async filters() {
    const masters = await mastersService.loadLookup();
    const [districts, centres, colleges] = await Promise.all([
      AppDataSource.query(
        `SELECT "id", "name" FROM "districts" WHERE "isActive" AND NOT "isDelete" ORDER BY lower("name"), "id"`,
      ) as Promise<{ id: string; name: string }[]>,
      AppDataSource.query(
        `SELECT "id", "name" FROM "edp_centres" WHERE NOT "isDelete" ORDER BY lower("name"), "id"`,
      ) as Promise<{ id: string; name: string }[]>,
      AppDataSource.query(
        `SELECT DISTINCT ON ("key") "name" FROM (
           SELECT lower(v."name") AS "key", v."name", count(*) AS "n"
           FROM (
             SELECT regexp_replace(btrim(p."data" ->> 'college_name'), '[[:space:]]+', ' ', 'g') AS "name"
             FROM "edp_accounts" a JOIN "edp_applications" p ON p."accountId" = a."id" AND p."isDelete" = false
             WHERE a."isDelete" = false
           ) v
           WHERE v."name" <> ''
           GROUP BY 1, 2
         ) g
         ORDER BY "key", "n" DESC, "name"`,
      ) as Promise<{ name: string }[]>,
    ]);
    return {
      districts,
      categories: masters.list('caste').map((c) => ({ id: c.id, name: c.name })),
      technologies: TRACKS.map((t) => ({ code: t.code, name: t.name })),
      centres,
      colleges: colleges.map((c) => c.name),
    };
  },

  /*
   * Every account, newest first: contact details, stage and the dates of each step. Search (name, email, mobile,
   * registration ID) and the filters (listConditions) are applied here, before paging: total counts every match.
   */
  async list(q: ManageListQuery) {
    const params: unknown[] = [];
    const where = listConditions(q, params);
    const [{ total }]: { total: number }[] = await AppDataSource.query(`SELECT count(*)::int AS "total" ${FROM}${where}`, params);
    const { skip, take } = toSkipTake(q);
    const rows: Row[] = await AppDataSource.query(
      `SELECT a."id", a."firstName", a."middleName", a."lastName", a."email", a."mobile", ${STAGE_SQL} AS "stage",
              a."createdAt", a."emailVerifiedAt", a."lastLoginAt", p."basicCompletedAt", p."mainCompletedAt",
              p."submittedAt", coalesce(p."registrationCode", s."code") AS "code",
              coalesce(p."registrationNumber", s."registrationNumber") AS "registrationNumber",
              fu."status" AS "fuStatus", fu."note" AS "fuNote", fu."createdAt" AS "fuAt", fu."byName" AS "fuBy",
              GREATEST(a."updatedAt", coalesce(p."updatedAt", a."updatedAt")) AS "lastActivityAt"
       ${FROM}${where}
       ORDER BY a."createdAt" ${q.sortOrder === 'ASC' ? 'ASC' : 'DESC'}, a."id"
       LIMIT ${take} OFFSET ${skip}`,
      params,
    );
    return {
      items: rows.map((r) => ({
        id: r.id,
        name: [r.firstName, r.middleName, r.lastName].filter(Boolean).join(' '),
        email: r.email,
        mobile_number: r.mobile,
        stage: r.stage,
        stage_label: EDP_STAGES[r.stage],
        account_created_at: r.createdAt,
        otp_verified_at: r.emailVerifiedAt,
        last_login_at: r.lastLoginAt,
        basic_completed_at: r.basicCompletedAt,
        main_completed_at: r.mainCompletedAt,
        submitted_at: r.submittedAt,
        registration_id: r.code,
        registration_number: r.registrationNumber,
        last_activity_at: r.lastActivityAt,
        follow_up: r.fuStatus ? followUpDto({ status: r.fuStatus, note: r.fuNote, createdAt: r.fuAt!, byName: r.fuBy }) : null,
      })),
      meta: buildMeta(q, total),
    };
  },
};
