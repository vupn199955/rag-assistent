import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "Document admin | RAG Assistant",
};

export default function AdminLayout({ children }: { children: ReactNode }) {
  return (
    <main className="min-h-screen flex-1 bg-zinc-50 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
      <header className="border-b border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-4 px-5 py-5 sm:px-8">
          <span className="text-sm font-semibold">RAG Assistant</span>
          <Link href="/" className="text-sm font-medium text-blue-700 hover:underline dark:text-blue-400">Back to chat</Link>
        </div>
      </header>
      <div className="mx-auto max-w-5xl px-5 py-10 sm:px-8 sm:py-14">{children}</div>
    </main>
  );
}
