import PDFDocument from "pdfkit";
import { describe, expect, it } from "vitest";
import {
  UPGRADE_BOX_PADDING,
  UPGRADE_ITEM_GAP,
  UPGRADE_PAGE_BOTTOM,
  UPGRADE_PAGE_TOP,
  layoutUpgradeSection,
  measureUpgradeOptionHeight,
  measureUpgradeTitleBlock,
  placeUpgradeOption,
  includedUpgradeText,
  pdfSafeText,
  renderPlanUpgradesBox,
  upgradeHeading,
  upgradePriceLabel,
  type PlanUpgradeOption,
} from "../upgradeSection";

const WIDTH = 445;

const BOSFORO: PlanUpgradeOption = {
  code: "paseo-bosforo-con-almuerzo",
  name: "Paseo por el Bósforo con almuerzo",
  price: 155,
  description: [
    "Visita a los barrios de Fener y Balat.",
    "Ingreso a la Mezquita Süleymaniye (construida por Mimar Sinan entre 1551 y 1557).",
    "",
    "Crucero por el Bósforo en transbordador regular, con vistas panorámicas a palacios otomanos, la plaza y cafés de Ortaköy, la mezquita de Mecidiye y los puentes colgantes intercontinentales.",
    "",
    "Visita al Bazar Egipcio (el segundo bazar más grande y antiguo de Estambul) para comprar especias, frutos secos, dulces, té y caviar.",
    "Almuerzo incluido durante el recorrido.",
  ].join("\n"),
};

const LONG_UPGRADES: PlanUpgradeOption[] = [
  BOSFORO,
  {
    code: "globo",
    name: "Globo aerostático",
    price: 385,
    description:
      "Se realiza estrictamente al amanecer. La recogida en el hotel es de madrugada (entre las 4:00 AM y 5:30 AM en primavera/verano, o un poco más tarde en invierno según la salida del sol), regresando a tiempo para el desayuno. El vuelo dura aproximadamente 45 a 60 minutos e incluye traslado ida y vuelta, certificado de vuelo y desayuno ligero en el punto de despegue.",
  },
  {
    name: "Noche turca",
    price: 185,
    description:
      "Espectáculo con cena y traslado ida y vuelta desde el hotel. Show en vivo con música tradicional, bailes folclóricos y danza del vientre. Incluye bebidas sin alcohol, plato principal y regreso al hotel al finalizar. No opera los lunes ni en fechas de festivo nacional.",
  },
  {
    name: "Circuito de temporada",
    price: 200,
    description:
      "Temporada de operación: exclusivamente del 15 de abril al 15 de noviembre. Las 3 actividades del circuito incluyen el vuelo en globo al amanecer en Capadocia, la visita a Pamukkale y el recorrido por Éfeso. El almuerzo está incluido durante el recorrido y el orden puede ajustarse según el clima.",
  },
  {
    code: "actividad-erciyes-ski",
    name: "Actividad Erciyes Ski",
    price: 200,
    description:
      "Temporada de operación: exclusivamente en invierno, generalmente de diciembre a marzo.\n\nEl valor de la actividad cubre transporte y asistencia. Algunos tramos en trineo, caballo o snowboard se pagan aparte y operan bajo estándares de seguridad del proveedor local.",
  },
];

function createDoc() {
  const doc = new PDFDocument({
    size: "A4",
    margins: { top: 50, bottom: 50, left: 60, right: 60 },
  });
  doc.on("data", () => {});
  return doc;
}

async function finish(doc: PDFDocument) {
  await new Promise<void>((resolve, reject) => {
    doc.on("end", () => resolve());
    doc.on("error", reject);
    doc.end();
  });
}

describe("texto de mejoras incluidas", () => {
  it("muestra el nombre y el precio, y no deja que ı corte la frase", () => {
    const text = includedUpgradeText({
      name: "Estambul Clásico con Almuerzo",
      price: 155,
      description: "Vista del Palacio de Topkapı, visita a la Basílica de Santa Sofía.",
    });
    expect(text).toContain("Estambul Clásico con Almuerzo");
    expect(text).toContain("+ 155 USD");
    expect(text).toContain("Topkapi");
    expect(text).toContain("Basílica de Santa Sofía");
    expect(pdfSafeText("Topkapı")).toBe("Topkapi");
    expect(text).not.toContain("estambul-clasico");
  });

  it("muestra el nombre y deja el código interno fuera del PDF", () => {
    const option = {
      code: "paseo-bosforo-con-almuerzo",
      name: "Paseo por el Bósforo con almuerzo",
      price: 155,
      description: "Visita a los barrios de Fener y Balat.\nIngreso a la Mezquita Süleymaniye.",
    };
    expect(upgradePriceLabel(option)).toBe("+ 155 USD");
    expect(upgradeHeading(option)).toBe("+ 155 USD  Paseo por el Bósforo con almuerzo");
    expect(upgradeHeading(option)).not.toContain("paseo-bosforo");
  });

  it("convierte un nombre guardado como código en un título legible", () => {
    expect(
      upgradeHeading({
        code: "actividad-cappa-park",
        name: "actividad-cappa-park",
        price: 200,
        description: "Temporada de operación.",
      }),
    ).toBe("+ 200 USD  Actividad Cappa Park");
  });
});

