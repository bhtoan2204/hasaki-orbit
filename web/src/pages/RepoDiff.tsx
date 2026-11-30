import { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  FileMinus2,
  FilePen,
  FilePlus2,
  Folder,
  FolderOpen,
  Search,
} from "lucide-react";
import { Copy } from "../ui.tsx";
import { useI18n } from "../i18n/index.tsx";

type Line = {
  kind: "ctx" | "add" | "del";
  text: string;
  old?: number;
  new?: number;
  mark?: [number, number];
};
type Hunk = { header: string; lines: Line[] };
type DiffFile = {
  path: string;
  oldPath: string;
  status: "added" | "deleted" | "renamed" | "modified";
  binary: boolean;
  hunks: Hunk[];
  additions: number;
  deletions: number;
};
type TreeNode = { name: string; path: string; dirs: TreeNode[]; files: number[] };

/** Files whose diff is longer than this start collapsed. */
const LARGE_DIFF_LINES = 400;

export function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let f: DiffFile | null = null;
  let h: Hunk | null = null;
  let o = 0;
  let n = 0;
  for (const raw of text.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(raw);
      f = {
        path: m?.[2] ?? raw.slice(11),
        oldPath: m?.[1] ?? "",
        status: "modified",
        binary: false,
        hunks: [],
        additions: 0,
        deletions: 0,
      };
      files.push(f);
      h = null;
      continue;
    }
    if (!f) continue;
    const hm = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hm) {
      o = Number(hm[1]);
      n = Number(hm[2]);
      h = { header: raw, lines: [] };
      f.hunks.push(h);
      continue;
    }
    if (!h) {
      if (raw.startsWith("new file mode")) f.status = "added";
      else if (raw.startsWith("deleted file mode")) f.status = "deleted";
      else if (raw.startsWith("rename from ")) {
        f.status = "renamed";
        f.oldPath = raw.slice(12);
      } else if (raw.startsWith("rename to ")) f.path = raw.slice(10);
      else if (raw.startsWith("Binary files")) f.binary = true;
      continue;
    }
    if (raw.startsWith("+")) {
      h.lines.push({ kind: "add", text: raw.slice(1), new: n++ });
      f.additions++;
    } else if (raw.startsWith("-")) {
      h.lines.push({ kind: "del", text: raw.slice(1), old: o++ });
      f.deletions++;
    } else if (raw.startsWith(" "))
      h.lines.push({ kind: "ctx", text: raw.slice(1), old: o++, new: n++ });
  }
  for (const file of files) for (const hunk of file.hunks) markChangedPairs(hunk.lines);
  return files;
}

/** A run of N removed lines followed by N added lines is a line-by-line edit: mark what changed inside each pair. */
function markChangedPairs(lines: Line[]) {
  for (let i = 0; i < lines.length;) {
    if (lines[i].kind !== "del") {
      i++;
      continue;
    }
    let d = i;
    while (d < lines.length && lines[d].kind === "del") d++;
    let a = d;
    while (a < lines.length && lines[a].kind === "add") a++;
    if (d - i === a - d) for (let k = 0; k < d - i; k++) markPair(lines[i + k], lines[d + k]);
    i = a;
  }
}

function markPair(del: Line, add: Line) {
  const s = del.text;
  const t = add.text;
  let p = 0;
  while (p < s.length && p < t.length && s[p] === t[p]) p++;
  let q = 0;
  while (q < s.length - p && q < t.length - p && s[s.length - 1 - q] === t[t.length - 1 - q]) q++;
  if (p + q === 0) return;
  del.mark = [p, s.length - q];
  add.mark = [p, t.length - q];
}

function buildTree(files: DiffFile[], visible: number[]): TreeNode {
  const root: TreeNode = { name: "", path: "", dirs: [], files: [] };
  for (const i of visible) {
    const parts = files[i].path.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      let next = node.dirs.find((d) => d.name === part);
      if (!next) {
        next = { name: part, path: node.path ? `${node.path}/${part}` : part, dirs: [], files: [] };
        node.dirs.push(next);
      }
      node = next;
    }
    node.files.push(i);
  }
  const compact = (node: TreeNode): TreeNode => {
    node.dirs = node.dirs.map(compact);
    if (node.name && node.dirs.length === 1 && !node.files.length) {
      const only = node.dirs[0];
      return { ...only, name: `${node.name}/${only.name}` };
    }
    return node;
  };
  return compact(root);
}

const toggled = (set: Set<string>, key: string) => {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
};

function Stat({ add, del }: { add: number; del: number }) {
  return (
    <span className="bb-stat">
      <span className="a">+{add}</span>
      <span className="d">-{del}</span>
    </span>
  );
}

function FileIcon({ status }: { status: DiffFile["status"] }) {
  if (status === "added") return <FilePlus2 size={14} color="var(--st-ok)" />;
  if (status === "deleted") return <FileMinus2 size={14} color="var(--st-err)" />;
  return <FilePen size={14} color="var(--st-wait)" />;
}

function Code({ line }: { line: Line }) {
  const m = line.mark;
  if (!m || m[0] >= m[1]) return <>{line.text || " "}</>;
  return (
    <>
      {line.text.slice(0, m[0])}
      <mark>{line.text.slice(m[0], m[1])}</mark>
      {line.text.slice(m[1])}
    </>
  );
}

