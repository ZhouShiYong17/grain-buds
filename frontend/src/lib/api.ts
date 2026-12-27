/* Thin fetch client: session token for state-changing requests, typed errors, lock detection. */
let token: string | null = null;
let environment: string | null = null;
let onLocked: (() => void) | null = null;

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
}
export function setLockHandler(fn: () => void) {
  onLocked = fn;
}

async function refreshToken() {
  const r = await fetch("/api/session", { credentials: "same-origin" });
  if (r.ok) token = (await r.json()).token;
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

async function request<T>(method: string, url: string, body?: unknown, retry = true): Promise<T> {
  const headers: Record<string, string> = {};
  if (environment) headers["X-FM-Environment"] = environment;
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  if (method !== "GET" && token) headers["X-FM-Token"] = token;
  if (method !== "GET") window.dispatchEvent(new Event("fm-activity"));
  let r: Response;
  try {
    r = await fetch(url, { method, headers, body: payload, credentials: "same-origin" });
  } catch {
    throw new ApiError(0, "Cannot reach the Finance Manager service. Is it running?");
  }
  if (r.status === 423) {
    onLocked?.();
    throw new ApiError(423, "Locked");
  }
  if (r.status === 403 && retry && method !== "GET") {
    await refreshToken();
    return request<T>(method, url, body, false);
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
  if (environment) headers["X-FM-Environment"] = environment;
  if (method !== "GET" && token) headers["X-FM-Token"] = token;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await fetch(url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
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
