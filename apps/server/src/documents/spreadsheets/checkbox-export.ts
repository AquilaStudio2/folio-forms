import { strToU8, zipSync } from "fflate";
import { SaxesParser } from "saxes";
import type { SaxesTagNS } from "saxes";

import { templateArchiveText } from "../package";
import { spreadsheetColumnName } from "./contract";
import type {
  SpreadsheetBindings,
  SpreadsheetColumn,
  SpreadsheetField,
} from "./contract";
import {
  readSpreadsheetWorkbook,
  resolveSpreadsheetContract,
} from "./workbook";
import type { SpreadsheetCell, SpreadsheetWorkbook } from "./workbook";

const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const relationships =
  "http://schemas.openxmlformats.org/package/2006/relationships";
const contentTypes =
  "http://schemas.openxmlformats.org/package/2006/content-types";
const bagNamespace =
  "http://schemas.microsoft.com/office/spreadsheetml/2022/featurepropertybag";
const bagRelationship =
  "http://schemas.microsoft.com/office/2022/11/relationships/FeaturePropertyBag";
const bagType = "application/vnd.ms-excel.featurepropertybag+xml";
const bagTarget = "featurePropertyBag/featurePropertyBag.xml";
const bagPath = `xl/${bagTarget}`;
const extensionId = "{C7286773-470A-42A8-94C5-96B5CB345126}";
const relsPath = "xl/_rels/workbook.xml.rels";
const typesPath = "[Content_Types].xml";

// XlsxWriter 3.2.9: xfComplement index 0 maps to the third (XFComplement) bag.
const bags = `<FeaturePropertyBags xmlns="${bagNamespace}"><bag type="Checkbox"/><bag type="XFControls"><bagId k="CellControl">0</bagId></bag><bag type="XFComplement"><bagId k="XFControls">1</bagId></bag><bag type="XFComplements" extRef="XFComplementsMapperExtRef"><a k="MappedFeaturePropertyBags"><bagId>2</bagId></a></bag></FeaturePropertyBags>`;

interface Element {
  tag: SaxesTagNS;
  start: number;
  openEnd: number;
  closeStart: number;
  end: number;
}
interface Patch {
  start: number;
  end: number;
  text: string;
}
const scan = (
  xml: string,
  visit: (element: Element, parents: readonly Element[]) => void
) => {
  const parser = new SaxesParser({ xmlns: true });
  const stack: Element[] = [];
  parser.on("doctype", () => {
    throw new Error("Document types are not allowed");
  });
  parser.on("opentag", (tag) => {
    const openEnd = parser.position;
    stack.push({
      closeStart: openEnd,
      end: openEnd,
      openEnd,
      start: xml.lastIndexOf("<", openEnd - 1),
      tag,
    });
  });
  parser.on("closetag", () => {
    const node = stack.pop();
    if (!node) {
      throw new Error("Missing XML opening tag");
    }
    if (!node.tag.isSelfClosing) {
      node.end = parser.position;
      node.closeStart = xml.lastIndexOf("<", node.end - 1);
    }
    visit(node, stack);
  });
  parser.write(xml).close();
};

const is = (
  node: Element | undefined,
  uri: string,
  local: string
): node is Element => node?.tag.uri === uri && node.tag.local === local;
const styleIndex = (node: Element | undefined, key: string) =>
  Number(node?.tag.attributes[key]?.value ?? 0);
const isNativeBoolean = (cell: SpreadsheetCell) =>
  cell.type === "b" && typeof cell.value === "boolean" && cell.formula === null;
const attr = (node: Element, name: string) => node.tag.attributes[name]?.value;
const qualified = (node: Element, name: string) =>
  node.tag.prefix ? `${node.tag.prefix}:${name}` : name;
const add = (node: Element, text: string): Patch => ({
  end: node.closeStart,
  start: node.closeStart,
  text,
});
const opening = (
  xml: string,
  node: Element,
  name: string,
  value: number
): Patch => {
  const source = xml.slice(node.start, node.openEnd);
  const text =
    attr(node, name) === undefined
      ? source.replace(/\/?>$/u, (end) => ` ${name}="${value}"${end}`)
      : source.replaceAll(
          /\s+(?<key>[^\s=]+)\s*=\s*(?:"[^"]*"|'[^']*')/gu,
          (match, key) => (key === name ? ` ${name}="${value}"` : match)
        );
  return { end: node.openEnd, start: node.start, text };
};
const apply = (xml: string, patches: Patch[]) => {
  let start = 0;
  const result: string[] = [];
  for (const patch of patches.toSorted((a, b) => a.start - b.start)) {
    result.push(xml.slice(start, patch.start), patch.text);
    start = patch.end;
  }
  result.push(xml.slice(start));
  return result.join("");
};