/** Bitbucket-style review of one repository's diff: a file tree beside one collapsible card per file. */
export function RepoDiff({ diff, id }: { diff: string; id: string }) {
  const { t } = useI18n();
  const files = useMemo(() => parseDiff(diff), [diff]);
  const [query, setQuery] = useState("");
  const [viewed, setViewed] = useState<Set<string>>(() => new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(
    () =>
      new Set(
        files
          .filter((f) => f.hunks.reduce((s, h) => s + h.lines.length, 0) > LARGE_DIFF_LINES)
          .map((f) => f.path),
      ),
  );
  const [closedDirs, setClosedDirs] = useState<Set<string>>(() => new Set());
  const [active, setActive] = useState<string | null>(null);
  if (!files.length) return <div className="muted small bb-empty">{t("ch.noDiff")}</div>;

  const q = query.trim().toLowerCase();
  const visible = files.flatMap((f, i) => (!q || f.path.toLowerCase().includes(q) ? [i] : []));
  const tree = buildTree(files, visible);
  const total = files.reduce((s, f) => ({ add: s.add + f.additions, del: s.del + f.deletions }), {
    add: 0,
    del: 0,
  });
  const anchor = (i: number) => `${id}-f${i}`;
  const open = (i: number) => {
    const path = files[i].path;
    setActive(path);
    setCollapsed((c) => {
      const next = new Set(c);
      next.delete(path);
      return next;
    });
    requestAnimationFrame(() =>
      document.getElementById(anchor(i))?.scrollIntoView({ block: "start", behavior: "smooth" }),
    );
  };
  const markViewed = (path: string) => {
    const seen = !viewed.has(path);
    setViewed(toggled(viewed, path));
    setCollapsed((c) => {
      const next = new Set(c);
      if (seen) next.add(path);
      else next.delete(path);
      return next;
    });
  };

  const renderNode = (node: TreeNode, depth: number) => (
    <>
      {node.dirs.map((d) => {
        const closed = closedDirs.has(d.path);
        return (
          <div key={d.path}>
            <button
              type="button"
              className="bb-node dir"
              style={{ paddingLeft: 10 + depth * 14 }}
              aria-expanded={!closed}
              onClick={() => setClosedDirs(toggled(closedDirs, d.path))}
            >
              {closed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
              {closed ? <Folder size={14} /> : <FolderOpen size={14} />}
              <span className="name">{d.name}</span>
            </button>
            {!closed && renderNode(d, depth + 1)}
          </div>
        );
      })}
      {node.files.map((i) => {
        const f = files[i];
        return (
          <button
            key={f.path}
            type="button"
            className={`bb-node${active === f.path ? " on" : ""}${viewed.has(f.path) ? " viewed" : ""}`}
            style={{ paddingLeft: 10 + depth * 14 + 17 }}
            title={f.path}
            onClick={() => open(i)}
          >
            <FileIcon status={f.status} />
            <span className="name">{f.path.split("/").pop()}</span>
            <Stat add={f.additions} del={f.deletions} />
          </button>
        );
      })}
    </>
  );

  return (
    <div className="bb-diff">
      <aside className="bb-tree" aria-label={t("ch.fileTree")}>
        <div className="bb-tree-tools">
          <Search size={14} />
          <input
            type="search"
            value={query}
            placeholder={t("ch.filterFiles")}
            aria-label={t("ch.filterFiles")}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="bb-tree-head">
          <span>{t("ch.viewedCount", { n: viewed.size, total: files.length })}</span>
          <Stat add={total.add} del={total.del} />
        </div>
        <div className="bb-tree-body">{renderNode(tree, 0)}</div>
      </aside>
      <div className="bb-files">
        <div className="bb-files-tools">
          <button type="button" className="ghost xs" onClick={() => setCollapsed(new Set())}>
            {t("ch.expandAll")}
          </button>
          <button
            type="button"
            className="ghost xs"
            onClick={() => setCollapsed(new Set(files.map((f) => f.path)))}
          >
            {t("ch.collapseAll")}
          </button>
        </div>
        {visible.map((i) => {
          const f = files[i];
          const shut = collapsed.has(f.path);
          return (
            <section
              key={f.path}
              id={anchor(i)}
              className={`bb-file${active === f.path ? " on" : ""}`}
            >
              <div className="bb-file-head">
                <button
                  type="button"
                  className="quiet icon xs"
                  aria-expanded={!shut}
                  aria-label={f.path}
                  onClick={() => setCollapsed(toggled(collapsed, f.path))}
                >
                  {shut ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                </button>
                <FileIcon status={f.status} />
                <span className="path">
                  {f.status === "renamed" && f.oldPath !== f.path && (
                    <span className="muted">{f.oldPath} → </span>
                  )}
                  {f.path}
                </span>
                <Copy text={f.path} />
                <Stat add={f.additions} del={f.deletions} />
                <label>
                  <input
                    type="checkbox"
                    checked={viewed.has(f.path)}
                    onChange={() => markViewed(f.path)}
                  />
                  {t("ch.viewed")}
                </label>
              </div>
              {!shut && (
                <div className="bb-code">
                  {f.binary || !f.hunks.length ? (
                    <div className="muted small bb-empty">
                      {f.binary ? t("ch.binary") : t("ch.noDiff")}
                    </div>
                  ) : (
                    <table className="bb-table">
                      <tbody>
                        {f.hunks.map((h, hi) => [
                          <tr key={`h${hi}`} className="bb-hunk">
                            <td colSpan={4}>{h.header}</td>
                          </tr>,
                          ...h.lines.map((l, li) => (
                            <tr key={`${hi}:${li}`} className={`bb-${l.kind}`}>
                              <td className="bb-ln">{l.old ?? ""}</td>
                              <td className="bb-ln">{l.new ?? ""}</td>
                              <td className="bb-sign">
                                {l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}
                              </td>
                              <td className="bb-src">
                                <Code line={l} />
                              </td>
                            </tr>
                          )),
                        ])}
                      </tbody>
                    </table>
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
