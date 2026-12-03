import { one, type Db } from '../db/pool';
import { isLinkedKind } from '../program/constants';
import type { Source } from './source';

/*
 * The masters of the earlier system, put over the seeded ones: a row with the same code (or name) here is that row and takes
 * over its current names, order and state; any other is added with its id. The maps translate the ids forms store.
 *
 * The earlier EDP kept its dropdowns in masters of their own (castes, educations, regions, blood_groups, technology_tracks)
 * and the technologies of each centre (edp_centre_technologies); a later version kept them in program_options. Whichever
 * the earlier database has is read.
 */
type Row = Record<string, unknown>;
const text = (v: unknown) => (typeof v === 'string' ? v.trim() : v === null || v === undefined ? '' : String(v));
const orNull = (v: unknown) => text(v) || null;

export type ReferenceKey = 'district_id' | 'centre_id' | 'caste_id' | 'region_id' | 'education_id' | 'blood_group_id';

export interface Maps {
  district: Map<string, string>;
  centre: Map<string, string>;
  batch: Map<string, string>;
  /* A form's stored id as it is here; null = not known. */
  reference(key: ReferenceKey, value: string): string | null;
  /* A form's technology as it is here (the choice's code); null = not known. */
  technology(value: string): string | null;
}

const LINKED_TABLE = { CASTE: 'castes', EDUCATION: 'educations', REGION: 'regions', BLOOD_GROUP: 'blood_groups' } as const;
type LinkedKind = keyof typeof LINKED_TABLE;
const KEY_KIND: Record<Exclude<ReferenceKey, 'district_id' | 'centre_id'>, LinkedKind> = {
  caste_id: 'CASTE',
  education_id: 'EDUCATION',
  region_id: 'REGION',
  blood_group_id: 'BLOOD_GROUP',
};
type Count = (what: string, n?: number) => unknown;

/* Finds a row here by `sql` (its id), or adds one with `insert`; returns the id. */
async function findOrAdd(db: Db, find: [sql: string, params: unknown[]], insert: [sql: string, params: unknown[]]) {
  const known = await one<{ id: string }>(find[0], find[1], db);
  if (known) return { id: known.id, added: false };
  return { id: (await one<{ id: string }>(insert[0], insert[1], db))!.id, added: true };
}

/*
 * One choice of the earlier system: the one with the same code (or English name) here takes over its names, order and state;
 * otherwise it is added with its id. order null = the earlier master had no order: one here keeps its own, a new one goes
 * last (in the order given by `fallback`).
 */
async function choice(
  db: Db,
  count: Count,
  o: {
    id: string;
    kind: string;
    code: string;
    nameEn: string;
    nameMr: string | null;
    order: number | null;
    fallback?: number;
    active: boolean;
    deleted: boolean;
  },
): Promise<string> {
  const clamp = (n: number) => Math.min(9999, Math.max(0, Math.round(n)));
  const order = o.order === null ? null : clamp(o.order);
  const r = await findOrAdd(
    db,
    [
      `SELECT id FROM program_options WHERE kind = $1 AND deleted_at IS NULL AND NOT $4
         AND (lower(code) = lower($2) OR lower(name_en) = lower($3)) ORDER BY (lower(code) = lower($2)) DESC LIMIT 1`,
      [o.kind, o.code, o.nameEn, o.deleted],
    ],
    [
      `INSERT INTO program_options (id, kind, code, name_en, name_mr, display_order, is_active, deleted_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $8 THEN now() END)
       ON CONFLICT (id) DO UPDATE SET kind = program_options.kind RETURNING id`,
      [
        o.id,
        o.kind,
        o.code.slice(0, 120),
        o.nameEn.slice(0, 150),
        o.nameMr?.slice(0, 150) ?? null,
        order ?? clamp(9000 + (o.fallback ?? 0)),
        o.active && !o.deleted,
        o.deleted,
      ],
    ],
  );
  if (!r.added)
    await db.query(
      `UPDATE program_options SET name_en = $2, name_mr = $3, display_order = coalesce($4, display_order), is_active = $5 WHERE id = $1`,
      [r.id, o.nameEn.slice(0, 150), o.nameMr?.slice(0, 150) ?? null, order, o.active],
    );
  else count('choices');
  return r.id;
}

