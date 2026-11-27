export type CosmosPlanUpgrade = {
  code: string;
  name: string;
  description?: string;
  price: number;
};

export const TURKEY_FALLBACK_UPGRADES: CosmosPlanUpgrade[] = [
  {
    code: "option1",
    name: "Almuerzos y tours en Estambul",
    description: "8 almuerzos + Tour por el Bósforo + Tour Estambul Clásico",
    price: 500,
  },
  {
    code: "option2",
    name: "Hotel céntrico en Estambul",
    description: "Hotel céntrico Estambul + 8 almuerzos + Tour por el Bósforo + Tour Estambul Clásico",
    price: 770,
  },
  {
    code: "option3",
    name: "Hotel céntrico y cueva en Capadocia",
    description:
      "Hotel céntrico Estambul + Hotel cueva Capadocia + 8 almuerzos + Tour por el Bósforo + Tour Estambul Clásico",
    price: 1100,
  },
];

export function normalizeUpgradeText(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function isTurkeyEsencialName(name: string): boolean {
  const n = normalizeUpgradeText(name);
  return n.includes("turquia esencial");
}

export function isItaliaTuristicaName(name: string): boolean {
  const n = normalizeUpgradeText(name);
  return n.includes("italia turistica");
}

export function isGranTourEuropaName(name: string): boolean {
  const n = normalizeUpgradeText(name);
  return n.includes("gran tour de europa");
}

/** Código estable y único. Si viene vacío o repetido, la cotización marcaba todas las mejoras. */
export function ensureUniqueUpgradeCodes<T extends { code?: string | null; name?: string | null }>(
  upgrades: T[],
): Array<T & { code: string }> {
  const used = new Set<string>();
  return upgrades.map((upgrade, index) => {
    const preferred = (upgrade.code ?? "").trim();
    const fromName = normalizeUpgradeText(upgrade.name ?? "")
      .replace(/\s+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
    const base = preferred || fromName || `mejora-${index + 1}`;
    let code = base;
    let suffix = 2;
    while (used.has(code)) {
      code = `${base}-${suffix}`;
      suffix += 1;
    }
    used.add(code);
    if (code === upgrade.code) return upgrade as T & { code: string };
    return { ...upgrade, code };
  });
}

export type UpgradeSelection = string | string[] | null | undefined;

/** Una mejora guardada como texto, o varias separadas por |. También acepta una lista. */
export function readUpgradeCodes(value: UpgradeSelection): string[] {
  const parts = Array.isArray(value) ? value : typeof value === "string" ? value.split("|") : [];
  const codes: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const code = typeof part === "string" ? part.trim() : "";
    if (!code || seen.has(code)) continue;
    seen.add(code);
    codes.push(code);
  }
  return codes;
}

export function writeUpgradeCodes(value: UpgradeSelection): string | null {
  const codes = readUpgradeCodes(value);
  return codes.length ? codes.join("|") : null;
}

export function toggleUpgradeCode(current: UpgradeSelection, code: string, on: boolean): string[] {
  const next = readUpgradeCodes(current).filter((item) => item !== code.trim());
  if (on && code.trim()) next.push(code.trim());
  return next;
}

export function isUpgradeSelected(
  selected: UpgradeSelection,
  code: string | null | undefined,
): boolean {
  const upgradeCode = (code ?? "").trim();
  if (!upgradeCode) return false;
  return readUpgradeCodes(selected).includes(upgradeCode);
}

export function selectedUpgradeCost(
  upgrades: Array<{ code: string; price: number | string }>,
  selected: UpgradeSelection,
): number {
  const codes = new Set(readUpgradeCodes(selected));
  return upgrades.reduce((sum, upgrade) => {
    if (!codes.has(upgrade.code)) return sum;
    const price = Number(upgrade.price);
    return sum + (Number.isFinite(price) ? price : 0);
  }, 0);
}

export function upgradeCodesForPlan(
  planId: string,
  selectedUpgrades: Record<string, UpgradeSelection> | null | undefined,
  legacy?: UpgradeSelection,
): string[] {
  const fromMap = readUpgradeCodes(selectedUpgrades?.[planId]);
  if (fromMap.length) return fromMap;
  return readUpgradeCodes(legacy);
}

export function upgradesForPlan(plan: {
  name: string;
  upgrades?: CosmosPlanUpgrade[] | null;
}): CosmosPlanUpgrade[] {
  return ensureUniqueUpgradeCodes(
    (Array.isArray(plan.upgrades) ? plan.upgrades : []).filter((u) => (u?.name ?? "").trim()),
  );
}

export function matchPlanUpgrade(
  upgrades: CosmosPlanUpgrade[],
  query?: string | null
): CosmosPlanUpgrade | null {
  if (!upgrades.length) return null;
  const q = normalizeUpgradeText(query ?? "");
  if (!q) return upgrades.length === 1 ? upgrades[0] : null;

  const byCode = upgrades.find((u) => normalizeUpgradeText(u.code) === q);
  if (byCode) return byCode;

  const optionMatch = q.match(/^(option|opcion|mejora|upgrade)\s*(\d+)$/);
  if (optionMatch) {
    const n = optionMatch[2];
    const coded = upgrades.find(
      (u) => normalizeUpgradeText(u.code) === `option${n}` || normalizeUpgradeText(u.code) === n
    );
    if (coded) return coded;
    const idx = Number(n) - 1;
    if (idx >= 0 && idx < upgrades.length) return upgrades[idx];
  }

  const exactName = upgrades.find((u) => normalizeUpgradeText(u.name) === q);
  if (exactName) return exactName;

  const partial = upgrades.filter((u) => {
    const name = normalizeUpgradeText(u.name);
    const description = normalizeUpgradeText(u.description ?? "");
    return name.includes(q) || q.includes(name) || description.includes(q) || q.includes(description);
  });
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    return [...partial].sort(
      (a, b) => normalizeUpgradeText(b.name).length - normalizeUpgradeText(a.name).length
    )[0];
  }

  const priceDigits = q.replace(/\D/g, "");
  if (priceDigits.length >= 3) {
    const byPrice = upgrades.filter((u) => String(Math.round(Number(u.price))) === priceDigits);
    if (byPrice.length === 1) return byPrice[0];
  }

  return null;
}

