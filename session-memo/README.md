# session-memo

A per-session notepad for Claude Code: notes you write here are never sent to Claude, so you can keep
track of parallel work without starting a turn. Fork of
[Akagamisora/session-memo](https://github.com/Akagamisora/session-memo) 0.2.0 (MIT).

| Command | What it does |
| :- | :- |
| `/memo` | Opens the pane: type a note and press Enter; ctrl+j (or shift+Enter) starts a new line |
| **Alt+M** | Opens the pane, or closes it when it is open |
| `Full screen` button | Puts the pane over the whole window; `Exit full screen` or Escape brings it back beside the conversation, and Escape there closes it |
| **Alt+L** | Adds the list selected in the conversation as a checklist; over a selection in a note of the pane, even a part of it, makes that whole note a checklist (also the pane's `Add as checklist` button) |
| `/memo <text>` | Adds a note without opening the pane |
| `/memo list` | Lists the notes |
| `/memo save` | Writes the notes to `~/claude-memos/<date>-<session title>.md`, headed by the session title (the `/rename` one, else the generated one, read from the transcript's end); the session id's first 8 characters are added when another session's export has that name, or the session has no title |
| `/memo clear` | Deletes every note of this session |

Notes are drawn as markdown, as Claude's replies are. **Alt+C** (or the pane's `Add selection` button)
adds the text selected with the mouse in the conversation as a note; fullscreen mode only. When the
selection covers whole lines of one of the last 60 messages' replies, the note keeps that reply's
markdown (bold, code, lists, a code block reopened around the lines); otherwise the plain text.

A checklist is a note whose lines are `- [ ] item` (or `- [x] item` when done), so copying, sending and
saving keep it as markdown, and a note typed that way is one too. Alt+L makes one of the selected list:
the lines before its first item, or else the line above the list in Claude's reply, become its bold
heading, and each item (`-`, `*`, `•`, `1.`) an unchecked box, its number or mark dropped and a nested item
indented under its parent (`  - [ ] item`); a line that is no item continues the one above it. Over a selection in the pane, the note it lies in becomes a
checklist by the same rules, or with an item per line when it has no list items; the note it lies in is
the newest whose text holds the selected letters and digits. In the pane the checkboxes stand in a column of their own: an item's wrapped lines start under its
text and a nested item's checkbox under its parent's text. A press or Enter on an item's checkbox or
text checks or unchecks it, a done item is struck through, the row under the note says `3/11 done`, and `Delete done` removes the
checked items.

In the pane, each note shows its text with its time and buttons below:

- `Send` sends it to Claude as your own prompt (it waits while Claude is working) and removes it.
- `Copy` puts its text on the clipboard.
- `Edit` turns it into a multi-line field: Enter saves, `Cancel` keeps the note as it was.
- `Delete` deletes it.

Opening the pane puts the cursor in the new note field at its top, as does a click on the pane while
it is scrolled to the top. Scrolled down, a click (to select text, say) leaves the pane where it is and
the cursor out of the field; Tab reaches it.

The mod draws no status row of its own: `~/.claude/statusline-command.sh` reads the array under
`notes:<session id>` in `~/.claude/plugins/store/session-memo_my-mods-*.json` and shows its count.

Notes are kept per session id in the plugin store, so `/resume` brings them back and other sessions
never see them. Each change is written to the store before the pane shows it. The store holds at most
4 MiB, so each session start deletes the notes of other sessions whose newest note is over 10 days old. The mod reads `HOME`, the session id, the working folder, the last 4 MiB of the
transcript (on save, for the title) and, for a selection, the newest messages; it writes only to its
store and, on save, to `~/claude-memos/`. It starts no processes and makes no network calls.
