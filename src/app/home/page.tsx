'use client';

import { Suspense } from 'react';
import { HomePage } from '@/components/Home/HomePage';

/** Home, one project at a time (5.01 to 5.28 of design/b/shell-home.pen). `?path=`: that project. */
export default function Page() {
  return (
    <Suspense>
      <HomePage />
    </Suspense>
  );
}
