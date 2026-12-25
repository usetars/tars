import { isSvg, pictureType } from '../../electron/utils/picture-type';
import { localFileUrl } from './local-file-url';

/** What the window says in place of an SVG. */
export const SVG_NOT_SHOWN = 'SVG image not shown';

/** The start of a picked file read to know what it is: an SVG may open with a long comment. */
const HEAD_BYTES = 64 * 1024;

export interface ShownPicture {
  /** The address to draw, absent when there is nothing to draw: the alt text stands for it. */
  src?: string;
  svg?: boolean;
}

/**
 * A data: address, drawn from its bytes alone: the address given back is written again here, with the type its bytes
 * prove, so what was checked is what is drawn.
 */
function dataPicture(address: string): ShownPicture {
  const comma = address.indexOf(',');
  if (comma === -1) return {};
  const declared = address.slice(0, comma);
  const svg = /^data:\s*image\/svg/i.test(declared);
  if (svg) return { svg };
  try {
    const text = address.slice(comma + 1).replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    const bytes = /;\s*base64\s*$/i.test(declared) ? atob(text) : text;
    const type = pictureType(bytes);
    return type ? { src: `data:${type};base64,${btoa(bytes)}` } : { svg: isSvg(bytes) };
  } catch {
    // Not the base64 it says it is, or not bytes: nothing to draw.
    return {};
  }
}

/** Whether a document's picture is a file of this machine, which the local API serves (/api/local-file). */
export function isLocalPicture(address: string): boolean {
  return address.startsWith('/') || /^[A-Z]:\\/.test(address);
}

/**
 * What a document's picture draws. A local file is asked of this Tars's own API, which reads its bytes and serves an
 * SVG to no page; with no port known it has no address. Any other address, a page's on the web first, draws nothing.
 */
export function shownPicture(address: string): ShownPicture {
  if (isLocalPicture(address)) return { src: localFileUrl(address) ?? undefined };
  const trimmed = address.trim();
  return /^data:/i.test(trimmed) ? dataPicture(trimmed) : {};
}

/** A picked file as the picture its bytes prove, typed as such; null when it is not one to draw. */
export async function pickedPicture(file: File): Promise<{ picture: Blob | null; svg: boolean }> {
  try {
    const head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
    let bytes = '';
    for (const byte of head) bytes += String.fromCharCode(byte);
    const type = pictureType(bytes);
    return { picture: type ? file.slice(0, file.size, type) : null, svg: isSvg(bytes) };
  } catch {
    // The file went away since it was picked: its tile names it, without its picture.
    return { picture: null, svg: false };
  }
}
