/**
 * Read-only static analysis of Google `repo` XML manifests.
 *
 * Supported subset (documented in README): project/include/remove-project/
 * extend-project/remote/default with deterministic ordering and inheritance.
 * No network access, no git calls, no XML external entities.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import {
  GroupBreakdown,
  HistoryKind,
  IncludeEdge,
  ManifestDocumentInfo,
  ManifestEvent,
  ManifestEventKind,
  ManifestModel,
  ManifestWarning,
  ProjectHistoryEntry,
  ProvenanceEntry,
  ProvenanceVia,
  RemovedProject,
  RepoDefaults,
  RepoProject,
  RepoRemote,
  classifyRevision,
} from './types';
import { normalizeIncludePath, resolveProjectPath } from './paths';

export const MANIFEST_LIMITS = {
  maxIncludeDepth: 16,
  maxFiles: 250,
  maxDocumentBytes: 1024 * 1024,
} as const;

export interface ManifestLimits {
  maxIncludeDepth?: number;
  maxFiles?: number;
  maxDocumentBytes?: number;
}

export interface ManifestFs {
  /** Returns file text, or null when the file does not exist. May throw on I/O errors. */
  read(source: string): string | null;
  /** Repo-relative sources of top-level local manifests, deterministically sorted. */
  listLocal(): string[];
}

class VirtualManifestFs implements ManifestFs {
  private readonly files: Map<string, string>;
  private readonly locals: string[];
  constructor(entryXml: string, files: Record<string, string>, locals: string[]) {
    this.files = new Map(Object.entries(files));
    this.files.set('.repo/manifest.xml', entryXml);
    this.locals = [...locals].sort();
  }
  read(source: string): string | null {
    return this.files.has(source) ? this.files.get(source)! : null;
  }
  listLocal(): string[] {
    return this.locals.filter((s) => this.files.has(s));
  }
}

const ENTRY = '.repo/manifest.xml';
const MANIFEST_DIR = '.repo/manifests';
const LOCAL_DIR = '.repo/local_manifests';

/** Build a model from in-memory XML strings. Handy for tests and previews. */
export function buildManifestFromDocuments(input: {
  root?: string;
  entryXml: string;
  files?: Record<string, string>;
  locals?: string[];
  limits?: ManifestLimits;
}): ManifestModel {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.files ?? {})) normalized[key.replace(/\\/g, '/')] = value;
  const locals = (input.locals ?? []).map((s) => s.replace(/\\/g, '/'));
  return buildManifestModel(input.entryXml, new VirtualManifestFs(input.entryXml, normalized, locals), {
    root: input.root ?? 'C:/repo-workspace',
    limits: input.limits,
  });
}

function isRealPathInside(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return true;
}

class DiskManifestFs implements ManifestFs {
  private readonly realRoot: string;
  constructor(private readonly root: string) {
    let resolved = root;
    try { resolved = fs.realpathSync(root); } catch { /* root may not exist; read() will report ENOENT */ }
    this.realRoot = resolved;
  }
  private abs(source: string): string {
    return path.join(this.root, ...source.split('/'));
  }
  read(source: string): string | null {
    const target = this.abs(source);
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw err;
    }
    // Defend against symlinks/junctions inside .repo that point outside the workspace root.
    // A normal repo `.repo/manifest.xml -> manifests/<file>` symlink stays inside and is allowed.
    if (!isRealPathInside(this.realRoot, realTarget)) {
      throw new Error(`拒绝读取指向工作区之外的链接：${source}`);
    }
    return fs.readFileSync(realTarget, 'utf8');
  }
  listLocal(): string[] {
    const dir = this.abs(LOCAL_DIR);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((e) => (e.isFile() || e.isSymbolicLink()) && e.name.toLowerCase().endsWith('.xml'))
      .map((e) => e.name)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((name) => `${LOCAL_DIR}/${name}`);
  }
}

/**
 * Read `.repo/manifest.xml` and its declared local manifests from disk.
 * Never reads include targets outside the declared manifest roots (lexically),
 * and rejects symlinks/junctions whose real target lies outside the workspace root.
 */
