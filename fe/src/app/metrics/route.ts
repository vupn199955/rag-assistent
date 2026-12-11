import { connection } from "next/server";
import { registry } from "@/lib/metrics";

export async function GET() {
  // Opt out of prerendering with Cache Components enabled.
  await connection();
  return new Response(await registry.metrics(), {
    headers: {
      "Content-Type": registry.contentType,
      "Cache-Control": "no-store",
    },
  });
}
