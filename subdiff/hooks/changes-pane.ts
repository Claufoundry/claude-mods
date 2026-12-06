// The pane both commands draw: one file open at a time as a split diff, walked
// change by change or file by file with the keys.
import { atom, read, update } from 'claude-code'
import type { ElementTable, RenderElement } from 'claude-code'

import type { Engine } from './changes.js'
import { TEXT_BUDGET, drawFit, fitHunks } from './draw.js'
import type { Fit, Kit as DrawKit } from './draw.js'
import { changeStarts } from './split-rows.js'
import type { ChangeStatus, DiffSide, FileDiff, OpenFile, RepositoryChanges, Snapshot } from '../types'

/**
 * Rows the one open file draws before "… N more lines"; the pane scrolls. A
 * row is about thirteen nodes of the tree (ten, and the mark's three) and the
 * engine refuses a tree of more than 20000, which leaves the pane blank.
 */
const MAX_OPEN_ROWS = 1200

/** Files whose diff is read at once on load; the rest are counted, not shown. */
export const MAX_FILES = 100

/** The same for the secondary files (docs, translations), apart, so they never crowd out the reviewed ones. */
export const MAX_SECONDARY_FILES = 100

/**
 * The pane's hotkeys, pressed while it holds the focus. A hotkey is one
 * lowercase letter, digit or punctuation mark: no function keys. Next sits on
 * the right of previous, as on the keyboard.
 */
export const KEYS = {
  previousChange: 'n',
  nextChange: 'm',
  previousFile: 'j',
  nextFile: 'k',
  reload: 'r',
  back: 'b',
  /** Lists the secondary files and has the keys walk them, or hides them again. */
  secondary: 'v',
  /** The split diff one step towards its left (old) or right (new) side alone: left only, both, right only. */
  leftSide: 'h',
  rightSide: 'l',
  /** /subdiffcommit: the commit above and below the shown one in the list. */
  newerCommit: ',',
  olderCommit: '.',
} as const

/** A change of a file just opened is drawn by the next redraw: how often, and how long apart, to look for it. */
const SCROLL_ATTEMPTS = 5
const SCROLL_RETRY_MS = 40

/** Characters a file's row takes besides its path: the folding mark, the status letter, the counts and the label. */
const FILE_ROW_CHARS = 32

/** A noun's singular and plural form. */
export type PluralForms = readonly [string, string]
export const FILES: PluralForms = ['file', 'files']
export const CHANGED_FILES: PluralForms = ['changed file', 'changed files']
const MORE_FILES: PluralForms = ['more file', 'more files']
const SECONDARY_FILES: PluralForms = ['secondary file', 'secondary files']
const GENERATED_FILES: PluralForms = ['generated', 'generated']
const CHANGES: PluralForms = ['change', 'changes']

/** The letter before a file's path, as git's short status has it, and its color: N for a new file, tracked or not. */
const STATUS_MARKS: Record<ChangeStatus, { letter: string; color: 'warning' | 'success' | 'error' }> = {
  modified: { letter: 'M', color: 'warning' },
  added: { letter: 'N', color: 'success' },
  untracked: { letter: 'N', color: 'success' },
  deleted: { letter: 'D', color: 'error' },
}

export type Kit = DrawKit & Pick<ElementTable<'terminal'>, 'Button'>

/** The two panes, by the id each is opened and drawn under. */
export type PaneId = 'subdiff' | 'subdiffcommit'

// Each pane's changes and the file open in it. The engine lists the state a
// module reads and writes from its `read` and `update` calls, which must name
// an atom of their own file, and refuses `$` handed to a closure: so the atoms
// live here, and the functions below pick one by the pane's id.
// Change the tag when the fields of a value change: it declines what an
// earlier version stored, which outlives a reload.
const workingTreeSnapshot = atom({ plugin: 'subdiff', key: 'snapshot' } as const, null, { shape: 'snapshot-3' })
const workingTreeOpenFile = atom({ plugin: 'subdiff', key: 'open' } as const, { path: null, change: -1 }, { shape: 'open-1' })
const commitSnapshot = atom({ plugin: 'subdiff', key: 'commitSnapshot' } as const, null, { shape: 'snapshot-3' })
const commitOpenFile = atom({ plugin: 'subdiff', key: 'commitOpen' } as const, { path: null, change: -1 }, { shape: 'open-1' })
/** Whether both panes list the secondary files and the keys walk them: hidden until the person asks. */
const showSecondary = atom({ plugin: 'subdiff', key: 'showSecondary' } as const, false, { shape: 'show-secondary-1' })
/** Which columns of the split diff both panes draw. */
const diffSide = atom({ plugin: 'subdiff', key: 'diffSide' } as const, 'both' as DiffSide, { shape: 'diff-side-1' })

