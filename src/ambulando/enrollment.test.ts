import { expect, test } from "bun:test";
import { sourceFixture } from "./test-fixture";

(process.env.WINGMAN_ISOLATED_RUNTIME_TESTS === "1" ? test : test.skip)(
  "owner plan is nonmutating; exact approval installs narrow policy and backend with CAS and safe replay",
  async () => {
    const { mkdtemp, rm } = await import("node:fs/promises"),
      { join } = await import("node:path"),
      { tmpdir } = await import("node:os");
    const { BackendConnectionStore } = await import(
        "../agent-chat/backend-connection-store"
      ),
      { AgentDefinitionStore } = await import(
        "../agent-chat/agent-definition-store"
      );
    const { SigningPolicyRegistry } = await import(
        "../signing/signing-policy-registry"
      ),
      { FileSigningPolicyStore } = await import(
        "../signing/signing-policy-store"
      );
    const { AppConsumerConfigurationStore } = await import("./host-store"),
      { AppConsumerEnrollment } = await import("./enrollment");
    const root = await mkdtemp(join(tmpdir(), "consumer-enrollment-")),
      f = sourceFixture();
    const configurations = new AppConsumerConfigurationStore(
      join(root, "settings.sqlite"),
    );
    try {
      const { generateSecretKey, getPublicKey, nip19, finalizeEvent } =
        await import("nostr-tools");
      const { verifyNip98Request, Nip98ReplayCache } = await import(
          "../auth/nip98-verifier"
        ),
        { resolveNip98AuthContext } = await import("../auth/nip98-auth");
      const { handleAppConsumerRoute } = await import("./host-routes"),
        { sha256 } = await import("./message-source");
      const ownerKey = generateSecretKey(),
        owner = nip19.npubEncode(getPublicKey(ownerKey)),
        connections = new BackendConnectionStore(
          join(root, "connections.sqlite"),
        ),
        profiles = new AgentDefinitionStore(join(root, "profiles.sqlite"));
      const profileId = 'synthetic-雪/"profile';
      profiles.save({
        agentId: profileId,
        label: "Synthetic",
        botNpub: f.binding.signerNpub,
        workspaceOwnerNpub: owner,
        managedByNpub: owner,
        groupNpubs: [],
        workingDirectory: root,
        capabilities: ["chat_intercept"],
        enabled: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        instructorNpubs: [owner],
      });
      const policies = new SigningPolicyRegistry(
        new FileSigningPolicyStore(join(root, "policies.json")),
        {
          forgejoCompletionUrl: "https://synthetic.example/authorize/complete",
        },
      );
      const host: any = {
        configure: (value: any, _owner: string, cas: any) =>
          configurations.saveCas(
            value,
            cas.expectedRevision,
            cas.operationId,
            cas.payload,
          ),
        status: (id: string) => ({ enabled: configurations.get(id)?.enabled }),
      };
      const enrollment = new AppConsumerEnrollment(
        connections,
        profiles,
        policies,
        configurations,
        () => host,
      );
      const configuration = {
        subscriptionId: crypto.randomUUID(),
        ownerNpub: owner,
        profileId: profileId,
        rosterId: crypto.randomUUID(),
        binding: { ...f.binding, channelId: f.channel.id },
        enabled: false,
        pollIntervalMs: 30000,
        callsPerMinute: 120,
      };
      const replayCache = new Nip98ReplayCache();
      async function request(path: string, body: Record<string, unknown>) {
        const url = new URL(
            `https://synthetic-host.example/api/owners/${owner}/app-consumers/${path}`,
          ),
          raw = JSON.stringify(body);
        const event = finalizeEvent(
          {
            kind: 27235,
            created_at: Math.floor(Date.now() / 1000),
            content: "",
            tags: [
              ["u", url.href],
              ["method", "POST"],
              ["payload", sha256(raw)],
              ["request", crypto.randomUUID()],
            ],
          },
          ownerKey,
        );
        const req = new Request(url.toString(), {
          method: "POST",
          headers: {
            authorization: `Nostr ${Buffer.from(JSON.stringify(event)).toString("base64")}`,
          },
          body: raw,
        });
        const auth = await resolveNip98AuthContext(
          req,
          url,
          { npub: null, session: null },
          {
            verifyNip98AuthHeader: (r) =>
              verifyNip98Request({
                request: r,
                requestUrl: url,
                configuredBaseUrl: url.origin,
                replayCache,
              }),
          },
        );
        return (await handleAppConsumerRoute(
          req,
          url,
          "POST",
          auth,
          host,
          configurations,
          { enrollment, delegation: () => null, directory: () => root },
        ))!;
      }
      const response = await request("enrollment/plan", {
        configuration,
        workspaceOwnerNpub: owner,
      });
      expect(response.status).toBe(200);
      const responseBody = await response.text(),
        prepared = JSON.parse(responseBody) as ReturnType<
          typeof enrollment.plan
        >;
      expect(sha256(prepared.planCanonicalJson)).toBe(prepared.planSha256);
      expect(JSON.parse(prepared.planCanonicalJson)).toEqual(prepared.plan);
      expect(
        connections.getById(configuration.binding.connectionId),
      ).toBeNull();
      expect(configurations.list()).toHaveLength(0);
      expect(policies.get(prepared.plan.policyId)).toBeNull();
      const approval = { ...prepared, approve: true };
      const recordApproval = configurations.recordApproval.bind(configurations);
      let lost = true;
      configurations.recordApproval = (...args) => {
        if (lost) {
          lost = false;
          throw new Error("Synthetic lost approval response");
        }
        recordApproval(...args);
      };
      expect(() => enrollment.approve(owner, approval)).toThrow(
        "Synthetic lost approval response",
      );
      const approvalWire = {
        planCanonicalJson: prepared.planCanonicalJson,
        planSha256: prepared.planSha256,
        approve: true,
      };
      const approvedResponse = await request(
        "enrollment/approve",
        approvalWire,
      );
      expect(approvedResponse.status).toBe(200);
      const approvalResponseBody = await approvedResponse.text();
      expect(JSON.parse(approvalResponseBody).approved).toBe(true);
      const replayResponse = await request("enrollment/approve", approvalWire);
      expect(replayResponse.status).toBe(200);
      const replayedResponseBody = await replayResponse.text();
      const mismatch = await request("enrollment/approve", {
        ...approvalWire,
        plan: {
          ...prepared.plan,
          configuration: { ...configuration, callsPerMinute: 600 },
        },
      });
      expect(mismatch.status).toBe(409);
      const semanticMismatchResponseBody = await mismatch.text();
      const reorderedResponseBody = JSON.stringify(
        JSON.parse(responseBody),
        (_key, value) =>
          value && typeof value === "object" && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).reverse())
            : value,
      );
      if (process.env.AMBULANDO_ENROLLMENT_GOLDEN_PATH)
        await Bun.write(
          process.env.AMBULANDO_ENROLLMENT_GOLDEN_PATH,
          JSON.stringify(
            {
              contract: "ambulando-enrollment-golden-v1",
              capturedAt: new Date().toISOString(),
              responseBody,
              reorderedResponseBody,
              semanticMismatchResponseBody,
              approvalRequestBody: JSON.stringify(approvalWire),
              approvalResponseBody,
              replayedResponseBody,
              simulatedBoundary:
                "model-free host configure; actual existing backend/profile/policy/configuration stores, route and NIP98 verification",
            },
            null,
            2,
          ),
        );
      const policy = policies.get(prepared.plan.policyId)!;
      expect(policy.operations).toEqual(["nip98.sign"]);
      expect(policy.appDataBindings).toEqual([
        {
          origin: f.binding.origin,
          workspaceId: f.binding.workspaceId,
          appNpub: f.binding.appNpub,
        },
      ]);
      expect(policy.nip98Targets).toEqual([]);
      expect(policy.assignments.profileIds).toEqual([profileId]);
      expect(configurations.revision(configuration.subscriptionId)).toBe(1);
      const reordered = JSON.parse(
        JSON.stringify(approval, (key, value) =>
          value && typeof value === "object" && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).reverse())
            : value,
        ),
      );
      expect(enrollment.approve(owner, reordered).replayed).toBe(true);
      expect(configurations.revision(configuration.subscriptionId)).toBe(1);
      const stale = enrollment.plan(owner, {
        configuration: { ...configuration, enabled: true },
        workspaceOwnerNpub: owner,
      });
      configurations.save({ ...configuration, enabled: false });
      expect(() =>
        enrollment.approve(owner, { ...stale, approve: true }),
      ).toThrow("enrollment_configuration_changed");
      policies.update(policy.id, { ...policy, enabled: false }, owner);
      expect(() => enrollment.approve(owner, approval)).toThrow(
        "enrollment_approval_revoked",
      );
      expect(() =>
        enrollment.approve(owner, {
          ...approval,
          plan: {
            ...approval.plan,
            configuration: { ...configuration, callsPerMinute: 600 },
          },
        }),
      ).toThrow("enrollment_canonical_plan_mismatch");
    } finally {
      configurations.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
