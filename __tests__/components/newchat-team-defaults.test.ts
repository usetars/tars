import { describe, it, expect } from 'vitest';
import { blankMember, branchSlug } from '@/components/NewChatModal/team-defaults';

describe('blankMember', () => {
  it('numbers the new row instead of guessing a role', () => {
    const m = blankMember(2, 'claude');
    expect(m.name).toBe('Member 3');
  });

  // Fails when the row opens on a CLI nobody chose: Claude, on a computer that has Codex alone (BAC-1174).
  it('is an auto agent with no skills on the CLI it is given, so the row deploys as-is', () => {
    const m = blankMember(0, 'codex');
    expect(m.provider).toBe('codex');
    expect(m.permissionMode).toBe('auto');
    expect(m.skills).toEqual([]);
  });
});

describe('branchSlug', () => {
  it('slugifies a role name into a feature branch', () => {
    expect(branchSlug('Frontend Engineer')).toBe('feat/frontend-engineer');
  });

  it('collapses punctuation and repeated separators', () => {
    expect(branchSlug('QA / Audit  Engineer!!')).toBe('feat/qa-audit-engineer');
  });

  it('is blank for a blank name, so it never overwrites a real branch with "feat/"', () => {
    expect(branchSlug('   ')).toBe('');
  });
});
