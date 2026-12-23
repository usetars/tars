/** What the window asks of Linear and is answered. Mirrored in src/types/electron.d.ts: the two change together. */

/**
 * Why Linear did not do it. `error` is for the user: Linear's own words when it gave some. No key is ever in it.
 * - `not-connected`: no key in Tars. `signed-out`: Linear refused the key. `forbidden`: the key may not do this.
 * - `limited`: too many requests; nothing is sent before `retryAt`.
 * - `refused`: Linear said no to what was asked (a move, a field). `not-found`: it is not there, or not for this key.
 * - `unreachable`: no usable answer (no network, a 5xx, too long).
 * - `invalid`: Tars did not send it. `not-saved`: Tars could not write its own file.
 */
export interface LinearProblem {
  success: false;
  code: 'not-connected' | 'signed-out' | 'forbidden' | 'limited' | 'refused' | 'not-found' | 'unreachable' | 'invalid' | 'not-saved';
  error: string;
  /** The HTTP status, when there was an answer. */
  status?: number;
  /** The host asked, when one was. */
  host?: string;
  /** When, ISO. */
  at: string;
  /** With `limited`: when to try again, ISO. */
  retryAt?: string;
  /** After a creation or a comment with no answer: it may have gone through. Pass it back as `retryId`, and it is made once. */
  retryId?: string;
}

export interface LinearStatus {
  connected: boolean;
  /** Connected, and Linear refused the key at the last call: the user must paste another. */
  signedOut: boolean;
  workspace: { id: string; name: string } | null;
  user: { id: string; name: string; email: string | null } | null;
  /** The team of each Tars project that has one. */
  projects: Array<{ projectPath: string; team: { id: string; key: string; name: string } }>;
}

export interface LinearTeam {
  id: string;
  /** The front of its issues' names: ENG. */
  key: string;
  name: string;
  color: string | null;
  /** Its issues, the archived ones left out. */
  issueCount: number | null;
  cyclesEnabled: boolean;
  /** 'notUsed', 'exponential', 'fibonacci', 'linear' or 'tShirt'. */
  estimates: string;
}

export interface LinearState {
  id: string;
  name: string;
  /** 'triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled' or 'duplicate'; another word may come. */
  type: string;
  color: string;
  position: number;
}

export interface LinearLabel { id: string; name: string; color: string }
export interface LinearPerson { id: string; name: string }

export interface LinearCycle {
  id: string;
  number: number;
  name: string | null;
  startsAt: string;
  endsAt: string;
  /** From 0 to 1. */
  progress: number;
  when: 'past' | 'active' | 'next' | 'later';
}

export interface LinearProject {
  id: string;
  name: string;
  color: string;
  /** From 0 to 1, as its milestones'. */
  progress: number;
  /** YYYY-MM-DD. */
  targetDate: string | null;
  lead: LinearPerson | null;
  milestones: Array<{ id: string; name: string; progress: number; targetDate: string | null }>;
}

/** All a board needs besides its issues. */
export interface LinearTeamDetail {
  team: LinearTeam;
  /** In the board's order. */
  states: LinearState[];
  /** The team's and the workspace's; a group of labels is left out, its labels are there. */
  labels: LinearLabel[];
  people: LinearPerson[];
  /** Newest first. */
  cycles: LinearCycle[];
  projects: LinearProject[];
  /** The lists that are not whole: there was more than Tars reads. Usually empty. */
  cut: Array<'states' | 'labels' | 'people' | 'cycles' | 'projects'>;
}

export interface LinearIssue {
  id: string;
  /** ENG-147 */
  identifier: string;
  title: string;
  teamId: string;
  /** Its page in Linear. */
  url: string;
  state: LinearState;
  /** 0 none, 1 urgent, 2 high, 3 medium, 4 low. */
  priority: number;
  estimate: number | null;
  assignee: LinearPerson | null;
  labels: LinearLabel[];
  cycle: { id: string; number: number; name: string | null } | null;
  project: { id: string; name: string } | null;
  milestone: { id: string; name: string } | null;
  /** YYYY-MM-DD. */
  dueDate: string | null;
  createdAt: string;
  updatedAt: string;
  /** Its place in a column, smallest first. */
  sortOrder: number;
}

export interface LinearComment { id: string; at: string; who: string | null; body: string }

/** One line of an issue's activity: what changed, in words Linear's own names fill. */
export interface LinearActivity {
  id: string;
  at: string;
  who: string | null;
  changes: Array<{
    field: 'created' | 'title' | 'description' | 'status' | 'assignee' | 'priority' | 'estimate' | 'cycle' | 'project' | 'milestone' | 'due' | 'labels-added' | 'labels-removed' | 'archived';
    from: string | null;
    to: string | null;
  }>;
}

export interface LinearIssueRef { id: string; identifier: string; title: string; state: LinearState; assignee: LinearPerson | null }

export interface LinearIssueDetail extends LinearIssue {
  /** Markdown. */
  description: string | null;
  branchName: string;
  children: LinearIssueRef[];
  relations: Array<{ kind: 'blocks' | 'blocked-by' | 'related' | 'duplicate-of' | 'duplicated-by'; issue: LinearIssueRef }>;
  /** Oldest first, as the activity. */
  comments: LinearComment[];
  activity: LinearActivity[];
  /** The lists that are not whole. */
  cut: Array<'labels' | 'children' | 'relations' | 'comments' | 'activity'>;
}

/** Each field left out does not filter. */
export interface LinearIssueFilter {
  stateIds?: string[];
  labelIds?: string[];
  priorities?: number[];
  /** null: the issues in none. */
  cycleId?: string | null;
  projectId?: string | null;
  assigneeId?: string | null;
}

/** What can be written on an issue. Left out: unchanged. null: emptied. */
export interface LinearIssueFields {
  title?: string;
  description?: string;
  stateId?: string;
  priority?: number;
  estimate?: number | null;
  assigneeId?: string | null;
  /** The whole list: a label left out is taken off. */
  labelIds?: string[];
  cycleId?: string | null;
  projectId?: string | null;
}

/** An issue an agent works on, kept by Tars: Linear knows nothing of it. An issue has one agent at most. */
export interface LinearLink {
  issueId: string;
  identifier: string;
  agentId: string;
  /** Its name when it was linked, for an agent that is gone. */
  agentName: string;
  at: string;
}
