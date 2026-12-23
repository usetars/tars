import { host } from '../host/host';
import {
  listProjectMemories,
  readMemoryFileContent,
  writeMemoryFileContent,
  createMemoryFile,
  deleteMemoryFile,
} from '../services/memory-service';

export function registerMemoryHandlers(): void {
  host().handle('memory:list-projects', async (_event, extraProjectPaths?: string[]) => {
    try {
      const projects = await listProjectMemories(Array.isArray(extraProjectPaths) ? extraProjectPaths : []);
      return { projects, error: null };
    } catch (err) {
      return { projects: [], error: err instanceof Error ? err.message : 'Failed to list memory projects' };
    }
  });

  host().handle('memory:read-file', async (_event, filePath: string) => {
    return readMemoryFileContent(filePath);
  });

  host().handle('memory:write-file', async (_event, filePath: string, content: string) => {
    return writeMemoryFileContent(filePath, content);
  });

  host().handle('memory:create-file', async (_event, memoryDir: string, fileName: string, content: string) => {
    return createMemoryFile(memoryDir, fileName, content);
  });

  host().handle('memory:delete-file', async (_event, filePath: string) => {
    return deleteMemoryFile(filePath);
  });
}
