<p align="center">
  <img src="assets/icon.svg" width="128" height="128" alt="Mooring">
</p>

<h1 align="center">Mooring</h1>

<p align="center">
  A calm, fast desktop client for PostgreSQL, MySQL, Redis and MongoDB.<br>
  Free to use, open source under Apache-2.0.
</p>

<p align="center">
  English · <a href="README.zh-CN.md">简体中文</a>
</p>

---

Mooring is a native desktop database client built with Rust and Tauri. Query results stay in the Rust process and the grid only pulls the rows on screen, so large results scroll smoothly without loading everything into the window.

<p align="center"><img src="assets/screenshots/main-en.png" alt="Mooring main window: connection tree, SQL editor and query results"></p>

## Features

**Databases**

- PostgreSQL, MySQL / MariaDB, Redis / Valkey, MongoDB (including SRV URIs, replica sets and Atlas)
- Passwords are stored in the system keychain, not in config files
- Use 1Password Database items as connections: pick single items, or link a whole vault and keep it in sync (see below)
- Read-only connections for production: statements that write are rejected
- Writes to production and pre-release connections ask for confirmation first
- Environment tags (local / dev / test / staging / production) with colours, so you always know where you are
- Idle connections are checked before reuse and reconnect on their own, for example after a VPN drop

**Query and results**

- SQL editor with syntax highlighting; run the whole script or just the selected text
- Results stream in while the query runs, and can be cancelled
- Errors point to the exact position in your SQL
- Several statements run one by one, each with its own result, and the editor marks which ones succeeded or failed; a `BEGIN … COMMIT` can span several runs, and other tabs can't slip into the open transaction
- Query history (⌘Y): search, filter by status or connection, save queries you want to keep

**Tables**

- Browse data with filters, sorting and paging
- Edit cells, add, duplicate and delete rows; every change is previewed as SQL and committed in one transaction
- Structure view: columns, indexes, foreign keys, statistics
- DDL view with a "for initialisation" mode that strips owners, grants, `SET` headers and other noise
- Table designer: create and alter tables, see the exact DDL before it runs, and get checks for risky changes (dropped columns need the table name typed to confirm)

**Export**

- CSV, JSON, Excel, SQL INSERT and Markdown
- Export the current result, selected rows, or a whole table — whole tables are streamed to disk and don't use memory
- Copy straight to the clipboard to paste into a spreadsheet or chat

**Redis**

- Key browser with type filters, value viewer and editor, TTL
- Built-in console

**MongoDB**

- Database and collection tree; documents with mongosh-style filter, projection and sort
- Tree, JSON, EJSON and table views; edits send only the changed fields, with a diff preview
- Aggregation pipeline builder with per-stage previews, exportable to Java (Spring Data) and Node.js
- Index usage statistics and schema analysis over a sample

**1Password**

<p align="center"><img src="assets/screenshots/onepassword-en.png" alt="Adding a database connection from 1Password"></p>

