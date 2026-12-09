import { strToU8, zipSync } from "fflate";

import { templateArchiveText } from "../package";
import {
  buddhistDateFormat,
  dateSerial,
  spreadsheetBuddhistDate,
} from "./calendar";
import { spreadsheetCellPosition, spreadsheetColumnName } from "./contract";
import type {
  SpreadsheetBindings,
  SpreadsheetColumn,
  SpreadsheetContract,
  SpreadsheetField,
  SpreadsheetRange,
} from "./contract";
import { validateSpreadsheetEdits } from "./protection";
import {
  readSpreadsheetWorkbook,
  resolveSpreadsheetContract,
} from "./workbook";
import type { SpreadsheetCell, SpreadsheetWorkbook } from "./workbook";
import {
  serializeSpreadsheetXml,
  spreadsheetXmlChildren,
  spreadsheetXmlElement,
  spreadsheetXmlTree,
} from "./xml";
import type { SpreadsheetXmlNode } from "./xml";

type Value = string | number | boolean | null;
export interface TypedEdit {
  fieldId: string;
  rowIndex: number | null;
  value: Value;
}

export class TypedSpreadsheetValueError extends Error {
  readonly issues: { address: string; fieldId: string }[];
  readonly validEditsPreview: Uint8Array;

  constructor(
    issues: { address: string; fieldId: string }[],
    validEditsPreview: Uint8Array
  ) {
    super("Some values do not match the published Field Rules");
    this.name = "TypedSpreadsheetValueError";
    this.issues = issues;
    this.validEditsPreview = validEditsPreview;
  }
}
interface Target {
  field: SpreadsheetField | SpreadsheetColumn;
  column: number;
  scalarRow: number | null;
}
interface Change {
  value: Value;
  date?: string;
}

