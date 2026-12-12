"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { getAdminSession, listAdminDocuments, type AdminDocument } from "@/lib/documents";
import { ApiError } from "@/lib/http-client";
import UploadForm from "./upload-form";

type DocumentList =
  | { status: "loading" }
  | { status: "ready"; items: AdminDocument[] }
  | { status: "error" };

type AccessLoss = "expired" | "denied";

const uploadDate = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

function accessLoss(cause: unknown): AccessLoss | undefined {
  if (cause instanceof ApiError) {
    if (cause.status === 401) return "expired";
    if (cause.status === 403) return "denied";
  }
}

export default function AdminDocuments({ csrfToken: initialToken }: { csrfToken: string }) {
  const [csrfToken, setCsrfToken] = useState(initialToken);
  const [access, setAccess] = useState<AccessLoss>();
  const [list, setList] = useState<DocumentList>({ status: "loading" });
  const [listVersion, setListVersion] = useState(0);

  function clearAccess(reason: AccessLoss) {
    setAccess(reason);
    setList({ status: "loading" });
    setCsrfToken("");
  }

  useEffect(() => {
    if (access) return;
    const controller = new AbortController();
    void listAdminDocuments(controller.signal).then(
      (items) => {
        if (!controller.signal.aborted) setList({ status: "ready", items });
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        const reason = accessLoss(cause);
        if (reason) clearAccess(reason);
        else setList({ status: "error" });
      },
    );
    return () => controller.abort();
  }, [access, listVersion]);

  function refreshList() {
    setList({ status: "loading" });
    setListVersion((version) => version + 1);
  }

  async function handleUploadError(cause: unknown): Promise<string> {
    const reason = accessLoss(cause);
    if (reason === "expired") {
      clearAccess(reason);
      return "";
    }
    if (reason === "denied") {
      // Upload also returns 403 for a stale CSRF token. Check access before hiding the form.
      try {
        setCsrfToken((await getAdminSession()).csrfToken);
        return "The upload could not be authorized. Please try again.";
      } catch (sessionError) {
        const loss = accessLoss(sessionError);
        if (loss) {
          clearAccess(loss);
          return "";
        }
        return "Unable to verify admin access. Please try again.";
      }
    }
    return cause instanceof Error ? cause.message : "Upload failed. Please try again.";
  }

  if (access) {
    return (
      <section className="space-y-4">
        <p role="alert" className="text-sm text-red-700 dark:text-red-400">
          {access === "denied" ? "Access denied. Your Google account no longer has admin access." : "Your admin session has expired."}
        </p>
        <Link href="/admin/login" className="inline-block text-sm font-semibold text-blue-700 hover:underline dark:text-blue-400">Return to admin sign-in</Link>
      </section>
    );
  }

  return (
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,360px)]">
      <section aria-labelledby="document-list-heading" className="min-w-0 rounded-2xl border border-zinc-200 bg-white p-6 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
        <h2 id="document-list-heading" className="mb-5 text-lg font-semibold">Uploaded documents</h2>
        {list.status === "loading" && <p role="status" className="text-sm text-zinc-500">Loading documents…</p>}
        {list.status === "error" && (
          <div className="space-y-4">
            <p role="alert" className="text-sm text-red-700 dark:text-red-400">Unable to load documents. Please try again.</p>
            <button type="button" onClick={refreshList} className="rounded-lg border border-zinc-300 px-4 py-2 text-sm font-semibold hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800">Retry document list</button>
          </div>
        )}
        {list.status === "ready" && (list.items.length === 0 ? (
          <p className="text-sm text-zinc-500">No documents have been uploaded yet.</p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="border-b border-zinc-200 text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
              <tr><th scope="col" className="pb-3 pr-4 font-medium">Filename</th><th scope="col" className="pb-3 font-medium">Uploaded (UTC)</th></tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {list.items.map((item) => (
                <tr key={item.id}>
                  <td className="py-3 pr-4 wrap-anywhere font-medium">{item.originalName}</td>
                  <td className="py-3 text-zinc-600 dark:text-zinc-400"><time dateTime={item.createdAt}>{uploadDate.format(new Date(item.createdAt))}</time></td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
      </section>
      <section aria-labelledby="upload-heading" className="min-w-0 rounded-2xl border border-zinc-200 bg-white p-6 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
        <h2 id="upload-heading" className="text-lg font-semibold">Upload a PDF</h2>
        <UploadForm csrfToken={csrfToken} onUploaded={refreshList} onUploadError={handleUploadError} />
      </section>
    </div>
  );
}
