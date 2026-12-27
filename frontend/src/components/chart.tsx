/* ECharts wrapper (theme-aware, resize-aware) and ChartCard with an accessible data-table alternative. */
import * as echarts from "echarts";
import { BarChart3, Table2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useApp, useT } from "@/lib/store";
import { cn } from "@/lib/utils";
import { Button } from "./ui/button";
import { Card, CardHeader } from "./ui/core";
import { Tip } from "./ui/overlays";

export interface ChartTheme {
  text: string; text2: string; text3: string; grid: string; axis: string; surface: string; border: string;
  primary: string; income: string; expense: string; negative: string; warning: string; provisional: string; info: string;
  heat: string[]; dark: boolean; series: string[];
}

function cssVar(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export function useChartTheme(): ChartTheme {
  const { resolvedTheme } = useApp();
  return useMemo(() => {
    const dark = resolvedTheme === "dark";
    return {
      dark, text: cssVar("--text"), text2: cssVar("--text-2"), text3: cssVar("--text-3"), grid: cssVar("--chart-grid"),
      axis: cssVar("--chart-axis"), surface: cssVar("--surface"), border: cssVar("--border"), primary: cssVar("--primary"),
      income: cssVar("--income"), expense: dark ? "#338ced" : "#257de0", negative: cssVar("--negative"), warning: cssVar("--warning"),
      provisional: cssVar("--provisional"), info: cssVar("--info"),
      heat: [0, 1, 2, 3, 4, 5].map((i) => cssVar(`--heat-${i}`)),
      series: dark
        ? ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263", "#8e8e93", "#6b6b72"]
        : ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647", "#8e8e93", "#6b6b72"],
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedTheme]);
}

/** Base option fragments shared by every chart so they look like one family. */
export function baseOption(th: ChartTheme): echarts.EChartsCoreOption {
  return {
    animationDuration: typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ? 0 : 350,
    textStyle: { fontFamily: "Geist, Segoe UI, Microsoft YaHei UI, Microsoft YaHei, sans-serif", color: th.text2 },
    tooltip: {
      backgroundColor: th.dark ? "rgba(34,35,42,.9)" : "rgba(255,255,255,.9)", borderColor: th.border, borderWidth: 1, padding: [9, 12],
      textStyle: { color: th.text, fontSize: 12 },
      extraCssText: "box-shadow: 0 12px 32px -10px rgba(0,0,0,.28); border-radius: 12px; backdrop-filter: blur(16px) saturate(170%);",
    },
    grid: { left: 8, right: 12, top: 16, bottom: 8, containLabel: true },
  };
}

export function axisStyle(th: ChartTheme) {
  return {
    axisLine: { lineStyle: { color: th.grid } },
    axisTick: { show: false },
    axisLabel: { color: th.text3, fontSize: 11, hideOverlap: true },
    splitLine: { lineStyle: { color: th.grid } },
  };
}

export function EChart({ option, height = 260, onClick, className, ariaLabel }: {
  option: echarts.EChartsCoreOption; height?: number | string; onClick?: (p: any) => void; className?: string; ariaLabel?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.ECharts | null>(null);
  const clickRef = useRef(onClick);
  clickRef.current = onClick;
  const { resolvedTheme } = useApp();

  useEffect(() => {
    if (!ref.current) return;
    const c = echarts.init(ref.current, undefined, { renderer: "canvas" });
    chart.current = c;
    c.on("click", (p) => clickRef.current?.(p));
    const ro = new ResizeObserver(() => c.resize());
    ro.observe(ref.current);
    return () => {
      ro.disconnect();
      c.dispose();
      chart.current = null;
    };
  }, [resolvedTheme]);

  useEffect(() => {
    chart.current?.setOption(option, { notMerge: true, lazyUpdate: true });
  }, [option, resolvedTheme]);

  return <div ref={ref} role="img" aria-label={ariaLabel} className={cn("w-full", onClick && "cursor-pointer", className)} style={{ height }} />;
}

export interface TableAlt {
  columns: string[];
  rows: (string | number | ReactNode)[][];
}

/** Card with a chart and a toggle to view the same data as a table (accessible alternative). */
export function ChartCard({ title, subtitle, actions, children, table, className, bodyClassName, icon }: {
  title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; children: ReactNode; table?: TableAlt; className?: string;
  bodyClassName?: string; icon?: ReactNode;
}) {
  const [asTable, setAsTable] = useState(false);
  const t = useT();
  return (
    <Card className={cn("flex min-w-0 flex-col", className)}>
      <CardHeader title={title} subtitle={subtitle} icon={icon}
        actions={
          <>
            {actions}
            {table && (
              <Tip content={asTable ? t("Show chart", "显示图表") : t("Show as table", "以表格显示")}>
                <Button variant="ghost" size="icon-sm" aria-pressed={asTable} aria-label={t("Toggle table view", "切换表格视图")} onClick={() => setAsTable((v) => !v)}>
                  {asTable ? <BarChart3 /> : <Table2 />}
                </Button>
              </Tip>
            )}
          </>
        } />
      <div className={cn("min-h-0 flex-1 px-3 pb-3", bodyClassName)}>
        {asTable && table ? (
          <div className="max-h-[340px] overflow-auto">
            <table className="data-table w-full text-[13px]">
              <thead className="sticky top-0 bg-surface">
                <tr>{table.columns.map((c, i) => <th key={i} className={cn("text-left", i > 0 && "text-right")}>{c}</th>)}</tr>
              </thead>
              <tbody>
                {table.rows.map((r, i) => (
                  <tr key={i}>{r.map((v, j) => <td key={j} className={cn(j > 0 && "num text-right")}>{v}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : children}
      </div>
    </Card>
  );
}
