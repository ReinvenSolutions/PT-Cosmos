import type PDFDocument from "pdfkit";

type PdfDoc = InstanceType<typeof PDFDocument>;

export const UPGRADE_BOX_PADDING = 15;
export const UPGRADE_ITEM_GAP = 8;
export const UPGRADE_TITLE_GAP = 8;
export const UPGRADE_LINE_GAP = 2;
export const UPGRADE_PAGE_TOP = 80;
export const UPGRADE_PAGE_BOTTOM = 750;

const PRICE_FONT_SIZE = 10;
const BODY_FONT_SIZE = 9;
const INCLUDED_FONT_SIZE = 10;
const TITLE_FONT_SIZE = 12;
const BOX_FILL = "#d4edfc";
const BOX_STROKE = "#0891b2";
const BOX_TEXT = "#0c4a6e";

export type PlanUpgradeOption = {
  code?: string | null;
  name?: string | null;
  description?: string | null;
  price: number | string;
};

export type UpgradeLayoutItem = {
  id: string;
  height: number;
};

export type UpgradeSectionChunk = {
  pageBreakBefore: boolean;
  boxY: number;
  boxHeight: number;
  titleY: number;
  items: Array<{ id: string; y: number; height: number }>;
};

type UpgradeDrawItem = UpgradeLayoutItem & {
  kind: "option" | "included";
  priceLabel: string;
  body: string;
  indent: number;
};

const PDF_CHAR_REPLACEMENTS: Record<string, string> = {
  "\u0131": "i",
  "\u0130": "I",
  "\u015f": "s",
  "\u015e": "S",
  "\u011f": "g",
  "\u011e": "G",
  "\u2013": "-",
  "\u2014": "-",
  "\u2018": "'",
  "\u2019": "'",
  "\u201c": '"',
  "\u201d": '"',
  "\u2026": "...",
  "\u00a0": " ",
};

/** Helvetica solo dibuja Latin-1. Un carácter como ı corta el resto de la frase. */
export function pdfSafeText(value: string): string {
  return value
    .replace(/[\u0131\u0130\u015f\u015e\u011f\u011e\u2013\u2014\u2018\u2019\u201c\u201d\u2026\u00a0]/g, (ch) => PDF_CHAR_REPLACEMENTS[ch] ?? "")
    .replace(/[^\n\r\t\u0020-\u00ff]/g, "");
}

export function upgradePriceLabel(option: PlanUpgradeOption): string {
  const priceStr = typeof option.price === "number" ? `+ ${option.price} USD` : `+ ${option.price}`;
  const code = (option.code ?? "").trim();
  const label = code ? `${priceStr} (${code}):` : `${priceStr}:`;
  return pdfSafeText(label);
}

export function upgradeBodyText(option: PlanUpgradeOption): string {
  const description = pdfSafeText(option.description?.trim() ?? "");
  const name = pdfSafeText(option.name?.trim() ?? "");
  return description || name;
}

export function includedUpgradeText(option: PlanUpgradeOption): string {
  const name = pdfSafeText(option.name?.trim() ?? "") || "Mejora";
  const priceNumber = Number(option.price);
  const price = Number.isFinite(priceNumber)
    ? `+ ${priceNumber.toLocaleString("en-US")} USD`
    : `+ ${pdfSafeText(String(option.price))} USD`;
  const description = pdfSafeText(option.description?.trim() ?? "");
  const heading = `• ${name}  ${price}`;
  return description ? `${heading}\n${description}` : heading;
}

export function upgradePriceIndent(doc: PdfDoc, priceLabel: string, width: number): number {
  doc.font("Helvetica-Bold").fontSize(PRICE_FONT_SIZE);
  const natural = doc.widthOfString(`${priceLabel} `);
  if (natural >= width - 8) return Math.max(width - 24, 0);
  return natural;
}

