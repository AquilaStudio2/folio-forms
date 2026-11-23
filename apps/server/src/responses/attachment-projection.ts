import { strToU8, zipSync } from "fflate";

import {
  templateArchiveText,
  templateRelationshipPartPath,
} from "../documents/package";
import {
  spreadsheetCellPosition,
  spreadsheetColumnName,
} from "../documents/spreadsheets/contract";
import type { SpreadsheetWorkbook } from "../documents/spreadsheets/workbook";
import {
  serializeSpreadsheetXml,
  spreadsheetXmlChildren,
  spreadsheetXmlElement,
  spreadsheetXmlTree,
} from "../documents/spreadsheets/xml";
import type { SpreadsheetXmlNode } from "../documents/spreadsheets/xml";

const relationshipNamespace =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const afterHyperlinks =
  /^(?:printOptions|pageMargins|pageSetup|headerFooter|rowBreaks|colBreaks|customProperties|cellWatches|ignoredErrors|smartTags|drawing|legacyDrawing|legacyDrawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)$/u;
const addressOf = (node: SpreadsheetXmlNode): string => {
  const [first = "", last = first] = (node.attributes.ref ?? "")
    .replaceAll("$", "")
    .split(":");
  return first === last ? first : "";
};
const relationshipId = (node: SpreadsheetXmlNode): string | undefined =>
  Object.entries(node.attributes).find(([key]) => key.endsWith(":id"))?.[1];

export const spreadsheetCellLinks = (
  workbook: SpreadsheetWorkbook
): Map<string, string> => {
  const links = new Map<string, string>();
  for (const { range, target } of workbook.hyperlinks) {
    if (
      range.firstRow === range.lastRow &&
      range.firstColumn === range.lastColumn
    ) {
      links.set(
        `${spreadsheetColumnName(range.firstColumn)}${range.firstRow + 1}`,
        target
      );
    }
  }
  return links;
};

const insertCell = (
  data: SpreadsheetXmlNode,
  rows: Map<number, SpreadsheetXmlNode>,
  address: string
): SpreadsheetXmlNode => {
  const position = spreadsheetCellPosition(address);
  const rowNumber = position.row + 1;
  let row = rows.get(rowNumber);
  if (!row) {
    row = spreadsheetXmlElement(data, "row", { r: String(rowNumber) });
    const next = data.children.findIndex(
      (node) =>
        typeof node !== "string" && Number(node.attributes.r) > rowNumber
    );
    data.children.splice(next === -1 ? data.children.length : next, 0, row);
    rows.set(rowNumber, row);
  }
  const cell = spreadsheetXmlElement(row, "c", { r: address });
  const next = row.children.findIndex(
    (node) =>
      typeof node !== "string" &&
      (!node.attributes.r ||
        spreadsheetCellPosition(node.attributes.r).column > position.column)
  );
  row.children.splice(next === -1 ? row.children.length : next, 0, cell);
  return cell;
};

// Change only trusted attachment coordinates; keep cell styles, artwork and other links.
// oxlint-disable-next-line complexity -- Update the worksheet and its hyperlink relationships together.
export const rewriteSpreadsheetAttachmentLinks = (
  bytes: Uint8Array,
  workbook: SpreadsheetWorkbook,
  targets: ReadonlyMap<string, string>
): Uint8Array => {
  const currentLinks = spreadsheetCellLinks(workbook);
  const writes = new Map<string, string>();
  for (const [address, target] of targets) {
    if (
      (workbook.cells.get(address)?.value ?? "") !== target ||
      (currentLinks.get(address) ?? "") !== target
    ) {
      writes.set(address, target);
    }
  }
  if (!writes.size) {
    return bytes;
  }
  const { archive, sheetPath } = workbook;
  const sheet = spreadsheetXmlTree(templateArchiveText(archive, sheetPath));
  const [data] = spreadsheetXmlChildren(sheet, "sheetData");
  if (!data) {
    throw new Error("Missing worksheet data");
  }
  const rows = new Map(
    spreadsheetXmlChildren(data, "row").map((row) => [
      Number(row.attributes.r),
      row,
    ])
  );
  const cells = new Map(
    [...rows.values()].flatMap((row) =>
      spreadsheetXmlChildren(row, "c").map(
        (cell) => [cell.attributes.r, cell] as const
      )
    )
  );
  let [links] = spreadsheetXmlChildren(sheet, "hyperlinks");
  const relPath = templateRelationshipPartPath(sheetPath);
  const relationships = spreadsheetXmlTree(
    archive[relPath]
      ? templateArchiveText(archive, relPath)
      : '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>'
  );
  const removed = new Set<string>();
  if (links) {
    links.children = links.children.filter((node) => {
      if (typeof node === "string" || !writes.has(addressOf(node))) {
        return true;
      }
      const id = relationshipId(node);
      if (id) {
        removed.add(id);
      }
      return false;
    });
    for (const link of spreadsheetXmlChildren(links, "hyperlink")) {
      removed.delete(relationshipId(link) ?? "");
    }
    relationships.children = relationships.children.filter(
      (node) =>
        typeof node === "string" || !removed.has(node.attributes.Id ?? "")
    );
  }
  const ids = new Set(
    spreadsheetXmlChildren(relationships, "Relationship").map(
      (node) => node.attributes.Id
    )
  );
  let nextId = 1;
  for (const [address, target] of writes) {
    const cell =
      cells.get(address) ?? (target ? insertCell(data, rows, address) : null);
    if (!cell) {
      continue;
    }
    delete cell.attributes.t;
    cell.children = cell.children.filter(
      (node) =>
        typeof node !== "string" &&
        !["v", "f", "is"].includes(node.name.split(":").at(-1) ?? "")
    );
    if (!target) {
      continue;
    }
    cell.attributes.t = "inlineStr";
    const inline = spreadsheetXmlElement(cell, "is");
    const text = spreadsheetXmlElement(inline, "t");
    text.children.push(target);
    inline.children.push(text);
    cell.children.unshift(inline);
    if (!links) {
      links = spreadsheetXmlElement(sheet, "hyperlinks");
      const next = sheet.children.findIndex(
        (node) =>
          typeof node !== "string" &&
          afterHyperlinks.test(node.name.split(":").at(-1) ?? "")
      );
      sheet.children.splice(
        next === -1 ? sheet.children.length : next,
        0,
        links
      );
    }
    while (ids.has(`rId${nextId}`)) {
      nextId += 1;
    }
    const id = `rId${nextId}`;
    nextId += 1;
    links.children.push(
      spreadsheetXmlElement(links, "hyperlink", {
        "r:id": id,
        ref: address,
        "xmlns:r": relationshipNamespace,
      })
    );
    relationships.children.push(
      spreadsheetXmlElement(relationships, "Relationship", {
        Id: id,
        Target: target,
        TargetMode: "External",
        Type: `${relationshipNamespace}/hyperlink`,
      })
    );
  }
  if (links && !spreadsheetXmlChildren(links, "hyperlink").length) {
    sheet.children.splice(sheet.children.indexOf(links), 1);
  }
  archive[sheetPath] = strToU8(serializeSpreadsheetXml(sheet));
  archive[relPath] = strToU8(serializeSpreadsheetXml(relationships));
  return zipSync(archive);
};
