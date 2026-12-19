import type { RuntimeConfig } from './types.js';
import { PROJECT_ROOT } from './paths.js';

export function groupDefaults(group: RuntimeConfig['group']) {
  return { ...group, guestRepos: group?.guestRepos === undefined ? [PROJECT_ROOT] : group.guestRepos };
}
