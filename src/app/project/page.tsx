import { Suspense } from 'react';
import { ProjectPage } from '@/components/Projects/ProjectPage';

export default function Page() {
  return (
    <Suspense>
      <ProjectPage />
    </Suspense>
  );
}
