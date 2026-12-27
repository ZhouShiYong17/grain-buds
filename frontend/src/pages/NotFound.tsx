import { Compass } from "lucide-react";
import { Link } from "react-router";
import { EmptyState } from "@/components/common";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/store";

export default function NotFound() {
  const t = useT();
  return (
    <EmptyState icon={<Compass />} title={t("Page not found", "页面不存在")} body={t("The page you are looking for does not exist.", "您要访问的页面不存在。")}
      action={<Button asChild variant="primary"><Link to="/">{t("Go to dashboard", "返回仪表盘")}</Link></Button>} />
  );
}
