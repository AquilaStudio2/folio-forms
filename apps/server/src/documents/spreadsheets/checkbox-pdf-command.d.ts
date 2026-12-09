export function drawSpreadsheetPdfCheckboxes(
  sheetName: string,
  targets: { address: string; checked: boolean; column: number; row: number }[]
): () => void;