describe("layoutUpgradeSection", () => {
  it("coloca cada mejora debajo de la anterior y parte la lista si no cabe en la página", () => {
    const chunks = layoutUpgradeSection({
      startY: 80,
      pageTop: 80,
      pageBottom: 750,
      padding: 15,
      titleHeight: 20,
      itemGap: 8,
      items: [
        { id: "a", height: 300 },
        { id: "b", height: 300 },
        { id: "c", height: 300 },
      ],
    });

    expect(chunks.map((chunk) => chunk.items.map((item) => item.id))).toEqual([["a", "b"], ["c"]]);
    expect(chunks[0].pageBreakBefore).toBe(false);
    expect(chunks[0].boxY).toBe(80);
    expect(chunks[0].boxHeight).toBe(658);
    expect(chunks[0].items[0]).toMatchObject({ y: 115, height: 300 });
    expect(chunks[0].items[1]).toMatchObject({ y: 423, height: 300 });
    expect(chunks[1].pageBreakBefore).toBe(true);
    expect(chunks[1].boxY).toBe(80);
    expect(chunks[1].items[0]).toMatchObject({ y: 115, height: 300 });

    for (const chunk of chunks) {
      for (let index = 0; index < chunk.items.length; index++) {
        const item = chunk.items[index];
        expect(item.y + item.height).toBeLessThanOrEqual(chunk.boxY + chunk.boxHeight - 15);
        if (index > 0) {
          const previous = chunk.items[index - 1];
          expect(item.y).toBeGreaterThanOrEqual(previous.y + previous.height + 8);
        }
      }
    }
  });

  it("pasa a la página siguiente cuando la caja no cabe debajo del itinerario", () => {
    const chunks = layoutUpgradeSection({
      startY: 700,
      pageTop: UPGRADE_PAGE_TOP,
      pageBottom: UPGRADE_PAGE_BOTTOM,
      padding: UPGRADE_BOX_PADDING,
      titleHeight: 20,
      itemGap: UPGRADE_ITEM_GAP,
      items: [
        { id: "a", height: 120 },
        { id: "b", height: 120 },
      ],
    });

    expect(chunks).toHaveLength(1);
    expect(chunks[0].pageBreakBefore).toBe(true);
    expect(chunks[0].boxY).toBe(UPGRADE_PAGE_TOP);
    expect(chunks[0].boxY + chunks[0].boxHeight).toBeLessThanOrEqual(UPGRADE_PAGE_BOTTOM);
  });

  it("no entra en bucle si una sola mejora es más alta que la página", () => {
    const chunks = layoutUpgradeSection({
      startY: 80,
      pageTop: 80,
      pageBottom: 750,
      padding: 15,
      titleHeight: 20,
      itemGap: 8,
      items: [{ id: "huge", height: 2000 }],
    });

    expect(chunks).toHaveLength(1);
    expect(chunks[0].items).toHaveLength(1);
    expect(chunks[0].pageBreakBefore).toBe(false);
  });

  it("no arma cajas vacías", () => {
    expect(
      layoutUpgradeSection({
        startY: 80,
        pageTop: 80,
        pageBottom: 750,
        padding: 15,
        titleHeight: 20,
        itemGap: 8,
        items: [],
      }),
    ).toEqual([]);
  });
});

