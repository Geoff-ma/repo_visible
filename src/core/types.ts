/** Shared, VS Code-free domain types for Repo Workspace. */

export type WarningCode =
  | 'unsafe-include-path'
  | 'unsafe-project-path'
  | 'include-cycle'
  | 'include-missing'
  | 'include-depth-limit'
  | 'include-file-limit'
  | 'file-size-limit'
  | 'xml-too-large'
  | 'xml-forbidden-construct'
  | 'xml-invalid'
  | 'manifest-missing'
  | 'invalid-root'
  | 'invalid-element'
  | 'missing-attribute'
  | 'duplicate-project-path'
  | 'duplicate-project-name'
  | 'duplicate-remote'
  | 'unknown-remote'
  | 'missing-revision'
  | 'remove-not-found'
  | 'extend-not-found'
  | 'unknown-tag'
  | 'unknown-attribute'
  | 'unsupported-feature'
  | 'duplicate-include'
  | 'empty-manifest'
  | 'read-error';

export interface ManifestWarning {
  code: WarningCode | string;
  message: string;
  source?: string;
  detail?: string;
}

export type ProvenanceVia = 'entry' | 'include' | 'local';

export interface ProvenanceEntry {
  /** Document source relative to the workspace root, e.g. `.repo/local_manifests/a.xml`. */
  source: string;
  via: ProvenanceVia;
  /** Include chain as relative source names (entry first, declaring document last). */
  chain: string[];
  seq: number;
}

export type HistoryKind = 'declare' | 'override' | 'extend' | 'duplicate-kept' | 'readd' | 'remove';

export interface ProjectHistoryEntry {
  seq: number;
  kind: HistoryKind;
  source: string;
  message: string;
}

export interface GroupBreakdown {
  /** Groups named explicitly by the project, or inherited from default/remote when absent. */
  declared: string[];
  explicit: boolean;
  fromDefault: string[];
  fromRemote: string[];
  fromExtend: string[];
  /** Always present: `all`, `name:<name>`, `path:<path>`. */
  implicit: string[];
}

export interface RepoProject {
  id: string;
  name: string;
  /** Canonical manifest path using forward slashes, relative to the workspace root. */
  path: string;
  revision: string;
  revisionKind: RevisionKind;
  remoteName: string;
  remoteUrl: string;
  review: string;
  groups: string[];
  groupInfo: GroupBreakdown;
  /** Raw XML attributes (untrusted display data); `name`/`path` identify the project. */
  attributes: Record<string, string>;
  provenance: ProvenanceEntry[];
  history: ProjectHistoryEntry[];
  overridden: boolean;
  extended: boolean;
  /** True when this declaration re-added a path/name removed by remove-project. */
  readded: boolean;
}

export type RevisionKind = 'sha' | 'branch' | 'tag' | 'ref' | 'special' | 'name' | 'empty';

export interface RepoRemote {
  name: string;
  fetch: string;
  review: string;
  revision: string;
  alias: string;
  groups: string[];
  attributes: Record<string, string>;
  source: string;
}

export interface RepoDefaults {
  revision: string;
  remote: string;
  groups: string[];
  attributes: Record<string, string>;
  source: string | null;
  /** True when a default element explicitly carried a groups attribute (even empty). */
  hasGroups: boolean;
}

export interface IncludeEdge {
  from: string;
  name: string;
  to: string | null;
  ok: boolean;
  reason?: string;
  chain: string[];
  depth: number;
}

export interface ManifestDocumentInfo {
  source: string;
  role: 'entry' | 'include' | 'local';
  bytes: number;
  projectCount: number;
}

export interface RemovedProject {
  tombstone: true;
  name: string;
  path: string;
  revision: string;
  remoteName: string;
  remoteUrl: string;
  groups: string[];
  provenance: ProvenanceEntry[];
  history: ProjectHistoryEntry[];
  removedBy: string;
  removedAtSeq: number;
  /** True when a later declaration reused this path. */
  readded: boolean;
}

export type ManifestEventKind =
  | 'project'
  | 'include'
  | 'default'
  | 'remote'
  | 'remove-project'
  | 'extend-project'
  | 'override'
  | 'readd'
  | 'warning';

export interface ManifestEvent {
  seq: number;
  kind: ManifestEventKind;
  source: string;
  /** Display-only, already shortened description; never executed. */
  summary: string;
  target?: string;
  chain?: string[];
}

export interface ManifestModel {
  root: string;
  manifestPath: string;
  manifestDir: string;
  localDir: string;
  projects: RepoProject[];
  removed: RemovedProject[];
  remotes: RepoRemote[];
  defaults: RepoDefaults;
  includes: IncludeEdge[];
  documents: ManifestDocumentInfo[];
  events: ManifestEvent[];
  warnings: ManifestWarning[];
}

export const REVISION_KINDS: readonly RevisionKind[] = ['sha', 'branch', 'tag', 'ref', 'special', 'name', 'empty'];

/** Classify a raw manifest revision without touching the network or resolving refs. */
export function classifyRevision(raw: string): RevisionKind {
  const value = raw.trim();
  if (!value) return 'empty';
  if (/^[0-9a-fA-F]{40}$/.test(value) || /^[0-9a-fA-F]{64}$/.test(value)) return 'sha';
  if (value.startsWith('refs/heads/')) return 'branch';
  if (value.startsWith('refs/tags/')) return 'tag';
  if (value.startsWith('refs/') || value === 'FETCH_HEAD' || value === 'HEAD') return value === 'HEAD' ? 'special' : 'ref';
  return 'name';
}

export function revisionKindLabel(kind: RevisionKind): string {
  switch (kind) {
    case 'sha': return '提交哈希';
    case 'branch': return '分支引用';
    case 'tag': return '标签引用';
    case 'ref': return 'Git 引用';
    case 'special': return '特殊引用';
    case 'name': return '引用名';
    default: return '未指定';
  }
}
