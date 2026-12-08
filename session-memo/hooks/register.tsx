// Fork of Akagamisora/session-memo 0.2.0 (MIT, https://github.com/Akagamisora/session-memo)
// with Czech labels: a per-session notepad in a pane that Claude never reads.
import type { EngineInterface, Register, RenderSurface } from 'claude-code'

type Note = { text: string; at: number }

const PANE = 'memo'
// Requested dock width beside a fullscreen transcript; a width the person dragged the dock to wins.
const PANE_COLUMNS = 80
const PANE_PADDING_COLUMNS = 1
const EXPORT_FOLDER = '/claude-memos/'
// Multi-line fields: Enter saves, a new line is typed as in the prompt box (ctrl+j, shift+Enter, \ Enter).
const NEW_NOTE_KEY = 'new'
const NEW_NOTE_ROWS = 3
const EDITOR_SUBMIT_LABEL = 'save'
// While focused, the terminal draws " ⏎ save · \⏎ new line" beside the field and narrows the
// field by it; no prop hides it. Counted with "shift+⏎", the wider form some terminals get.
const EDITOR_HINT_COLUMNS = (' ⏎ ' + EDITOR_SUBMIT_LABEL + ' · shift+⏎ new line').length
// The separator above the edited note and its time row below it.
const EDITOR_FRAME_ROWS = 2
// Alt+C adds the text selected with the mouse as a note.
const ADD_SELECTION_KEY = 'c'
// Alt+L adds the list selected with the mouse as a checklist: a heading and an unchecked box per item.
const ADD_CHECKLIST_KEY = 'l'
// Alt+M opens or closes the pane (Claude Code binds Alt+M only on Windows, to cycle the mode).
const TOGGLE_PANE_KEY = 'm'
// No Alt+F or Alt+B for a new shortcut: Claude Code reads Esc f as Alt+Right and Esc b as Alt+Left.
// How many of the newest messages are searched for the markdown behind a selection.
const SELECTION_SOURCE_MESSAGES = 60
const CODE_FENCE = /^\s*(```|~~~)/
// A list item as a reply's markdown or the drawn reply has it: its indentation, its mark (`1.`, `1)`,
// `-`, `*`, `+` or `•`), a checkbox when it has one, and its text.
const LIST_ITEM = /^(\s*)(?:\d+[.)]|[-*+•])\s+(?:\[([ xX])\]\s+)?(.*)$/
// A checklist line of a note: `- [ ] text`, or `- [x] text` when done, indented to nest it under the
// item above. A note holding one is drawn as a checklist; it is stored as the text it is, so copying,
// sending and saving keep it as such.
const CHECKLIST_LINE = /^(\s*)[-*+] \[([ xX])\] (.*)$/
// A nested checklist item's indentation per level in a note's text, as markdown nests under `- `.
const CHECKLIST_NESTING_INDENT = '  '
// The checkbox column of a checklist row: `[ ]` and a space. An item's wrapped lines start past it,
// and a nested item's checkbox lines up with its parent's text.
const CHECKBOX_COLUMNS = 4
// Bold and code within an item's text, which a checklist row draws in place of markdown.
const INLINE_MARKUP = /\*\*[^*]+\*\*|`[^`]+`/g
const INLINE_CODE = /`[^`]+`/g
// How much of the transcript's end is searched for the session title (one read's limit).
const TITLE_SEARCH_BYTES = 4 * 1024 * 1024
const MAX_TITLE_SLUG_LENGTH = 60
// An export's header (title, date, session, folder) fits well within this.
const EXPORT_HEADER_BYTES = 4096
// The store holds at most 4 MiB, so a session's notes go once its newest note is this old.
const NOTES_KEPT_DAYS = 10
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000
const NOTES_KEY_PREFIX = 'notes:'

// The current session's notes. Module variables reset on reload, so $.store is the source of truth.
let notes: Note[] = []
let loadedForSessionId: string | undefined
// Notes submitted to Claude, waiting for their turn to start.
let notesBeingSent: Note[] = []
// The note open in the inline editor. Each edit gets a fresh field key, so text typed into
// a cancelled edit never comes back in the next one.
let noteBeingEdited: Note | undefined
let editorSequence = 0
// A full pane is opened without closeOnEscape, so Escape only leaves the full seat. Once a draw
// shows the pane back beside the conversation, it is opened again with closeOnEscape.
let isFullSeatRequested = false
let wasDrawnFull = false
// The first row the pane's window shows, 0 at the top, where the new note field is.
let paneScrollOffset = 0
// An open by /memo, Alt+M or a button asks for the cursor in the new note field; the person's
// scrolling ends that ask, so it never outlives the open into a later click.
let isNewNoteFocusRequested = false

const padTwoDigits = (value: number) => String(value).padStart(2, '0')
const formatTime = (milliseconds: number) => {
  const date = new Date(milliseconds)
  return padTwoDigits(date.getHours()) + ':' + padTwoDigits(date.getMinutes())
}
const formatDate = (milliseconds: number) => {
  const date = new Date(milliseconds)
  return date.getFullYear() + '-' + padTwoDigits(date.getMonth() + 1) + '-' + padTwoDigits(date.getDate())
}
const formatNoteList = () => notes.map(note => formatTime(note.at) + ' ' + note.text).join('\n')
const editorKey = () => 'editor-' + editorSequence
const normalizeLineEndings = (text: string) => text.replace(/\r\n?/g, '\n')

// How many rows the text takes in a field this many columns wide, wrapped at spaces as the
// terminal wraps it; a word longer than a row is cut across rows.
function wrappedRowCount(text: string, columns: number): number {
  const rowWidth = Math.max(1, columns)
  let rowCount = 0
  for (const line of normalizeLineEndings(text).split('\n')) {
    rowCount += 1
    let usedColumns = 0
    for (const word of line.split(' ')) {
      const wordColumns = [...word].length
      const columnsWithWord = usedColumns === 0 ? wordColumns : usedColumns + 1 + wordColumns
      if (columnsWithWord <= rowWidth) {
        usedColumns = columnsWithWord
        continue
      }
      if (usedColumns > 0) rowCount += 1
      if (wordColumns === 0) {
        usedColumns = 0
        continue
      }
      rowCount += Math.floor((wordColumns - 1) / rowWidth)
      usedColumns = wordColumns % rowWidth || rowWidth
    }
  }
  return rowCount
}

// The editor is as tall as the note wrapped to its width, plus a row to type on, so it never
// scrolls: the terminal draws a scrolled multi-line field as two cut rows over an empty box.
// Only a note taller than the pane's window still scrolls within the field.
function editorRowsFor(text: string, bodyColumns: number, bodyRows: number): number {
  const fieldColumns = bodyColumns - 2 * PANE_PADDING_COLUMNS - EDITOR_HINT_COLUMNS
  const maxRows = Math.max(NEW_NOTE_ROWS, bodyRows - EDITOR_FRAME_ROWS)
  return Math.min(maxRows, Math.max(NEW_NOTE_ROWS, wrappedRowCount(text, fieldColumns) + 1))
}
// Letters and digits only: what a rendered line and its markdown source have in common.
const lettersAndDigits = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase()

// The lines of a reply's markdown a selection of its drawn text came from.
type SelectionSource = { lines: string[]; start: number; end: number }

// Finds the whole markdown lines a selection of rendered text came from, or undefined when the
// selection does not cover whole lines of these lines (then the plain selection is kept).
function findSelectionRange(lines: string[], selectedText: string): { start: number; end: number } | undefined {
  const target = lettersAndDigits(selectedText)
  if (!target) return undefined
  // A fence line is not drawn, so it counts as empty.
  const comparableLines = lines.map(line => (CODE_FENCE.test(line) ? '' : lettersAndDigits(line)))
  for (let start = 0; start < lines.length; start++) {
    const firstLine = comparableLines[start] ?? ''
    if (!firstLine || !target.startsWith(firstLine)) continue
    let joined = ''
    for (let end = start; end < lines.length; end++) {
      joined += comparableLines[end] ?? ''
      if (!target.startsWith(joined)) break
      if (joined === target) return { start, end }
    }
  }
  return undefined
}

// Keeps a code block whole: reopens a fence the range starts inside and closes one it ends inside.
function withBalancedFences(lines: string[], start: number, end: number): string {
  const fencesBefore = lines.slice(0, start).filter(line => CODE_FENCE.test(line))
  const openingFence = fencesBefore.length % 2 === 1 ? fencesBefore.at(-1) : undefined
  const picked = lines.slice(start, end + 1)
  if (openingFence !== undefined) picked.unshift(openingFence.trim())
  const fencesInPicked = picked.filter(line => CODE_FENCE.test(line)).length
  if (fencesInPicked % 2 === 1) picked.push('```')
  return picked.join('\n').trim()
}

