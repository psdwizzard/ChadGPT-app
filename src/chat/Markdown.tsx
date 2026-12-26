import { memo, type ReactNode } from 'react';
import { marked, type MarkedToken, type Token } from 'marked';
import { api } from '../app/api';
import { report } from './session';

// Render a fixed vocabulary of elements. Never parse HTML or fetch model-supplied images.
function render(tokens: Token[]): ReactNode {
  return tokens.map((item, key) => {
    // The stock lexer has no extensions producing Tokens.Generic.
    const token = item as MarkedToken;
    switch (token.type) {
      case 'space': case 'def': case 'checkbox': return null;
      case 'heading': {
        const H = token.depth === 1 ? 'h2' : token.depth === 2 ? 'h3' : 'h4';
        return <H key={key}>{render(token.tokens)}</H>;
      }
      case 'paragraph': return <p key={key}>{render(token.tokens)}</p>;
      case 'strong': return <strong key={key}>{render(token.tokens)}</strong>;
      case 'em': return <em key={key}>{render(token.tokens)}</em>;
      case 'del': return <del key={key}>{render(token.tokens)}</del>;
      case 'br': return <br key={key} />;
      case 'hr': return <hr key={key} />;
      case 'blockquote': return <blockquote key={key}>{render(token.tokens)}</blockquote>;
      case 'codespan': return <code key={key}>{token.text}</code>;
      case 'code': return <pre key={key}><code>{token.text}</code></pre>;
      case 'link': {
        const content = render(token.tokens);
        if (!/^https:\/\//.test(token.href) || !URL.canParse(token.href)) return content;
        return <a key={key} href={token.href} onClick={(e) => {
          e.preventDefault(); void api.openExternal(token.href).catch(report);
        }}>{content}</a>;
      }
      case 'list': {
        const List = token.ordered ? 'ol' : 'ul';
        return <List key={key} start={token.start || undefined}>{token.items.map((item, i) => <li key={i}>{item.task && <input type="checkbox" checked={!!item.checked} readOnly />}{render(item.tokens)}</li>)}</List>;
      }
      case 'table': return <div className="chat-table" key={key}><table>
        <thead><tr>{token.header.map((cell, i) => <th key={i}>{render(cell.tokens)}</th>)}</tr></thead>
        <tbody>{token.rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{render(cell.tokens)}</td>)}</tr>)}</tbody>
      </table></div>;
      case 'text': return token.tokens ? render(token.tokens) : token.text;
      case 'escape': case 'image': return token.text;
      default: return token.raw;
    }
  });
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return <div className="chat-markdown">{render(marked.lexer(text))}</div>;
});
