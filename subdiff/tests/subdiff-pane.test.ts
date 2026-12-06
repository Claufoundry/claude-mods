import type { On, UiPane } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { countOf } from '../hooks/changes-pane.js'

// The test runner has it; the types of the testing module do not declare it.
declare function setTimeout(fn: (value: unknown) => void, ms: number): unknown

const PANE = {
  plugin: 'subdiff',
  component: 'Pane',
  requestId: 'subdiff',
  surface: 'terminal',
  props: {
    title: 'Subdiff',
    isFocused: false,
    bodyColumns: 100,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const run = (args: string) =>
  ({
    command: 'subdiff',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: true, columns: 120 },
  }) as const

/** A new file of `lines` added lines, as `git diff` prints it. */
const added = (lines: number) =>
  [
    'diff --git a/f.txt b/f.txt',
    '--- /dev/null',
    '+++ b/f.txt',
    `@@ -0,0 +1,${lines} @@`,
    ...Array.from({ length: lines }, (_, i) => `+line number ${i} with some text in it`),
    '',
  ].join('\n')

/** A changed file of the fake git: a new file of `lines` lines, or the `diff` given; `status` as `--name-status` prints it, `A` when left out. */
type FakeFile = { name: string; lines: number; diff?: string; status?: 'A' | 'M' | 'D' }

/** A file of `changes` one-line changes, each four unchanged lines apart: one hunk, `changes` stops for the keys. */
const changedLines = (name: string, changes: number): FakeFile => {
  const body = Array.from({ length: changes }, (_, i) => [`-old ${i}`, `+new ${i}`, ' a', ' b', ' c', ' d']).flat()
  const lines = changes * 5
  return { name, lines: changes, status: 'M', diff: [`@@ -1,${lines} +1,${lines} @@`, ...body, ''].join('\n') }
}

/**
 * One repository as the fake git sees it: its changed files, its untracked
 * paths, and the paths its `.gitattributes` marks `linguist-generated` and
 * `subdiff-secondary`.
 */
type FakeRepository = { files: FakeFile[]; untracked: string[]; branch: string; generated: string[]; secondary: string[] }

const repository = (files: number, lines = 2, untracked: string[] = []): FakeRepository =>
  repositoryOf(Array.from({ length: files }, (_, i) => ({ name: `f${i}.txt`, lines })), untracked)

const repositoryOf = (files: FakeFile[], untracked: string[] = [], generated: string[] = [], secondary: string[] = []): FakeRepository => ({
  files,
  untracked,
  branch: 'master',
  generated,
  secondary,
})

/**
 * The engine below the mod: an in-memory state, a session folder `/work/shop`
 * whose subfolders are `subfolders`, and git answering in each folder of
 * `repositories` (by the `cwd` it runs in) and failing in any other.
 */
function engine(on: On, repositories: Record<string, FakeRepository>, subfolders: string[] = []) {
  const tree = { repositories, loads: 0, calls: [] as { cwd: string; git: string }[], placements: [] as (string | undefined)[] }
  // The kit's own state sits beneath: it keeps the values and redraws the pane after a write.
  on('state.set', async (_, e, next) => {
    if (e.key === 'snapshot') tree.loads++
    return next(e)
  })
  on('command.register', () => ({ value: { command: 'subdiff' } }))
  on('ui.open', (_, e) => {
    tree.placements.push(e.placement)
    return { value: { isPlaced: true } }
  })
  on('clock.every', () => ({ value: undefined }))
  on('clock.sleep', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/work/shop' }))
  on('fs.list', () => ({
    value: [...subfolders, 'notes.md'].map(name => ({
      name,
      kind: name.endsWith('.md') ? ('file' as const) : ('dir' as const),
      size: 0,
      mtimeMs: 0,
      isLink: false,
    })),
  }))
  // The engine hands the hook the path made absolute: the subfolder is the part before `/.git`.
  on('fs.exists', (_, e) => {
    const subfolder = /([^/]+)\/\.git$/.exec(e.path)?.[1]
    return { value: subfolder !== undefined && subfolders.includes(subfolder) && tree.repositories[subfolder] !== undefined }
  })
  on('process.run', (_, e) => {
    const out = (stdout: string, exitCode = 0) => ({
      value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    })
    const git = e.argv.join(' ')
    const cwd = e.init?.cwd ?? '.'
    tree.calls.push({ cwd, git })
    const fake = tree.repositories[cwd]
    if (fake === undefined) return out('', 128)

    // Per path, per attribute asked (those after --stdin), as `check-attr -z` answers.
    if (git.includes('check-attr')) {
      const paths = (e.init?.stdin ?? '').split('\0').filter(path => path !== '')
      const attributes = e.argv.slice(e.argv.indexOf('--stdin') + 1)
      const valueOf = (path: string, attribute: string) =>
        attribute === 'linguist-generated' && fake.generated.includes(path)
          ? 'true'
          : attribute === 'subdiff-secondary' && fake.secondary.includes(path)
            ? 'set'
            : 'unspecified'
      return out(paths.flatMap(path => attributes.map(attribute => `${path}\0${attribute}\0${valueOf(path, attribute)}\0`)).join(''))
    }
    if (git.includes('--name-status')) return out(fake.files.map(file => `${file.status ?? 'A'}\0${file.name}\0`).join(''))
    if (git.includes('--numstat')) return out(fake.files.map(file => `${file.lines}\t0\t${file.name}\0`).join(''))
    if (git.includes('--abbrev-ref')) return out(fake.branch + '\n')
    if (git.includes('rev-parse')) return out('true\n')
    if (git.includes('ls-files')) return out(fake.untracked.map(path => path + '\0').join(''))
    if (git.includes('hash-object')) return out('')
    // The diff of the whole tree, as the pane reads it to tell if anything changed.
    if (!git.includes(' -- ')) return out(fake.files.map(file => file.diff ?? added(file.lines)).join(''))
    const path = e.argv[e.argv.length - 1]
    const file = fake.files.find(candidate => candidate.name === path)
    return out(file?.diff ?? added(file?.lines ?? 2))
  })
  return tree
}

/** Lets the work a hook started behind its answer run: a refresh is not awaited by the tool. */
async function settle() {
  await new Promise(resolve => setTimeout(resolve, 50))
}

test('with no folder named, the session folder and every subfolder holding a repository are read', async ($, on) => {
  const tree = engine(on, { '.': repository(1), backend: repository(2), frontend: repository(0) }, ['backend', 'docs', 'frontend'])
  const answer = await $.command.run(run(''))

  expect(answer.text).toBe('Subdiff open: 3 changed files (shop 1, backend 2).')
  // A split diff wants the width: the pane asks for the whole window.
  expect(tree.placements).toEqual(['full'])
  // Git ran in the three repositories and nowhere else.
  expect([...new Set(tree.calls.map(call => call.cwd))].sort()).toEqual(['.', 'backend', 'frontend'])

  const ui = await $.ui.mount(PANE)
  // The session's own files keep their path, a subfolder's files get the folder in front.
  for (const path of ['f0.txt', 'backend/f0.txt', 'backend/f1.txt']) {
    expect(await ui.find({ type: 'Button', key: 'file:' + path })).toBeDefined()
  }
  expect(await ui.find({ type: 'Text', text: /^shop$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^ \(master\)$/ })).toBeDefined()
  // A repository with no change is left out.
  expect(await ui.find({ type: 'Text', text: /^frontend$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^3 files · $/ })).toBeDefined()
  await ui.unmount()
})

test('a hidden subfolder is read only when named', async ($, on) => {
  const tree = engine(on, { backend: repository(1), '.secrets': repository(1) }, ['.secrets', 'backend'])
  await $.command.run(run(''))
  expect([...new Set(tree.calls.map(call => call.cwd))].filter(cwd => cwd !== '.')).toEqual(['backend'])

  tree.calls.length = 0
  await $.command.run(run('.secrets'))
  expect([...new Set(tree.calls.map(call => call.cwd))]).toEqual(['.secrets'])
})

test('the folders named are the only ones read', async ($, on) => {
  const tree = engine(on, { '.': repository(1), backend: repository(2), frontend: repository(1) }, ['backend', 'frontend'])
  const answer = await $.command.run(run('frontend/'))

  expect(answer.text).toBe('Subdiff open: 1 changed file (frontend 1).')
  expect([...new Set(tree.calls.map(call => call.cwd))]).toEqual(['frontend'])

  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Button', key: 'file:frontend/f0.txt' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'file:f0.txt' })).toBeUndefined()
  await ui.unmount()
})

test('a named folder git does not work in gets its own error row, the others still draw', async ($, on) => {
  engine(on, { backend: repository(1) })
  await $.command.run(run('backend missing'))

  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /Not a git repository/ })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'file:backend/f0.txt' })).toBeDefined()
  await ui.unmount()
})