/** The sides in the order the keys step through them, left to right. */
const SIDES: readonly DiffSide[] = ['left', 'both', 'right']

/** How many changes each pane drew of each file it opened: the keys stop at those. A reload of the code starts them over. */
const drawnChanges: Record<PaneId, Map<string, number>> = { subdiff: new Map(), subdiffcommit: new Map() }

/** The pane's changes; read while drawing, it redraws the pane when they change. */
export async function readSnapshot($: Engine, pane: PaneId): Promise<Snapshot | null> {
  return pane === 'subdiff' ? read($, workingTreeSnapshot) : read($, commitSnapshot)
}

export async function writeSnapshot($: Engine, pane: PaneId, value: Snapshot | null) {
  if (pane === 'subdiff') await update($, workingTreeSnapshot, () => value)
  else await update($, commitSnapshot, () => value)
}

/** The file open in the pane; read while drawing, it redraws the pane when it changes. */
export async function readOpenFile($: Engine, pane: PaneId): Promise<OpenFile> {
  return pane === 'subdiff' ? read($, workingTreeOpenFile) : read($, commitOpenFile)
}

async function updateOpenFile($: Engine, pane: PaneId, change: (open: OpenFile) => OpenFile) {
  if (pane === 'subdiff') await update($, workingTreeOpenFile, change)
  else await update($, commitOpenFile, change)
}

/** A key of the pane's keys row: reload, back to the list. */
export type ExtraKey = { name: string; hotkey: string; label: string; onPress: () => void }

/** Keys drawn together, a slash apart (`n: prev / m: next change`): a pair that walks one way and back. */
export type KeyGroup = readonly ExtraKey[]

/** A number with its noun: 1 file, 5 files. */
export function countOf(count: number, [one, many]: PluralForms) {
  return `${count} ${count === 1 ? one : many}`
}

export const fileCount = (changes: RepositoryChanges) => changes.files.length + changes.hiddenFiles

/** The files the keys walk, in the pane's order: every changed file but the generated ones, the secondary ones when shown. */
function reviewableFiles(current: Snapshot | null, isSecondaryShown: boolean): FileDiff[] {
  if (current === null || current.kind !== 'changes') return []
  return current.repositories.flatMap(changes => changes.files).filter(file => !file.isGenerated && (isSecondaryShown || !file.isSecondary))
}

/**
 * Shows the secondary files in both panes, or hides them again: a file of
 * them open in `pane` then closes.
 */
async function toggleSecondary($: Engine, pane: PaneId) {
  const isShown = !(await read($, showSecondary))
  await update($, showSecondary, () => isShown)
  if (isShown) return
  const hidden = reviewableFiles(await readSnapshot($, pane), true).filter(file => file.isSecondary)
  await updateOpenFile($, pane, open => (hidden.some(file => file.shownPath === open.path) ? { path: null, change: -1 } : open))
}

/**
 * Draws the split diff one step to the left (`step` -1) or right (1) of
 * left only, both, right only; at either end it stays. The pane then shows
 * again where it was: the change the keys went to, or the open file's top.
 */
async function stepSide($: Engine, pane: PaneId, step: 1 | -1) {
  await update($, diffSide, side => SIDES[Math.min(SIDES.length - 1, Math.max(0, SIDES.indexOf(side) + step))] ?? 'both')
  const open = await readOpenFile($, pane)
  if (open.path === null) return
  if (open.change >= 0) await reveal($, pane, changeKey(open.path, open.change), 'center', fileKey(open.path))
  else await reveal($, pane, fileKey(open.path), 'start')
}

/** The keys that step the sides: each names the view a press gives, and one at an end of the steps is left out. */
function sideKeys($: Engine, pane: PaneId, side: DiffSide): KeyGroup {
  const left: ExtraKey = { name: 'side-left', hotkey: KEYS.leftSide, label: side === 'right' ? 'both sides' : 'left only', onPress: () => void stepSide($, pane, -1) }
  const right: ExtraKey = { name: 'side-right', hotkey: KEYS.rightSide, label: side === 'left' ? 'both sides' : 'right only', onPress: () => void stepSide($, pane, 1) }
  return side === 'left' ? [right] : side === 'right' ? [left] : [left, right]
}

