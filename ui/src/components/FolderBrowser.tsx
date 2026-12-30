import { useEffect, useState } from "react";
import { api } from "../api/client.ts";
import type { FsBrowseResponse } from "../api/types.ts";
import { tildify } from "../lib/format.ts";

/** Pick a local folder through the daemon (`GET /api/fs/browse`). */
export function FolderBrowser({ value, onChange }: { value: string | null; onChange: (path: string) => void }) {
  const [view, setView] = useState<FsBrowseResponse | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const go = async (path?: string) => {
    setLoading(true);
    setError(null);
    try {
      const r = await api.browse(path);
      setView(r);
      setPathInput(r.currentPath);
    } catch (err) {
      setError((err as Error).message || "打不开这个文件夹");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void go(value ?? undefined);
  }, []);

  const crumbs = view ? breadcrumbs(view.currentPath, view.homePath) : [];

  return (
    <div className="folder-browser">
      <div className="fb-bar">
        <form
          className="fb-path"
          onSubmit={(e) => {
            e.preventDefault();
            void go(pathInput.trim() || undefined);
          }}
        >
          <input
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            aria-label="文件夹路径"
            spellCheck={false}
            placeholder="/home/you/projects/…"
          />
        </form>
        <button type="button" className="quiet-button" disabled={!view?.parentPath} onClick={() => view?.parentPath && void go(view.parentPath)}>
          ↑ 上一层
        </button>
        <button type="button" className="quiet-button" onClick={() => void go(view?.homePath)}>
          ⌂
        </button>
      </div>
      {crumbs.length > 0 && (
        <nav className="fb-crumbs" aria-label="路径">
          {crumbs.map((c, i) => (
            <span key={c.path}>
              {i > 0 && <span className="fb-sep">/</span>}
              <button type="button" className="fb-crumb" onClick={() => void go(c.path)}>
                {c.label}
              </button>
            </span>
          ))}
        </nav>
      )}
      {error && <p className="fb-error">{error}</p>}
      <ul className={`fb-list${loading ? " is-loading" : ""}`}>
        {view?.entries.length === 0 && <li className="fb-empty">这里没有子文件夹</li>}
        {view?.entries.map((e) => (
          <li key={e.path}>
            <button type="button" className="fb-entry" onClick={() => void go(e.path)}>
              <span className="fb-name">{e.name}</span>
              {e.isGitRepo && <span className="badge git">git</span>}
            </button>
          </li>
        ))}
      </ul>
      {view && (
        <div className="fb-choose">
          <span className="muted">{value === view.currentPath ? "已选：" : "当前："}{tildify(view.currentPath, view.homePath)}</span>
          <button type="button" className="ink-button" disabled={value === view.currentPath} onClick={() => onChange(view.currentPath)}>
            {value === view.currentPath ? "就摊开这个 ✓" : "摊开这个文件夹"}
          </button>
        </div>
      )}
    </div>
  );
}

function breadcrumbs(path: string, home: string): Array<{ label: string; path: string }> {
  const out: Array<{ label: string; path: string }> = [];
  let rest = path;
  let base = "";
  if (home && (path === home || path.startsWith(home + "/"))) {
    out.push({ label: "~", path: home });
    base = home;
    rest = path.slice(home.length);
  } else {
    out.push({ label: "/", path: "/" });
  }
  for (const seg of rest.split("/").filter(Boolean)) {
    base = base === "/" || base === "" ? `${base === "/" ? "" : base}/${seg}` : `${base}/${seg}`;
    out.push({ label: seg, path: base });
  }
  return out;
}
