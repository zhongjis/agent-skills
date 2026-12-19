import { usage } from './exec.ts';

// Agent Skills names: lowercase letters, digits and hyphens, so every slash command is typeable after /new.
const skillName = /^[a-z0-9][a-z0-9-]*$/;

/** Extract only the explicit Markdown section, leaving the surrounding prose intact. */
export function splitRequiredSkills(markdown: string): { readonly body: string; readonly skills: readonly string[] | undefined } {
  const body: string[] = [];
  let skills: Set<string> | undefined;
  let active: Set<string> | undefined;
  let fence: string | undefined;
  for (const line of markdown.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      body.push(line);
      if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) fence = undefined;
      continue;
    }
    if (/^#{1,2}[ \t]+/.test(line)) {
      active = undefined;
      if (/^##[ \t]+Required skills[ \t\r]*$/i.test(line)) {
        if (skills) usage('duplicate section: ## Required skills');
        active = skills = new Set();
        continue;
      }
    }
    if (active) {
      const name = line.trim();
      if (!name) continue;
      if (!skillName.test(name)) usage('## Required skills needs one bare skill name per line (lowercase letters, digits and -; start with a letter or digit)');
      active.add(name);
    } else {
      fence = marker?.[1];
      body.push(line);
    }
  }
  return { body: body.join('\n'), skills: skills === undefined ? undefined : [...skills] };
}

/** Launch skills from a bead; a task review recorded before `required_skills` existed keeps its axis-review default. */
export function recordedSkills(metadata: Readonly<Record<string, unknown>>): readonly string[] {
  return requiredSkillsOf(metadata) ?? (typeof metadata['review_task'] === 'string' ? ['axis-review'] : []);
}

/** Beads metadata is untrusted; only validated names can become paths or slash commands. */
export function requiredSkillsOf(metadata: Readonly<Record<string, unknown>>): readonly string[] | undefined {
  const skills = metadata['required_skills'];
  return Array.isArray(skills) && skills.every((name: unknown): name is string => typeof name === 'string' && skillName.test(name))
    ? [...new Set(skills)] : undefined;
}