// Loads the notes stored for the session id; reloads when /resume switches the id.
async function loadNotes($: EngineInterface): Promise<string> {
  const sessionId = await $.session.id()
  if (loadedForSessionId === sessionId) return sessionId
  const saved = await $.store.get(NOTES_KEY_PREFIX + sessionId)
  notes = Array.isArray(saved) ? (saved as Note[]) : []
  loadedForSessionId = sessionId
  return sessionId
}

// The note count is shown by ~/.claude/statusline-command.sh, which reads this store,
// so the mod keeps no status row of its own under the prompt.
async function saveNotes($: EngineInterface, sessionId: string): Promise<void> {
  if (notes.length === 0) await $.store.delete(NOTES_KEY_PREFIX + sessionId)
  else await $.store.set(NOTES_KEY_PREFIX + sessionId, notes)
  $.ui.invalidate('ui.render')
}

async function addNote($: EngineInterface, text: string): Promise<void> {
  const sessionId = await loadNotes($)
  notes = [...notes, { text, at: await $.clock.now() }]
  await saveNotes($, sessionId)
}

async function removeNoteAt($: EngineInterface, index: number): Promise<void> {
  const sessionId = await loadNotes($)
  if (notes[index] === noteBeingEdited) noteBeingEdited = undefined
  notes = notes.filter((_, noteIndex) => noteIndex !== index)
  await saveNotes($, sessionId)
}