function optionMetrics(doc: PdfDoc, option: PlanUpgradeOption, width: number) {
  const priceLabel = upgradePriceLabel(option);
  const body = upgradeBodyText(option);
  const indent = upgradePriceIndent(doc, priceLabel, width);
  if (!body) {
    doc.font("Helvetica-Bold").fontSize(PRICE_FONT_SIZE);
    return { priceLabel, body, indent, height: doc.currentLineHeight(true) };
  }
  doc.font("Helvetica").fontSize(BODY_FONT_SIZE);
  const height = doc.heightOfString(body, {
    width,
    lineGap: UPGRADE_LINE_GAP,
    ...(indent > 0 ? { indent } : {}),
  });
  return { priceLabel, body, indent, height };
}

export function measureUpgradeOptionHeight(doc: PdfDoc, option: PlanUpgradeOption, width: number): number {
  return optionMetrics(doc, option, width).height;
}

function measureIncludedHeight(doc: PdfDoc, text: string, width: number): number {
  doc.font("Helvetica").fontSize(INCLUDED_FONT_SIZE);
  return doc.heightOfString(text, { width, lineGap: UPGRADE_LINE_GAP });
}

export function measureUpgradeTitleBlock(doc: PdfDoc, title: string, width: number): number {
  doc.font("Helvetica-Bold").fontSize(TITLE_FONT_SIZE);
  return doc.heightOfString(title, { width, lineGap: 1 }) + UPGRADE_TITLE_GAP;
}

/**
 * Reparte las mejoras en cajas que caben en la página.
 * Cada opción ocupa su altura real; la siguiente empieza debajo, nunca a un paso fijo.
 */
export function layoutUpgradeSection(input: {
  startY: number;
  pageTop: number;
  pageBottom: number;
  padding: number;
  titleHeight: number;
  itemGap: number;
  items: UpgradeLayoutItem[];
}): UpgradeSectionChunk[] {
  const { pageTop, pageBottom, padding, titleHeight, itemGap } = input;
  if (!input.items.length || pageBottom <= pageTop) return [];

  const chunks: UpgradeSectionChunk[] = [];
  let index = 0;
  let cursorY = input.startY;
  let isFirst = true;

  while (index < input.items.length) {
    let pageBreakBefore = false;
    const minNeeded = padding + titleHeight + input.items[index].height + padding;
    if (!isFirst || (minNeeded > pageBottom - cursorY && cursorY > pageTop)) {
      pageBreakBefore = true;
      cursorY = pageTop;
    }

    const packed: UpgradeLayoutItem[] = [];
    let contentHeight = padding + titleHeight;

    while (index + packed.length < input.items.length) {
      const item = input.items[index + packed.length];
      const gap = packed.length > 0 ? itemGap : 0;
      const nextContent = contentHeight + gap + item.height;
      const exceeds = cursorY + nextContent + padding > pageBottom + 0.01;
      if (exceeds && packed.length > 0) break;
      packed.push(item);
      contentHeight = nextContent;
      if (exceeds) break;
    }

    if (!packed.length) break;

    const boxY = cursorY;
    const titleY = boxY + padding;
    let itemY = titleY + titleHeight;
    const placed = packed.map((item, itemIndex) => {
      if (itemIndex > 0) itemY += itemGap;
      const placedItem = { id: item.id, y: itemY, height: item.height };
      itemY += item.height;
      return placedItem;
    });

    chunks.push({
      pageBreakBefore,
      boxY,
      boxHeight: contentHeight + padding,
      titleY,
      items: placed,
    });

    index += packed.length;
    isFirst = false;
  }

  return chunks;
}

/** Dibuja una mejora y devuelve la altura reservada. Sirve para comprobar que el texto no se sale del hueco medido. */
export function placeUpgradeOption(
  doc: PdfDoc,
  option: PlanUpgradeOption,
  x: number,
  y: number,
  width: number,
): number {
  const item = buildDrawItems(doc, [option], "options", width)[0];
  if (!item) return 0;
  drawUpgradeItem(doc, item, x, y, width, BOX_TEXT);
  return item.height;
}

