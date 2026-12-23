# AGENTS.md

FLOW NOTE Sync is an Obsidian community plugin (id `flow-note`). This repository is public: keep in-house tooling, internal hosts and private links out of code, docs and commit messages.

- Use Bun 1.4.2. Before a PR, run `bun run lint`, `bun run lint:obsidian` (no errors), `bun run typecheck`, `bun test`, `bun run build` and `bun run smoke`.
- `manifest.json` stays at the root. Never change the plugin `id`. A release tag equals the manifest `version`, with no `v`.
- Obsidian's API is used only in `src/main.ts` and `src/obsidian/`. Everything else (path rules, the planner, the engine, custody, the controller) runs under `bun test`, and `tests/e2e.test.ts` drives the real device client against `@flow-industries/seal/testing`'s in-memory NOTE server and account host. `bunfig.toml` preloads `fake-indexeddb` for it.
- `src/device.ts` is the only module that imports `@flow-industries/seal`.
- Secrets (the device seed, the device tokens) live only in Obsidian's secret storage, never in `data.json` or anywhere inside the vault folder. The plugin keeps no `data.json`.
- One device transport per credential store: `SyncController` owns the only open device vault, and a Web Lock on the vault's credential namespace keeps a second window from opening another. A closed device keeps the lock until `vault.stop()` settles, so a reopen never races a token refresh. The device client names its local database per device; unlink and removal delete it with `deleteDeviceStorage`, only after `stop()` settled.
- The sync index is per linked device (`indexName`), and every unlink, removal and new link deletes all of this vault's indexes first: a new device must never plan against another device's base. The controller drops every index save from an engine opened before an unlink or removal, and the engine saves a rename parked aside at once, so a quit mid-cycle still finishes it.
- An index entry only proves that an edit reached the device's local database, which starts afresh when the notepad's key changes. The index is stored with its key epoch: when the device reports `stranded` edits, or the epoch isn't the one pinned before opening, the controller rebases the index and saves it before anything else runs. Only then may it `discard()` the stranded edits. Never move the stored epoch forward without that check.
- Rounds start only after a `sync()` since the vault opened reported `read: true`: never plan uploads or deletions against a notepad the device hasn't read.
- Nothing syncs before the person confirms the linked account (`Custody.account()`).
- Never trash or overwrite a local file because of an error, an empty answer or a changed account. Only a sync that read the notepad may plan deletions, a side that reads as empty always asks first, and every refusal, lock or unreadable answer leaves the files alone.
- Never replace or trash a file an open editor may hold unsaved changes to. `obsidianVault` decides that: a Markdown editor by its text, any other editing view by being open.
- A device whose sync locks opens again once to learn why. If it locks again before a sync has read the notepad, the controller stops instead of looping.
- Rounds never call `sync()` after their writes: the device client spaces its uploads, since the account's host limits how many it takes a day. Only the person's own "Sync now" and the first read send at once.
- `src/device.ts` holds the words for every refusal code and status. `WORDS` is typed over the device client's codes, so a new code fails the typecheck until it has words.
- Every write to NOTE is compare-and-swap: saves pass `{ current: true }`, `rename` and `remove` pass the base the round read. A `NoteChangedError` means NOTE moved on, so the round reads again and plans from there; never retry the same write. Every move the engine makes in NOTE follows one made here, and its link repair follows what Obsidian did (`LinkRepair`): a rename Obsidian saw with link updates on (`Entry.linksUpdated`) repairs only notes Obsidian doesn't index (a `repairLinks` predicate: not `.md`), since a second repair of its own edits re-targets links in chains and swaps; any other rename repairs everything.
- Never execute note content. Notes, MDX and code blocks are text to this plugin, and nothing is ever written into Obsidian's config folder.
- `main.js` is loaded as CommonJS: `scripts/build.ts` replaces `import.meta.url`, and `bun run smoke` fails if the bundle needs anything at load beyond what Obsidian provides.
- No WHAT comments; doc comments for exported APIs and short WHY comments only.
