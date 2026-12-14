import { useEffect, useState, type MouseEvent } from 'react';
import { api, ApiError, messageOf, type AdminUser } from './api';
import { Notice } from './components/Notice';
import { Access } from './pages/Access';
import { Audit } from './pages/Audit';
import { Dashboard } from './pages/Dashboard';
import { Imports } from './pages/Imports';
import { Legacy } from './pages/Legacy';
import { Login } from './pages/Login';
import { PublicKeys } from './pages/PublicKeys';
import { Sources } from './pages/Sources';
import { setSession, useSession } from './session';

const ROUTES = [
  { path: '/', label: 'Cruscotto', Page: Dashboard },
  { path: '/fonti', label: 'Fonti', Page: Sources },
  { path: '/import', label: 'Import', Page: Imports },
  { path: '/chiavi', label: 'Chiavi pubbliche', Page: PublicKeys },
  { path: '/accessi', label: 'Accessi non autorizzati', Page: Access },
  { path: '/legacy', label: 'Client legacy', Page: Legacy },
  { path: '/audit', label: 'Audit', Page: Audit },
] as const;

function usePath(): [string, (p: string) => void] {
  const [path, setPath] = useState(window.location.pathname);
  useEffect(() => {
    const onPop = () => setPath(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const navigate = (p: string) => {
    if (p !== window.location.pathname) window.history.pushState(null, '', p);
    setPath(p);
  };
  return [path, navigate];
}

function Shell({ user }: { user: AdminUser }) {
  const [path, navigate] = usePath();
  const route = ROUTES.find((r) => r.path === path) ?? ROUTES[0];

  useEffect(() => {
    document.title = `${route.label} — VarcoPA`;
    document.getElementById('main')?.focus();
  }, [route]);

  const go = (e: MouseEvent<HTMLAnchorElement>, p: string) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(p);
  };

  const logout = async () => {
    try {
      await api('POST', '/auth/logout');
    } finally {
      setSession(null);
    }
  };

  const { Page } = route;
  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Vai al contenuto
      </a>
      <aside className="sidebar">
        <div className="brand">
          <span className="brand__mark" aria-hidden="true" />
          VarcoPA
        </div>
        <nav aria-label="Sezioni">
          <ul>
            {ROUTES.map((r) => (
              <li key={r.path}>
                <a href={r.path} onClick={(e) => go(e, r.path)} aria-current={r === route ? 'page' : undefined}>
                  {r.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <div className="sidebar__user">
          <p>
            {user.username}
            <span className="role">{user.role === 'admin' ? 'amministratore' : 'sola lettura'}</span>
          </p>
          <button type="button" className="btn btn--on-dark" onClick={logout}>
            Esci
          </button>
          {user.version && <p className="sidebar__version">VarcoPA {user.version}</p>}
        </div>
      </aside>
      <main id="main" className="main" tabIndex={-1}>
        <Page />
      </main>
    </div>
  );
}

type Boot = 'checking' | 'ready' | { error: string };

export function App() {
  const user = useSession();
  const [boot, setBoot] = useState<Boot>('checking');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setBoot('checking');
    api<AdminUser>('GET', '/auth/me').then(
      (me) => {
        setSession(me);
        setBoot('ready');
      },
      (err: unknown) => {
        // 401: nessuna sessione → login. Altri errori: il server non risponde,
        // il login fallirebbe comunque; si mostra l'errore con "Riprova".
        if (err instanceof ApiError && err.status === 401) setBoot('ready');
        else setBoot({ error: messageOf(err) });
      },
    );
  }, [attempt]);

  if (boot === 'checking') return <p className="boot">Caricamento…</p>;
  if (typeof boot === 'object') {
    return (
      <main className="login">
        <div className="login__card">
          <h1>Server non raggiungibile</h1>
          <Notice tone="error">{boot.error}</Notice>
          <button type="button" className="btn btn--primary btn--block" onClick={() => setAttempt((a) => a + 1)}>
            Riprova
          </button>
        </div>
      </main>
    );
  }
  return user ? <Shell user={user} /> : <Login />;
}
