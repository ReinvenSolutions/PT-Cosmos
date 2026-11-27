import { describe, expect, it } from "vitest";
import { pickRelevantStrategicContexts } from "../cosmosStrategicContexts";

const contexts = [
  {
    id: "1",
    name: "Turquía",
    kind: "destination" as const,
    destinationId: "plan-tr",
    pinned: false,
  },
  {
    id: "2",
    name: "Paseo en globo",
    kind: "activity" as const,
    destinationId: null,
    pinned: false,
  },
  {
    id: "3",
    name: "Contexto general",
    kind: "destination" as const,
    destinationId: null,
    pinned: true,
  },
];

describe("pickRelevantStrategicContexts", () => {
  it("incluye el contexto del plan vinculado y luego los de todas las consultas", () => {
    const picked = pickRelevantStrategicContexts(contexts, "¿cuál es el precio?", ["plan-tr"]);
    expect(picked.map((ctx) => ctx.id)).toEqual(["1", "3"]);
  });

  it("incluye una actividad cuando el nombre aparece en la pregunta", () => {
    const picked = pickRelevantStrategicContexts(contexts, "quiero el paseo en globo", []);
    expect(picked.map((ctx) => ctx.id)).toContain("2");
    expect(picked.map((ctx) => ctx.id)).toContain("3");
  });

  it("incluye el contexto del plan cuando preguntan por su país", () => {
    const picked = pickRelevantStrategicContexts(
      contexts.filter((ctx) => ctx.id === "1"),
      "qué incluye el viaje a turquía",
      [],
      [{ id: "plan-tr", name: "Turquía Esencial", country: "Turquía" }]
    );
    expect(picked.map((ctx) => ctx.id)).toEqual(["1"]);
  });

  it("omite contextos que no coinciden", () => {
    const picked = pickRelevantStrategicContexts(
      contexts.filter((ctx) => !ctx.pinned),
      "háblame de Egipto",
      []
    );
    expect(picked).toEqual([]);
  });

  it("no deja que los contextos de todas las consultas desplacen al destino de la pregunta", () => {
    const turkeyPins = [
      "Noche turca",
      "Paseo en globo",
      "Cappa Park",
      "Erciyes",
      "Como hacer una cotizacion",
    ].map((name, index) => ({
      id: `pin-${index}`,
      name,
      kind: "activity" as const,
      destinationId: null,
      pinned: true,
    }));
    const egypt = {
      id: "egipto",
      name: "Pirámides de Giza y crucero por el Nilo",
      kind: "destination" as const,
      destinationId: "plan-eg",
      pinned: false,
    };
    const picked = pickRelevantStrategicContexts(
      [...turkeyPins, egypt],
      "háblame de las pirámides de Egipto y el crucero por el Nilo",
      [],
      [{ id: "plan-eg", name: "Egipto Milenario", country: "Egipto" }]
    );
    expect(picked[0]?.id).toBe("egipto");
    expect(picked.map((ctx) => ctx.id)).toContain("egipto");
    expect(picked.filter((ctx) => ctx.id.startsWith("pin-"))).toHaveLength(2);
  });

  it("en una consulta general mantiene varios contextos de todas las consultas", () => {
    const pins = ["Uno", "Dos", "Tres", "Cuatro", "Cinco"].map((name, index) => ({
      id: `pin-${index}`,
      name,
      kind: "destination" as const,
      destinationId: null,
      pinned: true,
    }));
    const picked = pickRelevantStrategicContexts(pins, "hola, ¿cómo estás?", []);
    expect(picked).toHaveLength(4);
    expect(picked.every((ctx) => ctx.pinned)).toBe(true);
  });
});
