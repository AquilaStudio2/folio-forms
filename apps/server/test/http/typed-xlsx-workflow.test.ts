// oxlint-disable no-await-in-loop -- This test follows one ordered editor lifecycle.
import { afterAll, beforeAll, expect, test } from "bun:test";

import { prisma } from "@onlyoffice/db";
import { unzipSync } from "fflate";

import { createApp } from "../../src/app";
import { processSpreadsheet } from "../../src/documents/spreadsheets/engine";
import { readSpreadsheetWorkbook } from "../../src/documents/spreadsheets/workbook";
import { createOnlyOfficeAuthorization } from "../../src/onlyoffice";
import { readObject } from "../../src/storage";
import { bearerFor, jsonHeaders } from "../fixtures/http";
import type { EditorConfigBody } from "../fixtures/http";
import {
  acceptanceBindings,
  acceptanceData,
  acceptanceWorkbook,
  seedAcceptance,
} from "../fixtures/typed-xlsx-acceptance";
import { replaceCell } from "./native-cell-capture";

const enabled = process.env.RUN_TYPED_XLSX_WORKFLOW === "1";
const port = 18_187;
const origin = `http://127.0.0.1:${port}`;
const snapshots = new Map<string, Uint8Array>();
let cache: ReturnType<typeof Bun.serve> | undefined;
let app: ReturnType<typeof createApp> | undefined;

const guardLocal = (
  key: string,
  hostname: string,
  expectedPort: string,
  path: string
) => {
  const url = new URL(process.env[key] ?? "");
  if (
    url.hostname !== hostname ||
    url.port !== expectedPort ||
    url.pathname !== path
  ) {
    throw new Error(
      `${key} must point to the isolated Local acceptance service`
    );
  }
};

