// oxlint-disable unicorn(filename-case) -- TanStack Router requires this dynamic route filename.
import {
  createFileRoute,
  Link,
  useNavigate,
  useParams,
} from "@tanstack/react-router";
import {
  ArrowLeft,
  CheckCircle2,
  Download,
  FilePlus2,
  FileText,
} from "lucide-react";
import { useEffect, useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import {
  SubmissionFields,
  SubmissionRevisionHistory,
} from "@/components/submission-result-viewer";
import { Card, Notice, Spinner } from "@/components/ui";
import {
  ApiError,
  apiGet,
  apiPost,
  downloadArtifact,
  formatDate,
} from "@/lib/api";
import type {
  ReceiptField,
  SpreadsheetResultContract,
  ResponseRevisionsResponse,
  Submission,
} from "@/lib/api";

const receiptErrorMessage = (error: unknown): string => {
  if (error instanceof ApiError) {
    if (error.status === 401) {
      return "เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่";
    }
    if (error.status === 403 || error.code === "forbidden") {
      return "คุณไม่มีสิทธิ์ดูใบรับคำตอบนี้";
    }
    if (error.status === 404 || error.code === "not_found") {
      return "ไม่พบใบรับคำตอบนี้";
    }
  }
  return "โหลดใบรับคำตอบไม่ได้ กรุณาลองใหม่";
};
const ReceiptRoute = () => {
  const { submissionId } = useParams({ from: "/receipt/$submissionId" });
  const [submission, setSubmission] = useState<Submission | null>(null);
  const [spreadsheetContract, setSpreadsheetContract] =
    useState<SpreadsheetResultContract | null>(null);
  const [documentKind, setDocumentKind] = useState<"docx" | "xlsx">("docx");
  const [fields, setFields] = useState<ReceiptField[]>([]);
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [revisions, setRevisions] = useState<
    ResponseRevisionsResponse["revisions"]
  >([]);
  const [viewRevision, setViewRevision] = useState(0);
  const [returnUrl, setReturnUrl] = useState<string | null>(null);
  const [newRoundAvailable, setNewRoundAvailable] = useState(false);
  const [newRoundConfirmation, setNewRoundConfirmation] = useState(false);
  const [newRoundBusy, setNewRoundBusy] = useState(false);
  const [newRoundError, setNewRoundError] = useState<string | null>(null);
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const loadReceipt = async () => {
      try {
        const payload = await apiGet<{
          data: Record<string, unknown>;
          fields: ReceiptField[];
          documentKind?: "docx" | "xlsx";
          newRoundAvailable?: boolean;
          spreadsheetContract?: SpreadsheetResultContract | null;
          returnUrl: string;
          submission: Submission;
        }>(`/api/submissions/${submissionId}/data`);
        const history = await apiGet<ResponseRevisionsResponse>(
          `/api/submissions/${submissionId}/corrections`
        );
        if (!cancelled) {
          setViewRevision(history.latestRevision);
          setData(payload.data);
          setFields(payload.fields);
          setSpreadsheetContract(payload.spreadsheetContract ?? null);
          setDocumentKind(payload.documentKind ?? "docx");
          setRevisions(history.revisions);
          setReturnUrl(payload.returnUrl);
          setNewRoundAvailable(payload.newRoundAvailable === true);
          setSubmission(payload.submission);
        }
      } catch (caughtError) {
        if (!cancelled) {
          setError(receiptErrorMessage(caughtError));
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    void loadReceipt();
    return () => {
      cancelled = true;
    };
  }, [submissionId]);
  if (loading) {
    return (
      <div className="grid min-h-screen place-items-center">
        <Spinner />
      </div>
    );
  }
  if (error) {
    return (
      <div className="min-h-screen bg-[var(--canvas)] px-5 py-12">
        <div className="mx-auto max-w-3xl">
          <Notice tone="danger">{error}</Notice>
        </div>
      </div>
    );
  }

  if (!submission) {
    return (
      <div className="min-h-screen bg-[var(--canvas)] px-5 py-12">
        <div className="mx-auto max-w-3xl">
          <Notice tone="danger">ไม่พบใบรับคำตอบนี้</Notice>
        </div>
      </div>
    );
  }

  const selectedRevision = viewRevision;
  const selectedRevisionRecord = revisions.find(
    (revision) => revision.revision === selectedRevision
  );
  const displayedData = selectedRevisionRecord?.data ?? data ?? {};
  const selectedPictures = selectedRevisionRecord?.pictures ?? null;
  const revisionQuery = `?revision=${selectedRevision}`;
  const revisionSuffix =
    selectedRevision > 0 ? `-revision-${selectedRevision}` : "";
  const download = async (format: "docx" | "xlsx" | "pdf") => {
    await downloadArtifact(
      `/api/submissions/${submissionId}/${format}${revisionQuery}`,
      `${submissionId}${revisionSuffix}.${format}`
    );
  };

  const { formPublicId } = submission;
  const startNewRound = async () => {
    setNewRoundConfirmation(false);
    if (!formPublicId || newRoundBusy) {
      return;
    }
    setNewRoundBusy(true);
    setNewRoundError(null);
    try {
      await apiPost(`/api/forms/${formPublicId}/start`, { newRound: true });
      await navigate({
        params: { publicId: formPublicId },
        search: { responseId: undefined },
        to: "/forms/$publicId/fill",
      });
    } catch {
      setNewRoundError("สร้างแบบฟอร์มใหม่ไม่สำเร็จ กรุณาลองใหม่");
      setNewRoundBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-[var(--canvas)] px-5 py-12">
      <ConfirmDialog
        cancelLabel="ยกเลิก"
        confirmLabel="สร้าง"
        onCancel={() => setNewRoundConfirmation(false)}
        onConfirm={startNewRound}
        open={newRoundConfirmation}
        title="ยืนยันการสร้างแบบฟอร์มใหม่"
      />
      <div className="mx-auto max-w-3xl">
        <div className="mb-8 flex items-center justify-between gap-4">
          <Link
            to="/dashboard"
            className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--ink-soft)] hover:text-[var(--ink)]"
          >
            <ArrowLeft size={15} />
            กลับไปยังแดชบอร์ด
          </Link>
          <span className="text-sm font-bold tracking-[-0.03em]">
            Folio Forms
          </span>
        </div>
        <Card className="overflow-hidden">
          <div className="border-b border-[var(--line)] bg-[var(--success-soft)] p-7 sm:p-9">
            <CheckCircle2 className="mb-4 text-[var(--success)]" size={35} />
            <p className="text-sm font-semibold uppercase tracking-[0.12em] text-[var(--success)]">
              ส่งคำตอบเรียบร้อยแล้ว
            </p>
            <h1 className="mt-2 text-3xl font-bold tracking-[-0.04em]">
              ระบบบันทึกคำตอบของคุณแล้ว
            </h1>
            <p className="mt-2 text-[var(--ink-soft)]">
              {submission.formTitle ?? "แบบฟอร์ม"} · ส่งเมื่อ{" "}
              {formatDate(submission.submittedAt ?? submission.createdAt)}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3 border-b border-[var(--line)] p-5">
            <label className="text-sm font-semibold" htmlFor="receipt-revision">
              ฉบับที่ดู
            </label>
            <select
              id="receipt-revision"
              value={viewRevision}
              onChange={(event) => setViewRevision(Number(event.target.value))}
              className="min-h-10 rounded-[10px] border border-[var(--line-strong)] bg-[var(--paper)] px-3 text-sm font-semibold"
            >
              {revisions.map((revision) => (
                <option key={revision.revision} value={revision.revision}>
                  {revision.revision === 0
                    ? "Submission เดิม"
                    : `Correction ${revision.revision}`}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => download(documentKind)}
              className="inline-flex min-h-10 items-center gap-2 rounded-[10px] border border-[var(--line-strong)] bg-[var(--paper)] px-3 text-sm font-semibold hover:border-[var(--ink)]"
            >
              <FileText size={15} />
              {documentKind.toUpperCase()}
            </button>
            <button
              type="button"
              onClick={() => download("pdf")}
              className="inline-flex min-h-10 items-center gap-2 rounded-[10px] border border-[var(--ink)] bg-[var(--ink)] px-3 text-sm font-semibold text-[var(--paper)]"
            >
              <Download size={15} />
              PDF
            </button>
            {newRoundAvailable && formPublicId ? (
              <button
                type="button"
                disabled={newRoundBusy}
                onClick={() => setNewRoundConfirmation(true)}
                className="inline-flex min-h-10 items-center gap-2 rounded-[10px] border border-[var(--line-strong)] bg-[var(--paper)] px-3 text-sm font-semibold hover:border-[var(--ink)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {newRoundBusy ? <Spinner /> : <FilePlus2 size={15} />}
                สร้างแบบฟอร์มใหม่
              </button>
            ) : null}
            {returnUrl ? (
              <a
                href={returnUrl}
                className="inline-flex min-h-10 items-center rounded-[10px] border border-[var(--line-strong)] bg-[var(--paper)] px-3 text-sm font-semibold hover:border-[var(--ink)]"
              >
                กลับไปยังระบบต้นทาง
              </a>
            ) : null}
          </div>
          {newRoundError ? (
            <div className="border-b border-[var(--line)] p-5">
              <Notice tone="danger">{newRoundError}</Notice>
            </div>
          ) : null}
          <div className="border-b border-[var(--line)] p-5 sm:p-7">
            <h2 className="font-semibold">ประวัติ Correction</h2>
            <SubmissionRevisionHistory
              className="mt-3 space-y-3"
              revisions={revisions}
            />
          </div>
          <div className="p-5 sm:p-7">
            <SubmissionFields
              data={displayedData}
              fields={fields}
              pictures={selectedPictures}
              spreadsheetContract={spreadsheetContract}
            />
          </div>
        </Card>
      </div>
    </div>
  );
};

export const Route = createFileRoute("/receipt/$submissionId")({
  component: ReceiptRoute,
});
