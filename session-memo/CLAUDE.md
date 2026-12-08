# session-memo

`/memo`: a per-session notepad in a pane; Claude never reads the notes. Fork of
Akagamisora/session-memo 0.2.0. `README.md` is the spec: commands, buttons, keys and what it reads
and writes.

- One hooks module, `hooks/register.tsx`; its tests in `tests/memo.test.tsx`.
- `$.store` is the source of truth, under `notes:<session id>`: module variables start over on a reload.
  The owner's status line reads that key from the store file, so keep the key and the note shape
  `{ text, at }`.
- A checklist is no shape of its own: a note whose lines are `- [ ] item` / `- [x] item` is drawn as
  one, and its actions rewrite those lines (`CHECKLIST_LINE`). Indentation nests an item
  (`nestingDepths`); the row puts the checkbox in its own column, as a Button holds only text.
- The store holds at most 4 MiB: at each session start, other sessions' notes go once their newest
  note is 10 days old.
- The pane opens with `closeOnEscape`, except in the full seat, where Escape only leaves the seat; the
  first draw back beside the conversation opens it again with `closeOnEscape` (`restoreCloseOnEscape`).
- Shortcuts are Alt keys through `ui.key` hooks, answered within 50 ms with the work done after. Not
  Alt+F or Alt+B: the terminal reads them as Alt+Right and Alt+Left.
- It writes only to its store and, on save, to `~/claude-memos/`; it runs no process and makes no
  network call. The README says so: keep it true.
