// In-process build for environments where esbuild subprocesses are unavailable.
import { build } from "vite";
import ts from "typescript";
import config from "./vite.config.ts";
await build({
  ...config,
  resolve: { ...config.resolve, preserveSymlinks: true },
  configFile: false,
  esbuild: false,
  plugins: [
    {
      name: "typescript-jsx",
      enforce: "pre",
      configResolved(c) {
        c.plugins.splice(
          c.plugins.findIndex((p) => p.name === "vite:define"),
          1,
        );
      },
      transform(code, id) {
        if (/\.[cm]?js$/.test(id))
          return code
            .replaceAll("process.env.NODE_ENV", '"production"')
            .replaceAll("import.meta.env.DEV", "false")
            .replaceAll("import.meta.env.PROD", "true");
        if (!/\.tsx?$/.test(id) || id.includes("node_modules")) return;
        return ts.transpileModule(code, {
          fileName: id,
          compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        }).outputText;
      },
    },
    config.plugins[1],
  ],
  build: { ...config.build, cssMinify: false, minify: false, target: "esnext" },
});
