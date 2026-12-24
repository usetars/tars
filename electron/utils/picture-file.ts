import * as fs from 'fs';
import { isSvg, pictureType } from './picture-type';

const HEAD_BYTES = 64 * 1024;

/** The first bytes of a file, one character per byte. */
export function fileHead(file: string): string {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(HEAD_BYTES);
    return head.toString('latin1', 0, fs.readSync(fd, head, 0, HEAD_BYTES, 0));
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The type a file is served with: a picture's own, whatever its name says. An SVG, by its name or by its bytes under
 * a picture's name, is served as a plain download, which no page draws. Any other file keeps the type of its name.
 */
export function servedType(head: string, typeOfName: string): string {
  const picture = pictureType(head);
  if (picture) return picture;
  const svg = typeOfName === 'image/svg+xml' || (typeOfName.startsWith('image/') && isSvg(head));
  return svg ? 'application/octet-stream' : typeOfName;
}
