// Fork of neteye-platform/cc-split-diff-view 1.2.1 (MIT OR Apache-2.0,
// https://github.com/neteye-platform/cc-split-diff-view): its /diffsplit pane,
// reading several git repositories or one commit, with Czech labels. The
// redrawing of the Edit, Write and Bash results in the transcript is left out.
import type { On } from 'claude-code'

import { SUBDIFF_COMMAND, registerSubdiff } from './subdiff-command.js'
import { SUBDIFFCOMMIT_COMMAND, registerSubdiffCommit } from './subdiffcommit-command.js'

/**
 * Registers `/subdiff`, `/subdiffcommit` and their panes. A mod has one
 * `session.start` hook without a matcher, so both commands are registered here.
 *
 * @param on the engine's registrar
 */
export function register(on: On) {
  on('session.start', async ($, e, next) => {
    await $.command.register(SUBDIFF_COMMAND)
    await $.command.register(SUBDIFFCOMMIT_COMMAND)
    return next(e)
  })
  registerSubdiff(on)
  registerSubdiffCommit(on)
}