/**
 * Writes a newly loaded snapshot. A new load opens the first file with a diff;
 * `keepOpen` keeps the file open, or none, while that file is still changed.
 */
export async function storeSnapshot($: Engine, pane: PaneId, result: Snapshot, { keepOpen }: { keepOpen: boolean }) {
  drawnChanges[pane].clear()
  await writeSnapshot($, pane, result)
  const files = reviewableFiles(result, await read($, showSecondary))
  await updateOpenFile($, pane, open => {
    if (keepOpen && (open.path === null || files.some(file => file.shownPath === open.path))) return open
    // A reviewed file first: the secondary ones are there to look at once the code has been read.
    const first = files.find(file => !file.isSecondary && file.hunks.length > 0) ?? files.find(file => file.hunks.length > 0) ?? files[0]
    return { path: first?.shownPath ?? null, change: -1 }
  })
}

const fileKey = (shownPath: string) => 'file:' + shownPath
const changeKey = (shownPath: string, change: number) => `change:${shownPath}:${change}`

/** The changes a fit draws: those whose first row is among its rows. Git's own diff (no split form) has none to stop at. */
function changesIn(fit: Fit): number {
  return fit.kind === 'split' ? changeStarts(fit.diff.rows.slice(0, fit.count)).length : 0
}

/** The changes the keys can reach in a file: those the pane drew of it, or would draw were it opened. */
function changeCountOf(pane: PaneId, file: FileDiff): number {
  return drawnChanges[pane].get(file.shownPath) ?? changesIn(fitHunks(file.hunks, MAX_OPEN_ROWS, TEXT_BUDGET))
}

/**
 * Goes to the next (`step` 1) or previous (-1) change. Past the open file's
 * last (first) change, the nearest file with a change that way opens on its
 * first (last) one, and the file that was open closes.
 */
async function moveChange($: Engine, pane: PaneId, step: 1 | -1) {
  const files = reviewableFiles(await readSnapshot($, pane), await read($, showSecondary))
  const open = await readOpenFile($, pane)
  const index = files.findIndex(file => file.shownPath === open.path)
  const file = files[index]
  if (file !== undefined) {
    const target = open.change + step
    if (target >= 0 && target < changeCountOf(pane, file)) return showChange($, pane, file, target)
  }

  const start = index === -1 ? (step === 1 ? 0 : files.length - 1) : index + step
  for (let position = start; position >= 0 && position < files.length; position += step) {
    const next = files[position]
    const count = next === undefined ? 0 : changeCountOf(pane, next)
    if (next !== undefined && count > 0) return showChange($, pane, next, step === 1 ? 0 : count - 1)
  }
  await toast($, step === 1 ? 'No next change.' : 'No previous change.')
}

async function showChange($: Engine, pane: PaneId, file: FileDiff, change: number) {
  await updateOpenFile($, pane, () => ({ path: file.shownPath, change }))
  await reveal($, pane, changeKey(file.shownPath, change), 'center', fileKey(file.shownPath))
}

/** Opens the next (`step` 1) or previous (-1) file at its top, and closes the one that was open. */
async function moveFile($: Engine, pane: PaneId, step: 1 | -1) {
  const files = reviewableFiles(await readSnapshot($, pane), await read($, showSecondary))
  const open = await readOpenFile($, pane)
  const index = files.findIndex(file => file.shownPath === open.path)
  const target = files[index === -1 ? (step === 1 ? 0 : files.length - 1) : index + step]
  if (target === undefined) return toast($, step === 1 ? 'No next file.' : 'No previous file.')
  await updateOpenFile($, pane, () => ({ path: target.shownPath, change: -1 }))
  await reveal($, pane, fileKey(target.shownPath), 'start')
}

/** A click or Enter on a file's name: opens it and closes the one open, or closes it when it is the one open. */
async function toggleFile($: Engine, pane: PaneId, file: FileDiff) {
  await updateOpenFile($, pane, open => (open.path === file.shownPath ? { path: null, change: -1 } : { path: file.shownPath, change: -1 }))
  await reveal($, pane, fileKey(file.shownPath), 'start')
}

