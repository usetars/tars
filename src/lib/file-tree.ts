import type { FileNode } from '@/components/AgentWorld/constants';
import { joinPath } from './display-path';

/** The folders and files of a project, from the flat list of its paths: folders first, each by name. */
export function buildFileTree(paths: string[], basePath: string): FileNode[] {
  const root: FileNode[] = [];
  const seen = new Set<string>();

  paths.forEach((relativePath) => {
    const cleanPath = relativePath.replace(/^\.\//, '').replace(/\r/g, '').trim();
    if (!cleanPath) return;

    const parts = cleanPath.split('/').filter(Boolean);
    let current = root;

    parts.forEach((part, index) => {
      const isLast = index === parts.length - 1;
      const pathKey = parts.slice(0, index + 1).join('/');

      if (seen.has(pathKey)) {
        const existing = current.find((n) => n.name === part);
        if (existing && existing.children) {
          current = existing.children;
        }
        return;
      }

      const existing = current.find((n) => n.name === part);

      if (existing) {
        if (existing.children) {
          current = existing.children;
        }
      } else {
        seen.add(pathKey);
        const fullPath = joinPath(basePath, pathKey).replace(/\r/g, '');
        const isFile = isLast;
        const node: FileNode = {
          name: part,
          path: fullPath,
          type: isFile ? 'file' : 'directory',
          children: isFile ? undefined : [],
          isExpanded: false,
        };
        current.push(node);
        if (node.children) {
          current = node.children;
        }
      }
    });
  });

  // Sort: directories first, then files, alphabetically
  const sortNodes = (nodes: FileNode[]): FileNode[] => {
    return nodes
      .sort((a, b) => {
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .map((node) => ({
        ...node,
        children: node.children ? sortNodes(node.children) : undefined,
      }));
  };

  return sortNodes(root);
}
