import type { On } from 'claude-code'
import { expect, mock, test, type Engine, type Mounted } from 'claude-code/testing'

import { inlineParts, nestingDepths, toChecklist } from '../hooks/register.js'

const TYPED_COMMAND = {
  command: 'memo',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 120 },
} as const

const MEMO_PANE = {
  plugin: 'session-memo',
  component: 'Pane',
  requestId: 'memo',
  props: {
    title: 'Notes',
    isFocused: true,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

test('/memo adds, lists and clears notes', async ($, on) => {
  mock.store(on)
  // The engine answers the session id; the test stands in for it.
  on('session.id', () => ({ value: 'test-session' }))
  mock.clock(on, { now: Date.UTC(2026, 11, 5, 9, 0) })

  const first = await $.command.run({ ...TYPED_COMMAND, args: 'Ověřit import Fio' })
  expect(first.text).toBe('Note added (1 in all)')
  const second = await $.command.run({ ...TYPED_COMMAND, args: '  Zkontrolovat deploy  ' })
  expect(second.text).toBe('Note added (2 in all)')

  const list = await $.command.run({ ...TYPED_COMMAND, args: 'list' })
  expect(list.text).toContain('Ověřit import Fio')
  expect(list.text).toContain('Zkontrolovat deploy')

  const cleared = await $.command.run({ ...TYPED_COMMAND, args: 'clear' })
  expect(cleared.text).toBe('Notes deleted: 2')
  const empty = await $.command.run({ ...TYPED_COMMAND, args: 'list' })
  expect(empty.text).toBe('No notes yet.')
})

test('the pane adds a note from its field and Smazat removes it', async ($, on) => {
  mock.store(on)
  on('session.id', () => ({ value: 'test-session' }))
  mock.clock(on)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...MEMO_PANE, surface })
    await ui.input({ key: 'new', text: 'Opravit README' })
    expect(await ui.find({ type: 'Markdown', text: /Opravit README/ })).toBeDefined()

    await ui.press({ key: 'delete-0' })
    expect(await ui.find({ type: 'Text', text: /No notes yet/ })).toBeDefined()
    await ui.unmount()
  }
})

test('sending a note submits it to Claude and removes it', async ($, on) => {
  mock.store(on)
  on('session.id', () => ({ value: 'test-session' }))
  mock.clock(on)
  const submittedTexts: string[] = []
  on('prompt.submit', (_, e) => {
    submittedTexts.push(e.text)
    return { text: e.text }
  })

  const ui = await $.ui.mount({ ...MEMO_PANE, surface: 'terminal' })
  await ui.input({ key: 'new', text: 'Doplnit testy' })
  await ui.input({ key: 'new', text: 'Opravit README' })
  await ui.press({ key: 'send-0' })

  expect(submittedTexts).toEqual(['Doplnit testy'])
  expect(await ui.find({ type: 'Markdown', text: /Doplnit testy/ })).toBeUndefined()
  expect(await ui.find({ type: 'Markdown', text: /Opravit README/ })).toBeDefined()
  await ui.unmount()
})

test('Copy puts the note text on the clipboard', async ($, on) => {
  mock.store(on)
  on('session.id', () => ({ value: 'test-session' }))
  mock.clock(on)
  const copiedTexts: string[] = []
  on('ui.copy', (_, e) => {
    copiedTexts.push(e.text)
    return { value: { isCopied: true } }
  })

  const ui = await $.ui.mount({ ...MEMO_PANE, surface: 'terminal' })
  await ui.input({ key: 'new', text: '! git log --oneline\n--since=yesterday' })
  await ui.press({ key: 'copy-0' })

  expect(copiedTexts).toEqual(['! git log --oneline\n--since=yesterday'])
  await ui.unmount()
})