export function loadManifestFromDisk(rootInput: string, limits?: ManifestLimits): ManifestModel {
  const root = path.resolve(rootInput);
  const provider = new DiskManifestFs(root);
  let entryXml = '';
  try {
    const read = provider.read(ENTRY);
    if (read === null) {
      const model = emptyModel(root);
      model.warnings.push({ code: 'manifest-missing', message: '未找到 .repo/manifest.xml，无法构建项目清单', source: ENTRY });
      return model;
    }
    entryXml = read;
  } catch (err) {
    const model = emptyModel(root);
    model.warnings.push({ code: 'read-error', message: `读取 .repo/manifest.xml 失败：${errorMessage(err)}`, source: ENTRY });
    return model;
  }
  return buildManifestModel(entryXml, provider, { root, limits });
}

// ---------------------------------------------------------------------------
// XML parsing with explicit DTD/entity rejection
// ---------------------------------------------------------------------------

/**
 * Detect DOCTYPE/ENTITY declarations outside comments and CDATA. We reject the
 * whole document instead of relying on parser entity-expansion behaviour, which
 * also blocks XXE and billion-laughs payloads.
 */
export function containsForbiddenXmlConstruct(xml: string): boolean {
  let i = 0;
  const lower = xml.toLowerCase();
  while (i < xml.length) {
    if (xml.startsWith('<!--', i)) {
      const end = xml.indexOf('-->', i + 4);
      i = end < 0 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', i)) {
      const end = xml.indexOf(']]>', i + 9);
      i = end < 0 ? xml.length : end + 3;
      continue;
    }
    if (xml[i] === '<' && xml[i + 1] === '!') {
      const rest = lower.slice(i + 2, i + 12);
      if (rest.startsWith('doctype') || rest.startsWith('entity')) return true;
      // Any other markup declaration besides CDATA is suspicious.
      if (!lower.startsWith('<![cdata[', i)) {
        const m = rest.match(/^[a-z]+/);
        if (m && (m[0] === 'doctype' || m[0] === 'entity')) return true;
      }
    }
    i++;
  }
  return false;
}

interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  children: XmlElement[];
}

const xmlParser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  parseAttributeValue: false,
  parseTagValue: false,
  trimValues: true,
  commentPropName: '#comment',
  processEntities: true,
  allowBooleanAttributes: false,
  ignoreDeclaration: false,
  ignorePiTags: false,
});

type OrderedNode = Record<string, unknown>;

function toXmlElement(raw: unknown): XmlElement | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as OrderedNode;
  const keys = Object.keys(obj).filter((k) => k !== ':@');
  if (keys.length !== 1) return null;
  const name = keys[0]!;
  if (name.startsWith('#') || name.startsWith('?') || name.startsWith('!')) return null;
  const attrRaw = obj[':@'];
  const attrs: Record<string, string> = {};
  if (attrRaw && typeof attrRaw === 'object') {
    for (const [k, v] of Object.entries(attrRaw as Record<string, unknown>)) {
      if (v === null || v === undefined) continue;
      attrs[k] = typeof v === 'string' ? v : String(v);
    }
  }
  const children: XmlElement[] = [];
  const kids = obj[name];
  if (Array.isArray(kids)) {
    for (const kid of kids) {
      const el = toXmlElement(kid);
      if (el) children.push(el);
    }
  }
  return { name, attrs, children };
}

