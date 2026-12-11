import { useId, useState, type FormEvent } from 'react';
import { api, messageOf } from '../api';
import { Notice } from '../components/Notice';
import { setSession, type AdminUser } from '../session';

export function Login() {
  const id = useId();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const user = await api<AdminUser>('POST', '/auth/login', { username: username.trim(), password }, { sessionExpiry: false });
      setPassword('');
      setSession(user);
    } catch (err) {
      setError(messageOf(err));
      setBusy(false);
    }
  };

  return (
    <main className="login">
      <form className="login__card" onSubmit={submit} aria-labelledby={`${id}-t`}>
        <div className="brand brand--dark" aria-hidden="true">
          <span className="brand__mark" />
          VarcoPA
        </div>
        <h1 id={`${id}-t`}>Accesso alla console</h1>
        <p className="muted">Credenziali del dominio comunale.</p>
        <div className="field">
          <label htmlFor={`${id}-u`}>Utente</label>
          <input id={`${id}-u`} autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required maxLength={256} />
        </div>
        <div className="field">
          <label htmlFor={`${id}-p`}>Password</label>
          <input id={`${id}-p`} type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required maxLength={1024} />
        </div>
        {error && <Notice tone="error">{error}</Notice>}
        <button type="submit" className="btn btn--primary btn--block" disabled={busy}>
          Accedi
        </button>
      </form>
    </main>
  );
}
