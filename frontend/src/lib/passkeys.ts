/* Passkey ceremonies: converts between the server's base64url JSON and the browser's WebAuthn API. */
import { api, setConfirmHandler, setToken } from "./api";

const toBytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const toText = (b: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

type Descriptor = { id: string; type: "public-key"; transports?: AuthenticatorTransport[] };
const descriptors = (list?: Descriptor[]) => (list || []).map((c) => ({ ...c, id: toBytes(c.id) }));

export const passkeysSupported = () => typeof window.PublicKeyCredential === "function";

function defaultName(cred: PublicKeyCredential) {
  if (cred.authenticatorAttachment !== "platform") return "Phone or security key";
  return /Windows/.test(navigator.userAgent) ? "Windows Hello" : "This device";
}

/** Create a passkey. The first one also signs the user in. */
export async function registerPasskey() {
  const { challenge_id, options } = await api.post("/api/auth/register/options");
  const cred = (await navigator.credentials.create({
    publicKey: {
      ...options,
      challenge: toBytes(options.challenge),
      user: { ...options.user, id: toBytes(options.user.id) },
      excludeCredentials: descriptors(options.excludeCredentials),
    },
  })) as PublicKeyCredential;
  const res = cred.response as AuthenticatorAttestationResponse;
  const out = await api.post<{ token?: string }>("/api/auth/register/verify", {
    challenge_id,
    name: defaultName(cred),
    credential: {
      id: cred.id, rawId: toText(cred.rawId), type: cred.type,
      response: { clientDataJSON: toText(res.clientDataJSON), attestationObject: toText(res.attestationObject) },
    },
  });
  if (out.token) setToken(out.token);
}

export async function signInWithPasskey() {
  const { challenge_id, options } = await api.post("/api/auth/login/options");
  const cred = (await navigator.credentials.get({
    publicKey: { ...options, challenge: toBytes(options.challenge), allowCredentials: descriptors(options.allowCredentials) },
  })) as PublicKeyCredential;
  const res = cred.response as AuthenticatorAssertionResponse;
  const out = await api.post<{ token: string }>("/api/auth/login/verify", {
    challenge_id,
    credential: {
      id: cred.id, rawId: toText(cred.rawId), type: cred.type,
      response: {
        clientDataJSON: toText(res.clientDataJSON), authenticatorData: toText(res.authenticatorData),
        signature: toText(res.signature), userHandle: res.userHandle ? toText(res.userHandle) : null,
      },
    },
  });
  setToken(out.token);
}

setConfirmHandler(signInWithPasskey);

/** Browser errors here are deliberately vague; say what the user can do about them. */
export function passkeyError(e: any, t: (en: string, zh: string) => string): string {
  if (e?.name === "NotAllowedError") return t("Cancelled or timed out. Try again.", "已取消或超时，请重试。");
  if (e?.name === "InvalidStateError") return t("This device already has a passkey for the app.", "此设备已有本应用的通行密钥。");
  return e?.message || String(e);
}