function drawUpgradeItem(
  doc: PdfDoc,
  item: UpgradeDrawItem,
  x: number,
  y: number,
  width: number,
  color: string,
): void {
  if (item.kind === "included") {
    doc.fillColor(color).font("Helvetica").fontSize(INCLUDED_FONT_SIZE);
    doc.text(item.body, x, y, { width, lineGap: UPGRADE_LINE_GAP });
    return;
  }

  doc.fillColor(color).font("Helvetica-Bold").fontSize(PRICE_FONT_SIZE);
  doc.text(item.priceLabel, x, y, { lineBreak: false });
  if (!item.body) {
    doc.y = y + item.height;
    doc.x = x;
    return;
  }
  doc.fillColor(color).font("Helvetica").fontSize(BODY_FONT_SIZE);
  doc.text(item.body, x, y, {
    width,
    lineGap: UPGRADE_LINE_GAP,
    ...(item.indent > 0 ? { indent: item.indent } : {}),
  });
}

function buildDrawItems(
  doc: PdfDoc,
  upgrades: PlanUpgradeOption[],
  mode: "options" | "included",
  width: number,
): UpgradeDrawItem[] {
  const items: UpgradeDrawItem[] = [];

  upgrades.forEach((upgrade, index) => {
    if (mode === "included") {
      const body = includedUpgradeText(upgrade);
      if (body === "•") return;
      items.push({
        id: `included-${index}`,
        kind: "included",
        priceLabel: "",
        body,
        indent: 0,
        height: measureIncludedHeight(doc, body, width),
      });
      return;
    }

    const metrics = optionMetrics(doc, upgrade, width);
    items.push({
      id: `option-${index}`,
      kind: "option",
      priceLabel: metrics.priceLabel,
      body: metrics.body,
      indent: metrics.indent,
      height: metrics.height,
    });
  });

  return items;
}

export function renderPlanUpgradesBox(
  doc: PdfDoc,
  args: {
    leftMargin: number;
    contentWidth: number;
    startY: number;
    title: string;
    upgrades: PlanUpgradeOption[];
    mode: "options" | "included";
    onNewPage: () => void;
    pageTop?: number;
    pageBottom?: number;
  },
): number {
  const padding = UPGRADE_BOX_PADDING;
  const innerWidth = args.contentWidth - padding * 2;
  if (innerWidth < 40 || args.upgrades.length === 0) return args.startY;

  const pageTop = args.pageTop ?? UPGRADE_PAGE_TOP;
  const pageBottom = args.pageBottom ?? UPGRADE_PAGE_BOTTOM;
  const items = buildDrawItems(doc, args.upgrades, args.mode, innerWidth);
  if (!items.length) return args.startY;

  const titleHeight = measureUpgradeTitleBlock(doc, args.title, innerWidth);
  const chunks = layoutUpgradeSection({
    startY: args.startY,
    pageTop,
    pageBottom,
    padding,
    titleHeight,
    itemGap: UPGRADE_ITEM_GAP,
    items,
  });

  let bottom = args.startY;
  for (const chunk of chunks) {
    if (chunk.pageBreakBefore) {
      doc.addPage();
      args.onNewPage();
    }

    doc.save();
    doc
      .rect(args.leftMargin, chunk.boxY, args.contentWidth, chunk.boxHeight)
      .lineWidth(3)
      .fillAndStroke(BOX_FILL, BOX_STROKE);
    doc.restore();

    doc.fillColor(BOX_TEXT).font("Helvetica-Bold").fontSize(TITLE_FONT_SIZE);
    doc.text(args.title, args.leftMargin + padding, chunk.titleY, {
      width: innerWidth,
      lineGap: 1,
    });

    const byId = new Map(items.map((item) => [item.id, item]));
    let shift = 0;
    for (const placed of chunk.items) {
      const item = byId.get(placed.id);
      if (!item) continue;
      const y = placed.y + shift;
      drawUpgradeItem(doc, item, args.leftMargin + padding, y, innerWidth, BOX_TEXT);
      const used = doc.y - y;
      if (used > item.height + 0.75) shift += used - item.height;
    }

    bottom = Math.max(doc.y, chunk.boxY + chunk.boxHeight);
  }

  doc.font("Helvetica").fontSize(9).fillColor("#1f2937");
  doc.x = args.leftMargin;
  doc.y = bottom + 10;
  return doc.y;
}
