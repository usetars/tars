/** a >= b, for plain x.y.z versions; anything else (a pre-release, nothing) is not. */
export function versionAtLeast(a: string, b: string): boolean {
  const parse = (v: string) => (/^\d+\.\d+\.\d+$/.test(v) ? v.split('.').map(Number) : null);
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return true;
}

/** A known version older than `min`: one that is not known, or a pre-release, is taken for a current one, since Tars updates Claude Code itself (cli-updater.ts). */
export function olderThan(version: string | null | undefined, min: string): boolean {
  return !!version && /^\d+\.\d+\.\d+$/.test(version) && !versionAtLeast(version, min);
}
