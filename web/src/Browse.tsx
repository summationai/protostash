// The browse pages: the organization's modules, a module's files at any commit or label, its history, and how to
// install its SDKs. URLs follow buf.build's shape: /<org>/<module>, /<org>/<module>/commits/<ref>/files/<path>.
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { commitHref } from './routes.ts';

export async function call<T>(method: string, path: string, body?: unknown): Promise<{ data: T | null; error?: string; status: number }> {
  const res = await fetch(path, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  // A session that ended while the page was open: agent.cloud's sign-in, then back here.
  if (res.status === 401) { location.assign(`/auth/sign-in?return_to=${encodeURIComponent(location.pathname + location.search)}`); return { data: null, status: 401 }; }
  const json = await res.json().catch(() => null) as (T & { error?: { message?: string } }) | null;
  return res.ok ? { data: json, status: res.status } : { data: null, status: res.status, error: json?.error?.message ?? `Request failed (${res.status})` };
}

const HOST = location.host;
export const ago = (at: string | null) => {
  if (!at) return '—';
  const s = Math.max(0, (Date.now() - Date.parse(at)) / 1000);
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  if (s < 3888000) return `${Math.round(s / 86400)} days ago`;
  return new Date(at).toLocaleDateString(undefined, { dateStyle: 'medium' });
};
const short = (id: string) => id.slice(0, 12);
export const go = (href: string) => (e: React.MouseEvent) => {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault(); history.pushState(null, '', href); dispatchEvent(new PopStateEvent('popstate'));
};
export function Link({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return <a href={href} onClick={go(href)} className={className}>{children}</a>;
}

export function Copy({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return <button type="button" className="btn btn-ghost copy" onClick={() => void navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }, () => {})}>{done ? 'Copied' : 'Copy'}</button>;
}
function Snippet({ title, text }: { title: string; text: string }) {
  return <div className="snippet"><div className="snippet-head"><span>{title}</span><Copy text={text} /></div><pre>{text}</pre></div>;
}

// --- modules ----------------------------------------------------------------------------------------------------------

type ModuleItem = { name: string; default_label: string; commit_id: string | null; pushed_at: string | null; commits: number; files: number };

export function Modules() {
  const [org, setOrg] = useState('');
  const [mods, setMods] = useState<ModuleItem[] | null>(null);
  const [q, setQ] = useState('');
  useEffect(() => { void call<{ org: string; modules: ModuleItem[] }>('GET', '/api/modules').then((r) => { if (r.data) { setOrg(r.data.org); setMods(r.data.modules); } }); }, []);
  const shown = (mods ?? []).filter((m) => m.name.includes(q.trim().toLowerCase()));
  return (
    <main className="wrap page">
      <div className="page-head">
        <div><p className="eyebrow mono">{HOST}/{org}</p><h1>Modules</h1></div>
        <input className="search" type="search" placeholder="Filter modules" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Filter modules" />
      </div>
      {mods === null ? <p className="muted">Loading…</p> : mods.length === 0 ? (
        <div className="card empty"><h2>No modules yet</h2><p className="muted">Push one with the buf CLI: name it <code>{HOST}/{org}/&lt;module&gt;</code> in <code>buf.yaml</code>, then <code>buf push --create</code>.</p></div>
      ) : (
        <ul className="mod-list">{shown.map((m) => (
          <li key={m.name}>
            <Link href={`/${org}/${m.name}`} className="mod-row">
              <span className="mod-name mono">{m.name}</span>
              <span className="mod-meta"><span className="pill">{m.default_label}</span><span className="mono dim">{m.commit_id ? short(m.commit_id.replaceAll('-', '')) : '—'}</span></span>
              <span className="mod-stats"><span>{m.files} files</span><span>{m.commits} {m.commits === 1 ? 'commit' : 'commits'}</span><span>{ago(m.pushed_at)}</span></span>
            </Link>
          </li>))}
          {shown.length === 0 && <li className="muted pad">No module matches “{q}”.</li>}
        </ul>
      )}
    </main>
  );
}

// --- one module ------------------------------------------------------------------------------------------------------

type Label = { name: string; commit_id: string; updated_at: string };
type Commit = { id: string; created_at: string; source_control_url: string; created_by: string | null; files: number; labels: string[]; packages: Pkg[] };
type SdkSetInfo = { id: string; current: boolean; runtime: string; grpc_python_lt: string | null };
type Pkg = { registry: 'python' | 'npm'; name: string; version: string; plugin: string; set: string | null; runtime: string | null };
type ModuleData = { org: string; module: { name: string; description: string; default_label: string }; labels: Label[]; commits: Commit[]; packages: Pkg[]; copied: Pkg[]; sets: SdkSetInfo[] };
type CommitData = { commit: { id: string; created_at: string; created_by: string | null; source_control_url: string; digest: string; labels: string[] }; files: string[]; deps: { module: string; commit_id: string }[]; packages: Pkg[] };

export function ModulePage({ org, name, tab, ref, file }: { org: string; name: string; tab: 'files' | 'commits' | 'install'; ref: string | null; file: string | null }) {
  const [mod, setMod] = useState<ModuleData | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { setMod(null); void call<ModuleData>('GET', `/api/modules/${encodeURIComponent(name)}`).then((r) => (r.data ? setMod(r.data) : setError(r.error ?? ''))); }, [name]);
  const at = ref ?? mod?.module.default_label ?? 'main';
  const base = `/${org}/${name}`;
  if (error) return <main className="wrap page"><p className="error" role="alert">{error}</p><Link href="/">← All modules</Link></main>;
  return (
    <main className="wrap page">
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/">{org}</Link><span>/</span><Link href={base}>{name}</Link>{ref && <><span>/</span><span className="mono">{/^[0-9a-f]{32}$/.test(ref) ? short(ref) : ref}</span></>}</nav>
      <div className="page-head">
        <div><h1 className="mono">{name}</h1>{mod?.module.description && <p className="muted">{mod.module.description}</p>}</div>
        <div className="labels">{mod?.labels.slice(0, 6).map((l) => <Link key={l.name} href={commitHref(org, name, l.name)} className={`pill${l.name === at ? ' on' : ''}`}>{l.name}</Link>)}</div>
      </div>
      <div className="tabs" role="tablist">
        <Link href={ref ? commitHref(org, name, ref) : base} className={tab === 'files' ? 'tab on' : 'tab'}>Files</Link>
        <Link href={`${base}/history`} className={tab === 'commits' ? 'tab on' : 'tab'}>Commits{mod ? ` ${mod.commits.length}` : ''}</Link>
        <Link href={`${base}/install`} className={tab === 'install' ? 'tab on' : 'tab'}>Install</Link>
      </div>
      {!mod ? <p className="muted">Loading…</p> : tab === 'commits' ? <History base={base} commits={mod.commits} /> : tab === 'install' ? <Install org={org} name={name} mod={mod} /> : <Files org={org} name={name} at={at} file={file} />}
    </main>
  );
}

