// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { plainToMarkdown, splitManuscript, wordHtmlToMarkdown } from '../core/story/import';
import { pastedFile } from '../src/chat/paste';

const words = (text: string) => text.match(/[\p{L}\p{N}]+/gu) ?? [];

it('splits a novel at its chapter headings and never loses a word', () => {
  const text = `The Fog
By A. Writer

Contents
Chapter One
Chapter Two

PART ONE: The Sea

Chapter One

Part one of me wanted to leave.

Chapter 7 was the page she had torn out, and she kept it.

CHAPTER TWO: A Door

In 1984 the door was red.

Epilogue

It stayed shut.`;
  const parts = splitManuscript(text, 'The Fog');
  expect(parts.map((p) => p.title)).toEqual(['Title page', 'Chapter One', 'CHAPTER TWO: A Door', 'Epilogue']);
  expect(parts[1].body).toContain('PART ONE: The Sea');
  expect(parts[1].body).toContain('Part one of me wanted to leave.');
  expect(parts[1].body).toContain('Chapter 7 was the page');
  const rebuilt = words(parts.map((p) => p.front ? p.body : `${p.title} ${p.body}`).join(' '));
  expect(rebuilt.sort()).toEqual(words(text).sort());
});

it('handles numbered, styled and unmarked chapters', () => {
  const numbered = splitManuscript('1\n\nShe ran.\n\n2\n\nIt was 1984.\n\n1984\n\n3\n\nShe stopped.', 'Run');
  expect(numbered.map((p) => p.title)).toEqual(['1', '2', '3']);
  expect(splitManuscript('# My Book\n\n## The Storm\n\nRain.\n\n## The Calm\n\nSun.', 'My Book').map((p) => p.title)).toEqual(['Title page', 'The Storm', 'The Calm']);
  expect(splitManuscript('The kettle was cold and nobody spoke.', 'The Kettle')).toEqual([{ title: 'The Kettle', body: 'The kettle was cold and nobody spoke.' }]);
});

it('keeps paragraphs, dialogue dashes and indents from plain text', () => {
  const long = 'word '.repeat(40).trim();
  expect(plainToMarkdown(`\t${long}.\r\n    ${long}!\r\n- Stop, he said.\r\n***\r\n${long}`))
    .toBe(`${long}.\n\n${long}!\n\n\\- Stop, he said.\n\n***\n\n${long}`);
  const verse = 'The sea is calm\nThe moon is out\n\nThe end is near\nThe lamp is lit';
  expect(plainToMarkdown(verse)).toBe(verse);
});

it('keeps italics and headings from Word and Google Docs', () => {
  expect(wordHtmlToMarkdown('<h1>Chapter 1</h1><p>She said <em>never</em> &amp; left.</p><p>Rain.</p>')).toBe('# Chapter 1\n\nShe said *never* & left.\n\nRain.');
  const docs = '<b style="font-weight:normal"><p><span>She said </span><span style="font-style:italic">never</span><span> again.</span></p><p><span>Rain.</span></p></b>';
  expect(pastedFile('She said never again.\nRain.', docs)).toEqual({ text: 'She said *never* again.\n\nRain.', ext: 'md' });
  // The clipboard's HTML is missing a word, so the plain text wins.
  expect(pastedFile('She said never ever again.', '<p>She said <i>never</i> again.</p>')).toEqual({ text: 'She said never ever again.', ext: 'txt' });
});
