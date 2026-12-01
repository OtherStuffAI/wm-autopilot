import { isNativeCompletedTurnFunction, scopedInterviewTurnFunctionName } from "./scoped-interview-registration.ts";
import { conversationDeletionFunctionName, executeConversationDeletionFunction } from "./conversation-deletion-function.ts";
import type { PipelineSecretAuthority } from "../secrets/secret-authority";
import { executeSecretPipelineFunction, secretPipelineFunctions } from "../secrets/secret-runtime";
import { blockMissingPipelineHistory } from "./pipeline-history-resume";
import { executeCompletedTurnFunction } from "./completed-turn-function.ts";
import { resolveActivityWebhook, type ActivityWebhookSpec } from "./activity-webhook-contract.ts";
import { bindActivityWebhook } from "./activity-webhook-binding.ts";
import { retainAgentFinalResponse } from "./agent-final-response.ts";
import { buildAgentPrompt } from "./agent-invocation-prompt";
import { runClassifierStep } from "./classifier-executor";
import { prepareClassifierInput } from "./classifier-input";
import { pipelineFunctionHashes, assertPipelineFunctionPins } from "./pipeline-function-pins";
import { pipelineAuthorityInput, assertPipelineReplyContext, assertPipelineAncestorsRunning } from "./pipeline-run-authority";
import { executeChildPipeline, validateChildPipelineSteps } from "./child-pipeline";
import type { AgentType } from "../config";
import type { SessionSnapshot } from "../agents/process-manager";
import { deliverSessionAgentMessage } from "../server/session-agent-message";
import { failPipelineAgentTurn } from "./agent-turn-failure";
import type { SessionApiContext } from "../server/session-api-routes";
import { waitForSessionPromptReadiness } from "../server/session-readiness";
import {
  assignOutput,
  assertObject,
  selectInput,
  shouldRunStep,
  resolvePath,
  type DeclarativeStep,
  type FunctionRegistry,
} from "./declarative";
import { runParallelStep } from "./parallel-runner";
import type { PipelineDefinitionRecord } from "./pipeline-loader";
import { buildPipelineStepMetadata } from "./pipeline-step-metadata";
import { buildShadowDecisionsError, runOpenRouterDecisions } from "./openrouter-decisions";
import { resolveClassifierOpenRouterApiKey, classifierOpenRouterSecrets } from "./classifier-openrouter-credentials";
import { finalizePipelineAgentSession, finalizeRecoveredPipelineAgentSession } from "./agent-session-finalization";
import { type JsonObject, PipelineStore, type PipelineStatus, type PipelineStepRecord, type StepKind } from "./pipeline-store";

const CALLBACK_POLL_MS = 1000;
const CALLBACK_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_PIPELINE_EXECUTED_STEPS = 2000;
const DEFAULT_AGENT_INPUT_MAX_BYTES = 250_000;
const DEFAULT_AGENT_STEP_MAX_ATTEMPTS = 3;
const DEFAULT_CLASSIFIER_MODEL = "openai/gpt-oss-120b:nitro";
const DEFAULT_CLASSIFIER_TIMEOUT_MS = 8_000;
const DEFAULT_CLASSIFIER_ATTEMPTS = 3;
const activeRunExecutions = new Set<string>();

export interface PipelineRunnerInput {
  secretAuthority?: PipelineSecretAuthority;
  resolveChildDefinition?: (target: string, version: string | number | undefined, ownerAlias: string | null) => Promise<PipelineDefinitionRecord>;
  store: PipelineStore;
  sessionApiContext: SessionApiContext;
  definition: PipelineDefinitionRecord;
  registry: FunctionRegistry;
  input: JsonObject;
  ownerNpub: string | null;
  ownerAlias: string | null;
  callbackOrigin: string;
  defaultAgent?: string;
  initiatingAgentProfileId?: string | null;
  initiatingAgentNpub?: string | null;
  onRunCreated?: (run: ReturnType<PipelineStore["createRun"]>) => void;
  onRunCompleted?: (run: ReturnType<PipelineStore["completeRun"]>) => void;
}

interface PipelineAgentProfileBinding {
  agentProfileId: string;
  agentChatBotNpub: string;
}

export class PipelineHalt extends Error {
  constructor(
    readonly status: PipelineStatus,
    readonly result: JsonObject,
    message: string,
  ) {
    super(message);
  }
}

class PipelineCallbackTimeout extends Error {
  constructor(timeoutMs: number) {
    super(`Timed out waiting for pipeline agent callback after ${Math.round(timeoutMs / 1000)}s`);
  }
}

class PipelineCancelled extends Error {
  constructor(readonly runId: string) {
    super("Pipeline run cancelled");
  }
}

export async function runDeclarativePipeline(input: PipelineRunnerInput) {
  const run = createPipelineRun(input);
  return await executeDeclarativePipeline(input, run.id);
}

export function startDeclarativePipeline(input: PipelineRunnerInput) {
  const run = createPipelineRun(input);
  void executeDeclarativePipeline(input, run.id);
  return run;
}

export async function resumeDeclarativePipeline(input: PipelineRunnerInput, runId: string) {
  const run = input.store.getRun(runId);
  if (!run || run.status !== "running") return run;
  return await executeDeclarativePipeline(input, runId);
}

export async function resumeErroredDeclarativePipeline(input: PipelineRunnerInput, runId: string) {
  assertPipelineAncestorsRunning(input.store, runId);
  const run = input.store.reopenErroredRun(runId);
  if (!run || run.status !== "running") return run;
  return await executeDeclarativePipeline(input, runId);
}

function createPipelineRun(input: PipelineRunnerInput) {
  const { store, definition } = input;
  for (const secret of classifierOpenRouterSecrets(input)) store.evidence.registerSecret(secret);
  validateChildPipelineSteps(definition.spec);
  return store.composition.transaction(() => {
    const run = store.createRun({
      definitionId: definition.id,
      definitionPath: definition.path,
      name: definition.spec.name,
      ownerNpub: input.ownerNpub,
      ownerAlias: input.ownerAlias,
      scope: definition.scope,
      input: input.input,
    });
    store.composition.pin(run.id, definition, { secretAuthority: input.secretAuthority, initiatingAgentProfileId: input.initiatingAgentProfileId ?? null, initiatingAgentNpub: input.initiatingAgentNpub ?? null, functionHashes: pipelineFunctionHashes(definition, input.registry) });
    input.onRunCreated?.(run);
    return run;
  });
}

