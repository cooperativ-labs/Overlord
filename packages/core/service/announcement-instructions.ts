import { selectAnnouncementResource } from './announcement-board-selection.js';
import type { ProjectResourceManifestEntry } from './project-resource-manifest.js';

/**
 * The announcement board rule of attach and resume-follow-up instructions
 * (ADR 0139, coo:1478). A board belongs to a linked project resource, so a
 * project without one gets no rule. Each wording names only the actions of its
 * own connection method.
 */
export function announcementBoardInstructions({
  style,
  resources,
  objectiveResourceKey
}: {
  style: 'cli' | 'mcp';
  resources: ProjectResourceManifestEntry[];
  objectiveResourceKey: string | null;
}): string | null {
  if (resources.length === 0) return null;
  const mcp = style === 'mcp';
  const action = (name: string) =>
    mcp
      ? `\`overlord_announcement_${name.replace('-', '_')}\``
      : `\`ovld protocol announcement-${name}\``;
  const list = mcp
    ? `call ${action('list')} early, with \`targetBranch\` set to the intended merge target (it may differ from your checkout branch), then ${action('post')} with`
    : `run \`ovld protocol announcement-list --target-branch <branch>\` early, for the intended merge target (it may differ from your checkout branch). Use ${action('post')} to announce`;
  const ask = mcp ? 'ask it in this conversation' : 'raise it with `ovld protocol ask`';

  return [
    boardResourceLine(
      mcp,
      resources.map(resource => resource.resourceKey),
      objectiveResourceKey
    ),
    '',
    `When your work will change a contract rule or introduce an ADR, ${list} the rule, expected change and applicable version or ADR claims. Claims are optional. Describe expected decisions even when the repository has no ADRs. Follow its version convention. Name the version file (and field when needed) or ADR directory relative to the repository root, and include each ADR’s expected decision. Before finalizing, list again and read relevant threads with ${action('show')}. Use ${action('reply')} for a concrete conflict, question or answer. Use ${action('update')} if the expected change or decision moves.`,
    '',
    `If the target branch shows that another objective’s claim can no longer be used, ${mcp ? 'call' : 'run'} ${action('flag-claim')} with the commit you inspected. A flag with decisive target-commit evidence immediately retires that reservation. If the observation is uncertain, post it with ${action('reply')} instead.`,
    '',
    `Resolve numbering overlaps on the board or at merge. Clarify contradictory decisions in the thread. If the decisions cannot coexist and the contract and mission instructions leave the choice open, raise one blocking question for the user: check the thread for an existing one, and if there is none, ${ask}. Name both objectives, the incompatible decisions and the work that depends on the answer. Reference the question in the thread so peers can reuse it. Pause dependent work and continue independent work.`,
    '',
    'The board is advisory: it never blocks a merge, and replies wake no one, so do not wait for them.'
  ].join('\n');
}

/** Which resource selects the board, in the caller's input vocabulary. */
function boardResourceLine(
  mcp: boolean,
  resourceKeys: string[],
  objectiveResourceKey: string | null
): string {
  const select = (key: string) => (mcp ? `\`resourceKey: "${key}"\`` : `\`--resource-key ${key}\``);
  const selection = selectAnnouncementResource(resourceKeys, objectiveResourceKey);
  if (selection.kind === 'selected') {
    const others = resourceKeys.filter(key => key !== selection.key);
    const board = `Board resource: \`${selection.key}\`, selected automatically.`;
    return others.length === 0
      ? board
      : `${board} For a change in another repository, choose its board with ${select('<key>')} on list and post: ${others.map(key => `\`${key}\``).join(', ')}.`;
  }
  const available = resourceKeys.map(key => `\`${key}\``).join(', ');
  if (selection.kind === 'unknown') {
    return `The objective's board resource \`${selection.key}\` is no longer linked. Choose a board with ${select(resourceKeys.length === 1 ? resourceKeys[0]! : '<key>')} on list and post. Available: ${available}.`;
  }
  return `This project links several boards. Choose one with ${select('<key>')} on list and post: ${available}.`;
}
