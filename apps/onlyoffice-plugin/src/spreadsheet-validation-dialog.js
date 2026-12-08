const installed = new WeakSet();

export const installSpreadsheetValidationDialog = (pluginWindow) => {
  const editorWindow = pluginWindow.parent;
  if (editorWindow === pluginWindow) {
    return false;
  }
  let handlers;
  let errors;
  try {
    if (editorWindow.location.origin !== pluginWindow.location.origin) {
      return false;
    }
    handlers = editorWindow.Asc?.editor?.wbModel?.handlers;
    errors = editorWindow.Asc?.c_oAscError;
  } catch {
    return false;
  }
  const dispatch = handlers?.trigger;
  const validationError = errors?.ID?.DataValidate;
  const nonCritical = errors?.Level?.NoCritical;
  if (
    typeof dispatch !== "function" ||
    validationError === undefined ||
    nonCritical === undefined
  ) {
    return false;
  }
  if (installed.has(handlers)) {
    return true;
  }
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
    const result = dispatch.call(this, event, ...args);
    // ONLYOFFICE 9.4 checks for an existing alert before scheduling its creation.
    // Coalesce repeat emissions until that native timer has run.
    editorWindow.setTimeout(() => pending.delete(rule), 1);
    return result;
  };
  installed.add(handlers);
  return true;
};