function parseXmlRoot(xml: string, source: string, warn: (code: string, message: string, detail?: string) => void): XmlElement | null {
  if (containsForbiddenXmlConstruct(xml)) {
    warn('xml-forbidden-construct', '清单包含 DOCTYPE / ENTITY 声明，已拒绝解析以阻止外部实体或实体扩展攻击', source);
    return null;
  }
  const validation = XMLValidator.validate(xml);
  if (validation !== true) {
    const e = validation.err;
    warn('xml-invalid', `XML 格式错误：${e.msg}${e.line !== undefined ? `（第 ${e.line} 行，第 ${e.col} 列）` : ''}`, source);
    return null;
  }
  let parsed: unknown;
  try {
    parsed = xmlParser.parse(xml);
  } catch (err) {
    warn('xml-invalid', `XML 解析失败：${errorMessage(err)}`, source);
    return null;
  }
  if (!Array.isArray(parsed)) {
    warn('xml-invalid', 'XML 文档没有根元素', source);
    return null;
  }
  let root: XmlElement | null = null;
  for (const node of parsed) {
    const el = toXmlElement(node);
    if (el) {
      if (root) {
        warn('invalid-root', 'XML 存在多个根元素，已忽略多余内容', source);
        break;
      }
      root = el;
    }
  }
  if (!root) warn('invalid-root', 'XML 文档没有根元素', source);
  return root;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

export function splitGroups(value: string | undefined | null): string[] {
  if (!value) return [];
  return value.split(/[\s,]+/).filter((t) => t.length > 0);
}

function isBuiltinGroupToken(token: string): boolean {
  return token === 'all' || token === 'default' || token.startsWith('name:') || token.startsWith('path:');
}

/** Left-to-right group expression evaluation: `group` adds, `-group` removes earlier explicit additions. */
export function expandGroupTokens(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of tokens) {
    if (!raw) continue;
    if (raw.startsWith('-')) {
      const name = raw.slice(1);
      if (!name || isBuiltinGroupToken(name)) continue;
      const idx = out.indexOf(name);
      if (idx >= 0) out.splice(idx, 1);
      continue;
    }
    if (isBuiltinGroupToken(raw)) continue;
    if (!out.includes(raw)) out.push(raw);
  }
  return out;
}

function computeGroups(name: string, relPath: string, declared: string[], breakdown: Omit<GroupBreakdown, 'declared' | 'implicit' | 'groups'>): { groups: string[]; info: GroupBreakdown } {
  const notdefault = declared.includes('notdefault');
  const implicit = ['all', `name:${name}`, `path:${relPath}`];
  if (!notdefault) implicit.push('default');
  const groups: string[] = [];
  for (const g of [...implicit, ...declared]) if (!groups.includes(g)) groups.push(g);
  return { groups, info: { ...breakdown, declared, implicit } };
}

// ---------------------------------------------------------------------------
// Model builder
// ---------------------------------------------------------------------------

interface GroupState {
  ownGroups: boolean;
  ownTokens: string[];
  /** True when groups were inherited from a default element that explicitly had a groups attribute. */
  useDefaultGroups: boolean;
  fromDefault: string[];
  fromRemote: string[];
  extendTokens: string[];
}

interface WorkProject extends RepoProject {
  groupState: GroupState;
}

const KNOWN_UNSUPPORTED_TAGS = new Set(['notice', 'repo-hooks', 'superproject', 'contactinfo', 'description', 'annotation', 'copyfile', 'linkfile']);

function emptyModel(root: string): ManifestModel {
  return {
    root,
    manifestPath: ENTRY,
    manifestDir: MANIFEST_DIR,
    localDir: LOCAL_DIR,
    projects: [],
    removed: [],
    remotes: [],
    defaults: { revision: '', remote: '', groups: [], attributes: {}, source: null, hasGroups: false },
    includes: [],
    documents: [],
    events: [],
    warnings: [],
  };
}

function cleanXml(xml: string): string {
  return xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
}

