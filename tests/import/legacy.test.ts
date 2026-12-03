import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env';
import { one, pool, rows } from '../../src/db/pool';
import { importLegacy, type Report } from '../../src/import/legacy';
import { openSource, type Source } from '../../src/import/source';
import { aadhaarBlindIndex, decryptAadhaar, encryptAadhaar } from '../../src/lib/aadhaar';
import { hashPassword, passwordMatches } from '../../src/lib/passwords';
import { loadProgram } from '../../src/program/masters';
import { storage } from '../../src/services/storage';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { districtId, FILES, newAadhaar, optionId } from '../helpers/factory';

/*
 * The earlier EDP system (the edp_admin database), as far as the import reads it: its masters (states, districts, talukas,
 * edp_centres, castes, educations, regions, blood_groups, technology_tracks and the technologies of each centre), the panel's
 * accounts and settings, the students' accounts, forms and files, the old student register and the follow-ups. Built in a
 * schema of its own in the test database, with the column shapes of the earlier tables.
 */
const BASE = `id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(), "isDelete" boolean NOT NULL DEFAULT false, "isActive" boolean NOT NULL DEFAULT true`;
const tables = (schema: string) => `
  DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}; SET LOCAL search_path TO ${schema};
  CREATE TABLE states (${BASE}, name varchar(100) NOT NULL, code varchar(10) NOT NULL);
  CREATE TABLE districts (${BASE}, "stateId" uuid NOT NULL, name varchar(100) NOT NULL, code varchar(20) NOT NULL);
  CREATE TABLE talukas (${BASE}, "districtId" uuid NOT NULL, name varchar(100) NOT NULL, code varchar(20));
  CREATE TABLE edp_centres (${BASE}, name varchar(150) NOT NULL, code varchar(20) NOT NULL, "districtId" uuid NOT NULL, "talukaId" uuid,
    address varchar(300), "pinCode" char(6), "contactPerson" varchar(120), "contactNumber" varchar(15), email varchar(254));
  CREATE TABLE castes (${BASE}, code varchar(20) NOT NULL, name varchar(150) NOT NULL, description varchar(500), "nameEn" varchar(150),
    "displayOrder" integer NOT NULL DEFAULT 0);
  CREATE TABLE educations (${BASE}, code varchar(20) NOT NULL, name varchar(150) NOT NULL, description varchar(500));
  CREATE TABLE regions (${BASE}, code varchar(20) NOT NULL, name varchar(150) NOT NULL, description varchar(500));
  CREATE TABLE blood_groups (${BASE}, code varchar(20) NOT NULL, name varchar(150) NOT NULL);
  CREATE TABLE technology_tracks (${BASE}, code varchar(4) NOT NULL, name varchar(120) NOT NULL, aliases jsonb NOT NULL DEFAULT '[]',
    "sortOrder" integer NOT NULL);
  CREATE TABLE edp_centre_technologies (${BASE}, "centreId" uuid NOT NULL, "technologyTrackId" uuid NOT NULL);
  CREATE TABLE edp_admins (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name varchar(150) NOT NULL, email varchar(254) NOT NULL,
    "passwordHash" varchar(255) NOT NULL, "lastLoginAt" timestamptz, "createdAt" timestamptz NOT NULL DEFAULT now(),
    "updatedAt" timestamptz NOT NULL DEFAULT now(), "isDelete" boolean NOT NULL DEFAULT false, "isActive" boolean NOT NULL DEFAULT true,
    role varchar(10) NOT NULL DEFAULT 'ADMIN');
  CREATE TABLE edp_settings (key varchar(50) PRIMARY KEY, value jsonb NOT NULL, "updatedAt" timestamptz NOT NULL DEFAULT now(),
    "updatedById" uuid);
  CREATE TABLE edp_accounts (${BASE}, "firstName" varchar(100) NOT NULL, "middleName" varchar(100), "lastName" varchar(100) NOT NULL,
    email varchar(254) NOT NULL, mobile varchar(16) NOT NULL, "passwordHash" varchar(255) NOT NULL, "emailVerifiedAt" timestamptz,
    "otpHash" char(64), "lastLoginAt" timestamptz, "passwordChangedAt" timestamptz);
  CREATE TABLE edp_applications (${BASE}, "accountId" uuid NOT NULL, status varchar(20) NOT NULL DEFAULT 'DRAFT',
    "currentStep" smallint NOT NULL DEFAULT 1, data jsonb NOT NULL DEFAULT '{}', barcodes jsonb NOT NULL DEFAULT '{}', "aadhaarEnc" bytea,
    "basicCompletedAt" timestamptz, "mainCompletedAt" timestamptz, "studentId" uuid, "submittedAt" timestamptz,
    "resubmittedAt" timestamptz, "editUsed" boolean NOT NULL DEFAULT false, "registrationCode" varchar(20),
    "registrationNumber" varchar(16), "aadhaarBidx" char(64), "aadhaarLast4" char(4));
  CREATE TABLE edp_application_files (${BASE}, "applicationId" uuid NOT NULL, "docType" varchar(40) NOT NULL,
    "storageKey" varchar(500) NOT NULL, "originalName" varchar(255) NOT NULL, "mimeType" varchar(100) NOT NULL,
    "sizeBytes" integer NOT NULL, sha256 char(64) NOT NULL);
  CREATE TABLE edp_follow_ups (${BASE}, "accountId" uuid NOT NULL, status varchar(20) NOT NULL, note varchar(1000), "adminId" uuid);
  CREATE TABLE students (${BASE}, code varchar(20) NOT NULL, "firstName" varchar(100) NOT NULL, "lastName" varchar(100) NOT NULL,
    "fatherName" varchar(150) NOT NULL, "motherName" varchar(150) NOT NULL, email varchar(254), "dateOfBirth" date,
    "currentAddress" varchar(500) NOT NULL DEFAULT '', "aadhaarEnc" bytea, "aadhaarBidx" char(64), "aadhaarLast4" char(4),
    mobile varchar(16), religion varchar(60) NOT NULL DEFAULT '', caste varchar(80) NOT NULL DEFAULT '', "trackCode" varchar(4),
    "regionId" uuid, "casteId" uuid, "educationId" uuid, "registrationNumber" varchar(16), gender varchar(20),
    "maritalStatus" varchar(20), "permanentAddress" varchar(500), landmark varchar(150), "districtId" uuid, "pinCode" char(6),
    "alternateMobile" varchar(16), "alternateEmail" varchar(254), "disabilityStatus" boolean, "disabilityType" varchar(100),
    "disabilityCertificateNumber" varchar(50), "centreId" uuid, "qualificationName" varchar(150), "qualificationStream" varchar(150),
    "qualificationBoard" varchar(200), "qualificationCompletedOn" date, "gradingType" varchar(12), "cgpaScale" smallint,
    score numeric(5, 2), "qualificationClass" varchar(40), "talukaName" varchar(100));
  CREATE TABLE student_documents (${BASE}, "studentId" uuid, "docType" varchar(30) NOT NULL, "storageKey" varchar(300) NOT NULL,
    "originalName" varchar(255) NOT NULL, "mimeType" varchar(50) NOT NULL, "sizeBytes" integer NOT NULL, sha256 char(64) NOT NULL,
    "uploadedById" uuid NOT NULL);
`;