test('a folder with no repository in it or under it says so', async ($, on) => {
  engine(on, {}, ['docs'])
  const answer = await $.command.run(run(''))
  expect(answer.text).toContain('No git repository')
})

// A repository the session's own one does not ignore is listed by `ls-files --others` as its folder.
test('a nested repository is not listed as an untracked file of the outer one', async ($, on) => {
  engine(on, { '.': repository(0, 2, ['frontend/', 'new.txt']), frontend: repository(1) }, ['frontend'])
  await $.command.run(run(''))

  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Button', key: 'file:new.txt' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'file:frontend/' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'file:frontend/f0.txt' })).toBeDefined()
  await ui.unmount()
})

test('the file limit is shared by the repositories and the rest is counted', async ($, on) => {
  engine(on, { backend: repository(80), frontend: repository(30) })
  await $.command.run(run('backend frontend'))

  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Button', key: 'file:frontend/f19.txt' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'file:frontend/f20.txt' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /without a diff/ }))?.text).toContain('10 more files')
  await ui.unmount()
})

/** The pane is open: what `$.ui.panes` answers. */
const OPEN = [{ id: 'subdiff' }] as unknown as readonly UiPane[]

test('the open pane reloads by itself after a tool changes a tree', async ($, on) => {
  const tree = engine(on, { backend: repository(1), frontend: repository(0) })
  on('ui.panes', () => ({ value: OPEN }))
  on('tool.call', () => ({ result: {} }))
  await $.command.run(run('backend frontend'))
  expect(tree.loads).toBe(1)

  tree.repositories.frontend = repository(1)
  await $.tool.call({ tool: 'Bash', command: 'touch frontend/f0.txt' })
  await settle()
  expect(tree.loads).toBe(2)

  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Button', key: 'file:frontend/f0.txt' })).toBeDefined()
  await ui.unmount()
})