const invalidXmlText =
  // oxlint-disable-next-line no-control-regex -- Reject characters XML 1.0 cannot represent.
  /[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;

const cellAddress = (column: number, row: number) =>
  `${spreadsheetColumnName(column)}${row + 1}`;
const canEdit = (field: Target["field"]) =>
  !field.computed &&
  !field.source &&
  !field.attachment &&
  field.type !== "picture" &&
  !("unbound" in field && field.unbound);

const projectionTargets = (contract: SpreadsheetContract) => {
  const table = contract.table
    ? (contract.locations[contract.table.anchor] as SpreadsheetRange)
    : null;
  const columns = new Map<number, Target>();
  const fields = new Map<string, Target>();
  for (const field of contract.fields) {
    const range = contract.locations[field.anchor] as SpreadsheetRange;
    fields.set(field.id, {
      column: range.firstColumn,
      field,
      scalarRow: range.firstRow,
    });
  }
  if (table && contract.table) {
    for (const field of contract.table.columns) {
      const column = table.firstColumn + field.offset;
      const target = { column, field, scalarRow: null };
      fields.set(field.id, target);
      columns.set(column, target);
    }
  }
  return { columns, fields, table };
};

const literalText = (value: Value, field: Target["field"]): Value =>
  field.type === "text" && typeof value === "number" && Number.isFinite(value)
    ? String(value)
    : value;

const targetLocked = (
  target: Target,
  address: string,
  locked: ReadonlySet<string>
) =>
  locked.has(target.field.id) ||
  (target.scalarRow !== null && locked.has(target.field.key)) ||
  locked.has(address);

const validValue = (
  value: Value,
  field: Target["field"],
  date1904: boolean,
  stored: boolean
): boolean => {
  if (value === null) {
    return stored || field.type !== "boolean";
  }
  switch (field.type) {
    case "boolean": {
      return typeof value === "boolean";
    }
    case "number": {
      return typeof value === "number" && Number.isFinite(value);
    }
    case "dropdown":
    case "text": {
      if (field.type === "text" && typeof value === "number") {
        return Number.isFinite(value);
      }
      return (
        typeof value === "string" &&
        value.length <= 32_767 &&
        !invalidXmlText.test(value) &&
        (field.type === "text" || field.options.includes(value))
      );
    }
    case "date": {
      if (stored && typeof value === "number") {
        spreadsheetBuddhistDate(value, date1904);
        return true;
      }
      return !stored && typeof value === "string";
    }
    default: {
      return false;
    }
  }
};

const occupied = (value: Value | undefined) =>
  value !== undefined && value !== null && value !== "";

export const validateTypedSpreadsheetWorkbook = (
  workbook: SpreadsheetWorkbook,
  contract: SpreadsheetContract
) => {
  const { columns, fields, table } = projectionTargets(contract);
  const errors: {
    address: string;
    fieldId: string;
    rowIndex: number | null;
  }[] = [];
  const check = (target: Target, cell: SpreadsheetCell | undefined) => {
    if (!cell || !canEdit(target.field)) {
      return;
    }
    try {
      if (
        cell.formula === null &&
        cell.type !== "e" &&
        (!occupied(cell.value) ||
          validValue(cell.value, target.field, workbook.date1904, true))
      ) {
        return;
      }
    } catch {
      // A stored numeric serial can be outside the workbook calendar.
    }
    errors.push({
      address: cell.address,
      fieldId: target.field.id,
      rowIndex: target.scalarRow === null ? cell.row : null,
    });
  };
  for (const target of fields.values()) {
    if (target.scalarRow !== null) {
      check(
        target,
        workbook.cells.get(cellAddress(target.column, target.scalarRow))
      );
    }
  }
  if (table) {
    for (const cell of workbook.cells.values()) {
      const target = columns.get(cell.column);
      if (target && cell.row >= table.firstRow && cell.row <= table.lastRow) {
        check(target, cell);
      }
    }
  }
  return errors;
};
/** Strict existing-value preflight; allows blanks and leaves requiredness to the save action. */
export const validateTypedSpreadsheet = (
  bytes: Uint8Array,
  bindings: SpreadsheetBindings
) => {
  const workbook = readSpreadsheetWorkbook(bytes);
  return validateTypedSpreadsheetWorkbook(
    workbook,
    resolveSpreadsheetContract(bindings, workbook)
  );
};

const stylesPath = "xl/styles.xml";
const fallbackFormat = "[$-107041E]dd/mm/yyyy";
const formatSuffix = `;${fallbackFormat}`;
const generatedFormat = (format: string | undefined) =>
  format?.endsWith(formatSuffix) === true &&
  /^\[=\d+\]dd\/mm\/"\d{4}"$/u.test(format.slice(0, -formatSuffix.length));

const dateStyles = (
  workbook: SpreadsheetWorkbook,
  sheet: SpreadsheetXmlNode
) => {
  const styles = spreadsheetXmlTree(
    templateArchiveText(workbook.archive, stylesPath)
  );
  const [cellXfs] = spreadsheetXmlChildren(styles, "cellXfs");
  if (!cellXfs) {
    throw new Error("Missing workbook cell styles");
  }
  let [numFmts] = spreadsheetXmlChildren(styles, "numFmts");
  if (!numFmts) {
    numFmts = spreadsheetXmlElement(styles, "numFmts");
    styles.children.unshift(numFmts);
  }
  const formats = spreadsheetXmlChildren(numFmts, "numFmt");
  const byId = new Map(formats.map((node) => [node.attributes.numFmtId, node]));
  const xfs = spreadsheetXmlChildren(cellXfs, "xf");
  const uses = xfs.map(() => 0);
  for (const path of Object.keys(workbook.archive)) {
    if (!/^xl\/worksheets\/[^/]+\.xml$/u.test(path)) {
      continue;
    }
    const worksheet =
      path === workbook.sheetPath
        ? sheet
        : spreadsheetXmlTree(templateArchiveText(workbook.archive, path));
    for (const data of spreadsheetXmlChildren(worksheet, "sheetData")) {
      for (const row of spreadsheetXmlChildren(data, "row")) {
        if (row.attributes.s) {
          const index = Number(row.attributes.s);
          uses[index] = (uses[index] ?? 0) + 1;
        }
        for (const cell of spreadsheetXmlChildren(row, "c")) {
          const index = Number(cell.attributes.s ?? 0);
          uses[index] = (uses[index] ?? 0) + 1;
        }
      }
    }
    for (const cols of spreadsheetXmlChildren(worksheet, "cols")) {
      for (const col of spreadsheetXmlChildren(cols, "col")) {
        const index = Number(col.attributes.style ?? 0);
        uses[index] = (uses[index] ?? 0) + 1;
      }
    }
  }
  const allXfs = [
    ...xfs,
    ...spreadsheetXmlChildren(styles, "cellStyleXfs").flatMap((node) =>
      spreadsheetXmlChildren(node, "xf")
    ),
  ];
  let nextId = 164;
  for (const node of formats) {
    nextId = Math.max(nextId, Number(node.attributes.numFmtId) + 1);
  }
  const assign = (
    style: number,
    explicit: boolean,
    serial: number,
    year: string
  ): string => {
    const base = xfs[style];
    if (!base) {
      throw new Error("Invalid workbook cell style");
    }
    const code = buddhistDateFormat(serial, year);
    if (explicit) {
      uses[style] = (uses[style] ?? 0) - 1;
    }
    let format = formats.find((node) => node.attributes.formatCode === code);
    const freeStyle = xfs.findIndex(
      (xf, index) =>
        index > 0 &&
        !uses[index] &&
        generatedFormat(byId.get(xf.attributes.numFmtId)?.attributes.formatCode)
    );
    if (!format && freeStyle !== -1) {
      const freeId = xfs[freeStyle]?.attributes.numFmtId;
      if (
        allXfs.filter((xf) => xf.attributes.numFmtId === freeId).length === 1
      ) {
        format = byId.get(freeId);
        if (format) {
          format.attributes.formatCode = code;
        }
      }
    }
    if (!format) {
      format = spreadsheetXmlElement(numFmts, "numFmt", {
        formatCode: code,
        numFmtId: String(nextId),
      });
      nextId += 1;
      formats.push(format);
      numFmts.children.push(format);
      byId.set(format.attributes.numFmtId, format);
    }
    const xf = {
      ...base,
      attributes: {
        ...base.attributes,
        applyNumberFormat: "1",
        numFmtId: format.attributes.numFmtId as string,
      },
    };
    const signature = serializeSpreadsheetXml(xf);
    let index = xfs.findIndex(
      (node) => serializeSpreadsheetXml(node) === signature
    );
    if (index === -1) {
      index = freeStyle === -1 ? xfs.length : freeStyle;
      const old = xfs[index];
      if (old) {
        cellXfs.children[cellXfs.children.indexOf(old)] = xf;
        allXfs[allXfs.indexOf(old)] = xf;
      } else {
        cellXfs.children.push(xf);
        allXfs.push(xf);
      }
      xfs[index] = xf;
    }
    uses[index] = (uses[index] ?? 0) + 1;
    return String(index);
  };
  return {
    assign,
    serialize() {
      numFmts.attributes.count = String(formats.length);
      cellXfs.attributes.count = String(xfs.length);
      return strToU8(serializeSpreadsheetXml(styles));
    },
  };
};

// oxlint-disable-next-line complexity -- Keep ordered worksheet changes and archive serialization together.
const writeCells = (
  workbook: SpreadsheetWorkbook,
  changes: ReadonlyMap<string, Change>
): Uint8Array => {
  const { archive, sheetPath } = workbook;
  const sheet = spreadsheetXmlTree(templateArchiveText(archive, sheetPath));
  const [data] = spreadsheetXmlChildren(sheet, "sheetData");
  if (!data) {
    throw new Error("Missing worksheet cell data");
  }
  const rows = new Map(
    spreadsheetXmlChildren(data, "row").map((node) => [
      Number(node.attributes.r),
      node,
    ])
  );
  const cols = spreadsheetXmlChildren(sheet, "cols").flatMap((node) =>
    spreadsheetXmlChildren(node, "col")
  );
  const cells = new Map<string | undefined, SpreadsheetXmlNode>();
  const formulaRanges: {
    first: ReturnType<typeof spreadsheetCellPosition>;
    last: ReturnType<typeof spreadsheetCellPosition>;
  }[] = [];
  for (const row of rows.values()) {
    for (const cell of spreadsheetXmlChildren(row, "c")) {
      cells.set(cell.attributes.r, cell);
      const ref = spreadsheetXmlChildren(cell, "f")[0]?.attributes.ref;
      if (ref) {
        const [first = ref, last = first] = ref.split(":");
        formulaRanges.push({
          first: spreadsheetCellPosition(first),
          last: spreadsheetCellPosition(last),
        });
      }
    }
  }
  let styles: ReturnType<typeof dateStyles> | undefined;
  if ([...changes.values()].some((change) => change.date)) {
    styles = dateStyles(workbook, sheet);
  }
  const touched = new Set<SpreadsheetXmlNode>();
  for (const [address, { date, value }] of changes) {
    const position = spreadsheetCellPosition(address);
    if (
      formulaRanges.some(
        ({ first, last }) =>
          position.row >= first.row &&
          position.row <= last.row &&
          position.column >= first.column &&
          position.column <= last.column
      )
    ) {
      throw new Error(`Cannot edit a formula range: ${address}`);
    }
    let cell = cells.get(address);
    if (!cell && value === null) {
      continue;
    }
    const rowNumber = position.row + 1;
    let row = rows.get(rowNumber);
    if (!row) {
      row = spreadsheetXmlElement(data, "row", { r: String(rowNumber) });
      rows.set(rowNumber, row);
    }
    if (!cell) {
      cell = spreadsheetXmlElement(row, "c", { r: address });
      row.children.unshift(cell);
      touched.add(row);
    }
    const explicit = cell.attributes.s !== undefined;
    if (date && styles) {
      const col = cols.find(
        ({ attributes }) =>
          position.column + 1 >= Number(attributes.min) &&
          position.column + 1 <= Number(attributes.max)
      );
      const rowStyle =
        row.attributes.customFormat === "1" ||
        row.attributes.customFormat === "true"
          ? row.attributes.s
          : undefined;
      const style = Number(
        cell.attributes.s ?? rowStyle ?? col?.attributes.style ?? 0
      );
      cell.attributes.s = styles.assign(style, explicit, value as number, date);
    }
    delete cell.attributes.t;
    cell.children = cell.children.filter(
      (node) =>
        typeof node === "string" ||
        !["v", "is"].includes(node.name.split(":").at(-1) ?? "")
    );
    if (value === null) {
      continue;
    }
    if (typeof value === "string") {
      cell.attributes.t = "inlineStr";
      const inline = spreadsheetXmlElement(cell, "is");
      const text = spreadsheetXmlElement(inline, "t", {
        "xml:space": "preserve",
      });
      text.children.push(
        value.replaceAll(/_(?=x[0-9A-Fa-f]{4}_)/gu, "_x005F_")
      );
      inline.children.push(text);
      cell.children.unshift(inline);
    } else {
      const dataValue = spreadsheetXmlElement(cell, "v");
      if (typeof value === "boolean") {
        cell.attributes.t = "b";
      }
      dataValue.children.push(
        String(typeof value === "boolean" ? Number(value) : value)
      );
      cell.children.unshift(dataValue);
    }
  }
  for (const row of touched) {
    const rowCells = spreadsheetXmlChildren(row, "c");
    // oxlint-disable-next-line unicorn/no-array-sort -- Sort the fresh local array without copying it.
    const sorted = rowCells.sort(
      (a, b) =>
        spreadsheetCellPosition(a.attributes.r as string).column -
        spreadsheetCellPosition(b.attributes.r as string).column
    );
    let index = 0;
    row.children = row.children.map((node) => {
      if (typeof node !== "string" && node.name.split(":").at(-1) === "c") {
        const cell = sorted[index] as SpreadsheetXmlNode;
        index += 1;
        return cell;
      }
      return node;
    });
  }
  // oxlint-disable-next-line unicorn/no-array-sort -- Sort the fresh local array without copying it.
  data.children = [...rows].sort(([a], [b]) => a - b).map(([, row]) => row);
  archive[sheetPath] = strToU8(serializeSpreadsheetXml(sheet));
  if (styles) {
    archive[stylesPath] = styles.serialize();
  }
  return zipSync(archive);
};

interface AttachmentRows {
  active: ReadonlySet<number>;
  cleared: ReadonlySet<number>;
}

// oxlint-disable-next-line complexity -- Settle defaults only after proving which table rows remain active.
const seedUncheckedBooleans = (
  workbook: SpreadsheetWorkbook,
  {
    columns,
    fields,
    table,
  }: {
    columns: ReadonlyMap<number, Target>;
    fields: ReadonlyMap<string, Target>;
    table: SpreadsheetRange | null;
  },
  changes: Map<string, Change>,
  locked: ReadonlySet<string>,
  touchedRows: ReadonlySet<number>,
  attachmentRows?: AttachmentRows,
  native = false
) => {
  // The last active value may have been cleared; table defaults must not keep that row alive.
  const defaultBoolean = (target: Target, row: number) => {
    const address = cellAddress(target.column, row);
    const cell = workbook.cells.get(address);
    if (
      !occupied(
        changes.has(address) ? changes.get(address)?.value : cell?.value
      ) &&
      !locked.has(target.field.id) &&
      (target.scalarRow === null || !locked.has(target.field.key)) &&
      !locked.has(address) &&
      !cell?.formula &&
      cell?.type !== "e"
    ) {
      changes.set(address, { value: false });
    }
  };
  for (const target of fields.values()) {
    if (
      target.scalarRow !== null &&
      target.field.type === "boolean" &&
      canEdit(target.field)
    ) {
      defaultBoolean(target, target.scalarRow);
    }
  }
  const booleans = [...columns.values()].filter(
    (target) => target.field.type === "boolean" && canEdit(target.field)
  );
  if (table && booleans.length) {
    const activeRows = new Set(attachmentRows?.active);
    for (const cell of workbook.cells.values()) {
      const target = columns.get(cell.column);
      if (
        cell.row >= table.firstRow &&
        cell.row <= table.lastRow &&
        target &&
        !target.field.computed &&
        (!target.field.attachment || !attachmentRows) &&
        !changes.has(cell.address) &&
        occupied(cell.value) &&
        (cell.value !== false || !touchedRows.has(cell.row))
      ) {
        activeRows.add(cell.row);
      }
    }
    for (const [address, change] of changes) {
      if (occupied(change.value) && (native || change.value !== false)) {
        const { column, row } = spreadsheetCellPosition(address);
        if (
          row >= table.firstRow &&
          row <= table.lastRow &&
          columns.has(column)
        ) {
          activeRows.add(row);
        }
      }
    }
    for (const row of touchedRows) {
      if (activeRows.has(row)) {
        continue;
      }
      for (const target of booleans) {
        const address = cellAddress(target.column, row);
        const cell = workbook.cells.get(address);
        if (
          (changes.get(address)?.value ?? cell?.value) === false &&
          !locked.has(target.field.id) &&
          !locked.has(address) &&
          !cell?.formula
        ) {
          changes.set(address, { value: null });
        }
      }
    }
    for (const row of activeRows) {
      for (const target of booleans) {
        defaultBoolean(target, row);
      }
    }
  }
};

/** Reconstruct editable value changes without retaining any snapshot XML. */
export const projectNativeSpreadsheet = (
  bytes: Uint8Array,
  previous: SpreadsheetWorkbook,
  current: SpreadsheetWorkbook,
  contract: SpreadsheetContract,
  locked: ReadonlySet<string> = new Set(),
  attachmentRows?: AttachmentRows
): Uint8Array => {
  validateSpreadsheetEdits(previous, current, contract, locked);
  const targets = projectionTargets(contract);
  const { columns, fields, table } = targets;
  const touchedRows = new Set(attachmentRows?.cleared);
  const changes = new Map<string, Change>();
  const issues: { address: string; fieldId: string }[] = [];
  // oxlint-disable-next-line complexity -- Normalize one native cell and collect its typed error.
  const check = (target: Target, address: string) => {
    const { field } = target;
    if (!canEdit(field)) {
      return;
    }
    const cell = current.cells.get(address);
    const before = previous.cells.get(address);
    let value = cell?.value ?? null;
    try {
      if (typeof cell?.formula === "string" || cell?.type === "e") {
        throw new Error("Input must contain a value");
      }
      if (!occupied(value)) {
        value = null;
      }
      const beforeValue = occupied(before?.value) ? before?.value : null;
      const changed = value !== beforeValue;
      if (!targetLocked(target, address, locked)) {
        value = literalText(value, field);
      }
      if (changed && field.type === "dropdown" && typeof value === "number") {
        // ONLYOFFICE may coerce a list selection like "1" to a numeric cell.
        value = String(value);
      }
      if (!validValue(value, field, previous.date1904, true)) {
        throw new Error("Invalid value");
      }
      if (value !== beforeValue) {
        changes.set(
          address,
          field.type === "date" && typeof value === "number"
            ? {
                date: spreadsheetBuddhistDate(value, previous.date1904).slice(
                  6
                ),
                value,
              }
            : { value }
        );
        if (changed && target.scalarRow === null) {
          touchedRows.add(spreadsheetCellPosition(address).row);
        }
      }
    } catch {
      issues.push({ address, fieldId: field.id });
    }
  };
  for (const target of fields.values()) {
    if (target.scalarRow !== null) {
      check(target, cellAddress(target.column, target.scalarRow));
    }
  }
  if (table) {
    const checkCell = (cell: SpreadsheetCell) => {
      const target = columns.get(cell.column);
      if (target && cell.row >= table.firstRow && cell.row <= table.lastRow) {
        check(target, cell.address);
      }
    };
    for (const cell of current.cells.values()) {
      checkCell(cell);
    }
    for (const cell of previous.cells.values()) {
      if (!current.cells.has(cell.address)) {
        checkCell(cell);
      }
    }
  }
  if (issues.length) {
    throw new TypedSpreadsheetValueError(issues, bytes);
  }
  seedUncheckedBooleans(
    previous,
    targets,
    changes,
    locked,
    touchedRows,
    attachmentRows,
    true
  );
  return changes.size
    ? writeCells({ ...previous, archive: { ...previous.archive } }, changes)
    : bytes;
};

/** Pass trusted server bytes and active prefill locks (field IDs or anchor addresses). */
// oxlint-disable-next-line complexity -- Validate the batch and settle its table-row defaults before writing.
export const projectTypedSpreadsheet = (
  bytes: Uint8Array,
  bindings: SpreadsheetBindings,
  edits: readonly TypedEdit[],
  locked: ReadonlySet<string> = new Set(),
  attachmentRows?: AttachmentRows
): Uint8Array => {
  if (
    edits.length === 0 &&
    !bindings.fields.some(
      (field) =>
        (field.type === "boolean" || field.type === "text") && canEdit(field)
    ) &&
    !bindings.table?.columns.some(
      (field) =>
        (field.type === "boolean" || field.type === "text") && canEdit(field)
    )
  ) {
    return bytes;
  }
  const workbook = readSpreadsheetWorkbook(bytes);
  const targets = projectionTargets(
    resolveSpreadsheetContract(bindings, workbook)
  );
  const { fields, table } = targets;
  const changes = new Map<string, Change>();
  const issues: { address: string; fieldId: string }[] = [];
  const seen = new Set<string>();
  const touchedRows = new Set(attachmentRows?.cleared);
  for (const { fieldId, rowIndex, value: input } of edits) {
    const target = fields.get(fieldId);
    if (!target || !canEdit(target.field)) {
      throw new Error(`Field is not editable: ${fieldId}`);
    }
    let row = target.scalarRow;
    if (row === null) {
      if (
        !table ||
        rowIndex === null ||
        !Number.isSafeInteger(rowIndex) ||
        rowIndex < table.firstRow ||
        rowIndex > table.lastRow
      ) {
        throw new Error(`Row is outside the field binding: ${fieldId}`);
      }
      row = rowIndex;
      touchedRows.add(row);
    } else if (rowIndex !== null) {
      throw new Error(`Scalar field does not accept a row: ${fieldId}`);
    }
    const address = cellAddress(target.column, row);
    if (
      targetLocked(target, address, locked) ||
      typeof workbook.cells.get(address)?.formula === "string" ||
      seen.has(address)
    ) {
      throw new Error(
        `Cell is locked, formula-backed, or duplicated: ${address}`
      );
    }
    const value = literalText(input, target.field);
    seen.add(address);
    try {
      if (!validValue(value, target.field, workbook.date1904, false)) {
        throw new Error("Invalid value");
      }
      if (target.field.type === "date" && typeof value === "string") {
        changes.set(address, {
          date: value.slice(6),
          value: dateSerial(value, workbook.date1904),
        });
      } else {
        changes.set(address, { value });
      }
    } catch {
      issues.push({ address, fieldId });
    }
  }
  if (issues.length) {
    throw new TypedSpreadsheetValueError(
      issues,
      changes.size ? writeCells(workbook, changes) : bytes
    );
  }
  const normalize = (target: Target, address: string) => {
    const cell = workbook.cells.get(address);
    if (
      target.field.type === "text" &&
      canEdit(target.field) &&
      !targetLocked(target, address, locked) &&
      cell?.formula === null &&
      cell.type !== "e" &&
      typeof cell.value === "number" &&
      !changes.has(address)
    ) {
      changes.set(address, { value: literalText(cell.value, target.field) });
    }
  };
  for (const target of fields.values()) {
    if (target.scalarRow !== null) {
      normalize(target, cellAddress(target.column, target.scalarRow));
    }
  }
  if (table) {
    for (const cell of workbook.cells.values()) {
      const target = targets.columns.get(cell.column);
      if (target && cell.row >= table.firstRow && cell.row <= table.lastRow) {
        normalize(target, cell.address);
      }
    }
  }
  seedUncheckedBooleans(
    workbook,
    targets,
    changes,
    locked,
    touchedRows,
    attachmentRows
  );
  return changes.size ? writeCells(workbook, changes) : bytes;
};

const sameAnswer = (oldCell?: SpreadsheetCell, newCell?: SpreadsheetCell) =>
  (oldCell?.formula ?? null) === (newCell?.formula ?? null) &&
  (occupied(oldCell?.value) ? oldCell?.value : null) ===
    (occupied(newCell?.value) ? newCell?.value : null);

// oxlint-disable-next-line complexity -- Verify scalar mappings and prove table retention in both directions.
export const typedSpreadsheetRoundtripMatches = (
  before: SpreadsheetWorkbook,
  after: SpreadsheetWorkbook,
  contract: SpreadsheetContract,
  nextContract: SpreadsheetContract,
  change?: { action: "insert" | "delete"; index: number },
  sequenceWrites?: ReadonlyMap<string, string>
): boolean => {
  const original = projectionTargets(contract);
  const next = projectionTargets(nextContract);
  const row =
    original.table && change
      ? original.table.firstRow + change.index
      : Number.POSITIVE_INFINITY;
  const shift = change?.action === "delete" ? -1 : 1;
  if (before.date1904 !== after.date1904) {
    return false;
  }
  for (const [address, value] of sequenceWrites ?? []) {
    const cell = after.cells.get(address);
    if (
      cell?.formula !== null ||
      cell.value !== value ||
      (cell.type !== "s" && cell.type !== "inlineStr" && cell.type !== "str")
    ) {
      return false;
    }
  }
  for (const target of original.fields.values()) {
    if (!canEdit(target.field)) {
      continue;
    }
    const moved = next.fields.get(target.field.id);
    if (moved?.column !== target.column) {
      return false;
    }
    const oldRow = target.scalarRow;
    if (oldRow !== null) {
      const newRow = oldRow >= row ? oldRow + shift : oldRow;
      if (
        moved.scalarRow !== newRow ||
        !sameAnswer(
          before.cells.get(cellAddress(target.column, oldRow)),
          after.cells.get(cellAddress(target.column, newRow))
        )
      ) {
        return false;
      }
    }
  }
  const { table } = original;
  if (!table) {
    return true;
  }
  if (next.table?.firstRow !== table.firstRow) {
    return false;
  }
  // Check both directions: Builder must neither drop existing answers nor add new ones.
  for (const cell of before.cells.values()) {
    const target = original.columns.get(cell.column);
    if (
      !target ||
      !canEdit(target.field) ||
      cell.row < table.firstRow ||
      cell.row > table.lastRow ||
      (shift === -1 && cell.row === row)
    ) {
      continue;
    }
    const newRow = cell.row >= row ? cell.row + shift : cell.row;
    const address = cellAddress(cell.column, newRow);
    if (
      !sequenceWrites?.has(address) &&
      !sameAnswer(cell, after.cells.get(address))
    ) {
      return false;
    }
  }
  for (const cell of after.cells.values()) {
    const target = next.columns.get(cell.column);
    if (
      !target ||
      !canEdit(target.field) ||
      cell.row < next.table.firstRow ||
      cell.row > next.table.lastRow
    ) {
      continue;
    }
    const oldRow = cell.row >= row ? cell.row - shift : cell.row;
    const oldCell =
      shift === 1 && cell.row === row
        ? undefined
        : before.cells.get(cellAddress(cell.column, oldRow));
    if (!sequenceWrites?.has(cell.address) && !sameAnswer(oldCell, cell)) {
      return false;
    }
  }
  return true;
};

/** Reapply the BE display format after recalculation without trusting a native style. */
export const restoreTypedSpreadsheetDateDisplay = (
  workbook: SpreadsheetWorkbook,
  contract: SpreadsheetContract
): Uint8Array | undefined => {
  const { columns, fields, table } = projectionTargets(contract);
  const changes = new Map<string, Change>();
  const add = (target: Target, cell: SpreadsheetCell | undefined) => {
    if (
      target.field.type === "date" &&
      canEdit(target.field) &&
      cell &&
      cell.formula === null &&
      typeof cell.value === "number"
    ) {
      const date = spreadsheetBuddhistDate(cell.value, workbook.date1904);
      changes.set(cell.address, { date: date.slice(6), value: cell.value });
    }
  };
  for (const target of fields.values()) {
    if (target.scalarRow !== null) {
      add(
        target,
        workbook.cells.get(cellAddress(target.column, target.scalarRow))
      );
    }
  }
  if (table) {
    for (const cell of workbook.cells.values()) {
      const target = columns.get(cell.column);
      if (target && cell.row >= table.firstRow && cell.row <= table.lastRow) {
        add(target, cell);
      }
    }
  }
  return changes.size ? writeCells(workbook, changes) : undefined;
};
