import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { detectProject, quoteArg, shellFamily, type DetectContext } from '../../src/main/agent/verify/detect'
import { ProjectLocator, classifyFile, displayPath, isInside, isTooBroad, needsVerification } from '../../src/main/agent/verify/paths'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'roar-detect-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function files(entries: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(entries)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), content)
  }
}

function context(overrides: Partial<DetectContext> = {}): DetectContext {
  return { platform: 'linux', shell: 'bash', pathValue: '', ...overrides }
}

const commands = (plan: ReturnType<typeof detectProject>): Array<[string, string, string]> => plan.checks.map((check) => [check.name, check.kind, check.command])

describe('file classification', () => {
  it('tells code and configuration from documentation and assets', () => {
    expect(classifyFile('src/app.tsx')).toBe('code')
    expect(classifyFile('main.py')).toBe('code')
    expect(classifyFile('lib.rs')).toBe('code')
    expect(classifyFile('package.json')).toBe('config')
    expect(classifyFile('Makefile')).toBe('config')
    expect(classifyFile('requirements-dev.txt')).toBe('config')
    expect(classifyFile('Dockerfile')).toBe('config')
    expect(classifyFile('README.md')).toBe('doc')
    expect(classifyFile('LICENSE')).toBe('doc')
    expect(classifyFile('notes.txt')).toBe('doc')
    expect(classifyFile('logo.png')).toBe('other')
    expect(needsVerification('code')).toBe(true)
    expect(needsVerification('config')).toBe(true)
    expect(needsVerification('doc')).toBe(false)
  })

  it('compares paths by project, never treating the home folder as a project', () => {
    expect(isInside(join(root, 'a', 'b.ts'), root)).toBe(true)
    expect(isInside(root, root)).toBe(true)
    expect(isInside(join(root, '..', 'elsewhere'), root)).toBe(false)
    expect(displayPath(join(root, 'src', 'a.ts'), root)).toBe('src/a.ts')
    expect(isTooBroad(homedir())).toBe(true)
  })
})

