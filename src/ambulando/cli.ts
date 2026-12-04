/** Fresh sessions use only the host's typed app-owned tools. Unsupported commands never probe legacy routes. */
export async function runFreshAppCli(
  args: string[],
  flag: (name: string) => string | undefined,
  textFile: (path: string) => string,
  call: (action: string, body: Record<string, unknown>) => Promise<unknown>,
  context: Record<string, unknown>,
): Promise<unknown> {
  const [area, verb, id] = args;
  const command =
    `${area === "tasks" ? "task" : (area ?? "")} ${verb ?? ""}`.trim();
  const required = (name: string) => {
    const value = flag(name);
    if (!value) throw new Error(`Missing ${name}`);
    return value;
  };
  if (area === "context") return context;
  for (const unsupported of ["--cursor", "--limit", "--scope"])
    if (flag(unsupported))
      throw new Error(`Fresh app option unsupported: ${unsupported}`);
  const invoke = call;
  call = (action, body) =>
    invoke(action, {
      ...body,
      ...(flag("--workspace") ? { workspaceId: flag("--workspace") } : {}),
      ...(flag("--channel") ? { channelId: flag("--channel") } : {}),
      ...(flag("--thread") ? { threadId: flag("--thread") } : {}),
    });
  const taskId = id ?? flag("--task");
  const mentions = flag("--mentions-json")
    ? JSON.parse(required("--mentions-json"))
    : undefined;
  if (command === "thread read")
    return call("thread_read", {
      threadId: id ?? flag("--thread"),
      channelId: flag("--channel"),
    });
  if (command === "chat reply")
    return call("chat_reply", {
      body: required("--body"),
      threadId: flag("--thread"),
      channelId: flag("--channel"),
      mentions,
    });
  if (command === "task show") return call("task_get", { taskId });
  if (command === "task list") return call("task_list", {});
  if (command === "task create")
    return call("task_create", {
      title: required("--title"),
      description: flag("--description") ?? flag("--body"),
      state: flag("--state"),
      priority: flag("--priority"),
    });
  if (command === "task comment")
    return call("task_comment", { taskId, body: required("--body"), mentions });
  if (command === "task comments") return call("task_comments", { taskId });
  if (command === "task state")
    return call("task_state", { taskId, state: required("--state") });
  if (command === "task assign")
    return call("task_assign", {
      taskId,
      ...(flag("--unassign")
        ? { assigneeNpub: null }
        : flag("--npub")
          ? { assigneeNpub: flag("--npub") }
          : { assigneeActorId: required("--agent") }),
    });
  if (command === "doc get" || command === "doc show")
    return call("doc_get", { documentId: id });
  if (command === "doc create")
    return call("doc_create", {
      title: required("--title"),
      body: textFile(required("--body-file")),
    });
  if (command === "doc update")
    return call("doc_update", {
      documentId: id,
      title: flag("--title"),
      body: textFile(required("--body-file")),
      captured_base: flag("--captured-base-json")
        ? JSON.parse(required("--captured-base-json"))
        : {
            row_version: required("--base-row-version"),
            base_body_sha256_hex: required("--base-body-sha256-hex"),
            base_version_id: flag("--base-version-id"),
          },
    });
  if (command === "doc comments")
    return call("doc_comments", { documentId: id });
  if (command === "doc reply")
    return call("doc_reply", {
      documentId: id,
      commentId: flag("--comment"),
      body: required("--body"),
      mentions,
    });
  if (command === "file get" || command === "file show")
    return call("file_get", { fileId: id, versionId: flag("--version") });
  if (command === "goal get" || command === "goal show")
    return call("goal_get", { fileId: id });
  throw new Error(`Fresh app command unsupported: ${command}`);
}
