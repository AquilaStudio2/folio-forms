import type { SpreadsheetBindings, SpreadsheetField } from "./contract";

const hints = {
  boolean: "กรุณาเลือก TRUE หรือ FALSE จากรายการ ไม่ต้องพิมพ์ข้อความ",
  date: "กรุณากรอกวันที่ที่มีอยู่จริงเป็น dd/mm/yyyy โดยใช้ปี พ.ศ. 4 หลัก เช่น 08/12/2569",
  dropdown: "กรุณาเลือกค่าจากรายการที่กำหนดไว้ในช่องนี้",
  number: "ช่องนี้รับเฉพาะตัวเลข เช่น 0, -3 หรือ 12.5 โดยไม่ต้องใส่หน่วย",
  picture: "กรุณาใส่รูปภาพในช่องรูปภาพที่กำหนด",
  text: "ช่องนี้รับเฉพาะข้อความ ไม่รับสูตร",
} satisfies Record<SpreadsheetField["type"], string>;

export const spreadsheetValueHint = (type: SpreadsheetField["type"]): string =>
  hints[type];

export const describeInvalidSpreadsheetValues = (
  bindings: SpreadsheetBindings,
  issues: readonly { address: string; fieldId: string }[]
) => {
  const fields = new Map(
    bindings.fields.map((field) => [field.id, field.type])
  );
  for (const column of bindings.table?.columns ?? []) {
    fields.set(column.id, column.type);
  }
  return issues.map(({ address, fieldId }) => {
    const type = fields.get(fieldId);
    return {
      address,
      fieldId,
      message: type ? hints[type] : "ไม่พบกฎของช่องนี้ กรุณาติดต่อผู้ดูแล",
    };
  });
};
