// A long paste becomes an attachment. Word, Google Docs and web pages also put HTML on the
// clipboard, which still has the italics and headings that plain text loses.

const BLOCK = /^(P|DIV|H[1-6]|LI|BLOCKQUOTE|TR|SECTION|ARTICLE|UL|OL|TABLE)$/;
const words = (text: string) => (text.match(/[\p{L}\p{N}]+/gu) ?? []).join(' ');

function markdown(node: Node, italic: boolean, bold: boolean): string {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = (node.textContent ?? '').replace(/\s+/g, ' ');
    const inner = text.trim();
    if (!inner || (!italic && !bold)) return text;
    const mark = bold && italic ? '***' : bold ? '**' : '*';
    return text.replace(inner, () => mark + inner + mark);
  }
  if (!(node instanceof HTMLElement) || /^(STYLE|SCRIPT|TITLE|META|LINK)$/.test(node.tagName)) return '';
  const { tagName: tag, style } = node;
  if (tag === 'BR') return '\n\n';
  const heading = /^H([1-6])$/.exec(tag);
  // Google Docs wraps everything in <b style="font-weight:normal">, so the style wins over the tag.
  const i = style.fontStyle ? /italic|oblique/.test(style.fontStyle) : italic || tag === 'EM' || tag === 'I';
  const b = !heading && (style.fontWeight ? /^(bold|[6-9]00)/.test(style.fontWeight) : bold || tag === 'STRONG' || tag === 'B');
  const inner = [...node.childNodes].map((child) => markdown(child, i, b)).join('');
  if (heading) return `\n\n${'#'.repeat(Number(heading[1]))} ${inner.trim()}\n\n`;
  return BLOCK.test(tag) ? `\n\n${inner}\n\n` : inner;
}

export function pastedFile(plain: string, html: string): { text: string; ext: 'md' | 'txt' } {
  if (html) {
    const text = markdown(new DOMParser().parseFromString(html, 'text/html').body, false, false)
      .replace(/(\*{1,3})( ?)\1/g, '$2') // one run of italics split over several spans
      .replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    // Formatting is a bonus. The words are not: if even one differs, keep the plain text.
    if (/[*#]/.test(text) && words(text) === words(plain)) return { text, ext: 'md' };
  }
  return { text: plain, ext: 'txt' };
}
