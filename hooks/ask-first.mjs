// Tars's rules, last in the configuration of Kilo (2.1.3). Kilo, a fork of OpenCode, builds an agent's rules from its
// defaults, then `permission`, then the agent's own `permission`, and the last rule that matches decides: Tars's go into
// each agent's own too. A plugin's `config` hook is handed the whole configuration before any agent is built (read in
// kilo 7.9.0, project/bootstrap.ts).

/** A permission's name against a rule's, as they match them: `*` is anything, `?` one character, and on Windows in any case. */
function names(rule, permission) {
  const pattern = rule.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${pattern}$`, 'si').test(permission);
}

const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * The rules of `holder` (the configuration, or one agent of it) for each permission of Tars's, written last. `ask`: what
 * it lets through is asked about, and what it refuses stays refused, since `--auto` answers what is asked. `deny`: refused.
 * An agent that says nothing of a permission keeps its rules as they are: the configuration's hold for it.
 */
function lastWord(holder, rules, isAgent) {
  const own = typeof holder.permission === 'string' ? { '*': holder.permission } : isObject(holder.permission) ? holder.permission : {};
  const next = { ...own };
  for (const [permission, action] of Object.entries(rules)) {
    if (action !== 'ask' && action !== 'deny') continue;
    const said = Object.entries(own).filter(([rule]) => names(rule, permission));
    if (isAgent && said.length === 0) continue;
    const patterns = isAgent ? {} : { '*': 'ask' };
    for (const [, value] of said) {
      for (const [pattern, was] of isObject(value) ? Object.entries(value) : [['*', value]]) {
        delete patterns[pattern];
        patterns[pattern] = was === 'deny' ? 'deny' : 'ask';
      }
    }
    delete next[permission];
    next[permission] = action === 'deny' ? 'deny' : patterns;
  }
  if (Object.keys(next).length > 0) holder.permission = next;
}

/** `rules` as the last word of `config`, changed in place: for every agent, and for each that has rules of its own. */
export function askFirst(config, rules) {
  if (!isObject(config) || !isObject(rules)) return;
  lastWord(config, rules, false);
  for (const agent of Object.values(isObject(config.agent) ? config.agent : {})) {
    if (isObject(agent)) lastWord(agent, rules, true);
  }
}
