import { z } from 'zod'
import type { ToolDefinition } from '../../providers/types'
import { bool, int, object, str, strings } from '../toolSchema'

/** The verify tool: run checks that establish whether work is correct, and record the results as evidence. */

const commandSchema = z.object({
  name: z.string().trim().min(1).max(100),
  command: z.string().min(1).max(20_000),
  shell: z.string().min(1).max(64).optional(),
  cwd: z.string().min(1).max(4096).optional(),
  kind: z.enum(['test', 'build', 'typecheck', 'lint', 'run']).optional(),
  expect: z
    .string()
    .min(1)
    .max(2_000)
    .refine((value) => {
      try {
        new RegExp(value)
        return true
      } catch {
        return false
      }
    }, 'expect must be a valid JavaScript regular expression')
    .optional(),
  timeout_ms: z.number().int().min(1).optional()
})

const probeSchema = z.object({
  url: z.string().refine((value) => {
    try {
      return ['http:', 'https:', 'file:'].includes(new URL(value).protocol)
    } catch {
      return false
    }
  }, 'url must be an http(s) or file URL'),
  name: z.string().trim().min(1).max(100).optional(),
  status: z.number().int().min(100).max(599).optional(),
  contains: z.string().min(1).max(2_000).optional(),
  wait_ms: z.number().int().min(0).max(600_000).optional(),
  browser: z.boolean().optional(),
  selector: z.string().min(1).max(1_000).optional(),
  allow_console_errors: z.boolean().optional()
})

export const verifyInputs = {
  verify: z.object({
    path: z.string().min(1).optional(),
    checks: z.array(z.string().min(1).max(200)).max(50).optional(),
    scope: z.enum(['full', 'related']).optional(),
    commands: z.array(commandSchema).max(20).optional(),
    probes: z.array(probeSchema).max(20).optional(),
    criteria: z.array(z.object({ text: z.string().min(1).max(1_000), checks: z.array(z.string().min(1).max(200)).max(20) })).max(50).optional(),
    plan_only: z.boolean().optional(),
    timeout_ms: z.number().int().min(1).optional()
  })
} as const
export type VerifyInput = z.infer<typeof verifyInputs.verify>

export function verifyDefinition(): ToolDefinition {
  return {
    name: 'verify',
    description: [
      "Run checks that establish whether work is correct, and record the results as evidence: the project's type-check, lint, build and test commands (found in package.json scripts, deno.json, pyproject.toml and Python tool configs, Cargo.toml, go.mod, .NET solutions and projects, Maven and Gradle builds, Makefiles, or listed in .roar/verify.json), commands you define, and probes of a running app over HTTP or in a hidden browser window.",
      'Without arguments it verifies the projects changed in this reply (or the working directory\'s project) in their current state. Each result has the exit status, test counts, file:line diagnostics, failing tests and the full log; results are tied to the exact state of the project, so any later change makes them stale.',
      'A run before changing anything records a baseline, so later failures are reported as new or as already there. plan_only shows what would run and why.'
    ].join(' '),
    parameters: object(
      {
        path: str('Project folder (or a file in it) to verify. Default: the projects changed in this reply, else the working directory\'s project.'),
        checks: strings('Only run these planned checks, by name or kind ("typecheck", "lint", "format", "build", "test"). An empty list runs none of them, only commands and probes.'),
        scope: { type: 'string', enum: ['full', 'related'], description: '"full" (default) runs whole test suites. "related" runs only the tests related to the changed files where the runner can tell (vitest, jest, pytest, go test): faster, and recorded as partial evidence.' },
        commands: {
          type: 'array',
          description: 'Checks of your own. Each is a command whose exit code decides pass or fail: run the program on sample input, call a CLI and match its output, run one test file.',
          items: object(
            {
              name: str('Short name for the check.'),
              command: str("The command, in the shell's syntax."),
              shell: str('Shell to run it in (same ids as run_command). Default: the default shell.'),
              cwd: str('Folder to run it in, relative to the project. Default: the working directory.'),
              kind: { type: 'string', enum: ['test', 'build', 'typecheck', 'lint', 'run'], description: 'What the check establishes. Default "run".' },
              expect: str('A regular expression the output must also match for the check to pass.'),
              timeout_ms: int('Time limit for this command.')
            },
            ['name', 'command']
          )
        },
        probes: {
          type: 'array',
          description: 'Requests to a running app (start servers with run_command background: true first).',
          items: object(
            {
              url: str('http(s) or file URL.'),
              name: str('Short name for the probe.'),
              status: int('Expected HTTP status. Default: any status below 400.'),
              contains: str('Text the response (or the rendered page) must contain.'),
              wait_ms: int('Keep retrying until the probe passes or this much time has passed, for a server that is still starting. Default 0.'),
              browser: bool('Load the page in a hidden browser window: the page must load without console errors, and a screenshot is saved.'),
              selector: str('Browser only: a CSS selector that must appear on the page.'),
              allow_console_errors: bool('Browser only: console errors are reported but do not fail the probe.')
            },
            ['url']
          )
        },
        criteria: {
          type: 'array',
          description: "The task's requirements, each linked to the checks (by name or kind) that establish it. Each is reported verified, failed or unverified.",
          items: object({ text: str('The requirement.'), checks: strings('Names or kinds of the checks that establish it.') }, ['text', 'checks'])
        },
        plan_only: bool('List the checks that would run, with their commands and why each was chosen, without running them.'),
        timeout_ms: int('Time limit per check. Defaults: 5 minutes for type-check, lint and format, 10 for builds, 15 for tests.')
      },
      []
    )
  }
}
