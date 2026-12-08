import { spreadsheetColumnName } from "../../server/src/documents/spreadsheets/contract.ts";
import { spreadsheetValueHint } from "../../server/src/documents/spreadsheets/validation-message.ts";

const installed = new WeakSet();
const generatedTitle = "ข้อมูลไม่ถูกต้อง";
const generatedHints = new Set([
  ...["boolean", "date", "dropdown", "number"].map(spreadsheetValueHint),
  "กรุณากรอกข้อมูลตามคำแนะนำของช่องนี้",
  "ช่องนี้รับเฉพาะวันที่ที่มีอยู่จริงในปฏิทิน กรุณาตรวจสอบวัน เดือน และปี",
]);
const addressLabel = /^ช่อง \$?[A-Z]{1,3}\$?[1-9]\d*$/u;
const legacyPrefix = "Enter a valid value for ";
const generatedSeparator = " · ช่อง: ";

const describeRule = (rule, address) => {
  const message = rule.asc_getError?.();
  const title = rule.asc_getErrorTitle?.();
  if (!message) {
    return rule;
  }
  const separator = message.indexOf(generatedSeparator);
  const generated =
    title === generatedTitle &&
    separator !== -1 &&
    generatedHints.has(message.slice(0, separator));
  const legacy = title === "Invalid value" && message.startsWith(legacyPrefix);
  if (!generated && !legacy) {
    return rule;
  }
  const labelStart = generated
    ? separator + generatedSeparator.length
    : legacyPrefix.length;
  const label = message.slice(labelStart);
  const fallback = generated
    ? message.slice(0, separator)
    : "Enter a valid value";
  let text = message;
  if (addressLabel.test(label)) {
    text = address ? `${message.slice(0, labelStart)}${address}` : fallback;
  } else if (address) {
    text = `${message} (${address})`;
  }
  // Only the dialog payload changes; the stored rule still validates the edit.
  return text === message
    ? rule
    : Object.create(rule, { asc_getError: { value: () => text } });
};

const sameOriginEditorSdk = (pluginWindow, editorWindow) => {
  try {
    return editorWindow !== pluginWindow &&
      editorWindow.location.origin === pluginWindow.location.origin
      ? editorWindow.Asc
      : null;
  } catch {
    return null;
  }
};

export const installSpreadsheetValidationDialog = (pluginWindow) => {
  const editorWindow = pluginWindow.parent;
  const sdk = sameOriginEditorSdk(pluginWindow, editorWindow);
  const editor = sdk?.editor;
  const handlers = editor?.wbModel?.handlers;
  const book = editor?.wb;
  const errors = sdk?.c_oAscError;
  const dispatch = handlers?.trigger;
  const validationError = errors?.ID?.DataValidate;
  const nonCritical = errors?.Level?.NoCritical;
  const cellEditor = book?.cellEditor;
  const nativeClose = cellEditor?.close;
  if (
    typeof dispatch !== "function" ||
    typeof nativeClose !== "function" ||
    validationError === undefined ||
    nonCritical === undefined
  ) {
    return false;
  }
  if (installed.has(handlers)) {
    return true;
  }
  let target;
  cellEditor.close = function close(saveValue, ...args) {
    const previous = target;
    const box = saveValue && this.isOpened && this.options?.bbox;
    // Native close validates synchronously against the edit's bbox, not the
    // current selection (which may already point elsewhere).
    target = box
      ? { col: box.c1, model: book.getWorksheet()?.model, row: box.r1 }
      : null;
    try {
      return nativeClose.call(this, saveValue, ...args);
    } finally {
      target = previous;
    }
  };
  const pending = new Set();
  handlers.trigger = function trigger(event, ...args) {
    const [id, level, rule] = args;
    if (
      event !== "asc_onError" ||
      id !== validationError ||
      level !== nonCritical ||
      !rule
    ) {
      return dispatch.call(this, event, ...args);
    }
    if (pending.has(rule)) {
      return;
    }
    pending.add(rule);
    const address =
      target && target.model?.getDataValidation(target.col, target.row) === rule
        ? `${spreadsheetColumnName(target.col)}${target.row + 1}`
        : null;
    args[2] = describeRule(rule, address);
    const result = dispatch.call(this, event, ...args);
    // ONLYOFFICE 9.4 checks for an existing alert before scheduling its creation.
    // Coalesce repeat emissions until that native timer has run.
    editorWindow.setTimeout(() => pending.delete(rule), 1);
    return result;
  };
  installed.add(handlers);
  return true;
};
