// /subdiffcommit <folder>: the commits of the folder's current branch; the one
// picked is drawn as /subdiff draws the working tree.
import { atom, read, update } from 'claude-code'
import type { On } from 'claude-code'

import { EMPTY_TREE, askRepository, baseName, branchOf, chooseRepositories, gitIn, isWorkTree, namedRepository } from './changes.js'
import type { Engine } from './changes.js'
import { KEYS, MAX_FILES, MAX_SECONDARY_FILES, countOf, drawChanges, readOpenFile, readSnapshot, reveal, storeSnapshot, toast, writeSnapshot } from './changes-pane.js'
import type { Kit, PaneId, PluralForms } from './changes-pane.js'
import type { Commit, CommitList, Repository } from '../types'

/** The command, as `register.ts` registers it at session start. */
export const SUBDIFFCOMMIT_COMMAND = {
  name: 'subdiffcommit',
  description: 'Commits of the current branch of a folder; the one picked is shown side by side: /subdiffcommit backend',
}

/**
 * Commits listed: the newest of the current branch that touch the folder. Ten,
 * so each has a digit as its hotkey: 1 to 9, then 0.
 */
const LISTED_COMMITS = 10

/**
 * The pane's rows: the whole list, two rows a commit a blank one apart under
 * a heading of two. The arrows walk the commits only while the list shows
 * whole; a pane it overflows scrolls on them instead.
 */
const PANE_ROWS = 2 + 1 + LISTED_COMMITS * 3 + 1

/**
 * A commit in `git log`'s output: its fields apart by the unit separator, the
 * commits by NUL (`-z`). The parents are apart by spaces, none for a first commit.
 */
const FIELD_SEPARATOR = '\u001f'
const LOG_FORMAT = ['%H', '%h', '%P', '%s', '%an', '%ad'].join('%x1f')
const DATE_FORMAT = 'format:%Y-%m-%d %H:%M'

const COMMITS: PluralForms = ['commit', 'commits']

// Change the tag when the fields of a value change: it declines what an
// earlier version stored, which outlives a reload.
const commitList = atom({ plugin: 'subdiff', key: 'commitList' } as const, null, { shape: 'commit-list-1' })
const pickedCommit = atom({ plugin: 'subdiff', key: 'pickedCommit' } as const, null, { shape: 'picked-commit-1' })

const PANE: PaneId = 'subdiffcommit'

/**
 * Answers `/subdiffcommit <folder>` and draws its pane: the newest commits of
 * the folder's current branch; the one picked shows its diff against its
 * first parent, walked with the keys of /subdiff.
 *
 * @param on the engine's registrar
 */
export function registerSubdiffCommit(on: On) {
  on('command.run', { command: SUBDIFFCOMMIT_COMMAND.name }, async ($, e) => {
    const words = e.args.split(/\s+/).filter(word => word !== '')
    const [word] = words
    if (word === undefined) return { text: await folderNeeded($) }
    if (words.length > 1) return { text: 'Name one folder only: /subdiffcommit backend' }

    const list = await listCommits($, namedRepository(word, baseName(await $.session.cwd())))
    if (list.kind === 'error') return { text: list.message }

    await update($, commitList, () => list)
    await update($, pickedCommit, () => null)
    await writeSnapshot($, PANE, null)
    // The whole window; rows and columns are the seat it returns to when the person leaves it.
    await $.ui.open({ id: PANE, title: 'Subdiff commit', focus: true, closeOnEscape: true, placement: 'full', rows: PANE_ROWS, columns: 120 })
    return { text: `Subdiffcommit: ${list.repository.label}${list.branch === '' ? '' : ` (${list.branch})`}, ${countOf(list.commits.length, COMMITS)}.` }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const kit: Kit = $.ui.resolve(e)
    const list = await read($, commitList)
    const picked = await read($, pickedCommit)

    if (list === null) return kit.Text({ dimColor: true, children: ['Run /subdiffcommit <folder> to list the commits.'] })
    if (list.kind === 'error') return kit.Text({ color: 'error', children: [list.message] })
    if (picked === null) return drawCommitList($, kit, list)

    const current = await readSnapshot($, PANE)
    if (current === null) return kit.Text({ dimColor: true, children: [`Loading ${picked.shortHash}…`] })
    if (current.kind === 'error') return kit.Text({ color: 'error', children: [current.message] })

    const open = await readOpenFile($, PANE)
    return drawChanges($, kit, PANE, current.repositories, open, e.props.bodyColumns, {
      heading: commitHeading(kit, picked),
      // The list runs newest first: newer is up, so its key is left of older's, as on the keyboard.
      extraKeys: [
        [
          { name: 'newer-commit', hotkey: KEYS.newerCommit, label: 'newer', onPress: () => void stepCommit($, picked, -1) },
          { name: 'older-commit', hotkey: KEYS.olderCommit, label: 'older commit', onPress: () => void stepCommit($, picked, 1) },
        ],
        [{ name: 'back', hotkey: KEYS.back, label: 'back to commits', onPress: () => void backToList($, picked) }],
      ],
    })
  })
}

/** The answer to `/subdiffcommit` with no folder: how to name one, and the repositories found. */
async function folderNeeded($: Engine) {
  const found = (await chooseRepositories($, '')).map(repository => repository.folder)
  const hint = found.length === 0 ? '' : ` Repositories in the session folder: ${found.join(', ')}.`
  return `Name a repository folder: /subdiffcommit backend.${hint}`
}

