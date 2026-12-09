// oxlint-disable complexity -- Rebuild each schema type and its OOXML relationships as one atomic archive update.
import { createHash } from "node:crypto";

import { strToU8, zipSync } from "fflate";

import {
  maxTemplateArchiveExpandedBytes,
  templateArchiveText,
} from "../package";
import {
  parseSpreadsheetRange,
  spreadsheetCellPosition,
  spreadsheetColumnName,
  spreadsheetRangesOverlap,
} from "./contract";
import type { SpreadsheetBindings, SpreadsheetRange } from "./contract";
import { spreadsheetValueHint } from "./validation-message";
import {
  readSpreadsheetWorkbook,
  resolveSpreadsheetContract,
} from "./workbook";
import type { SpreadsheetWorkbook } from "./workbook";
import {
  serializeSpreadsheetXml,
  spreadsheetXmlChildren,
  spreadsheetXmlElement,
  spreadsheetXmlTree,
} from "./xml";
import type { SpreadsheetXmlNode } from "./xml";

const helperName = "_folio_options";
const helperPath = "xl/worksheets/folio-options.xml";
const mainNamespace =
  "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const relationshipNamespace =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const local = (node: SpreadsheetXmlNode): string =>
  node.name.split(":").at(-1) ?? "";
const rangeAddress = (range: SpreadsheetRange): string =>
  `${spreadsheetColumnName(range.firstColumn)}${range.firstRow + 1}:${spreadsheetColumnName(range.lastColumn)}${range.lastRow + 1}`;
const nodeText = (node: SpreadsheetXmlNode): string =>
  node.children
    .map((child) => (typeof child === "string" ? child : nodeText(child)))
    .join("");
const validationOrigin = (ranges: SpreadsheetRange[]): string =>
  `${Math.min(...ranges.map((range) => range.firstRow))}:${Math.min(...ranges.map((range) => range.firstColumn))}`;

const subtractRange = (
  range: SpreadsheetRange,
  input: SpreadsheetRange
): SpreadsheetRange[] => {
  if (!spreadsheetRangesOverlap(range, input)) {
    return [range];
  }
  const firstRow = Math.max(range.firstRow, input.firstRow);
  const lastRow = Math.min(range.lastRow, input.lastRow);
  const firstColumn = Math.max(range.firstColumn, input.firstColumn);
  const lastColumn = Math.min(range.lastColumn, input.lastColumn);
  return [
    { ...range, lastRow: firstRow - 1 },
    { ...range, firstRow: lastRow + 1 },
    { ...range, firstRow, lastColumn: firstColumn - 1, lastRow },
    { ...range, firstColumn: lastColumn + 1, firstRow, lastRow },
  ].filter(
    (item) =>
      item.firstRow <= item.lastRow && item.firstColumn <= item.lastColumn
  );
};
const managedValidationTypes = {
  boolean: "list",
  date: "date",
  dropdown: "list",
  number: "custom",
  picture: "none",
  text: "none",
} as const;

type ValidationField =
  | SpreadsheetBindings["fields"][number]
  | NonNullable<SpreadsheetBindings["table"]>["columns"][number];

const alertTitle = "ข้อมูลไม่ถูกต้อง";
const authoredAlert = "กรุณากรอกข้อมูลให้ตรงกับชนิดของช่อง";
const clip = (value: string, maximum: number): string =>
  value.slice(0, maximum).replace(/[\uD800-\uDBFF]$/u, "");
const folioAlert = (
  { label, type }: ValidationField,
  hint = type === "text"
    ? "กรุณากรอกข้อมูลตามคำแนะนำของช่องนี้"
    : spreadsheetValueHint(type)
) => {
  const prefix = `${hint} · ช่อง: `;
  return {
    error: `${prefix}${clip(label, 255 - prefix.length)}`,
    errorTitle: alertTitle,
  };
};
const hasFolioAlert = (
  { attributes }: SpreadsheetXmlNode,
  field: ValidationField
): boolean => {
  if ((attributes.type ?? "none") !== managedValidationTypes[field.type]) {
    return false;
  }
  const legacy = `Enter a valid value for ${field.label}`;
  return (
    attributes.error === legacy ||
    attributes.error === clip(legacy, 255) ||
    (attributes.errorTitle === alertTitle &&
      (attributes.error === folioAlert(field).error ||
        (field.type === "date" &&
          attributes.error ===
            folioAlert(
              field,
              "ช่องนี้รับเฉพาะวันที่ที่มีอยู่จริงในปฏิทิน กรุณาตรวจสอบวัน เดือน และปี"
            ).error)))
  );
};

