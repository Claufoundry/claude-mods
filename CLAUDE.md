# claude-mods

Claude Code mods of the owner: one marketplace (`.claude-plugin/marketplace.json`, named `my-mods`), one
folder per mod, each with its own `CLAUDE.md` and a `README.md` that is the mod's user-facing spec.

This repository is public: no personal data, no names of an employer, client or their projects, no paths
of this machine. Test fixtures use neutral ones (`/home/ada`, `/work/shop`, author `Ada`).

## Before changing a mod

- Load the `plugin-authoring` skill first: it names this build's API types (`claude-code.d.ts`) and its
  `reference.md`. Grep the types for the event, noun or element at hand rather than guessing an API.
- The installed mods run from this folder: it was added with `claude plugin marketplace add`, so an edit
  reaches a session with `/reload-plugins`, with no version bump and no reinstall.
- Keep the marketplace named `my-mods`: a mod's `$.store` file is named after `<mod>@my-mods`
  (`~/.claude/plugins/store/<mod>_my-mods-<hash>.json`, read by the owner's status line), so a rename
  loses session-memo's notes.
- A new mod: its folder with `.claude-plugin/plugin.json`, `hooks/hooks.json` and the hooks module, its
  entry in the marketplace file, a row in `README.md`, and its own `CLAUDE.md`.

## Checks, per mod

- `claude plugin validate <mod>` and `claude plugin test <mod>`.
- Type-check: `tsc -p <mod>` where the engine has laid `<mod>/.claude-plugin/types/` (gitignored);
  otherwise a `tsconfig.json` outside the repository whose `include` names the skill's types file and the
  mod's `hooks`, `types` and `tests`, as the skill describes.

## Engine gotchas met so far

- One `session.start` hook without a matcher per mod: register every command of the mod in it.
- `read` and `update` take an `atom` declared in the same file as the call. Share state through helper
  functions that take `$` as an argument, never through closures kept in objects: `$` is refused there.
- Change an atom's `shape` tag when the fields of its value change: a stored value outlives a reload.
- A Button `hotkey` is one digit, lowercase letter or ASCII punctuation mark. In tests it is in
  `props.hotkey`; the found `.text` is the label alone.
- In a pane the arrows walk the Buttons only while the content fits it; otherwise they scroll. A Button
  drawn `autoFocus` holds the focus ring from the start.
- An `autoFocus` element takes the ring each time its pane takes the keyboard, a click included
  (`ui.focus`, origin `plugin`), and the terminal scrolls the window to it with no `ui.scroll`.
- A test's `ui.focus` hook hears a mod's elements only under `{ plugin: '*' }`; a test's stand-in for a
  `$` call answers `{ value }`.
- The full seat (`placement: 'full'`) is granted to a press, a typed command or a prompt, not to an
  open from a `ui.key` hook. With `closeOnEscape`, Escape closes a full pane; without it, Escape only
  leaves the seat.

## Conventions

- Everything in English: code, comments, docs and the labels a person reads.
- Each mod is a fork: keep its upstream license file(s) and the fork note at the top of its hooks
  module and README.
- Change a mod's README with its code: commands, keys and what it runs.
