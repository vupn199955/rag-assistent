import { renderToReadableStream } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdminPage from "./page";
import AdminLoginPage from "./login/page";

const { getCookie, redirect } = vi.hoisted(() => ({
  getCookie: vi.fn(),
  redirect: vi.fn((location: string) => { throw new Error(location); }),
}));

vi.mock("next/headers", () => ({ cookies: async () => ({ get: getCookie }) }));
vi.mock("next/navigation", () => ({ redirect }));

const fetch = vi.fn();

beforeEach(() => {
  getCookie.mockReset();
  redirect.mockClear();
  fetch.mockReset();
  vi.stubGlobal("fetch", fetch);
  vi.stubEnv("API_BASE_URL", "http://be-node:3001");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function render(element: React.ReactElement) {
  const errors: unknown[] = [];
  const stream = await renderToReadableStream(element, {
    onError: (error) => { errors.push(error); },
  });
  await stream.allReady;
  return { html: await new Response(stream).text(), errors };
}

describe("admin routes", () => {
  it("redirects a signed-out request before rendering protected content", async () => {
    const { html } = await render(<AdminPage />);
    expect(getCookie).toHaveBeenCalledWith("rag_admin_session");
    expect(redirect).toHaveBeenCalledWith("/admin/login");
    expect(fetch).not.toHaveBeenCalled();
    expect(html).not.toContain("Upload a PDF");
  });

  it.each([
    [401, "/admin/login"],
    [403, "/admin/login?error=access-denied"],
  ])("redirects a cookie rejected with HTTP %s", async (status, location) => {
    getCookie.mockReturnValue({ name: "rag_admin_session", value: "signed.session" });
    fetch.mockResolvedValueOnce(Response.json({}, { status }));
    const { html } = await render(<AdminPage />);
    expect(redirect).toHaveBeenCalledWith(location);
    expect(html).not.toContain("Uploaded documents");
    expect(html).not.toContain("Upload a PDF");
  });

  it("waits for server eligibility before rendering the portal", async () => {
    getCookie.mockReturnValue({ name: "rag_admin_session", value: "signed.session" });
    fetch.mockResolvedValueOnce(Response.json({ csrfToken: "csrf" }));
    const { html, errors } = await render(<AdminPage />);
    expect(errors).toEqual([]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("http://be-node:3001/admin/session", expect.objectContaining({ cache: "no-store" }));
    expect(html).toContain("Uploaded documents");
    expect(html).toContain("Upload a PDF");
  });

  it("shows a session retry when NestJS is unavailable", async () => {
    getCookie.mockReturnValue({ value: "signed.session" });
    fetch.mockRejectedValueOnce(new TypeError("Offline"));
    const { html, errors } = await render(<AdminPage />);
    expect(errors).toEqual([]);
    expect(html).toContain("Retry session check");
    expect(html).not.toContain("Upload a PDF");
    expect(redirect).not.toHaveBeenCalled();
  });

  it.each([
    ["access-denied", "Access denied"],
    ["sign-in-failed", "Google sign-in failed"],
  ])("renders the %s callback notice with the Google action", async (error, message) => {
    const { html, errors } = await render(<AdminLoginPage params={Promise.resolve({})} searchParams={Promise.resolve({ error })} />);
    expect(errors).toEqual([]);
    expect(html).toContain(message);
    expect(html).toContain('href="http://localhost:3001/admin/auth/google"');
    expect(html).toContain("Sign in with Google");
    expect(html).not.toContain("Upload a PDF");
  });
});