const removeValidationNodes = (
  node: SpreadsheetXmlNode,
  sheetName: string,
  managed: SpreadsheetRange[],
  retired: { range: SpreadsheetRange; field: ValidationField }[]
): void => {
  if (!managed.length && !retired.length) {
    return;
  }
  node.children = node.children.filter((child) => {
    if (typeof child === "string" || local(child) !== "dataValidation") {
      return true;
    }
    const [referenceNode] = spreadsheetXmlChildren(child, "sqref");
    const reference =
      child.attributes.sqref ?? (referenceNode && nodeText(referenceNode));
    if (!reference) {
      return true;
    }
    const original = reference
      .trim()
      .split(/\s+/u)
      .map((address) =>
        parseSpreadsheetRange(`'${sheetName.replaceAll("'", "''")}'!${address}`)
      );
    // Only retire validations attributed to prior Folio Rules, not foreign rules.
    const rewrite = [
      ...managed,
      ...retired
        .filter(({ field }) => hasFolioAlert(child, field))
        .map(({ range }) => range),
    ];
    let remaining = original;
    for (const input of rewrite) {
      remaining = remaining.flatMap((range) => subtractRange(range, input));
    }
    if (!remaining.length) {
      return false;
    }
    if (
      !original.some((range) =>
        rewrite.some((input) => spreadsheetRangesOverlap(range, input))
      )
    ) {
      return true;
    }
    // Native authoring already splits intersecting rules. If an old custom
    // relative formula still crosses a mapped cell, retain the saved artifact
    // rather than silently shifting the formula's origin in XML.
    if (
      validationOrigin(original) !== validationOrigin(remaining) &&
      child.children.some(
        (item) =>
          typeof item !== "string" &&
          ["formula1", "formula2"].includes(local(item)) &&
          /(?<![A-Za-z0-9_.$])(?:[A-Z]{1,3}\$?[1-9]\d*|\$[A-Z]{1,3}[1-9]\d*)(?![A-Za-z0-9_.])/iu.test(
            nodeText(item)
          )
      )
    ) {
      throw new Error(
        "Reapply the mapped field validation before publishing overlapping custom formulas"
      );
    }
    const nextReference = remaining.map(rangeAddress).join(" ");
    if (referenceNode) {
      referenceNode.children = [nextReference];
    } else {
      child.attributes.sqref = nextReference;
    }
    return true;
  });
  for (const child of node.children) {
    if (typeof child !== "string") {
      removeValidationNodes(child, sheetName, managed, retired);
      if (local(child) === "dataValidations") {
        child.attributes.count = String(
          spreadsheetXmlChildren(child, "dataValidation").length
        );
      }
    }
  }
  node.children = node.children.filter(
    (child) =>
      typeof child === "string" ||
      local(child) !== "dataValidations" ||
      spreadsheetXmlChildren(child, "dataValidation").length > 0
  );
};

const managedDraftOptionListMatches = (
  { archive }: SpreadsheetWorkbook,
  name: string,
  options: string[]
): boolean => {
  if (!/^_folio_options_/iu.test(name)) {
    return false;
  }
  const book = spreadsheetXmlTree(
    templateArchiveText(archive, "xl/workbook.xml")
  );
  const [names] = spreadsheetXmlChildren(book, "definedNames");
  const [sheets] = spreadsheetXmlChildren(book, "sheets");
  if (!names || !sheets) {
    return false;
  }
  const definition = spreadsheetXmlChildren(names, "definedName").find(
    (node) => node.attributes.name?.toLowerCase() === name.toLowerCase()
  );
  if (!definition || definition.attributes.localSheetId !== undefined) {
    return false;
  }
  const range = parseSpreadsheetRange(nodeText(definition));
  if (
    range.sheet !== helperName ||
    range.firstColumn !== range.lastColumn ||
    range.lastRow - range.firstRow + 1 !== options.length
  ) {
    return false;
  }
  const helper = spreadsheetXmlChildren(sheets, "sheet").find(
    (node) => node.attributes.name === helperName
  );
  const relationships = spreadsheetXmlTree(
    templateArchiveText(archive, "xl/_rels/workbook.xml.rels")
  );
  const path = spreadsheetXmlChildren(relationships, "Relationship").find(
    (node) => node.attributes.Id === helper?.attributes["r:id"]
  )?.attributes.Target;
  if (!path) {
    return false;
  }
  const [sheetData] = spreadsheetXmlChildren(
    spreadsheetXmlTree(
      templateArchiveText(
        archive,
        path.startsWith("/") ? path.slice(1) : `xl/${path}`
      )
    ),
    "sheetData"
  );
  if (!sheetData) {
    return false;
  }
  const shared = archive["xl/sharedStrings.xml"]
    ? spreadsheetXmlChildren(
        spreadsheetXmlTree(
          templateArchiveText(archive, "xl/sharedStrings.xml")
        ),
        "si"
      )
    : [];
  const values = new Map<string | undefined, string>();
  const column = spreadsheetColumnName(range.firstColumn);
  for (const row of spreadsheetXmlChildren(sheetData, "row")) {
    for (const cell of spreadsheetXmlChildren(row, "c")) {
      const address = cell.attributes.r;
      if (
        address?.match(/^[A-Z]+/u)?.[0] !== column ||
        spreadsheetXmlChildren(cell, "f").length
      ) {
        continue;
      }
      const [value] = spreadsheetXmlChildren(
        cell,
        cell.attributes.t === "inlineStr" ? "is" : "v"
      );
      if (value) {
        const text = nodeText(value);
        const item =
          cell.attributes.t === "s" ? shared[Number(text)] : undefined;
        values.set(address, item ? nodeText(item) : text);
      }
    }
  }
  return options.every(
    (option, index) =>
      values.get(`${column}${range.firstRow + index + 1}`) === option
  );
};

