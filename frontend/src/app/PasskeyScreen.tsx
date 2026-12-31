/* Shown before anything else: create the first passkey, or sign in with an existing one. */
import { Fingerprint, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/core";
import { hasSetupKey } from "@/lib/api";
import { passkeyError, passkeysSupported, registerPasskey, signInWithPasskey } from "@/lib/passkeys";
import { useT } from "@/lib/store";

export function PasskeyScreen({ registered, onDone }: { registered: boolean; onDone: () => Promise<void> }) {
  const t = useT();
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const supported = passkeysSupported();
  const wrongDoor = !registered && !hasSetupKey();
  const go = async () => {
    setBusy(true);
    setErr("");
    try {
      await (registered ? signInWithPasskey() : registerPasskey());
      await onDone();
    } catch (e) {
      setErr(passkeyError(e, t));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex h-full items-center justify-center bg-bg p-4">
      <Card className="w-full max-w-[400px] p-6">
        <div className="mb-4 flex size-11 items-center justify-center rounded-lg bg-primary-soft text-primary"><Fingerprint className="size-5" /></div>
        <h1 className="text-lg font-semibold">{registered ? t("Sign in to Finance Manager", "登录财务管家") : t("Protect your ledger with a passkey", "使用通行密钥保护您的账本")}</h1>
        <p className="mt-1 text-[13px] text-fg-3">
          {registered
            ? t("Confirm it's you with Windows Hello, your phone or a security key.", "使用 Windows Hello、手机或安全密钥确认身份。")
            : t("Create one with Windows Hello, your phone or a security key. The app will ask for it each time you open it, so other programs can't read your data through it.", "使用 Windows Hello、手机或安全密钥创建。每次打开应用时都需要验证，其他程序无法通过本应用读取您的数据。")}
        </p>
        {err && <p className="mt-3 text-[13px] text-danger" role="alert">{err}</p>}
        {wrongDoor && <p className="mt-3 text-[13px] text-danger" role="alert">{t("To create the first passkey, open the app with Start Finance Manager.bat. This stops other programs from registering their own.", "请通过 Start Finance Manager.bat 打开应用来创建第一个通行密钥，以防其他程序抢先注册。")}</p>}
        {!supported && <p className="mt-3 text-[13px] text-danger" role="alert">{t("This browser doesn't support passkeys. Open the app in a current version of Edge, Chrome or Firefox.", "此浏览器不支持通行密钥。请使用新版 Edge、Chrome 或 Firefox 打开。")}</p>}
        <Button variant="primary" className="mt-4 w-full" autoFocus loading={busy} disabled={!supported || wrongDoor} onClick={go}>
          {registered ? t("Sign in with passkey", "使用通行密钥登录") : t("Create passkey", "创建通行密钥")}
        </Button>
        <p className="mt-4 flex items-start gap-1.5 text-[11.5px] text-fg-3">
          <ShieldCheck className="mt-px size-3.5 shrink-0" />
          {registered
            ? t("Lost your passkey? See Troubleshooting in the README.", "通行密钥丢失？请参阅 README 的疑难解答部分。")
            : t("Your fingerprint, face or PIN never leaves your device. You can add a second passkey later in Settings.", "您的指纹、面容或 PIN 不会离开设备。之后可在设置中添加第二个通行密钥。")}
        </p>
      </Card>
    </div>
  );
}
