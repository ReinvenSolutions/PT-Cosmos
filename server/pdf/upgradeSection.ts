import type PDFDocument from "pdfkit";

type PdfDoc = InstanceType<typeof PDFDocument>;

export const UPGRADE_BOX_PADDING = 15;
export const UPGRADE_ITEM_GAP = 14;
export const UPGRADE_PARAGRAPH_GAP = 3;
export const UPGRADE_TITLE_GAP = 8;
export const UPGRADE_LINE_GAP = 2;
export const UPGRADE_PAGE_TOP = 80;
export const UPGRADE_PAGE_BOTTOM = 750;

const PRICE_FONT_SIZE = 10;
const BODY_FONT_SIZE = 9;
const TITLE_FONT_SIZE = 12;
const HEADING_LINE_GAP = 1;
const HEADING_BODY_GAP = 5;
const BOX_FILL = "#d4edfc";
const BOX_STROKE = "#0891b2";
const BOX_TEXT = "#0c4a6e";
const BOX_RULE = "#7ec8dc";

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
  heading: string;
  body: string;
  headingHeight: number;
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

/** El código es interno. En el PDF se lee el nombre, como en la cotización. */
function readableUpgradeTitle(name: string): string {
  const trimmed = name.replace(/\s+/g, " ").trim();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(trimmed)) return trimmed;
  return trimmed
    .split("-")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export function upgradePriceLabel(option: PlanUpgradeOption): string {
  const numeric = typeof option.price === "number" ? option.price : Number(String(option.price).replace(/,/g, "").trim());
  if (Number.isFinite(numeric) && String(option.price ?? "").trim() !== "") {
    return `+ ${numeric.toLocaleString("en-US")} USD`;
  }
  const raw = pdfSafeText(String(option.price ?? "")).trim();
  if (!raw) return "+ USD";
  return raw.startsWith("+") ? raw : `+ ${raw}`;
}

export function upgradeTitle(option: PlanUpgradeOption): string {
  return pdfSafeText(readableUpgradeTitle(option.name ?? ""));
}

/** Conserva los párrafos del texto y quita espacios que desalinean las líneas. */
export function formatUpgradeDescription(value: string): string {
  const safe = pdfSafeText(value).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = safe.split("\n").map((line) => line.replace(/[ \t]+/g, " ").trim());
  const kept: string[] = [];
  let previousBlank = false;
  for (const line of lines) {
    if (!line) {
      if (!kept.length || previousBlank) continue;
      kept.push("");
      previousBlank = true;
      continue;
    }
    previousBlank = false;
    kept.push(line);
  }
  if (kept[kept.length - 1] === "") kept.pop();
  return kept.join("\n");
}

export function upgradeBodyText(option: PlanUpgradeOption): string {
  const description = formatUpgradeDescription(option.description ?? "");
  const title = upgradeTitle(option).replace(/\s+/g, " ").trim().toLowerCase();
  const flat = description.replace(/\s+/g, " ").trim().toLowerCase();
  if (!description || (title && flat === title)) return "";
  return description;
}

export function upgradeHeading(option: PlanUpgradeOption): string {
  const price = upgradePriceLabel(option);
  const title = upgradeTitle(option);
  return title ? `${price}  ${title}` : price;
}

export function includedUpgradeText(option: PlanUpgradeOption): string {
  const heading = upgradeHeading({ ...option, name: upgradeTitle(option) || option.name || "Mejora" });
  const description = upgradeBodyText(option);
  return description ? `${heading}\n${description}` : heading;
}

function bodyTextOptions(width: number) {
  return {
    width,
    align: "left" as const,
    lineGap: UPGRADE_LINE_GAP,
    paragraphGap: UPGRADE_PARAGRAPH_GAP,
  };
}

function optionMetrics(doc: PdfDoc, option: PlanUpgradeOption, width: number) {
  const heading = upgradeHeading(option);
  const body = upgradeBodyText(option);
  doc.font("Helvetica-Bold").fontSize(PRICE_FONT_SIZE);
  const headingHeight = doc.heightOfString(heading, { width, align: "left", lineGap: HEADING_LINE_GAP });
  if (!body) return { heading, body, headingHeight, height: headingHeight };
  doc.font("Helvetica").fontSize(BODY_FONT_SIZE);
  const bodyHeight = doc.heightOfString(body, bodyTextOptions(width));
  return { heading, body, headingHeight, height: headingHeight + HEADING_BODY_GAP + bodyHeight };
}

export function measureUpgradeOptionHeight(doc: PdfDoc, option: PlanUpgradeOption, width: number): number {
  return optionMetrics(doc, option, width).height;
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
  doc.fillColor(color).font("Helvetica-Bold").fontSize(PRICE_FONT_SIZE);
  doc.text(item.heading, x, y, { width, align: "left", lineGap: HEADING_LINE_GAP });
  if (!item.body) {
    doc.x = x;
    doc.y = y + item.height;
    return;
  }
  doc.fillColor(color).font("Helvetica").fontSize(BODY_FONT_SIZE);
  doc.text(item.body, x, y + item.headingHeight + HEADING_BODY_GAP, bodyTextOptions(width));
}

function drawUpgradeDivider(doc: PdfDoc, x: number, y: number, width: number): void {
  doc.save();
  doc.strokeColor(BOX_RULE).lineWidth(0.8).moveTo(x, y).lineTo(x + width, y).stroke();
  doc.restore();
}

function buildDrawItems(
  doc: PdfDoc,
  upgrades: PlanUpgradeOption[],
  _mode: "options" | "included",
  width: number,
): UpgradeDrawItem[] {
  return upgrades.map((upgrade, index) => {
    const metrics = optionMetrics(doc, upgrade, width);
    return {
      id: `option-${index}`,
      heading: metrics.heading,
      body: metrics.body,
      headingHeight: metrics.headingHeight,
      height: metrics.height,
    };
  });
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
    chunk.items.forEach((placed, itemIndex) => {
      const item = byId.get(placed.id);
      if (!item) return;
      const y = placed.y + shift;
      const x = args.leftMargin + padding;
      if (itemIndex > 0) drawUpgradeDivider(doc, x, y - UPGRADE_ITEM_GAP / 2, innerWidth);
      drawUpgradeItem(doc, item, x, y, innerWidth, BOX_TEXT);
      const used = doc.y - y;
      if (used > item.height + 0.75) shift += used - item.height;
    });

    bottom = Math.max(doc.y, chunk.boxY + chunk.boxHeight);
  }

  doc.font("Helvetica").fontSize(9).fillColor("#1f2937");
  doc.x = args.leftMargin;
  doc.y = bottom + 10;
  return doc.y;
}