function History({ base, commits }: { base: string; commits: Commit[] }) {
  return (
    <ol className="history">{commits.map((c) => (
      <li key={c.id}>
        <div className="hist-main">
          <Link href={`${base}/commits/${c.id}`} className="mono strong">{short(c.id)}</Link>
          {c.labels.map((l) => <span key={l} className="pill">{l}</span>)}
        </div>
        <div className="hist-meta"><span>{ago(c.created_at)}</span>{c.created_by && <span>by {c.created_by}</span>}<span>{c.files} files</span>
          {c.source_control_url && <a href={c.source_control_url} target="_blank" rel="noreferrer">source ↗</a>}</div>
        <Versions pkgs={c.packages} />
      </li>))}
    </ol>
  );
}

// The SDK versions built for one commit: the Python gRPC package's and the npm package's, each copyable as a pin.
function Versions({ pkgs }: { pkgs: Pkg[] }) {
  const pick = pkgs.filter((p) => p.plugin === 'grpc/python' || p.registry === 'npm');
  if (!pick.length) return <div className="versions muted small">Packages are being built…</div>;
  return (
    <div className="versions">{pick.map((p) => {
      const pin = p.registry === 'npm' ? `"${p.name}": "${p.version}"` : `${p.name}==${p.version}`;
      const label = p.registry === 'npm' ? 'npm' : p.runtime ? `python · ${p.runtime}` : 'python';
      return <span key={`${p.name}@${p.version}`} className="version"><span className="dim">{label}</span><code>{p.version}</code><Copy text={pin} /></span>;
    })}</div>
  );
}

