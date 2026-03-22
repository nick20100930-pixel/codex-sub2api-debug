# sub2api account cleanup CLI

Local CLI for scanning and deleting exhausted `sub2api` account records from your own deployed instance.

It does not touch your server, domain, or IDC panel. It only operates on `sub2api` admin account records through the REST API.

## What it does

- Logs into your `sub2api` admin account with `POST /api/v1/auth/login`
- Pulls all accounts from `GET /api/v1/admin/accounts`
- Selects deletion candidates with this fixed rule:
  - `platform === "openai"`
  - `type === "oauth"`
  - `codex_7d_used_percent >= 100`
  - the 7-day reset time is still in the future
- In delete mode, writes a JSON backup first, then deletes candidates one by one with `DELETE /api/v1/admin/accounts/:id`

## Environment variables

```bash
export SUB2API_BASE_URL="https://example-sub2api.com"
export SUB2API_EMAIL="admin@example.com"
export SUB2API_PASSWORD="your-password"
```

Optional flags:

- `--json`
- `--page-size 100`
- `--backup-dir /path/to/backups`
- `--base-url https://example.com`
- `--email admin@example.com`

## Commands

Preview only:

```bash
npm run scan
```

Start the local GUI:

```bash
npm run gui
```

Then open:

```bash
http://127.0.0.1:43123
```

Machine-readable preview:

```bash
npm run scan -- --json
```

Delete matched accounts:

```bash
npm run delete -- --confirm
```

Delete with JSON output:

```bash
npm run delete -- --confirm --json
```

## Backups

- Delete mode creates a sanitized backup before deleting anything.
- Backups are written to `~/.sub2api-cleaner/backups/sub2api-accounts-YYYYMMDDHHmmss.json` by default.
- Use `--backup-dir /path/to/backups` if you want an explicit location.
- If zero accounts match, no backup file is created.

## Safety notes

- `npm run scan` never deletes anything.
- `npm run delete` without `--confirm` is rejected.
- Delete mode re-fetches each candidate before deleting it; if it no longer qualifies, it is reported as `skipped`.
- The backup is intentionally sanitized and does not include raw credentials or tokens.
