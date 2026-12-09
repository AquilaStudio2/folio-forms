import { spreadsheetAnswerDateBuddhist } from "../../responses/date-value";
import { spreadsheetColumnName } from "./contract";
import type { SpreadsheetBindings, SpreadsheetRange } from "./contract";
import { validateTypedSpreadsheetWorkbook } from "./typed-projection";
import {
  describeInvalidSpreadsheetValues,
  spreadsheetValueHint,
} from "./validation-message";
import {
  extractSpreadsheetData,
  readSpreadsheetWorkbook,
  resolveSpreadsheetContract,
} from "./workbook";

export const extractTypedSpreadsheetAnswers = (
  bytes: Uint8Array,
  bindings: SpreadsheetBindings,
  required = false,
  attachments?: Record<string, unknown>,
  selectedSlots?: ReadonlySet<string>
) => {
  const workbook = readSpreadsheetWorkbook(bytes);
  const contract = resolveSpreadsheetContract(bindings, workbook);
  const strict = validateTypedSpreadsheetWorkbook(workbook, contract);
  const result = extractSpreadsheetData(
    workbook,
    contract,
    required,
    attachments,
    selectedSlots
  );
  const errors = new Map<string, string>();
  for (const { address, message } of result.errors) {
    errors.set(address, message);
  }
  if (strict.length) {
    for (const { address, message } of describeInvalidSpreadsheetValues(
      contract,
      strict
    )) {
      errors.set(address, message);
    }
  }
  if (errors.size === 0) {
    const convertDate = (
      row: Record<string, unknown>,
      key: string,
      address: string
    ) => {
      const value = row[key];
      if (value === null || value === undefined) {
        return;
      }
      const date =
        typeof value === "string" ? spreadsheetAnswerDateBuddhist(value) : null;
      if (date === null) {
        errors.set(address, spreadsheetValueHint("date"));
        return;
      }
      row[key] = date;
    };
    for (const field of contract.fields) {
      if (field.type === "date" && !field.attachment && !field.source) {
        const range = contract.locations[field.anchor] as SpreadsheetRange;
        convertDate(
          result.data,
          field.key,
          `${spreadsheetColumnName(range.firstColumn)}${range.firstRow + 1}`
        );
      }
    }
    if (contract.table) {
      const { table } = contract;
      const range = contract.locations[table.anchor] as SpreadsheetRange;
      const rows = result.data[table.key] as Record<string, unknown>[];
      for (const field of table.columns) {
        if (field.type === "date" && !field.attachment && !field.source) {
          const column = spreadsheetColumnName(
            range.firstColumn + field.offset
          );
          for (const [index, row] of rows.entries()) {
            convertDate(
              row,
              field.key,
              `${column}${range.firstRow + (result.rowIndices[index] as number) + 1}`
            );
          }
        }
      }
    }
  }
  return errors.size === 0
    ? result
    : {
        data: {},
        errors: [...errors].map(([address, message]) => ({ address, message })),
        rowIndices: result.rowIndices,
      };
};