function startEditing($: EngineInterface, note: Note): void {
  noteBeingEdited = note
  editorSequence += 1
  $.ui.invalidate('ui.render')
  // Awaits the field's first draw; a refusal or failure only leaves the focus where it was.
  $.ui.focus({ requestId: PANE, key: editorKey() }).catch(() => undefined)
}

function cancelEditing($: EngineInterface): void {
  noteBeingEdited = undefined
  $.ui.invalidate('ui.render')
}

// Keeps the note's time and place; an emptied note is kept as it was.
async function replaceNoteText($: EngineInterface, note: Note, text: string): Promise<void> {
  const sessionId = await loadNotes($)
  noteBeingEdited = undefined
  if (text) notes = notes.map(one => (one === note ? { ...one, text } : one))
  await saveNotes($, sessionId)
}

async function copyNoteText($: EngineInterface, note: Note, surface: RenderSurface): Promise<void> {
  const copied = await $.ui.copy({ text: note.text, surface })
  $.ui.toast(copied.isCopied ? 'Copied to the clipboard' : 'Copying failed: ' + copied.reason)
}

// The selection comes as plain rendered text; the newest assistant reply that holds it as whole
// lines gives back their markdown, so bold, code and lists keep their look in the note. `isInRow`
// when it lies in one transcript row (a reply), not in a pane or across rows. Nothing selected, it
// says so and answers undefined.
type Selected = { text: string; source: SelectionSource | undefined; isInRow: boolean }

async function readSelection($: EngineInterface): Promise<Selected | undefined> {
  const selection = await $.ui.selection()
  const selectedText = normalizeLineEndings(selection?.text ?? '').trim()
  if (!selectedText) {
    $.ui.toast('Nothing is selected. Select text in the conversation with the mouse.')
    return undefined
  }
  const recentMessages = await $.session.messages({ last: SELECTION_SOURCE_MESSAGES })
  const assistantTexts = Array.isArray(recentMessages)
    ? recentMessages.filter(message => message.role === 'assistant' && message.text).map(message => message.text)
    : []
  for (const text of assistantTexts.reverse()) {
    const lines = normalizeLineEndings(text).split('\n')
    const range = findSelectionRange(lines, selectedText)
    if (range) return { text: selectedText, source: { lines, ...range }, isInRow: selection?.requestId !== undefined }
  }
  return { text: selectedText, source: undefined, isInRow: selection?.requestId !== undefined }
}

async function addSelectionAsNote($: EngineInterface): Promise<void> {
  const selected = await readSelection($)
  if (selected === undefined) return
  const { source } = selected
  const markdown = source === undefined ? undefined : withBalancedFences(source.lines, source.start, source.end)
  await addNote($, markdown || selected.text)
  $.ui.toast(markdown ? 'Added to the notes' : 'Added to the notes (without formatting)')
}

// The nearest line above the selected lines in their reply, when it is text that can name the
// list (not a list item, a fence or a blank): the reply's lead-in to a list selected without it.
function lineAboveSelection({ lines, start }: SelectionSource): string | undefined {
  for (let index = start - 1; index >= 0; index--) {
    const line = lines[index]?.trim() ?? ''
    if (!line) continue
    return LIST_ITEM.test(line) || CODE_FENCE.test(line) ? undefined : line
  }
  return undefined
}

// Columns of a line's leading whitespace, a tab as four.
const indentColumns = (indentation: string) => indentation.replace(/\t/g, '    ').length

// The nesting level of each list item, from the indentation of each: an item indented past the item
// above it is a level deeper; one indented back returns to the level it lines up with, or past.
export function nestingDepths(indents: readonly number[]): number[] {
  const levelIndents: number[] = []
  return indents.map(indent => {
    while (levelIndents.length > 0 && indent < (levelIndents.at(-1) ?? 0)) levelIndents.pop()
    if (levelIndents.length === 0 || indent > (levelIndents.at(-1) ?? 0)) levelIndents.push(indent)
    return levelIndents.length - 1
  })
}

