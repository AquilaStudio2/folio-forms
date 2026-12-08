// oxlint-disable func-style consistent-function-scoping -- Serialized into the native Builder sandbox.
export function drawSpreadsheetPdfCheckboxes(sheetName, targets) {
  const sheet = Api.GetSheet(sheetName);
  const white = Api.CreateSolidFill(Api.CreateRGBColor(255, 255, 255));
  const black = Api.CreateSolidFill(Api.CreateRGBColor(0, 0, 0));
  const noStroke = Api.CreateStroke(0, Api.CreateNoFill());
  const border = Api.CreateStroke(9525, black);
  const px = (value) => Math.round(value * 9525);
  const suppressed = new Set();
  for (const { address, checked, column, row } of targets) {
    const range = sheet.GetRange(address);
    const anchor = sheet.GetRangeByNumber(row, column);
    if (
      anchor.GetEntireRow().GetHidden() ||
      anchor.GetEntireColumn().GetHidden()
    ) {
      continue;
    }
    const width = range.Width;
    let heightPoints = range.Height;
    if (!Number.isFinite(heightPoints) || heightPoints <= 0) {
      heightPoints = 0;
      for (let offset = 0; offset < range.GetRowsCount(); offset += 1) {
        heightPoints +=
          sheet.GetRangeByNumber(row + offset, column).GetRowHeight() || 14.25;
      }
    }
    const height = (heightPoints * 4) / 3;
    if (!(width > 0 && height > 0)) {
      continue;
    }
    suppressed.add(row * 16_384 + column);
    const add = (w, h, x, y, color, stroke) => {
      const shape = sheet.AddShape(
        "rect",
        px(w),
        px(h),
        color,
        stroke,
        column,
        px(x),
        row,
        px(y)
      );
      if (!shape) {
        throw new Error("Unable to render a PDF checkbox");
      }
      return shape;
    };
    const size = Math.min(12, width * 0.8, height * 0.8);
    const left = (width - size) / 2;
    const top = (height - size) / 2;
    add(size, size, left, top, white, border);
    if (checked) {
      add(
        size * 0.32,
        size * 0.13,
        left + size * 0.13,
        top + size * 0.51,
        black,
        noStroke
      ).SetRotation(45);
      add(
        size * 0.64,
        size * 0.13,
        left + size * 0.28,
        top + size * 0.43,
        black,
        noStroke
      ).SetRotation(315);
    }
  }
  // 9.4's print view uses this painter. Suppress only these coordinates;
  // cell values, dependencies, and all other rendered text are untouched.
  const view = globalThis.AscCommonExcel?.WorksheetView?.prototype;
  const drawCellText = view?._drawCellText;
  if (typeof drawCellText !== "function") {
    throw new TypeError(
      "This Builder version does not support PDF checkbox rendering"
    );
  }
  view._drawCellText = function _drawCellText(
    context,
    conditionalFormats,
    column,
    row,
    ...layout
  ) {
    if (
      this.model === sheet.worksheet &&
      suppressed.has(row * 16_384 + column)
    ) {
      return;
    }
    return drawCellText.call(
      this,
      context,
      conditionalFormats,
      column,
      row,
      ...layout
    );
  };
  return () => {
    view._drawCellText = drawCellText;
  };
}