test('a tool that changes nothing leaves the pane as it is', async ($, on) => {
  const tree = engine(on, { backend: repository(1) })
  on('ui.panes', () => ({ value: OPEN }))
  on('tool.call', () => ({ result: {} }))
  await $.command.run(run('backend'))

  await $.tool.call({ tool: 'Bash', command: 'true' })
  await settle()
  expect(tree.loads).toBe(1)
})

// The engine refuses a tree of more than 20000 nodes, and the pane then draws nothing.
test('an open file too long for the pane still draws, and says what it left out', async ($, on) => {
  engine(on, { backend: repository(2, 2000) })
  await $.command.run(run('backend'))

  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /\d+ more lines/ })).toBeDefined()
  await ui.unmount()
})

test('lock files and files the repository marks generated are listed without a diff', async ($, on) => {
  const files = [
    { name: 'pnpm-lock.yaml', lines: 900 },
    { name: 'src/api/sdk/client.ts', lines: 40 },
    { name: 'src/app.ts', lines: 3 },
  ]
  const tree = engine(on, { frontend: repositoryOf(files, ['src/api/sdk/new.ts'], ['src/api/sdk/client.ts', 'src/api/sdk/new.ts']) })
  const answer = await $.command.run(run('frontend'))
  expect(answer.text).toBe('Subdiff open: 4 changed files (frontend 4).')

  // Git is asked for the diff of the file to review alone.
  const fileDiffs = tree.calls.filter(call => call.git.includes(' diff ') && call.git.includes(' -- '))
  expect(fileDiffs.map(call => call.git.split(' ').pop())).toEqual(['src/app.ts'])

  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Button', key: 'file:frontend/src/app.ts' })).toBeDefined()
  for (const path of ['pnpm-lock.yaml', 'src/api/sdk/client.ts', 'src/api/sdk/new.ts']) {
    expect(await ui.find({ type: 'Button', key: 'file:frontend/' + path })).toBeUndefined()
    // Under the frontend heading, without the folder in front.
    expect(await ui.find({ type: 'Text', text: path })).toBeDefined()
  }
  expect((await ui.findAll({ type: 'Text', text: /^generated$/ })).length).toBe(3)
  expect(await ui.find({ type: 'Text', text: /4 files \(3 generated\)/ })).toBeDefined()
  // Nothing of the generated files is cut, as nothing of them is drawn.
  expect(await ui.find({ type: 'Text', text: /\d+ more lines/ })).toBeUndefined()
  await ui.unmount()
})

