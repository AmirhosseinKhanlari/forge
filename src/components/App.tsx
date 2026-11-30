import { useEffect, useRef, useState } from 'react';
import { boot, setState, useStore } from '../lib/state';
import { Rail } from './Rail';
import { Sidebar } from './Sidebar';
import { ChatPanel } from './ChatPanel';
import { Viewer } from './Viewer';
import { SettingsModal } from './SettingsModal';

export function App() {
  const collapsed = useStore((s) => s.sidebarCollapsed);
  const toasts = useStore((s) => s.toasts);
  const lightbox = useStore((s) => s.lightbox);
  const settingsOpen = useStore((s) => s.settingsOpen);
  const phone = useStore((s) => s.phone);
  const [chatW, setChatW] = useState(() => Number(localStorage.getItem('forge.chatW')) || 560);
  const dragging = useRef(false);

  useEffect(() => {
    boot();
  }, []);

  useEffect(() => {
    const move = (e: MouseEvent) => {
      if (!dragging.current) return;
      const left = (collapsed ? 60 : 324);
      const w = Math.max(400, Math.min(window.innerWidth - left - 420, e.clientX - left));
      setChatW(w);
    };
    const up = () => {
      if (dragging.current) {
        dragging.current = false;
        document.body.style.cursor = '';
        localStorage.setItem('forge.chatW', String(chatW));
      }
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    return () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
  }, [collapsed, chatW]);

  return (
    <>
      <div className={`app ${collapsed ? 'sidebar-collapsed' : ''}`} style={{ ['--chat-w' as any]: `${chatW}px` }}>
        <Rail />
        <Sidebar />
        <ChatPanel />
        <div
          className="splitter"
          onMouseDown={() => {
            dragging.current = true;
            document.body.style.cursor = 'col-resize';
          }}
        />
        <Viewer />
      </div>
      {settingsOpen && <SettingsModal />}
      {phone && (
        <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && (window.forge.printer.phoneStop(), setState({ phone: null }))}>
          <div className="modal" style={{ width: 380, flexDirection: 'column', padding: 24, textAlign: 'center' }}>
            <h2 style={{ margin: 0, fontSize: 17 }}>Send photos from your phone</h2>
            <p style={{ color: 'var(--ink-3)', fontSize: 12.5 }}>Scan with your iPhone camera (same Wi-Fi). Photos go straight into this project.</p>
            <div className="qr" dangerouslySetInnerHTML={{ __html: phone.qrSvg }} />
            <div className="selectable" style={{ fontSize: 11, color: 'var(--ink-3)', wordBreak: 'break-all' }}>{phone.url}</div>
            <button className="btn" style={{ marginTop: 14, alignSelf: 'center' }} onClick={() => (window.forge.printer.phoneStop(), setState({ phone: null }))}>
              Done
            </button>
          </div>
        </div>
      )}
      <div className="toast-stack">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind ?? ''}`}>
            {t.text}
          </div>
        ))}
      </div>
      {lightbox && (
        <div className="lightbox" onClick={() => setState({ lightbox: null })}>
          <img src={lightbox} />
        </div>
      )}
    </>
  );
}