/* The earlier system's own key (STUDENT_DATA_KEY), and its encryption of an Aadhaar number (iv | tag | ciphertext). */
const KEY = crypto.randomBytes(32);
const encryptWith = (key: Buffer, digits: string) => {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(digits, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
};
const sha256 = (data: Buffer) => crypto.createHash('sha256').update(data).digest('hex');

/* The earlier storage (read only when files are copied). */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edp-legacy-'));
const put = (key: string, data: Buffer) => {
  fs.mkdirSync(path.dirname(path.join(dir, key)), { recursive: true });
  fs.writeFileSync(path.join(dir, key), data);
};

const SCHEMAS = { asIs: 'legacy_test', key: 'legacy_test_key' } as const;
type Mode = keyof typeof SCHEMAS;
const open = (mode: Mode): Promise<Source> =>
  openSource({
    LEGACY_DB_HOST: env.DB_HOST,
    LEGACY_DB_PORT: String(env.DB_PORT),
    LEGACY_DB_USER: env.DB_USER,
    LEGACY_DB_PASSWORD: env.DB_PASSWORD,
    LEGACY_DB_NAME: env.DB_NAME,
    LEGACY_DB_SCHEMA: SCHEMAS[mode],
    /* As-is: no key and no storage (the defaults): Aadhaar numbers copied encrypted, files kept at their storage key. */
    ...(mode === 'key' ? { LEGACY_DATA_KEY: KEY.toString('base64'), LEGACY_STORAGE_DRIVER: 'local', LEGACY_STORAGE_DIR: dir } : {}),
  });
async function run(mode: Mode, dryRun = false): Promise<Report> {
  const source = await open(mode);
  try {
    return await importLegacy(source, { dryRun });
  } finally {
    await source.close();
  }
}

const id = () => crypto.randomUUID();
const ids = {
  state: id(),
  nas: id(),
  pun: id(),
  taluka: id(),
  centre: id(),
  caste: id(),
  newCaste: id(),
  goneCaste: id(),
  region: id(),
  education: id(),
  phd: id(),
  bPos: id(),
  bombay: id(),
  t01: id(),
  t13: id(),
  admin: id(),
  viewer: id(),
  /* 0: submitted; 1: in the old register; 2: draft; 3: submitted, its Aadhaar without index; 4: wrong mobile; 5: draft. */
  a: [id(), id(), id(), id(), id(), id()],
  p: [id(), id(), id(), id(), id(), id()],
  student: id(),
};
const aadhaar = [newAadhaar(), newAadhaar(), newAadhaar(), newAadhaar(), newAadhaar(), newAadhaar()];

/*
 * The earlier data. As-is, the Aadhaar numbers are encrypted with this system's own key (the same STUDENT_DATA_KEY), with
 * their blind index; one draft's with another key. With a key they are all encrypted with the earlier key, KEY.
 */
async function legacyData(mode: Mode): Promise<void> {
  const enc = (digits: string) => (mode === 'key' ? encryptWith(KEY, digits) : encryptAadhaar(digits));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(tables(SCHEMAS[mode]));
    const q = (sql: string, params: unknown[] = []) => client.query(sql, params);
    await q(`INSERT INTO states (id, name, code) VALUES ($1, 'Maharashtra', 'MH')`, [ids.state]);
    await q(`INSERT INTO districts (id, "stateId", name, code) VALUES ($1, $3, 'Nashik', 'NAS'), ($2, $3, 'Pune', 'PUN')`, [
      ids.nas,
      ids.pun,
      ids.state,
    ]);
    await q(`INSERT INTO talukas (id, "districtId", name) VALUES ($1, $2, 'Sinnar')`, [ids.taluka, ids.nas]);
    await q(
      `INSERT INTO edp_centres (id, name, code, "districtId", "talukaId", "pinCode") VALUES ($1, 'Old Center', 'OLD1', $2, $3, '422103')`,
      [ids.centre, ids.nas, ids.taluka],
    );
    /* A seeded caste renamed and moved; one added, switched off; one deleted that a form of the register still holds. */
    await q(
      `INSERT INTO castes (id, code, name, "nameEn", "displayOrder", "isActive", "isDelete") VALUES
        ($1, 'C02', 'राजपूत', 'Rajput (renamed)', 3, true, false), ($2, 'X99', 'नवी जात', 'New caste', 50, false, false),
        ($3, 'C77', 'जुनी जात', 'Old caste', 7, true, true)`,
      [ids.caste, ids.newCaste, ids.goneCaste],
    );
    await q(`INSERT INTO educations (id, code, name) VALUES ($1, 'BCA', 'BCA'), ($2, 'PHD', 'Ph.D.')`, [ids.education, ids.phd]);
    await q(`INSERT INTO regions (id, code, name) VALUES ($1, 'NAS', 'Nashik')`, [ids.region]);
    /* "B+" is the seeded B_POS (by its name); "Bombay" is new. */
    await q(`INSERT INTO blood_groups (id, code, name) VALUES ($1, 'BPOS', 'B+'), ($2, 'BOMBAY', 'Bombay (hh)')`, [
      ids.bPos,
      ids.bombay,
    ]);
    await q(
      `INSERT INTO technology_tracks (id, code, name, aliases, "sortOrder") VALUES
        ($1, 'T01', 'Data Analytics & Business Intelligence', '["Data Analytics"]', 1),
        ($2, 'T13', 'Robotics', '["Robotics & Automation"]', 13)`,
      [ids.t01, ids.t13],
    );
    /* The old centre offers Robotics; Data Analytics was taken off it. */
    await q(
      `INSERT INTO edp_centre_technologies ("centreId", "technologyTrackId", "isDelete") VALUES ($1, $2, false), ($1, $3, true)`,
      [ids.centre, ids.t13, ids.t01],
    );
    await q(
      `INSERT INTO edp_admins (id, name, email, "passwordHash", role) VALUES
        ($1, 'Old Verifier', 'old@example.test', $3, 'ADMIN'), ($2, 'Old Viewer', 'viewer@example.test', $3, 'VIEWER')`,
      [ids.admin, ids.viewer, await hashPassword('Verifier123')],
    );
    await q(`INSERT INTO edp_settings (key, value, "updatedById") VALUES ('batch', '{"size": 2}', $1)`, [ids.admin]);
    for (const [i, a] of ids.a.entries())
      await q(
        `INSERT INTO edp_accounts (id, "firstName", "lastName", email, mobile, "passwordHash", "emailVerifiedAt", "createdAt")
         VALUES ($1, 'First', 'Last', $2, $3, $4, now(), now() - interval '1 day')`,
        [a, `Legacy${i}@Example.test`, i === 4 ? '12345' : `+91 98765 4321${i}`, await hashPassword('Legacy123')],
      );

    const data = {
      first_name: 'Asha',
      last_name: 'Legacy',
      district_id: ids.nas,
      centre_id: ids.centre,
      caste_id: ids.caste,
      region_id: ids.region,
      education_id: ids.education,
      blood_group_id: ids.bPos,
      bank_name: 'State Bank of India',
      bank_ifsc_code: 'SBIN0001234',
      /* An alias of the track. */
      technology: 'robotics & automation',
      aadhaar_number: 'never copied',
    };
    let order = 0;
    const application = (n: number, over: Record<string, unknown>) => {
      const row: Record<string, unknown> = {
        id: ids.p[n],
        accountId: ids.a[n],
        status: 'SUBMITTED',
        currentStep: 3,
        data: JSON.stringify(data),
        aadhaarEnc: enc(aadhaar[n]!),
        aadhaarBidx: aadhaarBlindIndex(aadhaar[n]!),
        aadhaarLast4: aadhaar[n]!.slice(-4),
        basicCompletedAt: new Date(),
        mainCompletedAt: new Date(),
        submittedAt: new Date(),
        createdAt: new Date(Date.now() - 60_000 + ++order * 1000),
        ...over,
      };
      const keys = Object.keys(row);
      return q(
        `INSERT INTO edp_applications (${keys.map((k) => `"${k}"`).join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
        Object.values(row),
      );
    };
    const file = (applicationId: string, doc: string, key: string, content: Buffer, mime: string, onDisk = true) => {
      if (onDisk) put(key, content);
      return q(
        `INSERT INTO edp_application_files ("applicationId", "docType", "storageKey", "originalName", "mimeType", "sizeBytes", sha256)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [applicationId, doc, key, `${doc.toLowerCase()}-original`, mime, content.length, sha256(content)],
      );
    };

    /* 0: submitted, with its files (one not in the earlier storage, one of a document the program does not have). */
    await application(0, { registrationCode: 'EDP-000041', registrationNumber: '1125101010123456' });
    await file(ids.p[0]!, 'PHOTO', 'edp/candidates/EDP-000041/PHOTO.png', FILES.png, 'image/png');
    await file(ids.p[0]!, 'SIGNATURE', 'edp/candidates/EDP-000041/SIGNATURE.png', FILES.png, 'image/png', false);
    await file(ids.p[0]!, 'FITNESS', 'edp/candidates/EDP-000041/FITNESS.pdf', FILES.pdf, 'application/pdf');
    await q(
      `INSERT INTO edp_follow_ups ("accountId", status, note, "adminId", "isDelete") VALUES
        ($1, 'CALLED', 'Called', $2, false), ($1, 'PENDING', 'Removed', $2, true), ($3, 'CALLED', 'Account left out', $2, false)`,
      [ids.a[0], ids.admin, ids.a[4]],
    );

    /* 1: in the old student register: its values, Aadhaar number and documents are there. */
    await q(
      `INSERT INTO students (id, code, "firstName", "lastName", "fatherName", "motherName", "dateOfBirth", "aadhaarEnc", "aadhaarBidx",
         "aadhaarLast4", mobile, "casteId", "regionId", "educationId", "districtId", "trackCode", "registrationNumber",
         "disabilityStatus", score, "cgpaScale", "gradingType")
       VALUES ($1, 'EDP-000007', 'Register', 'Student', 'Father Name', 'Mother Name', '2001-02-03', $2, $3, $4, '9876500001', $5, $6, $7,
         $8, 'T01', '1124101010123456', false, 71.50, 10, 'CGPA')`,
      [
        ids.student,
        enc(aadhaar[1]!),
        aadhaarBlindIndex(aadhaar[1]!),
        aadhaar[1]!.slice(-4),
        ids.goneCaste,
        ids.region,
        ids.education,
        ids.pun,
      ],
    );
    put('students/EDP-000007/PHOTO.jpg', FILES.jpg);
    await q(
      `INSERT INTO student_documents ("studentId", "docType", "storageKey", "originalName", "mimeType", "sizeBytes", sha256, "uploadedById")
       VALUES ($1, 'PHOTO', 'students/EDP-000007/PHOTO.jpg', 'p.jpg', 'image/jpeg', $2, $3, $4)`,
      [ids.student, FILES.jpg.length, sha256(FILES.jpg), ids.admin],
    );
    await application(1, { data: '{}', aadhaarEnc: null, aadhaarBidx: null, aadhaarLast4: null, studentId: ids.student });

    /* 2: a draft with a file. */
    await application(2, {
      status: 'DRAFT',
      currentStep: 2,
      submittedAt: null,
      mainCompletedAt: null,
      aadhaarBidx: null,
      aadhaarLast4: null,
    });
    await file(ids.p[2]!, 'PHOTO', `edp/applications/${ids.p[2]}/PHOTO.pdf`, FILES.pdf, 'application/pdf');
    /* 3: submitted; its Aadhaar number has no blind index (readable only with the earlier key). */
    await application(3, {
      registrationCode: 'EDP-000043',
      registrationNumber: '1125101010123499',
      aadhaarBidx: null,
      aadhaarLast4: null,
    });
    /* 4: of the account that is left out. */
    await application(4, { status: 'DRAFT', currentStep: 1, submittedAt: null, mainCompletedAt: null, aadhaarEnc: null });
    /* 5: a draft whose Aadhaar number was encrypted with another key (as-is: this system cannot read it). */
    await application(5, {
      status: 'DRAFT',
      currentStep: 2,
      submittedAt: null,
      mainCompletedAt: null,
      aadhaarEnc: mode === 'key' ? enc(aadhaar[5]!) : encryptWith(crypto.randomBytes(32), aadhaar[5]!),
      aadhaarBidx: null,
      aadhaarLast4: null,
    });
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

const formOf = async (applicationId: string) =>
  (await one<{
    status: string;
    data: Record<string, string>;
    aadhaar_enc: Buffer | null;
    aadhaar_index: string | null;
    aadhaar_last4: string | null;
    registration_code: string | null;
    registration_number: string | null;
    final_verified_at: Date | null;
    batch_id: string | null;
    documents_verified_at: Date | null;
  }>(`SELECT * FROM applications WHERE id = $1`, [applicationId]))!;
const filesOf = (applicationId: string) =>
  rows<{ document_code: string; storage_key: string; original_name: string; mime_type: string; size_bytes: number; sha256: string }>(
    `SELECT document_code, storage_key, original_name, mime_type, size_bytes, sha256 FROM application_files
     WHERE application_id = $1 ORDER BY document_code`,
    [applicationId],
  );
const orderOf = async (kind: string, code: string) =>
  (await one<{ display_order: number; is_active: boolean }>(
    `SELECT display_order, is_active FROM program_options WHERE kind = $1 AND code = $2 AND deleted_at IS NULL`,
    [kind, code],
  ))!;

afterAll(async () => {
  for (const schema of Object.values(SCHEMAS)) await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  fs.rmSync(dir, { recursive: true, force: true });
  await closeDatabase();
});

describe('import of the earlier EDP system, without its key or its files', () => {
  /* The seeded order of the choices an earlier master without an order keeps. */
  let seeded: { bca: number; bPos: number };
  beforeAll(async () => {
    await resetDatabase();
    await legacyData('asIs');
    seeded = { bca: (await orderOf('EDUCATION', 'BCA')).display_order, bPos: (await orderOf('BLOOD_GROUP', 'B_POS')).display_order };
  });

  it('a dry run shows what would be copied and keeps nothing', async () => {
    const { counts } = await run('asIs', true);
    expect(counts).toMatchObject({ students: 5, 'submitted forms': 2, drafts: 2, 'files kept at their storage key': 4 });
    expect((await one<{ n: number }>(`SELECT count(*)::int AS n FROM student_accounts`))!.n).toBe(0);
    expect(await one(`SELECT 1 FROM program_options WHERE code = 'T13'`)).toBe(null);
    expect(await one(`SELECT 1 FROM centres`)).toBe(null);
  });

  it('reads the earlier database only', async () => {
    const source = await open('asIs');
    await expect(source.rows(`DELETE FROM edp_accounts`)).rejects.toThrow(/read-only/);
    await source.close();
  });

  it('copies students, forms, files, follow-ups and masters, and lists what it left out', async () => {
    const { counts, warnings } = await run('asIs');
    expect(counts).toMatchObject({
      students: 5,
      'panel users': 2,
      settings: 1,
      talukas: 1,
      centers: 1,
      /* X99, Ph.D., Bombay and Robotics; C77 only because a form holds it. */
      choices: 4,
      'choices of forms, switched off': 1,
      'technologies of a district': 1,
      'submitted forms': 2,
      drafts: 2,
      "drafts' Aadhaar numbers not readable with this key, left out": 1,
      'files kept at their storage key': 4,
      'follow-ups': 1,
    });
    expect(counts['files copied']).toBeUndefined();
    expect(warnings.some((w) => w.includes('No LEGACY_DATA_KEY'))).toBe(true);
    expect(warnings.some((w) => w.includes('LEGACY_STORAGE_DRIVER=none'))).toBe(true);
    expect(warnings.some((w) => w.includes(ids.a[4]!) && w.includes('mobile'))).toBe(true);
    expect(warnings.some((w) => w.includes(ids.p[4]!) && w.includes('account was left out'))).toBe(true);
    expect(warnings.some((w) => w.includes(ids.p[3]!) && w.includes('Aadhaar'))).toBe(true);
    expect(warnings.some((w) => w.includes(ids.p[0]!) && w.includes('FITNESS'))).toBe(true);

    /* Students and the panel sign in as before. */
    const account = await one<{ email: string; mobile: string; password_hash: string }>(
      `SELECT email, mobile, password_hash FROM student_accounts WHERE id = $1`,
      [ids.a[0]],
    );
    expect(account).toMatchObject({ email: 'legacy0@example.test', mobile: '9876543210' });
    expect(await passwordMatches('Legacy123', account!.password_hash)).toBe(true);
    expect(await one(`SELECT 1 FROM student_accounts WHERE id = $1`, [ids.a[4]])).toBe(null);
    const panel = await rows<{ id: string; role: string; password_hash: string }>(
      `SELECT id, role, password_hash FROM panel_users ORDER BY name`,
    );
    expect(panel.map((u) => [u.id, u.role])).toEqual([
      [ids.admin, 'ADMIN'],
      [ids.viewer, 'VIEWER'],
    ]);
    expect(await passwordMatches('Verifier123', panel[0]!.password_hash)).toBe(true);
    expect(await one(`SELECT value FROM settings WHERE key = 'batch'`)).toEqual({ value: { size: 2 } });

    /* Masters: places by their codes, the center added with its id. */
    expect(await one(`SELECT id, district_id, taluka_id, code FROM centres`)).toEqual({
      id: ids.centre,
      district_id: await districtId('NAS'),
      taluka_id: ids.taluka,
      code: 'OLD1',
    });
    const program = await loadProgram();
    /* Castes: the seeded one takes over the earlier names and order (displayOrder × 10); a new one keeps its id. */
    expect(program.option('CASTE', await optionId('CASTE', 'C02'))).toMatchObject({ nameEn: 'Rajput (renamed)', nameMr: 'राजपूत' });
    expect(await orderOf('CASTE', 'C02')).toEqual({ display_order: 30, is_active: true });
    expect(await optionId('CASTE', 'X99')).toBe(ids.newCaste);
    expect(await orderOf('CASTE', 'X99')).toEqual({ display_order: 500, is_active: false });
    /* Masters without an order: a seeded choice keeps its own, a new one goes last. */
    expect(await orderOf('EDUCATION', 'BCA')).toEqual({ display_order: seeded.bca, is_active: true });
    expect(await optionId('EDUCATION', 'PHD')).toBe(ids.phd);
    expect(await orderOf('EDUCATION', 'PHD')).toEqual({ display_order: 9001, is_active: true });
    expect(await orderOf('BLOOD_GROUP', 'B_POS')).toEqual({ display_order: seeded.bPos, is_active: true });
    expect(await optionId('BLOOD_GROUP', 'BOMBAY')).toBe(ids.bombay);
    expect(await orderOf('BLOOD_GROUP', 'BOMBAY')).toEqual({ display_order: 9000, is_active: true });
    /* Technologies: sortOrder × 10; the centre's technologies are offered in its district. */
    expect(await orderOf('TECHNOLOGY', 'T01')).toEqual({ display_order: 10, is_active: true });
    expect(await orderOf('TECHNOLOGY', 'T13')).toEqual({ display_order: 130, is_active: true });
    expect(program.technologies(await districtId('NAS')).map((o) => o.code)).toEqual(['T13']);
    expect(program.districtTechnologies()).toEqual({ [await districtId('NAS')]: ['T13'] });

    /* The submitted form: ids translated, the encrypted Aadhaar number copied as it is, no final verification. */
    const form = await formOf(ids.p[0]!);
    expect(form).toMatchObject({
      status: 'SUBMITTED',
      registration_code: 'EDP-000041',
      registration_number: '1125101010123456',
      aadhaar_index: aadhaarBlindIndex(aadhaar[0]!),
      aadhaar_last4: aadhaar[0]!.slice(-4),
      final_verified_at: null,
      batch_id: null,
      documents_verified_at: null,
    });
    expect(form.data).toEqual({
      first_name: 'Asha',
      last_name: 'Legacy',
      district_id: await districtId('NAS'),
      centre_id: ids.centre,
      caste_id: await optionId('CASTE', 'C02'),
      region_id: await optionId('REGION', 'NAS'),
      education_id: await optionId('EDUCATION', 'BCA'),
      blood_group_id: await optionId('BLOOD_GROUP', 'B_POS'),
      bank_name: 'State Bank of India',
      bank_ifsc_code: 'SBIN0001234',
      technology: 'T13',
    });
    const legacyBlob = (
      await pool.query<{ aadhaarEnc: Buffer }>(`SELECT "aadhaarEnc" FROM ${SCHEMAS.asIs}.edp_applications WHERE id = $1`, [ids.p[0]])
    ).rows[0]!.aadhaarEnc;
    expect(form.aadhaar_enc!.equals(legacyBlob)).toBe(true);
    expect(decryptAadhaar(form.aadhaar_enc!)).toBe(aadhaar[0]);
    /* Its files keep their storage key (whether or not they are there), with the size and checksum recorded. */
    expect(await filesOf(ids.p[0]!)).toEqual([
      {
        document_code: 'PHOTO',
        storage_key: 'edp/candidates/EDP-000041/PHOTO.png',
        original_name: 'photo-original',
        mime_type: 'image/png',
        size_bytes: FILES.png.length,
        sha256: sha256(FILES.png),
      },
      expect.objectContaining({ document_code: 'SIGNATURE', storage_key: 'edp/candidates/EDP-000041/SIGNATURE.png' }),
    ]);

    /* The form of the old register: its values, Aadhaar number and documents from there; its deleted caste kept switched off. */
    const old = await formOf(ids.p[1]!);
    expect(old).toMatchObject({
      registration_code: 'EDP-000007',
      registration_number: '1124101010123456',
      aadhaar_index: aadhaarBlindIndex(aadhaar[1]!),
      batch_id: null,
    });
    expect(decryptAadhaar(old.aadhaar_enc!)).toBe(aadhaar[1]);
    expect(old.data).toMatchObject({
      first_name: 'Register',
      date_of_birth: '2001-02-03',
      disability_status: 'No',
      grading_type: 'CGPA',
      score: '71.5',
      cgpa_scale: '10',
      caste_id: ids.goneCaste,
      district_id: await districtId('PUN'),
      technology: 'T01',
    });
    expect(program.optionName('CASTE', ids.goneCaste)).toBe('जुनी जात');
    expect(await orderOf('CASTE', 'C77')).toEqual({ display_order: 9999, is_active: false });
    expect((await filesOf(ids.p[1]!)).map((f) => [f.document_code, f.storage_key])).toEqual([
      ['PHOTO', 'students/EDP-000007/PHOTO.jpg'],
    ]);

    /* Drafts: a readable Aadhaar number is kept (without index); one encrypted with another key is left out. */
    const draft = await formOf(ids.p[2]!);
    expect(draft).toMatchObject({ status: 'DRAFT', registration_code: null, aadhaar_index: null, aadhaar_last4: null });
    expect(decryptAadhaar(draft.aadhaar_enc!)).toBe(aadhaar[2]);
    expect((await filesOf(ids.p[2]!)).map((f) => f.storage_key)).toEqual([`edp/applications/${ids.p[2]}/PHOTO.pdf`]);
    expect((await formOf(ids.p[5]!)).aadhaar_enc).toBe(null);
    expect(await one(`SELECT 1 FROM applications WHERE id = ANY($1::uuid[])`, [[ids.p[3], ids.p[4]]])).toBe(null);

    /* Follow-ups of the students copied, by whom. */
    expect(await rows(`SELECT account_id, status, note, panel_user_id FROM follow_ups`)).toEqual([
      { account_id: ids.a[0], status: 'CALLED', note: 'Called', panel_user_id: ids.admin },
    ]);
    /* Nothing verified yet: no verification history. */
    expect(await rows(`SELECT 1 FROM verification_events`)).toEqual([]);

    /* The next registration ID follows the copied ones. */
    expect((await one<{ n: number }>(`SELECT nextval('registration_seq') AS n`))!.n).toBe(42);
  });

  it('refuses a database that already has students', async () => {
    await expect(run('asIs')).rejects.toThrow(/empty one only/);
  });
});

describe('import of the earlier EDP system, with its key and its files', () => {
  beforeAll(async () => {
    await resetDatabase();
    await legacyData('key');
  });

  it('encrypts the Aadhaar numbers again with this system’s key and copies the files into the candidates’ folders', async () => {
    const { counts, warnings } = await run('key');
    expect(counts).toMatchObject({ students: 5, 'submitted forms': 3, drafts: 2, 'files copied': 3 });
    expect(counts['files kept at their storage key']).toBeUndefined();
    expect(counts["drafts' Aadhaar numbers not readable with this key, left out"]).toBeUndefined();
    expect(warnings.some((w) => w.includes('No LEGACY_DATA_KEY'))).toBe(false);
    expect(warnings.some((w) => w.includes(ids.p[0]!) && w.includes('SIGNATURE') && w.includes('not in the storage'))).toBe(true);

    for (const n of [0, 1, 3]) {
      const form = await formOf(ids.p[n]!);
      expect(decryptAadhaar(form.aadhaar_enc!)).toBe(aadhaar[n]);
      expect(form).toMatchObject({ aadhaar_index: aadhaarBlindIndex(aadhaar[n]!), aadhaar_last4: aadhaar[n]!.slice(-4) });
    }
    /* Readable with the earlier key: the one without an index is a form too now. */
    expect((await formOf(ids.p[3]!)).registration_code).toBe('EDP-000043');
    expect(decryptAadhaar((await formOf(ids.p[5]!)).aadhaar_enc!)).toBe(aadhaar[5]);

    const [photo] = await filesOf(ids.p[0]!);
    expect(photo).toMatchObject({
      document_code: 'PHOTO',
      storage_key: 'candidates/EDP-000041_Asha_Legacy/PHOTO.png',
      size_bytes: FILES.png.length,
      sha256: sha256(FILES.png),
    });
    const parts: Buffer[] = [];
    for await (const part of await storage.read(photo!.storage_key)) parts.push(part as Buffer);
    expect(Buffer.concat(parts).equals(FILES.png)).toBe(true);
    expect((await filesOf(ids.p[0]!)).map((f) => f.document_code)).toEqual(['PHOTO']);
    const [registerPhoto] = await filesOf(ids.p[1]!);
    expect(registerPhoto!.storage_key).toBe('candidates/EDP-000007_Register_Student/PHOTO.jpg');
    expect(await storage.exists(registerPhoto!.storage_key)).toBe(true);
    const [draftPhoto] = await filesOf(ids.p[2]!);
    expect(draftPhoto!.storage_key).toBe(storage.draftKey(ids.p[2]!, 'PHOTO.pdf'));
    expect(await storage.exists(draftPhoto!.storage_key)).toBe(true);
    expect((await one<{ n: number }>(`SELECT nextval('registration_seq') AS n`))!.n).toBe(44);
  });
});
