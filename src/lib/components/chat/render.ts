// Turns an assistant reply into blocks of plain text. No HTML, no links, no images, no markdown library.
// The model's text (and anything in it, from a payee name) is only ever text. The only markup is:
// blank line = new paragraph, single line break = <br>, lines starting "- ", "* " or "1. " = list, **bold**.
// Svelte escapes every text node, so nothing here can run code or load a page.

export type Inline = { kind: 'text'; text: string } | { kind: 'bold'; text: string };

export type Block =
  { kind: 'paragraph'; lines: Inline[][] } | { kind: 'list'; ordered: boolean; items: Inline[][] };

const BULLET = /^\s*[-*•]\s+(.*)$/;
const NUMBERED = /^\s*\d{1,3}[.)]\s+(.*)$/;
const BOLD = /\*\*([^*\n]+?)\*\*/g;

/** Splits one line into text and bold pieces. Unclosed ** stays as text. */
export function inlineOf(line: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const match of line.matchAll(BOLD)) {
    const at = match.index ?? 0;
    if (at > last) out.push({ kind: 'text', text: line.slice(last, at) });
    out.push({ kind: 'bold', text: match[1] ?? '' });
    last = at + match[0].length;
  }
  if (last < line.length) out.push({ kind: 'text', text: line.slice(last) });
  return out;
}

export function renderChatText(input: string): Block[] {
  const blocks: Block[] = [];
  let paragraph: Inline[][] | null = null;
  let list: { ordered: boolean; items: Inline[][] } | null = null;

  const endParagraph = () => {
    if (paragraph) blocks.push({ kind: 'paragraph', lines: paragraph });
    paragraph = null;
  };
  const endList = () => {
    if (list) blocks.push({ kind: 'list', ordered: list.ordered, items: list.items });
    list = null;
  };

  for (const raw of input.replace(/\r\n?/g, '\n').split('\n')) {
    const bullet = BULLET.exec(raw);
    const numbered = bullet ? null : NUMBERED.exec(raw);
    if (bullet || numbered) {
      const ordered = numbered !== null;
      const body = (bullet?.[1] ?? numbered?.[1] ?? '').trim();
      endParagraph();
      if (list && list.ordered !== ordered) endList();
      list ??= { ordered, items: [] };
      list.items.push(inlineOf(body));
      continue;
    }
    if (raw.trim() === '') {
      endParagraph();
      endList();
      continue;
    }
    endList();
    paragraph ??= [];
    paragraph.push(inlineOf(raw.trimEnd()));
  }
  endParagraph();
  endList();
  return blocks;
}

/** The text of the blocks, with ** removed. Used by tests and copy buttons. */
export function plainTextOf(blocks: Block[]): string {
  const inline = (pieces: Inline[]) => pieces.map((p) => p.text).join('');
  return blocks
    .map((b) =>
      b.kind === 'paragraph'
        ? b.lines.map(inline).join('\n')
        : b.items.map((i) => inline(i)).join('\n')
    )
    .join('\n\n');
}