test('a generated file takes nothing of the file limit', async ($, on) => {
  const files = [...Array.from({ length: 100 }, (_, i) => ({ name: `src/api/sdk/g${i}.ts`, lines: 2 })), { name: 'src/app.ts', lines: 2 }]
  engine(on, { frontend: repositoryOf(files, [], files.slice(0, 100).map(file => file.name)) })
  await $.command.run(run('frontend'))

  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Button', key: 'file:frontend/src/app.ts' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /without a diff \(limit/ })).toBeUndefined()
  await ui.unmount()
})

/** Which files the pane draws open (their changes keyed) and which change anchors it drew. */
async function openState(ui: { findAll: (query: { type: 'Box' }) => Promise<readonly { key?: string }[]> }) {
  const keys = (await ui.findAll({ type: 'Box' })).map(box => box.key).filter((key): key is string => key?.startsWith('change:') === true)
  return keys
}

test('one file is open at a time: the first with a diff, the others one row each', async ($, on) => {
  // Git prints no hunk for an empty file.
  engine(on, { backend: repositoryOf([{ name: 'empty.txt', lines: 0, diff: '' }, changedLines('a.ts', 2), changedLines('b.ts', 1)]) })
  await $.command.run(run('backend'))

  const ui = await $.ui.mount(PANE)
  expect(await openState(ui)).toEqual(['change:backend/a.ts:0', 'change:backend/a.ts:1'])
  expect((await ui.find({ type: 'Button', key: 'file:backend/a.ts' }))?.text).toBe('▾ M a.ts')
  expect((await ui.find({ type: 'Button', key: 'file:backend/b.ts' }))?.text).toContain('▸')
  // One file open: its name between two rules, and no other.
  expect((await ui.findAll({ type: 'Text', text: /^─+$/ })).length).toBe(2)
  await ui.unmount()
})

test('the next-change key walks the changes and opens the next file past the last one', async ($, on) => {
  engine(on, { backend: repositoryOf([changedLines('a.ts', 2), changedLines('b.ts', 1)]) })
  await $.command.run(run('backend'))
  const ui = await $.ui.mount(PANE)
  const keys = await ui.find({ type: 'Button', key: 'keys:next-change' })
  expect(keys?.text).toContain('next change')

  await ui.press({ key: 'keys:next-change' })
  await ui.press({ key: 'keys:next-change' })
  expect(await openState(ui)).toEqual(['change:backend/a.ts:0', 'change:backend/a.ts:1'])

  // Past a.ts's last change: b.ts opens, a.ts closes.
  await ui.press({ key: 'keys:next-change' })
  expect(await openState(ui)).toEqual(['change:backend/b.ts:0'])
  expect((await ui.find({ type: 'Button', key: 'file:backend/a.ts' }))?.text).toContain('▸')

  // Nothing after the last change: the pane stays.
  await ui.press({ key: 'keys:next-change' })
  expect(await openState(ui)).toEqual(['change:backend/b.ts:0'])
  await ui.unmount()
})

