import { useStore } from './store';

/**
 * Chad saves to the story while the writer is typing in it. For that moment the editor is paused and loses the
 * cursor. Keep the keys pressed meanwhile; the returned function puts the cursor back and types them.
 */
export function holdTyping() {
  const focused = document.activeElement;
  const editor = useStore.getState().activeEditor?.editor;
  if (!editor || editor.isDestroyed || !editor.view.dom.contains(focused)) {
    return () => {
      if (document.activeElement === document.body && focused instanceof HTMLElement && focused.isConnected) focused.focus({ preventScroll: true });
    };
  }
  const { from, to } = editor.state.selection;
  const keys: string[] = [];
  const onKey = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing || document.activeElement !== document.body) return;
    if (e.key.length > 1 && e.key !== 'Enter' && e.key !== 'Backspace') return;
    e.preventDefault();
    keys.push(e.key);
  };
  window.addEventListener('keydown', onKey, true);
  return () => {
    window.removeEventListener('keydown', onKey, true);
    // The writer clicked somewhere else, or opened another page.
    if (editor.isDestroyed || !editor.isEditable || document.activeElement !== document.body) return;
    const end = editor.state.doc.content.size;
    editor.commands.setTextSelection({ from: Math.min(from, end), to: Math.min(to, end) });
    editor.commands.focus(null, { scrollIntoView: false });
    for (const key of keys) {
      if (key.length > 1) editor.commands.keyboardShortcut(key);
      else editor.view.dispatch(editor.state.tr.insertText(key));
    }
  };
}
