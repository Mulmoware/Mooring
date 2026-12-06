<p align="center">
  <img src="assets/icon.svg" width="128" height="128" alt="Mooring">
</p>

<h1 align="center">Mooring</h1>

<p align="center">
  A calm, fast desktop client for PostgreSQL, MySQL and Redis.<br>
  Free to use, open source under Apache-2.0.
</p>

<p align="center">
  English · <a href="README.zh-CN.md">简体中文</a>
</p>

---

Mooring is a native desktop database client built with Rust and Tauri. Query results stay in the Rust process and the grid only pulls the rows on screen, so large results scroll smoothly without loading everything into the window.

## Features

**Databases**

- PostgreSQL, MySQL / MariaDB, Redis / Valkey
- Passwords are stored in the system keychain, not in config files
- Read-only connections for production: statements that write are rejected
- Environment tags (local / staging / production) with colours, so you always know where you are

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

**Look and feel**

- Light and dark themes, accent colours, optional translucent sidebar on macOS
- Interface in English, 简体中文 and 繁體中文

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
- MongoDB
- AI assistant with your own API key

## License

Mooring is licensed under the [Apache License 2.0](LICENSE). You can use it for free, including at work, and you can read, modify and redistribute the source under the terms of the license.

The "Mooring" name and logo are trademarks of MULMOWARE PTE. LTD. and are not covered by the license. If you distribute a modified version, please give it a different name and icon.
