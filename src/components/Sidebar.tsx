import { useState } from 'react';
import { api, guard, newProject, openProject, refreshProjects, setState, useStore, openMake, openScan } from '../lib/state';
import { Icon } from './Icon';
import { ago } from '../lib/time';
import type { ProjectSummary } from '../../shared/types';


export function Sidebar() {
  const projects = useStore((s) => s.projects);
  const current = useStore((s) => s.projectId);
  const collapsed = useStore((s) => s.sidebarCollapsed);
  const [menu, setMenu] = useState<{ p: ProjectSummary; x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  if (collapsed) return <aside className="sidebar" />;
  // keep the menu (≈220×165) inside the window
  const openMenu = (p: ProjectSummary, x: number, y: number) =>
    setMenu({ p, x: Math.min(x, window.innerWidth - 232), y: Math.min(y, window.innerHeight - 175) });
  const pinned = projects.filter((p) => p.pinned);
  const rest = projects.filter((p) => !p.pinned);

  const row = (p: ProjectSummary) => (
    <div
      key={p.id}
      className={`proj ${p.id === current ? 'active' : ''}`}
      role="button"
      onClick={() => openProject(p.id)}
      onContextMenu={(e) => {
        e.preventDefault();
        openMenu(p, e.clientX, e.clientY);
      }}
    >
      <div className="thumb">{p.thumbnail ? <img src={`${api().system.fileUrl(p.thumbnail)}?v=${p.thumbAt ?? 0}`} alt="" draggable={false} /> : <Icon name="cube" size={20} />}</div>
      <div className="meta">
        {renaming === p.id ? (
          <input
            className="input"
            style={{ height: 26 }}
            autoFocus
            defaultValue={p.name}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={async (e) => {
              if (e.key === 'Enter') {
                await guard(() => api().projects.update(p.id, { name: (e.target as HTMLInputElement).value || p.name }));
                setRenaming(null);
                refreshProjects();
                if (p.id === current) openProject(p.id);
              }
              if (e.key === 'Escape') setRenaming(null);
            }}
            onBlur={() => setRenaming(null)}
          />
        ) : (
          <div className="name">{p.name}</div>
        )}
        <div className="sub">
          {p.versions} model{p.versions === 1 ? '' : 's'} · {ago(p.updatedAt)}
        </div>
      </div>
      <button
        className="more"
        title="Rename, pin or delete"
        onClick={(e) => {
          e.stopPropagation();
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          openMenu(p, r.left, r.bottom + 4);
        }}
      >
        <Icon name="dots" size={16} />
      </button>
    </div>
  );

  return (
    <aside className="sidebar">
      <div className="sidebar-head drag-region">
        <div className="sidebar-title">Forge</div>
        <button className="new-btn no-drag" onClick={() => newProject()}>
          <Icon name="plus" size={16} /> New project
        </button>
        <button className="new-btn no-drag" onClick={() => setState({ generateOpen: true })} style={{ marginTop: 2 }}>
          <Icon name="sparkle" size={16} /> Image to 3D
        </button>
        <div className="side-section no-drag" style={{ marginTop: 10 }}>Make</div>
        {(
          [
            ['cube', 'Parametric part', () => openMake('parts')],
            ['grid', 'Gridfinity, signs & decor', () => openMake('makers')],
            ['palette', 'Photo painting', () => openMake('photo')],
            ['phone', 'Scan an object', () => openScan()],
            ['layers', 'Tune a filament', () => setState({ settingsOpen: 'filament' })],
          ] as [string, string, () => void][]
        ).map(([icon, label, go]) => (
          <button key={label} className="new-btn no-drag" onClick={go} style={{ marginTop: 2 }}>
            <Icon name={icon} size={16} /> {label}
          </button>
        ))}
      </div>
      <div className="side-list">
        {pinned.length > 0 && (
          <>
            <div className="side-section">
              <Icon name="pinTop" size={13} /> Pinned
            </div>
            {pinned.map(row)}
          </>
        )}
        <div className="side-section">Projects</div>
        {rest.length === 0 && pinned.length === 0 && (
          <div style={{ padding: '6px 10px', color: 'var(--ink-3)', fontSize: 12.5 }}>No projects yet. Drop an image in the chat to start one.</div>
        )}
        {rest.map(row)}
      </div>
      {menu && (
        <>
          <div style={{ position: 'fixed', inset: 0, zIndex: 29 }} onClick={() => setMenu(null)} />
          <div className="menu" style={{ position: 'fixed', left: menu.x, top: menu.y }}>
            <button className="item" onClick={() => (setRenaming(menu.p.id), setMenu(null))}>
              <Icon name="comment" size={15} /> Rename
            </button>
            <button
              className="item"
              onClick={async () => {
                await api().projects.update(menu.p.id, { pinned: !menu.p.pinned });
                setMenu(null);
                refreshProjects();
              }}
            >
              <Icon name="pinTop" size={15} /> {menu.p.pinned ? 'Unpin' : 'Pin'}
            </button>
            <button className="item" onClick={() => (api().projects.reveal(menu.p.id), setMenu(null))}>
              <Icon name="folder" size={15} /> Show in Finder
            </button>
            <hr />
            <button
              className="item"
              style={{ color: 'var(--bad)' }}
              onClick={async () => {
                const p = menu.p;
                setMenu(null);
                if (!confirm(`Delete "${p.name}"? It moves to the Trash, so you can still restore it from Finder.`)) return;
                await guard(() => api().projects.trash(p.id));
                await refreshProjects();
                if (p.id === current) setState({ projectId: null, project: null, messages: [] });
              }}
            >
              <Icon name="trash" size={15} /> Delete project
            </button>
          </div>
        </>
      )}
    </aside>
  );
}
