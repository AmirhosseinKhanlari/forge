import { setState, useStore } from '../lib/state';
import { Icon } from './Icon';

export function Rail() {
  const collapsed = useStore((s) => s.sidebarCollapsed);
  const keys = useStore((s) => s.keys);
  const generateOpen = useStore((s) => s.generateOpen);
  const noKeys = keys.length > 0 && !keys.some((k) => k.set && k.name !== 'openai');
  return (
    <nav className="rail drag-region">
      <div className="logo no-drag" title="Forge">
        <Icon name="flame" size={20} stroke={2} />
      </div>
      <button className={`rail-btn no-drag ${!generateOpen ? 'active' : ''}`} title="Chat" onClick={() => setState({ generateOpen: false })}>
        <Icon name="chat" />
      </button>
      <button className={`rail-btn no-drag ${generateOpen ? 'active' : ''}`} title="Generate (image or text to 3D)" onClick={() => setState({ generateOpen: true })}>
        <Icon name="sparkle" />
      </button>
      <button className="rail-btn no-drag" title="Projects" onClick={() => setState({ sidebarCollapsed: !collapsed })}>
        <Icon name="sidebar" />
      </button>
      <button className="rail-btn no-drag" title="Printer" onClick={() => setState({ settingsOpen: 'printer' })}>
        <Icon name="printer" />
      </button>
      <div className="spacer" />
      <button className="rail-btn no-drag" title="API keys" onClick={() => setState({ settingsOpen: 'keys' })}>
        <Icon name="key" />
        {noKeys && <span className="dot" />}
      </button>
      <button className="rail-btn no-drag" title="Settings" onClick={() => setState({ settingsOpen: 'general' })}>
        <Icon name="settings" />
      </button>
    </nav>
  );
}
