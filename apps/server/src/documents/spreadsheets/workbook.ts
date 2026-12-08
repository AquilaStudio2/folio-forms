import {
  canonicalAttachment,
  canonicalTableAttachments,
  attachmentSlotKey,
} from "../../responses/attachment-data";
import {
  readTemplateArchive,
  templateArchiveText,
  parseTemplateXml,
  templateAttribute,
  templateOfficeRelationshipNamespaces,
} from "../package";
import { reconcileSpreadsheetColumns } from "./columns";
import {
  parseSpreadsheetRange,
  spreadsheetCellPosition,
  spreadsheetColumnName,
  spreadsheetRangesOverlap,
} from "./contract";
import type {
  SpreadsheetBindings,
  SpreadsheetContract,
  SpreadsheetRange,
  SpreadsheetField,
  SpreadsheetColumn,
} from "./contract";
import { validateSpreadsheetRelationships } from "./hyperlinks";
import type { SpreadsheetHyperlink } from "./hyperlinks";
import { readSpreadsheetPictures } from "./picture-reader";
import { validateUploadPocEmbeddings } from "./upload-poc-package";
import { spreadsheetValueHint } from "./validation-message";

const mainNamespace =
  "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const relationshipNamespace =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const contentType =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";
export const XLSX_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

// A single pass leaves literal escape spellings behind a decoded `_x005F_`.
const decodeSpreadsheetText = (value: string): string =>
  value.replaceAll(/_x[0-9a-fA-F]{4}_/gu, (escape) =>
    String.fromCodePoint(Number.parseInt(escape.slice(2, -1), 16))
  );

export interface SpreadsheetCell {
  hasCachedValue: boolean;
  address: string;
  row: number;
  column: number;
  type: string;
  value: string | number | boolean | null;
  formula: string | null;
  style: number;
}
export interface SpreadsheetWorkbook {
  hyperlinks: SpreadsheetHyperlink[];
  localHyperlinks: SpreadsheetRange[];
  archive: Record<string, Uint8Array>;
  sheet: string;
  sheetPath: string;
  date1904: boolean;
  names: Map<string, SpreadsheetRange>;
  cells: Map<string, SpreadsheetCell>;
  merges: SpreadsheetRange[];
}