function Install({ org, name, mod }: { org: string; name: string; mod: ModuleData }) {
  const [at, setAt] = useState(mod.commits.find((c) => c.labels.includes(mod.module.default_label))?.id ?? mod.commits[0]?.id ?? '');
  const commit = mod.commits.find((c) => c.id === at);
  const pkgs = commit?.packages ?? mod.packages;
  const py = pkgs.filter((p) => p.registry === 'python');
  const npm = pkgs.find((p) => p.registry === 'npm');
  const currentSet = mod.sets.find((s) => s.current)?.id;
  const pickPy = (list: Pkg[]) => list.find((p) => p.plugin === 'grpc/python') ?? list[0];
  const grpc = (currentSet ? pickPy(py.filter((p) => p.set === currentSet)) : undefined) ?? pickPy(py.filter((p) => p.set === null));
  const otherSets = mod.sets
    .filter((s) => !s.current && s.grpc_python_lt)
    .flatMap((s) => {
      const pkg = py.find((p) => p.plugin === 'grpc/python' && p.set === s.id);
      return pkg ? [{ id: s.id, runtime: s.runtime, pin: `${pkg.name}${s.grpc_python_lt}` }] : [];
    });
  return (
    <div className="install">
      {mod.commits.length > 1 && (
        <label className="picker">Versions for
          <select value={at} onChange={(e) => setAt(e.target.value)}>
            {mod.commits.map((c) => <option key={c.id} value={c.id}>{short(c.id)} · {ago(c.created_at)}{c.labels.length ? ` · ${c.labels.join(', ')}` : ''}</option>)}
          </select>
        </label>
      )}
      <Snippet title="buf.yaml (depend on or push this module)" text={`modules:\n  - path: .\n    name: ${HOST}/${org}/${name}`} />
      {grpc && <Snippet title="pyproject.toml (uv)" text={`dependencies = ["${grpc.name}>=${grpc.version.split('+')[0]}"]\n\n[[tool.uv.index]]\nurl = "https://${HOST}/gen/python"`} />}
      {grpc && <Snippet title="pip" text={`pip install --extra-index-url https://${HOST}/gen/python "${grpc.name}==${grpc.version}"`} />}
      {otherSets.map((s) => <p key={s.id} className="muted small">On {s.runtime}? Pin <code>{s.pin}</code>.</p>)}
      {npm && <Snippet title=".yarnrc.yml + package.json (yarn)" text={`npmScopes:\n  buf:\n    npmRegistryServer: "https://${HOST}/gen/npm/v1/"\n    npmAuthToken: "\${BSR_TOKEN}"\n\n"${npm.name}": "${npm.version}"`} />}
      <div className="card"><h3>Packages at {commit ? short(commit.id) : 'this module’s latest commit'}</h3>
        {pkgs.length ? <table className="table"><thead><tr><th>Plugin</th><th>Runtime</th><th>Package</th><th>Version</th></tr></thead><tbody>
          {pkgs.map((p) => <tr key={`${p.name}@${p.version}`}><td>{p.plugin}</td><td className="muted">{p.runtime ?? '—'}</td><td className="mono">{p.name}</td><td className="mono">{p.version}</td></tr>)}</tbody></table>
          : <p className="muted">Packages are being built; they appear a minute after a push.</p>}
        <p className="muted small">Tools sign in with a registry token: <code>buf registry login {HOST}</code> writes it to <code>~/.netrc</code>, which uv and pip read; yarn reads <code>BSR_TOKEN</code>.</p>
      </div>
      {mod.copied.length > 0 && (
        <div className="card"><h3>Versions copied from buf.build</h3>
          <p className="muted small">The exact files consumers pinned on buf.build before the move, byte for byte, so their lockfiles keep working. They belong to buf.build's commits, not to a commit here.</p>
          <table className="table"><thead><tr><th>Package</th><th>Version</th></tr></thead><tbody>
            {mod.copied.map((p) => <tr key={p.name + p.version}><td className="mono">{p.name}</td><td className="mono">{p.version}</td></tr>)}</tbody></table>
        </div>
      )}
    </div>
  );
}

