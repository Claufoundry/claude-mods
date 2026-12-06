// Reading changes from git: the working tree against HEAD for /subdiff, one
// commit against its first parent for /subdiffcommit.
import type { Hook } from 'claude-code'

import { parseChanges, parseHunks, parseUntracked } from './git-diff.js'
import type { Change, FileDiff, Repository, RepositoryChanges } from '../types'

/** The session's own folder, as `$.process.run` takes it for `cwd`. */
export const SESSION_FOLDER = '.'

/** Git's name for an empty tree: the base of a repository with no commit yet, and the parent of a first commit. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

export const GIT = ['git', '--no-pager', '-c', 'core.quotepath=off']
const DIFF = ['diff', '--no-color', '--no-ext-diff', '--no-renames']

/**
 * The same for the tracked files. Git names them from the root of the
 * repository, but the untracked ones (`ls-files --others`) from the folder it
 * runs in; `--relative` names both from that folder, so a path from one list
 * works as a pathspec of the diff in the other. It also keeps the list to that
 * folder, as `ls-files` does.
 */
export const TRACKED = [...DIFF, '--relative']

/**
 * Lock files, rewritten by their package manager: listed with their counts and
 * never diffed, as are the files a repository marks `linguist-generated` in its
 * `.gitattributes` (the generated SDK, the e-mail build).
 */
const LOCK_FILE_NAMES = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'composer.lock',
  'symfony.lock',
  'Cargo.lock',
  'poetry.lock',
  'Gemfile.lock',
  'go.sum',
])

/** `git check-attr` values that leave a file unmarked; any other value (`true`, `set`) marks it. */
const UNMARKED_ATTRIBUTE_VALUES = new Set(['unspecified', 'unset', 'false'])

/** Marks a generated file: GitHub's, which also collapses its diff in a pull request. */
const GENERATED_ATTRIBUTE = 'linguist-generated'

/**
 * Mark a secondary file (docs, translations): listed apart, walked by the keys
 * only on demand. `subdiff-secondary` is this mod's own, a name git and GitHub
 * do not read; GitHub's `linguist-documentation` counts too. A generated file
 * stays generated.
 */
const SECONDARY_ATTRIBUTES = ['subdiff-secondary', 'linguist-documentation']

/** The engine interface a hook receives as `$`. */
export type Engine = Parameters<Hook<'command.run'>>[0]

/** Runs git in one repository's folder. */
export type Git = (args: string[], stdin?: string) => ReturnType<Engine['process']['run']>

/** What a diff compares: `from` with `to`, or with the working tree (untracked files included) when `to` is null. */
export type DiffRange = { from: string; to: string | null }

/** Files whose diff is read: the reviewed ones and the secondary ones each have their own. */
export type FileLimits = { files: number; secondaryFiles: number }

export function gitIn($: Engine, folder: string): Git {
  return (args, stdin) => $.process.run([...GIT, ...args], stdin === undefined ? { cwd: folder } : { cwd: folder, stdin })
}

/** True when git works in the folder; false for a folder that is missing or in no repository. */
export async function isWorkTree(git: Git) {
  const inside = await git(['rev-parse', '--is-inside-work-tree']).catch(() => null)
  return inside !== null && inside.exitCode === 0
}

/** Git's base for the working tree's diff: HEAD, or the empty tree in a repository with no commit yet. */
export async function headOrEmptyTree(git: Git) {
  const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD'])
  return head.exitCode === 0 ? 'HEAD' : EMPTY_TREE
}

/** The checked-out branch, `HEAD` when detached; empty when git cannot tell (no commit yet). */
export async function branchOf(git: Git) {
  const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'])
  return branch.exitCode === 0 ? branch.stdout.trim() : ''
}

/**
 * The repositories /subdiff reads. Named folders are taken as given, relative
 * to the session's folder or absolute; with none named, the session's folder
 * when git works there, then each subfolder holding a `.git` (a folder, or the
 * file of a worktree or submodule), by name. Hidden subfolders are left out
 * (a clone kept for tooling, such as an encrypted secrets mirror): name one to read it.
 */
export async function chooseRepositories($: Engine, args: string): Promise<Repository[]> {
  const sessionName = baseName(await $.session.cwd())
  const named = args.split(/\s+/).filter(word => word !== '')
  if (named.length > 0) return named.map(word => namedRepository(word, sessionName))

  const repositories: Repository[] = []
  if (await isWorkTree(gitIn($, SESSION_FOLDER))) repositories.push({ folder: SESSION_FOLDER, label: sessionName })

  const subfolders = (await $.fs.list())
    .filter(entry => entry.kind === 'dir' && !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b))
  for (const name of subfolders) {
    if (await $.fs.exists(name + '/.git')) repositories.push({ folder: name, label: name })
  }
  return repositories
}

/** A folder as the person typed it: a trailing slash dropped, `.` labelled with the session folder's name. */
export function namedRepository(word: string, sessionName: string): Repository {
  const folder = word.length > 1 ? word.replace(/\/+$/, '') : word
  return { folder, label: folder === SESSION_FOLDER ? sessionName : folder }
}

