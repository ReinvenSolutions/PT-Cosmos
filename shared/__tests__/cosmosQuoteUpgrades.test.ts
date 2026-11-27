import { describe, expect, it } from "vitest";
import {
  applySelectedUpgradesMap,
  buildSelectedUpgradesMap,
  ensureUniqueUpgradeCodes,
  formatUpgradeChoices,
  isUpgradeSelected,
  matchPlanUpgrade,
  readUpgradeCodes,
  selectedUpgradeCost,
  toggleUpgradeCode,
  TURKEY_FALLBACK_UPGRADES,
  upgradesForPlan,
  writeUpgradeCodes,
} from "../cosmosQuoteUpgrades";

const italia = [
  { code: "rome_hotel", name: "Hotel 4 estrellas en Roma", description: "Upgrade de hotel", price: 180 },
  { code: "venice_tour", name: "Tour extra en Venecia", price: 95 },
];

describe("matchPlanUpgrade", () => {
  it("elige la única mejora si no hay query", () => {
    expect(matchPlanUpgrade(italia.slice(0, 1), "")?.code).toBe("rome_hotel");
  });

  it("no adivina si hay varias y no hay query", () => {
    expect(matchPlanUpgrade(italia, "")).toBeNull();
  });

  it("resuelve por código, nombre, precio u opción numerada", () => {
    expect(matchPlanUpgrade(italia, "rome_hotel")?.code).toBe("rome_hotel");
    expect(matchPlanUpgrade(italia, "venecia")?.code).toBe("venice_tour");
    expect(matchPlanUpgrade(italia, "95 usd")?.code).toBe("venice_tour");
    expect(matchPlanUpgrade(TURKEY_FALLBACK_UPGRADES, "opcion 2")?.code).toBe("option2");
    expect(matchPlanUpgrade(TURKEY_FALLBACK_UPGRADES, "hotel cueva")?.code).toBe("option3");
  });
});

describe("ensureUniqueUpgradeCodes", () => {
  it("separa mejoras con código vacío o repetido", () => {
    const result = ensureUniqueUpgradeCodes([
      { code: "", name: "Hotel céntrico", price: 100 },
      { code: "", name: "Hotel céntrico", price: 200 },
      { code: "vip", name: "Tour VIP", price: 50 },
      { code: "vip", name: "Otro VIP", price: 80 },
    ]);
    expect(result.map((upgrade) => upgrade.code)).toEqual([
      "hotel-centrico",
      "hotel-centrico-2",
      "vip",
      "vip-2",
    ]);
    expect(isUpgradeSelected("", "hotel-centrico")).toBe(false);
    expect(isUpgradeSelected("vip", "vip")).toBe(true);
    expect(isUpgradeSelected(["vip", "vip-2"], "vip-2")).toBe(true);
    expect(isUpgradeSelected("vip", "vip-2")).toBe(false);
  });

  it("conserva el objeto si el código ya es único", () => {
    const input = [{ code: "rome_hotel", name: "Hotel", price: 1 }];
    expect(ensureUniqueUpgradeCodes(input)[0]).toBe(input[0]);
  });
});

describe("upgradesForPlan", () => {
  it("solo muestra las mejoras guardadas en el plan", () => {
    expect(upgradesForPlan({ name: "Turquía Esencial", upgrades: [] })).toHaveLength(0);
    expect(upgradesForPlan({ name: "Turquía Esencial", upgrades: null })).toHaveLength(0);
    expect(upgradesForPlan({ name: "Turquía Esencial", upgrades: TURKEY_FALLBACK_UPGRADES })).toHaveLength(3);
    expect(upgradesForPlan({ name: "Italia Turística - Euro Express", upgrades: [] })).toHaveLength(0);
  });

  it("muestra las mejoras del plan aunque no tengan código", () => {
    const list = upgradesForPlan({
      name: "Egipto",
      upgrades: [
        { code: "", name: "Nilo", price: 10 },
        { code: "", name: "El Cairo", price: 20 },
      ],
    });
    expect(list.map((upgrade) => upgrade.code)).toEqual(["nilo", "el-cairo"]);
  });
});