// Export has no per-Response prefill provenance. Do not decorate potentially locked prefill fields.
const editable = (field: SpreadsheetField | SpreadsheetColumn) =>
  field.type === "boolean" &&
  !field.computed &&
  !field.source &&
  !field.attachment &&
  !(
    "prefillPolicy" in field &&
    field.prefillPolicy === "lock_when_available" &&
    field.prefillPointer
  ) &&
  !("unbound" in field && field.unbound);

const isWorksheetCell = (
  node: Element,
  [root, data, row]: readonly Element[]
) =>
  is(root, main, "worksheet") &&
  is(data, main, "sheetData") &&
  is(row, main, "row") &&
  is(node, main, "c") &&
  attr(node, "t") === "b";

const packageParts = ({ archive }: SpreadsheetWorkbook) => {
  const rels = templateArchiveText(archive, relsPath);
  const types = templateArchiveText(archive, typesPath);
  let relRoot: Element | undefined;
  let typeRoot: Element | undefined;
  let stylesPath: string | undefined;
  let conflict = false;
  const ids = new Set<string | undefined>();
  scan(rels, (node, parents) => {
    if (!parents.length && is(node, relationships, "Relationships")) {
      relRoot = node;
    }
    if (parents.length !== 1 || !is(node, relationships, "Relationship")) {
      return;
    }
    ids.add(attr(node, "Id"));
    const type = attr(node, "Type");
    if (type?.toLowerCase() === bagRelationship.toLowerCase()) {
      conflict = true;
    }
    if (
      type ===
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles"
    ) {
      const target = attr(node, "Target");
      if (stylesPath || !target || attr(node, "TargetMode") === "External") {
        conflict = true;
      } else {
        stylesPath = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
      }
    }
  });
  scan(types, (node, parents) => {
    if (!parents.length && is(node, contentTypes, "Types")) {
      typeRoot = node;
    }
    if (
      attr(node, "ContentType")?.toLowerCase() === bagType ||
      attr(node, "PartName")?.toLowerCase() === `/${bagPath.toLowerCase()}`
    ) {
      conflict = true;
    }
  });
  if (
    conflict ||
    !stylesPath ||
    !relRoot ||
    relRoot.tag.isSelfClosing ||
    !typeRoot ||
    typeRoot.tag.isSelfClosing
  ) {
    return;
  }
  return { ids, relRoot, rels, stylesPath, typeRoot, types };
};