test('the previous-change key from a file\'s first change opens the previous file', async ($, on) => {
  engine(on, { backend: repositoryOf([changedLines('a.ts', 3), changedLines('b.ts', 1)]), frontend: repositoryOf([changedLines('c.ts', 1)]) })
  await $.command.run(run('backend frontend'))
  const ui = await $.ui.mount(PANE)

  // Across a repository too: from c.ts back to b.ts, then to a.ts's last change.
  await ui.press({ key: 'keys:next-file' })
  await ui.press({ key: 'keys:next-file' })
  expect(await openState(ui)).toEqual(['change:frontend/c.ts:0'])
  await ui.press({ key: 'keys:previous-change' })
  expect(await openState(ui)).toEqual(['change:backend/b.ts:0'])
  await ui.press({ key: 'keys:previous-change' })
  expect(await openState(ui)).toEqual(['change:backend/a.ts:0', 'change:backend/a.ts:1', 'change:backend/a.ts:2'])
  await ui.unmount()
})

test('the file keys open the next and previous file and skip the generated ones', async ($, on) => {
  const files = [changedLines('a.ts', 1), { name: 'pnpm-lock.yaml', lines: 500 }, changedLines('b.ts', 1)]
  engine(on, { frontend: repositoryOf(files) })
  await $.command.run(run('frontend'))
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'keys:next-file' })
  expect(await openState(ui)).toEqual(['change:frontend/b.ts:0'])
  await ui.press({ key: 'keys:next-file' })
  expect(await openState(ui)).toEqual(['change:frontend/b.ts:0'])
  await ui.press({ key: 'keys:previous-file' })
  expect(await openState(ui)).toEqual(['change:frontend/a.ts:0'])
  await ui.unmount()
})

test('secondary files wait behind a row that counts them, and the keys skip them', async ($, on) => {
  const files = [changedLines('a.ts', 1), changedLines('docs/guide.md', 1), changedLines('b.ts', 1)]
  const tree = engine(on, { backend: repositoryOf(files, [], [], ['docs/guide.md']) })
  await $.command.run(run('backend'))
  const ui = await $.ui.mount(PANE)

  // Its diff is read, but it is not listed: one row counts it.
  expect(tree.calls.some(call => call.git.endsWith('-- docs/guide.md'))).toBe(true)
  expect(await ui.find({ type: 'Button', key: 'file:backend/docs/guide.md' })).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'secondary:backend' }))?.text).toBe('▸ 1 secondary file (v to show)')
  expect(await ui.find({ type: 'Text', text: /^3 files \(1 secondary file\) · $/ })).toBeDefined()
  expect((await ui.find({ type: 'Button', key: 'keys:secondary' }))?.props.hotkey).toBe('v')

  // The keys walk a.ts and b.ts only.
  await ui.press({ key: 'keys:next-file' })
  expect(await openState(ui)).toEqual(['change:backend/b.ts:0'])
  await ui.press({ key: 'keys:next-file' })
  expect(await openState(ui)).toEqual(['change:backend/b.ts:0'])
  await ui.unmount()
})

test('the secondary key lists them and has the keys walk them; again it hides them and closes the one open', async ($, on) => {
  const files = [changedLines('a.ts', 1), changedLines('docs/guide.md', 1), changedLines('b.ts', 1)]
  engine(on, { backend: repositoryOf(files, [], [], ['docs/guide.md']) })
  await $.command.run(run('backend'))
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'keys:secondary' })
  expect((await ui.find({ type: 'Button', key: 'secondary:backend' }))?.text).toBe('▾ 1 secondary file')
  expect((await ui.find({ type: 'Button', key: 'keys:secondary' }))?.text).toBe('hide secondary')
  // Listed after the reviewed files, walked after them.
  await ui.press({ key: 'keys:next-file' })
  await ui.press({ key: 'keys:next-file' })
  expect(await openState(ui)).toEqual(['change:backend/docs/guide.md:0'])
  expect((await ui.find({ type: 'Button', key: 'file:backend/docs/guide.md' }))?.text).toBe('▾ M docs/guide.md')

  // A press on the counting row hides them again: the one open closes.
  await ui.press({ key: 'secondary:backend' })
  expect(await ui.find({ type: 'Button', key: 'file:backend/docs/guide.md' })).toBeUndefined()
  expect(await openState(ui)).toEqual([])
  await ui.unmount()
})