const generatesValidation = (field: ValidationField): boolean =>
  !field.computed &&
  !field.source &&
  (managedValidationTypes[field.type] !== "none" || Boolean(field.placeholder));

const validationPlacements = (
  bindings: SpreadsheetBindings,
  names: SpreadsheetWorkbook["names"]
) => {
  const { table } = bindings;
  const body = table && names.get(table.anchor);
  return [
    ...bindings.fields.map((field) => ({
      field,
      range: names.get(field.anchor),
    })),
    ...(body
      ? (table?.columns ?? []).map((field) => ({
          field,
          range: {
            ...body,
            firstColumn: body.firstColumn + field.offset,
            lastColumn: body.firstColumn + field.offset,
          },
        }))
      : []),
  ];
};

const xmlTrue = (value: string | undefined): boolean =>
  value === "1" || value === "true";

const worksheetValidations = (sheet: SpreadsheetXmlNode, sheetName: string) => {
  const reference = (address: string) =>
    parseSpreadsheetRange(`'${sheetName.replaceAll("'", "''")}'!${address}`);
  const validations: {
    rule: SpreadsheetXmlNode;
    ranges: SpreadsheetRange[];
  }[] = [];
  const visit = (node: SpreadsheetXmlNode): void => {
    if (local(node) === "dataValidation") {
      const [sqref] = spreadsheetXmlChildren(node, "sqref");
      const addresses = node.attributes.sqref ?? (sqref && nodeText(sqref));
      if (addresses?.trim()) {
        validations.push({
          ranges: addresses.trim().split(/\s+/u).map(reference),
          rule: node,
        });
      }
    } else if (local(node) !== "sheetData") {
      for (const child of node.children) {
        if (typeof child !== "string") {
          visit(child);
        }
      }
    }
  };
  visit(sheet);
  return validations;
};

