// oxlint-disable require-await -- HTTP fixtures use fetch's asynchronous contract.
import type * as RouterModule from "@tanstack/react-router";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentType } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { Route } from "@/routes/receipt/$submissionId";

const navigation = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof RouterModule>()),
  Link: ({ children }: { children: React.ReactNode }) => (
    <a href="/dashboard">{children}</a>
  ),
  useNavigate: () => navigation.navigate,
  useParams: () => ({ submissionId: "submission" }),
}));

const Receipt = Route.options.component as ComponentType;

const mount = (newRoundAvailable: boolean) => {
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    if (input.endsWith("/start") && init?.method === "POST") {
      return Response.json({
        editorConfigUrl: "/editor-config",
        fillMethod: "onlyoffice",
        response: { id: "response" },
      });
    }
    if (input.endsWith("/corrections")) {
      return Response.json({
        latestRevision: 0,
        revisions: [{ data: {}, revision: 0 }],
      });
    }
    return Response.json({
      data: {},
      documentKind: "xlsx",
      fields: [],
      newRoundAvailable,
      returnUrl: null,
      spreadsheetContract: null,
      submission: {
        createdAt: "2026-12-01T00:00:00.000Z",
        formPublicId: "monthly",
        formTitle: "Monthly report",
        id: "submission",
      },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<Receipt />);
  return fetchMock;
};

beforeEach(() => {
  navigation.navigate.mockReset();
  // JSDOM omits dialog methods; these tests do not prove native modality.
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = false;
    },
  });
});

describe("Receipt new round", () => {
  it("hides the new-round action when the server does not offer it", async () => {
    mount(false);
    await screen.findByText("ระบบบันทึกคำตอบของคุณแล้ว");
    expect(
      screen.queryByRole("button", { name: "สร้างแบบฟอร์มใหม่" })
    ).not.toBeInTheDocument();
  });

  it("starts nothing when the confirmation is canceled", async () => {
    const fetchMock = mount(true);
    await userEvent.click(
      await screen.findByRole("button", { name: "สร้างแบบฟอร์มใหม่" })
    );
    expect(
      screen.getByRole("dialog", { name: "ยืนยันการสร้างแบบฟอร์มใหม่" })
    ).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "ยกเลิก" }));
    expect(
      fetchMock.mock.calls.filter(([url]) => url.endsWith("/start"))
    ).toHaveLength(0);
    expect(navigation.navigate).not.toHaveBeenCalled();
  });

  it("explicitly starts the next round and opens the fill page", async () => {
    const fetchMock = mount(true);
    await userEvent.click(
      await screen.findByRole("button", { name: "สร้างแบบฟอร์มใหม่" })
    );
    await userEvent.click(screen.getByRole("button", { name: "สร้าง" }));
    await waitFor(() =>
      expect(navigation.navigate).toHaveBeenCalledWith({
        params: { publicId: "monthly" },
        search: { responseId: undefined },
        to: "/forms/$publicId/fill",
      })
    );
    const start = fetchMock.mock.calls.find(([url]) => url.endsWith("/start"));
    expect(start?.[0]).toMatch(/\/api\/forms\/monthly\/start$/u);
    expect(start?.[1]?.body).toBe(JSON.stringify({ newRound: true }));
  });
});