test('Edit edits a multi-line note in place and Cancel keeps it', async ($, on) => {
  mock.store(on)
  on('session.id', () => ({ value: 'test-session' }))
  mock.clock(on)
  // Upravit asks the engine to move the keyboard into the editor; the test engine just accepts.
  on('ui.focus', () => ({}))

  const ui = await $.ui.mount({ ...MEMO_PANE, surface: 'terminal' })
  await ui.input({ key: 'new', text: 'první řádek\ndruhý řádek' })
  expect((await ui.find({ type: 'Markdown', text: /první řádek/ }))?.text).toBe('první řádek\ndruhý řádek')

  await ui.press({ key: 'edit-0' })
  await ui.press({ key: 'cancel-0' })
  expect((await ui.find({ type: 'Markdown', text: /první řádek/ }))?.text).toBe('první řádek\ndruhý řádek')

  await ui.press({ key: 'edit-0' })
  const editor = await ui.find({ type: 'Input', key: undefined, text: /první řádek/ })
  expect(editor?.key).toMatch(/^editor-/)
  await ui.input({ key: editor?.key ?? '', text: 'upravený text\nnový řádek' })

  expect((await ui.find({ type: 'Markdown', text: /upravený/ }))?.text).toBe('upravený text\nnový řádek')
  expect(await ui.find({ type: 'Markdown', text: /první řádek/ })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'cancel-0' })).toBeUndefined()
  await ui.unmount()
})

// A field shorter than its wrapped text scrolls, which the terminal draws as two cut rows.
test('the editor is as tall as the note wrapped to the pane, at most the pane window', async ($, on) => {
  mock.store(on)
  on('session.id', () => ({ value: 'test-session' }))
  mock.clock(on)
  on('ui.focus', () => ({}))
  // 69 columns a line: three rows each in the docked field (60 - 2 padding - 26 hint = 32 columns).
  const longLine = Array(10).fill('dlouhé').join(' ')
  const threeLongLines = [longLine, longLine, longLine].join('\n')
  const fortyLines = Array.from({ length: 40 }, (_, index) => 'řádek ' + index).join('\n')
  const editorRows = async (ui: Mounted<'terminal', 'Pane'>, text: RegExp) =>
    (await ui.find({ type: 'Input', key: undefined, text }))?.props.rows

  const docked = await $.ui.mount({ ...MEMO_PANE, surface: 'terminal' })
  await docked.input({ key: 'new', text: threeLongLines })
  await docked.input({ key: 'new', text: fortyLines })
  await docked.press({ key: 'edit-0' })
  expect(await editorRows(docked, /dlouhé/)).toBe(10)
  await docked.press({ key: 'cancel-0' })
  await docked.press({ key: 'edit-1' })
  // The pane shows 20 rows, less the separator and the time row.
  expect(await editorRows(docked, /řádek 0/)).toBe(18)
  await docked.unmount()

  const wide = await $.ui.mount({ ...MEMO_PANE, surface: 'terminal', props: { ...MEMO_PANE.props, bodyColumns: 200 } })
  await wide.press({ key: 'edit-0' })
  expect(await editorRows(wide, /dlouhé/)).toBe(4)
  await wide.unmount()
})

// A click on a pane without the keyboard hands it the keyboard; the field's autoFocus would then
// scroll a pane scrolled down back up to the field.
test('the new note field takes the cursor on its own only while the pane is scrolled to the top', async ($, on) => {
  mock.store(on)
  on('session.id', () => ({ value: 'test-session' }))
  mock.clock(on)
  recordPaneOpens(on)
  on('ui.scroll', () => ({}))
  const focusedElements: (string | undefined)[] = []
  on('ui.focus', { plugin: '*' }, (_, e) => {
    focusedElements.push(e.element)
    return {}
  })
  const autoFocusOfNewNote = {
    component: 'Pane',
    requestId: 'memo',
    plugin: 'session-memo',
    element: 'new',
    origin: { kind: 'plugin', name: 'session-memo' },
  } as const
  const personScrollingDown = {
    component: 'Pane',
    requestId: 'memo',
    offset: 12,
    by: 12,
    bodyRows: 20,
    contentRows: 40,
    origin: { kind: 'person' },
  } as const
  const withoutKeyboard = { ...MEMO_PANE.props, isFocused: false }

  const atTop = await $.ui.mount({ ...MEMO_PANE, surface: 'terminal', props: withoutKeyboard })
  await $.ui.focus(autoFocusOfNewNote)
  expect(focusedElements).toEqual(['new'])
  await atTop.unmount()

  const scrolledDown = await $.ui.mount({
    ...MEMO_PANE,
    surface: 'terminal',
    props: { ...withoutKeyboard, scroll: { offset: 12, bodyRows: 20 } },
  })
  await $.ui.focus(autoFocusOfNewNote)
  expect(focusedElements).toEqual(['new'])
  // Tab onto the field is the person's own move: it goes there.
  await $.ui.focus({ ...autoFocusOfNewNote, origin: { kind: 'person' } })
  expect(focusedElements).toEqual(['new', 'new'])

  // /memo asks for the cursor in the field, scrolled or not.
  await $.command.run({ ...TYPED_COMMAND, args: '' })
  await $.ui.focus(autoFocusOfNewNote)
  expect(focusedElements).toEqual(['new', 'new', 'new'])

  // An ask the field never took ends with the person's scrolling.
  await $.command.run({ ...TYPED_COMMAND, args: '' })
  await $.ui.scroll(personScrollingDown)
  await $.ui.focus(autoFocusOfNewNote)
  expect(focusedElements).toEqual(['new', 'new', 'new'])
  await scrolledDown.unmount()
})

