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

Mooring can read connections from 1Password Database items through the official [1Password CLI](https://developer.1password.com/docs/cli/get-started/) (`op`), with the 1Password desktop app integration turned on.

- Add single items, or link a whole vault: new items appear as connections, renamed items follow, and removed items disappear
- Host, port, user, database and TLS settings come from the item, including a full connection URI in the server field
- When you unlink a vault you choose whether to keep the connections as plain ones (without the password), link them item by item, or delete them; open sessions are closed right away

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
- AI assistant with your own API key

## License

Mooring is licensed under the [Apache License 2.0](LICENSE). You can use it for free, including at work, and you can read, modify and redistribute the source under the terms of the license.

The "Mooring" name and logo are trademarks of MULMOWARE PTE. LTD. and are not covered by the license. If you distribute a modified version, please give it a different name and icon.
