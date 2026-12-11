import {
  CalendarClock,
  CircleHelp,
  Download,
  MessagesSquare,
  Settings,
  UsersRound,
} from 'lucide-react';
import { useT } from './i18n.ts';
import type { ServiceIdentity } from '@cc-desk-tunnel/protocol';
import { IdentityMark } from './identity.tsx';
import type { MenuPosition } from './ui.tsx';

export type Page = 'chat' | 'schedules' | 'settings' | 'help';

// The narrow column of pages at the window's left edge. The update button is there only when there is
// something to install.
export default function Rail({
  page,
  schedules = true,
  go,
  update,
  openUpdate,
  openSettings,
  accountPool,
  identity,
}: {
  page: Page;
  schedules?: boolean;
  go: (page: Page) => void;
  update: string | null;
  openUpdate: (position: MenuPosition) => void;
  openSettings: (position: MenuPosition) => void;
  accountPool?: () => void;
  // The service this window is connected to, at the top: its identity when published.
  identity?: {
    identity: ServiceIdentity | null;
    label: string;
    open: (position: MenuPosition) => void;
  };
}) {
  const t = useT();
  const beside = (element: HTMLElement): MenuPosition => {
    const box = element.getBoundingClientRect();
    return { x: box.right + 6, y: box.bottom, above: true };
  };
  return (
    <nav className="rail" aria-label={t('nav:pages')}>
      <button
        type="button"
        title={t('nav:page.sessions')}
        aria-label={t('nav:page.sessions')}
        aria-current={page === 'chat' ? 'page' : undefined}
        onClick={() => go('chat')}
      >
        <MessagesSquare />
      </button>
      {schedules && (
        <button
          type="button"
          title={t('nav:page.schedules')}
          aria-label={t('nav:page.schedules')}
          aria-current={page === 'schedules' ? 'page' : undefined}
          onClick={() => go('schedules')}
        >
          <CalendarClock />
        </button>
      )}
      <span className="rail-space" />
      {identity && (
        <button
          type="button"
          className="rail-identity"
          title={identity.identity?.name ?? identity.label}
          aria-label={t('nav:identity.button', { name: identity.identity?.name ?? identity.label })}
          onClick={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            identity.open({ x: box.right + 6, y: box.top });
          }}
        >
          <IdentityMark identity={identity.identity} label={identity.label} />
        </button>
      )}
      {accountPool && (
        <button
          type="button"
          title="Claude 账号池"
          aria-label="Claude 账号池"
          onClick={accountPool}
        >
          <UsersRound />
        </button>
      )}
      {update && (
        <button
          type="button"
          className="rail-update"
          title={update}
          aria-label={t('nav:page.update')}
          aria-haspopup="menu"
          onClick={(event) => openUpdate(beside(event.currentTarget))}
        >
          <Download />
        </button>
      )}
      <button
        type="button"
        title={t('nav:page.help')}
        aria-label={t('nav:page.help')}
        aria-current={page === 'help' ? 'page' : undefined}
        onClick={() => go('help')}
      >
        <CircleHelp />
      </button>
      <button
        type="button"
        title={t('nav:page.settings')}
        aria-label={t('nav:page.settings')}
        aria-haspopup="menu"
        aria-current={page === 'settings' ? 'page' : undefined}
        onClick={(event) => openSettings(beside(event.currentTarget))}
      >
        <Settings />
      </button>
    </nav>
  );
}
