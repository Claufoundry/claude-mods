# subdiff

`/subdiff` opens a pane with the uncommitted changes of several git repositories at once, each diff in
two columns: removed lines on the left, added lines on the right. `/subdiffcommit <folder>` lists the
commits of one repository and draws the one picked the same way. Fork of
[neteye-platform/cc-split-diff-view](https://github.com/neteye-platform/cc-split-diff-view) 1.2.1
(MIT OR Apache-2.0): its `/diffsplit` pane, reading more than one repository. The
redrawing of the Edit, Write and Bash results in the transcript is left out.

| Command | What it reads |
| :- | :- |
| `/subdiff` | The session's folder when it is a git repository, then every subfolder holding a `.git`, by name; hidden subfolders (`.secrets`) only when named |
| `/subdiff backend frontend` | Only the folders named, relative to the session's folder or absolute; `.` is the session's folder |
| `/subdiffcommit backend` | The newest 10 commits of the folder's current branch that touch the folder; the folder is required, one only |

## /subdiff

For each repository with a change the pane lists its branch and its changed files against `HEAD`,
untracked files included (`.gitignore` respected); a repository with none is left out. Each file shows
its status letter as git's short status has it, in color (`M` changed, `N` new, tracked or not, `D`
deleted), then its path from its repository's folder, which the repository's heading above it names
(`src/...` under `backend`). One file is open at a time, with its diff under its name; the others are
one row each. `/subdiff` opens the first file with a diff.

The top row holds the keys on the left and the counts on the right: files, generated and secondary
ones, lines added and removed. Next sits on the right, as on the keyboard: `n` `m` for the changes,
`j` `k` for the files, drawn as a pair (`n: prev / m: next change`).

One side alone draws its lines over the whole width; the lines only the other side has are one dim
row a run (`+ 3 added lines` under the old side, `- 3 removed lines` under the new), and the change
keys still stop there. The choice holds for both panes and outlasts a reload.

The change the keys went to has a bar in the accent color beside its rows, and the open file's row
says where they are, `change 3 of 7`, in the same color (`7 changes` before the first press).

| Key | What it does |
| :- | :- |
| `m` | Next change; past the open file's last one, the next file with a change opens on its first, and the open one closes |
| `n` | Previous change; before the first one, the previous file opens on its last change |
| `k` / `j` | Next / previous file, opened at its top |
| `h` / `l` | Steps the diff through left only, both sides and right only: the old or the new side alone over the whole width, or both half each; the row names what a press gives, and a key at its end is left out |
| `v` | Lists the secondary files and has the keys walk them; again, hides them |
| `r` | Reloads |
| `Enter` or a click on a file | Opens it, or closes it when it is the open one |
| `Esc` | Closes the pane |

The keys work while the pane holds the focus: `/subdiff` gives it the focus; after typing in the
prompt, click the pane or press `ctrl+x tab`. A mod's hotkey is one letter, digit or punctuation mark,
so there are no function keys (F7). They walk the files across the repositories, generated ones left
out. The pane reloads by itself after Edit, Write, NotebookEdit or Bash, and every 3 seconds while
open; a reload keeps the open file.

Both commands open their pane over the whole window (`placement: "full"`), one row left to Claude
Code, as two columns need the width: docked beside the fullscreen transcript a pane gets at most 45%
of it. `ctrl+c`, a chord such as `ctrl+t`, or a dialog (a permission prompt) returns it to its usual
seat, docked or above the prompt, and a click or `ctrl+x tab` gives it the window again. Off the
fullscreen layout the whole window is the tallest pane above the prompt.

Lock files (`pnpm-lock.yaml`, `composer.lock`, `symfony.lock` and the like) and the files a repository
marks `linguist-generated` in its `.gitattributes` (the generated SDK, the e-mail build) need no review:
they are listed dim, with their counts and `generated`, their diff is never read, and they
count toward no limit.

Secondary files (docs, translations) are the ones a repository marks `subdiff-secondary` in its
`.gitattributes`, or GitHub's `linguist-documentation`; a generated file stays generated. Their
diffs are read, at most 100 apart from the others, but they wait behind one row per repository,
`▸ 14 secondary files (v to show)`, and the keys skip them; `v` or a press on that row lists them
after the reviewed files and the keys walk them, in both panes. Git and GitHub do not read the
attribute, so marking files changes nothing else. A pattern is unmarked again on a later line:
`/messages/cs/** -subdiff-secondary` keeps the Czech source text under review.

The diffs of at most 100 other files are read, shared by the repositories in their order; the rest are
counted. The open file draws at most 1200 rows and what is left of 80000 characters after the file rows
(the engine draws one tree of at most 100000); what is cut says `… N more lines`, and the keys stop
at the last change drawn. Colors and syntax highlighting are Claude Code's own (the `Code` element with
`format: 'diff'`).

## /subdiffcommit

The pane lists the commits newest first, a blank line apart: the subject, and under it dim the short
hash, author, date and `merge` for a merge. The first holds the focus, drawn inverted; `↑` `↓` or `Tab`
move it and `Enter` opens it, or `1`-`9` and `0` open a commit at once, or a click. The pane asks for
rows enough to show the list whole, as the arrows walk the commits only then: in a pane the list
overflows (one dragged smaller) they scroll, and `Tab` still walks. The picked commit is drawn against its first parent (a
merge shows what it brought to the branch, a first commit is compared with the empty tree), with the
same files, generated files and keys as `/subdiff`. `.` shows the older commit (the next one down the
list) and `,` the newer one, left of it as on the keyboard; past either end of the list a toast says so.
`b` goes back to the list, the focus on the commit shown. There is no reload and no polling: a commit does not
change.

## What it runs

The mod runs `git` (read-only commands: `rev-parse`, `diff`, `log`, `ls-files`, `check-attr`, `hash-object --stdin-paths`
without `-w`) in the repositories it reads, lists the session's folder and checks its subfolders for
`.git`. It writes nothing and makes no network calls.

## Install

From the marketplace of this repository: see its [README](../README.md).
