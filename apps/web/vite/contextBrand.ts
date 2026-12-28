// oxlint-disable effecttsgo/node-builtin-import -- Build-time Vite plugin runs synchronously inside Vite's Node host.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  brandTranslationCatalog,
  isContextAppBrand,
  type AppBrand,
} from "@t3tools/shared/appBrand";
import type { Plugin } from "vite-plus";

import { resolveWebIconOverrides } from "../../../scripts/lib/brand-assets";

export const CONTEXT_BRAND_EN_OVERRIDES_VIRTUAL_ID = "virtual:context-brand-en-overrides";
const RESOLVED_EN_OVERRIDES_ID = `\0${CONTEXT_BRAND_EN_OVERRIDES_VIRTUAL_ID}`;

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../..");
const WEB_TRANSLATIONS_DIR = NodePath.resolve(import.meta.dirname, "../src/i18n/translations");
const EN_CATALOG_PATH = NodePath.join(WEB_TRANSLATIONS_DIR, "en.json");

const ICON_CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".ico": "image/x-icon",
  ".png": "image/png",
};

function isNonEnglishWebTranslationCatalog(id: string): boolean {
  const cleanId = id.split("?", 1)[0] ?? "";
  if (!cleanId.endsWith(".json")) return false;
  const resolved = NodePath.resolve(cleanId);
  return (
    NodePath.dirname(resolved) === WEB_TRANSLATIONS_DIR && NodePath.basename(resolved) !== "en.json"
  );
}

// Rebrands GT catalogs and web icons at build/serve time for Context builds without mutating
// committed translation files; upstream (`brand !== "context"`) stays untouched.
export function contextBrandPlugin(brand: AppBrand): Plugin {
  const contextBranded = isContextAppBrand(brand);
  let resolvedOutDir = NodePath.resolve(import.meta.dirname, "../dist");

  return {
    name: "t3code:context-brand",
    configResolved(config) {
      resolvedOutDir = NodePath.resolve(config.root, config.build.outDir);
    },
    resolveId(id) {
      if (id === CONTEXT_BRAND_EN_OVERRIDES_VIRTUAL_ID) {
        return RESOLVED_EN_OVERRIDES_ID;
      }
      return undefined;
    },
    load(id) {
      if (id === RESOLVED_EN_OVERRIDES_ID) {
        if (!contextBranded) {
          return "export default {};";
        }
        this.addWatchFile(EN_CATALOG_PATH);
        const enCatalog = JSON.parse(NodeFS.readFileSync(EN_CATALOG_PATH, "utf8")) as Record<
          string,
          unknown
        >;
        const { catalog } = brandTranslationCatalog(enCatalog, brand, { onlyChanged: true });
        return `export default ${JSON.stringify(catalog)};`;
      }

      if (contextBranded && isNonEnglishWebTranslationCatalog(id)) {
        const cleanPath = id.split("?", 1)[0]!;
        this.addWatchFile(cleanPath);
        const rawCatalog = JSON.parse(NodeFS.readFileSync(cleanPath, "utf8")) as Record<
          string,
          unknown
        >;
        const { catalog } = brandTranslationCatalog(rawCatalog, brand);
        return JSON.stringify(catalog);
      }

      return undefined;
    },
    configureServer(server) {
      if (!contextBranded) return;
      const overridesByPath = new Map(
        resolveWebIconOverrides("context", "").map((override) => [
          override.targetRelativePath,
          NodePath.join(REPO_ROOT, override.sourceRelativePath),
        ]),
      );
      server.middlewares.use((req, res, next) => {
        if (req.method !== "GET" && req.method !== "HEAD") {
          next();
          return;
        }
        const pathname = req.url?.split("?", 1)[0];
        const sourcePath = pathname ? overridesByPath.get(pathname) : undefined;
        if (!sourcePath || !NodeFS.existsSync(sourcePath)) {
          next();
          return;
        }
        const ext = NodePath.extname(sourcePath);
        const body = NodeFS.readFileSync(sourcePath);
        res.setHeader("Content-Type", ICON_CONTENT_TYPES[ext] ?? "application/octet-stream");
        res.setHeader("Content-Length", String(body.byteLength));
        res.end(req.method === "HEAD" ? undefined : body);
      });
    },
    closeBundle() {
      if (!contextBranded || !NodeFS.existsSync(resolvedOutDir)) return;
      for (const override of resolveWebIconOverrides("context", resolvedOutDir)) {
        NodeFS.copyFileSync(
          NodePath.join(REPO_ROOT, override.sourceRelativePath),
          override.targetRelativePath,
        );
      }
    },
  };
}
