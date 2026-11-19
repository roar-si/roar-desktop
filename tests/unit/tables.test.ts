import { load } from 'cheerio'
import { describe, expect, it } from 'vitest'
import { htmlToMarkdown, htmlToText, tableData, tableToMarkdown, tableToText } from '../../src/main/agent/web/content'

function convert(html: string): string {
  return htmlToMarkdown(html)
}

describe('table extraction', () => {
  it('expands rowspans and colspans into a rectangular grid', () => {
    const markdown = convert(`
      <table>
        <caption>Sales by region</caption>
        <thead>
          <tr><th rowspan="2">Region</th><th colspan="2">Revenue</th><th rowspan="2" style="text-align:right">Total</th></tr>
          <tr><th>Q1</th><th>Q2</th></tr>
        </thead>
        <tbody>
          <tr><td>North</td><td>10</td><td>20</td><td>30</td></tr>
          <tr><td rowspan="2">South</td><td rowspan="2" colspan="2">n/a</td><td>5</td></tr>
          <tr><td>6</td></tr>
          <tr><td>West</td><td>7</td></tr>
        </tbody>
      </table>`)
    expect(markdown).toBe(
      [
        '*Sales by region*',
        '',
        '| Region | Revenue / Q1 | Revenue / Q2 | Total |',
        '| --- | --- | --- | ---: |',
        '| North | 10 | 20 | 30 |',
        '| South | n/a |  | 5 |',
        '|  |  |  | 6 |',
        '| West | 7 |  |  |'
      ].join('\n')
    )
  })

  it('flattens nested tables into readable text inside the parent cell', () => {
    const markdown = convert(`
      <table>
        <tr><th>Name</th><th>Details</th></tr>
        <tr><td>A</td><td><table><tr><td>x</td><td>1</td></tr><tr><td>y</td><td>2</td></tr></table></td></tr>
      </table>`)
    // Turndown escapes the brackets so the flattened text cannot parse as a link.
    expect(markdown).toContain('| A | \\[x · 1 / y · 2\\] |')
  })

  it('pads irregular rows so the Markdown grid stays valid', () => {
    const markdown = convert('<table><tr><th>a</th><th>b</th><th>c</th></tr><tr><td>1</td></tr><tr><td>2</td><td>3</td></tr></table>')
    expect(markdown).toContain('| 1 |  |  |')
    expect(markdown).toContain('| 2 | 3 |  |')
  })

  it('keeps headerless tables with an empty GFM header row', () => {
    const markdown = convert('<table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>')
    expect(markdown).toBe('|  |  |\n| --- | --- |\n| a | b |\n| c | d |')
  })

  it('preserves formatting, links, breaks and escaped pipes in cells', () => {
    const markdown = htmlToMarkdown(
      '<table><tr><th>Item</th><th>Notes</th></tr><tr><td><a href="/x">link</a></td><td>a | b<br>line <code>v()</code></td></tr></table>',
      'https://example.test/base'
    )
    expect(markdown).toContain('| [link](https://example.test/x) | a \\| b<br>line `v()` |')
  })

  it('caps absurd span values instead of allocating huge grids', () => {
    const markdown = convert('<table><tr><th colspan="99999">wide</th></tr><tr><td>x</td></tr></table>')
    expect(markdown.split('\n')[0]?.startsWith('| wide |')).toBe(true)
    expect(markdown.length).toBeLessThan(2000)
  })

  it('returns structured data with spans expanded and alignments reported', () => {
    const $ = load(`
      <table>
        <caption>Prices</caption>
        <tr><th rowspan="2">Item</th><th colspan="2" align="center">Price</th></tr>
        <tr><th>USD</th><th>EUR</th></tr>
        <tr><td rowspan="2">Widget</td><td align="right">5</td><td>4</td></tr>
        <tr><td>6</td><td>5</td></tr>
      </table>`)
    const table = $('table')[0]
    if (!table) throw new Error('missing table')
    expect(tableData($, table)).toEqual({
      caption: 'Prices',
      headers: ['Item', 'Price / USD', 'Price / EUR'],
      rows: [
        ['Widget', '5', '4'],
        ['', '6', '5']
      ],
      // The colspan header cell's alignment applies to both columns it covers.
      align: ['', 'center', 'center']
    })
    expect(tableToText($, table)).toContain('Widget\t5\t4')
    expect(tableToMarkdown($, table)).toContain('| Widget | 5 | 4 |')
  })

  it('renders table cells as tab-separated plain text', () => {
    const text = htmlToText('<table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td><b>2</b></td></tr></table>')
    expect(text).toContain('a\tb')
    expect(text).toContain('1\t2')
  })

  it('handles a table whose only content is a nested table and empty rows', () => {
    const markdown = convert('<table><tr><td></td><td>  </td></tr><tr><td colspan="2"><table><tr><td>inner</td></tr></table></td></tr></table>')
    expect(markdown).toContain('\\[inner\\]')
    expect(markdown).not.toContain('|  |  |  |')
  })

  it('keeps a code block in a cell as inline code with its line structure', () => {
    const markdown = convert(
      '<table><tr><th>Example</th></tr><tr><td><pre><code class="language-ts">const x = a | b\nreturn x</code></pre></td></tr></table>'
    )
    // No fence can survive a pipe-table cell; the code is inline and escaped.
    expect(markdown).not.toContain('```')
    expect(markdown).toContain('| `const x = a \\| b`<br>`return x` |')
  })

  it('keeps a table inside the list item it belongs to', () => {
    const markdown = convert('<ul><li>before<table><tr><td>a</td><td>b</td></tr></table>after</li></ul>')
    // The table lines are indented under the list item instead of breaking out
    // to the left margin.
    expect(markdown).toContain('| a | b |')
    expect(markdown).toMatch(/(^|\n)[ \t]+\| a \| b \|/)
    expect(markdown).toMatch(/(^|\n)[ \t]+\| --- \| --- \|/)
  })

  it('keeps a table inside the blockquote it belongs to', () => {
    const markdown = convert('<blockquote><p>text</p><table><tr><td>a</td><td>b</td></tr></table></blockquote>')
    const lines = markdown.split('\n').filter((line) => line.trim().length > 0)
    expect(lines[0]).toBe('> text')
    for (const line of lines.slice(1)) expect(line.startsWith('> ')).toBe(true)
  })

  it('keeps empty cells when a table becomes plain text', () => {
    const text = htmlToText('<table><tr><td>a</td><td></td><td>c</td></tr><tr><td></td><td>b</td><td></td></tr></table>')
    expect(text).toBe('a\t\tc\n\tb\t')
  })

  it('bounds the whole grid when many spans could still explode it', () => {
    const cells = Array.from({ length: 40 }, (_, index) => `<td colspan="100">c${index}</td>`).join('')
    const markdown = convert(`<table><tr>${cells}</tr></table>`)
    // Beyond the column budget the table degrades to one flattened line
    // instead of allocating a 4,000-column grid.
    expect(markdown).not.toContain('| --- |')
    expect(markdown).toContain('c0 · c1')
    expect(markdown).not.toContain('c39')
    expect(markdown.length).toBeLessThan(10_000)
  })
})
