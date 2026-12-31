/* Thin fetch client: passkey session token on every request, typed errors, sign-in and lock detection.
   The token lives in sessionStorage, not a cookie: cookies are sent to every port of a host, so another
   local web server on the same name would receive it. */
export const APP_HOST = "grainbuds.localhost"; // keep in step with backend/app/paths.py
const TOKEN_KEY = "fm.session";
let token: string | null = sessionStorage.getItem(TOKEN_KEY);

/* One-time key from the launcher's URL, needed to create the first passkey. Taken out of the address bar at once.
   On any other host it stays put, because main.tsx is about to redirect to APP_HOST. */
const SETUP_KEY = "fm.setup";
if (location.hostname === APP_HOST && location.hash.startsWith("#setup=")) {
  sessionStorage.setItem(SETUP_KEY, location.hash.slice(7));
  history.replaceState(null, "", location.pathname + location.search);
}
export const hasSetupKey = () => !!sessionStorage.getItem(SETUP_KEY);
let environment: string | null = null;
let onLocked: (() => void) | null = null;
let onSignedOut: (() => void) | null = null;
let confirmUser: (() => Promise<void>) | null = null;
let confirming: Promise<void> | null = null;

export class ApiError extends Error {
  status: number;
  detail: unknown;
  constructor(status: number, message: string, detail?: unknown) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

export function setToken(t: string) {
  token = t;
  sessionStorage.setItem(TOKEN_KEY, t);
  sessionStorage.removeItem(SETUP_KEY);
}
/** Asks for the passkey again when the server wants a recent check (exports, deletions, security changes). */
export function setConfirmHandler(fn: () => Promise<void>) {
  confirmUser = fn;
}
export function setSignedOutHandler(fn: () => void) {
  onSignedOut = fn;
}
export function setLockHandler(fn: () => void) {
  onLocked = fn;
}

type Params = Record<string, string | number | boolean | null | undefined | (string | number)[]>;

export function qs(params?: Params): string {
  if (!params) return "";
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v)) {
      if (v.length) u.set(k, v.join(","));
    } else u.set(k, String(v));
  }
  const s = u.toString();
  return s ? `?${s}` : "";
}

/** fetch with the session headers. Runs the passkey check and repeats the request once when the server asks for it. */
async function send(method: string, url: string, headers: Record<string, string>, body?: BodyInit): Promise<Response> {
  if (environment) headers["X-FM-Environment"] = environment;
  const go = () => {
    if (token) headers["X-FM-Token"] = token;
    return fetch(url, { method, headers, body, credentials: "same-origin" });
  };
  const r = await go();
  if (r.status !== 403 || !confirmUser) return r;
  const detail = await r.clone().json().catch(() => null);
  if (!detail?.reauth_required) return r;
  // Several requests can need the check at once; the browser allows one prompt at a time.
  confirming ??= confirmUser().finally(() => (confirming = null));
  try {
    await confirming;
  } catch {
    const zh = document.documentElement.lang.startsWith("zh");
    throw new ApiError(403, zh ? "未通过通行密钥验证，操作未执行。" : "Not confirmed with your passkey, so nothing was done.");
  }
  return go();
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  if (url.startsWith("/api/auth/register/")) headers["X-FM-Setup"] = sessionStorage.getItem(SETUP_KEY) || "";
  if (method !== "GET") window.dispatchEvent(new Event("fm-activity"));
  let r: Response;
  try {
    r = await send(method, url, headers, payload);
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw new ApiError(0, "Cannot reach the Finance Manager service. Is it running?");
  }
  if (r.status === 423) {
    onLocked?.();
    throw new ApiError(423, "Locked");
  }
  if (!r.ok) {
    let detail: unknown = undefined;
    let msg = `${r.status} ${r.statusText}`;
    try {
      const j = await r.json();
      detail = j;
      if (typeof j.detail === "string") msg = j.detail;
      else if (Array.isArray(j.detail)) msg = j.detail.map((d: { msg?: string }) => d.msg).join("; ");
    } catch {
      /* not json */
    }
    // Other 401s mean "wrong password" and are handled by the form that sent them.
    if (r.status === 401 && (detail as { auth_required?: boolean } | undefined)?.auth_required) onSignedOut?.();
    throw new ApiError(r.status, msg, detail);
  }
  const ct = r.headers.get("content-type") || "";
  if (ct.includes("application/json")) {
    const data = await r.json();
    if (url === "/api/session") environment ??= data.environment;
    return data as T;
  }
  return (await r.blob()) as unknown as T;
}

export const api = {
  get: <T = any>(url: string, params?: Params) => request<T>("GET", url + qs(params)),
  post: <T = any>(url: string, body?: unknown) => request<T>("POST", url, body ?? {}),
  put: <T = any>(url: string, body?: unknown) => request<T>("PUT", url, body ?? {}),
  patch: <T = any>(url: string, body?: unknown) => request<T>("PATCH", url, body ?? {}),
  del: <T = any>(url: string) => request<T>("DELETE", url),
  upload: <T = any>(url: string, form: FormData) => request<T>("POST", url, form),
};

/** Download a binary response (POST or GET) and save it with the server-provided filename. */
export async function download(method: "GET" | "POST", url: string, body?: unknown, fallbackName = "download") {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await send(method, url, headers, body !== undefined ? JSON.stringify(body) : undefined);
  if (!r.ok) {
    let msg = `${r.status}`;
    try {
      msg = (await r.json()).detail || msg;
    } catch {
      /* ignore */
    }
    throw new ApiError(r.status, msg);
  }
  const cd = r.headers.get("content-disposition") || "";
  const m = /filename="?([^";]+)"?/.exec(cd);
  const name = m ? m[1] : fallbackName;
  const blob = await r.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 1000);
  return name;
}
