import { AmbulandoCommentTools } from "./comment-tools";
import {
  AppDataError,
  decimal,
  uuid,
  type JsonRecord,
} from "../app-data/client";
import { AmbulandoWriter, rowOperation } from "./writer";
import { nameUuid } from "./stable-id";

/** Canonical app-owned task operations. Every mutation retains exact bytes and an explicit source authorization hook. */
export class AmbulandoTaskTools {
  constructor(
    private readonly writer: AmbulandoWriter,
    private readonly authorize: (channelId?: string) => Promise<void>,
  ) {}
  async read(id: string): Promise<JsonRecord> {
    await this.authorize();
    const task = await this.writer.client.row("tasks", uuid(id));
    await this.authorize(String(task.container_id));
    return task;
  }
  async list(channelId: string): Promise<JsonRecord[]> {
    await this.authorize(channelId);
    return this.writer.client.rows("tasks", [
      { column: "container_id", op: "eq", value: uuid(channelId) },
    ]);
  }
  async create(input: {
    key: string;
    channelId: string;
    threadId?: string;
    title: string;
    description?: string;
    state?: string;
    priority?: string;
  }): Promise<JsonRecord> {
    await this.authorize(input.channelId);
    if (
      !input.title.trim() ||
      input.title.length > 512 ||
      (input.description?.length ?? 0) > 32768
    )
      throw new AppDataError("task_text_invalid");
    const b = this.writer.client.binding;
    const id = nameUuid(
      `ambulando:autopilot:task:${b.workspaceId}:${b.appNpub}:${b.signerNpub}:${input.key}`,
    );
    return this.writer.transaction(
      `task:${input.key}`,
      { ...input },
      async () => {
        await this.writer.client.row("channels", uuid(input.channelId));
        if (input.threadId) {
          const thread = await this.writer.client.row(
            "threads",
            uuid(input.threadId),
          );
          if (thread.container_id !== input.channelId)
            throw new AppDataError("task_thread_mismatch");
        }
        return [
          rowOperation(
            "tasks",
            id,
            {
              title: input.title.trim(),
              description: input.description ?? "",
              state: input.state ?? "new",
              priority: input.priority ?? "sand",
              thread_id: input.threadId ?? null,
              client_request_id: input.key,
              metadata_json: "{}",
            },
            input.channelId,
          ),
        ];
      },
    );
  }
  async patch(
    id: string,
    version: string,
    patch: JsonRecord,
    key: string,
  ): Promise<JsonRecord> {
    await this.authorize();
    uuid(id);
    decimal(version);
    if (
      !Object.keys(patch).length ||
      Object.keys(patch).some(
        (field) =>
          !["title", "description", "state", "priority"].includes(field),
      )
    )
      throw new AppDataError("task_patch_unsupported");
    const task = await this.read(id);
    if (task.row_version !== version)
      throw new AppDataError("task_version_conflict", 409);
    return this.writer.transaction(
      `task-patch:${key}`,
      { id, version, patch },
      async () => [rowOperation("tasks", id, patch, undefined, version)],
    );
  }
  async comment(
    taskId: string,
    body: string,
    key: string,
    parentId?: string,
  ): Promise<JsonRecord> {
    return new AmbulandoCommentTools(this.writer, this.authorize).create(
      "task_comments",
      taskId,
      body,
      key,
      [],
      parentId,
    );
  }
  async comments(taskId: string): Promise<JsonRecord[]> {
    await this.read(taskId);
    return this.writer.client.rows("task_comments", [
      { column: "task_id", op: "eq", value: taskId },
    ]);
  }
  async assign(
    taskId: string,
    assigneeNpub: string | null,
    key: string,
  ): Promise<JsonRecord> {
    await this.authorize();
    const task = await this.read(taskId);
    const members = await this.writer.client.authority();
    const actor =
      assigneeNpub === null
        ? null
        : members.find((member) => member.npub === assigneeNpub);
    if (assigneeNpub !== null && !actor)
      throw new AppDataError("task_assignee_unavailable");
    return this.writer.transaction(
      `task-assign:${key}`,
      { taskId, assigneeNpub },
      async () => [
        rowOperation(
          "tasks",
          taskId,
          { assigned_to_actor_id: actor?.actor_id ?? null },
          undefined,
          decimal(task.row_version),
        ),
      ],
    );
  }
}