export function formatUpgradeChoices(upgrades: CosmosPlanUpgrade[]): string {
  return upgrades
    .map((u) => `[${u.code}] ${u.name} (USD ${u.price})${u.description ? ` — ${u.description}` : ""}`)
    .join("; ");
}

export function applySelectedUpgradesMap(
  selectedUpgrades: Record<string, UpgradeSelection>,
  dests: Array<{ id: string; name: string }>
): {
  turkeyUpgrade?: string[];
  italiaUpgrade?: string[];
  granTourUpgrade?: string[];
  otherDestUpgrades: Record<string, string[]>;
} {
  const otherDestUpgrades: Record<string, string[]> = {};
  let turkeyUpgrade: string[] | undefined;
  let italiaUpgrade: string[] | undefined;
  let granTourUpgrade: string[] | undefined;

  for (const [planId, value] of Object.entries(selectedUpgrades)) {
    const codes = readUpgradeCodes(value);
    const dest = dests.find((d) => d.id === planId);
    if (!dest) {
      otherDestUpgrades[planId] = codes;
      continue;
    }
    if (isTurkeyEsencialName(dest.name)) turkeyUpgrade = codes;
    else if (isItaliaTuristicaName(dest.name)) italiaUpgrade = codes;
    else if (isGranTourEuropaName(dest.name)) granTourUpgrade = codes;
    else otherDestUpgrades[planId] = codes;
  }

  return { turkeyUpgrade, italiaUpgrade, granTourUpgrade, otherDestUpgrades };
}

export function buildSelectedUpgradesMap(input: {
  dests: Array<{ id: string; name: string }>;
  turkey?: UpgradeSelection;
  italia?: UpgradeSelection;
  granTour?: UpgradeSelection;
  other?: Record<string, UpgradeSelection>;
}): Record<string, string[]> | undefined {
  const map: Record<string, string[]> = {};
  for (const [id, value] of Object.entries(input.other ?? {})) {
    const codes = readUpgradeCodes(value);
    if (codes.length) map[id] = codes;
  }
  for (const dest of input.dests) {
    const dedicated = isTurkeyEsencialName(dest.name)
      ? readUpgradeCodes(input.turkey)
      : isItaliaTuristicaName(dest.name)
        ? readUpgradeCodes(input.italia)
        : isGranTourEuropaName(dest.name)
          ? readUpgradeCodes(input.granTour)
          : null;
    if (!dedicated) continue;
    // "Turquía Esencial: Promo..." no usa la tarjeta dedicada: sus casillas viven en `other`.
    // Esa lista es la que el usuario ve. No la reemplaza un código viejo de turkeyUpgrade.
    const hasOtherEntry = Object.prototype.hasOwnProperty.call(input.other ?? {}, dest.id);
    if (hasOtherEntry) {
      const fromOther = readUpgradeCodes(map[dest.id]);
      if (fromOther.length) map[dest.id] = fromOther;
      else delete map[dest.id];
      continue;
    }
    if (dedicated.length) map[dest.id] = dedicated;
    else delete map[dest.id];
  }
  return Object.keys(map).length ? map : undefined;
}
