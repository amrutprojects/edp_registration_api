import type { MigrationInterface, QueryRunner } from 'typeorm';

/*
 * EDP student application form, step 1: a Blood Group dropdown and a Banking Details section (bank name, branch name,
 * account number, IFSC code).
 *
 * - blood_groups: a new reference-data master with the shape every master has (src/modules/masters), so it is managed
 *   in the Admin panel's Master Management and the portal's dropdown is its active records — nothing is hard-coded in
 *   the frontend. Seeded with the eight ABO / Rh groups; names are what the form shows (A+), codes their ASCII form
 *   (A_POS), because a master code is upper-case ASCII.
 * - The form's own values live in edp_applications.data (JSON), as every other field of the form does, so no column is
 *   added there: an application filled in before this migration simply carries none of the new keys, and a submitted
 *   one is never re-checked. Nothing is backfilled and no existing row is touched.
 * - students: nullable columns for the same details, beside the EDP columns of migration 1795300000000 (bloodGroupId
 *   referencing blood_groups ON DELETE RESTRICT, and the four banking columns). Null for every record registered
 *   before the fields existed — imported, admin-entered and the EDP applications submitted into the register — and
 *   nothing is given a default or a dummy value.
 *
 * The permission codes of the new master (blood-groups.view / .create / .update / .status / .delete) come from the RBAC
 * seed, as every master's do: run `npm run seed` after this migration.
 */
const BLOOD_GROUPS: [code: string, name: string][] = [
  ['A_POS', 'A+'],
  ['A_NEG', 'A-'],
  ['B_POS', 'B+'],
  ['B_NEG', 'B-'],
  ['AB_POS', 'AB+'],
  ['AB_NEG', 'AB-'],
  ['O_POS', 'O+'],
  ['O_NEG', 'O-'],
];

const COLUMNS: [name: string, type: string][] = [
  ['bloodGroupId', 'uuid'],
  ['bankName', 'varchar(150)'],
  ['bankBranchName', 'varchar(150)'],
  ['bankAccountNumber', 'varchar(18)'],
  ['bankIfscCode', 'char(11)'],
];

export class EdpBloodGroupBanking1798200000000 implements MigrationInterface {
  name = 'EdpBloodGroupBanking1798200000000';

  public async up(q: QueryRunner): Promise<void> {
    /* The masters' table shape (migration 1792700000000): values of soft-deleted records stay reserved. */
    await q.query(`
      CREATE TABLE "blood_groups" (
        "id"          uuid        NOT NULL DEFAULT gen_random_uuid(),
        "createdAt"   timestamptz NOT NULL DEFAULT now(),
        "updatedAt"   timestamptz NOT NULL DEFAULT now(),
        "isDelete"    boolean     NOT NULL DEFAULT false,
        "isActive"    boolean     NOT NULL DEFAULT true,
        "code"        varchar(20)  NOT NULL,
        "name"        varchar(150) NOT NULL,
        "description" varchar(500) NULL,
        CONSTRAINT "PK_blood_groups" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_blood_groups_code_upper" CHECK ("code" = upper("code"))
      )`);
    await q.query(`CREATE UNIQUE INDEX "UQ_blood_groups_code" ON "blood_groups" ("code")`);
    await q.query(`CREATE UNIQUE INDEX "UQ_blood_groups_name_lower" ON "blood_groups" (lower("name"))`);
    await q.query(`CREATE INDEX "IDX_blood_groups_options" ON "blood_groups" ("name") WHERE "isDelete" = false AND "isActive" = true`);
    for (const [code, name] of BLOOD_GROUPS) await q.query(`INSERT INTO "blood_groups" ("code", "name") VALUES ($1, $2)`, [code, name]);

    for (const [name, type] of COLUMNS) await q.query(`ALTER TABLE "students" ADD COLUMN "${name}" ${type} NULL`);
    await q.query(
      `ALTER TABLE "students" ADD CONSTRAINT "FK_students_bloodGroupId" FOREIGN KEY ("bloodGroupId")
       REFERENCES "blood_groups"("id") ON DELETE RESTRICT`,
    );
    await q.query(`CREATE INDEX "IDX_students_bloodGroupId" ON "students" ("bloodGroupId")`);
    /* The form's rules, so a value written another way cannot be stored in a shape the portal could not have produced. */
    await q.query(
      `ALTER TABLE "students" ADD CONSTRAINT "CHK_students_bankAccountNumber"
       CHECK ("bankAccountNumber" IS NULL OR "bankAccountNumber" ~ '^[0-9]{9,18}$')`,
    );
    await q.query(
      `ALTER TABLE "students" ADD CONSTRAINT "CHK_students_bankIfscCode"
       CHECK ("bankIfscCode" IS NULL OR "bankIfscCode" ~ '^[A-Z]{4}0[A-Z0-9]{6}$')`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    for (const c of ['CHK_students_bankIfscCode', 'CHK_students_bankAccountNumber'])
      await q.query(`ALTER TABLE "students" DROP CONSTRAINT IF EXISTS "${c}"`);
    await q.query(`DROP INDEX IF EXISTS "IDX_students_bloodGroupId"`);
    await q.query(`ALTER TABLE "students" DROP CONSTRAINT IF EXISTS "FK_students_bloodGroupId"`);
    for (const [name] of [...COLUMNS].reverse()) await q.query(`ALTER TABLE "students" DROP COLUMN IF EXISTS "${name}"`);
    /* The applications keep their JSON: the keys are ignored by the form this migration reverts to, not lost. */
    await q.query(`DROP TABLE IF EXISTS "blood_groups"`);
  }
}
