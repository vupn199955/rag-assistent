// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdminDocuments from "./admin-documents";

const stored = { id: "old", originalName: "Original archive.pdf", createdAt: "2025-04-03T14:20:00.000Z" };
const receipt = { id: "new", filename: "new.pdf", originalName: "Report.pdf", size: 14, mimetype: "application/pdf" };
const uploaded = { id: receipt.id, originalName: receipt.originalName, createdAt: "2026-05-29T03:10:00.000Z" };

let container: HTMLDivElement;
let root: Root;
const fetch = vi.fn();

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  fetch.mockReset();
  vi.stubGlobal("fetch", fetch);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () => root.render(<AdminDocuments csrfToken="initial-token" />));
}

async function chooseFile(file = new File(["%PDF-1.4\n%%EOF"], receipt.originalName, { type: "application/pdf" })) {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
}

function button(text: string) {
  return [...container.querySelectorAll("button")].find((element) => element.textContent === text)!;
}

async function click(text: string) {
  await act(async () => button(text).click());
}

function requests() {
  return fetch.mock.calls.map(([url]) => new URL(url).pathname);
}

describe("admin document portal", () => {
  it("shows distinct loading and empty states", async () => {
    let finish: (response: Response) => void = () => undefined;
    fetch.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }));
    await render();
    expect(container.textContent).toContain("Loading documents");
    await act(async () => finish(Response.json({ items: [] })));
    expect(container.textContent).toContain("No documents have been uploaded yet");
    expect(container.textContent).not.toContain("Loading documents");
  });

  it("refreshes after receipt and displays the name and date from persisted rows", async () => {
    fetch
      .mockResolvedValueOnce(Response.json({ items: [stored] }))
      .mockResolvedValueOnce(Response.json(receipt, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ items: [uploaded, stored] }));
    await render();
    expect(container.textContent).toContain(stored.originalName);
    expect(container.querySelector("time")?.textContent).toContain("Apr 3, 2025");
    await chooseFile();
    await click("Upload document");
    expect(container.textContent).toContain("Received Report.pdf.");
    expect([...container.querySelectorAll("time")].map((time) => time.dateTime)).toEqual([uploaded.createdAt, stored.createdAt]);
    expect(requests()).toEqual(["/admin/documents", "/upload", "/admin/documents"]);
  });

  it("keeps the receipt through a failed refresh and retries the list without uploading again", async () => {
    fetch
      .mockResolvedValueOnce(Response.json({ items: [] }))
      .mockResolvedValueOnce(Response.json(receipt, { status: 201 }))
      .mockRejectedValueOnce(new TypeError("Offline"))
      .mockResolvedValueOnce(Response.json({ items: [uploaded] }));
    await render();
    await chooseFile();
    await click("Upload document");
    expect(container.textContent).toContain("Received Report.pdf.");
    expect(container.textContent).toContain("Unable to load documents");
    await click("Retry document list");
    expect(container.textContent).toContain("Received Report.pdf.");
    expect(container.querySelector("time")?.dateTime).toBe(uploaded.createdAt);
    expect(requests()).toEqual(["/admin/documents", "/upload", "/admin/documents", "/admin/documents"]);
  });

  it.each([
    [401, "Your admin session has expired"],
    [403, "Access denied"],
  ])("hides protected content when a list retry returns %s", async (status, message) => {
    fetch.mockRejectedValueOnce(new TypeError("Offline")).mockResolvedValueOnce(Response.json({}, { status }));
    await render();
    await click("Retry document list");
    expect(container.textContent).toContain(message);
    expect(container.querySelector('a[href="/admin/login"]')).not.toBeNull();
    expect(container.querySelector("form, table")).toBeNull();
  });

  it("clears previously displayed documents when an upload loses access", async () => {
    fetch
      .mockResolvedValueOnce(Response.json({ items: [stored] }))
      .mockResolvedValueOnce(Response.json({}, { status: 403 }))
      .mockResolvedValueOnce(Response.json({}, { status: 403 }));
    await render();
    expect(container.textContent).toContain(stored.originalName);
    await chooseFile();
    await click("Upload document");
    expect(container.textContent).toContain("Access denied");
    expect(container.textContent).not.toContain(stored.originalName);
    expect(container.querySelector("form, table")).toBeNull();
    expect(requests()).toEqual(["/admin/documents", "/upload", "/admin/session"]);
  });

  it("keeps a valid file available for retry after refreshing a stale CSRF token", async () => {
    fetch
      .mockResolvedValueOnce(Response.json({ items: [] }))
      .mockResolvedValueOnce(Response.json({}, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ csrfToken: "new-token" }))
      .mockResolvedValueOnce(Response.json(receipt, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ items: [uploaded] }));
    await render();
    await chooseFile();
    await click("Upload document");
    expect(container.textContent).toContain("The upload could not be authorized");
    expect(button("Upload document").disabled).toBe(false);
    expect(requests()).toEqual(["/admin/documents", "/upload", "/admin/session"]);
    await click("Upload document");
    expect(new Headers(fetch.mock.calls[3][1].headers).get("X-CSRF-Token")).toBe("new-token");
    expect(container.textContent).toContain("Received Report.pdf.");
  });

  it("shows file validation and upload failures and allows another attempt", async () => {
    fetch
      .mockResolvedValueOnce(Response.json({ items: [] }))
      .mockResolvedValueOnce(Response.json({}, { status: 413 }))
      .mockResolvedValueOnce(Response.json(receipt, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ items: [uploaded] }));
    await render();
    await chooseFile(new File(["invalid"], "Invalid.pdf", { type: "application/pdf" }));
    expect(container.textContent).toContain("valid PDF header");
    expect(button("Upload document").disabled).toBe(true);
    expect(requests()).toEqual(["/admin/documents"]);
    await chooseFile();
    await click("Upload document");
    expect(container.textContent).toContain("file is too large");
    expect(button("Upload document").disabled).toBe(false);
    await chooseFile();
    await click("Upload document");
    expect(container.textContent).toContain("Received Report.pdf.");
  });
});
