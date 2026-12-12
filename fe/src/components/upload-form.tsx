"use client";

import { useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { uploadDocument, validatePdf, type UploadedDocument } from "@/lib/documents";

interface UploadFormProps {
  csrfToken: string;
  onUploaded: (document: UploadedDocument) => void;
  onUploadError: (cause: unknown) => Promise<string>;
}

export default function UploadForm({ csrfToken, onUploaded, onUploadError }: UploadFormProps) {
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const locked = useRef(false);
  const selection = useRef(0);

  async function selectFile(event: ChangeEvent<HTMLInputElement>) {
    const version = ++selection.current;
    const selected = event.target.files?.[0];
    setFile(null);
    setError("");
    if (!selected) return;
    try {
      await validatePdf(selected);
      if (version === selection.current) setFile(selected);
    } catch (cause) {
      if (version === selection.current) {
        setError(cause instanceof Error ? cause.message : "Unable to read this file. Please select it again.");
        if (input.current) input.current.value = "";
      }
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    setSuccess("");
    try {
      const document = await uploadDocument(file, csrfToken);
      setSuccess(`Received ${document.originalName}.`);
      setFile(null);
      if (input.current) input.current.value = "";
      onUploaded(document);
    } catch (cause) {
      setError(await onUploadError(cause));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} aria-busy={busy} className="mt-8 space-y-6">
      <div className="rounded-2xl border border-dashed border-zinc-300 bg-zinc-50 p-6 dark:border-zinc-700 dark:bg-zinc-900">
        <label htmlFor="document" className="block text-sm font-medium">Choose a document</label>
        <p id="file-help" className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">PDF only · Up to 100 MB · One file at a time</p>
        <input ref={input} id="document" name="file" type="file" accept=".pdf,application/pdf"
          disabled={busy} onChange={selectFile} aria-describedby="file-help file-error" aria-invalid={!!error}
          className="mt-5 block w-full min-w-0 text-sm text-zinc-600 file:mr-4 file:rounded-lg file:border-0 file:bg-zinc-200 file:px-4 file:py-2.5 file:font-medium file:text-zinc-900 hover:file:bg-zinc-300 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-blue-600 disabled:opacity-50 dark:text-zinc-300 dark:file:bg-zinc-800 dark:file:text-zinc-100" />
        {file && <p className="mt-4 break-all text-sm">{file.name} <span className="text-zinc-500 dark:text-zinc-400">({new Intl.NumberFormat("en", { maximumFractionDigits: 2 }).format(file.size / 1_000_000)} MB)</span></p>}
      </div>
      <p id="file-error" role="alert" className="empty:hidden text-sm text-red-700 dark:text-red-400">{error}</p>
      <p role="status" className="empty:hidden break-words text-sm text-emerald-700 dark:text-emerald-400">{success}</p>
      <button type="submit" disabled={!file || busy}
        className="w-full rounded-xl bg-blue-600 px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-blue-600 disabled:cursor-not-allowed disabled:opacity-50">
        {busy ? "Uploading…" : "Upload document"}
      </button>
      <p className="text-center text-xs text-zinc-500 dark:text-zinc-400">Uploading saves your document. Processing continues separately.</p>
    </form>
  );
}