// oxlint-disable-next-line complexity -- Parse and reject unsafe package content even when collecting repairable name defects.
export const readSpreadsheetWorkbook = (
  bytes: Uint8Array,
  rejectedNames?: Set<string>
): SpreadsheetWorkbook => {
  const archive = readTemplateArchive(bytes, () => true);
  const hyperlinks = validateSpreadsheetRelationships(archive);
  let workbookType = false;
  parseTemplateXml(templateArchiveText(archive, "[Content_Types].xml"), {
    open: (element) => {
      if (
        element.local === "Override" &&
        templateAttribute(element, "PartName") === "/xl/workbook.xml"
      ) {
        workbookType =
          templateAttribute(element, "ContentType") === contentType;
      }
    },
  });
  if (
    !workbookType ||
    Object.keys(archive).some((name) =>
      /^xl\/(?:externalLinks|vbaProject)/iu.test(name)
    )
  ) {
    throw new Error(
      "Expected a non-macro XLSX workbook without external links"
    );
  }
  const sheets: { name: string; relationship: string; state: string }[] = [];
  const rawNames = new Map<string, string>();
  let date1904 = false;
  let name: string | null = null;
  let reference = "";
  parseTemplateXml(templateArchiveText(archive, "xl/workbook.xml"), {
    close: (element) => {
      if (element.local === "definedName" && name !== null) {
        if (name.startsWith("folio_")) {
          if (rawNames.has(name)) {
            if (rejectedNames) {
              rejectedNames.add(name);
            } else {
              throw new Error(`Duplicate binding: ${name}`);
            }
          }
          rawNames.set(name, reference.trim());
        }
        name = null;
      }
    },
    open: (element) => {
      if (element.uri !== mainNamespace) {
        return;
      }
      if (element.local === "workbookPr") {
        date1904 = ["1", "true"].includes(
          templateAttribute(element, "date1904") ?? ""
        );
      }
      if (element.local === "sheet") {
        sheets.push({
          name: templateAttribute(element, "name") ?? "",
          relationship:
            templateAttribute(element, "id", relationshipNamespace) ?? "",
          state: templateAttribute(element, "state") ?? "visible",
        });
      }
      if (element.local === "definedName") {
        name = templateAttribute(element, "name") ?? null;
        reference = "";
        if (
          name?.startsWith("folio_") &&
          templateAttribute(element, "localSheetId") !== undefined
        ) {
          if (rejectedNames) {
            rejectedNames.add(name);
          } else {
            throw new Error("Folio bindings must be workbook-scoped");
          }
        }
      }
    },
    text: (value) => {
      if (name !== null) {
        reference += value;
      }
    },
  });
  const editableSheets = sheets.filter(
    (entry) => entry.name !== "_folio_options"
  );
  const helpers = sheets.filter((entry) => entry.name === "_folio_options");
  const [sheet] = editableSheets;
  if (
    editableSheets.length !== 1 ||
    !sheet?.name ||
    !sheet.relationship ||
    sheet.state !== "visible" ||
    helpers.length > 1 ||
    helpers.some(
      (entry) =>
        !["hidden", "veryHidden"].includes(entry.state) || !entry.relationship
    ) ||
    new Set(sheets.map((entry) => entry.relationship)).size !== sheets.length
  ) {
    throw new Error("Excel templates must contain exactly one worksheet");
  }
  const [helper] = helpers;
  let helperFound = !helper;
  let sheetPath: string | null = null;
  parseTemplateXml(templateArchiveText(archive, "xl/_rels/workbook.xml.rels"), {
    open: (element) => {
      if (
        element.local === "Relationship" &&
        helper &&
        templateAttribute(element, "Id") === helper.relationship
      ) {
        const target = templateAttribute(element, "Target") ?? "";
        const helperPath = target.startsWith("/")
          ? target.slice(1)
          : `xl/${target}`;
        if (
          templateAttribute(element, "Type") !==
            `${relationshipNamespace}/worksheet` ||
          !/^xl\/worksheets\/[^/]+\.xml$/u.test(helperPath) ||
          !archive[helperPath]
        ) {
          throw new Error("Invalid system option worksheet");
        }
        helperFound = true;
      }
      if (
        element.local !== "Relationship" ||
        templateAttribute(element, "Id") !== sheet.relationship
      ) {
        return;
      }
      if (
        templateAttribute(element, "Type") !==
        `${relationshipNamespace}/worksheet`
      ) {
        throw new Error("Invalid worksheet relationship");
      }
      const target = templateAttribute(element, "Target") ?? "";
      sheetPath = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
      if (!/^xl\/worksheets\/[^/]+\.xml$/u.test(sheetPath)) {
        throw new Error("Invalid worksheet path");
      }
    },
  });
  if (!helperFound) {
    throw new Error("System option worksheet is unavailable");
  }
  if (!sheetPath) {
    throw new Error("Worksheet is unavailable");
  }
  validateUploadPocEmbeddings(archive, sheetPath);
  const names = new Map<string, SpreadsheetRange>();
  for (const [key, value] of rawNames) {
    if (rejectedNames?.has(key)) {
      continue;
    }
    try {
      const range = parseSpreadsheetRange(value);
      if (range.sheet !== sheet.name) {
        throw new Error("Binding references a missing worksheet");
      }
      names.set(key, range);
    } catch (error) {
      if (rejectedNames) {
        rejectedNames.add(key);
      } else if (
        key.startsWith("folio_column_") ||
        key.startsWith("folio_columns_")
      ) {
        throw new Error(
          "ตำแหน่งคอลัมน์ตารางถูกลบหรือไม่ถูกต้อง กรุณาย้อนการลบคอลัมน์ หรือลบคอลัมน์นั้นจากการตั้งค่าก่อนบันทึก",
          { cause: error }
        );
      } else {
        throw error;
      }
    }
  }
  const strings: string[] = [];
  if (archive["xl/sharedStrings.xml"]) {
    let text = "";
    let run = "";
    let inText = false;
    parseTemplateXml(templateArchiveText(archive, "xl/sharedStrings.xml"), {
      close: (element) => {
        if (element.local === "t") {
          text += decodeSpreadsheetText(run);
          inText = false;
        }
        if (element.local === "si") {
          strings.push(text);
        }
      },
      open: (element) => {
        if (element.local === "si") {
          text = "";
        }
        if (element.local === "t") {
          run = "";
          inText = true;
        }
      },
      text: (value) => {
        if (inText) {
          run += value;
        }
      },
    });
  }
  const cells = new Map<string, SpreadsheetCell>();
  const merges: SpreadsheetRange[] = [];
  const localHyperlinks: SpreadsheetRange[] = [];
  let cell: SpreadsheetCell | null = null;
  let cellValue = "";
  let formula = "";
  let inlineText = "";
  let capture: "value" | "formula" | "inline" | null = null;
  parseTemplateXml(templateArchiveText(archive, sheetPath), {
    close: (element) => {
      if (element.local === "t" && capture === "inline") {
        cellValue += decodeSpreadsheetText(inlineText);
      }
      if (["f", "v", "t"].includes(element.local)) {
        capture = null;
      }
      if (element.local !== "c" || !cell) {
        return;
      }
      if (cell.formula !== null) {
        cell.formula = formula;
      }
      if (cell.type === "s") {
        const index = Number(cellValue);
        if (
          !Number.isSafeInteger(index) ||
          index < 0 ||
          strings[index] === undefined
        ) {
          throw new Error("Invalid shared string index");
        }
        cell.value = strings[index] as string;
      } else if (cell.type === "str") {
        cell.value = decodeSpreadsheetText(cellValue);
      } else if (["inlineStr", "e", "d"].includes(cell.type)) {
        cell.value = cellValue;
      } else if (cell.type === "b") {
        if (!["0", "1"].includes(cellValue)) {
          throw new Error("Invalid boolean cell");
        }
        cell.value = cellValue === "1";
      } else if (cellValue !== "") {
        const value = Number(cellValue);
        if (!Number.isFinite(value)) {
          throw new TypeError("Invalid numeric cell");
        }
        cell.value = value;
      }
      cells.set(cell.address, cell);
      cell = null;
    },
    open: (element) => {
      if (element.uri !== mainNamespace) {
        return;
      }
      if (element.local === "mergeCell") {
        merges.push(
          parseSpreadsheetRange(
            `'${sheet.name.replaceAll("'", "''")}'!${templateAttribute(element, "ref") ?? ""}`
          )
        );
      }
      if (
        element.local === "hyperlink" &&
        templateAttribute(element, "location") &&
        !element.attributes.some(
          (attribute) =>
            attribute.local === "id" &&
            templateOfficeRelationshipNamespaces.has(attribute.uri)
        )
      ) {
        localHyperlinks.push(
          parseSpreadsheetRange(
            `'${sheet.name.replaceAll("'", "''")}'!${templateAttribute(element, "ref") ?? ""}`
          )
        );
      }
      if (element.local === "c") {
        const address = templateAttribute(element, "r") ?? "";
        if (cells.has(address)) {
          throw new Error(`Duplicate cell: ${address}`);
        }
        cell = {
          address,
          ...spreadsheetCellPosition(address),
          formula: null,
          hasCachedValue: false,
          style: Number(templateAttribute(element, "s") ?? "0"),
          type: templateAttribute(element, "t") ?? "n",
          value: null,
        };
        cellValue = "";
        formula = "";
      }
      if (!cell) {
        return;
      }
      if (element.local === "f") {
        capture = "formula";
        cell.formula = "";
      }
      if (element.local === "v") {
        capture = "value";
        cell.hasCachedValue = true;
      }
      if (element.local === "t" && cell.type === "inlineStr") {
        inlineText = "";
        capture = "inline";
        cell.hasCachedValue = true;
      }
    },
    text: (value) => {
      if (capture === "formula") {
        formula += value;
      }
      if (capture === "value") {
        cellValue += value;
      }
      if (capture === "inline") {
        inlineText += value;
      }
    },
  });
  for (const value of cells.values()) {
    if (
      value.formula &&
      (/[[\]]|\b(?:NOW|TODAY|RAND|RANDBETWEEN|WEBSERVICE|RTD|INDIRECT|OFFSET)\s*\(/iu.test(
        value.formula
      ) ||
        value.formula.includes("!"))
    ) {
      throw new Error(`Unsupported formula at ${value.address}`);
    }
  }
  return {
    archive,
    cells,
    date1904,
    hyperlinks: (hyperlinks.get(sheetPath) ?? []).map((link) => ({
      ...link,
      range: { ...link.range, sheet: sheet.name },
    })),
    localHyperlinks,
    merges,
    names,
    sheet: sheet.name,
    sheetPath,
  };
};

export const resolveSpreadsheetContract = (
  input: SpreadsheetBindings,
  workbook: SpreadsheetWorkbook,
  draft = false
): SpreadsheetContract => {
  const bindings = reconcileSpreadsheetColumns(input, workbook.names);
  const locations: Record<string, SpreadsheetRange> = {};
  const anchors = [
    ...bindings.fields.map((field) => field.anchor),
    ...(bindings.table ? [bindings.table.anchor] : []),
  ];
  for (const anchor of anchors) {
    const range = workbook.names.get(anchor);
    if (!range) {
      throw new Error(`Missing field binding: ${anchor}`);
    }
    locations[anchor] = range;
  }
  for (const field of bindings.fields) {
    const range = locations[field.anchor] as SpreadsheetRange;
    const merged = workbook.merges.find(
      (merge) => JSON.stringify(merge) === JSON.stringify(range)
    );
    if (
      (range.firstRow !== range.lastRow ||
        range.firstColumn !== range.lastColumn) &&
      !merged
    ) {
      throw new Error(
        `Select one cell or one complete merged cell: ${field.label}`
      );
    }
    if (
      workbook.merges.some(
        (merge) => spreadsheetRangesOverlap(merge, range) && merge !== merged
      )
    ) {
      throw new Error(`Field overlaps a merged cell: ${field.label}`);
    }
  }
  if (bindings.table) {
    const range = locations[bindings.table.anchor] as SpreadsheetRange;
    if (
      workbook.merges.some((merge) => spreadsheetRangesOverlap(merge, range))
    ) {
      throw new Error("Merged cells cannot cross table body rows");
    }
    if (!draft && !bindings.table.columns.some((column) => !column.computed)) {
      throw new Error("A table needs at least one input column");
    }
    if (
      bindings.table.columns.some(
        (column) => column.offset > range.lastColumn - range.firstColumn
      )
    ) {
      throw new Error("A column is outside its table");
    }
  }
  const ranges = Object.values(locations);
  if (
    ranges.some((range, index) =>
      ranges
        .slice(index + 1)
        .some((other) => spreadsheetRangesOverlap(range, other))
    )
  ) {
    throw new Error("Fields and tables cannot overlap");
  }
  return { ...bindings, locations };
};

// oxlint-disable-next-line complexity -- Each declared cell type has distinct validation and empty/cache semantics.
export const spreadsheetFieldValue = (
  cell: SpreadsheetCell | undefined,
  field: SpreadsheetField | SpreadsheetColumn,
  workbook: SpreadsheetWorkbook
): unknown => {
  if (field.computed && (!cell || cell.formula === null)) {
    throw new Error("สูตรของช่องคำนวณถูกเปลี่ยนหรือลบ");
  }
  if (!cell) {
    return null;
  }
  if (cell.type === "e") {
    throw new Error("สูตรในช่องนี้ให้ผลลัพธ์เป็นข้อผิดพลาด");
  }
  if (!field.computed && cell.formula !== null) {
    throw new Error("ช่องกรอกนี้ไม่รับสูตร กรุณากรอกค่าโดยตรง");
  }
  if (field.computed && (!cell.hasCachedValue || cell.value === null)) {
    throw new Error("ยังไม่มีผลลัพธ์จากสูตรในช่องนี้");
  }
  if (cell.value === null || cell.value === "") {
    return null;
  }
  if (field.type === "text") {
    return String(cell.value);
  }
  if (field.type === "number") {
    if (typeof cell.value !== "number") {
      throw new TypeError(spreadsheetValueHint("number"));
    }
    return cell.value;
  }
  if (field.type === "boolean") {
    if (typeof cell.value === "boolean") {
      return cell.value;
    }
    if (["true", "ใช่"].includes(String(cell.value).toLowerCase())) {
      return true;
    }
    if (["false", "ไม่ใช่"].includes(String(cell.value).toLowerCase())) {
      return false;
    }
    throw new Error(spreadsheetValueHint("boolean"));
  }
  if (field.source === "pdms-project-name") {
    return String(cell.value);
  }
  if (field.type === "dropdown") {
    if (!field.options.includes(String(cell.value))) {
      throw new Error(spreadsheetValueHint("dropdown"));
    }
    return String(cell.value);
  }
  if (typeof cell.value === "number") {
    if (!workbook.date1904 && cell.value >= 60 && cell.value < 61) {
      throw new Error(spreadsheetValueHint("date"));
    }
    const epoch = workbook.date1904
      ? Date.UTC(1904, 0, 1)
      : Date.UTC(1899, 11, 31);
    const days =
      Math.floor(cell.value) - (!workbook.date1904 && cell.value >= 61 ? 1 : 0);
    const date = new Date(epoch + days * 86_400_000);
    if (!Number.isFinite(date.getTime())) {
      throw new TypeError(spreadsheetValueHint("date"));
    }
    return date.toISOString().slice(0, 10);
  }
  const value = String(cell.value).slice(0, 10);
  const date = new Date(`${value}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/u.test(value) ||
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 10) !== value
  ) {
    throw new Error(spreadsheetValueHint("date"));
  }
  return value;
};

export const extractSpreadsheetData = (
  workbook: SpreadsheetWorkbook,
  contract: SpreadsheetContract,
  required: boolean,
  attachments: Record<string, unknown> = {},
  selectedSlots: ReadonlySet<string> = new Set(),
  rowsLosingLastAttachment?: ReadonlySet<number>
): {
  data: Record<string, unknown>;
  errors: { address: string; message: string }[];
  rowIndices: number[];
} => {
  const data: Record<string, unknown> = {};
  const errors: { address: string; message: string }[] = [];
  const rowIndices: number[] = [];
  const pictures = readSpreadsheetPictures(workbook, contract);
  const read = (
    address: string,
    field: SpreadsheetField | SpreadsheetColumn
  ): unknown => {
    try {
      const value = spreadsheetFieldValue(
        workbook.cells.get(address),
        field,
        workbook
      );
      if (required && field.required && value === null) {
        throw new Error(`ยังไม่ได้กรอกช่องบังคับ: ${field.label} (${address})`);
      }
      return value;
    } catch (error) {
      errors.push({
        address,
        message:
          error instanceof Error
            ? error.message
            : spreadsheetValueHint(field.type),
      });
      return null;
    }
  };
  const extractField = (field: SpreadsheetField): void => {
    const range = contract.locations[field.anchor] as SpreadsheetRange;
    if (field.attachment) {
      const attachment = canonicalAttachment(attachments[field.key]);
      data[field.key] = attachment;
      if (
        required &&
        field.required &&
        attachment === null &&
        !selectedSlots.has(attachmentSlotKey(field.id, null))
      ) {
        errors.push({
          address: `${spreadsheetColumnName(range.firstColumn)}${range.firstRow + 1}`,
          message: `กรุณาแนบไฟล์ในช่อง ${field.label}`,
        });
      }
      return;
    }
    if (field.type === "picture") {
      if (required && field.required && !pictures.has(field.id)) {
        errors.push({
          address: `${spreadsheetColumnName(range.firstColumn)}${range.firstRow + 1}`,
          message: `กรุณาใส่รูปภาพในช่อง ${field.label}`,
        });
      }
      return;
    }
    data[field.key] = read(
      `${spreadsheetColumnName(range.firstColumn)}${range.firstRow + 1}`,
      field
    );
  };
  for (const field of contract.fields) {
    extractField(field);
  }
  if (contract.table) {
    const { table } = contract;
    const range = contract.locations[table.anchor] as SpreadsheetRange;
    const rows = new Set<number>();
    const attached = canonicalTableAttachments(
      attachments,
      table.key,
      table.columns
        .filter((column) => column.attachment)
        .map((column) => column.key),
      range.lastRow - range.firstRow + 1
    );
    for (const rowIndex of attached.keys()) {
      rows.add(range.firstRow + rowIndex);
    }
    for (
      let rowIndex = 0;
      rowIndex <= range.lastRow - range.firstRow;
      rowIndex += 1
    ) {
      if (
        table.columns.some(
          (column) =>
            column.attachment &&
            selectedSlots.has(attachmentSlotKey(column.id, rowIndex))
        )
      ) {
        rows.add(range.firstRow + rowIndex);
      }
    }
    const inputColumns = new Map(
      table.columns
        .filter((column) => !column.computed && !column.attachment)
        .map((column) => [range.firstColumn + column.offset, column])
    );
    for (const cell of workbook.cells.values()) {
      if (
        cell.value === false &&
        rowsLosingLastAttachment?.has(cell.row) &&
        inputColumns.get(cell.column)?.type === "boolean"
      ) {
        continue;
      }
      if (
        cell.row >= range.firstRow &&
        cell.row <= range.lastRow &&
        inputColumns.has(cell.column) &&
        cell.value !== null &&
        cell.value !== ""
      ) {
        rows.add(cell.row);
      }
    }
    data[table.key] = [...rows]
      .toSorted((a, b) => a - b)
      .map((row) => {
        const values: Record<string, unknown> = {};
        const rowIndex = row - range.firstRow;
        rowIndices.push(rowIndex);
        for (const column of table.columns) {
          const address = `${spreadsheetColumnName(range.firstColumn + column.offset)}${row + 1}`;
          if (column.attachment) {
            const attachment = attached.get(rowIndex)?.[column.key] ?? null;
            values[column.key] = attachment;
            if (
              required &&
              column.required &&
              !attachment &&
              !selectedSlots.has(attachmentSlotKey(column.id, rowIndex))
            ) {
              errors.push({
                address,
                message: `กรุณาแนบไฟล์ในช่อง ${column.label} (แถว ${rowIndex + 1})`,
              });
            }
          } else {
            values[column.key] = read(address, column);
          }
        }
        return values;
      });
  }
  return { data, errors, rowIndices };
};
