# claude-mods

Claude Code mods (plugins with a hooks module) with Czech labels. Each is a fork of a published mod
and keeps its license.

| Mod | What it does |
| :- | :- |
| [session-memo](session-memo/README.md) | `/memo`: a per-session notepad in a pane; Claude never reads the notes. Fork of [Akagamisora/session-memo](https://github.com/Akagamisora/session-memo) (MIT) |
| [subdiff](subdiff/README.md) | `/subdiff`: the uncommitted changes of several git repositories, each diff in two columns; `/subdiffcommit <folder>`: one commit of a folder's branch the same way. Fork of [neteye-platform/cc-split-diff-view](https://github.com/neteye-platform/cc-split-diff-view) (MIT OR Apache-2.0) |

## Install

At the prompt of a terminal session:

```
/plugin install session-memo --marketplace Claufoundry/claude-mods
/plugin install subdiff --marketplace Claufoundry/claude-mods
```

From a shell:

```bash
claude plugin install session-memo --marketplace Claufoundry/claude-mods
claude plugin install subdiff --marketplace Claufoundry/claude-mods
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add
marketplace with `Claufoundry/claude-mods`, then Add plugin.

## Working on a clone

Add the clone as the marketplace, so the mods run from its folders and an edit reaches a session with
`/reload-plugins`, with no new version:

```bash
claude plugin marketplace add <clone folder>
claude plugin install session-memo@my-mods
claude plugin install subdiff@my-mods
```

`claude plugin validate <mod folder>` and `claude plugin test <mod folder>` check a mod.