// A selected list as a checklist note: the lines before its first item (else `lineAbove`) as its
// bold heading, then `- [ ] item` per item, the numbers and marks dropped and a nested item indented
// under its parent. A line that is no item after the first one continues the item above it, as a
// wrapped item does. Undefined without items.
export function toChecklist(lines: readonly string[], lineAbove?: string): string | undefined {
  const headingLines: string[] = []
  const items: { text: string; isDone: boolean; indent: number }[] = []
  for (const line of lines) {
    if (!line.trim() || CODE_FENCE.test(line)) continue
    const item = LIST_ITEM.exec(line)
    const last = items.at(-1)
    if (item !== null) {
      const mark = item[2]
      items.push({ text: (item[3] ?? '').trim(), isDone: mark !== undefined && mark !== ' ', indent: indentColumns(item[1] ?? '') })
    } else if (last !== undefined) last.text += ' ' + line.trim()
    else headingLines.push(line.trim())
  }
  if (items.length === 0) return undefined
  const heading = (headingLines.length > 0 ? headingLines.join(' ') : (lineAbove ?? '')).replace(/^#+\s*/, '')
  const depths = nestingDepths(items.map(item => item.indent))
  const list = items
    .map((item, index) => CHECKLIST_NESTING_INDENT.repeat(depths[index] ?? 0) + '- [' + (item.isDone ? 'x' : ' ') + '] ' + item.text)
    .join('\n')
  if (!heading) return list
  return (heading.startsWith('**') ? heading : '**' + heading + '**') + '\n\n' + list
}

// The note a selection made in the pane lies in, a part of it being enough: the newest whose letters
// and digits hold the selected ones, which is what its drawn text and its markdown have in common.
function noteHoldingSelection(selectedText: string): Note | undefined {
  const target = lettersAndDigits(selectedText)
  if (!target) return undefined
  return notes.findLast(note => lettersAndDigits(note.text).includes(target))
}

// Makes the whole note a checklist, as a selected list becomes one; a note with no list items gets
// an item per line. Its time and place stay.
async function turnNoteIntoChecklist($: EngineInterface, note: Note): Promise<void> {
  const text = normalizeLineEndings(note.text)
  const lines = text.split('\n')
  const checklist = toChecklist(lines) ?? toChecklist(lines.filter(line => line.trim()).map(line => '- ' + line.trim()))
  if (checklist === undefined || checklist === text) {
    $.ui.toast(checklist === undefined ? 'The note is empty.' : 'The note is a checklist already.')
    return
  }
  await changeNoteText($, note, () => checklist)
  $.ui.toast('The note is now a checklist')
}

// A selection in a note of the pane makes that note a checklist; one in the conversation adds the
// selected list as a new checklist note.
async function addSelectionAsChecklist($: EngineInterface): Promise<void> {
  const selected = await readSelection($)
  if (selected === undefined) return
  await loadNotes($)
  const note = selected.isInRow ? undefined : noteHoldingSelection(selected.text)
  if (note !== undefined) return turnNoteIntoChecklist($, note)
  const { source } = selected
  const lines = source === undefined ? selected.text.split('\n') : source.lines.slice(source.start, source.end + 1)
  const checklist = toChecklist(lines, source === undefined ? undefined : lineAboveSelection(source))
  if (checklist === undefined) {
    $.ui.toast('No list in the selection: select the items, each starting with - or 1.')
    return
  }
  await addNote($, checklist)
  $.ui.toast('Added as a checklist')
}

// A note's text as the pane draws it: runs of plain lines (markdown) and checklist items, each
// item with its line's index in the text and its nesting level.
type NotePart =
  | { kind: 'text'; text: string }
  | { kind: 'item'; line: number; text: string; isDone: boolean; indent: number; depth: number }

function noteParts(text: string): NotePart[] {
  const parts: NotePart[] = []
  normalizeLineEndings(text)
    .split('\n')
    .forEach((line, index) => {
      const item = CHECKLIST_LINE.exec(line)
      const last = parts.at(-1)
      if (item !== null) {
        parts.push({ kind: 'item', line: index, text: item[3] ?? '', isDone: item[2] !== ' ', indent: indentColumns(item[1] ?? ''), depth: 0 })
      } else if (last?.kind === 'text') last.text += '\n' + line
      else parts.push({ kind: 'text', text: line })
    })
  const items = parts.filter(part => part.kind === 'item')
  const depths = nestingDepths(items.map(item => item.indent))
  items.forEach((item, index) => {
    item.depth = depths[index] ?? 0
  })
  // Blank lines around the items are spacing, not text to draw.
  return parts.filter(part => part.kind === 'item' || part.text.trim() !== '').map(part => (part.kind === 'text' ? { ...part, text: part.text.trim() } : part))
}

// How many of a checklist note's items are done, of how many; undefined for a note with none.
function checklistProgress(text: string): { done: number; total: number } | undefined {
  const items = noteParts(text).filter(part => part.kind === 'item')
  if (items.length === 0) return undefined
  return { done: items.filter(item => item.isDone).length, total: items.length }
}

// `3/11 done`, for the row under a checklist note.
function progressLabel(text: string): string {
  const progress = checklistProgress(text)
  return progress === undefined ? '' : progress.done + '/' + progress.total + ' done'
}

type InlinePart = { text: string; isBold: boolean; isCode: boolean }

// An item's text in parts, its bold and code apart, code within bold too: a row is a Button, which
// holds no markdown.
export function inlineParts(text: string, isBold = false): InlinePart[] {
  const parts: InlinePart[] = []
  let shown = 0
  for (const match of text.matchAll(isBold ? INLINE_CODE : INLINE_MARKUP)) {
    const at = match.index ?? 0
    if (at > shown) parts.push({ text: text.slice(shown, at), isBold, isCode: false })
    if (match[0].startsWith('**')) parts.push(...inlineParts(match[0].slice(2, -2), true))
    else parts.push({ text: match[0].slice(1, -1), isBold, isCode: true })
    shown = at + match[0].length
  }
  if (shown < text.length) parts.push({ text: text.slice(shown), isBold, isCode: false })
  return parts
}

// Rewrites a note's text and keeps its time and place.
async function changeNoteText($: EngineInterface, note: Note, change: (text: string) => string): Promise<void> {
  const sessionId = await loadNotes($)
  notes = notes.map(one => (one === note ? { ...one, text: change(normalizeLineEndings(one.text)) } : one))
  await saveNotes($, sessionId)
}

// Checks the item on the line, or unchecks it when done.
function toggleChecklistItem($: EngineInterface, note: Note, line: number): Promise<void> {
  return changeNoteText($, note, text =>
    text
      .split('\n')
      .map((one, index) => (index === line ? one.replace(/\[([ xX])\]/, (_, mark: string) => (mark === ' ' ? '[x]' : '[ ]')) : one))
      .join('\n'),
  )
}

// Removes the done items; the heading and the items left stay.
function deleteDoneItems($: EngineInterface, note: Note): Promise<void> {
  return changeNoteText($, note, text =>
    text
      .split('\n')
      .filter(line => {
        const mark = CHECKLIST_LINE.exec(line)?.[2]
        return mark === undefined || mark === ' '
      })
      .join('\n')
      .trimEnd(),
  )
}

// Sends the note to Claude as the person's own prompt. submit waits until the session is idle,
// so the note is removed only once the turn has started; a note that fails to send stays.
async function sendNoteToClaude($: EngineInterface, note: Note): Promise<void> {
  if (notesBeingSent.includes(note)) return
  notesBeingSent = [...notesBeingSent, note]
  $.ui.invalidate('ui.render')
  const submitted = await $.prompt.submit({ text: note.text, asUser: true })
  notesBeingSent = notesBeingSent.filter(one => one !== note)
  if (submitted.drop !== undefined) {
    $.ui.toast('The note could not be sent: ' + submitted.drop)
    $.ui.invalidate('ui.render')
    return
  }
  const sessionId = await loadNotes($)
  notes = notes.filter(one => one !== note)
  await saveNotes($, sessionId)
}

async function clearNotes($: EngineInterface): Promise<void> {
  const sessionId = await loadNotes($)
  notes = []
  await saveNotes($, sessionId)
}

// The title the terminal tab shows: the /rename title, else the generated one. Claude Code
// writes both into the transcript and repeats them after every turn, so its tail holds them.
async function readSessionTitle($: EngineInterface): Promise<string | undefined> {
  const { transcriptPath } = await $.session.info()
  if (!transcriptPath || !(await $.fs.exists(transcriptPath))) return undefined
  const { size } = await $.fs.stat(transcriptPath)
  if (!size) return undefined
  const offset = Math.max(0, size - TITLE_SEARCH_BYTES)
  const tail = await $.fs.read(transcriptPath, { offset, length: size - offset })
  let customTitle: string | undefined
  let generatedTitle: string | undefined
  for (const line of tail.split('\n')) {
    if (!line.includes('-title"')) continue
    try {
      const record = JSON.parse(line) as { type?: unknown; customTitle?: unknown; aiTitle?: unknown }
      if (record.type === 'custom-title' && typeof record.customTitle === 'string') customTitle = record.customTitle
      if (record.type === 'ai-title' && typeof record.aiTitle === 'string') generatedTitle = record.aiTitle
    } catch {
      // The first line of the tail may start mid-record.
    }
  }
  return (customTitle ?? generatedTitle)?.trim() || undefined
}

// "Poznámky k session" -> "poznamky-k-session", for a file name.
const fileNameSlug = (title: string) =>
  title
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, MAX_TITLE_SLUG_LENGTH)
    .replace(/^-+|-+$/g, '')

