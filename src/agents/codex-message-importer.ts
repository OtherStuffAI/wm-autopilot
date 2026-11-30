import type { ReplaceMessageInput } from "../storage/message-store";
import { CodexMessageMirrorDeduper } from "./codex-message-mirror-deduper";
import { extractCodexTurnError, extractEventMessage, isInjectedAgentContext, type CodexTurnError } from "./codex-message-records";
import { extractToolWorkingNote } from "./codex-tool-notes";

interface CodexAgentMessage {
  phase: string;
  content: string;
  createdAt: string;
}

export class CodexMessageImporter {
  private readonly messages: ReplaceMessageInput[] = [];
  private readonly toolNamesByCallId = new Map<string, string>();
  private readonly mirrorDeduper = new CodexMessageMirrorDeduper();
  private commentary: CodexAgentMessage[] = [];
  private tools: CodexAgentMessage[] = [];
  private finalAnswers: CodexAgentMessage[] = [];

  addRecord(record: Record<string, unknown>): void {
    const turnError = extractCodexTurnError(record);
    if (turnError) {
      this.flushAgentTurn();
      this.messages.push({
        role: "agent-error",
        content: formatCodexTurnError(turnError),
        createdAt: turnError.createdAt,
      });
      return;
    }

    const event = extractEventMessage(record);
    if (!event) {
      const toolNote = extractToolWorkingNote(record, this.toolNamesByCallId);
      if (toolNote) {
        const target = toolNote.category === "thinking" ? this.commentary : this.tools;
        target.push({
          phase: toolNote.category,
          content: toolNote.content,
          createdAt: toolNote.createdAt,
        });
      }
      return;
    }
    if (this.mirrorDeduper.isMirrored(event)) {
      return;
    }

    if (event.type === "user_message") {
      this.flushAgentTurn();
      this.messages.push({
        role: isInjectedAgentContext(event.content) ? "agent-context" : "user",
        content: event.content,
        createdAt: event.createdAt,
      });
      return;
    }

    if (event.type === "agent_message") {
      const target = event.phase === "final_answer" ? this.finalAnswers : this.commentary;
      target.push({
        phase: event.phase,
        content: event.content,
        createdAt: event.createdAt,
      });
      return;
    }
  }

  finish(): ReplaceMessageInput[] {
    this.flushAgentTurn();
    return this.messages;
  }

  private flushAgentTurn(): void {
    if (this.finalAnswers.length > 0) {
      if (this.commentary.length > 0) {
        this.messages.push({
          role: "agent-thinking",
          content: joinMessageParts(this.commentary),
          createdAt: this.commentary[0]!.createdAt,
        });
      }
      if (this.tools.length > 0) {
        this.messages.push({
          role: "agent-tools",
          content: joinMessageParts(this.tools),
          createdAt: this.tools[0]!.createdAt,
        });
      }
      this.messages.push({
        role: "agent",
        content: joinMessageParts(this.finalAnswers),
        createdAt: this.finalAnswers[0]!.createdAt,
      });
    } else {
      if (this.commentary.length > 0) {
        this.messages.push({
          role: "agent-thinking",
          content: joinMessageParts(this.commentary),
          createdAt: this.commentary[0]!.createdAt,
        });
      }
      if (this.tools.length > 0) {
        this.messages.push({
          role: "agent-tools",
          content: joinMessageParts(this.tools),
          createdAt: this.tools[0]!.createdAt,
        });
      }
    }

    this.commentary = [];
    this.tools = [];
    this.finalAnswers = [];
  }
}

function joinMessageParts(messages: CodexAgentMessage[]): string {
  return messages.map((message) => message.content).join("\n\n");
}

function formatCodexTurnError(error: CodexTurnError): string {
  return [
    "**Codex could not complete this turn.**",
    error.message,
    ...(error.code ? [`Error code: \`${error.code}\``] : []),
  ].join("\n\n");
}