async function executeDeclarativePipeline(input: PipelineRunnerInput, runId: string) {
  if (activeRunExecutions.has(runId)) {
    return input.store.getRun(runId)!;
  }
  activeRunExecutions.add(runId);
  const snapshot = input.store.composition.snapshot(runId);
  const saved = input.store.getRun(runId)!;
  if (!snapshot) {
    activeRunExecutions.delete(runId);
    return blockMissingPipelineHistory(input.store, saved);
  }
  input = { ...input, ...(snapshot?.context ?? {}), definition: snapshot.definition,
    ownerNpub: saved.ownerNpub, ownerAlias: saved.ownerAlias };
  const { store, definition } = input;
  for (const secret of classifierOpenRouterSecrets(input)) store.evidence.registerSecret(secret);
  const persisted = store.getRun(runId);
  let current = persisted?.current ?? input.input;
  let cursor = persisted?.cursorIndex ?? 0;
  let stepIndex = nextStoredStepIndex(store, runId);
  let executedSteps = 0;
  const topLevelSteps = definition.spec.steps;
  const stepTargetIndex = buildStepTargetIndex(topLevelSteps);

  try {
    assertPipelineAncestorsRunning(store, runId);
    assertPipelineFunctionPins(snapshot?.context.functionHashes, input.registry);
    while (cursor < topLevelSteps.length) {
      assertPipelineAncestorsRunning(store, runId);
      throwIfRunCancelled(store, runId);
      executedSteps += 1;
      if (executedSteps > MAX_PIPELINE_EXECUTED_STEPS) {
        throw new Error("Pipeline exceeded the maximum step execution limit");
      }
      const step = topLevelSteps[cursor]!;
      const outcome = await executePipelineStep({
        ...input,
        runId,
        step,
        current,
        nextStepIndex: () => stepIndex++,
        targetIndex: stepTargetIndex,
      });
      throwIfRunCancelled(store, runId);
      current = outcome.current;
      cursor = typeof outcome.jumpTo === "number" ? outcome.jumpTo : cursor + 1;
      store.updateRunProgress(runId, current, cursor);
    }

    assertPipelineAncestorsRunning(store, runId);
    const completed = store.completeRun(runId, "ok", current);
    input.onRunCompleted?.(completed);
    return completed;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof PipelineHalt) {
      const completed = store.completeRun(runId, error.status, error.result, error.message);
      input.onRunCompleted?.(completed);
      return completed;
    }
    if (error instanceof PipelineCancelled || store.getRun(runId)?.status === "cancelled") {
      const cancelled = store.getRun(runId)!;
      input.onRunCompleted?.(cancelled);
      return cancelled;
    }
    completeActiveStepOnError(store, runId, current, message);
    store.setRunActiveStep(runId, null);
    const completed = store.completeRun(runId, "error", current, message);
    input.onRunCompleted?.(completed);
    return completed;
  } finally {
    activeRunExecutions.delete(runId);
  }
}

function throwIfRunCancelled(store: PipelineStore, runId: string): void {
  const run = store.getRun(runId);
  if (run?.status === "cancelled") {
    throw new PipelineCancelled(runId);
  }
}

function completeActiveStepOnError(
  store: PipelineStore,
  runId: string,
  current: JsonObject,
  message: string,
): void {
  const activeStepId = store.getRun(runId)?.activeStepId;
  if (!activeStepId) return;
  const activeStep = store.getStep(activeStepId);
  if (!activeStep || activeStep.status !== "running") return;
  store.completeStep({
    id: activeStep.id,
    status: "error",
    result: current,
    error: message,
  });
}

