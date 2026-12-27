/* Repo Workspace dashboard. Text-only rendering: no innerHTML, no eval, no remote content. */
(function () {
  'use strict';

  const vscode = acquireVsCodeApi();
  const saved = vscode.getState() || {};
  const VALID_FILTERS = ['all', 'clean', 'dirty', 'conflict', 'sync', 'attention', 'pending', 'missing', 'notgit', 'error'];
  const COMMANDS = ['init', 'sync', 'upload', 'status', 'start'];
  const COMMAND_TITLES = { init: 'repo init', sync: 'repo sync', upload: 'repo upload', status: 'repo status', start: 'repo start' };
  let payload = null;
  let lastRevision = null;
  let command = null;
  let localClosedCommandId = null;
  let filter = VALID_FILTERS.includes(saved.filter) ? saved.filter : 'all';
  let query = typeof saved.query === 'string' ? saved.query : '';
  let groupFilter = typeof saved.groupFilter === 'string' ? saved.groupFilter : '';
  const expanded = new Set(Array.isArray(saved.expanded) ? saved.expanded.filter((x) => typeof x === 'string') : []);
  let modal = null;
  let toastTimer = null;

  // ------------------------------------------------------------------ DOM
  function h(tag, props) {
    const node = document.createElement(tag);
    if (props) {
      for (const key of Object.keys(props)) {
        const value = props[key];
        if (value === undefined || value === null || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'dataset') { for (const k of Object.keys(value)) node.dataset[k] = value[k]; }
        else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
        else if (key === 'disabled' || key === 'hidden' || key === 'checked' || key === 'selected' || key === 'required' || key === 'open') node[key] = Boolean(value);
        else if (key === 'value' || key === 'type' || key === 'placeholder' || key === 'min' || key === 'max') node[key] = value;
        else if (value === true) node.setAttribute(key, '');
        else node.setAttribute(key, String(value));
      }
    }
    for (let i = 2; i < arguments.length; i++) append(node, arguments[i]);
    return node;
  }
  function append(node, child) {
    if (child === undefined || child === null || child === false) return;
    if (Array.isArray(child)) { for (const c of child) append(node, c); return; }
    if (child instanceof Node) { node.appendChild(child); return; }
    node.appendChild(document.createTextNode(String(child)));
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function byId(id) { return document.getElementById(id); }
  function iconSvg(name, size) {
    const paths = {
      chevron: 'M9 6l6 6-6 6',
      open: 'M14 4h6v6 M20 4l-9 9 M11 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-5',
      terminal: 'M5 7l5 5-5 5 M12 17h7',
      copy: 'M9 9h10v10H9z M5 15V5h10',
    };
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size || 14));
    svg.setAttribute('height', String(size || 14));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.7');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', paths[name] || '');
    svg.appendChild(p);
    return svg;
  }
  function persist() {
    vscode.setState({ filter: filter, query: query, groupFilter: groupFilter, expanded: Array.from(expanded) });
  }
  function post(message) { vscode.postMessage(message); }
  function postAction(type, projectId) {
    if (!payload) return;
    post({ type: type, token: payload.revision, projectId: projectId });
  }
  function showToast(message, isError) {
    const toast = byId('toast');
    if (!message) return;
    toast.textContent = message;
    toast.classList.toggle('is-error', Boolean(isError));
    toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.hidden = true; }, 6000);
  }

  // ------------------------------------------------------------- formatting
  function fmtTime(value) {
    if (!value) return '—';
    const d = new Date(value);
    if (isNaN(d.getTime())) return String(value);
    try {
      return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
    } catch (_) { return d.toLocaleString(); }
  }
  function fmtClock(value) {
    if (!value) return '';
    const d = new Date(value);
    if (isNaN(d.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(d);
    } catch (_) { return d.toLocaleTimeString(); }
  }
  function basename(source) {
    const s = String(source || '');
    const i = s.lastIndexOf('/');
    return i >= 0 ? s.slice(i + 1) : s;
  }
  const REV_KIND = { sha: 'SHA', branch: '分支', tag: 'Tag', ref: '引用', special: '特殊引用', name: '名称', empty: '未指定' };
  const VIA_LABEL = { entry: '入口', include: 'include', local: '本地' };
  const STATE_META = {
    clean: { label: '干净', tone: 'ok' },
    dirty: { label: '有改动', tone: 'warn' },
    'not-git': { label: '非 Git', tone: 'muted' },
    missing: { label: '缺失', tone: 'violet' },
    error: { label: '失败', tone: 'bad' },
    cancelled: { label: '已取消', tone: 'muted' },
  };
  function stateMeta(st) {
    if (!st) return { label: payload && payload.scanning ? '扫描中' : '未扫描', tone: 'muted' };
    return STATE_META[st.state] || { label: st.state || '—', tone: 'muted' };
  }
  function aheadOf(st) { return st && st.aheadBehind ? Number(st.aheadBehind.ahead) || 0 : 0; }
  function behindOf(st) { return st && st.aheadBehind ? Number(st.aheadBehind.behind) || 0 : 0; }
  function conflictsOf(st) {
    if (!st) return 0;
    if (typeof st.conflictCount === 'number') return st.conflictCount;
    return Array.isArray(st.changes) ? st.changes.filter(function (c) { return c.kind === 'unmerged'; }).length : 0;
  }
  function changeTotalOf(st) {
    if (!st) return 0;
    return typeof st.changeTotal === 'number' ? st.changeTotal : (Array.isArray(st.changes) ? st.changes.length : 0);
  }
  function allProjects() {
    return payload && payload.model && Array.isArray(payload.model.projects) ? payload.model.projects : [];
  }
  function statusOf(p) {
    return payload && payload.statuses && Object.prototype.hasOwnProperty.call(payload.statuses, p.id) ? payload.statuses[p.id] : null;
  }
  function isManifestMissing() {
    return Boolean(payload && payload.model && payload.model.warnings && payload.model.warnings.some(function (w) { return w.code === 'manifest-missing'; }));
  }
  function hasWorkspace() { return Boolean(payload && payload.root && payload.model && !isManifestMissing()); }

  // ---------------------------------------------------------------- filters
  function passesFilter(st) {
    switch (filter) {
      case 'clean': return Boolean(st) && st.state === 'clean';
      case 'dirty': return Boolean(st) && st.state === 'dirty';
      case 'conflict': return conflictsOf(st) > 0;
      case 'sync': return Boolean(st) && (aheadOf(st) > 0 || behindOf(st) > 0);
      case 'attention': return Boolean(st) && (st.state === 'dirty' || st.state === 'error' || st.state === 'missing' || st.state === 'not-git' || conflictsOf(st) > 0);
      case 'pending': return !st;
      case 'missing': return Boolean(st) && st.state === 'missing';
      case 'notgit': return Boolean(st) && st.state === 'not-git';
      case 'error': return Boolean(st) && st.state === 'error';
      default: return true;
    }
  }
  function matchesQuery(p, st, rawQuery) {
    const q = rawQuery.trim().toLowerCase();
    if (!q) return true;
    const fields = [
      p.name, p.path, p.revision, p.remoteName, p.review, (p.groups || []).join(' '),
      (p.provenance || []).map(function (x) { return x.source + ' ' + x.via; }).join(' '),
    ];
    if (st) {
      fields.push(st.branch && st.branch.head, st.branch && st.branch.upstream, st.branch && st.branch.oid);
      if (st.commit) fields.push(st.commit.subject, st.commit.author, st.commit.hash, st.commit.shortHash);
      if (Array.isArray(st.changes)) fields.push(st.changes.map(function (c) { return c.path + ' ' + (c.origPath || ''); }).join(' '));
    }
    for (const f of fields) {
      if (f !== null && f !== undefined && String(f).toLowerCase().includes(q)) return true;
    }
    return false;
  }
  function matchesGroup(p) {
    if (!groupFilter) return true;
    return Array.isArray(p.groups) && p.groups.includes(groupFilter);
  }
  function visibleProjects() {
    return allProjects().filter(function (p) {
      const st = statusOf(p);
      return matchesGroup(p) && passesFilter(st) && matchesQuery(p, st, query);
    });
  }

  // --------------------------------------------------------------- top/header
  function renderHeader() {
    const rootEl = byId('rootPath');
    rootEl.textContent = payload.root || '未选择';
    rootEl.title = payload.root || '未选择';
    byId('workspaceBtn').title = payload.root ? ('切换工作区 · ' + payload.root) : '选择工作区';
  }
  function renderAlerts() {
    const el = byId('globalAlert');
    const message = payload.uiError || '';
    if (!message) { el.hidden = true; clear(el); return; }
    el.hidden = false;
    el.textContent = message;
  }
  function renderToolWarning() {
    const host = byId('toolWarning');
    clear(host);
    const tools = payload.tools || {};
    const parts = [];
    if (!tools.git || !tools.git.ok) parts.push({ text: 'Git 不可用', title: (tools.git && tools.git.error) || '' });
    if (!tools.bash || !tools.bash.ok) parts.push({ text: 'Git Bash 未配置', title: (tools.bash && tools.bash.error) || '', action: '设置路径', click: function () { post({ type: 'setBashPath' }); } });
    if (parts.length === 0) { host.hidden = true; return; }
    host.hidden = false;
    parts.forEach(function (part) {
      host.appendChild(h('span', { text: part.text, title: part.title || undefined }));
      if (part.action) host.appendChild(h('button', { type: 'button', class: 'link-btn', text: part.action, onclick: part.click }));
    });
  }
  function renderSetup() {
    const ws = hasWorkspace();
    const panel = byId('setupPanel');
    byId('workspaceView').hidden = !ws;
    panel.hidden = ws;
    if (ws) return;
    if (!payload.root) {
      byId('setupTitle').textContent = '选择工作区';
      byId('setupDesc').textContent = '打开包含 .repo 的目录，或初始化新的工作区。';
    } else if (isManifestMissing()) {
      byId('setupTitle').textContent = '未找到 manifest';
      byId('setupDesc').textContent = '.repo/manifest.xml 不存在';
    } else {
      byId('setupTitle').textContent = '无法读取工作区';
      byId('setupDesc').textContent = payload.root;
    }
  }

  // --------------------------------------------------------------- metrics
  function renderMetrics() {
    const host = byId('metrics');
    clear(host);
    if (!hasWorkspace()) return;
    const projects = allProjects();
    let clean = 0, dirty = 0, conflict = 0, missing = 0, errors = 0;
    projects.forEach(function (p) {
      const st = statusOf(p);
      if (st && st.state === 'clean') clean++;
      if (st && st.state === 'dirty') dirty++;
      if (conflictsOf(st) > 0) conflict++;
      if (st && st.state === 'missing') missing++;
      if (st && st.state === 'error') errors++;
    });
    const defs = [
      { id: 'all', label: '仓库', tone: '', value: projects.length },
      { id: 'clean', label: '干净', tone: 'ok', value: clean },
      { id: 'dirty', label: '有改动', tone: 'warn', value: dirty },
      { id: 'conflict', label: '冲突', tone: 'bad', value: conflict },
      { id: 'missing', label: '缺失', tone: 'violet', value: missing },
      { id: 'error', label: '失败', tone: 'bad', value: errors },
    ];
    defs.forEach(function (def) {
      const active = filter === def.id;
      const btn = h('button', {
        type: 'button', class: 'metric' + (def.tone ? ' tone-' + def.tone : '') + (active ? ' is-active' : ''),
        'aria-pressed': active ? 'true' : 'false', title: '按“' + def.label + '”筛选',
      },
        h('span', { class: 'metric-value', text: String(def.value) }),
        h('span', { class: 'metric-label', text: def.label })
      );
      btn.addEventListener('click', function () { filter = def.id; persist(); renderMetrics(); renderTable(); syncToolbar(); });
      host.appendChild(btn);
    });
  }

  function renderScanLine() {
    const scanning = Boolean(payload.scanning);
    const progressEl = byId('progress');
    const cancelBtn = byId('cancelScanBtn');
    const text = byId('scanText');
    byId('refreshBtn').disabled = scanning;
    if (scanning) {
      const p = payload.progress || { completed: 0, total: allProjects().length };
      const done = Math.max(0, Math.min(Number(p.completed) || 0, Number(p.total) || 0));
      progressEl.hidden = false;
      progressEl.max = Math.max(1, Number(p.total) || 0);
      progressEl.value = done;
      cancelBtn.hidden = false;
      text.textContent = '扫描中 ' + (Number(p.completed) || 0) + '/' + (Number(p.total) || 0);
      return;
    }
    progressEl.hidden = true;
    cancelBtn.hidden = true;
    if (!hasWorkspace()) { text.textContent = ''; return; }
    if (payload.scannedAt) {
      let t = '更新于 ' + fmtClock(payload.scannedAt);
      if (payload.lastScanCancelled) t += ' · 最近刷新已取消';
      text.textContent = t;
    } else if (payload.lastScanCancelled) {
      text.textContent = '已取消';
    } else {
      text.textContent = '尚未扫描';
    }
  }

  function renderGroups() {
    const select = byId('groupFilter');
    clear(select);
    const counts = new Map();
    if (hasWorkspace()) {
      allProjects().forEach(function (p) {
        (Array.isArray(p.groups) ? p.groups : []).forEach(function (g) {
          if (typeof g !== 'string' || g.startsWith('name:') || g.startsWith('path:')) return;
          counts.set(g, (counts.get(g) || 0) + 1);
        });
      });
    }
    if (groupFilter && !counts.has(groupFilter)) groupFilter = '';
    const add = function (value, label) {
      const o = document.createElement('option');
      o.value = value;
      o.textContent = label;
      select.appendChild(o);
    };
    add('', '全部分组');
    const priority = function (g) { return g === 'all' ? 0 : g === 'default' ? 1 : 2; };
    Array.from(counts.keys()).sort(function (a, b) { return priority(a) - priority(b) || a.localeCompare(b, 'zh-CN'); }).forEach(function (g) {
      add(g, g + ' (' + counts.get(g) + ')');
    });
    select.value = groupFilter;
  }
  function syncToolbar() {
    if (byId('searchInput').value !== query) byId('searchInput').value = query;
    byId('statusFilter').value = VALID_FILTERS.includes(filter) ? filter : 'all';
    byId('groupFilter').value = groupFilter;
  }

  // --------------------------------------------------------------- table
  const REV_LABELS = { sha: '提交', branch: '分支引用', tag: 'Tag', ref: '引用', special: '特殊引用', name: '名称', empty: '未指定' };
  function changeLabel(c) {
    if (c.kind === 'unmerged') return { text: '冲突', cls: 'is-bad' };
    if (c.kind === 'untracked') return { text: '未跟踪', cls: 'is-new' };
    const xy = String(c.xy || '..');
    const x = xy[0] || '.';
    const y = xy[1] || '.';
    if (c.kind === 'renamed') return { text: (x !== '.' && x !== ' ' ? '重命名·暂存' : '重命名'), cls: '' };
    const parts = [];
    let cls = '';
    if (x !== '.' && x !== ' ') { parts.push('已暂存'); if (x === 'A') cls = 'is-new'; }
    if (y !== '.' && y !== ' ') parts.push('未暂存');
    return { text: parts.join(' + ') || '已修改', cls: cls };
  }

  function toggleExpanded(id) {
    if (expanded.has(id)) expanded.delete(id); else expanded.add(id);
    persist();
    renderTable();
  }

  function buildDetailRow(p, st) {
    const cell = h('td', { colspan: '6' });
    const inner = h('div', { class: 'detail-inner' });
    if (st && st.error) inner.appendChild(h('div', { class: 'detail-error', text: st.error, title: st.errorKind || '' }));
    if (st && st.commitError) inner.appendChild(h('div', { class: 'detail-error', text: st.commitError }));
    const changes = st && Array.isArray(st.changes) ? st.changes : [];
    const total = changeTotalOf(st);
    const changeSec = h('div', { class: 'detail-section' }, h('h4', { text: total > 0 ? '改动 · ' + total : '改动' }));
    if (changes.length === 0) {
      changeSec.appendChild(h('div', { class: 'detail-muted', text: st && (st.state === 'clean' || st.state === 'dirty') ? '工作树干净' : '—' }));
    } else {
      const list = h('ul', { class: 'detail-changes' });
      changes.forEach(function (c) {
        const label = changeLabel(c);
        list.appendChild(h('li', {},
          h('span', { class: 'change-tag ' + label.cls, text: label.text, title: 'Git ' + c.xy }),
          h('span', { class: 'change-path', text: c.path }),
          c.origPath ? h('span', { class: 'change-orig', text: '← ' + c.origPath }) : null
        ));
      });
      changeSec.appendChild(list);
      if (total > changes.length) changeSec.appendChild(h('div', { class: 'detail-muted', text: '仅显示 ' + changes.length + ' / ' + total + ' 项' }));
    }
    inner.appendChild(changeSec);
    const metaSec = h('div', { class: 'detail-section' }, h('h4', { text: '仓库信息' }));
    const dl = h('dl', { class: 'meta-grid' });
    const addMeta = function (label, value, isNode) {
      dl.appendChild(h('dt', { text: label }));
      dl.appendChild(h('dd', {}, isNode ? value : String(value)));
    };
    addMeta('revision', (p.revision || '—') + (p.revisionKind ? ' · ' + (REV_LABELS[p.revisionKind] || p.revisionKind) : ''));
    addMeta('remote', p.remoteName || '—', false);
    addMeta('groups', p.groupInfo && p.groupInfo.declared && p.groupInfo.declared.length ? p.groupInfo.declared.join(' ') : '—', false);
    const flags = [];
    if (p.overridden) flags.push('本地覆写');
    if (p.extended) flags.push('已扩展');
    if (p.readded) flags.push('重新声明');
    addMeta('来源', (p.provenance || []).map(function (e) { return (VIA_LABEL[e.via] || e.via) + ' · ' + basename(e.source); }).join('，') || '—', false);
    addMeta('标记', flags.length ? flags.join(' · ') : '—', false);
    if (st && st.branch && st.branch.upstream) addMeta('upstream', st.branch.upstream, false);
    metaSec.appendChild(dl);
    const actions = h('div', { class: 'detail-actions' },
      h('button', { type: 'button', class: 'link-btn', text: '复制路径', onclick: function () { postAction('copyPath', p.id); } })
    );
    metaSec.appendChild(actions);
    inner.appendChild(metaSec);
    cell.appendChild(inner);
    return h('tr', { class: 'detail-row', 'data-detail-for': p.id }, cell);
  }

  function projectRow(p) {
    const st = statusOf(p);
    const meta = stateMeta(st);
    const isExpanded = expanded.has(p.id);
    const missing = Boolean(st) && st.state === 'missing';
    const row = h('tr', { class: 'repo-row' + (isExpanded ? ' is-expanded' : ''), tabindex: '0', 'data-project-id': p.id, 'aria-expanded': isExpanded ? 'true' : 'false' });

    // Repository
    const chev = iconSvg('chevron', 13);
    chev.setAttribute('class', 'chev');
    row.appendChild(h('td', {}, h('div', { class: 'row-main' }, chev,
      h('div', { class: 'repo-text' }, h('span', { class: 'repo-name', text: p.name, title: p.name }), h('span', { class: 'repo-path', text: p.path, title: p.path }))
    )));

    // Branch
    const branchCell = h('td', {});
    if (st && (st.state === 'clean' || st.state === 'dirty')) {
      const b = st.branch || {};
      let mainText = b.head || 'HEAD';
      let mainClass = 'branch-main';
      if (b.unborn) { mainText = '尚无提交'; mainClass += ' is-muted'; }
      else if (b.detached) { mainText = 'detached @ ' + String(b.oid || '').slice(0, 7); mainClass += ' is-detached'; }
      branchCell.appendChild(h('div', { class: mainClass, text: mainText, title: mainText }));
      const sub = h('div', { class: 'branch-sub' });
      if (b.upstream) sub.appendChild(h('span', { class: 'upstream', text: b.upstream, title: b.upstream }));
      else sub.appendChild(h('span', { text: '无上游' }));
      if (aheadOf(st) > 0) sub.appendChild(h('span', { class: 'sync-a', text: '↑ ' + aheadOf(st), title: aheadOf(st) + ' 个提交领先' }));
      if (behindOf(st) > 0) sub.appendChild(h('span', { class: 'sync-b', text: '↓ ' + behindOf(st), title: behindOf(st) + ' 个提交落后' }));
      branchCell.appendChild(sub);
    } else {
      branchCell.appendChild(h('span', { class: 'branch-main is-muted', text: '—' }));
    }
    row.appendChild(branchCell);

    // State
    const stateCell = h('td', {});
    stateCell.appendChild(h('span', { class: 'state tone-' + meta.tone, title: st && st.error ? st.error : meta.label }, h('span', { class: 'state-dot' }), meta.label));
    if (conflictsOf(st) > 0) stateCell.appendChild(h('div', { class: 'state-extra' }, h('span', { class: 'mini-badge tone-bad', text: '冲突 ' + conflictsOf(st) })));
    row.appendChild(stateCell);

    // Changes count
    const total = changeTotalOf(st);
    const countText = st && (st.state === 'clean' || st.state === 'dirty') ? String(total) : '—';
    row.appendChild(h('td', { class: 'num' }, h('span', { class: 'change-count' + (countText === '0' ? ' is-zero' : ''), text: countText })));

    // Last commit
    const commitCell = h('td', {});
    if (st && st.commit) {
      const c = st.commit;
      commitCell.appendChild(h('div', { class: 'commit-subject', text: c.subject || '（空提交信息）', title: c.subject || '' }));
      commitCell.appendChild(h('div', { class: 'commit-meta', text: (c.shortHash || String(c.hash || '').slice(0, 7)) + ' · ' + (c.author || '未知作者') + ' · ' + fmtTime(c.authoredAt) }));
    } else if (st && st.branch && st.branch.unborn) {
      commitCell.appendChild(h('span', { class: 'commit-empty', text: '尚无提交' }));
    } else {
      commitCell.appendChild(h('span', { class: 'commit-empty', text: '—' }));
    }
    row.appendChild(commitCell);

    // Row actions
    const openBtn = h('button', { type: 'button', class: 'row-btn', disabled: missing, title: missing ? '目录不存在' : '在新窗口打开项目', 'aria-label': '打开 ' + p.name, onclick: function (e) { if (e && e.stopPropagation) e.stopPropagation(); postAction('openProject', p.id); } }, iconSvg('open', 14));
    const termBtn = h('button', { type: 'button', class: 'row-btn', disabled: missing, title: missing ? '目录不存在' : '在 Git Bash 中打开', 'aria-label': '在终端中打开 ' + p.name, onclick: function (e) { if (e && e.stopPropagation) e.stopPropagation(); postAction('openTerminal', p.id); } }, iconSvg('terminal', 15));
    row.appendChild(h('td', {}, h('div', { class: 'row-actions' }, openBtn, termBtn)));

    const handleRowClick = function (e) {
      if (e && e.target && typeof e.target.closest === 'function' && e.target.closest('button')) return;
      toggleExpanded(p.id);
    };
    row.addEventListener('click', handleRowClick);
    row.addEventListener('keydown', function (e) {
      if (!e) return;
      if (e.key === 'Enter' || e.key === ' ') { if (e.preventDefault) e.preventDefault(); toggleExpanded(p.id); }
    });
    return [row, isExpanded ? buildDetailRow(p, st) : null];
  }

  function renderTable() {
    if (!hasWorkspace()) return;
    const tbody = byId('repoTableBody');
    const table = byId('repoTable');
    const empty = byId('tableEmpty');
    clear(tbody);
    clear(empty);
    const all = allProjects();
    const items = visibleProjects();
    const filtering = filter !== 'all' || query.trim() !== '' || groupFilter !== '';
    byId('filterSummary').textContent = filtering ? (items.length + ' / ' + all.length + ' 个仓库') : (all.length + ' 个仓库');
    if (items.length === 0) {
      table.hidden = true;
      empty.hidden = false;
      empty.appendChild(h('div', { text: all.length === 0 ? '清单中没有仓库' : '没有匹配的仓库' }));
      if (all.length > 0) {
        empty.appendChild(h('button', {
          type: 'button', class: 'btn btn-sm', text: '清除筛选',
          onclick: function () { filter = 'all'; query = ''; groupFilter = ''; persist(); syncToolbar(); renderMetrics(); renderGroups(); renderTable(); },
        }));
      }
      return;
    }
    table.hidden = false;
    empty.hidden = true;
    const frag = document.createDocumentFragment();
    items.forEach(function (p) {
      const built = projectRow(p);
      const row = built[0];
      frag.appendChild(row);
      if (built[1]) frag.appendChild(built[1]);
    });
    tbody.appendChild(frag);
  }

  // --------------------------------------------------------- command console
  function statusText(cmd) {
    if (!cmd) return '';
    let text = { running: '运行中', succeeded: '已完成', failed: '失败', cancelled: '已取消' }[cmd.status] || cmd.status;
    if (cmd.status !== 'running' && cmd.exitCode !== undefined && cmd.exitCode !== null) text += ' · exit ' + cmd.exitCode;
    return text;
  }
  function renderCommand() {
    const panel = byId('commandPanel');
    if (!command || localClosedCommandId === command.id) { panel.hidden = true; return; }
    panel.hidden = false;
    panel.className = 'console-panel state-' + command.status;
    byId('commandLine').textContent = command.line;
    byId('commandLine').title = command.line;
    byId('commandState').textContent = statusText(command);
    byId('cancelCommandBtn').hidden = command.status !== 'running';
    byId('copyLogBtn').disabled = !command.log;
    const log = byId('commandLog');
    const atBottom = !(log.scrollHeight > log.clientHeight + 24) || (log.scrollHeight - log.scrollTop - log.clientHeight <= 24);
    log.textContent = command.log || (command.status === 'running' ? '' : '(无输出)');
    if (atBottom) log.scrollTop = log.scrollHeight;
  }
  function applyCommand(next) {
    if (next && typeof next === 'object') {
      if (!command || next.id !== command.id) localClosedCommandId = null;
      command = next;
    } else {
      command = null;
    }
    renderCommand();
    updateCommandControls();
  }
  function updateCommandControls() {
    const running = Boolean(command && command.status === 'running');
    const status = byId('commandStatus');
    const buttons = document.querySelectorAll('.cmd-btn');
    for (const btn of buttons) btn.disabled = running;
    if (running) {
      status.hidden = false;
      byId('commandStatusText').textContent = '正在运行 ' + command.command + '…';
    } else {
      status.hidden = true;
    }
  }

  // ------------------------------------------------------------------ modal
  function projectNames() { return allProjects().map(function (p) { return p.name; }); }
  function projectSelectOptions() {
    return [{ value: '', label: '全部仓库' }].concat(projectNames().map(function (n) { return { value: n, label: n }; }));
  }
  function defaultValues(name) {
    switch (name) {
      case 'init': return { dir: payload && payload.root ? payload.root : '', url: '', branch: '', manifest: '', groups: '', depth: '', repoUrl: '' };
      case 'sync': return { project: '', jobs: '', currentBranch: true, noTags: true, optimizedFetch: false, detach: false, forceSync: false, prune: false };
      case 'upload': return { project: '', branchMode: 'default', branch: '', reviewers: '', cc: '' };
      case 'status': return { project: '', jobs: '' };
      case 'start': return { branch: '', scope: 'all', project: '' };
      default: return {};
    }
  }
  function openModal(name) {
    if (!COMMANDS.includes(name)) return;
    if (name !== 'init' && !hasWorkspace()) { showToast('请先选择工作区', true); return; }
    if (command && command.status === 'running') { showToast('已有命令正在运行', true); return; }
    modal = { command: name, values: defaultValues(name), error: '' };
    renderModal();
    const err = byId('modalError');
    err.hidden = true;
    err.textContent = '';
    byId('modalBackdrop').hidden = false;
    try {
      const first = byId('modalBody').querySelector('input') || byId('modalBody').querySelector('select');
      if (first && typeof first.focus === 'function') first.focus();
    } catch (_) { /* focus is best effort */ }
  }
  function closeModal() {
    modal = null;
    byId('modalBackdrop').hidden = true;
    clear(byId('modalBody'));
  }
  function setModalError(message) {
    if (!modal) return;
    modal.error = message || '';
    const el = byId('modalError');
    el.textContent = modal.error;
    el.hidden = !modal.error;
  }
  function modalValue(key) { return modal ? modal.values[key] : ''; }
  function setModalValue(key, value) { if (modal) { modal.values[key] = value; updatePreview(); } }
  function fieldWrap(labelText, control, extra) {
    return h('div', { class: 'field' }, h('label', { for: control.id || undefined, text: labelText }), control, extra || null);
  }
  function makeInput(key, props) {
    const input = h('input', Object.assign({ id: 'modal-field-' + key, type: 'text', autocomplete: 'off', spellcheck: 'false' }, props || {}));
    input.value = modal.values[key] === undefined || modal.values[key] === null ? '' : String(modal.values[key]);
    input.addEventListener('input', function (e) { setModalValue(key, e.target.value); });
    return input;
  }
  function makeSelect(key, options, onChange) {
    const select = h('select', { id: 'modal-field-' + key });
    options.forEach(function (opt) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.label;
      select.appendChild(o);
    });
    select.value = modal.values[key];
    select.addEventListener('change', function (e) { modal.values[key] = e.target.value; updatePreview(); if (onChange) onChange(); });
    return select;
  }
  function makeCheck(key, label) {
    const input = h('input', { type: 'checkbox', checked: Boolean(modal.values[key]) });
    input.checked = Boolean(modal.values[key]);
    input.addEventListener('change', function (e) { setModalValue(key, Boolean(e.target.checked)); });
    return h('label', { class: 'check' }, input, label);
  }
  function ensureProjectValue() {
    const names = projectNames();
    if (modal.values.project && !names.includes(modal.values.project)) modal.values.project = '';
  }
  function renderModal() {
    if (!modal) return;
    byId('modalTitle').textContent = COMMAND_TITLES[modal.command] || ('repo ' + modal.command);
    const body = byId('modalBody');
    clear(body);
    ensureProjectValue();
    const add = function (node) { body.appendChild(node); return node; };
    const row = function (a, b) { return h('div', { class: 'field-row' }, a, b); };
    switch (modal.command) {
      case 'init': {
        const dirInput = makeInput('dir', { type: 'text', placeholder: '例如 C:\\repo\\workspace' });
        const browse = h('button', { type: 'button', class: 'btn', text: '浏览…', onclick: function () { post({ type: 'pickFolder' }); } });
        add(fieldWrap('工作区目录', h('div', { class: 'with-btn' }, dirInput, browse)));
        add(fieldWrap('Manifest URL', makeInput('url', { type: 'url', placeholder: 'https://…/manifest' })));
        add(row(
          fieldWrap('分支（可选）', makeInput('branch', { placeholder: 'main' })),
          fieldWrap('Manifest 文件（可选）', makeInput('manifest', { placeholder: 'default.xml' }))
        ));
        add(row(
          fieldWrap('Groups（可选）', makeInput('groups', { placeholder: 'default,platform' })),
          fieldWrap('深度（可选）', makeInput('depth', { type: 'number', min: '1', placeholder: '全部' }))
        ));
        add(fieldWrap('Repo 工具 URL（可选）', makeInput('repoUrl', { type: 'url', placeholder: 'https://…/git-repo' })));
        break;
      }
      case 'sync': {
        add(fieldWrap('范围', makeSelect('project', projectSelectOptions())));
        add(fieldWrap('并行数（可选）', makeInput('jobs', { type: 'number', min: '1', max: '128', placeholder: '默认' })));
        const checks = h('div', { class: 'checks' },
          makeCheck('currentBranch', '仅当前分支 (-c)'),
          makeCheck('noTags', '不拉取标签 (--no-tags)'),
          makeCheck('optimizedFetch', '优化拉取 (--optimized-fetch)'),
          makeCheck('detach', '分离 HEAD (-d)'),
          makeCheck('forceSync', '强制同步 (--force-sync)'),
          makeCheck('prune', '清理删除分支 (--prune)')
        );
        add(checks);
        break;
      }
      case 'upload': {
        add(fieldWrap('范围', makeSelect('project', projectSelectOptions())));
        add(row(
          fieldWrap('分支模式', makeSelect('branchMode', [
            { value: 'default', label: '默认' },
            { value: 'current', label: '当前分支 (-c)' },
            { value: 'specific', label: '指定本地分支 (--br)' },
          ], renderModal)),
          modal.values.branchMode === 'specific' ? fieldWrap('本地分支', makeInput('branch', { placeholder: 'feature/my-change' })) : h('div', {})
        ));
        add(row(
          fieldWrap('Reviewers (--re)', makeInput('reviewers', { placeholder: 'name,email…' })),
          fieldWrap('CC (--cc)', makeInput('cc', { placeholder: 'name,email…' }))
        ));
        add(h('div', { class: 'hint-line', text: '将在 Git Bash 终端中打开，可交互确认。' }));
        break;
      }
      case 'status': {
        add(row(
          fieldWrap('范围', makeSelect('project', projectSelectOptions())),
          fieldWrap('并行数（可选）', makeInput('jobs', { type: 'number', min: '1', max: '128', placeholder: '默认' }))
        ));
        break;
      }
      case 'start': {
        add(row(
          fieldWrap('新分支名', makeInput('branch', { placeholder: 'feature/my-change' })),
          fieldWrap('范围', makeSelect('scope', [{ value: 'all', label: '全部仓库 (--all)' }, { value: 'project', label: '指定仓库' }], renderModal))
        ));
        if (modal.values.scope === 'project') {
          const names = projectNames();
          if (modal.values.project && !names.includes(modal.values.project)) modal.values.project = '';
          add(fieldWrap('仓库', makeSelect('project', projectNames().map(function (n) { return { value: n, label: n }; }), renderModal)));
        }
        break;
      }
      default: break;
    }
    updatePreview();
  }
  function shellQuote(value) {
    const s = String(value);
    if (/^[A-Za-z0-9_@%+=:,.\/-]+$/.test(s) && s.length > 0) return s;
    return "'" + s.replace(/'/g, "'\\''") + "'";
  }
  function previewCommand() {
    if (!modal) return '';
    const v = modal.values;
    const repoName = (payload && payload.settings && typeof payload.settings.repoCommand === 'string' && payload.settings.repoCommand.trim()) || 'repo';
    let args = [];
    const str = function (key) { return String(v[key] === undefined || v[key] === null ? '' : v[key]).trim(); };
    switch (modal.command) {
      case 'init': {
        args = ['init', '-u', str('url') || '<manifest-url>'];
        if (str('branch')) args.push('-b', str('branch'));
        if (str('manifest')) args.push('-m', str('manifest'));
        if (str('groups')) args.push('--groups=' + str('groups'));
        if (str('depth')) args.push('--depth=' + str('depth'));
        if (str('repoUrl')) args.push('--repo-url=' + str('repoUrl'));
        break;
      }
      case 'sync': {
        args = ['sync'];
        if (str('jobs')) args.push('--jobs=' + str('jobs'));
        if (v.currentBranch) args.push('-c');
        if (v.noTags) args.push('--no-tags');
        if (v.optimizedFetch) args.push('--optimized-fetch');
        if (v.detach) args.push('-d');
        if (v.forceSync) args.push('--force-sync');
        if (v.prune) args.push('--prune');
        if (str('project')) args.push(str('project'));
        break;
      }
      case 'upload': {
        args = ['upload'];
        if (v.branchMode === 'current') args.push('-c');
        else if (v.branchMode === 'specific') args.push('--br=' + (str('branch') || '<branch>'));
        if (str('reviewers')) args.push('--re=' + str('reviewers'));
        if (str('cc')) args.push('--cc=' + str('cc'));
        if (str('project')) args.push(str('project'));
        break;
      }
      case 'status': {
        args = ['status'];
        if (str('jobs')) args.push('-j' + str('jobs'));
        if (str('project')) args.push(str('project'));
        break;
      }
      case 'start': {
        args = ['start', str('branch') || '<branch>'];
        if (v.scope === 'project') args.push(str('project') || '<repo>');
        else args.push('--all');
        break;
      }
      default: break;
    }
    return [repoName].concat(args).map(shellQuote).join(' ');
  }
  function updatePreview() {
    if (modal && modal.error) { modal.error = ''; const err = byId('modalError'); if (err) { err.hidden = true; err.textContent = ''; } }
    const el = byId('modalPreview');
    if (el) el.textContent = previewCommand();
  }
  function submitModal() {
    if (!modal) return;
    if (command && command.status === 'running') { setModalError('已有命令正在运行'); return; }
    const v = modal.values;
    const name = modal.command;
    const str = function (key) { return String(v[key] === undefined || v[key] === null ? '' : v[key]).trim(); };
    if (name === 'init') {
      if (!str('dir')) { setModalError('请选择工作区目录'); return; }
      if (!str('url')) { setModalError('请输入 Manifest URL'); return; }
      if (str('depth') && !/^\d+$/.test(str('depth'))) { setModalError('深度必须是正整数'); return; }
    }
    if ((name === 'sync' || name === 'status') && str('jobs') && !/^\d+$/.test(str('jobs'))) { setModalError('并行数必须是正整数'); return; }
    if (name === 'start') {
      if (!str('branch')) { setModalError('请输入新分支名'); return; }
      if (v.scope === 'project' && !str('project')) { setModalError('请选择仓库'); return; }
    }
    if (name === 'upload' && v.branchMode === 'specific' && !str('branch')) { setModalError('请输入本地分支名'); return; }
    const options = {};
    Object.keys(v).forEach(function (k) { options[k] = typeof v[k] === 'string' ? (k === 'dir' ? v[k].trim() : v[k].trim()) : v[k]; });
    if (name === 'init') options.dir = str('dir');
    post({ type: 'runCommand', command: name, options: options });
    closeModal();
  }
  function onFolderPicked(folderPath) {
    if (!modal || modal.command !== 'init' || typeof folderPath !== 'string') return;
    modal.values.dir = folderPath;
    const input = document.getElementById('modal-field-dir');
    if (input) input.value = folderPath;
    updatePreview();
    setModalError('');
  }

  // ----------------------------------------------------------------- events
  function render() {
    if (!payload) return;
    const ws = hasWorkspace();
    byId('app').setAttribute('aria-busy', payload.scanning ? 'true' : 'false');
    renderHeader();
    renderAlerts();
    renderToolWarning();
    renderSetup();
    if (ws) {
      renderMetrics();
      renderScanLine();
      renderGroups();
      syncToolbar();
      renderTable();
    } else {
      byId('scanText').textContent = '';
      byId('rootPath').textContent = payload.root || '未选择';
    }
    if (payload.command !== undefined) applyCommand(payload.command || null);
    else { renderCommand(); updateCommandControls(); }
  }

  byId('refreshBtn').addEventListener('click', function () { post({ type: 'refresh' }); });
  byId('workspaceBtn').addEventListener('click', function () { post({ type: 'chooseWorkspace' }); });
  byId('chooseBtn').addEventListener('click', function () { post({ type: 'chooseWorkspace' }); });
  byId('emptyInitBtn').addEventListener('click', function () { openModal('init'); });
  byId('cancelScanBtn').addEventListener('click', function () { post({ type: 'cancelScan' }); });
  byId('modalCloseBtn').addEventListener('click', closeModal);
  byId('modalCancelBtn').addEventListener('click', closeModal);
  byId('modalRunBtn').addEventListener('click', submitModal);
  byId('modalBackdrop').addEventListener('click', function (e) { if (e && e.target === byId('modalBackdrop')) closeModal(); });
  byId('modalBackdrop').addEventListener('keydown', function (e) { if (e && e.key === 'Escape') { if (e.stopPropagation) e.stopPropagation(); closeModal(); } });
  byId('cancelCommandBtn').addEventListener('click', function () { post({ type: 'cancelCommand' }); });
  byId('closeCommandBtn').addEventListener('click', function () { if (command) { localClosedCommandId = command.id; renderCommand(); } });
  byId('copyLogBtn').addEventListener('click', function () {
    if (!command || !command.log) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(command.log).then(function () { showToast('已复制日志'); }, function () { showToast('复制失败', true); });
    } else { showToast('复制失败', true); }
  });
  for (const btn of document.querySelectorAll('.cmd-btn')) {
    btn.addEventListener('click', function () { openModal(btn.dataset.command); });
  }
  byId('searchInput').value = query;
  byId('searchInput').addEventListener('input', function (e) { query = e.target.value; persist(); renderTable(); });
  byId('statusFilter').value = filter;
  byId('statusFilter').addEventListener('change', function (e) { filter = e.target.value; persist(); renderMetrics(); renderTable(); });
  byId('groupFilter').addEventListener('change', function (e) { groupFilter = e.target.value; persist(); renderTable(); });
  window.addEventListener('message', function (event) {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'state') {
      if (!msg.payload || typeof msg.payload !== 'object') return;
      const sameRevision = lastRevision !== null && msg.payload.revision === lastRevision;
      payload = msg.payload;
      if (sameRevision) {
        renderScanLine();
        if (payload.command !== undefined) applyCommand(payload.command || null);
        return;
      }
      lastRevision = msg.payload.revision;
      render();
    } else if (msg.type === 'command') {
      applyCommand(msg.command || null);
    } else if (msg.type === 'notice' && typeof msg.message === 'string') {
      showToast(msg.message, msg.level === 'error');
    } else if (msg.type === 'folderPicked' && typeof msg.path === 'string') {
      onFolderPicked(msg.path);
    }
  });

  post({ type: 'ready' });
})();
