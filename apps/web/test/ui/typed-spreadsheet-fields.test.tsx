import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";

import { TypedSpreadsheetInput } from "@/features/forms/typed-spreadsheet-fields";
import type { TypedSpreadsheetField } from "@/features/forms/typed-spreadsheet-fields";

const mount = (
  field: TypedSpreadsheetField,
  initial: string | number | boolean | null
) => {
  const Form = () => {
    const [value, setValue] = useState(initial);
    const [valid, setValid] = useState(true);
    return (
      <>
        <TypedSpreadsheetInput
          field={field}
          onChange={setValue}
          onValidityChange={setValid}
          value={value}
        />
        <input aria-label="Other cell" />
        <output data-testid="answer">{JSON.stringify(value)}</output>
        <button disabled={!valid} type="button">
          Save
        </button>
      </>
    );
  };
  render(<Form />);
  return {
    answer: screen.getByTestId("answer"),
    save: screen.getByRole("button", { name: "Save" }),
    user: userEvent.setup(),
  };
};

describe("typed spreadsheet cell controls", () => {
  it("blocks Save for invalid manual dates and accepts an exact Buddhist leap day", async () => {
    const { answer, save, user } = mount(
      { id: "date", label: "Date", type: "date" },
      "08/12/2569"
    );
    const date = screen.getByRole("textbox", { name: "Date" });
    for (const invalid of [
      "29/02/2568",
      "1/02/2567",
      "2024-02-29",
      "29/02/2567 ",
    ]) {
      fireEvent.change(date, { target: { value: invalid } });
      expect(save).toBeDisabled();
      expect(answer).toHaveTextContent('"08/12/2569"');
    }
    await user.clear(date);
    await user.type(date, "29/02/2567");
    expect(save).toBeEnabled();
    expect(answer).toHaveTextContent('"29/02/2567"');
  });

  it("selects January in the next Buddhist year and preserves another cell", async () => {
    const { answer, user } = mount(
      { id: "date", label: "Date", type: "date" },
      "31/12/2569"
    );
    const other = screen.getByRole("textbox", { name: "Other cell" });
    await user.type(other, "unsaved");
    await user.click(screen.getByRole("button", { name: "เปิดปฏิทิน Date" }));
    expect(screen.getByText("ธันวาคม 2569")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "เดือนถัดไป" }));
    expect(screen.getByText("มกราคม 2570")).toBeVisible();
    await user.tab();
    expect(screen.getByRole("button", { name: "01/01/2570" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(answer).toHaveTextContent('"01/01/2570"');
    expect(other).toHaveValue("unsaved");
  });

  it("blocks Save for pasted nonnumeric values or unfinished signs", async () => {
    const { answer, save, user } = mount(
      { id: "number", label: "Amount", type: "number" },
      7
    );
    const amount = screen.getByRole("textbox", { name: "Amount" });
    await user.click(amount);
    await user.keyboard("{Control>}a{/Control}");
    await user.paste("123kg");
    await user.tab();
    expect(save).toBeDisabled();
    expect(answer).toHaveTextContent("7");
    fireEvent.change(amount, { target: { value: "-" } });
    expect(save).toBeDisabled();
    fireEvent.change(amount, { target: { value: "-0.25" } });
    expect(save).toBeEnabled();
    expect(answer).toHaveTextContent("-0.25");
  });

  it("offers only native dropdown options and takes keyboard focus", async () => {
    const { answer, user } = mount(
      {
        id: "choice",
        label: "Choice",
        options: ["Keep", "Replace"],
        type: "dropdown",
      },
      null
    );
    const select = screen.getByRole("combobox", { name: "Choice" });
    await user.tab();
    expect(select).toHaveFocus();
    await user.keyboard("Invented");
    expect(answer).toHaveTextContent("null");
    await user.selectOptions(
      select,
      screen.getByRole("option", { name: "Replace" })
    );
    expect(answer).toHaveTextContent('"Replace"');
  });

  it("toggles actual Boolean values with Space without changing an untouched cell", async () => {
    const { answer, user } = mount(
      { id: "bool", label: "Accepted", type: "boolean" },
      null
    );
    const checkbox = screen.getByRole("checkbox", { name: "Accepted" });
    expect(checkbox).not.toBeChecked();
    expect(answer).toHaveTextContent("null");
    await user.tab();
    await user.keyboard(" ");
    expect(answer).toHaveTextContent("true");
    await user.keyboard(" ");
    expect(answer).toHaveTextContent("false");
  });

  it("shows an invalid existing dropdown answer and blocks Save until corrected", async () => {
    const { answer, save, user } = mount(
      { id: "choice", label: "Choice", options: ["Keep"], type: "dropdown" },
      "Stale"
    );
    const select = screen.getByRole("combobox", { name: "Choice" });
    expect(select).toHaveDisplayValue("Stale (ไม่อยู่ในรายการ)");
    expect(select).toBeInvalid();
    expect(save).toBeDisabled();
    await user.selectOptions(
      select,
      screen.getByRole("option", { name: "Keep" })
    );
    expect(answer).toHaveTextContent('"Keep"');
    expect(save).toBeEnabled();
  });

  it("requires a deliberate choice when a numeric answer matches a dropdown label", async () => {
    const { answer, save, user } = mount(
      { id: "choice", label: "Choice", options: ["123"], type: "dropdown" },
      123
    );
    const select = screen.getByRole("combobox", { name: "Choice" });
    expect(select).toHaveDisplayValue("123 (ไม่อยู่ในรายการ)");
    expect(answer).toHaveTextContent(/^123$/u);
    expect(save).toBeDisabled();
    await user.selectOptions(
      select,
      screen.getByRole("option", { name: "123" })
    );
    expect(answer).toHaveTextContent('"123"');
    expect(save).toBeEnabled();
  });

  it("leaves saved numbers invalid in Text until the owner re-enters the digits", async () => {
    const { answer, save, user } = mount(
      { id: "text", label: "Notes", type: "text" },
      123
    );
    const notes = screen.getByRole("textbox", { name: "Notes" });
    expect(notes).toHaveValue("123");
    expect(notes).toHaveAccessibleDescription(
      "ค่าเดิมไม่ใช่ข้อความ กรุณากรอกข้อความที่ต้องการอีกครั้ง"
    );
    expect(notes).toBeInvalid();
    expect(save).toBeDisabled();
    expect(answer).toHaveTextContent(/^123$/u);
    await user.type(notes, "123", {
      initialSelectionEnd: 3,
      initialSelectionStart: 0,
    });
    expect(answer).toHaveTextContent('"123"');
    expect(save).toBeEnabled();
  });

  it("shows a malformed Boolean as invalid and lets the user select false directly", async () => {
    const { answer, save, user } = mount(
      { id: "bool", label: "Accepted", type: "boolean" },
      "FALSE"
    );
    const checkbox = screen.getByRole("checkbox", { name: "Accepted" });
    expect(checkbox).not.toBeChecked();
    expect(checkbox).toBeInvalid();
    expect(save).toBeDisabled();
    await user.tab();
    await user.tab();
    expect(screen.getByRole("button", { name: "ตั้งค่าเป็นไม่" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(answer).toHaveTextContent(/^false$/u);
    expect(checkbox).not.toBePartiallyChecked();
    expect(checkbox).not.toBeChecked();
    expect(save).toBeEnabled();
  });

  it("updates text before leaving the cell", async () => {
    const { answer, user } = mount(
      { id: "text", label: "Notes", type: "text" },
      null
    );
    const notes = screen.getByRole("textbox", { name: "Notes" });
    await user.type(notes, "still editing");
    expect(notes).toHaveFocus();
    expect(answer).toHaveTextContent('"still editing"');
  });
});
