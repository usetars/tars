/**
 * Claude Code's own plugin that reads AGENTS.md, by the names its options go under: 2.1.285 and later read either,
 * 2.1.281 to 2.1.284 the second alone, ignoring the first without a word (its documentation, memory.md).
 */
export const AGENTS_MD_PLUGINS = ['cc-plugin-agents-md@builtin', 'agents-md@builtin'];