describe('project roots', () => {
  it('finds the nearest manifest, the repository top, or nothing', async () => {
    await files({ 'package.json': '{}', 'packages/api/package.json': '{}', 'packages/api/src/index.ts': '', 'loose/script.py': '' })
    await mkdir(join(root, '.git'))
    const locator = new ProjectLocator()
    expect(locator.locate(join(root, 'packages', 'api', 'src', 'index.ts'))).toEqual({ root: join(root, 'packages', 'api'), gitTop: root })
    expect(locator.locate(join(root, 'loose', 'script.py'))).toEqual({ root, gitTop: root })
    const outside = await mkdtemp(join(tmpdir(), 'roar-noproject-'))
    try {
      expect(new ProjectLocator().locate(join(outside, 'x.ts'))).toBeNull()
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('sees a manifest created after an earlier lookup once cleared', async () => {
    await files({ 'src/a.ts': '' })
    const locator = new ProjectLocator()
    const before = locator.locate(join(root, 'src', 'a.ts'))
    await files({ 'package.json': '{}' })
    expect(locator.locate(join(root, 'src', 'a.ts'))).toEqual(before)
    locator.clear()
    expect(locator.locate(join(root, 'src', 'a.ts'))?.root).toBe(root)
  })
})

describe('Node.js projects', () => {
  it('uses the scripts a project defines, with its package manager', async () => {
    await files({
      'package.json': JSON.stringify({ scripts: { typecheck: 'tsc --noEmit', lint: 'eslint .', build: 'vite build', test: 'vitest run', 'format:check': 'prettier --check .' } }),
      'pnpm-lock.yaml': ''
    })
    const plan = detectProject(root, context())
    expect(commands(plan)).toEqual([
      ['typecheck', 'typecheck', 'pnpm run typecheck'],
      ['lint', 'lint', 'pnpm run lint'],
      ['format', 'format', 'pnpm run format:check'],
      ['build', 'build', 'pnpm run build'],
      ['test', 'test', 'pnpm run test']
    ])
    expect(plan.checks[0]!.why).toContain('the "typecheck" script (tsc --noEmit)')
    expect(plan.ecosystems).toEqual(['Node.js'])
  })

  it('finds a workspace lockfile above the package and honours packageManager', async () => {
    await files({ 'yarn.lock': '', 'packages/a/package.json': JSON.stringify({ scripts: { test: 'jest' } }) })
    expect(commands(detectProject(join(root, 'packages', 'a'), context({ boundary: root })))).toEqual([['test', 'test', 'yarn run test']])
    await files({ 'packages/b/package.json': JSON.stringify({ packageManager: 'bun@1.1.0', scripts: { test: 'bun test' } }) })
    expect(commands(detectProject(join(root, 'packages', 'b'), context({ boundary: root })))).toEqual([['test', 'test', 'bun run test']])
  })

  it('falls back to installed tools when there are no scripts', async () => {
    await files({
      'package.json': JSON.stringify({ devDependencies: { typescript: '5', eslint: '9', vitest: '3' } }),
      'package-lock.json': '{}',
      'tsconfig.json': '{ // comments are allowed\n "compilerOptions": { "strict": true, }, }',
      'eslint.config.js': 'export default []'
    })
    expect(commands(detectProject(root, context()))).toEqual([
      ['typecheck', 'typecheck', 'npx --no tsc --noEmit'],
      ['lint', 'lint', 'npx --no eslint .'],
      ['test', 'test', 'npx --no vitest run']
    ])
  })

  it('skips watch-mode and placeholder scripts and says why', async () => {
    await files({ 'package.json': JSON.stringify({ scripts: { test: 'jest --watch', 'test:unit': 'jest' } }) })
    const plan = detectProject(root, context())
    expect(commands(plan)).toEqual([['test', 'test', 'npm run test:unit']])
    expect(plan.notes.join(' ')).toContain('watch mode')
    await files({ 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) })
    expect(detectProject(root, context()).checks).toEqual([])
  })

  it('does not run plain tsc against a solution-style tsconfig', async () => {
    await files({ 'package.json': JSON.stringify({ devDependencies: { typescript: '5' } }), 'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }' })
    const plan = detectProject(root, context())
    expect(plan.checks).toEqual([])
    expect(plan.notes.join(' ')).toContain('only references other projects')
  })

  it('reports an unreadable package.json instead of guessing', async () => {
    await files({ 'package.json': '{ not json' })
    const plan = detectProject(root, context())
    expect(plan.checks).toEqual([])
    expect(plan.notes[0]).toContain('package.json is not valid JSON')
  })

  it('runs only the tests related to changed files when asked, quoting paths for the shell', async () => {
    await files({ 'package.json': JSON.stringify({ scripts: { test: 'vitest run', lint: 'eslint .' } }), 'src/my file.ts': '', 'src/b.ts': '' })
    const changed = [join(root, 'src', 'my file.ts'), join(root, 'src', 'b.ts'), join(root, 'README.md')]
    const plan = detectProject(root, context({ scope: 'related', changed, shell: 'powershell' }))
    expect(commands(plan)).toEqual([
      ['lint', 'lint', 'npm run lint'],
      ['test (related)', 'test', "npx --no vitest related --run 'src/my file.ts' src/b.ts"]
    ])
    expect(plan.checks[1]!.partial).toBe(true)
  })
})

describe('other ecosystems', () => {
  it('Python: pytest, mypy and ruff from pyproject.toml, inside the virtual environment', async () => {
    await files({
      'pyproject.toml': '[project]\nname = "x"\ndependencies = ["requests"]\n[project.optional-dependencies]\ndev = ["pytest>=8", "ruff"]\n[tool.mypy]\nstrict = true\n',
      '.venv/pyvenv.cfg': 'home = /usr/bin'
    })
    const plan = detectProject(root, context())
    expect(commands(plan)).toEqual([
      ['typecheck', 'typecheck', 'python -m mypy .'],
      ['lint', 'lint', 'python -m ruff check .'],
      ['test', 'test', 'python -m pytest']
    ])
    expect(plan.checks[0]!.pathPrefix).toEqual([join(root, '.venv', 'bin')])
    expect(plan.checks[0]!.env).toEqual({ VIRTUAL_ENV: join(root, '.venv') })
  })

  it('Python: unittest discovery without pytest, and a syntax check of changed files as the last resort', async () => {
    await files({ 'setup.py': '', 'tests/__init__.py': '', 'tests/test_core.py': 'import unittest' })
    expect(commands(detectProject(root, context()))).toEqual([['test', 'test', 'python -m unittest discover -s tests -t .']])
    await rm(join(root, 'tests'), { recursive: true })
    await files({ 'tool.py': 'print(1)' })
    expect(commands(detectProject(root, context({ changed: [join(root, 'tool.py')] })))).toEqual([['syntax', 'build', 'python -m py_compile tool.py']])
  })

  it('Python: reports a broken pyproject.toml', async () => {
    await files({ 'pyproject.toml': '[project\nname = ' })
    expect(detectProject(root, context()).notes.join(' ')).toContain('pyproject.toml could not be parsed')
  })

  it('Rust workspaces, Go modules and Deno tasks', async () => {
    await files({ 'Cargo.toml': '[workspace]\nmembers = ["a"]\n' })
    expect(commands(detectProject(root, context()))).toEqual([
      ['check', 'typecheck', 'cargo check --all-targets --workspace'],
      ['test', 'test', 'cargo test --workspace']
    ])
    await rm(join(root, 'Cargo.toml'))
    await files({ 'go.mod': 'module x\n', 'pkg/a/a.go': 'package a' })
    expect(commands(detectProject(root, context()))).toEqual([
      ['vet', 'lint', 'go vet ./...'],
      ['build', 'build', 'go build ./...'],
      ['test', 'test', 'go test ./...']
    ])
    expect(commands(detectProject(root, context({ scope: 'related', changed: [join(root, 'pkg', 'a', 'a.go')] }))).at(-1)).toEqual(['test (related)', 'test', 'go test ./pkg/a'])
    await rm(join(root, 'go.mod'))
    await files({ 'deno.jsonc': '{\n // tasks\n "tasks": { "test": "deno test -A" }\n}' })
    expect(commands(detectProject(root, context()))).toEqual([
      ['lint', 'lint', 'deno lint'],
      ['test', 'test', 'deno task test']
    ])
  })

  it('.NET solutions with test projects, and Maven and Gradle wrappers per platform', async () => {
    await files({ 'App.sln': '', 'src/App/App.csproj': '<Project/>', 'tests/App.Tests/App.Tests.csproj': '<PackageReference Include="Microsoft.NET.Test.Sdk" />' })
    expect(commands(detectProject(root, context()))).toEqual([
      ['build', 'build', 'dotnet build App.sln --nologo'],
      ['test', 'test', 'dotnet test App.sln --nologo']
    ])
    const java = await mkdtemp(join(tmpdir(), 'roar-java-'))
    try {
      await writeFile(join(java, 'pom.xml'), '<project/>')
      await writeFile(join(java, 'mvnw.cmd'), '')
      expect(commands(detectProject(java, context({ platform: 'win32', shell: 'powershell' })))).toEqual([['test', 'test', '.\\mvnw.cmd -B test']])
      await rm(join(java, 'pom.xml'))
      await writeFile(join(java, 'build.gradle.kts'), '')
      await writeFile(join(java, 'gradlew'), '')
      expect(commands(detectProject(java, context()))).toEqual([['test', 'test', './gradlew test --console=plain']])
    } finally {
      await rm(java, { recursive: true, force: true })
    }
  })

  it('Makefile targets fill in what no other tooling covers', async () => {
    await files({ Makefile: 'build:\n\tcc main.c\nlint:\n\tclang-tidy main.c\ntest: build\n\t./run-tests\nVAR := 1\n' })
    expect(commands(detectProject(root, context()))).toEqual([
      ['lint', 'lint', 'make lint'],
      ['test', 'test', 'make test']
    ])
  })
})

describe('.roar/verify.json', () => {
  it('replaces detection with the project\'s own checks', async () => {
    await files({
      'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
      '.roar/verify.json': JSON.stringify({ checks: [{ name: 'unit', kind: 'test', command: 'npm run test:fast', timeout_ms: 60000, expect: 'passed' }, { name: 'smoke', command: './smoke.sh', cwd: 'scripts' }] })
    })
    const plan = detectProject(root, context())
    expect(plan.checks.map((check) => [check.name, check.kind, check.command, check.cwd, check.source, check.timeoutMs])).toEqual([
      ['unit', 'test', 'npm run test:fast', root, 'project', 60000],
      ['smoke', 'run', './smoke.sh', join(root, 'scripts'), 'project', 300000]
    ])
    expect(plan.checks[0]!.expect).toBe('passed')
  })

  it('extends detection when asked, replacing a detected check of the same name', async () => {
    await files({
      'package.json': JSON.stringify({ scripts: { test: 'vitest run', lint: 'eslint .' } }),
      '.roar/verify.json': JSON.stringify({ extend: true, checks: [{ name: 'test', kind: 'test', command: 'npm run test:ci' }] })
    })
    expect(commands(detectProject(root, context()))).toEqual([
      ['lint', 'lint', 'npm run lint'],
      ['test', 'test', 'npm run test:ci']
    ])
  })

  it('refuses a broken configuration instead of silently running something else', async () => {
    for (const [config, message] of [
      ['{ "checks": [ { "name": "x" } ] }', 'checks.0.command'],
      ['{ "checks": [], "unknown": true }', 'unknown'],
      ['{ "checks": [ { "name": "a", "command": "x" }, { "name": "a", "command": "y" } ] }', 'used twice'],
      ['{ "checks": [ { "name": "a", "command": "x", "expect": "(" } ] }', 'not a valid regular expression'],
      ['{ "checks": [ { "name": "a", "command": "x", "cwd": "../.." } ] }', 'outside the project'],
      ['{ "checks": [ ', 'not valid JSON']
    ] as const) {
      await files({ '.roar/verify.json': config })
      const plan = detectProject(root, context())
      expect(plan.checks).toEqual([])
      expect(plan.configError).toContain(message)
    }
  })
})

describe('shell quoting', () => {
  it('quotes arguments for each shell family', () => {
    expect(shellFamily('pwsh')).toBe('powershell')
    expect(shellFamily('vs-dev-cmd')).toBe('cmd')
    expect(shellFamily('zsh')).toBe('posix')
    expect(quoteArg('src/a.ts', 'posix')).toBe('src/a.ts')
    expect(quoteArg("it's here.ts", 'posix')).toBe(`'it'\\''s here.ts'`)
    expect(quoteArg("it's here.ts", 'powershell')).toBe(`'it''s here.ts'`)
    expect(quoteArg('a b.ts', 'cmd')).toBe('"a b.ts"')
    expect(quoteArg('-rf', 'posix')).toBe(`'-rf'`)
  })
})
