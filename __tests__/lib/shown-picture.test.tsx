import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { isSvg, pictureType } from '../../electron/utils/picture-type';
import { pickedPicture, shownPicture, SVG_NOT_SHOWN } from '../../src/lib/shown-picture';
import { SimpleMarkdown } from '../../src/components/VaultView/components/MarkdownRenderer';
import SearchResults from '../../src/components/VaultView/components/SearchResults';
import type { VaultDocumentElectron } from '../../src/types/electron';

/**
 * The window shows a picture that its own bytes prove to be PNG, JPEG, GIF or WebP, and no other
 * (electron/utils/picture-type.ts, src/lib/shown-picture.ts).
 *
 * How it can fail, written before the code:
 * 1. A PNG, JPEG, GIF or WebP is no longer shown, or is given another's type.
 * 2. A data: address of the SVG type is drawn: in capitals, with parameters, in base64 or not, with spaces before it.
 * 3. An SVG under another type (image/png, none, text) is drawn: in base64, percent-encoded, in UTF-16, after a long
 *    comment, with a prefix (svg:svg).
 * 4. What was checked is not what is drawn: the address given back keeps the type or the bytes it came with.
 * 5. A picture on another machine keeps its address, so it is asked for.
 * 6. An address that is not what it says (bad base64, no comma) throws, and the whole document with it.
 * 7. An SVG gives other words than "SVG image not shown", or its picture beside them.
 * 8. SVG written in a document's text, or in a search result's extract, becomes an element of the page.
 * 9. A file picked for a message is judged by its name or its type: an SVG named .png is drawn, a PNG named .svg is not.
 */

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="orange"/></svg>';
const PNG64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PNG = atob(PNG64);
const JPEG = '\xff\xd8\xff\xe0\x00\x10JFIF';
const GIF = 'GIF89a\x01\x00\x01\x00';
const WEBP = 'RIFF\x24\x00\x00\x00WEBPVP8 ';
const utf16 = (text: string) => '\xff\xfe' + text.split('').map(letter => `${letter}\x00`).join('');

afterEach(() => { vi.unstubAllGlobals(); });

describe('pictureType (1, 3)', () => {
  it('names the four kinds it proves', () => {
    expect([PNG, JPEG, GIF, GIF.replace('89', '87'), WEBP].map(pictureType)).toEqual(['image/png', 'image/jpeg', 'image/gif', 'image/gif', 'image/webp']);
  });
  it('proves nothing else', () => {
    for (const bytes of [SVG, utf16(SVG), '', 'RIFF\x24\x00\x00\x00WAVEfmt ', 'BM', ` ${PNG}`]) expect(pictureType(bytes)).toBeNull();
  });
  it('isSvg finds one however it is written, and never in a proven picture', () => {
    for (const bytes of [SVG, utf16(SVG), `<?xml version="1.0"?><!--${'x'.repeat(5000)}-->${SVG}`, '<svg:svg xmlns:svg="http://www.w3.org/2000/svg"/>', '<SVG>']) {
      expect(isSvg(bytes), bytes.slice(0, 30)).toBe(true);
    }
    for (const bytes of [PNG + SVG, 'a word about svg', '<svgfoo>', '']) expect(isSvg(bytes), bytes.slice(0, 30)).toBe(false);
  });
});

