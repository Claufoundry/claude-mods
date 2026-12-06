import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { parseCommits } from '../hooks/subdiffcommit-command.js'

const PANE = {
  plugin: 'subdiff',
  component: 'Pane',
  requestId: 'subdiffcommit',
  surface: 'terminal',
  props: {
    title: 'Subdiff commit',
    isFocused: false,
    bodyColumns: 100,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const run = (args: string) =>
  ({
    command: 'subdiffcommit',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: true, columns: 120 },
  }) as const

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/** A commit of the fake history: its parents, and the files it changed, each with `changes` one-line changes. */
type FakeCommit = { hash: string; parents: string[]; subject: string; files: { name: string; changes: number }[] }

/** A file of `changes` one-line changes, each four unchanged lines apart: one hunk, `changes` stops for the keys. */
const changedLines = (changes: number) => {
  const body = Array.from({ length: changes }, (_, i) => [`-old ${i}`, `+new ${i}`, ' a', ' b', ' c', ' d']).flat()
  const lines = changes * 5
  return [`@@ -1,${lines} +1,${lines} @@`, ...body, ''].join('\n')
}

/** The history, newest first: a merge, two plain commits and the first one. */
const HISTORY: FakeCommit[] = [
  { hash: 'merge0000', parents: ['c3c3c3c3c', 'feature00'], subject: 'Merge branch feature', files: [{ name: 'merged.ts', changes: 1 }] },
  { hash: 'c3c3c3c3c', parents: ['c2c2c2c2c'], subject: 'Third: change a.ts twice', files: [{ name: 'a.ts', changes: 2 }, { name: 'b.ts', changes: 1 }] },
  { hash: 'c2c2c2c2c', parents: ['c1c1c1c1c'], subject: 'Second', files: [{ name: 'b.ts', changes: 1 }] },
  { hash: 'c1c1c1c1c', parents: [], subject: 'First commit', files: [{ name: 'init.ts', changes: 1 }] },
]

/** `count` commits, newest first, each with one file, for the list's length. */
const longHistory = (count: number): FakeCommit[] =>
  Array.from({ length: count }, (_, i) => ({
    hash: `h${String(i).padStart(8, '0')}`,
    parents: i === count - 1 ? [] : [`h${String(i + 1).padStart(8, '0')}`],
    subject: `Commit ${i}`,
    files: [{ name: `f${i}.ts`, changes: 1 }],
  }))

/**
 * The engine below the mod: the kit's own state, a session folder whose
 * subfolders are `subfolders`, and git answering in `backend` for `history`
 * and failing in any other folder.
 */
function engine(on: On, history: FakeCommit[], subfolders: string[] = ['backend']) {
  const calls: string[] = []
  const toasts: string[] = []
  const placements: (string | undefined)[] = []
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('command.register', () => ({ value: { command: 'subdiffcommit' } }))
  on('ui.open', (_, e) => {
    placements.push(e.placement)
    return { value: { isPlaced: true } }
  })
  on('clock.sleep', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/work/shop' }))
  on('fs.list', () => ({ value: subfolders.map(name => ({ name, kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false })) }))
  on('fs.exists', (_, e) => ({ value: /\/backend\/\.git$/.test(e.path) }))
  on('process.run', (_, e) => {
    const out = (stdout: string, exitCode = 0) => ({
      value: { exitCode, stdout, stderr: exitCode === 0 ? '' : 'fatal: not a git repository', isStdoutTruncated: false, isStderrTruncated: false },
    })
    const argv = e.argv
    const git = argv.join(' ')
    calls.push(git)
    if (e.init?.cwd !== 'backend') return out('', 128)

    if (git.includes(' log ')) {
      const records = history.map(commit => [commit.hash, commit.hash.slice(0, 7), commit.parents.join(' '), commit.subject, 'Ada', '2026-12-05 18:37'].join('\u001f'))
      return out(records.join('\0'))
    }
    if (git.includes('check-attr')) {
      const paths = (e.init?.stdin ?? '').split('\0').filter(path => path !== '')
      const attributes = argv.slice(argv.indexOf('--stdin') + 1)
      return out(paths.flatMap(path => attributes.map(attribute => `${path}\0${attribute}\0unspecified\0`)).join(''))
    }
    if (git.includes('--abbrev-ref')) return out('master\n')
    if (git.includes('rev-parse')) return out('true\n')

    // `diff ... <from> <to>` for the lists, `diff ... <from> <to> -- <path>` for a file.
    const separator = argv.indexOf('--')
    const to = separator === -1 ? argv[argv.length - 1] : argv[separator - 1]
    const commit = history.find(candidate => candidate.hash === to)
    const files = commit?.files ?? []
    if (git.includes('--name-status')) return out(files.map(file => `M\0${file.name}\0`).join(''))
    if (git.includes('--numstat')) return out(files.map(file => `${file.changes}\t${file.changes}\t${file.name}\0`).join(''))
    const path = argv[argv.length - 1]
    return out(changedLines(files.find(file => file.name === path)?.changes ?? 1))
  })
  return Object.assign(calls, { toasts, placements })
}

/** The change anchors the pane drew: which file is open, and its changes. */
async function changeAnchors(ui: { findAll: (query: { type: 'Box' }) => Promise<readonly { key?: string }[]> }) {
  return (await ui.findAll({ type: 'Box' })).map(box => box.key).filter((key): key is string => key?.startsWith('change:') === true)
}

test('without a folder the command says how to name one and which repositories it found', async ($, on) => {
  engine(on, HISTORY)
  const answer = await $.command.run(run(''))
  expect(answer.text).toBe('Name a repository folder: /subdiffcommit backend. Repositories in the session folder: backend.')
})

test('more than one folder is refused', async ($, on) => {
  engine(on, HISTORY)
  const answer = await $.command.run(run('backend frontend'))
  expect(answer.text).toContain('one folder only')
})

test('a folder git does not work in is refused', async ($, on) => {
  engine(on, HISTORY)
  const answer = await $.command.run(run('docs'))
  expect(answer.text).toBe('docs: Not a git repository.')
})

test('the list shows the ten newest commits of the folder, each on a digit, the first focused', async ($, on) => {
  const calls = engine(on, longHistory(10))
  const answer = await $.command.run(run('backend/'))
  expect(answer.text).toBe('Subdiffcommit: backend (master), 10 commits.')
  // A split diff wants the width: the pane asks for the whole window.
  expect(calls.placements).toEqual(['full'])

  // The current branch's history (no --all), the newest 10, only commits that touch the folder.
  const log = calls.find(call => call.includes(' log '))
  expect(log).toContain('-n10')
  expect(log).not.toContain('--all')
  expect(log?.endsWith(' -- .')).toBe(true)

  const ui = await $.ui.mount(PANE)
  // The subject is the Button the arrows walk; the first takes the focus ring, drawn inverted.
  const first = await ui.find({ type: 'Button', key: 'commit:h00000000' })
  expect(first?.text).toBe('Commit 0')
  expect(first?.props.hotkey).toBe('1')
  expect(first?.props.autoFocus).toBe(true)
  const tenth = await ui.find({ type: 'Button', key: 'commit:h00000009' })
  expect(tenth?.props.hotkey).toBe('0')
  expect(tenth?.props.autoFocus).toBeUndefined()
  // Under it, dim: hash, author and date.
  expect(await ui.find({ type: 'Text', text: '   h000000 · Ada · 2026-12-05 18:37' })).toBeDefined()
  await ui.unmount()
})

test('a merge says so under its subject', async ($, on) => {
  engine(on, HISTORY)
  await $.command.run(run('backend'))
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: '   merge00 · Ada · 2026-12-05 18:37 · merge' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '   c3c3c3c · Ada · 2026-12-05 18:37' })).toBeDefined()
  await ui.unmount()
})