// ~/.claude/statusline-command.sh counts the array stored under notes:<session id>.
test('notes are stored under notes:<session id>, removed at zero', async ($, on) => {
  const storedValues = new Map<string, unknown>()
  on('store.get', (_, e) => ({ value: storedValues.get(e.key) }))
  on('store.set', (_, e) => {
    storedValues.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    storedValues.delete(e.key)
    return { value: undefined }
  })
  on('session.id', () => ({ value: 'test-session' }))
  mock.clock(on)
  const shownTexts: (string | undefined)[] = []
  on('ui.status', (_, e) => {
    shownTexts.push(e.text)
    return { value: undefined }
  })

  await $.command.run({ ...TYPED_COMMAND, args: 'první' })
  await $.command.run({ ...TYPED_COMMAND, args: 'druhá' })
  expect(storedValues.get('notes:test-session')).toHaveLength(2)

  await $.command.run({ ...TYPED_COMMAND, args: 'clear' })
  expect(storedValues.has('notes:test-session')).toBe(false)
  expect(shownTexts).toEqual([])
})

const REPLY_MARKDOWN = [
  'Shrnutí:',
  '',
  '- **Krok 1:** spusť `task ci`',
  '- Krok 2: hotovo',
  '',
  'Spusť pak:',
  '```bash',
  'task ci',
  'task phpstan',
  '```',
  'Konec.',
].join('\n')

async function addSelectionFromPane(
  $: Engine,
  on: On,
  selectedText: string | undefined,
) {
  mock.store(on)
  on('session.id', () => ({ value: 'test-session' }))
  mock.clock(on)
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(e.text ?? '')
    return { value: undefined }
  })
  on('ui.selection', () => ({ value: selectedText === undefined ? undefined : { text: selectedText } }))
  on('session.messages', () => ({
    value: [
      { role: 'user', text: 'Co dál?', toolUses: [] },
      { role: 'assistant', text: REPLY_MARKDOWN, toolUses: [] },
    ],
  }))
  const ui = await $.ui.mount({ ...MEMO_PANE, surface: 'terminal' })
  await ui.press({ key: 'add-selection' })
  const note = await ui.find({ type: 'Markdown' })
  await ui.unmount()
  return { noteText: note?.text, toasts }
}

test('a selection of whole lines keeps the reply markdown', async ($, on) => {
  const added = await addSelectionFromPane($, on, '• Krok 1: spusť task ci\n• Krok 2: hotovo')
  expect(added.noteText).toBe('- **Krok 1:** spusť `task ci`\n- Krok 2: hotovo')
  expect(added.toasts).toEqual(['Added to the notes'])
})

test('a selection inside a code block keeps the block', async ($, on) => {
  const added = await addSelectionFromPane($, on, 'task phpstan')
  expect(added.noteText).toBe('```bash\ntask phpstan\n```')
})

test('a selection of part of a line is kept as plain text', async ($, on) => {
  const added = await addSelectionFromPane($, on, 'spusť task')
  expect(added.noteText).toBe('spusť task')
  expect(added.toasts).toEqual(['Added to the notes (without formatting)'])
})

