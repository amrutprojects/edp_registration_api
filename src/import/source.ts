import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Client, type QueryResultRow } from 'pg';
import { z } from 'zod';

/*
 * The system the data comes from (LEGACY_*): the earlier EDP database (edp_admin), read-only, in one consistent snapshot; the
 * key its Aadhaar numbers are encrypted with; and its file storage.
 *
 * LEGACY_DATA_KEY (the earlier STUDENT_DATA_KEY) is optional: without it the encrypted Aadhaar numbers, their blind index and
 * last four digits are copied as they are, which is right when this system's AADHAAR_DATA_KEY / AADHAAR_INDEX_KEY are the
 * earlier STUDENT_DATA_KEY / STUDENT_INDEX_KEY (same algorithm). With it they are decrypted and encrypted again with this
 * system's keys.
 *
 * LEGACY_STORAGE_DRIVER: none (default) = the files are not copied: each document keeps its storage key (edp/candidates/…), so
 * it is read from this system's storage when that is the same storage (same bucket and prefix, or a copy of the folder);
 * local / s3 = each file is read from the earlier storage and written into this one.
 */
const blank = <T extends z.ZodTypeAny>(schema: T) => z.preprocess((v) => (v === '' ? undefined : v), schema);
const settings = z
  .object({
    LEGACY_DB_HOST: z.string().min(1),
    LEGACY_DB_PORT: z.coerce.number().int().positive().default(5432),
    LEGACY_DB_USER: z.string().min(1),
    LEGACY_DB_PASSWORD: z.string(),
    LEGACY_DB_NAME: z.string().min(1),
    LEGACY_DB_SCHEMA: z
      .string()
      .regex(/^[a-z_][a-z0-9_]*$/)
      .default('public'),
    LEGACY_DB_SSL: blank(z.enum(['true', 'false']).default('false')),
    LEGACY_DATA_KEY: blank(
      z
        .string()
        .refine((v) => Buffer.from(v, 'base64').length === 32, 'LEGACY_DATA_KEY must be 32 bytes, base64 (STUDENT_DATA_KEY)')
        .optional(),
    ),
    LEGACY_STORAGE_DRIVER: blank(z.enum(['none', 'local', 's3']).default('none')),
    LEGACY_STORAGE_DIR: blank(z.string().optional()),
    LEGACY_AWS_REGION: blank(z.string().optional()),
    LEGACY_AWS_BUCKET_NAME: blank(z.string().optional()),
    LEGACY_AWS_KEY_PREFIX: z.string().default(''),
  })
  .refine((v) => v.LEGACY_STORAGE_DRIVER !== 'local' || v.LEGACY_STORAGE_DIR, {
    message: 'LEGACY_STORAGE_DIR is needed for local files',
    path: ['LEGACY_STORAGE_DIR'],
  })
  .refine((v) => v.LEGACY_STORAGE_DRIVER !== 's3' || (v.LEGACY_AWS_REGION && v.LEGACY_AWS_BUCKET_NAME), {
    message: 'LEGACY_AWS_REGION and LEGACY_AWS_BUCKET_NAME are needed for files in S3',
    path: ['LEGACY_AWS_BUCKET_NAME'],
  });

export interface Source {
  rows<T extends QueryResultRow>(sql: string, params?: unknown[]): Promise<T[]>;
  /* Whether the earlier database has this table, and the columns of one (the earlier schema changed over time). */
  has(table: string): Promise<boolean>;
  columns(table: string): Promise<Set<string>>;
  /* null = no key given: encrypted numbers are copied as they are. */
  decryptAadhaar: ((blob: Buffer) => string) | null;
  /* Whether files are copied (local / s3), or keep their storage keys (none). */
  copiesFiles: boolean;
  /* The content of a stored file; null = it is not there. */
  file(key: string): Promise<Buffer | null>;
  close(): Promise<void>;
}

/* A key never leaves the storage folder. */
const validKey = (key: string) => !!key && key.split('/').every((s) => s && s !== '.' && s !== '..');

export async function openSource(vars: NodeJS.ProcessEnv): Promise<Source> {
  const parsed = settings.safeParse(vars);
  if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n'));
  const s = parsed.data;
  const client = new Client({
    host: s.LEGACY_DB_HOST,
    port: s.LEGACY_DB_PORT,
    user: s.LEGACY_DB_USER,
    password: s.LEGACY_DB_PASSWORD,
    database: s.LEGACY_DB_NAME,
    ssl: s.LEGACY_DB_SSL === 'true' ? { rejectUnauthorized: true } : undefined,
    options: `-c search_path=${s.LEGACY_DB_SCHEMA} -c default_transaction_read_only=on`,
  });
  await client.connect();
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');

  const key = s.LEGACY_DATA_KEY ? Buffer.from(s.LEGACY_DATA_KEY, 'base64') : null;
  const s3 = s.LEGACY_STORAGE_DRIVER === 's3' ? new S3Client({ region: s.LEGACY_AWS_REGION }) : null;
  const prefix = s.LEGACY_AWS_KEY_PREFIX.replace(/^\/+|\/+$/g, '');
  const columnCache = new Map<string, Set<string>>();

  const columns = async (table: string) => {
    let known = columnCache.get(table);
    if (!known) {
      const { rows } = await client.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`,
        [s.LEGACY_DB_SCHEMA, table],
      );
      known = new Set(rows.map((r) => r.column_name));
      columnCache.set(table, known);
    }
    return known;
  };

  return {
    async rows<T extends QueryResultRow>(sql: string, params: unknown[] = []) {
      return (await client.query<T>(sql, params)).rows;
    },
    has: async (table) => (await columns(table)).size > 0,
    columns,
    decryptAadhaar: key
      ? (blob) => {
          const decipher = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
          decipher.setAuthTag(blob.subarray(12, 28));
          return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString('utf8');
        }
      : null,
    copiesFiles: s.LEGACY_STORAGE_DRIVER !== 'none',
    async file(name) {
      if (!validKey(name) || s.LEGACY_STORAGE_DRIVER === 'none') return null;
      try {
        if (!s3) return await fs.readFile(path.join(s.LEGACY_STORAGE_DIR!, ...name.split('/')));
        const out = await s3.send(
          new GetObjectCommand({ Bucket: s.LEGACY_AWS_BUCKET_NAME, Key: prefix ? `${prefix}/${name}` : name }),
        );
        return Buffer.from(await out.Body!.transformToByteArray());
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? (err as Error).name;
        if (code === 'ENOENT' || code === 'NoSuchKey' || code === 'NotFound') return null;
        throw err;
      }
    },
    async close() {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    },
  };
}
