import { Suspense } from "react";
import { publicApiUrl } from "@/lib/http-client";

async function SignInError({ searchParams }: Pick<PageProps<"/admin/login">, "searchParams">) {
  const { error } = await searchParams;
  if (error === "access-denied") {
    return <p role="alert" className="text-sm text-red-700 dark:text-red-400">Access denied. Sign in with a Google account that has admin access.</p>;
  }
  if (error === "sign-in-failed") {
    return <p role="alert" className="text-sm text-red-700 dark:text-red-400">Google sign-in failed. Please try again.</p>;
  }
  return null;
}

export default function AdminLoginPage({ searchParams }: PageProps<"/admin/login">) {
  return (
    <section className="mx-auto max-w-md space-y-5 rounded-2xl border border-zinc-200 bg-white p-7 shadow-sm dark:border-zinc-800 dark:bg-zinc-900 sm:p-9">
      <h1 className="text-2xl font-semibold tracking-tight">Admin sign-in</h1>
      <p className="text-sm text-zinc-600 dark:text-zinc-400">Sign in to view and upload documents.</p>
      <Suspense fallback={null}>
        <SignInError searchParams={searchParams} />
      </Suspense>
      <a href={publicApiUrl("/admin/auth/google")} className="flex w-full justify-center rounded-xl bg-blue-600 px-5 py-3 text-sm font-semibold text-white hover:bg-blue-700">
        Sign in with Google
      </a>
    </section>
  );
}