describe("selección múltiple", () => {
  it("suma, marca y guarda varias mejoras", () => {
    const upgrades = [
      { code: "hotel", price: 100 },
      { code: "tour", price: 40 },
    ];
    const selected = toggleUpgradeCode(toggleUpgradeCode([], "hotel", true), "tour", true);
    expect(selected).toEqual(["hotel", "tour"]);
    expect(toggleUpgradeCode(selected, "hotel", false)).toEqual(["tour"]);
    expect(selectedUpgradeCost(upgrades, selected)).toBe(140);
    expect(writeUpgradeCodes(selected)).toBe("hotel|tour");
    expect(readUpgradeCodes("hotel|tour")).toEqual(["hotel", "tour"]);
    expect(readUpgradeCodes("option1")).toEqual(["option1"]);
  });
});

describe("applySelectedUpgradesMap", () => {
  it("reparte por tipo de plan", () => {
    const turkeyId = "11111111-1111-4111-8111-111111111111";
    const otherId = "22222222-2222-4222-8222-222222222222";
    const applied = applySelectedUpgradesMap(
      { [turkeyId]: ["option1", "option2"], [otherId]: "rome_hotel" },
      [
        { id: turkeyId, name: "Turquía Esencial" },
        { id: otherId, name: "Italia Bella" },
      ]
    );
    expect(applied.turkeyUpgrade).toEqual(["option1", "option2"]);
    expect(applied.otherDestUpgrades[otherId]).toEqual(["rome_hotel"]);
  });
});

describe("buildSelectedUpgradesMap", () => {
  it("conserva todas las mejoras de un plan promo aunque la lista dedicada tenga solo una", () => {
    const promoId = "51e0bf93-862c-44f7-836b-e6c02a31700f";
    const map = buildSelectedUpgradesMap({
      dests: [{ id: promoId, name: "Turquía Esencial: Promo Exclusiva!, Hotel Cueva En Capadocia Gratis" }],
      turkey: ["paseo-en-globo-aerostatico-en-capadocia"],
      other: {
        [promoId]: [
          "paseo-en-globo-aerostatico-en-capadocia",
          "paseo-bosforo-con-almuerzo",
          "noche-turca-cena-y-show-en-capadocia",
          "estambul-clasico-con-almuerzo",
        ],
      },
    });
    expect(map?.[promoId]).toEqual([
      "paseo-en-globo-aerostatico-en-capadocia",
      "paseo-bosforo-con-almuerzo",
      "noche-turca-cena-y-show-en-capadocia",
      "estambul-clasico-con-almuerzo",
    ]);
  });

  it("no borra la selección general si la lista dedicada está vacía", () => {
    const promoId = "51e0bf93-862c-44f7-836b-e6c02a31700f";
    const map = buildSelectedUpgradesMap({
      dests: [{ id: promoId, name: "Turquía Esencial: Promo Exclusiva!" }],
      turkey: [],
      other: { [promoId]: ["paseo-bosforo-con-almuerzo", "actividad-cappa-park"] },
    });
    expect(map?.[promoId]).toEqual(["paseo-bosforo-con-almuerzo", "actividad-cappa-park"]);
  });

  it("si la tarjeta visible queda vacía, no revive un código viejo", () => {
    const promoId = "51e0bf93-862c-44f7-836b-e6c02a31700f";
    const map = buildSelectedUpgradesMap({
      dests: [{ id: promoId, name: "Turquía Esencial: Promo Exclusiva!" }],
      turkey: ["paseo-en-globo-aerostatico-en-capadocia"],
      other: { [promoId]: [] },
    });
    expect(map?.[promoId]).toBeUndefined();
  });

  it("usa la lista dedicada cuando el plan no está en la lista general", () => {
    const turkeyId = "11111111-1111-4111-8111-111111111111";
    const map = buildSelectedUpgradesMap({
      dests: [{ id: turkeyId, name: "Turquía Esencial" }],
      turkey: ["option1", "option2"],
    });
    expect(map?.[turkeyId]).toEqual(["option1", "option2"]);
  });
});

describe("formatUpgradeChoices", () => {
  it("lista código, nombre y precio", () => {
    expect(formatUpgradeChoices(italia)).toMatch(/\[rome_hotel\] Hotel 4 estrellas/);
  });
});