/** The newest commits of the folder's current branch that touch the folder. */
async function listCommits($: Engine, repository: Repository): Promise<CommitList> {
  const git = gitIn($, repository.folder)
  if (!(await isWorkTree(git))) return { kind: 'error', message: `${repository.label}: Not a git repository.` }

  const log = await git(['log', '-z', `-n${LISTED_COMMITS}`, `--format=${LOG_FORMAT}`, `--date=${DATE_FORMAT}`, '--', '.'])
  if (log.exitCode !== 0) return { kind: 'error', message: `${repository.label}: ${log.stderr.trim() || 'git log selhal.'}` }
  const commits = parseCommits(log.stdout)
  if (commits.length === 0) return { kind: 'error', message: `${repository.label}: No commit on the branch.` }
  return { kind: 'commits', repository, branch: await branchOf(git), commits }
}

/** The commits of `git log -z` in `LOG_FORMAT`; a record missing a field is left out. */
export function parseCommits(output: string): Commit[] {
  return output.split('\0').flatMap(record => {
    const [hash, shortHash, parents, subject, author, date] = record.replace(/^\n/, '').split(FIELD_SEPARATOR)
    if (hash === undefined || shortHash === undefined || parents === undefined || subject === undefined || author === undefined || date === undefined) {
      return []
    }
    return [{ hash, shortHash, parents: parents.split(' ').filter(parent => parent !== ''), subject, author, date }]
  })
}

/** Shows the commit's diff against its first parent (the empty tree for a first commit). */
async function pickCommit($: Engine, commit: Commit) {
  const list = await read($, commitList)
  if (list === null || list.kind !== 'commits') return
  await update($, pickedCommit, () => commit)
  await writeSnapshot($, PANE, null)

  const range = { from: commit.parents[0] ?? EMPTY_TREE, to: commit.hash }
  const changes = await askRepository(gitIn($, list.repository.folder), list.repository, range, { files: MAX_FILES, secondaryFiles: MAX_SECONDARY_FILES })
  // The branch belongs to the list; a commit's diff has none.
  await storeSnapshot($, PANE, { kind: 'changes', repositories: [{ ...changes, branch: '' }] }, { keepOpen: false })
  await $.ui.scroll({ to: 'start', in: PANE }).catch(() => undefined)
}

/**
 * Shows the commit next to the shown one in the list: `1` the older (below),
 * `-1` the newer (above). Past either end of the list it says so and stays.
 */
async function stepCommit($: Engine, shown: Commit, step: 1 | -1) {
  const list = await read($, commitList)
  if (list === null || list.kind !== 'commits') return
  const index = list.commits.findIndex(commit => commit.hash === shown.hash)
  if (index === -1) return
  const target = list.commits[index + step]
  if (target === undefined) {
    const end = step === 1 ? `No older commit in the list (it has ${countOf(list.commits.length, COMMITS)}).` : 'No newer commit on the branch.'
    return toast($, end)
  }
  await pickCommit($, target)
}

/** Back to the list, the focus on the commit that was shown. */
async function backToList($: Engine, shown: Commit) {
  await update($, pickedCommit, () => null)
  await $.ui.focus({ requestId: PANE, key: commitKey(shown) }).catch(() => undefined)
  await reveal($, PANE, commitKey(shown), 'center')
}

const commitKey = (commit: Commit) => 'commit:' + commit.hash

/**
 * The commits, newest first, a blank line apart: the subject on its digit,
 * then hash, author and date dim. The subject is the Button the focus ring
 * walks with the arrows, drawn inverted under it; the first takes the ring
 * when the pane takes the keyboard.
 */
function drawCommitList($: Engine, { Box, Text, Button }: Kit, list: Extract<CommitList, { kind: 'commits' }>) {
  const heading = Box({
    flexDirection: 'column',
    children: [
      Box({
        flexDirection: 'row',
        children: [
          Text({ bold: true, children: [list.repository.label] }),
          list.branch === '' ? null : Text({ dimColor: true, children: [` (${list.branch})`] }),
          Text({ dimColor: true, children: [` · ${countOf(list.commits.length, COMMITS)}`] }),
        ],
      }),
      Text({ dimColor: true, children: ['↑↓ or Tab select · Enter, a digit or a click opens · Esc closes the pane'] }),
    ],
  })
  return Box({
    flexDirection: 'column',
    gap: 'md',
    children: [
      heading,
      ...list.commits.map((commit, index) => {
        const isMerge = commit.parents.length > 1
        return Box({
          flexDirection: 'column',
          children: [
            Button({
              key: commitKey(commit),
              plain: true,
              hotkey: String((index + 1) % 10),
              ...(index === 0 ? { autoFocus: true as const } : {}),
              onPress: () => void pickCommit($, commit),
              children: [commit.subject],
            }),
            // Indented as far as the subject, past `1: `.
            Text({ dimColor: true, children: [`   ${commit.shortHash} · ${commit.author} · ${commit.date}${isMerge ? ' · merge' : ''}`] }),
          ],
        })
      }),
    ],
  })
}

/** The picked commit above its diff: hash and subject, then author, date and what it is compared with. */
function commitHeading({ Box, Text }: Kit, commit: Commit) {
  const comparedWith =
    commit.parents.length === 0 ? ' · first commit, against the empty tree' : commit.parents.length > 1 ? ' · merge, against its first parent' : ''
  return Box({
    flexDirection: 'column',
    children: [
      Text({ bold: true, children: [`${commit.shortHash} ${commit.subject}`] }),
      Text({ dimColor: true, children: [`${commit.author}, ${commit.date}${comparedWith}`] }),
    ],
  })
}
