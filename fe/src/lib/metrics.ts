import { collectDefaultMetrics, Registry } from "@prometheus-io/client";

// Next development reloads modules; keep one registry per Node process.
const globals = globalThis as typeof globalThis & {
  ragMetricsRegistry?: Registry;
};
export const registry = (globals.ragMetricsRegistry ??= new Registry());
if (!registry.getSingleMetric("process_cpu_user_seconds_total")) {
  collectDefaultMetrics({ register: registry });
}