/**
 * Scrolls the pane to an element. One the redraw after a write is about to
 * draw may not be there yet, so it looks again a few times; then it scrolls to
 * `fallbackKey`, when given. A pane that is not drawn cannot scroll: no error.
 */
export async function reveal($: Engine, pane: PaneId, key: string, block: 'start' | 'center', fallbackKey?: string) {
  for (let attempt = 0; attempt < SCROLL_ATTEMPTS; attempt++) {
    const moved = await $.ui.scroll({ to: { key }, in: pane, block }).catch(() => ({ deny: 'failed' }))
    if (moved.deny === undefined) return
    await $.clock.sleep(SCROLL_RETRY_MS)
  }
  if (fallbackKey !== undefined) await $.ui.scroll({ to: { key: fallbackKey }, in: pane, block: 'start' }).catch(() => undefined)
}

export async function toast($: Engine, text: string) {
  await Promise.resolve($.ui.toast(text)).catch(() => undefined)
}

/**
 * The pane's body: `heading` (what it shows, none for the working trees), one
 * row with the keys on the left and the counts on the right, then a row per
 * repository with changes and its files under it, the open one with its diff
 * and the others one row each. A repository's secondary files follow its
 * reviewed ones behind a row that counts them, listed while shown. A
 * repository with no change is left out, one that failed stays with its error.
 */
export async function drawChanges(
  $: Engine,
  kit: Kit,
  pane: PaneId,
  repositories: RepositoryChanges[],
  open: OpenFile,
  columns: number,
  { heading, extraKeys }: { heading: RenderElement | null; extraKeys: KeyGroup[] },
) {
  const { Box, Text } = kit
  const isSecondaryShown = await read($, showSecondary)
  const side = await read($, diffSide)
  const files = repositories.flatMap(changes => changes.files)
  const reviewed = files.filter(file => !file.isGenerated)
  const count = repositories.reduce((sum, changes) => sum + fileCount(changes), 0)
  const generatedCount = files.length - reviewed.length
  const secondaryCount = reviewed.filter(file => file.isSecondary).length
  const listed = files.filter(file => isSecondaryShown || !file.isSecondary)
  const shown = repositories.filter(changes => changes.error !== null || fileCount(changes) > 0)
  const aside = [
    generatedCount > 0 ? countOf(generatedCount, GENERATED_FILES) : null,
    secondaryCount > 0 ? countOf(secondaryCount, SECONDARY_FILES) : null,
  ].filter(part => part !== null)

  // A row per file listed and the two rules of the open one come off the character budget first;
  // the one open file draws the rest.
  const frame = listed.reduce((sum, file) => sum + file.path.length + FILE_ROW_CHARS, 0) + 2 * columns
  const opened = reviewed.find(file => file.shownPath === open.path && (isSecondaryShown || !file.isSecondary))
  const secondaryKey: KeyGroup[] =
    secondaryCount === 0
      ? []
      : [[{ name: 'secondary', hotkey: KEYS.secondary, label: isSecondaryShown ? 'hide secondary' : 'show secondary', onPress: () => void toggleSecondary($, pane) }]]
  const fit =
    opened === undefined || opened.isBinary || opened.hunks.length === 0
      ? null
      : fitHunks(opened.hunks, MAX_OPEN_ROWS, Math.max(0, TEXT_BUDGET - frame))
  if (opened !== undefined) drawnChanges[pane].set(opened.shownPath, fit === null ? 0 : changesIn(fit))

  return Box({
    flexDirection: 'column',
    children: [
      heading,
      Box({
        flexDirection: 'row',
        children: [
          Box({ flexGrow: 1, flexShrink: 1, children: [keysRow($, kit, pane, [sideKeys($, pane, side), ...secondaryKey, ...extraKeys])] }),
          Box({
            flexShrink: 0,
            marginLeft: 2,
            flexDirection: 'row',
            children: [
              Text({ dimColor: true, children: [`${countOf(count, FILES)}${aside.length > 0 ? ` (${aside.join(', ')})` : ''} · `] }),
              ...lineCounts(Text, reviewed),
            ],
          }),
        ],
      }),
      shown.length === 0
        ? Text({ dimColor: true, children: [`No changes in ${repositories.map(changes => changes.repository.label).join(', ')}.`] })
        : null,
      ...shown.flatMap(changes => {
        const drawn = (file: FileDiff) =>
          drawFile($, kit, pane, file, file === opened ? { fit, change: open.change, changeCount: fit === null ? 0 : changesIn(fit) } : null, columns, side)
        const secondary = changes.files.filter(file => file.isSecondary)
        return [
          repositoryRow(kit, changes),
          ...changes.files.filter(file => !file.isGenerated && !file.isSecondary).map(drawn),
          secondary.length === 0 ? null : secondaryRow($, kit, pane, changes, secondary.length, isSecondaryShown),
          ...(isSecondaryShown ? secondary.map(drawn) : []),
          ...changes.files.filter(file => file.isGenerated).map(file => Box({ paddingLeft: 2, children: [generatedRow(kit, file)] })),
          changes.hiddenFiles > 0
            ? Text({ dimColor: true, children: [`  … ${countOf(changes.hiddenFiles, MORE_FILES)} without a diff (limit ${MAX_FILES} files)`] })
            : null,
        ]
      }),
    ],
  })
}