// Whether the file at the path is free for this session: missing, or an export of this session,
// which its header names on the "- Session: <id>" line.
async function isFreeForSession($: EngineInterface, path: string, sessionId: string): Promise<boolean> {
  if (!(await $.fs.exists(path))) return true
  const header = await $.fs.read(path, { length: EXPORT_HEADER_BYTES })
  return header.split('\n').some(line => line.trim() === '- Session: ' + sessionId)
}

// Writes ~/claude-memos/<date>-<session title>.md; the session id's first 8 characters are added
// when another session's export already has that name, or when the session has no title.
async function exportNotesToFile($: EngineInterface): Promise<string> {
  const sessionId = await loadNotes($)
  const now = await $.clock.now()
  const workingDirectory = await $.session.cwd()
  const homeDirectory = (await $.env.get('HOME')) ?? workingDirectory
  const sessionTitle = await readSessionTitle($).catch(() => undefined)
  const titleSlug = sessionTitle ? fileNameSlug(sessionTitle) : ''
  const pathPrefix = homeDirectory + EXPORT_FOLDER + formatDate(now) + '-'
  const pathWithId = pathPrefix + (titleSlug ? titleSlug + '-' : '') + sessionId.slice(0, 8) + '.md'
  const pathWithoutId = titleSlug ? pathPrefix + titleSlug + '.md' : undefined
  const exportPath =
    pathWithoutId && (await isFreeForSession($, pathWithoutId, sessionId)) ? pathWithoutId : pathWithId
  const lines = notes.map(note => '- ' + formatTime(note.at) + ' ' + note.text)
  await $.fs.write(
    exportPath,
    '# ' + (sessionTitle ?? 'Notes') + '\n\n' +
      '- Date: ' + formatDate(now) + '\n' +
      '- Session: ' + sessionId + '\n' +
      '- Folder: ' + workingDirectory + '\n\n' +
      lines.join('\n') + '\n',
  )
  return exportPath
}

