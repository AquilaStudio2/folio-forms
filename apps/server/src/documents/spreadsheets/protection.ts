import { strToU8, zipSync } from "fflate";

import { spreadsheetAttachmentSlots } from "../../responses/attachment-data";
import {
  maxTemplateArchiveExpandedBytes,
  templateArchiveText,
} from "../package";
import type { SpreadsheetContract, SpreadsheetRange } from "./contract";
import { spreadsheetColumnName } from "./contract";
import { refreshSpreadsheetValidationAlerts } from "./validation";
import { readSpreadsheetWorkbook } from "./workbook";
import type { SpreadsheetCell, SpreadsheetWorkbook } from "./workbook";
import {
  spreadsheetXmlTree,
  spreadsheetXmlChildren,
  spreadsheetXmlElement,
  serializeSpreadsheetXml,
} from "./xml";
import type { SpreadsheetXmlNode } from "./xml";

const inputRangeContains = (
  range: SpreadsheetRange,
  row: number,
  column: number
): boolean =>
  row >= range.firstRow &&
  row <= range.lastRow &&
  column >= range.firstColumn &&
  column <= range.lastColumn;
export const spreadsheetInputRanges = (
  contract: SpreadsheetContract,
  locked: ReadonlySet<string> = new Set()
): (SpreadsheetRange & { text: boolean })[] => {
  const ranges: (SpreadsheetRange & { text: boolean })[] = [];
  for (const field of contract.fields) {
    const range = contract.locations[field.anchor] as SpreadsheetRange;
    const address = `${spreadsheetColumnName(range.firstColumn)}${range.firstRow + 1}`;
    if (
      !field.computed &&
      !field.source &&
      !field.attachment &&
      field.type !== "picture" &&
      !field.unbound &&
      !locked.has(field.id) &&
      !locked.has(field.key) &&
      !locked.has(address)
    ) {
      ranges.push({ ...range, text: field.type === "text" });
    }
  }
  if (contract.table) {
    const body = contract.locations[contract.table.anchor] as SpreadsheetRange;
    for (const column of contract.table.columns.filter(
      (field) =>
        !field.computed &&
        !field.source &&
        !field.attachment &&
        !locked.has(field.id)
    )) {
      ranges.push({
        ...body,
        firstColumn: body.firstColumn + column.offset,
        lastColumn: body.firstColumn + column.offset,
        text: column.type === "text",
      });
    }
  }
  return ranges;
};

const protectedCellChanged = (
  before: SpreadsheetCell | undefined,
  after: SpreadsheetCell | undefined
): boolean =>
  (before?.formula ?? null) !== (after?.formula ?? null) ||
  (before?.formula === null &&
    (before.value ?? null) !== (after?.value ?? null)) ||
  (!before && after?.value !== null && after?.value !== undefined);

const validateAttachmentTableStructure = (
  previous: SpreadsheetWorkbook,
  current: SpreadsheetWorkbook
): void => {
  const before = spreadsheetXmlTree(
    templateArchiveText(previous.archive, previous.sheetPath)
  );
  const after = spreadsheetXmlTree(
    templateArchiveText(current.archive, current.sheetPath)
  );
  const [protection] = spreadsheetXmlChildren(after, "sheetProtection");
  // Row counts cannot prove identity; retain the native structural barriers.
  if (
    !["1", "true"].includes(protection?.attributes.sheet ?? "") ||
    !["1", "true"].includes(protection?.attributes.sort ?? "") ||
    !["1", "true"].includes(protection?.attributes.autoFilter ?? "") ||
    [
      "sort",
      "autoFilter",
      "insertRows",
      "deleteRows",
      "insertColumns",
      "deleteColumns",
      "formatCells",
      "formatRows",
      "formatColumns",
    ].some((attribute) =>
      ["0", "false"].includes(protection?.attributes[attribute] ?? "")
    ) ||
    JSON.stringify(
      spreadsheetXmlChildren(before, "sortState").map(serializeSpreadsheetXml)
    ) !==
      JSON.stringify(
        spreadsheetXmlChildren(after, "sortState").map(serializeSpreadsheetXml)
      )
  ) {
    throw new Error("ยังยืนยันตำแหน่งไฟล์กับแถวไม่ได้ ยังไม่บันทึก กรุณาคงหน้านี้ไว้");
  }
};