// --- files at a commit -----------------------------------------------------------------------------------------------

function Files({ org, name, at, file }: { org: string; name: string; at: string; file: string | null }) {
  const [data, setData] = useState<CommitData | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { setData(null); setError(''); void call<CommitData>('GET', `/api/modules/${encodeURIComponent(name)}/commits/${encodeURIComponent(at)}`).then((r) => (r.data ? setData(r.data) : setError(r.error ?? ''))); }, [name, at]);
  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  const current = file ?? data.files.find((f) => /(^|\/)(buf|README)\.md$/i.test(f) === false && f.endsWith('.proto')) ?? data.files[0] ?? null;
  return (
    <div className="files">
      <aside className="tree" aria-label="Files">
        <div className="commit-card">
          <div><span className="mono strong">{short(data.commit.id)}</span>{data.commit.labels.map((l) => <span key={l} className="pill">{l}</span>)}</div>
          <div className="muted small">{ago(data.commit.created_at)}{data.commit.created_by ? ` · ${data.commit.created_by}` : ''}{data.commit.source_control_url && <> · <a href={data.commit.source_control_url} target="_blank" rel="noreferrer">source ↗</a></>}</div>
          {data.deps.length > 0 && <div className="small">Depends on {data.deps.map((d, i) => <span key={d.module}>{i ? ', ' : ''}<Link href={`/${org}/${d.module}/commits/${d.commit_id}`} className="mono">{d.module}</Link></span>)}</div>}
        </div>
        <Tree paths={data.files} current={current} href={(p) => commitHref(org, name, at, p)} />
      </aside>
      <section className="viewer" aria-label={current ?? 'File'}>{current ? <Source module={name} at={at} path={current} /> : <p className="muted pad">This commit has no files.</p>}</section>
    </div>
  );
}

type Node = { name: string; path: string; children: Node[] };
function Tree({ paths, current, href }: { paths: string[]; current: string | null; href: (p: string) => string }) {
  const root = useMemo(() => {
    const r: Node = { name: '', path: '', children: [] };
    for (const p of paths) {
      let at = r; const parts = p.split('/');
      parts.forEach((part, i) => {
        let next = at.children.find((c) => c.name === part);
        if (!next) { next = { name: part, path: parts.slice(0, i + 1).join('/'), children: [] }; at.children.push(next); }
        at = next;
      });
    }
    // fold single-child folders (acme/orders/v1/…) into one row
    const fold = (n: Node): Node => {
      n.children = n.children.map(fold).sort((a, b) => (a.children.length ? 0 : 1) - (b.children.length ? 0 : 1) || a.name.localeCompare(b.name));
      if (n.name && n.children.length === 1 && n.children[0]!.children.length) return { ...n.children[0]!, name: `${n.name}/${n.children[0]!.name}` };
      return n;
    };
    return fold(r);
  }, [paths]);
  const render = (n: Node, depth: number): ReactNode => n.children.length
    ? <li key={n.path}><span className="dir" style={{ paddingLeft: 14 + depth * 14 }}>{n.name}/</span><ul>{n.children.map((c) => render(c, depth + 1))}</ul></li>
    : <li key={n.path}><Link href={href(n.path)} className={n.path === current ? 'file on' : 'file'}><span style={{ paddingLeft: depth * 14 }}>{n.name}</span></Link></li>;
  return <ul className="tree-list">{root.children.map((c) => render(c, 0))}</ul>;
}