function buildManifestModel(entryXmlRaw: string, provider: ManifestFs, options: { root: string; limits?: ManifestLimits }): ManifestModel {
  const root = options.root;
  const limits = { ...MANIFEST_LIMITS, ...(options.limits ?? {}) };
  const model = emptyModel(root);
  const warnings = model.warnings;
  const warn = (code: string, message: string, source?: string, detail?: string): void => {
    warnings.push({ code, message, ...(source ? { source } : {}), ...(detail ? { detail } : {}) });
  };

  let seq = 0;
  const nextSeq = (): number => ++seq;
  const active: WorkProject[] = [];
  const tombstones: RemovedProject[] = [];
  const visited = new Set<string>();
  const stack: string[] = [];
  const remoteIndex = new Map<string, number>();

  const emit = (kind: ManifestEventKind, source: string, summary: string, extra?: { target?: string; chain?: string[] }): number => {
    const s = nextSeq();
    model.events.push({ seq: s, kind, source, summary, ...(extra?.target ? { target: extra.target } : {}), ...(extra?.chain ? { chain: extra.chain } : {}) });
    return s;
  };

  // -- project operations --------------------------------------------------

  const makeProject = (name: string, rawPath: string, attrs: Record<string, string>, source: string, seqValue: number, via: ProvenanceVia, chain: string[]): WorkProject | null => {
    const contained = resolveProjectPath(root, rawPath);
    if (!contained.ok) {
      warn('unsafe-project-path', `项目 ${name} 的路径 "${rawPath}" 被拒绝：${contained.reason}`, source);
      return null;
    }
    const rel = contained.rel;
    const remoteName = attrs.remote ?? model.defaults.remote ?? '';
    const remote = model.remotes.find((r) => r.name === remoteName);
    if (remoteName && !remote) warn('unknown-remote', `项目 ${name} 引用了未声明的 remote "${remoteName}"`, source);
    const revision = attrs.revision ?? model.defaults.revision ?? remote?.revision ?? '';
    if (!revision) warn('missing-revision', `项目 ${name} 没有显式 revision，且 default / remote 未提供默认值`, source);

    const groupState: GroupState = { ownGroups: false, ownTokens: [], useDefaultGroups: false, fromDefault: [], fromRemote: [], extendTokens: [] };
    let baseTokens: string[] = [];
    if (Object.prototype.hasOwnProperty.call(attrs, 'groups')) {
      groupState.ownGroups = true;
      groupState.ownTokens = splitGroups(attrs.groups);
      baseTokens = groupState.ownTokens;
    } else if (model.defaults.hasGroups) {
      groupState.fromDefault = [...model.defaults.groups];
      groupState.useDefaultGroups = true;
      baseTokens = groupState.fromDefault;
    } else if (remote && remote.groups.length > 0) {
      groupState.fromRemote = [...remote.groups];
      baseTokens = groupState.fromRemote;
    }
    const declared = expandGroupTokens(baseTokens);
    const computed = computeGroups(name, rel, declared, {
      explicit: groupState.ownGroups || groupState.extendTokens.length > 0,
      fromDefault: [...groupState.fromDefault],
      fromRemote: [...groupState.fromRemote],
      fromExtend: [],
    });
    const prov: ProvenanceEntry = { source, via, chain: [...chain], seq: seqValue };
    return {
      id: `p:${rel}`,
      name,
      path: rel,
      revision,
      revisionKind: classifyRevision(revision),
      remoteName,
      remoteUrl: remote?.fetch ?? '',
      review: remote?.review ?? '',
      groups: computed.groups,
      groupInfo: computed.info,
      attributes: { ...attrs },
      provenance: [prov],
      history: [{ seq: seqValue, kind: 'declare', source, message: `在 ${source} 中声明` }],
      overridden: false,
      extended: false,
      readded: false,
      groupState,
    };
  };

  const stripWork = (p: WorkProject): RepoProject => {
    const { groupState: _ignored, ...rest } = p;
    return rest;
  };

  const recomputeGroups = (p: WorkProject): void => {
    const gs = p.groupState;
    const base = gs.ownGroups ? gs.ownTokens : gs.useDefaultGroups ? gs.fromDefault : gs.fromRemote;
    const declared = expandGroupTokens([...base, ...gs.extendTokens]);
    const computed = computeGroups(p.name, p.path, declared, {
      explicit: gs.ownGroups || gs.extendTokens.length > 0,
      fromDefault: [...gs.fromDefault],
      fromRemote: [...gs.fromRemote],
      fromExtend: [...gs.extendTokens],
    });
    p.groups = computed.groups;
    p.groupInfo = computed.info;
  };

  const findReadden = (name: string, rel: string): RemovedProject | undefined => {
    const byPath = tombstones.find((t) => t.path === rel && !t.readded);
    return byPath ?? tombstones.find((t) => t.name === name && !t.readded);
  };

  const declareProject = (attrs: Record<string, string>, source: string, via: ProvenanceVia, chain: string[]): void => {
    const name = attrs.name?.trim() ?? '';
    const rawPath = attrs.path?.trim() ?? '';
    if (!name || !rawPath) {
      warn('missing-attribute', `project 元素缺少 name 或 path 属性`, source);
      return;
    }
    const contained = resolveProjectPath(root, rawPath);
    if (!contained.ok) {
      warn('unsafe-project-path', `项目 ${name} 的路径 "${rawPath}" 被拒绝：${contained.reason}`, source);
      return;
    }
    const rel = contained.rel;

    if (via === 'local') {
      // Local manifests may replace an earlier declaration by path or by name.
      const matches = active.filter((p) => p.path === rel || p.name === name);
      if (matches.length > 1) {
        warn('ambiguous-override', `本地项目 ${name} (${rel}) 的 name / path 分别命中多个已有项目，已忽略`, source);
        return;
      }
      if (matches.length === 1) {
        const existing = matches[0]!;
        const s = emit('override', source, `本地声明 ${name} (${rel}) 覆盖原项目 ${existing.name} (${existing.path})`, { target: name, chain });
        const replacement = makeProject(name, rawPath, attrs, source, s, via, chain);
        if (!replacement) { seq--; model.events.pop(); return; }
        replacement.provenance = [...existing.provenance, ...replacement.provenance];
        replacement.history = [...existing.history, { seq: s, kind: 'override', source, message: `由本地清单 ${source} 覆盖原声明 ${existing.provenance[existing.provenance.length - 1]?.source ?? ''}` }];
        const idx = active.indexOf(existing);
        active[idx] = replacement;
        replacement.overridden = true;
        replacement.readded = existing.readded;
        replacement.history[replacement.history.length - 1]!.message += `，原路径 ${existing.path}，新路径 ${rel}`;
        return;
      }
    }

    // Main-tree duplicates are rejected (first wins); a tombstone allows readdition.
    const conflict = active.find((p) => p.path === rel) ?? active.find((p) => p.name === name);
    if (conflict) {
      const kind = conflict.path === rel ? 'duplicate-project-path' : 'duplicate-project-name';
      warn(kind, `忽略重复项目声明 ${name} (${rel})：与 ${conflict.provenance[conflict.provenance.length - 1]?.source ?? ''} 中已生效的 ${conflict.name} (${conflict.path}) 冲突`, source);
      const s = emit('warning', source, `忽略来自 ${source} 的重复声明 ${name} (${rel})`, { target: conflict.name });
      conflict.history.push({ seq: s, kind: 'duplicate-kept', source, message: `忽略来自 ${source} 的重复声明 ${name} (${rel})` });
      return;
    }

    const tomb = findReadden(name, rel);
    const s = emit(tomb ? 'readd' : 'project', source, `${tomb ? '重新声明' : '声明'}项目 ${name} -> ${rel}`, { target: name, chain });
    const project = makeProject(name, rawPath, attrs, source, s, via, chain);
    if (!project) return; // warning already recorded; sequence gap is harmless
    if (tomb) {
      const priorSource = tomb.removedBy;
      tomb.readded = true;
      project.readded = true;
      project.history = [
        { seq: s, kind: 'readd', source, message: `在 ${source} 中重新声明（此前在 ${priorSource} 被移除）` },
      ];
    }
    active.push(project);
  };

  const removeProjects = (attrs: Record<string, string>, source: string): void => {
    const name = attrs.name?.trim() ?? '';
    const rawPath = attrs.path?.trim();
    if (!name) {
      warn('missing-attribute', 'remove-project 缺少 name 属性', source);
      return;
    }
    let rel: string | undefined;
    if (rawPath) {
      const contained = resolveProjectPath(root, rawPath);
      if (!contained.ok) {
        warn('unsafe-project-path', `remove-project 的 path "${rawPath}" 被拒绝：${contained.reason}`, source);
        return;
      }
      rel = contained.rel;
    }
    const matches = active.filter((p) => p.name === name && (rel === undefined || p.path === rel));
    if (matches.length === 0) {
      warn('remove-not-found', `remove-project 未找到匹配的活动项目：${name}${rel ? ` (${rel})` : ''}`, source);
      return;
    }
    const s = emit('remove-project', source, `移除项目 ${name}${rel ? ` (${rel})` : ''}`, { target: name });
    for (const p of matches) {
      const idx = active.indexOf(p);
      if (idx >= 0) active.splice(idx, 1);
      p.history.push({ seq: s, kind: 'remove', source, message: `在 ${source} 中被 remove-project 移除` });
      const { groupState: _gs, ...plain } = p;
      const tomb: RemovedProject = {
        tombstone: true,
        name: plain.name,
        path: plain.path,
        revision: plain.revision,
        remoteName: plain.remoteName,
        remoteUrl: plain.remoteUrl,
        groups: [...plain.groups],
        provenance: [...plain.provenance],
        history: plain.history,
        removedBy: source,
        removedAtSeq: s,
        readded: false,
      };
      tombstones.push(tomb);
    }
  };

  const extendProjects = (attrs: Record<string, string>, source: string, chain: string[]): void => {
    const name = attrs.name?.trim() ?? '';
    if (!name) {
      warn('missing-attribute', 'extend-project 缺少 name 属性', source);
      return;
    }
    let rel: string | undefined;
    if (attrs.path !== undefined) {
      const contained = resolveProjectPath(root, attrs.path);
      if (!contained.ok) {
        warn('unsafe-project-path', `extend-project 的 path "${attrs.path}" 被拒绝：${contained.reason}`, source);
        return;
      }
      rel = contained.rel;
    }
    const matches = active.filter((p) => p.name === name && (rel === undefined || p.path === rel));
    if (matches.length === 0) {
      warn('extend-not-found', `extend-project 未找到匹配的活动项目：${name}${rel ? ` (${rel})` : ''}`, source);
      return;
    }
    for (const key of Object.keys(attrs)) {
      if (!['name', 'path', 'groups', 'revision'].includes(key)) {
        warn('unknown-attribute', `extend-project 的 "${key}" 属性不在支持范围内，已忽略`, source);
      }
    }
    const s = emit('extend-project', source, `扩展项目 ${name}${attrs.groups !== undefined ? `，追加 groups="${attrs.groups}"` : ''}${attrs.revision !== undefined ? `，revision="${attrs.revision}"` : ''}`, { target: name, chain });
    for (const p of matches) {
      const parts: string[] = [];
      if (attrs.groups !== undefined) {
        const tokens = splitGroups(attrs.groups);
        p.groupState.extendTokens.push(...tokens);
        recomputeGroups(p);
        parts.push(`groups += ${tokens.join(' ') || '(空)'}`);
      }
      if (attrs.revision !== undefined && attrs.revision.trim() !== '') {
        p.revision = attrs.revision.trim();
        p.revisionKind = classifyRevision(p.revision);
        parts.push(`revision = ${p.revision}`);
      }
      p.extended = true;
      p.history.push({ seq: s, kind: 'extend', source, message: `在 ${source} 中扩展：${parts.join('；') || '仅记录'}` });
    }
  };

  // -- document processing ------------------------------------------------

  const processDocument = (xmlRaw: string, source: string, role: 'entry' | 'include' | 'local', chain: string[]): void => {
    stack.push(source);
    try {
      const xml = cleanXml(xmlRaw);
      const rootEl = parseXmlRoot(xml, source, (code, message, src) => warn(code, message, src ?? source));
      if (!rootEl) return;
      if (rootEl.name !== 'manifest') {
        warn('invalid-root', `根元素应为 <manifest>，实际为 <${rootEl.name}>`, source);
        return;
      }
      let declaredProjects = 0;
      const info: ManifestDocumentInfo = { source, role, bytes: Buffer.byteLength(xml, 'utf8'), projectCount: 0 };
      model.documents.push(info);
      const via: ProvenanceVia = role === 'entry' ? 'entry' : role === 'local' ? 'local' : 'include';
      const fill = (el: XmlElement, allowed: string[]): Record<string, string> => {
        for (const key of Object.keys(el.attrs)) {
          if (!allowed.includes(key)) {
            warn('unknown-attribute', `<${el.name}> 的未知属性 "${key}" 已忽略（保留在原始属性中）`, source);
          }
        }
        return el.attrs;
      };

      const walk = (manifest: XmlElement): void => {
        const fillManifest = (el: XmlElement): Record<string, string> => {
          for (const key of Object.keys(el.attrs)) {
            warn('unknown-attribute', `<manifest> 的未知属性 "${key}" 已忽略`, source);
          }
          return el.attrs;
        };
        fillManifest(manifest);
        for (const el of manifest.children) {
          switch (el.name) {
            case 'project': {
              declaredProjects++;
              declareProject(fill(el, ['name', 'path', 'revision', 'remote', 'groups']), source, via, chain);
              break;
            }
            case 'include': {
              fill(el, ['name']);
              const rawName = el.attrs.name?.trim() ?? '';
              if (!rawName) {
                warn('missing-attribute', 'include 元素缺少 name 属性', source);
                break;
              }
              const localTree = role === 'local';
              const baseDir = localTree ? LOCAL_DIR : MANIFEST_DIR;
              const norm = normalizeIncludePath(rawName);
              if (!norm.ok) {
                warn('unsafe-include-path', `include "${rawName}" 被拒绝：${norm.reason}`, source);
                emit('include', source, `拒绝 include ${rawName}`, { chain });
                break;
              }
              const target = `${baseDir}/${norm.rel}`;
              const targetChain = [...chain, target];
              const depth = chain.length; // root document has depth 0; its include has depth 1
              const edge: IncludeEdge = { from: source, name: rawName, to: target, ok: false, chain: targetChain, depth };
              model.includes.push(edge);
              if (depth > limits.maxIncludeDepth) {
                edge.reason = 'include-depth-limit';
                warn('include-depth-limit', `include 嵌套超过上限 ${limits.maxIncludeDepth} 层：${rawName}`, source);
                emit('include', source, `跳过 include ${rawName}（深度超限）`, { target, chain: targetChain });
                break;
              }
              if (stack.includes(target)) {
                edge.reason = 'include-cycle';
                warn('include-cycle', `检测到 include 循环：${[...stack.slice(stack.indexOf(target)), target].join(' → ')}`, source);
                emit('include', source, `跳过循环 include ${rawName}`, { target, chain: targetChain });
                break;
              }
              if (visited.has(target)) {
                edge.reason = 'duplicate-include';
                warn('duplicate-include', `include ${rawName} 已被处理过，跳过重复应用`, source);
                emit('include', source, `跳过重复 include ${rawName}`, { target, chain: targetChain });
                break;
              }
              if (visited.size >= limits.maxFiles) {
                edge.reason = 'include-file-limit';
                warn('include-file-limit', `已处理的清单文件数达到上限 ${limits.maxFiles}，跳过 include ${rawName}`, source);
                emit('include', source, `跳过 include ${rawName}（文件数超限）`, { target, chain: targetChain });
                break;
              }
              let childXml: string | null;
              try {
                childXml = provider.read(target);
              } catch (err) {
                edge.reason = 'read-error';
                warn('read-error', `读取 ${target} 失败：${errorMessage(err)}`, source);
                emit('include', source, `读取 include ${rawName} 失败`, { target, chain: targetChain });
                break;
              }
              if (childXml === null) {
                edge.reason = 'missing';
                warn('include-missing', `include 的文件不存在：${target}`, source);
                emit('include', source, `include ${rawName} 不存在`, { target, chain: targetChain });
                break;
              }
              const childBytes = Buffer.byteLength(cleanXml(childXml), 'utf8');
              if (childBytes > limits.maxDocumentBytes) {
                edge.reason = 'file-size-limit';
                warn('file-size-limit', `include 文件 ${target} 大小 ${childBytes} 字节超过上限 ${limits.maxDocumentBytes}`, source);
                emit('include', source, `跳过 include ${rawName}（文件过大）`, { target, chain: targetChain });
                break;
              }
              edge.ok = true;
              visited.add(target);
              emit('include', source, `包含 ${target}`, { target, chain: targetChain });
              processDocument(childXml, target, role === 'local' ? 'local' : 'include', targetChain);
              break;
            }
            case 'remote': {
              const attrs = fill(el, ['name', 'fetch', 'review', 'revision', 'alias', 'groups']);
              const name = attrs.name?.trim() ?? '';
              if (!name) { warn('missing-attribute', 'remote 缺少 name 属性', source); break; }
              const remote: RepoRemote = {
                name,
                fetch: attrs.fetch ?? '',
                review: attrs.review ?? '',
                revision: attrs.revision ?? '',
                alias: attrs.alias ?? '',
                groups: splitGroups(attrs.groups),
                attributes: { ...attrs },
                source,
              };
              const existingIdx = remoteIndex.get(name);
              if (existingIdx !== undefined) {
                warn('duplicate-remote', `remote "${name}" 重复声明，后声明的 ${source} 覆盖先前的定义`, source);
                model.remotes[existingIdx] = remote;
              } else {
                remoteIndex.set(name, model.remotes.length);
                model.remotes.push(remote);
              }
              emit('remote', source, `声明 remote ${name}${remote.fetch ? ` fetch="${remote.fetch}"` : ''}`);
              break;
            }
            case 'default': {
              const attrs = fill(el, ['revision', 'remote', 'groups']);
              const hasGroups = Object.prototype.hasOwnProperty.call(attrs, 'groups');
              const def: RepoDefaults = {
                revision: attrs.revision ?? '',
                remote: attrs.remote ?? '',
                groups: splitGroups(attrs.groups),
                attributes: { ...attrs },
                source,
                hasGroups,
              };
              model.defaults = def;
              emit('default', source, `default${def.revision ? ` revision="${def.revision}"` : ''}${def.remote ? ` remote="${def.remote}"` : ''}${hasGroups ? ` groups="${attrs.groups ?? ''}"` : ''}`);
              break;
            }
            case 'remove-project':
              removeProjects(fill(el, ['name', 'path']), source);
              break;
            case 'extend-project':
              extendProjects(el.attrs, source, chain);
              break;
            default:
              if (KNOWN_UNSUPPORTED_TAGS.has(el.name)) {
                warn('unsupported-feature', `已忽略不支持的 repo 特性 <${el.name}>（只读静态视图不会应用它）`, source);
              } else {
                warn('unknown-tag', `未知元素 <${el.name}> 已忽略`, source);
              }
          }
        }
      };
      walk(rootEl);
      info.projectCount = declaredProjects;
    } finally {
      stack.pop();
    }
  };

  // -- entry document -----------------------------------------------------

  const entryXml = cleanXml(entryXmlRaw);
  const entryBytes = Buffer.byteLength(entryXml, 'utf8');
  if (entryBytes > limits.maxDocumentBytes) {
    warn('xml-too-large', `.repo/manifest.xml 大小 ${entryBytes} 字节超过上限 ${limits.maxDocumentBytes}`, ENTRY);
    return model;
  }
  visited.add(ENTRY);
  processDocument(entryXml, ENTRY, 'entry', [ENTRY]);

  // -- local manifests (sorted, applied after the main tree) ---------------

  let localNames: string[] = [];
  try {
    localNames = provider.listLocal();
  } catch (err) {
    warn('read-error', `列出 local_manifests 失败：${errorMessage(err)}`, LOCAL_DIR);
  }
  for (const listed of localNames) {
    const source = listed.replace(/\\/g, '/');
    if (!source.startsWith(`${LOCAL_DIR}/`) || !source.toLowerCase().endsWith('.xml')) continue;
    if (visited.has(source)) continue;
    if (stack.includes(source)) continue;
    if (visited.size >= limits.maxFiles) {
      warn('include-file-limit', `已处理的清单文件数达到上限 ${limits.maxFiles}，跳过 ${source}`, LOCAL_DIR);
      break;
    }
    let xml: string | null;
    try {
      xml = provider.read(source);
    } catch (err) {
      warn('read-error', `读取 ${source} 失败：${errorMessage(err)}`, LOCAL_DIR);
      continue;
    }
    if (xml === null) continue;
    const bytes = Buffer.byteLength(cleanXml(xml), 'utf8');
    if (bytes > limits.maxDocumentBytes) {
      warn('file-size-limit', `本地清单 ${source} 大小 ${bytes} 字节超过上限 ${limits.maxDocumentBytes}`, LOCAL_DIR);
      continue;
    }
    visited.add(source);
    processDocument(xml, source, 'local', [source]);
  }

  // -- finalize -----------------------------------------------------------

  model.projects = active.map(stripWork);
  model.removed = tombstones;
  if (model.projects.length === 0 && warnings.length === 0) {
    warn('empty-manifest', '清单解析成功，但没有声明任何项目', ENTRY);
  }
  return model;
}