// Resolves whether a surface placed the pane. `full` asks for the whole window; each open sets
// the seat anew, so an open without it brings a full pane back beside the conversation.
async function openMemoPane($: EngineInterface, placement?: 'full'): Promise<boolean> {
  isFullSeatRequested = placement === 'full'
  wasDrawnFull = false
  isNewNoteFocusRequested = true
  const opened = await $.ui.open({
    id: PANE,
    title: 'Notes',
    focus: true,
    columns: PANE_COLUMNS,
    ...(placement ? { placement } : { closeOnEscape: true }),
  })
  return opened.isPlaced
}

// Escape left the full seat (or another surface seated the pane beside the conversation):
// Escape closes the pane again from now on. Without focus, so the keys stay where they went.
function restoreCloseOnEscape($: EngineInterface): void {
  isFullSeatRequested = false
  wasDrawnFull = false
  $.ui.open({ id: PANE, title: 'Notes', columns: PANE_COLUMNS, closeOnEscape: true }).catch(() => undefined)
}

// The engine's list of open panes, not a module variable, so a reload does not lose track.
async function toggleMemoPane($: EngineInterface): Promise<void> {
  const isOpen = (await $.ui.panes()).some(pane => pane.id === PANE)
  if (isOpen) {
    await $.ui.close({ id: PANE })
    return
  }
  if (!(await openMemoPane($))) $.ui.toast('The pane does not fit now; /memo list prints the notes.')
}