beforeAll(() => {
  if (!enabled) {
    return;
  }
  guardLocal("DATABASE_URL", "127.0.0.1", "5433", "/folio_typed_acceptance");
  guardLocal("RUSTFS_ENDPOINT", "127.0.0.1", "19090", "/");
  guardLocal("ONLYOFFICE_INTERNAL_URL", "127.0.0.1", "8081", "/");
  guardLocal(
    "ONLYOFFICE_DOCUMENT_BASE_URL",
    "host.docker.internal",
    `${port}`,
    "/"
  );
  expect(process.env.RUSTFS_BUCKET).toBe("folio-typed-acceptance");
  // This substitutes browser force-save transport only. Capture fetch and ALL
  // processing/Builder, operation, authentication and persistence code stay real.
  cache = Bun.serve({
    fetch(request) {
      const bytes = snapshots.get(new URL(request.url).pathname.slice(1));
      return bytes
        ? new Response(Buffer.from(bytes))
        : new Response(null, { status: 404 });
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  const cacheOrigin = cache.url.origin;
  app = createApp({
    ecm: null,
    legacySso: null,
    onlyOffice: {
      convertDocxToPdf: () => {
        throw new Error("Unexpected DOCX conversion");
      },
      downloadEditorWorkbook: async ({ documentServerKey, signal }) => {
        const capture = await fetch(`${cacheOrigin}/${documentServerKey}`, {
          redirect: "error",
          signal,
        });
        if (!capture.ok) {
          throw new Error(
            `Native capture test transport returned ${capture.status}`
          );
        }
        return new Uint8Array(await capture.arrayBuffer());
      },
      forceSave: (key) => Promise.resolve({ url: `${cacheOrigin}/${key}` }),
    },
    onlyOfficeCallbackOrigins: [cacheOrigin],
    pdmsProjects: null,
  });
  app.listen({ hostname: "0.0.0.0", port });
});

afterAll(async () => {
  await app?.stop();
  await cache?.stop(true);
  if (enabled) {
    await prisma.$disconnect();
  }
});

const edit = (
  config: EditorConfigBody,
  edits: Record<string, number | string | boolean | null>
) => {
  const { key } = config.config.document;
  const snapshot = snapshots.get(key);
  if (!snapshot) {
    throw new Error("Missing signed editor snapshot");
  }
  let next = snapshot;
  for (const [address, value] of Object.entries(edits)) {
    next = replaceCell(next, address, value);
  }
  snapshots.set(key, next);
  return () => snapshots.set(key, snapshot);
};

interface OperationResult {
  status: string;
  error?: string;
  errorMessage?: string;
  result?: { validationErrors?: { address: string; message: string }[] };
}

const status = async (response: Response, expected: number) => {
  if (response.status !== expected) {
    const problem = (await response
      .clone()
      .json()
      .catch(() => null)) as {
      error?: string;
      message?: string;
    } | null;
    throw new Error(
      `Expected HTTP ${expected}; got ${response.status}: ${problem?.error ?? ""} ${problem?.message ?? ""}`
    );
  }
  return response;
};

const hash = (value: ArrayBuffer | Uint8Array) =>
  Bun.CryptoHasher.hash("sha256", value, "hex");

const request = (
  bearer: string,
  path: string,
  input?: Record<string, unknown>,
  capability?: string
) =>
  fetch(`${origin}${path}`, {
    body: input === undefined ? undefined : JSON.stringify(input),
    headers: {
      ...jsonHeaders,
      Authorization: `Bearer ${bearer}`,
      ...(capability ? { "X-Editor-Capability": capability } : {}),
    },
    method: input === undefined ? "GET" : "POST",
    redirect: "error",
  });
const completed = (operation: OperationResult) => {
  expect(
    operation.status,
    `${operation.error ?? ""} ${operation.errorMessage ?? ""}`
  ).toBe("completed");
};
const nativeAnswers = {
  A9: 46_364,
  B1: 46_364,
  B2: 0,
  B3: "Synthetic answer",
  B4: "รายงาน",
  B5: false,
  B9: 0,
  C9: "Synthetic answer",
  D9: 42,
  E9: true,
};
test.skipIf(!enabled)(
  "typed XLSX Draft, Submission and selected Admin Correction preserve the last accepted artifact",
  async () => {
    const localApp = app;
    if (!localApp) {
      throw new Error("Local acceptance app did not start");
    }
    const native = await processSpreadsheet(acceptanceWorkbook(), {
      bindings: acceptanceBindings,
    });
    const fixture = await seedAcceptance(native.workbook);
    const session = ({ email, password }: typeof fixture.owner) =>
      bearerFor(localApp, email, password);
    const [owner, admin, outsider] = await Promise.all([
      session(fixture.owner),
      session(fixture.admin),
      session(fixture.outsider),
    ]);
    const form = `/api/forms/${fixture.publicId}`;
    const start = async () => {
      const response = await status(
        await request(owner, `${form}/start`, {}),
        200
      );
      return (await response.json()) as {
        editorConfigUrl: string;
        response: { id: string };
      };
    };
    const started = await start();
    const {
      response: { id },
    } = started;
    const readDraft = async () => {
      const response = await status(
        await request(owner, `/api/responses/${id}/draft/json`),
        200
      );
      return response.json();
    };
    const draftState = async () => {
      const row = await prisma.response.findUniqueOrThrow({ where: { id } });
      if (!row.draftObjectKey) {
        throw new Error("Expected committed Draft object");
      }
      return {
        bytes: hash(await readObject(row.draftObjectKey)),
        data: row.draftData,
        documentKey: row.draftDocumentKey,
        objectKey: row.draftObjectKey,
        status: row.status,
      };
    };
    const editor = async (actor: string, url: string) => {
      const opened = await status(await request(actor, url), 200);
      const config = (await opened.json()) as EditorConfigBody;
      const signed = new URL(config.config.document.url);
      // Exercise the real signed opening endpoint without resolving a Docker-only host from macOS.
      const snapshotUrl = `${origin}${signed.pathname}${signed.search}`;
      const snapshot = await status(
        await fetch(snapshotUrl, {
          headers: {
            Authorization: createOnlyOfficeAuthorization({ url: snapshotUrl }),
          },
          redirect: "error",
        }),
        200
      );
      const bytes = new Uint8Array(await snapshot.arrayBuffer());
      snapshots.set(config.config.document.key, bytes);
      return config;
    };
    const save = (
      actor: string,
      url: string,
      config: EditorConfigBody,
      action: keyof EditorConfigBody["bridge"]["capabilities"],
      body: Record<string, unknown> = {}
    ) => {
      const capability = config.bridge.capabilities[action];
      if (!capability) {
        throw new Error(`Missing ${action} capability`);
      }
      return request(
        actor,
        url,
        {
          documentKey: config.bridge.documentKey,
          ...(action === "save-draft" || action === "submit"
            ? { fillMethod: "onlyoffice", responseId: id }
            : { data: {} }),
          ...body,
        },
        capability
      );
    };
    const settle = async (actor: string, pending: Response) => {
      const accepted = await status(pending, 202);
      const envelope = (await accepted.json()) as {
        operationId: string;
        operationCapability: string;
      };
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const polled = await status(
          await request(
            actor,
            `/api/operations/${envelope.operationId}`,
            undefined,
            envelope.operationCapability
          ),
          200
        );
        const { operation } = (await polled.json()) as {
          operation: OperationResult;
        };
        if (operation.status === "completed" || operation.status === "failed") {
          return operation;
        }
        // Workers and ONLYOFFICE run outside this process; poll their real completion.
        await Bun.sleep(75);
      }
      throw new Error("Local operation did not settle");
    };
    const rejected = async (
      actor: string,
      pending: Response,
      addresses?: string[]
    ) => {
      const operation = await settle(actor, pending);
      expect(operation.status).toBe("failed");
      if (addresses) {
        expect(
          operation.result?.validationErrors
            ?.map(({ address }) => address)
            .toSorted(),
          `${operation.error ?? ""} ${operation.errorMessage ?? ""}`
        ).toEqual(addresses);
      }
      return operation.result?.validationErrors;
    };

    const initial = await editor(owner, started.editorConfigUrl);
    const blank = await draftState();
    await rejected(
      owner,
      await save(owner, `${form}/submit`, initial, "submit")
    );
    expect(await draftState()).toEqual(blank);
    await status(
      await save(owner, `${form}/draft`, initial, "save-draft", {
        spreadsheetTypedEdits: [],
      }),
      400
    );
    await status(
      await save(owner, `${form}/submit`, initial, "submit", {
        spreadsheetTypedEdits: [],
      }),
      400
    );
    expect(await draftState()).toEqual(blank);
    const outsiderSave = await save(
      outsider,
      `${form}/draft`,
      initial,
      "save-draft"
    );
    expect([401, 403, 404]).toContain(outsiderSave.status);
    expect(await draftState()).toEqual(blank);
    const restoreInvalid = edit(initial, { B1: "31/02/2569", B4: "-" });
    const rejectedDraft = await rejected(
      owner,
      await save(owner, `${form}/draft`, initial, "save-draft"),
      ["B1", "B4"]
    );
    expect(rejectedDraft).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          address: "B1",
          message: expect.stringContaining("วันที่"),
        }),
        expect.objectContaining({
          address: "B4",
          message: expect.stringContaining("รายการ"),
        }),
      ])
    );
    restoreInvalid();
    expect(await draftState()).toEqual(blank);
    const restoreProtected = edit(initial, { C5: "Bypassed protection" });
    await rejected(
      owner,
      await save(owner, `${form}/draft`, initial, "save-draft")
    );
    expect(await draftState()).toEqual(blank);
    restoreProtected();
    edit(initial, nativeAnswers);
    const pdfEvidence = process.env.TYPED_XLSX_PDF_EVIDENCE_DIR;
    const previewPdf = await status(
      await request(
        owner,
        `/api/responses/${id}/editor-export/pdf`,
        { snapshotUrl: `${cache?.url.origin}/${initial.config.document.key}` },
        initial.bridge.capabilities["export-workbook"]
      ),
      200
    );
    const previewPdfBytes = await previewPdf.arrayBuffer();
    expect(new TextDecoder().decode(previewPdfBytes.slice(0, 5))).toBe("%PDF-");
    if (pdfEvidence) {
      await Bun.write(`${pdfEvidence}/preview.pdf`, previewPdfBytes);
    }
    expect(await draftState()).toEqual(blank);

    completed(
      await settle(
        owner,
        await save(owner, `${form}/draft`, initial, "save-draft")
      )
    );
    expect(await readDraft()).toEqual(acceptanceData);
    const saved = await draftState();
    const { cells } = readSpreadsheetWorkbook(
      await readObject(saved.objectKey)
    );
    expect(
      ["B1", "B2", "B5", "A9", "D9", "E9", "G12"].map(
        (address) => cells.get(address)?.value
      )
    ).toEqual([46_364, 0, false, 46_364, "42", true, 1]);
    const draftPdf = await status(
      await request(owner, `/api/responses/${id}/draft/pdf`),
      200
    );
    const draftPdfBytes = await draftPdf.arrayBuffer();
    expect(new TextDecoder().decode(draftPdfBytes.slice(0, 5))).toBe("%PDF-");
    if (pdfEvidence) {
      await Bun.write(`${pdfEvidence}/draft.pdf`, draftPdfBytes);
    }
    const reopened = await start();
    expect(reopened.response.id).toBe(id);
    expect(reopened.editorConfigUrl).toContain("action=draft");
    const draftEditor = await editor(owner, reopened.editorConfigUrl);
    const committed = await draftState();
    const restoreRequired = edit(draftEditor, { B3: null });
    await rejected(
      owner,
      await save(owner, `${form}/submit`, draftEditor, "submit"),
      ["B3"]
    );
    restoreRequired();
    expect(await draftState()).toEqual(committed);
    completed(
      await settle(
        owner,
        await save(owner, `${form}/submit`, draftEditor, "submit")
      )
    );
    const submission = await prisma.submission.findFirstOrThrow({
      where: { responseId: id },
    });
    const base = `/api/submissions/${submission.id}`;
    const revision = async (actor: string, selector: string) => {
      const response = await status(
        await request(actor, `${base}/data${selector}`),
        200
      );
      return response.json();
    };
    expect(await revision(owner, "?revision=original")).toMatchObject({
      data: acceptanceData,
      revision: 0,
    });
    const outsiderRevision = await request(outsider, `${base}/data`);
    expect([403, 404]).toContain(outsiderRevision.status);
    const originalObjectHash = hash(await readObject(submission.objectKey));
    const originalDownload = async () => {
      const download = await status(
        await request(admin, `${base}/xlsx?revision=original`),
        200
      );
      const archive = unzipSync(new Uint8Array(await download.arrayBuffer()));
      // Compare part contents, not the derived ZIP's entry timestamps.
      return Object.fromEntries(
        Object.entries(archive).map(([name, bytes]) => [name, hash(bytes)])
      );
    };
    const originalDownloadParts = await originalDownload();

    const correction = `/api/admin/results/${id}/correction`;
    const choose = `?submissionId=${submission.id}`;
    const ownerCorrection = await request(
      owner,
      `${correction}/editor-config${choose}`
    );
    expect(ownerCorrection.status).toBe(403);
    const firstCorrection = await editor(
      admin,
      `${correction}/editor-config${choose}`
    );
    const workspaceState = () =>
      prisma.editorLease.findUniqueOrThrow({
        select: { workspaceDocumentKey: true, workspaceObjectKey: true },
        where: { id: firstCorrection.bridge.lease.id },
      });
    const initialWorkspace = await workspaceState();
    const workspace = `${correction}/workspace${choose}`;
    await status(
      await save(
        admin,
        workspace,
        firstCorrection,
        "save-correction-workspace",
        {
          spreadsheetTypedEdits: [],
        }
      ),
      400
    );
    const restoreWorkspace = edit(firstCorrection, { B2: "9" });
    await rejected(
      admin,
      await save(
        admin,
        workspace,
        firstCorrection,
        "save-correction-workspace"
      ),
      ["B2"]
    );
    restoreWorkspace();
    edit(firstCorrection, { B3: "Admin workspace", B5: true });
    expect(await workspaceState()).toEqual(initialWorkspace);
    completed(
      await settle(
        admin,
        await save(
          admin,
          workspace,
          firstCorrection,
          "save-correction-workspace"
        )
      )
    );
    const savedWorkspace = await workspaceState();
    expect(savedWorkspace.workspaceObjectKey).not.toBe(
      initialWorkspace.workspaceObjectKey
    );
    const { workspaceObjectKey } = savedWorkspace;
    if (!workspaceObjectKey) {
      throw new Error("Expected committed Correction workspace object");
    }
    expect(
      readSpreadsheetWorkbook(await readObject(workspaceObjectKey)).cells.get(
        "B5"
      )?.value
    ).toBe(true);
    expect(await revision(admin, "")).toMatchObject({
      data: acceptanceData,
      revision: 0,
    });

    const finalCorrection = await editor(
      admin,
      `${correction}/editor-config${choose}`
    );
    const reason = "Synthetic correction reason";
    const committedWorkspace = await workspaceState();
    await status(
      await save(
        admin,
        `${correction}${choose}`,
        finalCorrection,
        "save-correction"
      ),
      400
    );
    await status(
      await save(
        admin,
        `${correction}${choose}`,
        finalCorrection,
        "save-correction",
        { reason, spreadsheetTypedEdits: [] }
      ),
      400
    );
    const restoreBoolean = edit(finalCorrection, { B5: "FALSE" });
    await rejected(
      admin,
      await save(
        admin,
        `${correction}${choose}`,
        finalCorrection,
        "save-correction",
        { reason }
      ),
      ["B5"]
    );
    restoreBoolean();
    const restoreBlank = edit(finalCorrection, { B1: null });
    await rejected(
      admin,
      await save(
        admin,
        `${correction}${choose}`,
        finalCorrection,
        "save-correction",
        { reason }
      ),
      ["B1"]
    );
    restoreBlank();
    expect(await workspaceState()).toEqual(committedWorkspace);
    expect(await revision(admin, "")).toMatchObject({
      data: acceptanceData,
      revision: 0,
    });
    edit(finalCorrection, { B2: -2.5, B5: null });
    completed(
      await settle(
        admin,
        await save(
          admin,
          `${correction}${choose}`,
          finalCorrection,
          "save-correction",
          { reason }
        )
      )
    );
    expect(await revision(owner, "")).toMatchObject({
      data: { ...acceptanceData, amount: -2.5, note: "Admin workspace" },
      revision: 1,
    });
    expect(
      await prisma.correction.findFirstOrThrow({
        where: { submissionId: submission.id },
      })
    ).toMatchObject({ reason });
    expect(await revision(owner, "?revision=original")).toMatchObject({
      data: acceptanceData,
      revision: 0,
    });
    expect(hash(await readObject(submission.objectKey))).toBe(
      originalObjectHash
    );
    expect(await originalDownload()).toEqual(originalDownloadParts);
    const submissionPdf = await status(
      await request(owner, `${base}/pdf?revision=original`),
      200
    );
    const submissionPdfBytes = await submissionPdf.arrayBuffer();
    expect(new TextDecoder().decode(submissionPdfBytes.slice(0, 5))).toBe(
      "%PDF-"
    );
    if (pdfEvidence) {
      await Bun.write(`${pdfEvidence}/submission.pdf`, submissionPdfBytes);
    }
  },
  50_000
);
