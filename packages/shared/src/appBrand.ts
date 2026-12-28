export type AppBrand = "context" | "t3code";

/**
 * Default brand for this fork. Setting `T3CODE_APP_BRAND=t3code` (or changing this
 * single default back to `"t3code"`) restores upstream T3 Code branding everywhere.
 */
export const DEFAULT_APP_BRAND: AppBrand = "context";

export const APP_BRAND_ENV_VAR = "T3CODE_APP_BRAND";

// Matches both "T3 Code" and German compounds such as "T3-Code-Version" -> "Context-Version".
const UPSTREAM_APP_NAME_PATTERN = /T3[ -]Code/gu;

export function resolveAppBrand(raw?: string | null): AppBrand {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "t3code" || normalized === "t3") return "t3code";
  if (normalized === "context") return "context";
  return DEFAULT_APP_BRAND;
}

export function isContextAppBrand(brand: AppBrand): boolean {
  return brand === "context";
}

export function resolveAppBaseName(brand: AppBrand): string {
  return brand === "context" ? "Context" : "T3 Code";
}

export function brandAppNameText(text: string, brand: AppBrand): string {
  if (!isContextAppBrand(brand) || !text.includes("T3")) {
    return text;
  }
  return text.replaceAll(UPSTREAM_APP_NAME_PATTERN, resolveAppBaseName(brand));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function transformBranchMap(
  branches: Record<string, unknown>,
  brand: AppBrand,
): { readonly value: Record<string, unknown>; readonly changed: boolean } {
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, branch] of Object.entries(branches)) {
    const result = brandTranslationTree(branch, brand);
    if (result.changed) changed = true;
    next[key] = result.value;
  }
  return changed ? { value: next, changed: true } : { value: branches, changed: false };
}

function transformMessageElement(
  element: unknown,
  brand: AppBrand,
): { readonly value: unknown; readonly changed: boolean } {
  if (typeof element === "string") {
    const renamed = brandAppNameText(element, brand);
    return renamed === element
      ? { value: element, changed: false }
      : { value: renamed, changed: true };
  }
  if (Array.isArray(element)) {
    // GT placeholder tuples are ["varName"] (untouched) or ["varName", "plural"|"select", branches].
    if (element.length >= 3 && isPlainRecord(element[2])) {
      const branches = transformBranchMap(element[2], brand);
      if (!branches.changed) return { value: element, changed: false };
      const copy = [...element];
      copy[2] = branches.value;
      return { value: copy, changed: true };
    }
    return { value: element, changed: false };
  }
  return brandTranslationNode(element, brand);
}

function brandTranslationNode(
  node: unknown,
  brand: AppBrand,
): { readonly value: unknown; readonly changed: boolean } {
  if (!isPlainRecord(node)) return { value: node, changed: false };

  let changed = false;
  let next: Record<string, unknown> | undefined;

  if ("c" in node) {
    const children = brandTranslationTree(node.c, brand);
    if (children.changed) {
      changed = true;
      next = { ...node, c: children.value };
    }
  }

  if ("d" in node && isPlainRecord(node.d) && "b" in node.d && isPlainRecord(node.d.b)) {
    const branches = transformBranchMap(node.d.b, brand);
    if (branches.changed) {
      changed = true;
      next = { ...(next ?? node), d: { ...node.d, b: branches.value } };
    }
  }

  return changed && next !== undefined
    ? { value: next, changed: true }
    : { value: node, changed: false };
}

/**
 * Transforms display text leaves in a GT translation message tree while keeping
 * hash keys, placeholder names, JSX tag identifiers, and ICU selector keys intact.
 */
export function brandTranslationTree(
  value: unknown,
  brand: AppBrand,
): { readonly value: unknown; readonly changed: boolean } {
  if (!isContextAppBrand(brand)) return { value, changed: false };

  if (typeof value === "string") {
    const renamed = brandAppNameText(value, brand);
    return renamed === value ? { value, changed: false } : { value: renamed, changed: true };
  }

  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((element) => {
      const result = transformMessageElement(element, brand);
      if (result.changed) changed = true;
      return result.value;
    });
    return changed ? { value: next, changed: true } : { value, changed: false };
  }

  return brandTranslationNode(value, brand);
}

/**
 * Applies build-time app branding across a GT translation catalog (`hash -> message tree`).
 * When `onlyChanged` is true, returns only entries whose display text changed (used to build
 * the compact Context English override catalog from `en.json`).
 */
export function brandTranslationCatalog(
  catalog: Readonly<Record<string, unknown>>,
  brand: AppBrand,
  options?: { readonly onlyChanged?: boolean },
): { readonly catalog: Record<string, unknown>; readonly changedCount: number } {
  const onlyChanged = options?.onlyChanged === true;
  if (!isContextAppBrand(brand)) {
    return { catalog: onlyChanged ? {} : { ...catalog }, changedCount: 0 };
  }

  const next: Record<string, unknown> = {};
  let changedCount = 0;
  for (const [key, value] of Object.entries(catalog)) {
    const result = brandTranslationTree(value, brand);
    if (result.changed) {
      changedCount += 1;
      next[key] = result.value;
    } else if (!onlyChanged) {
      next[key] = value;
    }
  }
  return { catalog: next, changedCount };
}