test('secondary files take nothing of the file limit, and a generated file stays generated', async ($, on) => {
  const reviewed = Array.from({ length: 100 }, (_, i) => ({ name: `f${i}.ts`, lines: 1 }))
  const docs = ['docs/a.md', 'docs/b.md', 'docs/c.md']
  const files = [...reviewed, ...docs.map(name => ({ name, lines: 1 })), { name: 'docs/api.json', lines: 9 }]
  engine(on, { backend: repositoryOf(files, [], ['docs/api.json'], [...docs, 'docs/api.json']) })
  await $.command.run(run('backend'))
  const ui = await $.ui.mount(PANE)

  // All 100 reviewed files and the 3 secondary ones are read: nothing is over the limit.
  expect(await ui.find({ type: 'Text', text: /without a diff \(limit/ })).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'secondary:backend' }))?.text).toBe('▸ 3 secondary files (v to show)')
  expect(await ui.find({ type: 'Text', text: 'docs/api.json' })).toBeDefined()
  await ui.unmount()
})

test('a click on a file opens it, and on the open one closes it', async ($, on) => {
  engine(on, { backend: repositoryOf([changedLines('a.ts', 1), changedLines('b.ts', 1)]) })
  await $.command.run(run('backend'))
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'file:backend/b.ts' })
  expect(await openState(ui)).toEqual(['change:backend/b.ts:0'])
  await ui.press({ key: 'file:backend/b.ts' })
  expect(await openState(ui)).toEqual([])
  expect(await ui.find({ type: 'Text', text: /^─+$/ })).toBeUndefined()
  await ui.unmount()
})

test('a reload keeps the file open', async ($, on) => {
  engine(on, { backend: repositoryOf([changedLines('a.ts', 1), changedLines('b.ts', 1)]) })
  await $.command.run(run('backend'))
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'keys:next-file' })
  await ui.press({ key: 'keys:reload' })
  expect(await openState(ui)).toEqual(['change:backend/b.ts:0'])
  await ui.unmount()
})

test('a repository with no change is left out; with none changed, the pane says which were read', async ($, on) => {
  engine(on, { backend: repository(0), frontend: repository(0) })
  const answer = await $.command.run(run('backend frontend'))
  expect(answer.text).toBe('No uncommitted changes (backend, frontend).')

  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /^backend$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'No changes in backend, frontend.' })).toBeDefined()
  await ui.unmount()
})

test('a file shows its status letter before its path: M changed, N new, D deleted', async ($, on) => {
  const files: FakeFile[] = [changedLines('a.ts', 1), { name: 'b.ts', lines: 1 }, { name: 'c.ts', lines: 1, status: 'D' }]
  engine(on, { backend: repositoryOf(files, ['d.ts']) })
  await $.command.run(run('backend'))
  const ui = await $.ui.mount(PANE)

  const letters = { 'a.ts': ['M', 'warning'], 'b.ts': ['N', 'success'], 'c.ts': ['D', 'error'], 'd.ts': ['N', 'success'] }
  for (const [path, [letter, color]] of Object.entries(letters)) {
    expect((await ui.find({ type: 'Button', key: 'file:backend/' + path }))?.text).toContain(`${letter} ${path}`)
  }
  expect((await ui.findAll({ type: 'Text', text: 'D' })).map(text => text.props.color)).toContain('error')
  expect((await ui.findAll({ type: 'Text', text: 'M' })).map(text => text.props.color)).toContain('warning')
  await ui.unmount()
})

test('the keys sit on one row with the counts: a pair a slash apart, groups a dot apart', async ($, on) => {
  engine(on, { backend: repositoryOf([changedLines('a.ts', 1)]) })
  await $.command.run(run('backend'))
  const ui = await $.ui.mount(PANE)

  expect((await ui.find({ type: 'Button', key: 'keys:previous-change' }))?.text).toBe('prev')
  expect((await ui.find({ type: 'Button', key: 'keys:next-change' }))?.props.hotkey).toBe('m')
  // n/m, j/k and h/l.
  expect((await ui.findAll({ type: 'Text', text: ' / ' })).length).toBe(3)
  // No heading and no hint row: the working trees need no name, the keys say what they do.
  expect(await ui.find({ type: 'Text', text: /Esc/ })).toBeUndefined()
  await ui.unmount()
})