test('with nothing selected no note is added', async ($, on) => {
  const added = await addSelectionFromPane($, on, undefined)
  expect(added.noteText).toBeUndefined()
  expect(added.toasts).toEqual(['Nothing is selected. Select text in the conversation with the mouse.'])
})

const SESSION_ID = '5ec59ad3-cd7d-4948-a653-a084091206fd'
const TRANSCRIPT_PATH = '/tmp/transcript.jsonl'
const TITLED_TRANSCRIPT = [
  '{"type":"user","message":{"content":"ahoj"}}',
  '{"type":"ai-title","aiTitle":"Generated title","sessionId":"x"}',
  '{"type":"custom-title","customTitle":"Poznámky k session","sessionId":"x"}',
  '{"type":"ai-title","aiTitle":"Generated title","sessionId":"x"}',
].join('\n') + '\n'
const PATH_WITHOUT_ID = '/home/ada/claude-memos/2026-12-05-poznamky-k-session.md'
const PATH_WITH_ID = '/home/ada/claude-memos/2026-12-05-poznamky-k-session-5ec59ad3.md'

// Runs /memo save over a fake file system holding the transcript and the given files.
async function saveWithFiles($: Engine, on: On, existingFiles: Record<string, string>) {
  mock.store(on)
  on('session.id', () => ({ value: SESSION_ID }))
  mock.clock(on, { now: Date.UTC(2026, 11, 5, 9, 0) })
  on('session.cwd', () => ({ value: '/home/ada/project' }))
  on('env.get', () => ({ value: '/home/ada' }))
  on('session.info', () => ({ value: { transcriptPath: TRANSCRIPT_PATH } }))
  const files: Record<string, string> = { [TRANSCRIPT_PATH]: TITLED_TRANSCRIPT, ...existingFiles }
  on('fs.exists', (_, e) => ({ value: e.path in files }))
  on('fs.stat', (_, e) => ({
    value: { kind: 'file', size: (files[e.path] ?? '').length, mtimeMs: 0, isLink: false },
  }))
  on('fs.read', (_, e) => ({ value: files[e.path] ?? '' }))
  const writtenPaths: string[] = []
  on('fs.write', (_, e) => {
    writtenPaths.push(e.path)
    files[e.path] = e.text
    return { value: undefined }
  })

  await $.command.run({ ...TYPED_COMMAND, args: 'Ověřit **import**' })
  const saved = await $.command.run({ ...TYPED_COMMAND, args: 'save' })
  return { savedText: saved.text, writtenPaths, files }
}

test('/memo save names the file <date>-<session title>.md, headed by the title', async ($, on) => {
  const saved = await saveWithFiles($, on, {})
  expect(saved.savedText).toBe('Saved: ' + PATH_WITHOUT_ID)
  expect(saved.writtenPaths).toEqual([PATH_WITHOUT_ID])
  expect(saved.files[PATH_WITHOUT_ID]).toStartWith('# Poznámky k session\n\n- Date: 2026-12-05\n')
  expect(saved.files[PATH_WITHOUT_ID]).toContain('Ověřit **import**')
})

test('/memo save overwrites the same session export of that name', async ($, on) => {
  const ownExport = '# Poznámky k session\n\n- Date: 2026-12-05\n- Session: ' + SESSION_ID + '\n'
  const saved = await saveWithFiles($, on, { [PATH_WITHOUT_ID]: ownExport })
  expect(saved.writtenPaths).toEqual([PATH_WITHOUT_ID])
})

test('/memo save adds the session id when another session took the name', async ($, on) => {
  const otherExport = '# Poznámky k session\n\n- Date: 2026-12-05\n- Session: 11111111-other\n'
  const saved = await saveWithFiles($, on, { [PATH_WITHOUT_ID]: otherExport })
  expect(saved.writtenPaths).toEqual([PATH_WITH_ID])
  expect(saved.files[PATH_WITHOUT_ID]).toBe(otherExport)
})