describe('shownPicture', () => {
  it('2. draws nothing of the SVG type, whatever its spelling and whatever its bytes', () => {
    const encoded = encodeURIComponent(SVG);
    for (const address of [
      `data:image/svg+xml;base64,${btoa(SVG)}`,
      `data:image/svg+xml,${encoded}`,
      `DATA:IMAGE/SVG+XML;charset=utf-8,${encoded}`,
      `data:image/svg+xml;charset=utf-8;BASE64,${btoa(SVG)}`,
      `  data:image/svg+xml,${SVG}`,
      `data:image/svg+xml;base64,${PNG64}`,
    ]) expect(shownPicture(address), address.slice(0, 50)).toEqual({ svg: true });
  });
  it('3. draws no SVG under another type', () => {
    for (const address of [
      `data:image/png;base64,${btoa(SVG)}`,
      `data:image/png,${encodeURIComponent(SVG)}`,
      `data:,${SVG}`,
      `data:text/xml;base64,${btoa(utf16(SVG))}`,
      `data:image/jpeg;base64,${btoa(`<!--${'x'.repeat(5000)}-->${SVG}`)}`,
    ]) expect(shownPicture(address), address.slice(0, 50)).toEqual({ svg: true });
  });
  it('1, 4. draws the four kinds, under the type their bytes prove', () => {
    for (const [bytes, type] of [[PNG, 'image/png'], [JPEG, 'image/jpeg'], [GIF, 'image/gif'], [WEBP, 'image/webp']]) {
      const proven = { src: `data:${type};base64,${btoa(bytes)}` };
      expect(shownPicture(`data:${type};base64,${btoa(bytes)}`)).toEqual(proven);
      expect(shownPicture(`data:text/html;base64,${btoa(bytes)}`), 'a type that is not its own').toEqual(proven);
    }
  });
  it('5. gives no address to a picture that is neither in the text nor a file of this machine', () => {
    for (const address of ['https://example.com/a.png', 'http://203.0.113.9/a.svg', 'blob:app://-/x', 'local-file:///x.svg', 'app://-/x.svg', 'a.png']) {
      expect(shownPicture(address), address).toEqual({});
    }
  });
  it('6. says nothing of an address that is not what it says, and does not throw', () => {
    for (const address of ['data:image/png;base64,%%%', 'data:image/png;base64,é', 'data:image/png', 'data:,']) {
      expect(shownPicture(address).src, address).toBeUndefined();
    }
  });
});

describe('a document (5, 7, 8)', () => {
  const draw = (content: string) => renderToStaticMarkup(<SimpleMarkdown content={content} />);
  it('7. an SVG gives its words and no picture, alone on its line or in a sentence', () => {
    for (const content of [`![drawing](data:image/svg+xml;base64,${btoa(SVG)})`, `See ![drawing](data:image/png;base64,${btoa(SVG)}) here.`]) {
      const markup = draw(content);
      expect(markup).toContain(`>${SVG_NOT_SHOWN}<`);
      expect(markup).not.toContain('<img');
    }
    expect(SVG_NOT_SHOWN).toBe('SVG image not shown');
  });
  it('1. a PNG in the text is still drawn', () => {
    expect(draw(`![dot](data:image/png;base64,${PNG64})`)).toContain(`src="data:image/png;base64,${PNG64}"`);
  });
  it('5. a picture of another machine has no address, only its alt text', () => {
    const markup = draw('![chart](https://example.com/chart.png)');
    expect(markup).toContain('alt="chart"');
    expect(markup).not.toContain('example.com');
  });
  it('8. SVG written in the text stays text', () => {
    const markup = draw(`Before ${SVG} after`);
    expect(markup).toContain('&lt;svg');
    expect(markup).not.toMatch(/<(svg|rect)\b/);
  });
  it('8. and in a search result, whose marks alone are elements', () => {
    const found: VaultDocumentElectron = {
      id: 'd1', title: 'A note', content: '', folder_id: null, author: 'qa', agent_id: null, tags: '[]',
      created_at: '2026-12-24T08:00:00.000Z', updated_at: '2026-12-24T08:00:00.000Z', snippet: `a <mark>word</mark> ${SVG} <mark><svg onload=x></mark>`,
    };
    const extract = renderToStaticMarkup(<SearchResults results={[found]} query="word" onSelectDocument={() => {}} />).match(/<p class="[^"]*line-clamp-2[^>]*>(.*?)<\/p>/)?.[1] ?? '';
    expect(extract).toContain('<mark>word</mark>');
    expect(extract).toContain('&lt;svg');
    expect(extract).not.toMatch(/<(?!\/?mark>)/);
  });
});

describe('9. a file picked for a message', () => {
  const binary = (bytes: string) => Uint8Array.from(bytes, letter => letter.charCodeAt(0));
  it('is drawn when its bytes prove it, with their type, whatever its name', async () => {
    const { picture, svg } = await pickedPicture(new File([binary(PNG)], 'dot.svg', { type: 'image/svg+xml' }));
    expect(picture?.type).toBe('image/png');
    expect(picture?.size).toBe(PNG.length);
    expect(svg).toBe(false);
  });
  it('is not when it is an SVG, whatever its name', async () => {
    for (const [name, type] of [['a.svg', 'image/svg+xml'], ['a.png', 'image/png']]) {
      expect(await pickedPicture(new File([SVG], name, { type }))).toEqual({ picture: null, svg: true });
    }
  });
});
