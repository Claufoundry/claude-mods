/** How git sees a changed file. */
export type ChangeStatus = 'modified' | 'added' | 'deleted' | 'untracked'

/** One changed file, its path as git names it from the repository's folder. */
export type Change = {
  path: string
  status: ChangeStatus
  added: number
  removed: number
  /** Git cannot show a text diff of the file. */
  isBinary: boolean
}

/** One hunk of a unified diff; `lines` keep their ' ', '-', '+' or '\' mark. */
export type Hunk = {
  oldStart: number
  newStart: number
  lines: string[]
}

/** A changed file with the diff git gave for it. */
export type FileDiff = Change & {
  hunks: Hunk[]
  /** The path the pane shows and keys the file by: the repository's folder, then `path`. */
  shownPath: string
  /**
   * A lock file, or one the repository marks `linguist-generated`: listed with
   * its counts, its diff never read (`hunks` empty).
   */
  isGenerated: boolean
  /**
   * One the repository marks `subdiff-secondary` or `linguist-documentation`
   * (docs, translations): its diff is read, but the pane lists it, and the keys
   * walk it, only once the person asks. Never also generated.
   */
  isSecondary: boolean
}

/** A repository the pane reads: the folder git runs in, relative to the session's folder. */
export type Repository = {
  /** The folder as `$.process.run` takes it as `cwd`: `.` for the session's own folder. */
  folder: string
  /** The name the pane shows: the folder, or the session folder's own name for `.`. */
  label: string
}

/** What git reported for one repository. */
export type RepositoryChanges = {
  repository: Repository
  /** The checked-out branch, or `HEAD` when detached; empty when git could not tell. */
  branch: string
  files: FileDiff[]
  /** Changed files past the limit: counted, not shown. */
  hiddenFiles: number
  /** Why git gave nothing for this repository, or null. */
  error: string | null
}

/** The one file the pane shows open, and the change the keys last went to in it. */
export type OpenFile = {
  /** The open file's `shownPath`; null when every file is closed. */
  path: string | null
  /** The 0-based change the keys went to; -1 when the file was opened at its top. */
  change: number
}

/** What the pane drew last. */
export type Snapshot =
  | {
      kind: 'changes'
      repositories: RepositoryChanges[]
    }
  | { kind: 'error'; message: string }

/** A commit of `/subdiffcommit`'s list. */
export type Commit = {
  hash: string
  shortHash: string
  /** Its parents' hashes: none for a first commit, two or more for a merge. */
  parents: string[]
  subject: string
  author: string
  /** The author date, as `git log` wrote it (`2026-12-05 18:37`). */
  date: string
}

/**
 * Which columns of the open file's split diff the panes draw: both, half the
 * width each, or the old (`left`) or the new (`right`) one over the whole width.
 */
export type DiffSide = 'left' | 'both' | 'right'

/** The commits `/subdiffcommit` lists for its folder, or why it has none. */
export type CommitList =
  | { kind: 'commits'; repository: Repository; branch: string; commits: Commit[] }
  | { kind: 'error'; message: string }

declare module 'claude-code' {
  interface PluginState {
    subdiff: {
      /** `/subdiff`'s changes. */
      snapshot: Shaped<Snapshot | null>
      /** The repositories the last `/subdiff` chose, which a reload reads again. */
      repositories: Shaped<Repository[]>
      /** The file open in `/subdiff`'s pane, and the change the keys went to. */
      open: Shaped<OpenFile>
      /** The commits `/subdiffcommit` listed. */
      commitList: Shaped<CommitList | null>
      /** The commit picked from the list; null while the list shows. */
      pickedCommit: Shaped<Commit | null>
      /** The picked commit's changes; null while they load. */
      commitSnapshot: Shaped<Snapshot | null>
      /** The file open in `/subdiffcommit`'s pane, and the change the keys went to. */
      commitOpen: Shaped<OpenFile>
      /** Whether both panes list the secondary files and the keys walk them. */
      showSecondary: Shaped<boolean>
      /** Which columns of the split diff both panes draw. */
      diffSide: Shaped<DiffSide>
    }
  }
}