async function executePipelineStep(input: PipelineRunnerInput & {
  runId: string;
  step: DeclarativeStep;
  current: JsonObject;
  nextStepIndex: () => number;
  targetIndex?: Map<string, number>;
  namePrefix?: string;
  parentStepId?: string;
  logicalPrefix?: string;
  trackActive?: boolean;
}): Promise<{ current: JsonObject; jumpTo?: number }> {
  const { store, registry, step } = input;
  assertPipelineAncestorsRunning(store, input.runId);
  throwIfRunCancelled(store, input.runId);
  const stepName = input.namePrefix ? `${input.namePrefix} / ${step.name}` : step.name;
  if (!shouldRunStep(input.current, step.when)) {
    const skipped = store.createStep({
      runId: input.runId,
      stepIndex: input.nextStepIndex(),
      name: stepName,
      kind: step.type,
      status: "skipped",
      input: input.current,
      parentStepId: input.parentStepId ?? null,
      logicalKey: `${input.logicalPrefix ?? ""}${step.id ?? step.name}`,
      metadata: buildPipelineStepMetadata(step),
    });
    store.completeStep({ id: skipped.id, status: "skipped", result: input.current });
    return { current: input.current };
  }

  if (step.type === "pipeline") {
    return executeChildPipeline({ ...input, step }, { start: startDeclarativePipeline, resume: resumeDeclarativePipeline });
  }

  if (step.type === "code") {
    const selected = selectInput(input.current, step.input);
    const activeStep = getActiveStep(store, input.runId, stepName, "code");
    if (activeStep?.status === "ok") {
      const raw = activeStep.output ?? activeStep.result ?? {};
      const current = activeStep.output ? assignOutput(input.current, raw, step.assign) : raw;
      return { current };
    }
    const stepRecord = activeStep ?? store.createStep({
      runId: input.runId,
      stepIndex: input.nextStepIndex(),
      name: stepName,
      kind: "code",
      input: selected,
      parentStepId: input.parentStepId ?? null,
      logicalKey: `${input.logicalPrefix ?? ""}${step.id ?? step.name}`,
      metadata: buildPipelineStepMetadata(step),
    });
    setActiveStep(input, stepRecord.id);
    const fn = secretPipelineFunctions[step.function] ?? registry[step.function];
    if (!fn && !isNativeCompletedTurnFunction(step.function)) {
      throw new Error(`Unknown pipeline function: ${step.function}`);
    }
    if (step.function === "flightdeck.returnToThread") assertPipelineReplyContext(store, input.runId, selected);
    const request = step.function === "flightdeck.returnToThread" ? { ...selected, pipelineRunId: input.runId,
      idempotencyKey: `pipeline:${input.runId}:thread-reply:${stepName}` } : selected;
    store.evidence.capture({ runId: input.runId, stepId: stepRecord.id, kind: "executor_request",
      scope: "code_function_arguments", value: { function: step.function, arguments: request } });
    const result = step.function === conversationDeletionFunctionName
      ? await executeConversationDeletionFunction({store,sessionApiContext:input.sessionApiContext,ownerNpub:input.ownerNpub,request})
      : isNativeCompletedTurnFunction(step.function)
      ? await executeCompletedTurnFunction({ store, sessionApiContext: input.sessionApiContext, runId: input.runId,
        stepId: stepRecord.id, ownerNpub: input.ownerNpub, request, activityWebhook: step.activityWebhook,
        trustedExecutionProfile: step.function === scopedInterviewTurnFunctionName ? "scoped-interview" : undefined })
      : secretPipelineFunctions[step.function]
      ? await executeSecretPipelineFunction(step.function, request, store, input.runId)
      : await fn!(request);
    if (step.function === "flightdeck.returnToThread" || step.function === "flightdeck.sendDirectMessage") {
      store.evidence.capture({ runId: input.runId, stepId: stepRecord.id, kind: "side_effect_confirmation",
        scope: "delivery_adapter_confirmation", value: result });
    }
    assertPipelineAncestorsRunning(store, input.runId);
    throwIfRunCancelled(store, input.runId);
    assertObject(result, `step ${stepName} result`);
    const current = assignOutput(input.current, result, step.assign);
    if (isNativeCompletedTurnFunction(step.function) && result.status !== "completed") {
      const message = typeof result.error === "string" ? result.error : "Completed native turn is pending or blocked; inspect receipt before recovery";
      store.completeStep({ id: stepRecord.id, status: "error", result: current, output: result, error: message });
      throw new PipelineHalt("error", current, message);
    }
    store.completeStep({ id: stepRecord.id, status: "ok", result: current, output: result });
    return { current };
  }

  if (step.type === "block") {
    const selected = selectInput(input.current, step.input);
    const blockInput = {
      ...(step.config ?? {}),
      ...selected,
    };
    const activeStep = getActiveStep(store, input.runId, stepName, "block");
    if (activeStep?.status === "ok") {
      if (!activeStep.result) throw new Error(`Completed historical block state is unavailable: ${stepName}`);
      return { current: activeStep.result };
    }
    const key = `${input.logicalPrefix ?? ""}${step.id ?? step.name}`;
    const expansion = store.composition.snapshot(input.runId)?.context.blockExpansions?.[key];
    if (!expansion) throw new Error(`Historical block expansion was not captured: ${key}. Operator review is required before new execution.`);
    const stepRecord = activeStep ?? store.createStep({
      runId: input.runId,
      stepIndex: input.nextStepIndex(),
      name: stepName,
      kind: "block",
      input: blockInput,
      parentStepId: input.parentStepId ?? null,
      logicalKey: `${input.logicalPrefix ?? ""}${step.id ?? step.name}`,
      metadata: buildPipelineStepMetadata(step),
    });
    setActiveStep(input, stepRecord.id);
    let current = assignOutput(input.current, blockInput, expansion.inputPath);
    for (const child of expansion.steps) {
      const childOutcome = await executePipelineStep({
        ...input,
        step: child,
        parentStepId: stepRecord.id,
        logicalPrefix: `${input.logicalPrefix ?? ""}${step.id ?? step.name}/`,
        current,
        trackActive: false,
      });
      current = childOutcome.current;
      throwIfRunCancelled(store, input.runId);
    }
    store.completeStep({ id: stepRecord.id, status: "ok", result: current, output: current });
    return { current };
  }

  if (step.type === "loop") {
    const selected = selectInput(input.current, step.input);
    const activeStep = getActiveStep(store, input.runId, stepName, "loop");
    if (activeStep?.status === "ok") {
      const current = activeStep.result ?? input.current;
      if (!Array.isArray(step.steps)) {
        const counterPath = step.counter ?? `$.loop.${step.name.replace(/[^a-zA-Z0-9_]+/g, "_")}`;
        const counter = resolvePath(current, counterPath);
        if (counter && typeof counter === "object" && !Array.isArray(counter) && (counter as Record<string, unknown>).done !== true) {
          if (!step.target) throw new Error(`Loop step ${stepName} requires target`);
          const jumpTo = input.targetIndex?.get(step.target);
          if (typeof jumpTo !== "number") {
            throw new Error(`Loop step ${stepName} target not found: ${step.target}`);
          }
          return { current, jumpTo };
        }
      }
      return { current };
    }
    const stepRecord = activeStep ?? store.createStep({
      runId: input.runId,
      stepIndex: input.nextStepIndex(),
      name: stepName,
      kind: "loop",
      input: selected,
      parentStepId: input.parentStepId ?? null,
      logicalKey: `${input.logicalPrefix ?? ""}${step.id ?? step.name}`,
      metadata: buildPipelineStepMetadata(step),
    });
    setActiveStep(input, stepRecord.id);
    if (Array.isArray(step.steps)) {
      const iterations = resolveIterationCount(input.current, step.iterations ?? 1);
      let current = input.current;
      const counterPath = step.counter ?? `$.loop.${step.name.replace(/[^a-zA-Z0-9_]+/g, "_")}`;
      for (let iteration = 1; iteration <= iterations; iteration += 1) {
        current = assignOutput(current, { iteration, index: iteration - 1, total: iterations }, counterPath);
        for (const child of step.steps) {
          const childOutcome = await executePipelineStep({
            ...input,
            step: child,
            parentStepId: stepRecord.id,
            logicalPrefix: `${input.logicalPrefix ?? ""}${step.id ?? step.name}/`,
            current,
            namePrefix: `${stepName} #${iteration}`,
            trackActive: false,
          });
          current = childOutcome.current;
          throwIfRunCancelled(store, input.runId);
        }
      }
      const result = { iterations, current };
      const next = step.assign ? assignOutput(current, result, step.assign) : current;
      store.completeStep({ id: stepRecord.id, status: "ok", result: next, output: result });
      return { current: next };
    }

    const iterations = resolveIterationCount(input.current, step.iterations ?? 1);
    const counterPath = step.counter ?? `$.loop.${step.name.replace(/[^a-zA-Z0-9_]+/g, "_")}`;
    const historyPath = step.history;
    const historyItems = historyPath ? getHistoryItems(input.current, historyPath) : [];
    const completed = historyItems.length + 1;
    const captured = captureLoopValues(input.current, step.capture);
    let next = input.current;
    if (historyPath) {
      next = assignOutput(next, { items: [...historyItems, { iteration: completed, ...captured }] }, historyPath);
    }
    next = assignOutput(next, {
      iteration: Math.min(completed + 1, iterations),
      index: Math.min(completed, iterations - 1),
      completed,
      total: iterations,
      done: completed >= iterations,
    }, counterPath);

    let jumpTo: number | undefined;
    if (completed < iterations) {
      if (!step.target) throw new Error(`Loop step ${stepName} requires target`);
      jumpTo = input.targetIndex?.get(step.target);
      if (typeof jumpTo !== "number") {
        throw new Error(`Loop step ${stepName} target not found: ${step.target}`);
      }
    }
    store.completeStep({ id: stepRecord.id, status: "ok", result: next, output: captured });
    return { current: next, jumpTo };
  }

  if (step.type === "parallel") {
    const selected = selectInput(input.current, step.input);
    const activeStep = getActiveStep(store, input.runId, stepName, "parallel");
    if (activeStep?.status === "ok") {
      return { current: activeStep.result ?? input.current };
    }
    const stepRecord = activeStep ?? store.createStep({
      runId: input.runId,
      stepIndex: input.nextStepIndex(),
      name: stepName,
      kind: "parallel",
      input: selected,
      parentStepId: input.parentStepId ?? null,
      logicalKey: `${input.logicalPrefix ?? ""}${step.id ?? step.name}`,
      metadata: buildPipelineStepMetadata(step),
    });
    setActiveStep(input, stepRecord.id);
    const aggregate = await runParallelStep({
      ...input,
      parentStep: step,
      parentStepId: stepRecord.id,
      parentStepName: stepName,
      shouldRelaunchAgentChild: (child) => !child.wingmanSessionId || !input.sessionApiContext.manager.getSession(child.wingmanSessionId),
      runAgentChild: async ({ childStep, childRecord, selectedInput }) => {
        const token = childRecord.callbackToken ?? crypto.randomUUID();
        if (!childRecord.callbackToken) {
          input.store.setStepCallbackToken(childRecord.id, token);
        }
        try {
          const result = await runOrResumeAgentStep({
            ...input,
            stepName: childRecord.name,
            stepId: childRecord.id,
            selectedInput,
            prompt: childStep.prompt,
            activityWebhook: childStep.activityWebhook,
            callbackToken: token,
            agent: resolveStringTemplate(input.current, childStep.agent),
            model: resolveStringTemplate(input.current, childStep.model) ?? resolvePipelineAgentModel(pipelineAuthorityInput(input.store, input.runId)),
            directory: resolveStringTemplate(input.current, childStep.directory),
            callbackTimeoutMs: resolveDurationMs(input.current, childStep.timeoutMs, CALLBACK_TIMEOUT_MS),
          });
          input.store.completeStep({
            id: childRecord.id,
            status: "ok",
            result,
            output: result,
            wingmanSessionId: input.store.getStep(childRecord.id)?.wingmanSessionId ?? null,
          });
        } catch (error) {
          if (error instanceof PipelineHalt) {
            input.store.completeStep({
              id: childRecord.id,
              status: "needs_input",
              result: error.result,
              output: error.result,
              error: error.message,
            });
            return;
          }
          throw error;
        }
      },
      runClassifierChild: async ({ childStep, childRecord, selectedInput }) => {
        const requestedModel = resolveStringTemplate(input.current, childStep.model) ?? DEFAULT_CLASSIFIER_MODEL;
        let result: JsonObject;
        try {
          const prepared = await prepareClassifierInput(selectedInput, childStep.inputFunction, registry);
          const requestAttemptBase = store.evidence.nextExecutorAttempt(childRecord.id) - 1;
          const classifierInput = {
            selectedInput: prepared,
            prompt: childStep.prompt,
            provider: childStep.provider ?? "openrouter" as const,
            model: requestedModel,
            timeoutMs: resolveDurationMs(childStep.inputFunction ? prepared : input.current, childStep.timeoutMs, DEFAULT_CLASSIFIER_TIMEOUT_MS),
            attempts: resolveClassifierAttempts(input.current, childStep.retries),
            apiKey: store.evidence.registerSecret(resolveClassifierOpenRouterApiKey(input)),
            captureRequest: (value: JsonObject, attempt: number) => store.evidence.capture({
              runId: input.runId, stepId: childRecord.id, kind: "executor_request", scope: "assembled_model_request",
              value, attempt: requestAttemptBase + attempt }),
          };
          result = childStep.mode === "decisions"
            ? await runOpenRouterDecisions({
              state: prepared,
              instructionContext: childStep.prompt,
              model: classifierInput.model,
              questions: childStep.questions ?? {},
              timeoutMs: classifierInput.timeoutMs,
              attempts: classifierInput.attempts,
              apiKey: classifierInput.apiKey,
              captureRequest: classifierInput.captureRequest,
            })
            : await runClassifierStep({
              ...classifierInput,
              temperature: childStep.temperature,
              maxTokens: childStep.maxTokens,
            });
        } catch (error) {
          if (childStep.failurePolicy !== "record_error") throw error;
          result = buildShadowDecisionsError(error, requestedModel);
        }
        input.store.completeStep({ id: childRecord.id, status: "ok", result, output: result });
      },
    });
    throwIfRunCancelled(store, input.runId);
    const current = assignOutput(input.current, aggregate, step.assign);
    store.completeStep({ id: stepRecord.id, status: "ok", result: current, output: aggregate });
    return { current };
  }

  if (step.type === "classifier") {
    const resolvedInput = selectInput(input.current, step.input);
    const selected = await prepareClassifierInput(resolvedInput, step.inputFunction, registry);
    const activeStep = getActiveStep(store, input.runId, stepName, "classifier");
    if (activeStep?.status === "ok") {
      const raw = activeStep.output ?? activeStep.result ?? {};
      const current = assignOutput(input.current, raw, step.assign);
      return { current };
    }
    if (activeStep?.status === "error") {
      throw new Error(activeStep.error ?? "Classifier step failed");
    }
    const stepRecord = activeStep ?? store.createStep({
      runId: input.runId,
      stepIndex: input.nextStepIndex(),
      name: stepName,
      kind: "classifier",
      input: resolvedInput,
      parentStepId: input.parentStepId ?? null,
      logicalKey: `${input.logicalPrefix ?? ""}${step.id ?? step.name}`,
      metadata: buildPipelineStepMetadata(step),
    });
    setActiveStep(input, stepRecord.id);
    let result: JsonObject;
    try {
      const requestAttemptBase = store.evidence.nextExecutorAttempt(stepRecord.id) - 1;
      const classifierInput = {
        selectedInput: selected,
        prompt: step.prompt,
        provider: step.provider ?? "openrouter" as const,
        model: resolveStringTemplate(input.current, step.model) ?? DEFAULT_CLASSIFIER_MODEL,
        timeoutMs: resolveDurationMs(step.inputFunction ? selected : input.current, step.timeoutMs, DEFAULT_CLASSIFIER_TIMEOUT_MS),
        attempts: resolveClassifierAttempts(input.current, step.retries),
        apiKey: store.evidence.registerSecret(resolveClassifierOpenRouterApiKey(input)),
        captureRequest: (value: JsonObject, attempt: number) => store.evidence.capture({
          runId: input.runId, stepId: stepRecord.id, kind: "executor_request", scope: "assembled_model_request",
          value, attempt: requestAttemptBase + attempt }),
      };
      result = step.mode === "decisions"
        ? await runOpenRouterDecisions({
          state: selected,
          instructionContext: step.prompt,
          model: classifierInput.model,
          questions: step.questions ?? {},
          timeoutMs: classifierInput.timeoutMs,
          attempts: classifierInput.attempts,
          apiKey: classifierInput.apiKey,
          captureRequest: classifierInput.captureRequest,
        })
        : await runClassifierStep({
          ...classifierInput,
          temperature: step.temperature,
          maxTokens: step.maxTokens,
        });
      throwIfRunCancelled(store, input.runId);
    } catch (error) {
      if (step.failurePolicy === "record_error") {
        result = buildShadowDecisionsError(error, step.model ?? DEFAULT_CLASSIFIER_MODEL);
        const current = assignOutput(input.current, result, step.assign);
        store.completeStep({ id: stepRecord.id, status: "ok", result: current, output: result });
        return { current };
      }
      const latest = store.getStep(stepRecord.id);
      if (latest?.status === "running") {
        store.completeStep({
          id: stepRecord.id,
          status: "error",
          result: null,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
    const current = assignOutput(input.current, result, step.assign);
    store.completeStep({ id: stepRecord.id, status: "ok", result: current, output: result });
    return { current };
  }

  const selected = selectInput(input.current, step.input);
  const activeStep = getActiveStep(store, input.runId, stepName, "agent");
  if (activeStep?.status === "ok") {
    await finalizeRecoveredPipelineAgentSession({ ctx: input.sessionApiContext, store, runId: input.runId, step: activeStep });
    const stored = activeStep.output ?? activeStep.result ?? {};
    const raw = activeStep.wingmanSessionId ? retainAgentFinalResponse(input.sessionApiContext, activeStep.wingmanSessionId, stored, { store, runId: input.runId, stepId: activeStep.id }) : stored;
    const current = assignOutput(input.current, raw, step.assign);
    store.completeStep({
      id: activeStep.id,
      status: "ok",
      result: current,
      output: raw,
      wingmanSessionId: activeStep.wingmanSessionId,
    });
    return { current };
  }
  if (activeStep?.status === "error") {
    throw new Error(activeStep.error ?? "Agent step failed");
  }
  if (activeStep?.status === "needs_input") {
    throw new PipelineHalt("needs_input", activeStep.output ?? activeStep.result ?? {}, "Agent step needs input");
  }
  const token = activeStep?.callbackToken ?? crypto.randomUUID();
  const stepRecord = activeStep ?? store.createStep({
    runId: input.runId,
    stepIndex: input.nextStepIndex(),
    name: stepName,
    kind: "agent",
    parentStepId: input.parentStepId ?? null,
    logicalKey: `${input.logicalPrefix ?? ""}${step.id ?? step.name}`,
    input: selected,
    callbackToken: token,
    metadata: buildPipelineStepMetadata(step),
  });
  if (!stepRecord.callbackToken) {
    store.setStepCallbackToken(stepRecord.id, token);
  }
  setActiveStep(input, stepRecord.id);
  let result: JsonObject;
  try {
    result = await runOrResumeAgentStep({
      ...input,
      stepName,
      stepId: stepRecord.id,
      selectedInput: selected,
      prompt: step.prompt,
      activityWebhook: step.activityWebhook,
      callbackToken: token,
      agent: resolveStringTemplate(input.current, step.agent),
      model: resolveStringTemplate(input.current, step.model) ?? resolvePipelineAgentModel(pipelineAuthorityInput(input.store, input.runId)),
      directory: resolveStringTemplate(input.current, step.directory),
      callbackTimeoutMs: resolveDurationMs(input.current, step.timeoutMs, CALLBACK_TIMEOUT_MS),
    });
    throwIfRunCancelled(store, input.runId);
  } catch (error) {
    if (error instanceof PipelineCancelled) {
      throw error;
    }
    const latest = store.getStep(stepRecord.id);
    if (latest?.status === "running") {
      store.completeStep({
        id: stepRecord.id,
        status: "error",
        result: null,
        error: error instanceof Error ? error.message : String(error),
        wingmanSessionId: latest.wingmanSessionId,
      });
    }
    throw error;
  }
  const current = assignOutput(input.current, result, step.assign);
  store.completeStep({
    id: stepRecord.id,
    status: "ok",
    result: current,
    output: result,
    wingmanSessionId: store.getStep(stepRecord.id)?.wingmanSessionId ?? null,
  });
  return { current };
}

function buildStepTargetIndex(steps: DeclarativeStep[]): Map<string, number> {
  const out = new Map<string, number>();
  steps.forEach((step, index) => {
    if (step.id) out.set(step.id, index);
    out.set(step.name, index);
  });
  return out;
}

function nextStoredStepIndex(store: PipelineStore, runId: string): number {
  const steps = store.listSteps(runId);
  return steps.reduce((max, step) => Math.max(max, step.stepIndex + 1), 0);
}

function getActiveStep(store: PipelineStore, runId: string, stepName: string, kind: StepKind): PipelineStepRecord | null {
  const run = store.getRun(runId);
  if (!run?.activeStepId) return null;
  const step = store.getStep(run.activeStepId);
  if (!step || step.runId !== runId || step.name !== stepName || step.kind !== kind) return null;
  return step;
}

function setActiveStep(input: { store: PipelineStore; runId: string; trackActive?: boolean }, stepId: string): void {
  if (input.trackActive === false) return;
  input.store.setRunActiveStep(input.runId, stepId);
}

function resolveIterationCount(current: JsonObject, value: number | string): number {
  const raw = typeof value === "string" ? resolvePath(current, value) : value;
  const count = Math.floor(Number(raw));
  if (!Number.isFinite(count) || count < 1) return 1;
  return Math.min(count, 200);
}

function resolveDurationMs(current: JsonObject, value: number | string | undefined, fallbackMs: number): number {
  const raw = typeof value === "string" && (value.startsWith("$.") || value === "$")
    ? resolvePath(current, value)
    : value;
  const duration = Math.floor(Number(raw));
  if (!Number.isFinite(duration) || duration < 1_000) return fallbackMs;
  return Math.min(duration, 24 * 60 * 60 * 1000);
}

function resolveClassifierAttempts(current: JsonObject, value: number | string | undefined): number {
  const raw = typeof value === "string" && (value.startsWith("$.") || value === "$")
    ? resolvePath(current, value)
    : value;
  const parsed = Math.floor(Number(raw));
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_CLASSIFIER_ATTEMPTS;
  return Math.min(parsed, 5);
}

function getHistoryItems(current: JsonObject, path: string): unknown[] {
  const value = resolvePath(current, path);
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object" && Array.isArray((value as Record<string, unknown>).items)) {
    return (value as Record<string, unknown>).items as unknown[];
  }
  return [];
}

function captureLoopValues(current: JsonObject, capture?: Record<string, string>): JsonObject {
  const out: JsonObject = {};
  if (!capture) return out;
  for (const [key, path] of Object.entries(capture)) {
    out[key] = resolvePath(current, path);
  }
  return out;
}

function resolveStringTemplate(current: JsonObject, value: string | undefined): string | undefined {
  if (!value) return undefined;
  const resolved = value.startsWith("$.") || value === "$" ? resolvePath(current, value) : value;
  return typeof resolved === "string" && resolved.trim() ? resolved.trim() : undefined;
}

export async function acceptAgentCallback(input: {
  store: PipelineStore;
  runId: string;
  stepId: string;
  token: string | null;
  payload: unknown;
}): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const step = input.store.getStep(input.stepId);
  if (!step || step.runId !== input.runId) {
    return { ok: false, status: 404, body: { error: "Step not found" } };
  }
  if (!step.callbackToken || input.token !== step.callbackToken) {
    input.store.addCallback({
      stepId: input.stepId,
      accepted: false,
      payload: payloadObject(input.payload),
      error: "Invalid callback token",
    });
    return { ok: false, status: 401, body: { error: "Invalid callback token" } };
  }
  if (step.status !== "running") {
    input.store.addCallback({
      stepId: input.stepId,
      accepted: false,
      payload: payloadObject(input.payload),
      error: `Step is not accepting callbacks while ${step.status}`,
    });
    return {
      ok: false,
      status: 409,
      body: { error: `Step is not accepting callbacks while ${step.status}` },
    };
  }
  const parsed = parseAgentCallbackPayload(input.payload, input.runId, input.stepId);
  input.store.addCallback({
    stepId: input.stepId,
    accepted: parsed.ok,
    payload: payloadObject(input.payload),
    error: parsed.ok ? null : parsed.error,
  });
  if (!parsed.ok) {
    return { ok: false, status: 400, body: { error: parsed.error } };
  }
  input.store.completeStep({
    id: input.stepId,
    status: parsed.value.status,
    result: parsed.value.result,
    output: parsed.value.result,
    error: parsed.value.error ?? null,
  });
  return { ok: true, status: 200, body: { ok: true, runId: input.runId, stepId: input.stepId } };
}

async function runOrResumeAgentStep(input: PipelineRunnerInput & {
  activityWebhook?: ActivityWebhookSpec;
  runId: string;
  stepId: string;
  stepName: string;
  selectedInput: JsonObject;
  prompt: string;
  callbackToken: string;
  agent?: string;
  model?: string;
  directory?: string;
  callbackTimeoutMs: number;
}): Promise<JsonObject> {
  const latest = input.store.getStep(input.stepId);
  resolveActivityWebhook(input.store, input.runId, input.activityWebhook);
  if (latest?.status === "ok") {
    if (latest.wingmanSessionId && input.sessionApiContext.manager.getSession(latest.wingmanSessionId)) {
      await finalizePipelineAgentSession({
        ctx: input.sessionApiContext,
        store: input.store,
        runId: input.runId,
        stepId: input.stepId,
        sessionId: latest.wingmanSessionId,
        callbackStatus: "ok",
      }).catch(() => undefined);
    }
    return latest.wingmanSessionId ? retainAgentFinalResponse(input.sessionApiContext, latest.wingmanSessionId, latest.output ?? latest.result ?? {}, { store: input.store, runId: input.runId, stepId: input.stepId }) : latest.output ?? latest.result ?? {};
  }
  if (latest?.status === "error") throw new Error(latest.error ?? "Agent step failed");
  if (latest?.status === "cancelled") throw new PipelineCancelled(input.runId);
  if (latest?.status === "needs_input") {
    throw new PipelineHalt("needs_input", latest.output ?? latest.result ?? {}, "Agent step needs input");
  }
  if (latest?.wingmanSessionId && input.sessionApiContext.manager.getSession(latest.wingmanSessionId)) {
    let result: Awaited<ReturnType<typeof waitForCallbackResult>> | null = null;
    try {
      result = await waitForCallbackResult(input.store, input.stepId, input.callbackTimeoutMs, () =>
        input.sessionApiContext.manager.getSession(latest.wingmanSessionId!)?.status === "running", latest.wingmanSessionId);
    } finally {
      await finalizePipelineAgentSession({
        ctx: input.sessionApiContext,
        store: input.store,
        runId: input.runId,
        stepId: input.stepId,
        sessionId: latest.wingmanSessionId,
        callbackStatus: result?.status ?? null,
      }).catch(() => undefined);
    }
    if (result.status === "error") throw new Error(result.error ?? "Agent step failed");
    if (result.status === "cancelled") throw new PipelineCancelled(input.runId);
    if (result.status === "needs_input") throw new PipelineHalt("needs_input", result.result ?? {}, "Agent step needs input");
    return retainAgentFinalResponse(input.sessionApiContext, latest.wingmanSessionId, result.result ?? {}, { store: input.store, runId: input.runId, stepId: input.stepId });
  }
  if (latest?.wingmanSessionId) {
    throw new Error(`Pipeline agent session ${latest.wingmanSessionId} is missing; inspect its saved work before explicitly retrying`);
  }
  return runAgentStep(input);
}

async function runAgentStep(input: PipelineRunnerInput & {
  activityWebhook?: ActivityWebhookSpec;
  runId: string;
  stepId: string;
  stepName: string;
  selectedInput: JsonObject;
  prompt: string;
  callbackToken: string;
  agent?: string;
  model?: string;
  directory?: string;
  callbackTimeoutMs: number;
}): Promise<JsonObject> {
  assertAgentInputWithinLimit(input.selectedInput, input.definition.spec.name, input.stepName);
  const sessionCtx = input.sessionApiContext;
  const agent = resolveAgent(sessionCtx, input.agent, input.defaultAgent);
  const callbackUrl = buildCallbackUrl(input.callbackOrigin, input.runId, input.stepId, input.callbackToken);
  const prompt = buildAgentPrompt({
    prompt: input.prompt,
    selectedInput: input.selectedInput,
    callbackUrl,
    callbackToken: input.callbackToken,
    runId: input.runId,
    stepId: input.stepId,
  });
  let result: { status: PipelineStatus; result: JsonObject | null; error: string | null } | null = null;
  let lastError: unknown = null;
  const maxAttempts = resolveAgentStepMaxAttempts();
  const attemptBase = input.store.evidence.nextExecutorAttempt(input.stepId) - 1;
  const profileBinding = input.initiatingAgentNpub ? {} : resolvePipelineAgentProfileBinding(pipelineAuthorityInput(input.store, input.runId));
  const initiatingAgentBinding = input.initiatingAgentNpub
    ? {
        ...(input.initiatingAgentProfileId ? { agentProfileId: input.initiatingAgentProfileId } : {}),
        agentChatBotNpub: input.initiatingAgentNpub,
      }
    : {};
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const latest = input.store.getStep(input.stepId);
    if (latest?.status === "ok") {
      result = { status: "ok", result: latest.output ?? latest.result ?? {}, error: latest.error };
      break;
    }
    if (latest?.status === "needs_input") {
      result = { status: "needs_input", result: latest.output ?? latest.result ?? {}, error: latest.error };
      break;
    }
    if (latest?.status === "error") {
      throw new Error(latest.error ?? "Agent step failed");
    }
    if (latest?.status === "cancelled") {
      throw new PipelineCancelled(input.runId);
    }

    let session: SessionSnapshot | null = null;
    let deliveryAttempted = false;
    try {
      session = await sessionCtx.manager.createSession(
        agent,
        input.directory,
        `Pipeline ${input.stepName}${attempt > 1 ? ` retry ${attempt}` : ""}`,
        null,
        undefined,
        input.ownerNpub ?? undefined,
        {
          AGENT: true,
          role: "pipeline-step",
          goal: `Pipeline ${input.definition.spec.name}: ${input.stepName}`,
          nextAction: "reflect",
          bindingType: "flow_run",
          bindingId: input.runId,
          flowRunId: input.runId,
          retryAttempt: attemptBase + attempt,
          ...profileBinding,
          ...initiatingAgentBinding,
        },
        input.model,
      );
      input.store.setStepSession(input.stepId, session.id);
      throwIfRunCancelled(input.store, input.runId);
      assertPipelineAncestorsRunning(input.store, input.runId);
      await recordLiveSession(sessionCtx, session);

      await waitForSessionPromptReadiness({
        getSession: (sessionId) => sessionCtx.manager.getSession(sessionId) ?? null,
        getAdapter: (sessionId) => sessionCtx.manager.getAdapter(sessionId),
        sessionId: session.id,
        host: sessionCtx.agentHost,
        timeoutMs: session.agent === "codex" ? 120_000 : 60_000,
        pollIntervalMs: 250,
        requiredStablePolls: session.agent === "codex" ? 3 : 2,
        requestTimeoutMs: 750,
      });

      throwIfRunCancelled(input.store, input.runId);
      assertPipelineAncestorsRunning(input.store, input.runId);
      input.store.evidence.capture({ runId: input.runId, stepId: input.stepId, attempt: attemptBase + attempt,
        kind: "executor_request", scope: "agent_invocation_prompt_persistent_session_not_full_conversation",
        value: { prompt, agent: session.agent, model: input.model ?? null, sessionId: session.id, type: "user" },
        secrets: [input.callbackToken] });
      bindActivityWebhook({ store: input.store, spec: input.activityWebhook, turnId: `${input.stepId}:${session.id}`,
        runId: input.runId, stepId: input.stepId, sessionId: session.id, receiptId: null, checkpoint: 0, prompt });
      deliveryAttempted = true;
      const deliveredSessionId = session.id;
      const delivered = await deliverSessionAgentMessage({
        agentHost: sessionCtx.agentHost,
        buildAgentUrl: sessionCtx.buildAgentUrl,
        agent: session.agent,
        port: session.port,
        content: prompt,
        type: "user",
        pm2Name: session.pm2Name,
        adapter: sessionCtx.manager.getAdapter(session.id),
        onTurnFailure: (error) => failPipelineAgentTurn({ store: input.store, runId: input.runId,
          stepId: input.stepId, sessionId: deliveredSessionId, error }),
      });
      if (!delivered.ok) {
        throw new Error(delivered.message);
      }

      result = await waitForCallbackResult(input.store, input.stepId, input.callbackTimeoutMs, () =>
        sessionCtx.manager.getSession(session!.id)?.status === "running", session.id);
      break;
    } catch (error) {
      lastError = error;
      const canRetry = !deliveryAttempted && shouldRetryAgentStepError(error) && attempt < maxAttempts;
      if (!canRetry) {
        const latest = input.store.getStep(input.stepId);
        if (latest?.status === "running") {
          input.store.completeStep({
            id: input.stepId,
            status: "error",
            result: null,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      }
    } finally {
      if (session) {
        await finalizePipelineAgentSession({
          ctx: sessionCtx,
          store: input.store,
          runId: input.runId,
          stepId: input.stepId,
          sessionId: session.id,
          callbackStatus: result?.status ?? null,
        }).catch(() => undefined);
      }
    }
  }
  if (!result) {
    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? "Agent step failed"));
  }
  if (result.status === "error") {
    throw new Error(result.error ?? "Agent step failed");
  }
  if (result.status === "cancelled") {
    throw new PipelineCancelled(input.runId);
  }
  if (result.status === "needs_input") {
    throw new PipelineHalt("needs_input", result.result ?? {}, "Agent step needs input");
  }
  const sessionId = input.store.getStep(input.stepId)?.wingmanSessionId;
  return sessionId ? retainAgentFinalResponse(sessionCtx, sessionId, result.result ?? {}, { store: input.store, runId: input.runId, stepId: input.stepId }) : result.result ?? {};
}

function resolvePipelineAgentProfileBinding(input: JsonObject): PipelineAgentProfileBinding | Record<string, never> {
  const agent = input.agent;
  if (!agent || typeof agent !== "object" || Array.isArray(agent)) return {};
  const values = agent as Record<string, unknown>;
  const profileId = typeof values.profileId === "string" ? values.profileId.trim() : "";
  const botNpub = typeof values.botNpub === "string" ? values.botNpub.trim() : "";
  if (!profileId) return {};
  if (!botNpub) {
    throw new Error("Pipeline agent profile binding requires both profileId and botNpub");
  }
  return { agentProfileId: profileId, agentChatBotNpub: botNpub };
}

function resolvePipelineAgentModel(input: JsonObject): string | undefined {
  const agent = input.agent;
  if (!agent || typeof agent !== "object" || Array.isArray(agent)) return undefined;
  const values = agent as Record<string, unknown>;
  if (typeof values.profileId !== "string" || !values.profileId.trim()) return undefined;
  return typeof values.model === "string" && values.model.trim() ? values.model.trim() : undefined;
}

function assertAgentInputWithinLimit(selectedInput: JsonObject, pipelineName: string, stepName: string): void {
  const maxBytes = resolveAgentInputMaxBytes();
  if (maxBytes <= 0) return;
  const bytes = new TextEncoder().encode(JSON.stringify(selectedInput)).byteLength;
  if (bytes <= maxBytes) return;
  throw new Error(
    `Agent step input is ${bytes} bytes, above ${maxBytes} byte guard for pipeline ${pipelineName}: ${stepName}. Compact step input or pass artifact references instead of full records.`,
  );
}

function resolveAgentInputMaxBytes(): number {
  const raw = process.env.PIPELINE_AGENT_INPUT_MAX_BYTES;
  if (!raw) return DEFAULT_AGENT_INPUT_MAX_BYTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_AGENT_INPUT_MAX_BYTES;
  return Math.max(0, Math.floor(parsed));
}

function resolveAgentStepMaxAttempts(): number {
  const maxAttempts = parseBoundedPositiveInteger(process.env.PIPELINE_AGENT_STEP_MAX_ATTEMPTS, 1, 6);
  if (maxAttempts !== null) return maxAttempts;

  const legacyRetries = parseBoundedPositiveInteger(process.env.PIPELINE_AGENT_CALLBACK_TIMEOUT_RETRIES, 0, 5);
  if (legacyRetries !== null) return legacyRetries + 1;

  return DEFAULT_AGENT_STEP_MAX_ATTEMPTS;
}

function parseBoundedPositiveInteger(raw: string | undefined, min: number, max: number): number | null {
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

function shouldRetryAgentStepError(error: unknown): boolean {
  if (error instanceof PipelineHalt) return false;
  return error instanceof Error || typeof error === "string";
}

async function recordLiveSession(ctx: SessionApiContext, session: SessionSnapshot): Promise<void> {
  ctx.messageStore.recordSession({
    id: session.id,
    agent: session.agent,
    startedAt: session.startedAt,
    name: session.name,
    npub: session.npub,
    port: session.port,
    pid: session.pid,
    workingDirectory: session.workingDirectory,
    command: session.command,
    runtimeStatus: session.agentRuntimeStatus ?? null,
    origin: session.origin ?? null,
    pm2Name: session.pm2Name,
    tmuxSession: session.tmuxSession,
    tmuxWindow: session.tmuxWindow,
    targetFile: session.targetFile,
    metadata: session.metadata,
  });
  await ctx.syncSessionMessages(session.id, true);
}

function resolveAgent(ctx: SessionApiContext, value: string | undefined, defaultAgent?: string): AgentType {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "codex";
  if (ctx.isAgentType(normalized)) return normalized;
  if (typeof defaultAgent === "string") {
    const fallback = defaultAgent.trim().toLowerCase();
    if (ctx.isAgentType(fallback)) return fallback;
  }
  return "codex";
}

function buildCallbackUrl(origin: string, runId: string, stepId: string, token: string): string {
  const url = new URL(`/api/pipelines/runs/${encodeURIComponent(runId)}/steps/${encodeURIComponent(stepId)}/callback`, origin);
  url.searchParams.set("token", token);
  return url.toString();
}

async function waitForCallbackResult(
  store: PipelineStore,
  stepId: string,
  timeoutMs: number,
  sessionExists?: () => boolean,
  sessionId?: string,
): Promise<{ status: PipelineStatus; result: JsonObject | null; error: string | null }> {
  // Recovery must retain the original deadline, not grant a fresh timeout.
  const startedAt = Date.parse(store.getStep(stepId)?.startedAt ?? "");
  const deadline = (Number.isFinite(startedAt) ? startedAt : Date.now()) + timeoutMs;
  while (true) {
    const step = store.getStep(stepId);
    if (step && step.status !== "running") {
      return { status: step.status, result: step.output ?? step.result, error: step.error };
    }
    if (Date.now() >= deadline) throw new PipelineCallbackTimeout(timeoutMs);
    if (sessionExists && !sessionExists()) {
      throw new Error(`Pipeline agent session ${sessionId ?? "unknown"} stopped or disappeared before callback delivery`);
    }
    await new Promise((resolve) => setTimeout(resolve, CALLBACK_POLL_MS));
  }
}

function parseAgentCallbackPayload(
  payload: unknown,
  runId: string,
  stepId: string,
): { ok: true; value: { status: PipelineStatus; result: JsonObject; error?: string | null } } | { ok: false; error: string } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, error: "Payload must be a JSON object" };
  }
  const record = payload as Record<string, unknown>;
  if (record.runId !== runId) return { ok: false, error: "runId mismatch" };
  if (record.stepId !== stepId) return { ok: false, error: "stepId mismatch" };
  if (record.status !== "ok" && record.status !== "needs_input" && record.status !== "error") {
    return { ok: false, error: "status must be ok, needs_input, or error" };
  }
  if (!record.result || typeof record.result !== "object" || Array.isArray(record.result)) {
    return { ok: false, error: "result must be an object" };
  }
  return {
    ok: true,
    value: {
      status: record.status,
      result: record.result as JsonObject,
      error: typeof record.error === "string" ? record.error : null,
    },
  };
}

function payloadObject(payload: unknown): JsonObject {
  return payload && typeof payload === "object" && !Array.isArray(payload) ? payload as JsonObject : { value: payload };
}
