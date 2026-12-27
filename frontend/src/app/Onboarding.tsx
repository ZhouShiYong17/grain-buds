/* First-run welcome: language/theme, privacy explanation, choose own data or demo. */
import { FlaskConical, HardDrive, Lock, ShieldCheck, Sparkles, Upload } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { Card } from "@/components/ui/core";
import { api } from "@/lib/api";
import { useApp, useT, type Lang, type Theme } from "@/lib/store";

export function Onboarding({ onDone, setLang, setTheme }: { onDone: () => void; setLang: (l: Lang) => void; setTheme: (t: Theme) => void }) {
  const { lang, theme } = useApp();
  const t = useT();
  const navigate = useNavigate();
  const [busy, setBusy] = useState<string | null>(null);
  const finish = async (mode: "own" | "demo") => {
    setBusy(mode);
    try {
      await api.put("/api/settings/general", { language: lang, theme });
      await api.put("/api/settings/onboarding", { completed: true });
      if (mode === "demo") {
        await api.post("/api/demo/enter");
        window.location.assign("/");
        return;
      }
      navigate("/import", {replace:true});
      await onDone();
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(null);
    }
  };
  const points = [
    { icon: HardDrive, en: "Original PDFs and the database stay on this computer.", zh: "原始账单与数据库保存在本机。" },
    { icon: Lock, en: "The database and stored statements are encrypted (SQLCipher, AES-256) with keys protected by Windows.", zh: "数据库与已存储的账单均已加密（SQLCipher、AES-256），密钥由 Windows 保护。" },
    { icon: Sparkles, en: "When AI classification is on, the selected provider receives redacted descriptions, amount ranges, direction and account types. Review AI Settings before importing.", zh: "启用 AI 分类后，脱敏交易描述、金额范围、收支方向及账户类型会发送给所选订阅服务商。导入前请检查 AI 设置。" },
    { icon: ShieldCheck, en: "All totals are computed deterministically — AI never invents numbers.", zh: "所有金额均由确定性计算得出 — AI 不会编造数字。" },
  ];
  return (
    <div className="flex min-h-full items-center justify-center bg-bg p-4">
      <Card className="w-full max-w-[720px] overflow-hidden">
        <div className="border-b border-border bg-surface-2 px-7 py-6">
          <div className="flex items-center justify-between gap-3">
            <svg viewBox="0 0 32 32" className="size-9" aria-hidden>
              <rect width="32" height="32" rx="8" fill="#0071e3" />
              <path d="M9 21.5V10.5h9.5M9 16h7" stroke="#ffffff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" fill="none" />
              <circle cx="22.5" cy="20.5" r="3" fill="#ffffff" />
            </svg>
            <div className="flex gap-2">
              <Segmented value={lang} onChange={(v) => setLang(v as Lang)} options={[{ value: "en", label: "English" }, { value: "zh", label: "中文" }]} />
              <Segmented value={theme} onChange={(v) => setTheme(v as Theme)} options={[{ value: "light", label: t("Light", "浅色") }, { value: "dark", label: t("Dark", "深色") }, { value: "system", label: t("Auto", "自动") }]} />
            </div>
          </div>
          <h1 className="mt-5 text-[22px] font-semibold tracking-[-0.015em]">{t("Welcome to Finance Manager", "欢迎使用财务管家")}</h1>
          <p className="mt-1 text-[13.5px] text-fg-2">{t("Upload your monthly bank and credit card statements. Processing is automatic — you only review what genuinely needs clarification.", "上传每月的银行与信用卡账单，系统自动处理 — 您只需审核确实需要确认的交易。")}</p>
        </div>
        <div className="grid gap-3 px-7 py-5 sm:grid-cols-2">
          {points.map((p) => (
            <div key={p.en} className="flex gap-3 rounded-lg border border-border p-3">
              <p.icon className="mt-0.5 size-4 shrink-0 text-primary" />
              <p className="text-[13px] leading-relaxed text-fg-2">{lang === "zh" ? p.zh : p.en}</p>
            </div>
          ))}
        </div>
        <div className="flex flex-col gap-2 border-t border-border px-7 py-5 sm:flex-row sm:justify-end">
          <Button variant="outline" size="lg" loading={busy === "demo"} onClick={() => finish("demo")}>
            <FlaskConical />{t("Explore with demo data", "使用演示数据体验")}
          </Button>
          <Button variant="primary" size="lg" loading={busy === "own"} onClick={() => finish("own")}>
            <Upload />{t("Start with my statements", "导入我的账单")}
          </Button>
        </div>
      </Card>
    </div>
  );
}