const KEYWORDS = /^(syntax|edition|package|import|public|weak|option|message|enum|service|rpc|returns|stream|oneof|map|reserved|extend|extensions|to|max|repeated|optional|required|group|true|false)$/;
const TYPES = /^(double|float|int32|int64|uint32|uint64|sint32|sint64|fixed32|fixed64|sfixed32|sfixed64|bool|string|bytes)$/;
function highlight(line: string, state: { comment: boolean }): ReactNode[] {
  const out: ReactNode[] = [];
  let i = 0, k = 0;
  const push = (cls: string | null, text: string) => out.push(cls ? <span key={k++} className={cls}>{text}</span> : text);
  while (i < line.length) {
    if (state.comment) {
      const end = line.indexOf('*/', i);
      push('c', end < 0 ? line.slice(i) : line.slice(i, end + 2)); if (end < 0) return out; state.comment = false; i = end + 2; continue;
    }
    const rest = line.slice(i);
    if (rest.startsWith('//')) { push('c', rest); break; }
    if (rest.startsWith('/*')) { state.comment = true; continue; }
    const str = rest.match(/^"(?:[^"\\]|\\.)*"?|^'(?:[^'\\]|\\.)*'?/);
    if (str) { push('s', str[0]); i += str[0].length; continue; }
    const num = rest.match(/^\b\d+\b/);
    if (num) { push('n', num[0]); i += num[0].length; continue; }
    const word = rest.match(/^[A-Za-z_][A-Za-z0-9_.]*/);
    if (word) { push(KEYWORDS.test(word[0]) ? 'k' : TYPES.test(word[0]) ? 't' : null, word[0]); i += word[0].length; continue; }
    push(null, rest[0]!); i += 1;
  }
  return out;
}

function Source({ module, at, path }: { module: string; at: string; path: string }) {
  const [text, setText] = useState<string | null>(null);
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    setText(null);
    void fetch(`/api/modules/${encodeURIComponent(module)}/commits/${encodeURIComponent(at)}/raw/${path.split('/').map(encodeURIComponent).join('/')}`)
      .then((r) => (r.status === 401 ? (location.assign(`/auth/sign-in?return_to=${encodeURIComponent(location.pathname)}`), '') : r.ok ? r.text() : `Couldn’t load this file (${r.status}).`)).then(setText);
  }, [module, at, path]);
  useEffect(() => { const on = () => setHash(location.hash); addEventListener('hashchange', on); return () => removeEventListener('hashchange', on); }, []);
  useEffect(() => { if (text && hash) document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'center' }); }, [text, hash]);
  const lines = useMemo(() => { const st = { comment: false }; return (text ?? '').replace(/\n$/, '').split('\n').map((l) => highlight(l, st)); }, [text]);
  return (
    <>
      <div className="viewer-head"><span className="mono">{path}</span>{text !== null && <span className="muted small">{lines.length} lines</span>}{text !== null && <Copy text={text} />}</div>
      {text === null ? <p className="muted pad">Loading…</p> : (
        <div className="code" role="table">{lines.map((l, i) => (
          <div key={i} id={`L${i + 1}`} className={hash === `#L${i + 1}` ? 'line hl' : 'line'} role="row">
            <a className="ln" href={`#L${i + 1}`} aria-label={`Line ${i + 1}`}>{i + 1}</a><code>{l}</code>
          </div>))}
        </div>
      )}
    </>
  );
}