export async function importMasters(src: Source, db: Db, count: Count, warn: (m: string) => unknown): Promise<Maps> {
  const state = new Map<string, string>();
  const district = new Map<string, string>();
  const taluka = new Map<string, string>();
  const centre = new Map<string, string>();
  /* kind:old id → id here, for the linked kinds; old program_options id → id here. */
  const option = new Map<string, string>();
  /* A form's technology (track code or alias) → the code of the TECHNOLOGY choice here. */
  const technology = new Map<string, string>();

  for (const s of await src.rows<Row>(`SELECT * FROM states WHERE NOT "isDelete" ORDER BY "createdAt"`)) {
    const r = await findOrAdd(
      db,
      [`SELECT id FROM states WHERE deleted_at IS NULL AND (code = $1 OR lower(name) = lower($2))`, [s.code, s.name]],
      [`INSERT INTO states (id, name, code, is_active) VALUES ($1, $2, $3, $4) RETURNING id`, [s.id, s.name, s.code, s.isActive]],
    );
    state.set(text(s.id), r.id);
    if (r.added) count('states');
  }
  for (const d of await src.rows<Row>(`SELECT * FROM districts WHERE NOT "isDelete" ORDER BY "createdAt"`)) {
    const of = state.get(text(d.stateId));
    if (!of) {
      warn(`district ${text(d.id)}: its state was left out, so it is too`);
      continue;
    }
    const r = await findOrAdd(
      db,
      [
        `SELECT id FROM districts WHERE deleted_at IS NULL AND state_id = $1 AND (code = $2 OR lower(name) = lower($3)) ORDER BY (code = $2) DESC LIMIT 1`,
        [of, d.code, d.name],
      ],
      [
        `INSERT INTO districts (id, state_id, name, code, is_active) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [d.id, of, d.name, d.code, d.isActive],
      ],
    );
    district.set(text(d.id), r.id);
    if (r.added) count('districts');
    else await db.query(`UPDATE districts SET is_active = $2 WHERE id = $1`, [r.id, d.isActive]);
  }
  for (const t of await src.rows<Row>(`SELECT * FROM talukas WHERE NOT "isDelete" ORDER BY "createdAt"`)) {
    const of = district.get(text(t.districtId));
    if (!of) continue;
    const r = await findOrAdd(
      db,
      [`SELECT id FROM talukas WHERE deleted_at IS NULL AND district_id = $1 AND lower(name) = lower($2)`, [of, t.name]],
      [
        `INSERT INTO talukas (id, district_id, name, code, is_active) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [t.id, of, t.name, orNull(t.code), t.isActive],
      ],
    );
    taluka.set(text(t.id), r.id);
    if (r.added) count('talukas');
  }
  /* Deleted centers too: a form may hold one. */
  for (const c of await src.rows<Row>(`SELECT * FROM edp_centres ORDER BY "isDelete", "createdAt"`)) {
    const of = district.get(text(c.districtId));
    if (!of) {
      warn(`center ${text(c.id)}: its district was left out, so it is too`);
      continue;
    }
    const r = await findOrAdd(
      db,
      [`SELECT id FROM centres WHERE deleted_at IS NULL AND NOT $2 AND upper(code) = upper($1)`, [c.code, c.isDelete]],
      [
        `INSERT INTO centres (id, district_id, taluka_id, name, code, address, pin_code, contact_person, contact_number, email, is_active, deleted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CASE WHEN $12 THEN now() END) RETURNING id`,
        [
          c.id,
          of,
          taluka.get(text(c.talukaId)) ?? null,
          c.name,
          c.code,
          orNull(c.address),
          orNull(c.pinCode),
          orNull(c.contactPerson),
          orNull(c.contactNumber),
          orNull(c.email),
          c.isActive && !c.isDelete,
          c.isDelete,
        ],
      ],
    );
    centre.set(text(c.id), r.id);
    if (r.added) count('centers');
  }

  if (await src.has('program_options')) {
    /* A later version: every dropdown in one table. */
    for (const o of await src.rows<Row>(`SELECT * FROM program_options ORDER BY "isDelete", "displayOrder", "createdAt"`)) {
      const kind = text(o.kind);
      const id = await choice(db, count, {
        id: text(o.id),
        kind,
        code: text(o.code),
        nameEn: text(o.nameEn),
        nameMr: orNull(o.nameMr),
        order: Number(o.displayOrder) || 0,
        active: !!o.isActive,
        deleted: !!o.isDelete,
      });
      option.set(text(o.id), id);
      if (isLinkedKind(kind) && o.masterId && !option.has(`${kind}:${text(o.masterId)}`))
        option.set(`${kind}:${text(o.masterId)}`, id);
      if (kind === 'TECHNOLOGY') technology.set(text(o.code), text(o.code));
    }
  } else {
    /* The earlier EDP: a master per dropdown. Deleted rows are left out (a form holding one gets it below, switched off). */
    for (const kind of Object.keys(LINKED_TABLE) as LinkedKind[]) {
      const table = LINKED_TABLE[kind];
      if (!(await src.has(table))) continue;
      const cols = await src.columns(table);
      const order = cols.has('displayOrder') ? `"displayOrder"` : cols.has('sortOrder') ? `"sortOrder"` : null;
      const list = await src.rows<Row>(
        `SELECT *, ${order ?? 'NULL::int'} AS "order" FROM ${table} WHERE NOT "isDelete"
         ORDER BY ${order ? `${order}, ` : ''}"createdAt", code`,
      );
      for (const [i, m] of list.entries()) {
        /* Castes: `name` is the Marathi name, nameEn the English one. */
        const marathi = kind === 'CASTE' ? text(m.name) : null;
        const english = kind === 'CASTE' ? text(m.nameEn) || text(m.name) : text(m.name);
        const id = await choice(db, count, {
          id: text(m.id),
          kind,
          code: text(m.code),
          nameEn: english,
          nameMr: marathi,
          order: order ? (Number(m.order) || 0) * 10 : null,
          fallback: i,
          active: !!m.isActive,
          deleted: false,
        });
        option.set(`${kind}:${text(m.id)}`, id);
      }
    }
    if (await src.has('technology_tracks')) {
      for (const t of await src.rows<Row>(`SELECT * FROM technology_tracks WHERE NOT "isDelete" ORDER BY "sortOrder", code`)) {
        const id = await choice(db, count, {
          id: text(t.id),
          kind: 'TECHNOLOGY',
          code: text(t.code),
          nameEn: text(t.name),
          nameMr: null,
          order: (Number(t.sortOrder) || 0) * 10,
          active: !!t.isActive,
          deleted: false,
        });
        const code = (await one<{ code: string }>(`SELECT code FROM program_options WHERE id = $1`, [id], db))!.code;
        option.set(`TECHNOLOGY:${text(t.id)}`, id);
        technology.set(text(t.code), code);
        technology.set(text(t.name).toLowerCase(), code);
        for (const alias of Array.isArray(t.aliases) ? (t.aliases as unknown[]) : [])
          technology.set(text(alias).toLowerCase(), code);
      }
    }
  }

  /* A choice a form holds that was never a choice of the program: kept, switched off, under its own name. */
  for (const kind of Object.keys(LINKED_TABLE) as LinkedKind[]) {
    const table = LINKED_TABLE[kind];
    if (!(await src.has(table))) continue;
    const key = Object.entries(KEY_KIND).find(([, k]) => k === kind)![0];
    const column = { caste_id: 'casteId', education_id: 'educationId', region_id: 'regionId', blood_group_id: 'bloodGroupId' }[
      key
    ]!;
    const inRegister = (await src.columns('students')).has(column);
    for (const m of await src.rows<Row>(
      `SELECT m.id, m.code, m.name${kind === 'CASTE' ? `, m."nameEn"` : ''} FROM ${table} m
       WHERE m.id::text IN (SELECT p.data->>'${key}' FROM edp_applications p WHERE NOT p."isDelete")
       ${inRegister ? `OR m.id IN (SELECT s."${column}" FROM edp_applications p JOIN students s ON s.id = p."studentId" WHERE NOT p."isDelete")` : ''}`,
    )) {
      if (option.has(`${kind}:${text(m.id)}`)) continue;
      const english = (kind === 'CASTE' ? text(m.nameEn) : '') || text(m.name);
      const r = await findOrAdd(
        db,
        [
          `SELECT id FROM program_options WHERE kind = $1 AND deleted_at IS NULL AND (lower(code) = lower($2) OR lower(name_en) = lower($3)) LIMIT 1`,
          [kind, m.code, english],
        ],
        [
          `INSERT INTO program_options (id, kind, code, name_en, name_mr, display_order, is_active) VALUES ($1, $2, $3, $4, $5, 9999, false) RETURNING id`,
          [m.id, kind, m.code, english.slice(0, 150), kind === 'CASTE' ? text(m.name).slice(0, 150) : null],
        ],
      );
      option.set(`${kind}:${text(m.id)}`, r.id);
      if (r.added) count('choices of forms, switched off');
    }
  }

  /* The technologies offered: per district (later version), or per centre (earlier EDP: offered in the centre's district). */
  if (await src.has('program_district_technologies'))
    for (const t of await src.rows<Row>(`SELECT * FROM program_district_technologies`)) {
      const d = district.get(text(t.districtId));
      const o = option.get(text(t.optionId));
      if (d && o)
        await db.query(`INSERT INTO district_technologies (district_id, option_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [
          d,
          o,
        ]);
    }
  else if (await src.has('edp_centre_technologies'))
    for (const t of await src.rows<Row>(
      `SELECT c."districtId", t."technologyTrackId" FROM edp_centre_technologies t JOIN edp_centres c ON c.id = t."centreId"
       WHERE NOT t."isDelete" AND t."isActive" AND NOT c."isDelete"`,
    )) {
      const d = district.get(text(t.districtId));
      const o = option.get(`TECHNOLOGY:${text(t.technologyTrackId)}`);
      if (!d || !o) continue;
      const { rowCount } = await db.query(
        `INSERT INTO district_technologies (district_id, option_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [d, o],
      );
      if (rowCount) count('technologies of a district');
    }

  if (await src.has('program_documents'))
    for (const d of await src.rows<Row>(`SELECT * FROM program_documents ORDER BY "isDelete", "displayOrder"`)) {
      const { rowCount } = await db.query(
        `UPDATE program_documents SET name_en = $2, name_mr = $3, required = $4, display_order = $5, is_active = $6 WHERE code = $1`,
        [d.code, d.nameEn, orNull(d.nameMr), d.required, d.displayOrder, d.isActive && !d.isDelete],
      );
      if (rowCount) continue;
      await db.query(
        `INSERT INTO program_documents (id, code, name_en, name_mr, required, kind, display_order, is_active, deleted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $9 THEN now() END)`,
        [d.id, d.code, d.nameEn, orNull(d.nameMr), d.required, d.kind, d.displayOrder, d.isActive && !d.isDelete, d.isDelete],
      );
      count('documents');
    }
  if (await src.has('program_fields'))
    for (const f of await src.rows<Row>(`SELECT * FROM program_fields ORDER BY "isDelete", step, "displayOrder"`)) {
      const { rowCount } = await db.query(
        `UPDATE program_fields SET label_en = $2, label_mr = $3, required = $4, display_order = $5, is_active = $6,
           help_en = $7, help_mr = $8 WHERE key = $1`,
        [
          f.key,
          f.labelEn,
          orNull(f.labelMr),
          f.required,
          f.displayOrder,
          f.isActive && !f.isDelete,
          orNull(f.helpEn),
          orNull(f.helpMr),
        ],
      );
      if (rowCount) continue;
      await db.query(
        `INSERT INTO program_fields (id, key, step, type, label_en, label_mr, help_en, help_mr, required, display_order, is_custom, is_active, deleted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true, $11, CASE WHEN $12 THEN now() END)`,
        [
          f.id,
          f.key,
          f.step,
          f.type,
          f.labelEn,
          orNull(f.labelMr),
          orNull(f.helpEn),
          orNull(f.helpMr),
          f.required,
          f.displayOrder,
          f.isActive && !f.isDelete,
          f.isDelete,
        ],
      );
      count('own fields');
    }

  return {
    district,
    centre,
    batch: new Map(),
    reference(key, value) {
      if (key === 'district_id') return district.get(value) ?? null;
      if (key === 'centre_id') return centre.get(value) ?? null;
      return option.get(`${KEY_KIND[key]}:${value}`) ?? null;
    },
    technology(value) {
      return technology.get(value) ?? technology.get(value.toLowerCase()) ?? null;
    },
  };
}
