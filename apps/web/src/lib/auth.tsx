import { createContext, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { api, getToken, postJson, setToken } from "./api";
import type { Session } from "./types";
import { forgetPushDevice, handOverPushDevice } from "./push";

type AuthContextValue = {
  token: string | null;
  session: Session | null;
  loading: boolean;
  login: (username: string, password: string, companyId?: string) => Promise<any>;
  demoLogin: (profile: string) => Promise<void>;
  logout: () => void;
  refresh: () => Promise<void>;
  switchCompany: (companyId: string, options?: { stay?: boolean }) => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [token, setTokenState] = useState<string | null>(() => getToken());
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(Boolean(token));

  const applyToken = (newToken: string | null) => {
    setToken(newToken);
    setTokenState(newToken);
  };

  async function refresh() {
    if (!getToken()) {
      setSession(null);
      setLoading(false);
      return;
    }
    try {
      const result = await api<{ success: true; session: Session }>("/api/session");
      setSession(result.session);
    } catch {
      applyToken(null);
      setSession(null);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    refresh();
  }, []);

  async function login(username: string, password: string, companyId?: string) {
    const result = await postJson<any>("/api/auth/login", { username, password, companyId });
    if (result.needsCompany) return result;
    if (result.session?.user?.id) handOverPushDevice(result.session.user.id);
    applyToken(result.token);
    setSession(result.session);
    return result;
  }

  async function demoLogin(profile: string) {
    const result = await postJson<any>("/api/auth/demo", { profile });
    if (result.session?.user?.id) handOverPushDevice(result.session.user.id);
    applyToken(result.token);
    setSession(result.session);
  }

  /**
   * Move to another company. This phone stops getting the old company's calls first (it can be turned on again in the
   * new one). Then the page reloads, so nothing from the old company stays on screen or in the live connection.
   */
  async function switchCompany(companyId: string, options: { stay?: boolean } = {}) {
    const result = await postJson<any>("/api/auth/switch-company", { companyId });
    if (!result.token) throw new Error("That company couldn't be opened.");
    forgetPushDevice();
    applyToken(result.token);
    // stay: reopen the same page in the new company (Admin's Company field), else the new company's home page
    window.location.assign(options.stay ? window.location.pathname : result.session?.homePath ?? "/");
  }

  function logout() {
    // This device stops getting this person's calls (a shared phone shouldn't buzz for the last user)
    forgetPushDevice();
    applyToken(null);
    setSession(null);
  }

  const value = useMemo(() => ({ token, session, loading, login, demoLogin, logout, refresh, switchCompany }), [token, session, loading]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used inside AuthProvider");
  return value;
}
