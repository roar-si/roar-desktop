import { describe, expect, it } from 'vitest'
import { findClaims, supportingKinds } from '../../src/main/agent/verify/claims'

const quotes = (text: string): Array<[string, string]> => findClaims(text).map((claim) => [claim.kind, claim.quote])

describe('success claims in a reply', () => {
  it('finds claims about tests, builds, type checks and linting', () => {
    expect(quotes('Done. All tests pass.')).toEqual([['test', 'All tests pass']])
    expect(quotes('The unit tests are now passing and 42 tests passed.')).toEqual([
      ['test', 'The unit tests are now passing'],
      ['test', '42 tests passed']
    ])
    expect(quotes('The build succeeds and it compiles without errors.')).toEqual([
      ['build', 'The build succeeds'],
      ['build', 'it compiles without errors']
    ])
    expect(quotes('Type-check passes; there are no type errors.')).toEqual([
      ['typecheck', 'Type-check passes'],
      ['typecheck', 'no type errors']
    ])
    expect(quotes('ESLint is clean.')).toEqual([['lint', 'ESLint is clean']])
    expect(quotes('Everything works, and the fix is fully tested.')).toEqual([
      ['any', 'Everything works'],
      ['any', 'fully tested']
    ])
    expect(quotes('All checks passed.')).toEqual([['any', 'All checks passed']])
  })

  it('ignores negated, conditional and planned statements', () => {
    expect(quotes('Not all tests pass yet.')).toEqual([])
    expect(quotes("The tests don't pass on Windows.")).toEqual([])
    expect(quotes('Run npm test to make sure all tests pass.')).toEqual([])
    expect(quotes('Once the tests pass, merge it.')).toEqual([])
    expect(quotes('If the build succeeds, deploy.')).toEqual([])
    expect(quotes('I could not verify that the build succeeds.')).toEqual([])
    expect(quotes('The tests should pass now.')).toEqual([])
    expect(quotes('Two tests fail.')).toEqual([])
  })

  it('keeps a claim in its own clause after an unrelated negative one', () => {
    expect(quotes('I fixed the failing test; all tests pass now.')).toEqual([['test', 'all tests pass']])
    expect(quotes('No regressions, and the tests pass.')).toEqual([['test', 'the tests pass']])
  })

  it('ignores quoted output and code', () => {
    expect(quotes('The log said:\n```\nAll tests pass\n```\nbut I have not rerun it.')).toEqual([])
    expect(quotes('It prints `all tests pass` when it works.')).toEqual([])
  })

  it('maps each claim to the kinds of check that can support it', () => {
    expect(supportingKinds('test')).toEqual(['test'])
    expect(supportingKinds('build')).toEqual(['build', 'typecheck'])
    expect(supportingKinds('any')).toContain('probe')
  })
})
