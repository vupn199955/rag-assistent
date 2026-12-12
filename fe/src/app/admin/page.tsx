import { Suspense } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import AdminDocuments from "@/components/admin-documents";
import { ADMIN_SESSION_COOKIE, getAdminSession } from "@/lib/documents";
import { ApiError } from "@/lib/http-client";

async function ProtectedDocuments() {
  const cookie = (await cookies()).get(ADMIN_SESSION_COOKIE)?.value;
  if (!cookie) redirect("/admin/login");

  let session;
  try {
    session = await getAdminSession({
      baseUrl: process.env.API_BASE_URL || "http://localhost:3001",
      cookie,
    });
  } catch (cause) {
    if (cause instanceof ApiError) {
      if (cause.status === 401) redirect("/admin/login");
      if (cause.status === 403) redirect("/admin/login?error=access-denied");
    }
    return (
      <section className="space-y-4">
        <p role="alert" className="text-sm text-red-700 dark:text-red-400">Unable to check your admin session. Please try again.</p>
        <form action="/admin">
          <button type="submit" className="rounded-lg border border-zinc-300 px-4 py-2 text-sm font-semibold hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800">Retry session check</button>
        </form>
      </section>
    );
  }
  return <AdminDocuments csrfToken={session.csrfToken} />;
}

export default function AdminPage() {
  return (
    <>
      <h1 className="mb-7 text-3xl font-semibold tracking-tight">Document admin</h1>
      <Suspense fallback={<p role="status" className="text-sm text-zinc-500">Checking admin access…</p>}>
        <ProtectedDocuments />
      </Suspense>
    </>
  );
}
