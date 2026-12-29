/** Reads robots.txt as RFC 9309 says: the longest rule that fits decides, and "allow" wins a tie. */

export const ROBOT_NAME = 'ArchiveSuite';

interface Rule {
  readonly allow: boolean;
  readonly path: string;
}

function rulesFor(txt: string, robot: string): Rule[] {
  const groups: Array<{ agents: string[]; rules: Rule[] }> = [];
  let open = false;
  for (const line of txt.slice(0, 512 * 1024).split(/\r\n|\r|\n/)) {
    const m = /^\s*([a-z-]+)\s*:\s*([^#]*)/i.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === 'user-agent') {
      if (!open) groups.push({ agents: [], rules: [] });
      groups[groups.length - 1].agents.push(value.toLowerCase());
      open = true;
    } else if (key === 'allow' || key === 'disallow') {
      open = false;
      if (groups.length && value) groups[groups.length - 1].rules.push({ allow: key === 'allow', path: value });
    }
  }
  const me = robot.toLowerCase();
  const own = groups.filter((g) => g.agents.includes(me));
  return (own.length ? own : groups.filter((g) => g.agents.includes('*'))).flatMap((g) => g.rules);
}

/** Does the rule's path fit? "*" stands for anything, "$" at the end for the end. Without a pattern engine, so no rule can take long. */
function fits(rule: string, path: string): boolean {
  const toEnd = rule.endsWith('$');
  const parts = (toEnd ? rule.slice(0, -1) : rule).split('*');
  if (!path.startsWith(parts[0])) return false;
  let at = parts[0].length;
  for (let i = 1; i < parts.length; i++) {
    if (i === parts.length - 1 && toEnd) return path.length - parts[i].length >= at && path.endsWith(parts[i]);
    const found = path.indexOf(parts[i], at);
    if (found < 0) return false;
    at = found + parts[i].length;
  }
  return !toEnd || at === path.length;
}

const same = (s: string) => {
  try {
    return encodeURI(decodeURI(s));
  } catch {
    return s;
  }
};

export function robotsAllow(txt: string, address: string, robot = ROBOT_NAME): boolean {
  const u = new URL(address);
  const path = same(u.pathname + u.search);
  let best: Rule | undefined;
  for (const r of rulesFor(txt, robot)) {
    if (!fits(same(r.path), path)) continue;
    if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
  }
  return best?.allow ?? true;
}
