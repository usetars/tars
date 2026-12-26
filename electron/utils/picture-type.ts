/**
 * What a picture is, read from its own bytes: never from its name, never from the type it is given.
 * One function for the window (src/lib/shown-picture.ts) and for the files Tars serves it (utils/picture-file.ts).
 * No import here: the window bundles this file.
 *
 * `bytes` is a binary string, one character per byte, as atob and Buffer's 'latin1' give it.
 */
export type PictureType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

/** The kind of picture the first bytes prove, or null: nothing else is shown. */
export function pictureType(bytes: string): PictureType | null {
  if (bytes.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (bytes.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (bytes.startsWith('GIF87a') || bytes.startsWith('GIF89a')) return 'image/gif';
  if (bytes.startsWith('RIFF') && bytes.slice(8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** Whether to say it is an SVG. It only chooses the words: pictureType decides what is shown. */
export function isSvg(bytes: string): boolean {
  // An SVG in UTF-16 has a zero byte beside each letter.
  return pictureType(bytes) === null && /<(?:[\w.-]+:)?svg[\s/>]/i.test(bytes.split('\0').join(''));
}