/**
 * The keys' row: each a plain Button drawn `m: next change`, its hotkey
 * pressing it while the pane holds the focus. The keys of a group are a slash
 * apart, previous before next as they sit on the keyboard; the groups a dot.
 */
export function keysRow($: Engine, { Box, Text, Button }: Kit, pane: PaneId | null, extraKeys: KeyGroup[]) {
  const walking: KeyGroup[] =
    pane === null
      ? []
      : [
          [
            { name: 'previous-change', hotkey: KEYS.previousChange, label: 'prev', onPress: () => void moveChange($, pane, -1) },
            { name: 'next-change', hotkey: KEYS.nextChange, label: 'next change', onPress: () => void moveChange($, pane, 1) },
          ],
          [
            { name: 'previous-file', hotkey: KEYS.previousFile, label: 'prev', onPress: () => void moveFile($, pane, -1) },
            { name: 'next-file', hotkey: KEYS.nextFile, label: 'next file', onPress: () => void moveFile($, pane, 1) },
          ],
        ]
  return Box({
    flexDirection: 'row',
    flexWrap: 'wrap',
    children: [...walking, ...extraKeys].flatMap((group, groupIndex) => [
      groupIndex === 0 ? null : Text({ dimColor: true, children: [' · '] }),
      ...group.flatMap(({ name, hotkey, label, onPress }, index) => [
        index === 0 ? null : Text({ dimColor: true, children: [' / '] }),
        Button({ key: 'keys:' + name, hotkey, plain: true, onPress, children: [label] }),
      ]),
    ]),
  })
}

/**
 * The row before a repository's secondary files: how many, and whether they
 * are listed below it; a press shows or hides them, as the key does.
 */
function secondaryRow($: Engine, { Box, Button }: Kit, pane: PaneId, changes: RepositoryChanges, count: number, isShown: boolean) {
  return Box({
    paddingLeft: 2,
    children: [
      Button({
        key: 'secondary:' + changes.repository.folder,
        plain: true,
        dimColor: true,
        onPress: () => void toggleSecondary($, pane),
        children: [`${isShown ? '▾' : '▸'} ${countOf(count, SECONDARY_FILES)}${isShown ? '' : ` (${KEYS.secondary} to show)`}`],
      }),
    ],
  })
}

/** A generated file's row in the list: its status and name and its counts, dim, with nothing to open. */
function generatedRow({ Box, Text }: Kit, file: FileDiff) {
  // An untracked file's counts come from its diff, which is not read for a generated one.
  const sizes = file.status === 'untracked' ? [] : [Text({ children: [' '] }), ...counts(Text, file)]
  const { letter, color } = STATUS_MARKS[file.status]
  return Box({
    flexDirection: 'row',
    children: [
      // Under its repository's heading: the path from the repository's folder.
      Box({
        flexGrow: 1,
        flexShrink: 1,
        flexDirection: 'row',
        children: [Text({ color, dimColor: true, children: [letter + ' '] }), Text({ dimColor: true, wrap: 'truncate-end', children: [file.path] })],
      }),
      Box({ flexShrink: 0, flexDirection: 'row', children: [Text({ dimColor: true, children: ['generated'] }), ...sizes] }),
    ],
  })
}