const validateAttachmentCellProtection = (
  current: SpreadsheetWorkbook,
  contract: SpreadsheetContract
): void => {
  const [formats] = spreadsheetXmlChildren(
    spreadsheetXmlTree(templateArchiveText(current.archive, "xl/styles.xml")),
    "cellXfs"
  );
  const styles = formats ? spreadsheetXmlChildren(formats, "xf") : [];
  for (const slot of spreadsheetAttachmentSlots(contract)) {
    const style = styles[current.cells.get(slot.address)?.style ?? 0];
    if (
      !style ||
      ["0", "false"].includes(
        spreadsheetXmlChildren(style, "protection")[0]?.attributes.locked ?? ""
      )
    ) {
      throw new Error("ยังยืนยันตำแหน่งไฟล์กับแถวไม่ได้ ยังไม่บันทึก กรุณาคงหน้านี้ไว้");
    }
  }
};

// oxlint-disable-next-line complexity -- Verify native edits against trusted worksheet structure and cell permissions.
export const validateSpreadsheetEdits = (
  previous: SpreadsheetWorkbook,
  current: SpreadsheetWorkbook,
  contract: SpreadsheetContract,
  locked: ReadonlySet<string> = new Set()
): void => {
  if (
    previous.sheet !== current.sheet ||
    previous.date1904 !== current.date1904 ||
    JSON.stringify(previous.merges) !== JSON.stringify(current.merges)
  ) {
    throw new Error("The worksheet structure was changed");
  }
  for (const [name, range] of previous.names) {
    if (JSON.stringify(current.names.get(name)) !== JSON.stringify(range)) {
      throw new Error(`The field position was changed: ${name}`);
    }
  }
  if (previous.names.size !== current.names.size) {
    throw new Error("A field position was added");
  }
  if (contract.table?.columns.some((column) => column.attachment)) {
    validateAttachmentTableStructure(previous, current);
    validateAttachmentCellProtection(current, contract);
  }
  const inputs = spreadsheetInputRanges(contract, locked);
  const addresses = new Set([
    ...previous.cells.keys(),
    ...current.cells.keys(),
  ]);
  for (const address of addresses) {
    const before = previous.cells.get(address);
    const after = current.cells.get(address);
    const cell = after ?? before;
    if (!cell) {
      continue;
    }
    if (address !== `${spreadsheetColumnName(cell.column)}${cell.row + 1}`) {
      throw new Error(`Invalid worksheet cell address: ${address}`);
    }
    if (
      !locked.has(address) &&
      typeof before?.formula !== "string" &&
      inputs.some((range) =>
        inputRangeContains(range, cell.row, cell.column)
      ) &&
      !previous.merges.some(
        (merge) =>
          inputRangeContains(merge, cell.row, cell.column) &&
          (cell.row !== merge.firstRow || cell.column !== merge.firstColumn)
      )
    ) {
      if (after?.formula !== null && after?.formula !== undefined) {
        throw new Error(`Input cannot contain a formula: ${address}`);
      }
      continue;
    }
    if (protectedCellChanged(before, after)) {
      throw new Error(`A protected cell was changed: ${address}`);
    }
  }
  const protectedHyperlinks = (workbook: SpreadsheetWorkbook): string[] =>
    workbook.hyperlinks
      .filter(
        (link) =>
          !inputs.some(
            (range) =>
              inputRangeContains(
                range,
                link.range.firstRow,
                link.range.firstColumn
              ) &&
              inputRangeContains(
                range,
                link.range.lastRow,
                link.range.lastColumn
              )
          )
      )
      .map((link) => JSON.stringify(link))
      .toSorted();
  if (
    JSON.stringify(protectedHyperlinks(previous)) !==
    JSON.stringify(protectedHyperlinks(current))
  ) {
    throw new Error("A protected cell hyperlink was changed");
  }
};

/** Remove protection only from the server's private worker copy. */
export const unprotectSpreadsheet = (bytes: Uint8Array): Uint8Array => {
  const workbook = readSpreadsheetWorkbook(bytes);
  const sheet = spreadsheetXmlTree(
    templateArchiveText(workbook.archive, workbook.sheetPath)
  );
  sheet.children = sheet.children.filter(
    (node) =>
      typeof node === "string" ||
      node.name.split(":").at(-1) !== "sheetProtection"
  );
  workbook.archive[workbook.sheetPath] = strToU8(
    serializeSpreadsheetXml(sheet)
  );
  const book = spreadsheetXmlTree(
    templateArchiveText(workbook.archive, "xl/workbook.xml")
  );
  book.children = book.children.filter(
    (node) =>
      typeof node === "string" ||
      node.name.split(":").at(-1) !== "workbookProtection"
  );
  workbook.archive["xl/workbook.xml"] = strToU8(serializeSpreadsheetXml(book));
  return zipSync(workbook.archive, { level: 6 });
};