Mooring can read connections from 1Password Database items through the official [1Password CLI](https://developer.1password.com/docs/cli/get-started/) (`op`), with the 1Password desktop app integration turned on.

- Add single items, or link a whole vault: new items appear as connections, renamed items follow, and removed items disappear
- Host, port, user, database and TLS settings come from the item, including a full connection URI in the server field
- When you unlink a vault you choose whether to keep the connections as plain ones (without the password), link them item by item, or delete them; open sessions are closed right away

**AI (MCP)**

AI tools that speak [MCP](https://modelcontextprotocol.io), such as Claude Code, Claude Desktop and Cursor, can read the databases you allow through Mooring. Copy one line of config from Settings → AI to connect them.

<p align="center"><img src="assets/screenshots/claude-en.png" alt="Asking an AI in the terminal to find slow queries through Mooring (illustration)"></p>

- Off by default, and each connection has to be allowed on its own; AI never sees passwords, and the connection list shows only names, database types and environments
- Read table structure, run read-only queries and `EXPLAIN`, query MongoDB and Redis, and find the slowest statements from `pg_stat_statements` / `performance_schema`
- Set each table to queryable, structure only, or hidden
- Sensitive columns (passwords, phone numbers, emails, ID numbers, bank cards and more) are spotted from their names and comments. Masked secrets come back as `[hidden]`, other values as stable tokens (the same value gives the same token, so AI can still count, group and join), and masked columns cannot be filtered on or computed with
- When AI sees personal data that isn't masked, it asks you whether to mask it. AI can only add masks; removing one is up to you in Mooring
- Queries run by AI are recorded in Query History with an "AI" tag (you can turn this off)
- macOS for now; on Linux, Mooring has to be open first; not yet on Windows

<p align="center"><img src="assets/screenshots/ai-en.png" alt="Settings → AI: allowed connections, sensitive columns and restricted tables"></p>

**Look and feel**

- Light and dark themes, accent colours, optional translucent sidebar on macOS
- Interface in English, 简体中文 and 繁體中文
- Signed automatic updates, with a stable and a beta channel

## Security

- **Passwords** are kept in the system keychain. Config files only hold host, port, user and options.
- **1Password passwords** are not saved anywhere by default. Opening a connection asks 1Password (usually Touch ID); the password stays in memory only while the connection is in use, and is fetched again after 12 hours or after the Mac sleeps. Saving a copy in the keychain is optional and off by default.
- **Secrets in 1Password options are not copied.** Options that look like passwords, tokens or keys are dropped, as are options that turn off certificate checks. Only known-safe options are kept.
- **When a 1Password item moves to another host**, the connection follows it. A saved keychain copy is deleted before the new host is used, and a connection that required TLS keeps requiring it.
- **Read-only is enforced by the server where possible**: PostgreSQL and MySQL sessions are put into read-only transaction mode, Redis commands are checked against the server's own command flags, and MongoDB edits are refused.
- **CSV exports guard against formula injection**: cells that start with `=`, `+`, `-` or `@` are prefixed so spreadsheets show them as text (on by default, can be turned off per export).
- **Exports are written to a temporary file first** and moved into place when complete, so a failed export never leaves a half-written file over your old one.
- **AI can only read.** AI sessions are always read-only and return at most 1,000 rows. Only a single query (or its `EXPLAIN`) is accepted, and on connections with rules, views, user-defined functions and system catalogs are refused so the rules can't be bypassed. System tables that hold credentials or other sessions' raw SQL (such as `pg_authid`, `pg_stat_activity`, `mysql.user` and `performance_schema`) are refused on every connection, and Redis only allows commands that read keys and values. AI tools talk to Mooring over a local socket only you can access, never over the network.
- **No telemetry.** Apart from your own databases, the only network request is the update check to GitHub, which you can turn off in Settings → About. Updates are signed and verified before they are installed.

## Download

Download the latest `.dmg` from [Releases](https://github.com/Mulmoware/Mooring/releases).

The macOS build is for Apple Silicon and is signed and notarized by Apple, so it opens without security warnings. Other platforms can be built from source; they are not tested yet.

## Build from source

Requirements:

- [mise](https://mise.jdx.dev) for Node.js and pnpm (versions are pinned in `mise.toml`)
- [rustup](https://rustup.rs) — the Rust version is pinned in `rust-toolchain.toml`
- On macOS, the Xcode Command Line Tools

```sh
mise install
pnpm install
pnpm tauri dev      # run in development mode
pnpm tauri build    # build an unsigned release bundle
```

`scripts/release-mac.sh` builds, signs and notarizes the macOS release. It needs a Developer ID certificate in your keychain and notarization credentials; see the comments at the top of the script.

## Roadmap

- Import and export connections, with passwords optionally encrypted by a passphrase
- SSH tunnels and custom CA certificates
- Redis Cluster and Sentinel; editing lists, sets and sorted sets
- Database health check: connections, cache, locks, indexes, maintenance, both in the app and for AI

## License

Mooring is licensed under the [Apache License 2.0](LICENSE). You can use it for free, including at work, and you can read, modify and redistribute the source under the terms of the license.

The "Mooring" name and logo are trademarks of MULMOWARE PTE. LTD. and are not covered by the license. If you distribute a modified version, please give it a different name and icon.
