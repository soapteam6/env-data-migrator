# Environment Data Migrator

Copies table data from one Microsoft Dataverse (Power Platform / Dynamics 365) environment to another. You enter the two environment IDs, pick which tables and columns go where, and the tool flags anything that will not fit before a single row moves.

It runs on your own machine. Nothing is installed besides Node.js, and it signs in through the Azure CLI, so it never sees a password.

## Start it

1. Sign in once: `az login --allow-no-subscriptions` (add `--tenant <tenant id>` if an environment lives in another tenant).
2. Double-click `start.cmd`, or run `npm start`. The app opens at http://127.0.0.1:4780/.

To try it without touching a real environment, run `npm run demo`. It starts two practice environments with deliberately mismatched tables and prints the IDs to paste in.

## Using it

1. **Environments.** Paste the source and destination environment IDs (Power Platform admin center → Environments → Environment ID). The boxes also suggest every environment your account can see, and accept an environment URL.
2. **Tables.** Pair a source table with a destination table. Tables run top to bottom.
3. **Columns.** Columns with the same name are matched for you. Change, add or clear any of them. Each mapping shows whether it is compatible and what will happen to values that do not fit. **Options** on a row sets what to do with those values, how related rows are found, and which source choice matches which destination choice.
4. **Check and run.** **Check with real data** reads source rows and converts them exactly as a real run would, without writing. **Run migration** asks for confirmation, then writes.

Plans (the environment IDs, tables, mappings and options) can be saved and reopened; they are stored as JSON in `plans/`. Every check and run writes a row-level log to `logs/`.

## What it accounts for

| Situation | What the tool does |
| --- | --- |
| Text longer than the destination allows | Truncates, leaves blank, or skips the row (your choice per column) |
| Decimal into a whole number | Rounds, or blank / skip |
| Number outside the destination's range | Leaves blank, or skips the row |
| Choice columns with different values | Matches by label, then by value; you can set each match by hand |
| Yes/No ↔ choice ↔ text, number ↔ text, text → date | Converts; values that cannot be converted are reported |
| Date and time ↔ date only, differing time zone handling | Converts and warns about possible day shifts |
| Lookups | Finds the related row by ID, then by name. Rows migrated in the same run are linked even when new IDs were assigned |
| Lookups to rows that do not exist yet (self-references, circular references) | Linked in a final pass after all tables are written |
| Owners and other user lookups | Matched by sign-in name; a missing user leaves the column blank, so you become the owner |
| Currency and business unit lookups | Matched by currency code; root business unit maps to root business unit |
| Inactive rows | Created, then set to their status in a second step |
| Original created date | `createdon` is mapped to `overriddencreatedon` |
| Calculated, rollup and read-only destination columns | Blocked, with the reason shown |
| Required destination columns nothing fills | Listed, with a one-click way to give them a fixed value |
| Service throttling and dropped connections | Waits and retries |

## Write modes

- **Keep the source row IDs** (default). Rows keep their GUIDs, so running again updates rather than duplicates.
- **Match existing rows on chosen columns.** Finds the destination row by the columns you name (for example an email address or account number); updates it or creates a new one.
- **Always create new rows.** Running twice creates duplicates.

## Limits

- File columns, activity party lists (To, From, Attendees) and many-to-many relationships are not migrated.
- Tables with special closing rules (cases, opportunities, quotes, orders) may refuse a direct status change; the row is still saved and the problem is reported.
- A column that is blank in the source does not clear a lookup that is already set in the destination.
- Notes attachments and images move as ordinary column data and can make large tables slow.
- Sovereign clouds (GCC High, China) are not found by environment ID; paste the environment URL instead.

## Tests

`npm test` runs the engine against two in-memory environments with mismatched schemas.