export function baseName(folder: string) {
  return folder.replace(/\/+$/, '').split('/').pop() || folder
}

/**
 * The changes of one repository in `range`. Against the working tree its
 * untracked files come too. The reviewed files come first, then the secondary
 * ones, each with the diffs of at most its limit read; the rest are counted.
 * Generated files come last, with no diff read, and take nothing of a limit.
 */
export async function askRepository(git: Git, repository: Repository, range: DiffRange, limits: FileLimits): Promise<RepositoryChanges> {
  const failed = (error: string): RepositoryChanges => ({ repository, branch: '', files: [], hiddenFiles: 0, error })

  if (!(await isWorkTree(git))) return failed('Not a git repository.')

  const commits = range.to === null ? [range.from] : [range.from, range.to]
  const [nameStatus, numstat, others, branch] = await Promise.all([
    git([...TRACKED, '--name-status', '-z', ...commits]),
    git([...TRACKED, '--numstat', '-z', ...commits]),
    range.to === null ? git(['ls-files', '--others', '--exclude-standard', '-z']) : null,
    branchOf(git),
  ])
  if (nameStatus.exitCode !== 0) return failed(nameStatus.stderr.trim() || 'git diff selhal.')

  // A repository nested in this one, and not ignored by it, is listed as its folder: it has no diff here.
  const untracked = others === null ? [] : parseUntracked(others.stdout).filter(change => !change.path.endsWith('/'))
  const all = [...parseChanges(nameStatus.stdout, numstat.stdout), ...untracked]
  const { generated, secondary } = await markedPaths(git, all.map(change => change.path))
  const reviewable = all.filter(change => !generated.has(change.path) && !secondary.has(change.path))
  const aside = all.filter(change => !generated.has(change.path) && secondary.has(change.path))
  const shown = reviewable.slice(0, Math.max(0, limits.files))
  const shownAside = aside.slice(0, Math.max(0, limits.secondaryFiles))
  const files: FileDiff[] = [
    ...(await Promise.all(shown.map(change => diffOf(git, repository, change, commits, { isSecondary: false })))),
    ...(await Promise.all(shownAside.map(change => diffOf(git, repository, change, commits, { isSecondary: true })))),
    ...all
      .filter(change => generated.has(change.path))
      .map(change => ({ ...change, shownPath: shownPathOf(repository, change.path), hunks: [], isGenerated: true, isSecondary: false })),
  ]
  const hiddenFiles = reviewable.length - shown.length + aside.length - shownAside.length
  return { repository, branch, files, hiddenFiles, error: null }
}

/**
 * The paths among `paths` that are generated (lock files, and those the
 * repository marks `linguist-generated`) and those it marks secondary, both
 * in one `git check-attr`. A path can be in both: generated wins.
 */
async function markedPaths(git: Git, paths: string[]): Promise<{ generated: Set<string>; secondary: Set<string> }> {
  const generated = new Set(paths.filter(path => LOCK_FILE_NAMES.has(path.split('/').pop() ?? '')))
  const secondary = new Set<string>()
  if (paths.length === 0) return { generated, secondary }

  // With -z, git answers `<path>\0<attribute>\0<value>\0` per path and attribute.
  const marked = await git(['check-attr', '-z', '--stdin', GENERATED_ATTRIBUTE, ...SECONDARY_ATTRIBUTES], paths.join('\0')).catch(() => null)
  if (marked === null || marked.exitCode !== 0) return { generated, secondary }
  const fields = marked.stdout.split('\0')
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const [path, attribute, value] = fields.slice(i, i + 3)
    if (path === undefined || attribute === undefined || value === undefined || UNMARKED_ATTRIBUTE_VALUES.has(value)) continue
    if (attribute === GENERATED_ATTRIBUTE) generated.add(path)
    else if (SECONDARY_ATTRIBUTES.includes(attribute)) secondary.add(path)
  }
  return { generated, secondary }
}

const shownPathOf = (repository: Repository, path: string) =>
  repository.folder === SESSION_FOLDER ? path : repository.folder + '/' + path

/** One file with its hunks. An untracked file gets its counts from them. */
async function diffOf(git: Git, repository: Repository, change: Change, commits: string[], { isSecondary }: { isSecondary: boolean }): Promise<FileDiff> {
  const shownPath = shownPathOf(repository, change.path)
  if (change.isBinary) return { ...change, shownPath, hunks: [], isGenerated: false, isSecondary }

  // `--no-index` exits 1 when the files differ, which an untracked file always does.
  const shown =
    change.status === 'untracked'
      ? await git([...DIFF, '--no-index', '--', '/dev/null', change.path])
      : await git([...TRACKED, ...commits, '--', change.path])
  const hunks = parseHunks(shown.stdout)
  if (change.status !== 'untracked') return { ...change, shownPath, hunks, isGenerated: false, isSecondary }

  const added = hunks.reduce((sum, hunk) => sum + hunk.lines.filter(line => line.startsWith('+')).length, 0)
  return { ...change, shownPath, added, hunks, isGenerated: false, isSecondary }
}
