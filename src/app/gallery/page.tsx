import { notFound } from 'next/navigation';
import dynamic from 'next/dynamic';

// A development page (LIBRARY, « a gallery surface »): the shared pieces in every state, held against
// design/b/components.pen. `next build` replaces NODE_ENV, so in the app that ships this is a 404 and the import below
// is not in the bundle at all: e2e/sandbox-build.packed.spec.ts reads the whole export for it.
const Gallery = process.env.NODE_ENV === 'production' ? null : dynamic(() => import('@/components/Gallery'));

export default function GalleryPage() {
  if (!Gallery) notFound();
  return <Gallery />;
}
