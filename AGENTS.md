# AGENTS.md

Rules for every agent working in this repository. These are requirements, not suggestions.

## Commit completed work immediately (mandatory)

Every successfully completed and green task — on this branch or on `main` — must be committed immediately upon closure. Do not leave completed work uncommitted.

- "Green" means the checks the task defines all pass: the test suite, typecheck, lint or build as applicable. Verify before committing.
- Commit the moment the work is verified and the task closes. An uncommitted working tree is not a record of finished work; the next session or a hard reset can lose it.
- Never push and never open pull requests unless explicitly asked. Committing is not pushing.
- Work that is not yet green stays out of the completed-work claim: keep it uncommitted or on its own branch, and say plainly that it is unfinished.
