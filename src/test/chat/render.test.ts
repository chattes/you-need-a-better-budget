// The Ask screen shows assistant text as plain text only. These strings are the ones that would be
// dangerous as HTML, images or links. None of them may turn into markup.
import { describe, expect, it } from 'vitest';
import { inlineOf, plainTextOf, renderChatText, type Block } from '$lib/components/chat/render';

const HOSTILE = [
  '<img src=x onerror="alert(1)">',
  '![x](http://evil.example/?q=1)',
  '[a](javascript:alert(1))',
  '<script>alert(1)</script>',
  '<a href="http://evil.example">click</a>',
  '[click me](https://example.org/?leak=12.00)'
];

function kinds(blocks: Block[]): string[] {
  const out: string[] = [];
  for (const b of blocks) {
    out.push(b.kind);
    if (b.kind === 'paragraph') b.lines.flat().forEach((p) => out.push(p.kind));
    else b.items.flat().forEach((p) => out.push(p.kind));
  }
  return out;
}

describe('renderChatText: plain text only', () => {
  it.each(HOSTILE)('keeps %s as text, with no link, image or HTML piece', (text) => {
    const blocks = renderChatText(text);
    // Only text or bold pieces come out. There is no link, image or raw HTML kind.
    expect(
      kinds(blocks).every((k) => k === 'paragraph' || k === 'list' || k === 'text' || k === 'bold')
    ).toBe(true);
    expect(plainTextOf(blocks)).toBe(text);
  });

  it('a hostile payee name inside bold stays text', () => {
    const blocks = renderChatText('You paid **<img src=x onerror=alert(1)>** on Friday.');
    expect(blocks).toEqual([
      {
        kind: 'paragraph',
        lines: [
          [
            { kind: 'text', text: 'You paid ' },
            { kind: 'bold', text: '<img src=x onerror=alert(1)>' },
            { kind: 'text', text: ' on Friday.' }
          ]
        ]
      }
    ]);
  });

  it('inline bold is split out; an unclosed ** stays as text', () => {
    expect(inlineOf('**Remaining** is $10.00')).toEqual([
      { kind: 'bold', text: 'Remaining' },
      { kind: 'text', text: ' is $10.00' }
    ]);
    expect(inlineOf('a ** b')).toEqual([{ kind: 'text', text: 'a ** b' }]);
  });

  it('blank line makes a new paragraph; a single line break is kept as a line', () => {
    const blocks = renderChatText('First line\nsecond line\n\nNext paragraph');
    expect(blocks).toHaveLength(2);
    const first = blocks[0];
    expect(first?.kind).toBe('paragraph');
    if (first?.kind === 'paragraph') expect(first.lines).toHaveLength(2);
  });

  it('bullet and numbered lines become lists; a switch between them starts a new list', () => {
    const blocks = renderChatText(
      '- Food: $85.00\n* Dining: $42.00\n\n1. First step\n2. Second step'
    );
    expect(
      blocks.map((b) =>
        b.kind === 'list' ? `${b.kind}:${b.ordered ? 'ol' : 'ul'}:${b.items.length}` : b.kind
      )
    ).toEqual(['list:ul:2', 'list:ol:2']);
  });

  it('a bold list item keeps its bold piece', () => {
    const blocks = renderChatText('- **Groceries**: $85.00');
    expect(blocks[0]).toEqual({
      kind: 'list',
      ordered: false,
      items: [
        [
          { kind: 'bold', text: 'Groceries' },
          { kind: 'text', text: ': $85.00' }
        ]
      ]
    });
  });

  it('Windows line ends are read the same way', () => {
    expect(plainTextOf(renderChatText('one\r\ntwo\r\n\r\nthree'))).toBe('one\ntwo\n\nthree');
  });

  it('empty text gives no blocks', () => {
    expect(renderChatText('')).toEqual([]);
    expect(renderChatText('   \n  ')).toEqual([]);
  });
});