test('session start removes other sessions notes older than 10 days', async ($, on) => {
  const now = Date.UTC(2026, 11, 15, 12, 0)
  const day = 24 * 60 * 60 * 1000
  const storedValues = new Map<string, unknown>([
    ['notes:current', [{ text: 'stará, ale moje', at: now - 40 * day }]],
    ['notes:fresh', [{ text: 'stará', at: now - 30 * day }, { text: 'nová', at: now - 2 * day }]],
    ['notes:expired', [{ text: 'stará', at: now - 11 * day }]],
    ['notes:broken', 'not a list'],
    ['other-key', 'kept'],
  ])
  on('store.keys', () => ({ value: [...storedValues.keys()] }))
  on('store.get', (_, e) => ({ value: storedValues.get(e.key) }))
  on('store.set', (_, e) => {
    storedValues.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    storedValues.delete(e.key)
    return { value: undefined }
  })
  on('session.id', () => ({ value: 'current' }))
  mock.clock(on, { now })
  on('command.register', () => ({ value: { command: 'memo' } }))
  on('ui.status', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  expect([...storedValues.keys()].sort()).toEqual(['notes:current', 'notes:fresh', 'other-key'])
})

// Stands in for the engine's ui.open and records what each open asked for.
function recordPaneOpens(on: On) {
  const opens: { placement?: string; closeOnEscape?: true; focus?: true }[] = []
  on('ui.open', (_, e) => {
    opens.push({ placement: e.placement, closeOnEscape: e.closeOnEscape, focus: e.focus })
    return { value: { isPlaced: true } }
  })
  return opens
}
const FULL_PANE = { ...MEMO_PANE, surface: 'terminal', props: { ...MEMO_PANE.props, placement: 'full' } } as const

test('Full screen opens the pane full without closeOnEscape, Exit full screen brings it back', async ($, on) => {
  mock.store(on)
  on('session.id', () => ({ value: 'test-session' }))
  const opens = recordPaneOpens(on)

  const docked = await $.ui.mount({ ...MEMO_PANE, surface: 'terminal' })
  expect((await docked.find({ type: 'Button', key: 'toggle-full' }))?.props.label).toBe('Full screen')
  await docked.press({ key: 'toggle-full' })
  await docked.unmount()

  const full = await $.ui.mount(FULL_PANE)
  expect((await full.find({ type: 'Button', key: 'toggle-full' }))?.props.label).toBe('Exit full screen')
  await full.press({ key: 'toggle-full' })
  await full.unmount()

  expect(opens).toEqual([
    { placement: 'full', closeOnEscape: undefined, focus: true },
    { placement: undefined, closeOnEscape: true, focus: true },
  ])
})

test('after Escape leaves the full seat, Escape closes the pane again', async ($, on) => {
  mock.store(on)
  on('session.id', () => ({ value: 'test-session' }))
  const opens = recordPaneOpens(on)

  const docked = await $.ui.mount({ ...MEMO_PANE, surface: 'terminal' })
  await docked.press({ key: 'toggle-full' })
  await docked.unmount()
  const full = await $.ui.mount(FULL_PANE)
  await full.unmount()
  // Escape: the engine seats the pane beside the conversation again and draws it there.
  const back = await $.ui.mount({ ...MEMO_PANE, surface: 'terminal' })
  await back.unmount()

  expect(opens).toEqual([
    { placement: 'full', closeOnEscape: undefined, focus: true },
    { placement: undefined, closeOnEscape: true, focus: undefined },
  ])
})

test('a selected list becomes a checklist: the lines before its items head it, numbers and marks go', () => {
  const openIssues = [
    'Otevřených k rozhodnutí zbývá 3:',
    ' - #3 Cena v den změny: opravu nejspíš přinesl',
    '   commit z úterý.',
    ' - #4 Překlad, který první poskytovatel odmítne.',
    ' - #5 Čtyři dotazy čtou **mnohem víc** řádků (`indexy`).',
  ]
  expect(toChecklist(openIssues)).toBe(
    [
      '**Otevřených k rozhodnutí zbývá 3:**',
      '',
      '- [ ] #3 Cena v den změny: opravu nejspíš přinesl commit z úterý.',
      '- [ ] #4 Překlad, který první poskytovatel odmítne.',
      '- [ ] #5 Čtyři dotazy čtou **mnohem víc** řádků (`indexy`).',
    ].join('\n'),
  )
  // A numbered list without a heading takes the line above it in the reply, a list item there none.
  expect(toChecklist(['1. Přepsat náhled importu', '2) Nový parser CSV'], '## Co bych udělal:')).toBe(
    '**Co bych udělal:**\n\n- [ ] Přepsat náhled importu\n- [ ] Nový parser CSV',
  )
  expect(toChecklist(['• hotovo', '- [x] už je'])).toBe('- [ ] hotovo\n- [x] už je')
  expect(toChecklist(['Jen věta bez seznamu.'])).toBeUndefined()
})

test('nested items keep their level under their parent, a wrapped line continues the item above', () => {
  const nestedList = [
    '1. **Filtry chyb** v `monitoring.ts`: robot prochází',
    '   filtrem.',
    '   - Oprava: zahodit `SyntaxError` bez frames.',
    '   - Do `ignoreErrors` přidat hlášku Firefoxu.',
    '2. **`report()` posílá chybu jako holý objekt**.',
  ]
  expect(toChecklist(nestedList)).toBe(
    [
      '- [ ] **Filtry chyb** v `monitoring.ts`: robot prochází filtrem.',
      '  - [ ] Oprava: zahodit `SyntaxError` bez frames.',
      '  - [ ] Do `ignoreErrors` přidat hlášku Firefoxu.',
      '- [ ] **`report()` posílá chybu jako holý objekt**.',
    ].join('\n'),
  )
  // An item indented back past its parent returns to the level it lines up with.
  expect(nestingDepths([0, 3, 6, 3, 0, 2])).toEqual([0, 1, 2, 1, 0, 1])
  // A list that starts indented, or whose parent was deleted, starts at the top level.
  expect(nestingDepths([2, 2, 0])).toEqual([0, 0, 0])
})

test('code within bold is drawn as code, without its backticks', () => {
  expect(inlineParts('**`report()` posílá** chybu v `kit`')).toEqual([
    { text: 'report()', isBold: true, isCode: true },
    { text: ' posílá', isBold: true, isCode: false },
    { text: ' chybu v ', isBold: false, isCode: false },
    { text: 'kit', isBold: false, isCode: true },
  ])
})

// A checklist row as it reads: its checkbox, a space, its text.
async function checklistRow(ui: Mounted<'terminal', 'Pane'>, noteIndex: number, line: number): Promise<string | undefined> {
  const checkbox = await ui.find({ type: 'Button', key: 'check-' + noteIndex + '-' + line })
  const itemText = await ui.find({ type: 'Button', key: 'check-text-' + noteIndex + '-' + line })
  return checkbox === undefined || itemText === undefined ? undefined : checkbox.text + ' ' + itemText.text
}

test('a press on an item text checks it as one on its checkbox does; a nested item checks alone', async ($, on) => {
  mock.store(on)
  on('session.id', () => ({ value: 'test-session' }))
  mock.clock(on)

  const ui = await $.ui.mount({ ...MEMO_PANE, surface: 'terminal' })
  await ui.input({ key: 'new', text: '- [ ] rodič\n  - [ ] dítě' })
  expect(await checklistRow(ui, 0, 0)).toBe('[ ] rodič')
  expect(await checklistRow(ui, 0, 1)).toBe('[ ] dítě')

  await ui.press({ key: 'check-text-0-1' })
  expect(await checklistRow(ui, 0, 0)).toBe('[ ] rodič')
  expect(await checklistRow(ui, 0, 1)).toBe('[x] dítě')
  expect(await ui.find({ type: 'Text', text: '1/2 done' })).toBeDefined()

  await ui.press({ key: 'check-0-1' })
  expect(await checklistRow(ui, 0, 1)).toBe('[ ] dítě')
  await ui.unmount()
})

const LIST_REPLY = ['Shrnutí výsledků.', '', 'Co bych udělal:', '', '1. Přepsat náhled importu', '2. Nový parser CSV', '', 'Konec.'].join('\n')

test('Alt+L adds the selected list as a checklist; a press checks an item, Delete done removes the checked ones', async ($, on) => {
  mock.store(on)
  on('session.id', () => ({ value: 'test-session' }))
  mock.clock(on)
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(e.text ?? '')
    return { value: undefined }
  })
  const copiedTexts: string[] = []
  on('ui.copy', (_, e) => {
    copiedTexts.push(e.text)
    return { value: { isCopied: true } }
  })
  on('ui.selection', () => ({ value: { text: '1. Přepsat náhled importu\n2. Nový parser CSV' } }))
  on('session.messages', () => ({ value: [{ role: 'assistant', text: LIST_REPLY, toolUses: [] }] }))

  const ui = await $.ui.mount({ ...MEMO_PANE, surface: 'terminal' })
  await ui.press({ key: 'add-checklist' })
  expect(toasts).toEqual(['Added as a checklist'])
  // Line 0 is the heading, line 1 blank: the items are lines 2 and 3.
  expect(await checklistRow(ui, 0, 2)).toBe('[ ] Přepsat náhled importu')
  expect(await ui.find({ type: 'Text', text: '0/2 done' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'delete-done-0' })).toBeUndefined()

  await ui.press({ key: 'check-0-2' })
  expect(await checklistRow(ui, 0, 2)).toBe('[x] Přepsat náhled importu')
  expect(await ui.find({ type: 'Text', text: '1/2 done' })).toBeDefined()
  await ui.press({ key: 'copy-0' })
  expect(copiedTexts).toEqual(['**Co bych udělal:**\n\n- [x] Přepsat náhled importu\n- [ ] Nový parser CSV'])

  await ui.press({ key: 'delete-done-0' })
  expect(await ui.find({ type: 'Button', key: 'check-0-2' })).toBeDefined()
  expect(await checklistRow(ui, 0, 2)).toBe('[ ] Nový parser CSV')
  expect(await ui.find({ type: 'Text', text: '0/1 done' })).toBeDefined()
  await ui.unmount()
})

