# edp_registration_api (branch `EDP-api`)

Backend of the **Entrepreneurship Development Program (EDP)** portal: the student form (sign-up, mobile OTP, three steps,
documents, submission) and the tracking panel `/manage` (dashboard, applicants, follow-ups, document verification, final
verification, batches, masters, users, settings, trash).

It is the 3 Month Internship Placement Program's backend (`ipp_api`) made for EDP, **without the officers' approval**: there is no
Divisional Officer, COEP, Head Office or Super Admin stage and no link to Sarthi. A submitted form is checked by the program team
(each document, then a final verification) and finally verified students are put into batches; a batch is where a form ends.

Node.js 20+, TypeScript, Express, PostgreSQL 14+. The frontend is `EDP-Candidates-Registration` (branch `EDP-frontend/admin`).

## Run locally

1. `npm ci`
2. `cp .env.example .env` and fill it in (database, `SESSION_SECRET`, the two Aadhaar keys; `PANEL_ADMIN_EMAIL` and
   `PANEL_ADMIN_PASSWORD` for the first panel ADMIN). For the tests: `.env.test` with a database whose name contains `test` and
   `STORAGE_DIR=storage/test`.
3. `npm run db:create` makes the role and the databases of `.env` / `.env.test` (superuser password in `PGPASSWORD`), once.
4. `npm run db:migrate` and `npm run db:seed` (tables; then the state, districts, dropdowns, documents and form fields of EDP).
5. Optional: copy the earlier EDP system's data (below).
6. `npm run dev` starts the API on port 5001. Documentation: <http://localhost:5001/api/docs>.

The portal (`npm run dev` there, port 5175) proxies `/api` to `http://localhost:5001`.

`STATIC_OTP=666666` in `.env` fixes the OTP on a developer's own machine: no SMS is sent. It works only with `NODE_ENV=development`
and `PORTAL_URL` on localhost; every other environment ignores it.

## Commands

|                                                            |                                                                    |
| ---------------------------------------------------------- | ------------------------------------------------------------------ |
| `npm run dev` / `npm run build` / `npm start`              | develop / compile to `dist` / run the compiled server              |
| `npm run typecheck` · `npm run lint` · `npm test`          | checks; the tests run on the database of `.env.test`               |
| `npm run db:status` · `db:migrate` · `db:seed`             | database (`db:migrate:prod`, `db:seed:prod` run the compiled ones) |
| `PANEL_PASSWORD=… npm run panel:admin -- <email> "<name>"` | make a panel ADMIN, or give one a new password                     |
| `npm run import:legacy -- --dry-run` / `-- --yes`          | copy the earlier EDP system's data into an empty database (below)  |

## Layout

```
src/config      environment                     src/program   the program's rules (masters, form, verification, checks)
src/http        endpoints, guards, errors       src/modules   student · panel · masters · files · health
src/lib         tokens, passwords, Aadhaar, …   src/import    copy of the earlier EDP system's data
src/db          pool, migrations, seeds         src/services  storage, SMS, e-mail, audit
```

Every endpoint is declared once with `Api` (`src/http/api.ts`): who may call it, what it accepts, its handler. The routes and the
documentation come from the same declaration. A change of the database is a new file in `src/db/migrations` (a file that has been
run must not be edited). Everything is served under `/api/v1/edp/…`.

## The tracking panel (`/manage`)

| Section | What it does |
| --- | --- |
| Dashboard | Students by district, category, technology, centre, documents verified and final verification (each count opens the list) |
| Applicants | Every account with how far it got; filters: name, district, category, technology, centre, stage of application, documents, mobile number, final verification; follow-ups (status + note); view, edit (until the final verification), verify each document, final verification (and taking it back while in no batch), send back to the candidate (when switched on in Settings), delete to the Trash and restore |
| Batches | A batch of final verified students of one district (exactly its batch size), at a centre, with a technology, dates and delivery mode; started and ended by an ADMIN, each confirmed with their e-mail and password |
| Masters | Dropdown lists, technologies (per district), documents, form fields (labels in English / Marathi, type, step, order, required, on / off, checks and own checks: regular expressions and JavaScript functions, tried before saving), states, districts (with a batch size of their own), talukas, Center Master; add, edit, activate / deactivate and delete everything |
| Users | Panel users: ADMIN (everything) or VIEWER (views and downloads; every change is refused, 403) |
| Settings | Batch size, support contact, welcome message, Help button, rejection e-mail and resubmission |

Nothing about the form is hard-coded: every field, its checks, its choices and the documents come from the masters
(`GET /api/v1/edp/options`), and the server checks every answer against them.

## Security notes

- Checks an ADMIN writes for a field (regular expressions, JavaScript functions) run in a sandbox (`src/program/sandbox.ts`): no
  access to this server, 4 MB of memory, 50 ms.
- Aadhaar numbers: AES-256-GCM with a blind index (HMAC-SHA256); only the last four digits are shown after submission.
- `npm ci` may skip install scripts (npm 11): bcrypt brings its prebuilt binaries, nothing needs to be built.

## Deploy

1. PostgreSQL role and database; `.env` with `NODE_ENV=production`, `PORTAL_URL` and `CORS_ORIGINS` of the portal's domain, real
   secrets, SMS and SMTP settings, storage. `TRUST_PROXY` = the number of reverse proxies in front.
2. `npm ci && npm run build && npm run db:migrate:prod && npm run db:seed:prod`
3. Run `node dist/server.js` under a process manager (PM2: `ecosystem.config.cjs`). It starts only when no migration is pending.
4. nginx: proxy `/api/` to the port, `client_max_body_size 120m` (videos up to 50 MB), `proxy_read_timeout 300s` for ZIP downloads.
5. Checks: `GET /api/v1/health` (process) and `GET /api/v1/health/ready` (process and database).

Back up the database **and** the two Aadhaar keys: without the keys the stored numbers cannot be read or matched.

## Copying the earlier EDP system's data

The earlier backend (branch `main` of this repository) kept EDP in the `edp_*` tables of its database (`edp_admin`). Restore a
backup of it as its own database, then, into an empty database of this system (migrated and seeded, no students), put the
`LEGACY_*` settings into `.env.legacy` (never committed):

```
LEGACY_DB_HOST=localhost
LEGACY_DB_PORT=5432
LEGACY_DB_USER=
LEGACY_DB_PASSWORD=
LEGACY_DB_NAME=edp_admin
# Optional: the earlier STUDENT_DATA_KEY. Without it the encrypted Aadhaar numbers are copied as they are: then this system's
# AADHAAR_DATA_KEY / AADHAAR_INDEX_KEY must be the earlier STUDENT_DATA_KEY / STUDENT_INDEX_KEY.
LEGACY_DATA_KEY=
# none (default): files are not copied, each keeps its storage key (edp/candidates/…), read from this system's storage — point
# STORAGE_DIR or the S3 bucket and AWS_KEY_PREFIX at the same files. local + LEGACY_STORAGE_DIR, or s3 + LEGACY_AWS_REGION,
# LEGACY_AWS_BUCKET_NAME, LEGACY_AWS_KEY_PREFIX: each file is read and written into this system's storage.
LEGACY_STORAGE_DRIVER=none
```

The earlier database is only read. `--dry-run` shows the numbers and everything that cannot be copied and keeps nothing. `--yes`
copies in one transaction: masters (castes, educations, course districts, blood groups, technologies — the technologies of each
centre become those of its district — states, districts, talukas, centres), panel users (same passwords), settings, students (same
passwords), forms (registration IDs kept), files, follow-ups.