test('a picked commit shows its diff against its first parent, walked with the keys', async ($, on) => {
  const calls = engine(on, HISTORY)
  await $.command.run(run('backend'))
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'commit:c3c3c3c3c' })
  expect(calls.some(call => call.endsWith('c2c2c2c2c c3c3c3c3c -- a.ts'))).toBe(true)
  expect(await ui.find({ type: 'Text', text: 'c3c3c3c Third: change a.ts twice' })).toBeDefined()
  expect(await changeAnchors(ui)).toEqual(['change:backend/a.ts:0', 'change:backend/a.ts:1'])

  // The keys of /subdiff: past a.ts's last change, b.ts opens.
  await ui.press({ key: 'keys:next-change' })
  await ui.press({ key: 'keys:next-change' })
  await ui.press({ key: 'keys:next-change' })
  expect(await changeAnchors(ui)).toEqual(['change:backend/b.ts:0'])
  await ui.unmount()
})

test('a first commit is compared with the empty tree, a merge with its first parent', async ($, on) => {
  const calls = engine(on, HISTORY)
  await $.command.run(run('backend'))
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'commit:c1c1c1c1c' })
  expect(calls.some(call => call.endsWith(`${EMPTY_TREE} c1c1c1c1c -- init.ts`))).toBe(true)
  expect(await ui.find({ type: 'Text', text: /first commit, against the empty tree/ })).toBeDefined()

  await ui.press({ key: 'keys:back' })
  await ui.press({ key: 'commit:merge0000' })
  expect(calls.some(call => call.endsWith('c3c3c3c3c merge0000 -- merged.ts'))).toBe(true)
  expect(await ui.find({ type: 'Text', text: /merge, against its first parent/ })).toBeDefined()
  await ui.unmount()
})