const matchesValidation = (
  workbook: SpreadsheetWorkbook,
  field: ValidationField,
  rule: SpreadsheetXmlNode,
  origin: SpreadsheetRange
): boolean => {
  const expected = managedValidationTypes[field.type];
  const formula = (name: string) => {
    const [node] = spreadsheetXmlChildren(rule, name);
    if (!node) {
      return "";
    }
    const [child] = spreadsheetXmlChildren(node, "f");
    return nodeText(child ?? node).replace(/^=/u, "");
  };
  const first = formula("formula1");
  const numberFormula = `ISNUMBER(${spreadsheetColumnName(origin.firstColumn)}${origin.firstRow + 1})`;
  const list = field.type === "boolean" ? ["TRUE", "FALSE"] : field.options;
  const inline =
    expected === "list" &&
    list.every(
      (option) =>
        !/[,;"\r\n]/u.test(option) &&
        option.trim() === option &&
        !/^[=']/u.test(option)
    )
      ? list.join(",")
      : null;
  return !(
    (rule.attributes.type ?? "none") !== expected ||
    (field.placeholder &&
      (rule.attributes.prompt !== field.placeholder ||
        !xmlTrue(rule.attributes.showInputMessage))) ||
    (expected !== "none" &&
      (!xmlTrue(rule.attributes.allowBlank) ||
        !xmlTrue(rule.attributes.showErrorMessage) ||
        (rule.attributes.errorStyle ?? "stop") !== "stop")) ||
    (expected === "custom" && first.toUpperCase() !== numberFormula) ||
    (expected === "date" &&
      ((rule.attributes.operator ?? "between") !== "between" ||
        first !== "0" ||
        formula("formula2") !== (workbook.date1904 ? "2957003" : "2958465"))) ||
    (expected === "list" &&
      (inline === null || (first !== inline && first !== `"${inline}"`)) &&
      !managedDraftOptionListMatches(workbook, first, list))
  );
};

const sheetTree = (book: SpreadsheetWorkbook) =>
  spreadsheetXmlTree(templateArchiveText(book.archive, book.sheetPath));
const validationPredecessors = {
  autoFilter: true,
  conditionalFormatting: true,
  customSheetViews: true,
  dataConsolidate: true,
  mergeCells: true,
  phoneticPr: true,
  protectedRanges: true,
  scenarios: true,
  sheetCalcPr: true,
  sheetData: true,
  sheetProtection: true,
  sortState: true,
};
const insertValidationGroup = (
  sheet: SpreadsheetXmlNode,
  rules: SpreadsheetXmlNode
) => {
  const index = sheet.children.findLastIndex(
    (child) =>
      typeof child !== "string" &&
      Object.hasOwn(validationPredecessors, local(child))
  );
  sheet.children.splice(index + 1, 0, rules);
};

/** Repair row-shifted scalar dates and picture hints on a new editable copy only. */
export const prepareCorrectionValidations = (
  bytes: Uint8Array,
  bindings: SpreadsheetBindings,
  template: SpreadsheetWorkbook
): Uint8Array => {
  const workbook = readSpreadsheetWorkbook(bytes);
  const contract = resolveSpreadsheetContract(bindings, workbook);
  const sheet = sheetTree(workbook);
  const current = worksheetValidations(sheet, workbook.sheet);
  const published = worksheetValidations(sheetTree(template), template.sheet);
  const fields = [...contract.fields, ...(contract.table?.columns ?? [])];
  const obsolete = new Set<SpreadsheetXmlNode>();
  let changed = false;
  for (const field of contract.fields) {
    if (
      field.computed ||
      field.source ||
      !["date", "picture"].includes(field.type)
    ) {
      continue;
    }
    const base = template.names.get(field.anchor);
    const target = contract.locations[field.anchor];
    if (!base || !target || base.firstColumn !== target.firstColumn) {
      continue;
    }
    const owned = (
      { rule, ranges }: (typeof current)[number],
      book: SpreadsheetWorkbook
    ) => {
      const [cell] = ranges;
      return (
        cell &&
        ranges.length === 1 &&
        cell.firstColumn === base.firstColumn &&
        cell.lastColumn === cell.firstColumn &&
        cell.lastRow === cell.firstRow &&
        hasFolioAlert(rule, field) &&
        matchesValidation(book, field, rule, cell) &&
        (field.type !== "picture" ||
          !rule.children.some(
            (n) => typeof n !== "string" && local(n) !== "sqref"
          )) &&
        !fields.some((other) => other !== field && hasFolioAlert(rule, other))
      );
    };
    const originals = published.filter(
      (entry) =>
        owned(entry, template) && entry.ranges[0]?.firstRow === base.firstRow
    );
    const [source] = originals;
    if (!source || originals.length !== 1) {
      continue;
    }
    const candidates = current.filter((entry) => owned(entry, workbook));
    const correct = candidates.find(
      (entry) => entry.ranges[0]?.firstRow === target.firstRow
    );
    const keep = correct ?? candidates[0];
    const address = `${spreadsheetColumnName(target.firstColumn)}${target.firstRow + 1}`;
    if (keep && !correct) {
      const [ref] = spreadsheetXmlChildren(keep.rule, "sqref");
      if (ref) {
        ref.children = [address];
      } else {
        keep.rule.attributes.sqref = address;
      }
      changed = true;
    } else if (
      !keep &&
      field.type === "picture" &&
      !current.some(
        ({ rule, ranges }) =>
          hasFolioAlert(rule, field) &&
          ranges.some((range) => spreadsheetRangesOverlap(range, target))
      )
    ) {
      let [group] = spreadsheetXmlChildren(sheet, "dataValidations");
      if (!group) {
        group = spreadsheetXmlElement(sheet, "dataValidations");
        insertValidationGroup(sheet, group);
      }
      group.children.push(
        spreadsheetXmlElement(group, "dataValidation", {
          ...Object.fromEntries(
            Object.entries(source.rule.attributes).filter(
              ([key]) => !key.includes(":")
            )
          ),
          sqref: address,
        })
      );
      changed = true;
    }
    for (const entry of candidates) {
      if (entry !== keep) {
        obsolete.add(entry.rule);
      }
    }
  }
  if (!changed && !obsolete.size) {
    return bytes;
  }
  const prune = (node: SpreadsheetXmlNode): boolean => {
    if (obsolete.has(node)) {
      return false;
    }
    const name = local(node);
    if (name === "sheetData") {
      return true;
    }
    const priorLength = node.children.length;
    node.children = node.children.filter(
      (child) => typeof child === "string" || prune(child)
    );
    if (name === "dataValidations") {
      const count = spreadsheetXmlChildren(node, "dataValidation").length;
      node.attributes.count = String(count);
      return count > 0 || priorLength === node.children.length;
    }
    return !(
      (name === "ext" || name === "extLst") &&
      priorLength !== node.children.length &&
      !node.children.some((child) => typeof child !== "string")
    );
  };
  prune(sheet);
  workbook.archive[workbook.sheetPath] = strToU8(
    serializeSpreadsheetXml(sheet)
  );
  if (
    Object.values(workbook.archive).reduce(
      (sum, part) => sum + part.byteLength,
      0
    ) > maxTemplateArchiveExpandedBytes
  ) {
    throw new Error("Correction exceeds the workbook resource budget");
  }
  return zipSync(workbook.archive, { level: 6 });
};

/** Change alert metadata only on the worksheet being served for editing. */
export const refreshSpreadsheetValidationAlerts = (
  sheet: SpreadsheetXmlNode,
  workbook: SpreadsheetWorkbook,
  bindings: SpreadsheetBindings
): void => {
  const fields = validationPlacements(bindings, workbook.names);
  for (const { rule, ranges } of worksheetValidations(sheet, workbook.sheet)) {
    const candidates = fields.filter(
      ({ field, range }) =>
        range &&
        generatesValidation(field) &&
        ranges.every((part) => !subtractRange(part, range).length)
    );
    const [candidate] = candidates;
    const [origin] = ranges;
    if (!candidate || candidates.length !== 1 || !origin) {
      continue;
    }
    const { field } = candidate;
    const { error, errorTitle } = rule.attributes;
    const knownLegacyTitle =
      errorTitle === "Invalid value" || errorTitle === clip(field.label, 32);
    if (
      hasFolioAlert(rule, field) ||
      ((error === authoredAlert || (!error && knownLegacyTitle)) &&
        matchesValidation(workbook, field, rule, origin))
    ) {
      Object.assign(rule.attributes, folioAlert(field));
    }
  }
};

/** Check saved ranges without expanding them to individual cells. */
export const mismatchedSpreadsheetDraftValidations = (
  workbook: SpreadsheetWorkbook,
  bindings: SpreadsheetBindings
): string[] => {
  const sheet = spreadsheetXmlTree(
    templateArchiveText(workbook.archive, workbook.sheetPath)
  );
  const validations = worksheetValidations(sheet, workbook.sheet);
  const fields = validationPlacements(bindings, workbook.names);
  const mismatches: string[] = [];
  for (const { field, range } of fields) {
    if (!range || field.computed || field.source) {
      continue;
    }
    const generated = generatesValidation(field);
    let uncovered = [range];
    let conflict = false;
    for (const { rule, ranges } of validations) {
      const overlaps = ranges.filter((entry) =>
        spreadsheetRangesOverlap(range, entry)
      );
      if (!overlaps.length) {
        continue;
      }
      if (!generated) {
        const type = rule.attributes.type ?? "none";
        if (type === "none" || type === "custom") {
          continue;
        }
        conflict = true;
        break;
      }
      if (
        !matchesValidation(workbook, field, rule, ranges[0] as SpreadsheetRange)
      ) {
        conflict = true;
        break;
      }
      for (const overlap of overlaps) {
        uncovered = uncovered.flatMap((part) => subtractRange(part, overlap));
      }
    }
    if (conflict || (generated && uncovered.length > 0)) {
      mismatches.push(field.id);
    }
  }
  return mismatches;
};

/** Rebuild every editable field's validation from the versioned server contract. */
export const applySpreadsheetValidation = (
  bytes: Uint8Array,
  bindings: SpreadsheetBindings,
  previous?: {
    bindings: SpreadsheetBindings;
    workbook: Pick<SpreadsheetWorkbook, "names">;
  }
): Uint8Array => {
  const workbook = readSpreadsheetWorkbook(bytes);
  const contract = resolveSpreadsheetContract(
    bindings,
    workbook,
    Boolean(previous)
  );
  const { archive } = workbook;
  const book = spreadsheetXmlTree(
    templateArchiveText(archive, "xl/workbook.xml")
  );
  const [sheets] = spreadsheetXmlChildren(book, "sheets");
  if (!sheets) {
    throw new Error("Missing workbook sheets");
  }
  const relationships = spreadsheetXmlTree(
    templateArchiveText(archive, "xl/_rels/workbook.xml.rels")
  );
  const types = spreadsheetXmlTree(
    templateArchiveText(archive, "[Content_Types].xml")
  );
  let [names] = spreadsheetXmlChildren(book, "definedNames");
  if (!names) {
    names = spreadsheetXmlElement(book, "definedNames", {});
    book.children.push(names);
  }
  const previousHelper = spreadsheetXmlChildren(sheets, "sheet").find(
    (node) => node.attributes.name === helperName
  );
  const oldRelationshipId = previousHelper?.attributes["r:id"];
  const oldRelationship = spreadsheetXmlChildren(
    relationships,
    "Relationship"
  ).find((node) => node.attributes.Id === oldRelationshipId);
  const oldPart = oldRelationship?.attributes.Target;
  let currentHelperPath = helperPath;
  if (oldPart) {
    currentHelperPath = oldPart.startsWith("/")
      ? oldPart.slice(1)
      : `xl/${oldPart}`;
  }
  const helper = spreadsheetXmlTree(
    oldPart
      ? templateArchiveText(archive, currentHelperPath)
      : `<worksheet xmlns="${mainNamespace}"><sheetData/></worksheet>`
  );
  const helperData = spreadsheetXmlChildren(
    helper,
    "sheetData"
  )[0] as SpreadsheetXmlNode;
  const rules = spreadsheetXmlElement(helper, "dataValidations", {});
  const helperRows = new Map(
    spreadsheetXmlChildren(helperData, "row").map((row) => [
      Number(row.attributes.r) - 1,
      row,
    ])
  );
  const helperCells = new Map(
    [...helperRows.values()]
      .flatMap((row) => spreadsheetXmlChildren(row, "c"))
      .map((cell) => [cell.attributes.r, cell])
  );
  const shared = archive["xl/sharedStrings.xml"]
    ? spreadsheetXmlChildren(
        spreadsheetXmlTree(
          templateArchiveText(archive, "xl/sharedStrings.xml")
        ),
        "si"
      )
    : [];
  const listValue = (cell: SpreadsheetXmlNode | undefined): string | null => {
    if (!cell || spreadsheetXmlChildren(cell, "f").length) {
      return null;
    }
    if (cell.attributes.t === "inlineStr") {
      return spreadsheetXmlChildren(cell, "is").map(nodeText).join("");
    }
    if (cell.attributes.t === "s") {
      const item =
        shared[
          Number(spreadsheetXmlChildren(cell, "v").map(nodeText).join(""))
        ];
      return item ? nodeText(item) : null;
    }
    return null;
  };
  const existingLists = new Map<string, string>();
  const existingNames = new Set<string>();
  for (const defined of spreadsheetXmlChildren(names, "definedName")) {
    const name = defined.attributes.name ?? "";
    existingNames.add(name.toLowerCase());
    let range;
    try {
      range = parseSpreadsheetRange(nodeText(defined).replace(/^=/u, ""));
    } catch {
      continue;
    }
    if (
      range.sheet !== helperName ||
      range.firstColumn !== range.lastColumn ||
      range.lastRow - range.firstRow + 1 > helperCells.size
    ) {
      continue;
    }
    const values = [];
    for (let row = range.firstRow; row <= range.lastRow; row += 1) {
      values.push(
        listValue(
          helperCells.get(
            `${spreadsheetColumnName(range.firstColumn)}${row + 1}`
          )
        )
      );
    }
    if (values.every((value) => value !== null)) {
      existingLists.set(JSON.stringify(values), name);
    }
  }
  const styles = spreadsheetXmlTree(
    templateArchiveText(archive, "xl/styles.xml")
  );
  const [cellStyles] = spreadsheetXmlChildren(styles, "cellXfs");
  if (!cellStyles) {
    throw new Error("Missing workbook cell styles");
  }
  const formats = spreadsheetXmlChildren(cellStyles, "xf");
  let helperStyle = formats.findIndex(
    (format) =>
      spreadsheetXmlChildren(format, "protection")[0]?.attributes.locked === "1"
  );
  if (helperStyle === -1) {
    const [defaultStyle] = formats;
    if (!defaultStyle) {
      throw new Error("Missing default workbook style");
    }
    const lockedStyle = structuredClone(defaultStyle);
    lockedStyle.attributes.applyProtection = "1";
    lockedStyle.children = lockedStyle.children.filter(
      (node) => typeof node === "string" || local(node) !== "protection"
    );
    lockedStyle.children.push(
      spreadsheetXmlElement(lockedStyle, "protection", { locked: "1" })
    );
    helperStyle = formats.length;
    cellStyles.children.push(lockedStyle);
    cellStyles.attributes.count = String(formats.length + 1);
  }
  let optionColumn = 0;
  for (const address of helperCells.keys()) {
    optionColumn = Math.max(
      optionColumn,
      spreadsheetCellPosition(address ?? "").column + 1
    );
  }
  let optionRow = 0;
  const listReference = (id: string, options: string[]): string => {
    const existing = existingLists.get(JSON.stringify(options));
    if (existing) {
      return existing;
    }
    if (options.length > 1_048_576) {
      throw new Error("Dropdown options exceed the XLSX worksheet row limit");
    }
    if (optionRow + options.length > 1_048_576) {
      optionColumn += 1;
      optionRow = 0;
    }
    if (optionColumn > 16_383) {
      throw new Error(
        "Dropdown options exceed the XLSX worksheet column limit"
      );
    }
    const column = spreadsheetColumnName(optionColumn);
    const firstRow = optionRow + 1;
    for (const option of options) {
      if (option.length > 32_767) {
        throw new Error("A dropdown option exceeds the XLSX cell text limit");
      }
      let row = helperRows.get(optionRow);
      if (!row) {
        row = spreadsheetXmlElement(helperData, "row", {
          r: String(optionRow + 1),
        });
        helperRows.set(optionRow, row);
      }
      const cell = spreadsheetXmlElement(row, "c", {
        r: `${column}${optionRow + 1}`,
        s: String(helperStyle),
        t: "inlineStr",
      });
      const inline = spreadsheetXmlElement(cell, "is");
      const text = spreadsheetXmlElement(inline, "t", {
        "xml:space": "preserve",
      });
      text.children = [option];
      inline.children = [text];
      cell.children = [inline];
      row.children.push(cell);
      optionRow += 1;
    }
    const prefix = `_folio_options_${createHash("sha256").update(id).digest("hex").slice(0, 20)}`;
    let name = prefix;
    for (let suffix = 1; existingNames.has(name.toLowerCase()); suffix += 1) {
      name = `${prefix}_${suffix}`;
    }
    const defined = spreadsheetXmlElement(names, "definedName", {
      hidden: "1",
      name,
    });
    defined.children = [
      `'${helperName}'!$${column}$${firstRow}:$${column}$${optionRow}`,
    ];
    names.children.push(defined);
    existingNames.add(name.toLowerCase());
    existingLists.set(JSON.stringify(options), name);
    return name;
  };
  const fields = validationPlacements(contract, workbook.names);
  const sheet = spreadsheetXmlTree(
    templateArchiveText(archive, workbook.sheetPath)
  );
  const oldFields = previous
    ? validationPlacements(previous.bindings, previous.workbook.names)
    : [];
  const oldPictureHints = oldFields.some(
    ({ field }) => field.type === "picture" && !generatesValidation(field)
  )
    ? worksheetValidations(sheet, workbook.sheet)
    : [];
  const managed: SpreadsheetRange[] = [];
  for (const { field, range } of fields) {
    if (!range || !generatesValidation(field)) {
      continue;
    }
    managed.push(range);
    const rule = spreadsheetXmlElement(rules, "dataValidation", {
      allowBlank: "1",
      ...folioAlert(field),
      errorStyle: "stop",
      showErrorMessage: "1",
      sqref: rangeAddress(range),
    });
    if (field.placeholder) {
      rule.attributes.prompt = clip(field.placeholder, 255);
      rule.attributes.promptTitle = clip(field.label, 32);
      rule.attributes.showInputMessage = "1";
    }
    let formula: string | undefined;
    if (field.type === "dropdown" || field.type === "boolean") {
      rule.attributes.type = "list";
      rule.attributes.showDropDown = "0";
      formula = listReference(
        field.id,
        field.type === "boolean" ? ["TRUE", "FALSE"] : field.options
      );
    } else if (field.type === "number") {
      rule.attributes.type = "custom";
      formula = `ISNUMBER(${spreadsheetColumnName(range.firstColumn)}${range.firstRow + 1})`;
    } else if (field.type === "date") {
      rule.attributes.type = "date";
      rule.attributes.operator = "between";
      formula = "0";
      const maximum = spreadsheetXmlElement(rule, "formula2");
      maximum.children = [workbook.date1904 ? "2957003" : "2958465"];
      rule.children.push(maximum);
    }
    if (formula !== undefined) {
      const first = spreadsheetXmlElement(rule, "formula1");
      first.children = [formula];
      rule.children.unshift(first);
    }
    rules.children.push(rule);
  }
  const retired = oldFields.flatMap(({ field, range }) => {
    if (!range) {
      return [];
    }
    const moved = fields.find((entry) => entry.field.id === field.id)?.range;
    if (!generatesValidation(field)) {
      // Legacy picture Rules have no placeholder, but keep their cell-level hint.
      if (
        field.type !== "picture" ||
        field.computed ||
        field.source ||
        !moved
      ) {
        return [];
      }
      const hint = oldPictureHints.find(
        (entry) =>
          hasFolioAlert(entry.rule, field) &&
          entry.ranges.some(
            (target) =>
              spreadsheetRangesOverlap(target, range) ||
              spreadsheetRangesOverlap(target, moved)
          )
      );
      if (!hint) {
        return [];
      }
      const attributes = Object.fromEntries(
        Object.entries(hint.rule.attributes).filter(
          ([name]) => !name.includes(":")
        )
      );
      rules.children.push(
        spreadsheetXmlElement(rules, "dataValidation", {
          ...attributes,
          sqref: `${spreadsheetColumnName(moved.firstColumn)}${moved.firstRow + 1}`,
        })
      );
    }
    return moved && rangeAddress(moved) !== rangeAddress(range)
      ? [
          { field, range },
          { field, range: moved },
        ]
      : [{ field, range }];
  });
  removeValidationNodes(sheet, workbook.sheet, managed, retired);
  for (const existing of spreadsheetXmlChildren(sheet, "dataValidations")) {
    rules.children.unshift(
      ...spreadsheetXmlChildren(existing, "dataValidation")
    );
  }
  sheet.children = sheet.children.filter(
    (child) => typeof child === "string" || local(child) !== "dataValidations"
  );
  rules.name = sheet.name.includes(":")
    ? `${sheet.name.split(":")[0]}:dataValidations`
    : "dataValidations";
  // Build validation children with the worksheet namespace prefix, if present.
  const prefix = sheet.name.includes(":") ? `${sheet.name.split(":")[0]}:` : "";
  const setPrefix = (node: SpreadsheetXmlNode): void => {
    node.name = `${prefix}${local(node)}`;
    for (const child of node.children) {
      if (typeof child !== "string") {
        setPrefix(child);
      }
    }
  };
  setPrefix(rules);
  rules.attributes.count = String(rules.children.length);
  if (rules.children.length) {
    insertValidationGroup(sheet, rules);
  }
  if (optionRow || previousHelper) {
    helperData.children = [...helperRows.entries()]
      .toSorted(([a], [b]) => a - b)
      .map(([, row]) => row);
    if (!previousHelper) {
      helper.children.push(
        spreadsheetXmlElement(helper, "sheetProtection", {
          objects: "1",
          password: "DAA7",
          scenarios: "1",
          sheet: "1",
        })
      );
      const usedIds = new Set(
        spreadsheetXmlChildren(relationships, "Relationship").map(
          (node) => node.attributes.Id
        )
      );
      let relationshipId = "rIdFolioOptions";
      while (usedIds.has(relationshipId)) {
        relationshipId += "_";
      }
      relationships.children.push(
        spreadsheetXmlElement(relationships, "Relationship", {
          Id: relationshipId,
          Target: "worksheets/folio-options.xml",
          Type: `${relationshipNamespace}/worksheet`,
        })
      );
      book.attributes["xmlns:r"] = relationshipNamespace;
      const maximumSheetId = Math.max(
        0,
        ...spreadsheetXmlChildren(sheets, "sheet").map((node) =>
          Number(node.attributes.sheetId)
        )
      );
      sheets.children.push(
        spreadsheetXmlElement(sheets, "sheet", {
          name: helperName,
          "r:id": relationshipId,
          sheetId: String(maximumSheetId + 1),
          state: "veryHidden",
        })
      );
      types.children.push(
        spreadsheetXmlElement(types, "Override", {
          ContentType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml",
          PartName: `/${helperPath}`,
        })
      );
    }
    archive[currentHelperPath] = strToU8(serializeSpreadsheetXml(helper));
  }
  archive[workbook.sheetPath] = strToU8(serializeSpreadsheetXml(sheet));
  archive["xl/workbook.xml"] = strToU8(serializeSpreadsheetXml(book));
  archive["xl/_rels/workbook.xml.rels"] = strToU8(
    serializeSpreadsheetXml(relationships)
  );
  archive["[Content_Types].xml"] = strToU8(serializeSpreadsheetXml(types));
  archive["xl/styles.xml"] = strToU8(serializeSpreadsheetXml(styles));
  if (
    Object.values(archive).reduce((sum, part) => sum + part.byteLength, 0) >
    maxTemplateArchiveExpandedBytes
  ) {
    throw new Error("Dropdown options exceed the workbook resource budget");
  }
  return zipSync(archive, { level: 6 });
};