test('Alt+L over a selection with no list says so and adds nothing', async ($, on) => {
  mock.store(on)
  on('session.id', () => ({ value: 'test-session' }))
  mock.clock(on)
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(e.text ?? '')
    return { value: undefined }
  })
  on('ui.selection', () => ({ value: { text: 'Jen věta.' } }))
  on('session.messages', () => ({ value: [] }))

  const ui = await $.ui.mount({ ...MEMO_PANE, surface: 'terminal' })
  await ui.press({ key: 'add-checklist' })
  expect(toasts).toEqual(['No list in the selection: select the items, each starting with - or 1.'])
  expect(await ui.find({ type: 'Text', text: /No notes yet/ })).toBeDefined()
  await ui.unmount()
})

test('Alt+L over part of a note in the pane makes the whole note a checklist', async ($, on) => {
  mock.store(on)
  on('session.id', () => ({ value: 'test-session' }))
  mock.clock(on)
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(e.text ?? '')
    return { value: undefined }
  })
  let selectedText = 'druhá'
  // A selection in a pane lies in no transcript row: no requestId.
  on('ui.selection', () => ({ value: { text: selectedText } }))
  on('session.messages', () => ({ value: [] }))

  const ui = await $.ui.mount({ ...MEMO_PANE, surface: 'terminal' })
  await ui.input({ key: 'new', text: 'Udělat:\n- **první** věc\n- druhá' })
  await ui.input({ key: 'new', text: 'mléko\nchleba' })

  await ui.press({ key: 'add-checklist' })
  expect(toasts).toEqual(['The note is now a checklist'])
  expect(await checklistRow(ui, 0, 2)).toBe('[ ] první věc')
  expect(await checklistRow(ui, 0, 3)).toBe('[ ] druhá')
  expect(await ui.find({ type: 'Button', key: 'check-1-0' })).toBeUndefined()

  // A note with no list items gets an item per line; again, it is one already.
  selectedText = 'chleba'
  await ui.press({ key: 'add-checklist' })
  expect(await checklistRow(ui, 1, 0)).toBe('[ ] mléko')
  expect(await checklistRow(ui, 1, 1)).toBe('[ ] chleba')
  await ui.press({ key: 'add-checklist' })
  expect(toasts.at(-1)).toBe('The note is a checklist already.')
  await ui.unmount()
})