/** A repository's row in the list: its name, its branch, and its counts or an error. */
function repositoryRow({ Box, Text }: Kit, changes: RepositoryChanges) {
  const state =
    changes.error !== null
      ? [Text({ color: 'error', children: [changes.error] })]
      : [Text({ dimColor: true, children: [countOf(fileCount(changes), FILES) + ' '] }), ...lineCounts(Text, changes.files.filter(file => !file.isGenerated))]
  return Box({
    flexDirection: 'row',
    marginTop: 1,
    children: [
      Box({
        flexGrow: 1,
        flexShrink: 1,
        flexDirection: 'row',
        children: [
          Text({ bold: true, children: [changes.repository.label] }),
          changes.branch === '' ? null : Text({ dimColor: true, children: [' (' + changes.branch + ')'] }),
        ],
      }),
      Box({ flexShrink: 0, flexDirection: 'row', children: state }),
    ],
  })
}

/** The lines added and removed in the files, green and red: `+12 -4`. */
function lineCounts(Text: Kit['Text'], files: FileDiff[]) {
  const added = files.reduce((sum, file) => sum + file.added, 0)
  const removed = files.reduce((sum, file) => sum + file.removed, 0)
  return [Text({ color: 'success', children: ['+' + added] }), Text({ children: [' '] }), Text({ color: 'error', children: ['-' + removed] })]
}

/** What an open file draws: its diff as it fits, and the change the keys went to of how many. */
type Opened = { fit: Fit | null; change: number; changeCount: number }

/**
 * A file: one row when closed; open, its name between two lines the whole
 * width of the pane, with where the keys are among its changes, then its diff.
 */
function drawFile($: Engine, kit: Kit, pane: PaneId, file: FileDiff, opened: Opened | null, columns: number, side: DiffSide) {
  const { Box, Text } = kit
  const position =
    opened === null || opened.changeCount === 0
      ? null
      : opened.change >= 0
        ? `change ${opened.change + 1} of ${opened.changeCount}`
        : countOf(opened.changeCount, CHANGES)
  const name = Box({
    paddingLeft: 2,
    children: [fileRow(kit, file, { isOpen: opened !== null, position, onPress: () => void toggleFile($, pane, file) })],
  })
  if (opened === null) return name

  const rule = () => Text({ dimColor: true, wrap: 'truncate-end', children: ['─'.repeat(columns)] })
  return Box({
    flexDirection: 'column',
    marginTop: 1,
    marginBottom: 1,
    children: [rule(), name, rule(), body(kit, file, opened, columns, side)],
  })
}

/**
 * A file's row: the folding mark, its status letter in its color and its path
 * are the button, its counts sit at the end of the row. Keyed by the whole
 * path, which tells two repositories' files apart; labelled with the path from
 * the repository's folder, which the heading above names.
 */
function fileRow(
  { Box, Text, Button }: Kit,
  file: FileDiff,
  { isOpen, position, onPress }: { isOpen: boolean; position: string | null; onPress: () => void },
) {
  const { letter, color } = STATUS_MARKS[file.status]
  return Box({
    flexDirection: 'row',
    children: [
      Box({
        flexGrow: 1,
        flexShrink: 1,
        children: [
          Button({
            key: fileKey(file.shownPath),
            plain: true,
            onPress,
            children: [isOpen ? '▾ ' : '▸ ', Text({ color, children: [letter] }), ' ' + file.path],
          }),
        ],
      }),
      Box({
        flexShrink: 0,
        flexDirection: 'row',
        children: [position === null ? null : Text({ color: 'suggestion', children: [position + '  '] }), ...counts(Text, file)],
      }),
    ],
  })
}

function counts(Text: Kit['Text'], file: FileDiff) {
  if (file.isBinary) return [Text({ dimColor: true, children: ['binary'] })]
  return lineCounts(Text, [file])
}

function body(kit: Kit, file: FileDiff, { fit, change }: Opened, columns: number, side: DiffSide) {
  const { Text } = kit
  if (file.isBinary) return Text({ dimColor: true, children: ['Binary file.'] })
  if (fit === null) {
    const empty = file.status === 'deleted' ? 'Deleted empty file.' : 'No changes to show.'
    return Text({ dimColor: true, children: [empty] })
  }

  return drawFit(kit, fit, file.shownPath, columns, index => changeKey(file.shownPath, index), side, change)
}
