import { httpRequest } from "./http-client";

export const MAX_PDF_SIZE = 100_000_000;

export interface UploadedDocument {
  id: string;
  filename: string;
  originalName: string;
  size: number;
  mimetype: string;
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

export async function uploadDocument(file: File): Promise<UploadedDocument> {
  await validatePdf(file);
  const form = new FormData();
  form.append("file", file.type ? file : new File([file], file.name, { type: "application/pdf" }));
  const data = await httpRequest("/upload", { method: "POST", body: form }, "upload");
  if (!data || typeof data !== "object" ||
    !("id" in data) || typeof data.id !== "string" ||
    !("filename" in data) || typeof data.filename !== "string" ||
    !("originalName" in data) || typeof data.originalName !== "string" ||
    !("size" in data) || typeof data.size !== "number" ||
    !("mimetype" in data) || data.mimetype !== "application/pdf") {
    throw new Error("The server returned an unexpected response. Check the document before uploading again.");
  }
  return data as UploadedDocument;
}
