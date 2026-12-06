// /subdiff: the uncommitted changes of several repositories in one pane.
import { atom, read, update } from 'claude-code'
import type { On } from 'claude-code'

import { askRepository, chooseRepositories, gitIn, headOrEmptyTree, isWorkTree, TRACKED } from './changes.js'
import type { Engine } from './changes.js'
import { CHANGED_FILES, KEYS, MAX_FILES, MAX_SECONDARY_FILES, countOf, drawChanges, fileCount, readOpenFile, readSnapshot, storeSnapshot } from './changes-pane.js'
import type { Kit, PaneId } from './changes-pane.js'
import type { Repository, RepositoryChanges, Snapshot } from '../types'

/** The command, as `register.ts` registers it at session start. */
export const SUBDIFF_COMMAND = {
  name: 'subdiff',
  description: 'Necommitnuté změny repa sezení a rep v podsložkách ve dvou sloupcích; /subdiff backend frontend ukáže jen tato',
}

/** How often the open pane looks for changes made outside the tools Claude runs. */
const POLL_MS = 3000

/** Tools that can change a working tree: the open pane reloads when one ends. */
const WRITING_TOOLS = ['Edit', 'Write', 'NotebookEdit', 'Bash'] as const

// Change the tag when the fields of a value change: it declines what an
// earlier version stored, which outlives a reload.
const chosenRepositories = atom({ plugin: 'subdiff', key: 'repositories' } as const, [], { shape: 'repositories-1' })

const PANE: PaneId = 'subdiff'

// The module's own, so a reload of the code starts them over: what the pane
// drew last (see `fingerprint`), the timer that watches the trees, and whether
// a refresh is under way.
let seen = ''
let timer: { cancel: () => void } | undefined
let isRefreshing = false

/**
 * Answers `/subdiff` and draws its pane: with no arguments it reads the
 * session's folder, when that is a repository, and every subfolder that holds
 * a `.git`; `/subdiff backend frontend` reads the folders named.
 *
 * @param on the engine's registrar
 */
export function registerSubdiff(on: On) {
  on('command.run', { command: SUBDIFF_COMMAND.name }, async ($, e) => {
    const repositories = await chooseRepositories($, e.args)
    await update($, chosenRepositories, () => repositories)
    const loaded = await load($, { isReload: false })
    seen = await fingerprint($).catch(() => '')
    // The whole window; rows and columns are the seat it returns to when the person leaves it.
    await $.ui.open({ id: PANE, title: 'Subdiff', focus: true, closeOnEscape: true, placement: 'full', rows: 30, columns: 120 })

    // While the pane is open, look at the trees now and then: it ends itself when the pane closes.
    timer?.cancel()
    timer = $.clock.every(POLL_MS, () => void refresh($))
    if (loaded.kind === 'error') return { text: loaded.message }
    return { text: summary(loaded.repositories) }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const kit: Kit = $.ui.resolve(e)
    const current = await readSnapshot($, PANE)
    const open = await readOpenFile($, PANE)

    if (current === null) return kit.Text({ dimColor: true, children: ['Změny načte /subdiff.'] })
    if (current.kind === 'error') return kit.Text({ color: 'error', children: [current.message] })

    return drawChanges($, kit, PANE, current.repositories, open, e.props.bodyColumns, {
      heading: kit.Text({ bold: true, children: ['Necommitnuté změny'] }),
      extraKeys: [{ name: 'reload', hotkey: KEYS.reload, label: 'obnovit', onPress: () => void reloadNow($) }],
    })
  })

  // A tool that may have written files: the open pane shows it at once.
  on('tool.call', { tool: WRITING_TOOLS }, async ($, e, next) => {
    const ran = await next(e)
    void refresh($)
    return ran
  })
}

/** Asks git for the changes of the chosen repositories and keeps them; a reload keeps the open file. */
async function load($: Engine, { isReload }: { isReload: boolean }): Promise<Snapshot> {
  const result = await ask($, await read($, chosenRepositories))
  await storeSnapshot($, PANE, result, { keepOpen: isReload })
  return result
}

async function ask($: Engine, repositories: Repository[]): Promise<Snapshot> {
  if (repositories.length === 0) {
    return { kind: 'error', message: 'Ve složce sezení ani v jejích podsložkách není žádný git repozitář.' }
  }

  // One after another, so the file limits are shared: the first repositories take what they need.
  const read: RepositoryChanges[] = []
  let filesLeft = MAX_FILES
  let secondaryFilesLeft = MAX_SECONDARY_FILES
  for (const repository of repositories) {
    const git = gitIn($, repository.folder)
    // A folder git does not work in fails in askRepository, which says so.
    const from = await headOrEmptyTree(git).catch(() => 'HEAD')
    const changes = await askRepository(git, repository, { from, to: null }, { files: filesLeft, secondaryFiles: secondaryFilesLeft })
    filesLeft -= changes.files.filter(file => !file.isGenerated && !file.isSecondary).length
    secondaryFilesLeft -= changes.files.filter(file => file.isSecondary).length
    read.push(changes)
  }
  return { kind: 'changes', repositories: read }
}

/**
 * A stand-in for the state of the working trees: per repository, the diff of
 * the tracked files and the names and content hashes of the untracked ones.
 * Two equal strings mean nothing changed, and the pane is not drawn again.
 */
async function fingerprint($: Engine): Promise<string> {
  const repositories = await read($, chosenRepositories)
  const parts = await Promise.all(
    repositories.map(async repository => {
      const git = gitIn($, repository.folder)
      if (!(await isWorkTree(git))) return repository.folder + ':none'
      const [diff, others] = await Promise.all([git([...TRACKED, await headOrEmptyTree(git)]), git(['ls-files', '--others', '--exclude-standard', '-z'])])
      const paths = others.stdout.split('\0').filter(path => path !== '' && !path.endsWith('/'))
      const hashes = paths.length === 0 ? '' : (await git(['hash-object', '--stdin-paths'], paths.join('\n'))).stdout
      return [repository.folder, diff.stdout, others.stdout, hashes].join('\u0001')
    }),
  )
  return parts.join('\u0002')
}

/** Reloads the pane whether or not the trees changed: the person asked. */
async function reloadNow($: Engine) {
  await load($, { isReload: true })
  seen = await fingerprint($).catch(() => seen)
}

/**
 * Reloads the pane if it is open and the working trees are not what it drew.
 * Never throws and never runs twice at once; a failure is tried again on the
 * next tick.
 */
async function refresh($: Engine) {
  if (isRefreshing) return
  isRefreshing = true
  try {
    if (!(await $.ui.panes()).some(open => open.id === PANE)) {
      timer?.cancel()
      timer = undefined
      return
    }
    const now = await fingerprint($)
    if (now === seen) return
    await load($, { isReload: true })
    seen = now
  } catch {
    // The next tick tries again.
  } finally {
    isRefreshing = false
  }
}

/** The command's answer: the changed files per repository. */
function summary(repositories: RepositoryChanges[]) {
  const total = repositories.reduce((sum, changes) => sum + fileCount(changes), 0)
  const labels = repositories.map(changes => changes.repository.label).join(', ')
  if (total === 0) return `Žádné necommitnuté změny (${labels}).`
  const parts = repositories.filter(changes => fileCount(changes) > 0).map(changes => `${changes.repository.label} ${fileCount(changes)}`)
  return `Subdiff otevřen: ${countOf(total, CHANGED_FILES)} (${parts.join(', ')}).`
}
