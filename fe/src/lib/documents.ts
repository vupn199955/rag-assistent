import { apiFetch, httpRequest, responseError } from "./http-client";

export const MAX_PDF_SIZE = 100_000_000;
export const ADMIN_SESSION_COOKIE = "rag_admin_session";

const adminOptions = { credentials: "include", cache: "no-store", redirect: "error" } as const;

export interface UploadedDocument {
  id: string;
  filename: string;
  originalName: string;
  size: number;
  mimetype: string;
}

export interface AdminDocument {
  id: string;
  originalName: string;
  createdAt: string;
}

export async function getAdminSession(server?: { baseUrl: string; cookie: string }): Promise<{ csrfToken: string }> {
  const options: RequestInit = server
    ? {
        headers: { Cookie: `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(server.cookie)}` },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      }
    : adminOptions;
  const data = await httpRequest("/admin/session", options, server?.baseUrl);
  if (!data || typeof data !== "object" ||
    !("csrfToken" in data) || typeof data.csrfToken !== "string" || !data.csrfToken.trim()) {
    throw new Error("The server returned an unexpected admin session.");
  }
  return { csrfToken: data.csrfToken };
}

function isAdminDocument(value: unknown): value is AdminDocument {
  if (!value || typeof value !== "object" ||
    !("id" in value) || typeof value.id !== "string" ||
    !("originalName" in value) || typeof value.originalName !== "string" ||
    !("createdAt" in value) || typeof value.createdAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+00:00)$/.test(value.createdAt)) {
    return false;
  }
  const date = new Date(value.createdAt);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.createdAt.slice(0, 19);
}

export async function listAdminDocuments(signal?: AbortSignal): Promise<AdminDocument[]> {
  const data = await httpRequest("/admin/documents", { ...adminOptions, signal });
  if (!data || typeof data !== "object" ||
    !("items" in data) || !Array.isArray(data.items) || !data.items.every(isAdminDocument)) {
    throw new Error("The server returned an unexpected document list.");
  }
  return data.items;
}

export async function validatePdf(file: File): Promise<void> {
  if (!file.name.toLowerCase().endsWith(".pdf") || (file.type && file.type !== "application/pdf")) {
    throw new Error("Only PDF files are accepted.");
  }
  if (file.size === 0) throw new Error("The PDF is empty. Choose a nonempty file.");
  if (file.size > MAX_PDF_SIZE) throw new Error("The file is too large. Choose a PDF up to 100 MB.");
  const header = new TextDecoder().decode(await file.slice(0, 5).arrayBuffer());
  if (header !== "%PDF-") throw new Error("This file does not have a valid PDF header.");
}

export async function uploadDocument(file: File, csrfToken: string): Promise<UploadedDocument> {
  await validatePdf(file);
  const form = new FormData();
  form.append("file", file.type ? file : new File([file], file.name, { type: "application/pdf" }));
  const response = await apiFetch("/upload", {
    ...adminOptions,
    method: "POST",
    headers: { "X-CSRF-Token": csrfToken },
    body: form,
  });
  if (!response.ok) throw await responseError(response, "upload");
  const data: unknown = await response.json().catch(() => null);
  if (response.status !== 201 || !data || typeof data !== "object" ||
    !("id" in data) || typeof data.id !== "string" ||
    !("filename" in data) || typeof data.filename !== "string" ||
    !("originalName" in data) || typeof data.originalName !== "string" ||
    !("size" in data) || typeof data.size !== "number" ||
    !("mimetype" in data) || data.mimetype !== "application/pdf") {
    throw new Error("The server returned an unexpected response. Check the document before uploading again.");
  }
  return data as UploadedDocument;
}
