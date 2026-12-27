import { z } from "zod";

export const RootCauseCategorySchema = z.enum([
  "test_failure",
  "type_error",
  "lint_error",
  "dependency",
  "config",
  "unknown",
]);

export const DiagnosticReportSchema = z.object({
  root_cause_category: RootCauseCategorySchema,
  summary: z.string().min(10).max(500),
  suspected_files: z.array(z.string()).max(10),
  suggested_fix_steps: z.array(z.string()).min(1).max(5),
  confidence: z.number().min(0).max(1),
});

export type DiagnosticReport = z.infer<typeof DiagnosticReportSchema>;
