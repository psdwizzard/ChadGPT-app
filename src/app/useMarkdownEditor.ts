// One TipTap editor bound to one Markdown document. Used by the main editor, each section of
// Scrivenings, and the split pane. Handles image paste/drop and image-path rewriting.
import { useEffect, useLayoutEffect, useRef } from 'react';
import { useEditor, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Image from '@tiptap/extension-image';
import Placeholder from '@tiptap/extension-placeholder';
import { Markdown } from '@tiptap/markdown';
import { WikiLinks } from './wikiLinks';
import { CommentMarks } from './comments';
import { api } from './api';
import { pendingSections, standaloneSaves, useStore } from './store';
import { markdownFromDisplay, markdownToDisplay, toDisplaySrc } from './paths';

export const IMAGE_TYPES = /^image\/(png|jpe?g|gif|webp|svg\+xml|avif|bmp)$/;

export async function insertImageFiles(editor: Editor, docPath: string, files: File[], pos?: number) {
  const s = useStore.getState();
  for (const f of files) {
    try {
      const data = new Uint8Array(await f.arrayBuffer());
      const img = await api.importImage(docPath, data, f.name || 'image.png');
      if (img.large) s.toast(`“${f.name}” is ${(img.bytes / 1048576).toFixed(1)} MB. Large images make the project slow to sync; consider resizing.`, 'info');
      if (editor.isDestroyed || !editor.isEditable) return;
      const node = { type: 'image', attrs: { src: toDisplaySrc(docPath, img.link), alt: f.name.replace(/\.[^.]+$/, '') } };
      if (pos != null) editor.chain().focus().insertContentAt(pos, node).run();
      else editor.chain().focus().insertContent(node).run();
    } catch (e) {
      s.toast(`Couldn't add image: ${(e as Error).message}`, 'error');
    }
  }
}

export async function pickImagesInto(editor: Editor | null, docPath: string) {
  const imgs = await api.pickImages(docPath);
  if (editor && !editor.isDestroyed && editor.isEditable) {
    for (const img of imgs) editor.chain().focus().insertContent({ type: 'image', attrs: { src: toDisplaySrc(docPath, img.link) } }).run();
  }
}

type Opts = {
  docPath: string;
  body: string;
  /** Change this to force-reload `body` into the editor (doc switched or restored). */
  version: number;
  onChange: (markdown: string) => void;
  /** Called when the editor loses focus (standalone sections save right away). */
  onBlur?: () => void;
  placeholder?: string;
};

export function useMarkdownEditor({ docPath, body, version, onChange, onBlur, placeholder = 'Start writing…' }: Opts) {
  const pathRef = useRef(docPath);
  pathRef.current = docPath;
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  const blurRef = useRef(onBlur);
  blurRef.current = onBlur;
  const loading = useRef(false);
  const editorRef = useRef<Editor | null>(null);

  const editor = useEditor(
    {
      immediatelyRender: false,
      extensions: [
        StarterKit.configure({ link: { openOnClick: false, autolink: true } }),
        Image.configure({ allowBase64: false }),
        Placeholder.configure({ placeholder }),
        Markdown,
        WikiLinks,
        CommentMarks.configure({ docPath: () => pathRef.current }),
      ],
      editorProps: {
        attributes: { spellcheck: 'true' },
        handlePaste: (_view, event) => {
          const files = [...(event.clipboardData?.files ?? [])].filter((f) => IMAGE_TYPES.test(f.type));
          if (!files.length || !editorRef.current) return false;
          event.preventDefault();
          void insertImageFiles(editorRef.current, pathRef.current, files);
          return true;
        },
        handleDrop: (view, event) => {
          const files = [...(event.dataTransfer?.files ?? [])].filter((f) => IMAGE_TYPES.test(f.type));
          if (!files.length || !editorRef.current) return false;
          event.preventDefault();
          const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
          void insertImageFiles(editorRef.current, pathRef.current, files, pos);
          return true;
        },
      },
      onUpdate: ({ editor, transaction }) => {
        if (loading.current || !transaction.docChanged) return;
        changeRef.current(markdownFromDisplay(pathRef.current, editor.getMarkdown()));
      },
      onBlur: () => blurRef.current?.(),
      onFocus: ({ editor }) => {
        useStore.getState().set({ activeEditor: { editor, docPath: pathRef.current } });
      },
    },
    [],
  );
  editorRef.current = editor;

  const storyLocked = useStore((s) => s.storyLocked);
  useLayoutEffect(() => {
    if (!editor || !storyLocked) return;
    const editable = editor.isEditable;
    editor.setEditable(false, false);
    return () => {
      if (!editor.isDestroyed) editor.setEditable(editable, false);
    };
  }, [editor, storyLocked]);

  useLayoutEffect(() => {
    if (!editor) return;
    loading.current = true;
    editor.commands.setContent(markdownToDisplay(docPath, body), { contentType: 'markdown', emitUpdate: false });
    loading.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, version]);

  useEffect(
    () => () => {
      const a = useStore.getState().activeEditor;
      if (a && a.editor === editorRef.current) useStore.getState().set({ activeEditor: null });
    },
    [],
  );

  return editor;
}

/**
 * A document edited outside the main store (Scrivenings sections, the split pane).
 * Loads it, saves changes after a short pause, and saves immediately on unmount.
 */
export function useStandaloneSave(docPath: string) {
  const pending = useRef<{ body: string } | null>(null);
  const timer = useRef<number | undefined>(undefined);

  const saving = useRef<Promise<void> | null>(null);

  const flush = useRef(async function saveSection(): Promise<void> {
    clearTimeout(timer.current);
    timer.current = undefined;
    if (saving.current) return saving.current;
    const job = (async () => {
      try {
        while (pending.current) {
          const p = pending.current;
          const doc = await api.readDoc(docPath);
          await api.saveDoc({ ...doc, body: p.body });
          useStore.getState().noteWords(doc.body, p.body);
          useStore.getState().set({ contentStamp: useStore.getState().contentStamp + 1 });
          if (pending.current === p) pending.current = null;
        }
        pendingSections.delete(saveSection);
      } catch (e) {
        // Keep the draft registered so a failed save cannot acknowledge a story lock.
        useStore.getState().toast(`Couldn't save: ${(e as Error).message}`, 'error');
      }
    })();
    saving.current = job;
    standaloneSaves.add(job);
    await job;
    standaloneSaves.delete(job);
    saving.current = null;
  }).current;

  useEffect(() => () => { void flush(); }, [flush]);

  return {
    change(body: string) {
      pending.current = { body };
      pendingSections.add(flush);
      clearTimeout(timer.current);
      timer.current = window.setTimeout(() => void flush(), 800);
    },
    flush,
  };
}
