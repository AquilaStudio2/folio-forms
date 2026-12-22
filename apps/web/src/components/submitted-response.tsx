import { Download, FilePlus2, FileText } from "lucide-react";
import { useEffect, useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { OnlyOfficeEditor } from "@/components/onlyoffice-editor";
import { SubmissionFields } from "@/components/submission-result-viewer";
import { Button, Card, Notice, Spinner } from "@/components/ui";
import { apiGet, downloadArtifact, formatDateTime } from "@/lib/api";
import type {
  DocumentKind,
  FillMethod,
  ReceiptField,
  ResponseRevisionsResponse,
  SpreadsheetResultContract,
  Submission,
} from "@/lib/api";

interface SubmittedAnswers {
  data: Record<string, unknown>;
  documentKind: DocumentKind;
  fields: ReceiptField[];
  newRoundAvailable: boolean;
  pictures: Record<string, boolean> | null;
  revision: number;
  spreadsheetContract: SpreadsheetResultContract | null;
  submission: Submission;
}

/** Shows the latest submitted revision read-only in place of the fill editor. */
export const SubmittedResponse = ({
  fillMethod,
  onStartNewRound,
  submissionId,
  title,
}: {
  fillMethod: FillMethod;
  onStartNewRound: () => Promise<void>;
  submissionId: string;
  title: string;
}) => {
  const [answers, setAnswers] = useState<SubmittedAnswers | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [starting, setStarting] = useState(false);
  const [downloading, setDownloading] = useState<DocumentKind | "pdf" | null>(
    null
  );

  useEffect(() => {
    let cancelled = false;
    setAnswers(null);
    setLoadError(false);
    const load = async () => {
      try {
        const [payload, history] = await Promise.all([
          apiGet<Omit<SubmittedAnswers, "pictures">>(
            `/api/submissions/${submissionId}/data?revision=latest`
          ),
          apiGet<ResponseRevisionsResponse>(
            `/api/submissions/${submissionId}/corrections`
          ),
        ]);
        if (!cancelled) {
          setAnswers({
            ...payload,
            pictures:
              history.revisions.find(
                ({ revision }) => revision === payload.revision
              )?.pictures ?? null,
          });
        }
      } catch {
        if (!cancelled) {
          setLoadError(true);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [loadAttempt, submissionId]);

  if (loadError) {
    return (
      <Notice tone="danger">
        <div className="space-y-3">
          <p>ส่งคำตอบแล้ว แต่โหลดคำตอบที่ส่งไม่ได้ กรุณาลองใหม่</p>
          <Button
            type="button"
            variant="secondary"
            onClick={() => setLoadAttempt((attempt) => attempt + 1)}
          >
            ลองใหม่
          </Button>
        </div>
      </Notice>
    );
  }
  if (!answers) {
    return (
      <div className="grid min-h-56 place-items-center">
        <Spinner />
      </div>
    );
  }

  const { documentKind, revision, submission } = answers;
  const download = async (format: DocumentKind | "pdf") => {
    setActionError(null);
    setDownloading(format);
    try {
      await downloadArtifact(
        `/api/submissions/${submissionId}/${format}?revision=${revision}`,
        `${submissionId}${revision > 0 ? `-revision-${revision}` : ""}.${format}`
      );
    } catch {
      setActionError("ดาวน์โหลดไฟล์ไม่สำเร็จ กรุณาลองใหม่");
    } finally {
      setDownloading(null);
    }
  };
  const startNewRound = async () => {
    setConfirming(false);
    setActionError(null);
    setStarting(true);
    try {
      await onStartNewRound();
    } catch {
      setActionError("สร้างแบบฟอร์มใหม่ไม่สำเร็จ กรุณาลองใหม่");
      setStarting(false);
    }
  };

  return (
    <div>
      <ConfirmDialog
        cancelLabel="ยกเลิก"
        confirmLabel="สร้าง"
        description="ต้องการสร้างแบบฟอร์มใหม่หรือไม่?"
        onCancel={() => setConfirming(false)}
        onConfirm={startNewRound}
        open={confirming}
        title="ยืนยันการสร้างแบบฟอร์มใหม่"
      />
      {actionError ? (
        <div className="mb-4">
          <Notice tone="danger">{actionError}</Notice>
        </div>
      ) : null}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-[var(--line)] bg-[var(--paper)] px-4 py-3">
        <p className="text-sm text-[var(--ink-soft)]">
          สถานะ: ส่งคำตอบแล้วเมื่อ{" "}
          {formatDateTime(submission.submittedAt ?? submission.createdAt)}
          {revision > 0 ? ` · ผู้ดูแลแก้ไขครั้งที่ ${revision}` : ""} (อ่านอย่างเดียว)
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={downloading !== null}
            onClick={() => download(documentKind)}
          >
            {downloading === documentKind ? (
              <Spinner />
            ) : (
              <FileText size={15} />
            )}
            {documentKind === "xlsx" ? "ดาวน์โหลด Excel" : "ดาวน์โหลด DOCX"}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={downloading !== null}
            onClick={() => download("pdf")}
          >
            {downloading === "pdf" ? <Spinner /> : <Download size={15} />}
            ดาวน์โหลด PDF
          </Button>
          {answers.newRoundAvailable ? (
            <Button
              type="button"
              size="sm"
              disabled={starting}
              onClick={() => setConfirming(true)}
            >
              {starting ? <Spinner /> : <FilePlus2 size={15} />}
              สร้างแบบฟอร์มใหม่
            </Button>
          ) : null}
        </div>
      </div>
      {fillMethod === "native" ? (
        <Card className="p-5 sm:p-6">
          <SubmissionFields
            data={answers.data}
            fields={answers.fields}
            pictures={answers.pictures}
            spreadsheetContract={answers.spreadsheetContract}
          />
        </Card>
      ) : (
        <div className="overflow-hidden rounded-[var(--radius)] border border-[var(--line-strong)] bg-[var(--muted)] shadow-inner">
          <OnlyOfficeEditor
            configUrl={`/api/submissions/${submissionId}/viewer-config?revision=${revision}`}
            readOnly
            title={`คำตอบที่ส่งแล้ว ${title}`}
          />
        </div>
      )}
    </div>
  );
};
