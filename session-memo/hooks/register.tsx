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
// Alt+M opens or closes the pane (Claude Code binds Alt+M only on Windows, to cycle the mode).
const TOGGLE_PANE_KEY = 'm'
// No Alt+F or Alt+B for a new shortcut: Claude Code reads Esc f as Alt+Right and Esc b as Alt+Left.
// How many of the newest messages are searched for the markdown behind a selection.
const SELECTION_SOURCE_MESSAGES = 60
const CODE_FENCE = /^\s*(```|~~~)/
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

// Finds the whole markdown lines a selection of rendered text came from, or undefined when the
// selection does not cover whole lines of this markdown (then the plain selection is kept).
function findMarkdownForSelection(markdown: string, selectedText: string): string | undefined {
  const target = lettersAndDigits(selectedText)
  if (!target) return undefined
  const lines = normalizeLineEndings(markdown).split('\n')
  // A fence line is not drawn, so it counts as empty.
  const comparableLines = lines.map(line => (CODE_FENCE.test(line) ? '' : lettersAndDigits(line)))
  for (let start = 0; start < lines.length; start++) {
    const firstLine = comparableLines[start] ?? ''
    if (!firstLine || !target.startsWith(firstLine)) continue
    let joined = ''
    for (let end = start; end < lines.length; end++) {
      joined += comparableLines[end] ?? ''
      if (!target.startsWith(joined)) break
      if (joined === target) return withBalancedFences(lines, start, end)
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
// lines gives back its markdown, so bold, code and lists keep their look in the note.
async function addSelectionAsNote($: EngineInterface): Promise<void> {
  const selection = await $.ui.selection()
  const selectedText = normalizeLineEndings(selection?.text ?? '').trim()
  if (!selectedText) {
    $.ui.toast('Nothing is selected. Select text in the conversation with the mouse.')
    return
  }
  const recentMessages = await $.session.messages({ last: SELECTION_SOURCE_MESSAGES })
  const assistantTexts = Array.isArray(recentMessages)
    ? recentMessages.filter(message => message.role === 'assistant' && message.text).map(message => message.text)
    : []
  let markdown: string | undefined
  for (const text of assistantTexts.reverse()) {
    markdown = findMarkdownForSelection(text, selectedText)
    if (markdown) break
  }
  await addNote($, markdown ?? selectedText)
  $.ui.toast(markdown ? 'Added to the notes' : 'Added to the notes (without formatting)')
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
                {/* Drawn as markdown, as Claude's replies are: bold, code, lists keep their look. */}
                <Markdown text={normalizeLineEndings(note.text)} />
                <Box flexDirection="row" columnGap={2}>
                  <Text dimColor>{formatTime(note.at)}</Text>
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
                </Box>
              </Box>
            )}
          </Box>
        ))}
        <Box flexDirection="row" columnGap={2} marginTop={1}>
          <Button key="add-selection" label="Add selection (Alt+C)" onPress={() => addSelectionAsNote($)} />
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