// Deletes other sessions' notes whose newest note is older than NOTES_KEPT_DAYS. Runs at each
// session start, which comes often enough that no timer is needed.
async function removeExpiredNotes($: EngineInterface, currentSessionId: string): Promise<void> {
  const oldestKeptAt = (await $.clock.now()) - NOTES_KEPT_DAYS * MILLISECONDS_PER_DAY
  for (const key of await $.store.keys()) {
    if (!key.startsWith(NOTES_KEY_PREFIX) || key === NOTES_KEY_PREFIX + currentSessionId) continue
    const saved = await $.store.get(key)
    const savedNotes = Array.isArray(saved) ? (saved as Partial<Note>[]) : []
    const newestAt = Math.max(0, ...savedNotes.map(note => (typeof note.at === 'number' ? note.at : 0)))
    if (newestAt < oldestKeptAt) await $.store.delete(key)
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'memo',
      description: 'Notes for this session that Claude never reads; /memo <text> adds one at once',
      argumentHint: '[text | list | save | clear]',
      immediate: true,
    })
    // Clears the status row an earlier version pinned under the prompt.
    $.ui.status(undefined)
    const sessionId = await loadNotes($)
    // A failed cleanup only leaves old notes for the next start.
    await removeExpiredNotes($, sessionId).catch(() => undefined)

    return next(e)
  })

  // Alt+C at the prompt, in the pane or in the band. The key must be answered within 50 ms,
  // so it is taken at once and the note is added after.
  on('ui.key', { key: ADD_SELECTION_KEY, meta: true }, ($, e, next) => {
    if (e.key !== ADD_SELECTION_KEY || !e.meta || e.ctrl || e.shift) return next(e)
    void addSelectionAsNote($).catch(error => $.ui.toast('The selection could not be added: ' + String(error)))
    return {}
  })

  // Alt+L at the prompt, in the pane or in the band, as Alt+C.
  on('ui.key', { key: ADD_CHECKLIST_KEY, meta: true }, ($, e, next) => {
    if (e.key !== ADD_CHECKLIST_KEY || !e.meta || e.ctrl || e.shift) return next(e)
    void addSelectionAsChecklist($).catch(error => $.ui.toast('The checklist could not be added: ' + String(error)))
    return {}
  })

  // Alt+M opens the pane, or closes it when it is open.
  on('ui.key', { key: TOGGLE_PANE_KEY, meta: true }, ($, e, next) => {
    if (e.key !== TOGGLE_PANE_KEY || !e.meta || e.ctrl || e.shift) return next(e)
    void toggleMemoPane($).catch(error => $.ui.toast('The pane could not be opened: ' + String(error)))
    return {}
  })

  on('command.run', { command: 'memo' }, async ($, e) => {
    const argument = e.args.trim()
    await loadNotes($)

    if (argument === 'list') {
      if (notes.length === 0) return { text: 'No notes yet.' }
      return { text: formatNoteList() }
    }
    if (argument === 'save') {
      if (notes.length === 0) return { text: 'Nothing to save.' }
      return { text: 'Saved: ' + (await exportNotesToFile($)) }
    }
    if (argument === 'clear') {
      const removedCount = notes.length
      await clearNotes($)
      return { text: 'Notes deleted: ' + removedCount }
    }
    if (argument) {
      await addNote($, argument)
      return { text: 'Note added (' + notes.length + ' in all)' }
    }

    const isPlaced = await openMemoPane($)
    if (isPlaced) return {}
    // Without room for the pane, answer with the list as text.
    return {
      text: notes.length === 0
        ? 'No notes yet. Add one with /memo <text>.'
        : formatNoteList(),
    }
  })

  on('ui.scroll', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    const result = await next(e)
    if (!result.deny) paneScrollOffset = e.offset
    if (e.origin.kind === 'person') isNewNoteFocusRequested = false
    return result
  })

  // A click on a pane that does not hold the keyboard hands it the keyboard, the autoFocus field
  // takes the cursor, and the engine scrolls the window up to that field. Scrolled down, the
  // cursor stays off it, so a click to select text keeps its place; Tab still reaches the field.
  on('ui.focus', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    const isAutoFocusOfNewNote = e.origin.kind === 'plugin' && e.element === NEW_NOTE_KEY
    if (!isAutoFocusOfNewNote) return next(e)
    if (!isNewNoteFocusRequested && paneScrollOffset > 0) return {}
    isNewNoteFocusRequested = false
    const result = await next(e)
    // The engine brought the field, the tree's first rows, into view without a ui.scroll.
    if (!result.deny) paneScrollOffset = 0
    return result
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Markdown } = $.ui.resolve(e)
    paneScrollOffset = e.props.scroll.offset
    await loadNotes($)
    const separatorLine = '─'.repeat(Math.max(1, e.props.bodyColumns - 2 * PANE_PADDING_COLUMNS))
    const isFull = e.props.placement === 'full'
    if (isFull && isFullSeatRequested) wasDrawnFull = true
    if (!isFull && wasDrawnFull) restoreCloseOnEscape($)

    return (
      // Padded like the frame's own title row, which starts one column in.
      <Box flexDirection="column" paddingX={PANE_PADDING_COLUMNS}>
        <Input
          key={NEW_NOTE_KEY}
          placeholder="Note..."
          value=""
          submitLabel=""
          rows={NEW_NOTE_ROWS}
          autoFocus
          onSubmit={async value => {
            if (value.trim()) await addNote($, value.trim())
          }}
        />
        {notes.length === 0 && <Text dimColor>No notes yet.</Text>}
        {notes.map((note, index) => (
          // A line above each note, then its text (or its editor), then its time and actions.
          <Box flexDirection="column">
            <Text dimColor>{separatorLine}</Text>
            {note === noteBeingEdited ? (
              <Box flexDirection="column">
                <Input
                  key={editorKey()}
                  value={note.text}
                  submitLabel={EDITOR_SUBMIT_LABEL}
                  rows={editorRowsFor(note.text, e.props.bodyColumns, e.props.scroll.bodyRows)}
                  onSubmit={async value => {
                    await replaceNoteText($, note, value.trim())
                  }}
                />
                <Box flexDirection="row" columnGap={2}>
                  <Text dimColor>{formatTime(note.at)}</Text>
                  <Button key={'cancel-' + index} label="Cancel" onPress={() => cancelEditing($)} />
                </Box>
              </Box>
            ) : (
              <Box flexDirection="column">
                {/* Drawn as markdown, as Claude's replies are: bold, code, lists keep their look; a
                    checklist item is a row whose checkbox and text a press checks or unchecks. The
                    checkbox has a column of its own, so an item's wrapped lines start under its text
                    and the next checkbox shows where the next item starts. */}
                {noteParts(note.text).map(part =>
                  part.kind === 'text' ? (
                    <Markdown text={part.text} />
                  ) : (
                    <Box flexDirection="row" marginLeft={part.depth * CHECKBOX_COLUMNS}>
                      <Box flexShrink={0} width={CHECKBOX_COLUMNS}>
                        <Button
                          key={'check-' + index + '-' + part.line}
                          plain
                          label={part.isDone ? '[x]' : '[ ]'}
                          dimColor={part.isDone}
                          onPress={() => toggleChecklistItem($, note, part.line)}
                        />
                      </Box>
                      <Box flexShrink={1} flexGrow={1}>
                        <Button key={'check-text-' + index + '-' + part.line} plain onPress={() => toggleChecklistItem($, note, part.line)}>
                          {inlineParts(part.text).map(inline => (
                            <Text
                              bold={inline.isBold}
                              dimColor={part.isDone}
                              strikethrough={part.isDone}
                              {...(inline.isCode ? { color: 'suggestion' as const } : {})}
                            >
                              {inline.text}
                            </Text>
                          ))}
                        </Button>
                      </Box>
                    </Box>
                  ),
                )}
                <Box flexDirection="row" columnGap={2}>
                  <Text dimColor>{formatTime(note.at)}</Text>
                  {checklistProgress(note.text) !== undefined && <Text dimColor>{progressLabel(note.text)}</Text>}
                  {notesBeingSent.includes(note) ? (
                    <Text dimColor>waiting to send</Text>
                  ) : (
                    <Button
                      key={'send-' + index}
                      label="Send"
                      onPress={() => {
                        // Resolves only when the turn starts, so the handler does not wait for it.
                        void sendNoteToClaude($, note)
                      }}
                    />
                  )}
                  <Button
                    key={'copy-' + index}
                    label="Copy"
                    onPress={press => copyNoteText($, note, press.surface)}
                  />
                  <Button key={'edit-' + index} label="Edit" onPress={() => startEditing($, note)} />
                  <Button key={'delete-' + index} label="Delete" onPress={() => removeNoteAt($, index)} />
                  {(checklistProgress(note.text)?.done ?? 0) > 0 && (
                    <Button key={'delete-done-' + index} label="Delete done" onPress={() => deleteDoneItems($, note)} />
                  )}
                </Box>
              </Box>
            )}
          </Box>
        ))}
        <Box flexDirection="row" columnGap={2} marginTop={1}>
          <Button key="add-selection" label="Add selection (Alt+C)" onPress={() => addSelectionAsNote($)} />
          <Button key="add-checklist" label="Add as checklist (Alt+L)" onPress={() => addSelectionAsChecklist($)} />
          {notes.length > 0 && (
            <Button
              key="save"
              label="Save to file"
              onPress={async () => {
                $.ui.toast('Notes saved: ' + (await exportNotesToFile($)))
              }}
            />
          )}
          {notes.length > 0 && <Button key="clear" label="Delete all" onPress={() => clearNotes($)} />}
          {/* No shortcut: the terminal grants the full seat only to a press, a typed command or
              a prompt, and an open from a ui.key hook gets the focus but not the seat. */}
          <Button
            key="toggle-full"
            label={isFull ? 'Exit full screen' : 'Full screen'}
            onPress={() => openMemoPane($, isFull ? undefined : 'full')}
          />
        </Box>
      </Box>
    )
  })
}