// Keep every byte outside the new style references and OPC additions, including foreign XML.
const decorate = (
  workbook: SpreadsheetWorkbook,
  candidates: ReadonlySet<string>
) => {
  const parts = packageParts(workbook);
  if (!parts) {
    return;
  }
  const { ids, relRoot, rels, stylesPath, typeRoot, types } = parts;
  const { archive, sheetPath } = workbook;
  let conflict = false;

  const styles = templateArchiveText(archive, stylesPath);
  const sheet = templateArchiveText(archive, sheetPath);
  const xfs: Element[] = [];
  const extended = new Set<Element>();
  let xfsNode: Element | undefined;
  scan(styles, (node, parents) => {
    if (
      node.tag.uri === bagNamespace ||
      attr(node, "uri")?.toUpperCase() === extensionId
    ) {
      conflict = true;
    }
    if (!is(parents[0], main, "styleSheet")) {
      return;
    }
    if (parents.length === 1 && is(node, main, "cellXfs")) {
      if (xfsNode) {
        conflict = true;
      }
      xfsNode = node;
    }
    if (!is(parents[1], main, "cellXfs")) {
      return;
    }
    if (parents.length === 2 && is(node, main, "xf")) {
      xfs.push(node);
    }
    const xf = parents.at(2);
    if (
      parents.length === 3 &&
      is(xf, main, "xf") &&
      is(node, main, "extLst")
    ) {
      extended.add(xf);
    }
  });
  if (
    conflict ||
    !xfsNode ||
    !xfs.length ||
    (attr(xfsNode, "count") !== undefined &&
      Number(attr(xfsNode, "count")) !== xfs.length)
  ) {
    return;
  }

  const sheetPatches: Patch[] = [];
  const clones = new Map<number, { style: number; xml: string }>();
  const decorated = new Map<string, number>();
  let inheritedColumnStyle = false;
  let implicitStyle = false;
  scan(sheet, (node, parents) => {
    if (
      is(node, main, "col") &&
      is(parents[1], main, "cols") &&
      styleIndex(node, "style") !== 0
    ) {
      inheritedColumnStyle = true;
    }
    if (parents.length !== 3 || !isWorksheetCell(node, parents)) {
      return;
    }
    const address = attr(node, "r");
    if (!address || !candidates.has(address)) {
      return;
    }
    const current = attr(node, "s");
    if (current === undefined) {
      implicitStyle = true;
      if (styleIndex(parents[2], "s") !== 0) {
        conflict = true;
      }
    }
    const index = styleIndex(node, "s");
    const xf = xfs[index];
    if (!xf || extended.has(xf) || decorated.has(address)) {
      conflict = true;
      return;
    }
    const existing = clones.get(index);
    const style = existing?.style ?? xfs.length + clones.size;
    if (!existing) {
      const extList = qualified(xf, "extLst");
      const ext = qualified(xf, "ext");
      const extension = `<${extList}><${ext} uri="${extensionId}"><xfpb:xfComplement xmlns:xfpb="${bagNamespace}" i="0"/></${ext}></${extList}>`;
      const clone = xf.tag.isSelfClosing
        ? `${styles.slice(xf.start, xf.openEnd - 2)}>${extension}</${xf.tag.name}>`
        : `${styles.slice(xf.start, xf.closeStart)}${extension}${styles.slice(xf.closeStart, xf.end)}`;
      clones.set(index, { style, xml: clone });
    }
    decorated.set(address, style);
    sheetPatches.push(opening(sheet, node, "s", style));
  });
  if (
    conflict ||
    (implicitStyle && inheritedColumnStyle) ||
    decorated.size !== candidates.size
  ) {
    return;
  }

  let number = ids.size + 1;
  while (ids.has(`rId${number}`)) {
    number += 1;
  }
  const result = zipSync({
    ...archive,
    [bagPath]: strToU8(bags),
    [relsPath]: strToU8(
      apply(rels, [
        add(
          relRoot,
          `<${qualified(relRoot, "Relationship")} Id="rId${number}" Type="${bagRelationship}" Target="${bagTarget}"/>`
        ),
      ])
    ),
    [sheetPath]: strToU8(apply(sheet, sheetPatches)),
    [stylesPath]: strToU8(
      apply(styles, [
        opening(styles, xfsNode, "count", xfs.length + clones.size),
        add(xfsNode, [...clones.values()].map(({ xml }) => xml).join("")),
      ])
    ),
    [typesPath]: strToU8(
      apply(types, [
        add(
          typeRoot,
          `<${qualified(typeRoot, "Override")} PartName="/${bagPath}" ContentType="${bagType}"/>`
        ),
      ])
    ),
  });
  const verified = readSpreadsheetWorkbook(result);
  for (const [address, index] of decorated) {
    const cell = verified.cells.get(address);
    if (
      cell?.type !== "b" ||
      cell.style !== index ||
      cell.value !== workbook.cells.get(address)?.value
    ) {
      return;
    }
  }
  return result;
};

/** Unsupported presentation metadata leaves the verified Boolean values intact. */
export const decorateSpreadsheetCheckboxes = (
  bytes: Uint8Array,
  bindings: SpreadsheetBindings
): Uint8Array => {
  const workbook = readSpreadsheetWorkbook(bytes);
  const contract = resolveSpreadsheetContract(bindings, workbook);
  const { table: tableBinding } = contract;
  const table = tableBinding && contract.locations[tableBinding.anchor];
  const scalars = new Set<string>();
  for (const field of contract.fields) {
    const range = contract.locations[field.anchor];
    if (range && editable(field)) {
      scalars.add(
        `${spreadsheetColumnName(range.firstColumn)}${range.firstRow + 1}`
      );
    }
  }
  const columns = new Set(
    table && tableBinding
      ? tableBinding.columns
          .filter(editable)
          .map((field) => table.firstColumn + field.offset)
      : []
  );
  const candidates = new Set<string>();
  for (const cell of workbook.cells.values()) {
    if (
      isNativeBoolean(cell) &&
      (scalars.has(cell.address) ||
        (table &&
          cell.row >= table.firstRow &&
          cell.row <= table.lastRow &&
          columns.has(cell.column))) &&
      !workbook.merges.some(
        (merge) =>
          cell.row >= merge.firstRow &&
          cell.row <= merge.lastRow &&
          cell.column >= merge.firstColumn &&
          cell.column <= merge.lastColumn &&
          (cell.row !== merge.firstRow || cell.column !== merge.firstColumn)
      )
    ) {
      candidates.add(cell.address);
    }
  }
  if (
    !candidates.size ||
    Object.keys(workbook.archive).some(
      (name) =>
        name.toLowerCase() === bagPath.toLowerCase() ||
        /^_xmlsignatures\//iu.test(name)
    )
  ) {
    return bytes;
  }
  try {
    return decorate(workbook, candidates) ?? bytes;
  } catch {
    return bytes;
  }
};