describe("texto real de mejoras", () => {
  it("reserva exactamente el alto que PDFKit ocupa al dibujar", async () => {
    const doc = createDoc();
    try {
      let y = 70;
      for (const option of LONG_UPGRADES) {
        const reserved = placeUpgradeOption(doc, option, 60, y, WIDTH);
        expect(reserved).toBeGreaterThan(22);
        expect(doc.y - y).toBeCloseTo(reserved, 1);
        y = doc.y + UPGRADE_ITEM_GAP;
      }
      expect(y).toBeGreaterThan(70 + LONG_UPGRADES.length * 22);
    } finally {
      await finish(doc);
    }
  });

  it("no sangra cada párrafo con el ancho del código", async () => {
    const doc = createDoc();
    try {
      doc.font("Helvetica-Bold").fontSize(10);
      const oldIndent = doc.widthOfString("+ 155 USD (paseo-bosforo-con-almuerzo): ");
      doc.font("Helvetica").fontSize(9);
      const plain = doc.heightOfString(BOSFORO.description ?? "", { width: WIDTH, lineGap: 2 });
      const indented = doc.heightOfString(BOSFORO.description ?? "", {
        width: WIDTH,
        lineGap: 2,
        indent: oldIndent,
      });
      expect(oldIndent).toBeGreaterThan(180);
      expect(plain).toBeLessThan(indented);
    } finally {
      await finish(doc);
    }
  });

  it("el paso fijo de 22px haría que las descripciones se encimen", async () => {
    const doc = createDoc();
    try {
      const heights = LONG_UPGRADES.map((option) => measureUpgradeOptionHeight(doc, option, WIDTH));
      let previousBottom = 0;
      let overlaps = false;
      heights.forEach((height, index) => {
        const top = index * 22;
        if (index > 0 && top < previousBottom) overlaps = true;
        previousBottom = top + height;
      });
      expect(heights.every((height) => height > 22)).toBe(true);
      expect(overlaps).toBe(true);
    } finally {
      await finish(doc);
    }
  });

  it("dibuja varias mejoras en cajas que contienen el texto y continúan en otra página si hace falta", async () => {
    const doc = createDoc();
    try {
      const title = "MEJORA TU PLAN (VALOR POR PERSONA):";
      const titleHeight = measureUpgradeTitleBlock(doc, title, WIDTH);
      const items = LONG_UPGRADES.map((option, index) => ({
        id: `option-${index}`,
        height: measureUpgradeOptionHeight(doc, option, WIDTH),
      }));
      const chunks = layoutUpgradeSection({
        startY: 80,
        pageTop: UPGRADE_PAGE_TOP,
        pageBottom: UPGRADE_PAGE_BOTTOM,
        padding: UPGRADE_BOX_PADDING,
        titleHeight,
        itemGap: UPGRADE_ITEM_GAP,
        items,
      });

      let newPages = 0;
      const endY = renderPlanUpgradesBox(doc, {
        leftMargin: 60,
        contentWidth: WIDTH + UPGRADE_BOX_PADDING * 2,
        startY: 80,
        title,
        upgrades: LONG_UPGRADES,
        mode: "options",
        onNewPage: () => {
          newPages += 1;
        },
      });

      const last = chunks[chunks.length - 1];
      expect(newPages).toBe(chunks.filter((chunk) => chunk.pageBreakBefore).length);
      expect(endY).toBeCloseTo(last.boxY + last.boxHeight + 10, 1);
      expect(last.boxY + last.boxHeight).toBeLessThanOrEqual(UPGRADE_PAGE_BOTTOM);
      for (const chunk of chunks) {
        for (let index = 0; index < chunk.items.length; index++) {
          const item = chunk.items[index];
          expect(item.y + item.height).toBeLessThanOrEqual(chunk.boxY + chunk.boxHeight - UPGRADE_BOX_PADDING + 0.2);
          if (index === 0) continue;
          const previous = chunk.items[index - 1];
          expect(item.y).toBeGreaterThanOrEqual(previous.y + previous.height);
        }
      }
    } finally {
      await finish(doc);
    }
  });

  it("una mejora incluida larga no queda recortada en una caja de 80px", async () => {
    const doc = createDoc();
    try {
      const startY = 120;
      const endY = renderPlanUpgradesBox(doc, {
        leftMargin: 60,
        contentWidth: 475,
        startY,
        title: "MEJORA INCLUIDA EN ESTA COTIZACIÓN:",
        upgrades: [LONG_UPGRADES[0]],
        mode: "included",
        onNewPage: () => {},
      });
      expect(endY - startY).toBeGreaterThan(80);
    } finally {
      await finish(doc);
    }
  });

  it("si no hay espacio bajo el itinerario, abre otra página en lugar de montar el texto", async () => {
    const doc = createDoc();
    try {
      let newPages = 0;
      const endY = renderPlanUpgradesBox(doc, {
        leftMargin: 60,
        contentWidth: 475,
        startY: 730,
        title: "MEJORA TU PLAN (VALOR POR PERSONA):",
        upgrades: LONG_UPGRADES,
        mode: "options",
        onNewPage: () => {
          newPages += 1;
        },
      });

      expect(newPages).toBeGreaterThan(0);
      expect(endY).toBeGreaterThan(UPGRADE_PAGE_TOP);
      expect(endY).toBeLessThanOrEqual(UPGRADE_PAGE_BOTTOM + 10);
    } finally {
      await finish(doc);
    }
  });
});