test('the back key returns to the list', async ($, on) => {
  engine(on, HISTORY)
  await $.command.run(run('backend'))
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'commit:c2c2c2c2c' })
  expect(await ui.find({ type: 'Button', key: 'commit:c3c3c3c3c' })).toBeUndefined()
  const back = await ui.find({ type: 'Button', key: 'keys:back' })
  expect(back?.text).toBe('back to commits')
  expect(back?.props.hotkey).toBe('b')

  await ui.press({ key: 'keys:back' })
  expect(await ui.find({ type: 'Button', key: 'commit:c3c3c3c3c' })).toBeDefined()
  expect(await changeAnchors(ui)).toEqual([])
  await ui.unmount()
})

test('the commit keys step to the newer and the older commit, and stop at the ends of the list', async ($, on) => {
  const calls = engine(on, HISTORY)
  await $.command.run(run('backend'))
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'commit:c3c3c3c3c' })
  expect((await ui.find({ type: 'Button', key: 'keys:newer-commit' }))?.props.hotkey).toBe(',')
  expect((await ui.find({ type: 'Button', key: 'keys:older-commit' }))?.props.hotkey).toBe('.')

  // Older is the next one down the list: c2, opened on its first file.
  await ui.press({ key: 'keys:older-commit' })
  expect(await ui.find({ type: 'Text', text: 'c2c2c2c Second' })).toBeDefined()
  expect(calls.some(call => call.endsWith('c1c1c1c1c c2c2c2c2c -- b.ts'))).toBe(true)
  expect(await changeAnchors(ui)).toEqual(['change:backend/b.ts:0'])

  // Newer twice: back past c3 to the merge, the newest; once more stays there.
  await ui.press({ key: 'keys:newer-commit' })
  await ui.press({ key: 'keys:newer-commit' })
  expect(await ui.find({ type: 'Text', text: 'merge00 Merge branch feature' })).toBeDefined()
  await ui.press({ key: 'keys:newer-commit' })
  expect(await ui.find({ type: 'Text', text: 'merge00 Merge branch feature' })).toBeDefined()
  expect(calls.toasts).toEqual(['No newer commit on the branch.'])

  // The back key returns to the list at the commit shown last.
  await ui.press({ key: 'keys:back' })
  expect(await ui.find({ type: 'Button', key: 'commit:merge0000' })).toBeDefined()
  await ui.unmount()
})

test('the older-commit key past the last commit of the list says so', async ($, on) => {
  const calls = engine(on, HISTORY)
  await $.command.run(run('backend'))
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'commit:c1c1c1c1c' })
  await ui.press({ key: 'keys:older-commit' })
  expect(await ui.find({ type: 'Text', text: 'c1c1c1c First commit' })).toBeDefined()
  expect(calls.toasts).toEqual(['No older commit in the list (it has 4 commits).'])
  await ui.unmount()
})

test('git log records are read field by field, a broken one left out', () => {
  const record = (fields: string[]) => fields.join('\u001f')
  const output = [
    record(['aaa', 'a', 'p1 p2', 'Merge: x', 'Ann', '01. 01. 2026 10:00']),
    record(['bbb', 'b', '', 'First', 'Bob', '02. 01. 2026 11:00']),
    record(['broken']),
    '',
  ].join('\0')
  expect(parseCommits(output)).toEqual([
    { hash: 'aaa', shortHash: 'a', parents: ['p1', 'p2'], subject: 'Merge: x', author: 'Ann', date: '01. 01. 2026 10:00' },
    { hash: 'bbb', shortHash: 'b', parents: [], subject: 'First', author: 'Bob', date: '02. 01. 2026 11:00' },
  ])
})