const columnOf = (address: string): number => {
  let column = 0;
  for (const character of address.replaceAll(/\d/gu, "")) {
    column = column * 26 + (character.codePointAt(0) ?? 64) - 64;
  }
  return column - 1;
};

// oxlint-disable-next-line complexity -- Apply worksheet, cell, and workbook structure protection together.
const protectSpreadsheetWorkbook = (
  workbook: SpreadsheetWorkbook,
  contract: SpreadsheetContract,
  locked: ReadonlySet<string>,
  editableOpening = false
): Uint8Array => {
  const { archive } = workbook;
  const ranges = spreadsheetInputRanges(contract, locked);
  const potentialCells = ranges.reduce(
    (sum, range) =>
      sum +
      (range.lastRow - range.firstRow + 1) *
        (range.lastColumn - range.firstColumn + 1),
    0
  );
  if (potentialCells * 80 > maxTemplateArchiveExpandedBytes) {
    throw new Error("The editable range exceeds the workbook resource budget");
  }
  const styles = spreadsheetXmlTree(
    templateArchiveText(archive, "xl/styles.xml")
  );
  const [xfs] = spreadsheetXmlChildren(styles, "cellXfs");
  if (!xfs) {
    throw new Error("The workbook has no cell styles");
  }
  const originals = spreadsheetXmlChildren(xfs, "xf");
  for (const style of originals) {
    style.attributes.applyProtection = "1";
    style.children = style.children.filter(
      (child) =>
        typeof child === "string" ||
        child.name.split(":").at(-1) !== "protection"
    );
    style.children.push(
      spreadsheetXmlElement(style, "protection", { locked: "1" })
    );
  }
  const unlockedStyles = new Map<number, number>();
  const textStyles = new Map<number, number>();
  const unlockedStyle = (original: number, text: boolean): number => {
    const cache = text ? textStyles : unlockedStyles;
    const existing = cache.get(original);
    if (existing !== undefined) {
      return existing;
    }
    if (!originals[original]) {
      throw new Error("Invalid cell style");
    }
    const style = structuredClone(originals[original]) as SpreadsheetXmlNode;
    const [protection] = spreadsheetXmlChildren(style, "protection");
    if (!protection) {
      throw new Error("Missing cell protection");
    }
    protection.attributes.locked = "0";
    if (text) {
      style.attributes.numFmtId = "49";
      style.attributes.applyNumberFormat = "1";
    }
    const index = spreadsheetXmlChildren(xfs, "xf").length;
    xfs.children.push(style);
    cache.set(original, index);
    return index;
  };
  const sheet = spreadsheetXmlTree(
    templateArchiveText(archive, workbook.sheetPath)
  );
  if (editableOpening) {
    refreshSpreadsheetValidationAlerts(sheet, workbook, contract);
  }
  const [sheetData] = spreadsheetXmlChildren(sheet, "sheetData");
  if (!sheetData) {
    throw new Error("The workbook has no worksheet data");
  }
  const rows = new Map(
    spreadsheetXmlChildren(sheetData, "row").map((row) => [
      Number(row.attributes.r) - 1,
      row,
    ])
  );
  for (const range of ranges) {
    for (
      let rowNumber = range.firstRow;
      rowNumber <= range.lastRow;
      rowNumber += 1
    ) {
      let row = rows.get(rowNumber);
      if (!row) {
        row = spreadsheetXmlElement(sheetData, "row", {
          r: String(rowNumber + 1),
        });
        rows.set(rowNumber, row);
      }
      const cells = new Map(
        spreadsheetXmlChildren(row, "c").map((cell) => [
          cell.attributes.r,
          cell,
        ])
      );
      for (
        let column = range.firstColumn;
        column <= range.lastColumn;
        column += 1
      ) {
        const address = `${spreadsheetColumnName(column)}${rowNumber + 1}`;
        if (
          locked.has(address) ||
          typeof workbook.cells.get(address)?.formula === "string"
        ) {
          continue;
        }
        let cell = cells.get(address);
        if (!cell) {
          cell = spreadsheetXmlElement(row, "c", { r: address });
          row.children.push(cell);
          cells.set(address, cell);
        }
        cell.attributes.s = String(
          unlockedStyle(
            Number(cell.attributes.s ?? "0"),
            editableOpening && range.text
          )
        );
      }
      row.children = [...cells.values()].toSorted(
        (a, b) =>
          (workbook.cells.get(a.attributes.r ?? "")?.column ??
            columnOf(a.attributes.r ?? "")) -
          (workbook.cells.get(b.attributes.r ?? "")?.column ??
            columnOf(b.attributes.r ?? ""))
      );
    }
  }
  sheetData.children = [...rows.entries()]
    .toSorted(([a], [b]) => a - b)
    .map(([, row]) => row);
  xfs.attributes.count = String(spreadsheetXmlChildren(xfs, "xf").length);
  sheet.children = sheet.children.filter(
    (node) =>
      typeof node === "string" ||
      node.name.split(":").at(-1) !== "sheetProtection"
  );
  sheet.children.splice(
    sheet.children.indexOf(sheetData) + 1,
    0,
    spreadsheetXmlElement(sheet, "sheetProtection", {
      autoFilter: "1",
      deleteColumns: "1",
      deleteRows: "1",
      formatCells: "1",
      formatColumns: "1",
      formatRows: "1",
      insertColumns: "1",
      insertRows: "1",
      objects: contract.fields.some((field) => field.type === "picture")
        ? "0"
        : "1",
      password: "DAA7",
      scenarios: "1",
      selectLockedCells: "0",
      selectUnlockedCells: "0",
      sheet: "1",
      sort: "1",
    })
  );
  const book = spreadsheetXmlTree(
    templateArchiveText(archive, "xl/workbook.xml")
  );
  book.children = book.children.filter(
    (node) =>
      typeof node === "string" ||
      node.name.split(":").at(-1) !== "workbookProtection"
  );
  const [sheets] = spreadsheetXmlChildren(book, "sheets");
  if (!sheets) {
    throw new Error("Missing workbook sheets");
  }
  // SpreadsheetML requires workbookProtection before bookViews, not only sheets.
  const [bookViews] = spreadsheetXmlChildren(book, "bookViews");
  const protectHelperSheets = () => {
    const visible = spreadsheetXmlChildren(sheets, "sheet").findIndex(
      (node) => node.attributes.name === workbook.sheet
    );
    if (bookViews && visible !== -1) {
      for (const view of spreadsheetXmlChildren(bookViews, "workbookView")) {
        view.attributes.activeTab = String(visible);
        view.attributes.firstSheet = String(visible);
      }
    }
    // Some native clients select a hidden options sheet when restoring an opening.
    for (const part of Object.keys(archive)) {
      if (
        part === workbook.sheetPath ||
        !/^xl\/worksheets\/[^/]+\.xml$/u.test(part)
      ) {
        continue;
      }
      const helper = spreadsheetXmlTree(templateArchiveText(archive, part));
      const [data] = spreadsheetXmlChildren(helper, "sheetData");
      if (!data) {
        continue;
      }
      helper.children = helper.children.filter(
        (node) =>
          typeof node === "string" ||
          node.name.split(":").at(-1) !== "sheetProtection"
      );
      helper.children.splice(
        helper.children.indexOf(data) + 1,
        0,
        spreadsheetXmlElement(helper, "sheetProtection", {
          objects: "1",
          password: "DAA7",
          scenarios: "1",
          sheet: "1",
        })
      );
      archive[part] = strToU8(serializeSpreadsheetXml(helper));
    }
  };
  protectHelperSheets();
  book.children.splice(
    book.children.indexOf(bookViews ?? sheets),
    0,
    spreadsheetXmlElement(book, "workbookProtection", {
      lockStructure: "1",
      workbookPassword: "DAA7",
    })
  );
  archive["xl/workbook.xml"] = strToU8(serializeSpreadsheetXml(book));
  archive["xl/styles.xml"] = strToU8(serializeSpreadsheetXml(styles));
  archive[workbook.sheetPath] = strToU8(serializeSpreadsheetXml(sheet));
  if (
    Object.values(archive).reduce((size, part) => size + part.byteLength, 0) >
    maxTemplateArchiveExpandedBytes
  ) {
    throw new Error("The workbook exceeds its resource budget");
  }
  return zipSync(archive, { level: 6 });
};
export const protectSpreadsheet = (
  bytes: Uint8Array,
  contract: SpreadsheetContract,
  locked: ReadonlySet<string> = new Set()
): Uint8Array =>
  protectSpreadsheetWorkbook(readSpreadsheetWorkbook(bytes), contract, locked);

export const protectSpreadsheetOpening = (
  workbook: SpreadsheetWorkbook,
  contract: SpreadsheetContract,
  locked: ReadonlySet<string>
): Uint8Array => protectSpreadsheetWorkbook(workbook, contract, locked, true);
