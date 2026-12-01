import type { PipelineStore } from "./pipeline-store";

/** Persist a rejected native turn only while its exact invocation owns the step. */
export function failPipelineAgentTurn(input: {
  store: PipelineStore;
  runId: string;
  stepId: string;
  sessionId: string;
  error: unknown;
}): void {
  const step = input.store.getStep(input.stepId);
  if (input.store.getRun(input.runId)?.status !== "running" || step?.runId !== input.runId
    || step.status !== "running" || step.wingmanSessionId !== input.sessionId) return;
  input.store.completeStep({ id: input.stepId, status: "error", result: null,
    error: `Pipeline agent turn failed: ${input.error instanceof Error ? input.error.message : String(input.error)}` });
}