test('h and l step the diff through left only, both sides and right only; a key at its end is left out', async ($, on) => {
  engine(on, { backend: repositoryOf([changedLines('a.ts', 2)]) })
  await $.command.run(run('backend'))
  const ui = await $.ui.mount(PANE)
  const label = async (key: string) => (await ui.find({ type: 'Button', key: 'keys:' + key }))?.text
  const codes = async () => (await ui.findAll({ type: 'Code' })).length

  expect(await label('side-left')).toBe('left only')
  expect((await ui.find({ type: 'Button', key: 'keys:side-left' }))?.props.hotkey).toBe('h')
  expect(await label('side-right')).toBe('right only')
  expect((await ui.find({ type: 'Button', key: 'keys:side-right' }))?.props.hotkey).toBe('l')
  const both = await codes()
  expect(await ui.find({ type: 'Text', text: /^│+$/ })).toBeDefined()

  // One column over the whole width: a line a row, no rule between columns.
  await ui.press({ key: 'keys:side-left' })
  expect(await codes()).toBe(both / 2)
  expect(await ui.find({ type: 'Text', text: /^│+$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'keys:side-left' })).toBeUndefined()
  expect(await label('side-right')).toBe('both sides')
  // The keys still find the changes.
  expect(await openState(ui)).toEqual(['change:backend/a.ts:0', 'change:backend/a.ts:1'])

  await ui.press({ key: 'keys:side-right' })
  expect(await codes()).toBe(both)
  await ui.press({ key: 'keys:side-right' })
  expect(await codes()).toBe(both / 2)
  expect(await label('side-left')).toBe('both sides')
  expect(await ui.find({ type: 'Button', key: 'keys:side-right' })).toBeUndefined()
  await ui.unmount()
})

test('one side alone draws the lines only the other side has as one row a run', async ($, on) => {
  engine(on, { backend: repositoryOf([{ name: 'n.ts', lines: 3 }]) })
  await $.command.run(run('backend'))
  const ui = await $.ui.mount(PANE)

  // A new file: nothing on the left, its three lines on the right.
  await ui.press({ key: 'keys:side-left' })
  expect(await ui.find({ type: 'Text', text: '+ 3 added lines' })).toBeDefined()
  expect(await ui.findAll({ type: 'Code' })).toHaveLength(0)
  expect(await openState(ui)).toEqual(['change:backend/n.ts:0'])

  await ui.press({ key: 'keys:side-right' })
  await ui.press({ key: 'keys:side-right' })
  expect(await ui.find({ type: 'Text', text: /added line/ })).toBeUndefined()
  expect(await ui.findAll({ type: 'Code' })).toHaveLength(3)
  await ui.unmount()
})

test('the rows of the change the keys went to carry a bar, and the open file says which change of how many', async ($, on) => {
  engine(on, { backend: repositoryOf([changedLines('a.ts', 3)]) })
  await $.command.run(run('backend'))
  const ui = await $.ui.mount(PANE)
  const bars = async () => (await ui.findAll({ type: 'Text', text: /^▌+$/ })).length

  // Opened at its top: no change is current yet, the row counts them.
  expect(await bars()).toBe(0)
  expect(await ui.find({ type: 'Text', text: /^3 changes/ })).toBeDefined()

  await ui.press({ key: 'keys:next-change' })
  await ui.press({ key: 'keys:next-change' })
  // Each change of the fake file is one row: one bar, beside the second change.
  expect(await bars()).toBe(1)
  expect(await ui.find({ type: 'Text', text: /^change 2 of 3/ })).toBeDefined()

  // One side alone keeps the bar.
  await ui.press({ key: 'keys:side-right' })
  expect(await bars()).toBe(1)
  await ui.unmount()
})

test('counts take the singular for one', () => {
  expect([0, 1, 2, 22].map(count => countOf(count, ['file', 'files']))).toEqual(['0 files', '1 file', '2 files', '22 files'])
})
