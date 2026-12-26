// Turning a pasted or dropped manuscript into chapters. The app does this itself, so not one
// word of the writer's text passes through the model on its way into the book.

export type Part = { title: string; body: string; /** Title page, dedication, contents: not a chapter. */ front?: boolean };

const NUMBER = '(?:\\d{1,3}|[ivxlc]+|(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[- ][a-z]+)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen)';
// "Chapter 4", "PART TWO: The Sea", "Act I The Storm", but not "Part one of me wanted to leave."
const NAMED = new RegExp(`^(?:chapter|part|act|book)\\s+${NUMBER}(?:\\s*[.:\\u2013\\u2014-].{0,80}|\\s+[^\\s].{0,70}[^.,;!?"\\u201d\\s])?$`, 'i');
const SOLO = /^(?:prologue|epilogue|interlude|foreword|preface|afterword)(?:\s*[:\u2013\u2014-].{0,80})?$/i;

const bare = (line: string) => line.trim().replace(/^#{1,6}\s+/, '').replace(/^(\*\*|__|\*|_)(.+)\1$/, '$2').trim();

function headingLines(lines: string[]) {
  const named = lines.flatMap((line, i) => NAMED.test(bare(line)) || SOLO.test(bare(line)) ? [i] : []);
  if (named.some((i) => NAMED.test(bare(lines[i])))) return named;
  // Chapters that are only numbers must count up from 1, so a stray "1984" is never a heading.
  const numbers: number[] = [];
  lines.forEach((line, i) => { if (bare(line).replace(/\.$/, '') === String(numbers.length + 1)) numbers.push(i); });
  if (numbers.length >= 3) return numbers;
  for (let level = 1; level <= 4; level++) {
    const marks = lines.flatMap((line, i) => new RegExp(`^#{${level}}\\s+\\S`).test(line) ? [i] : []);
    if (marks.length >= 2) return marks;
  }
  return named;
}

/** Split at chapter headings. Nothing is dropped: text before the first one becomes its own part. */
export function splitManuscript(text: string, title: string): Part[] {
  const lines = text.split('\n');
  const heads = headingLines(lines);
  if (!heads.length) return [{ title, body: text.trim() }];
  const parts: Part[] = [];
  const front = lines.slice(0, heads[0]).join('\n').trim();
  if (front) parts.push({ title: front.length < 300 ? 'Title page' : 'Front matter', body: front, front: true });
  // A heading with nothing under it ("PART ONE", a table of contents) belongs to what follows.
  let carried = '';
  heads.forEach((at, n) => {
    const body = lines.slice(at + 1, heads[n + 1] ?? lines.length).join('\n').trim();
    if (!body && n < heads.length - 1) {
      carried += `${lines[at].trim()}\n\n`;
      return;
    }
    parts.push({ title: bare(lines[at]).slice(0, 120), body: (carried + body).trim() });
    carried = '';
  });
  return parts;
}

/** Plain text (from Word, a web page or Notepad) as Markdown that shows the same words and paragraphs. */
export function plainToMarkdown(text: string) {
  const lines = text.replace(/\r\n?/g, '\n').replace(/\u0000/g, '').split('\n')
    // Indented first lines would become code blocks, and a line of dialogue opening with "-" a list.
    .map((line) => line.trim().replace(/^([-+])(\s)/, '\\$1$2'));
  const filled = lines.filter(Boolean);
  const breaks = lines.filter((line, i) => !line && lines[i - 1]).length;
  // Word pastes one line per paragraph. Lines of similar length are hard-wrapped or verse: leave those.
  const long = filled.filter((line) => line.length > 100).length;
  const perLine = breaks < filled.length * 0.3 && (long > filled.length * 0.15 || !breaks);
  return lines.join(perLine ? '\n\n' : '\n').replace(/^([-=*_~ ]{3,})$/gm, '\n$1\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** The small, clean HTML that mammoth makes from a Word file. */
export function wordHtmlToMarkdown(html: string) {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', '#39': "'" };
  return html
    .replace(/<img\b[^>]*>/gi, '')
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, inner) => `\n\n${'#'.repeat(Number(level))} ${inner.trim()}\n\n`)
    .replace(/<(strong|b)>(\s*)([\s\S]*?)(\s*)<\/\1>/gi, (_, _tag, a, inner, b) => inner ? `${a}**${inner}**${b}` : a + b)
    .replace(/<(em|i)>(\s*)([\s\S]*?)(\s*)<\/\1>/gi, (_, _tag, a, inner, b) => inner ? `${a}*${inner}*${b}` : a + b)
    .replace(/<br\s*\/?>/gi, '  \n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/(p|ul|ol|table|tr)>/gi, '\n\n')
    .replace(/<\/t[dh]>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|nbsp|#39);/g, (_, name) => entities[name])
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
