import { createSmithers, Sequence, Task, Branch, Loop } from "smithers-orchestrator";
import { z } from "zod";
import { execFileSync } from "node:child_process";

const SyncPlanSchema = z.object({
  pinnedSha: z.string(),
  headSha: z.string(),
  inSync: z.boolean(),
  commitCount: z.number(),
  affectedSilkModules: z.record(z.string(), z.array(z.string())),
});

const VerifySchema = z.object({
  passed: z.boolean(),
  summary: z.string(),
});

const { smithers, Workflow, tables } = createSmithers({
  syncPlan: SyncPlanSchema,
  verify: VerifySchema,
});

export default smithers((ctx) => {
  const plan = ctx.outputMaybe("syncPlan", { nodeId: "inspect-upstream" });
  const verify = ctx.outputMaybe("verify", { nodeId: "verify-sync" });

  return (
    <Workflow name="sync-typescript">
      <Sequence>
        <Task id="inspect-upstream" output={tables.syncPlan}>
          {() => {
            const raw = execFileSync("bun", ["scripts/sync-typescript.mjs", "--write"], {
              encoding: "utf8",
            });
            return JSON.parse(raw);
          }}
        </Task>

        <Branch
          if={Boolean(plan && !plan.inSync)}
          then={
            <Loop until={Boolean(verify?.passed)} maxIterations={3}>
              <Sequence>
                <Task
                  id="port-upstream-deltas"
                  output={tables.verify}
                >
                  {`You are syncing ts-silk with upstream microsoft/typescript-go.
Pinned SHA: ${plan?.pinnedSha}
Target SHA: ${plan?.headSha}
Commits since pin: ${plan?.commitCount}
Affected Silk modules: ${JSON.stringify(plan?.affectedSilkModules ?? {}, null, 2)}

1. Read the git diff between ${plan?.pinnedSha} and ${plan?.headSha} for each affected Go file.
2. Port every behavioral change into the mapped Silk modules under src/ (updating both Phase 1 Go-style modules and Phase 2/3 idiomatic/AOT layers where applicable).
3. Update UPSTREAM_TSGO_COMMIT to ${plan?.headSha}.
4. Run \`silk test\` and \`bun examples/run-examples.mjs\` to confirm everything passes.`}
                </Task>

                <Task id="verify-sync" output={tables.verify}>
                  {() => {
                    try {
                      execFileSync("silk", ["test"], { stdio: "pipe" });
                      execFileSync("silk", ["build", "--release"], { stdio: "pipe" });
                      execFileSync("bun", ["examples/run-examples.mjs"], { stdio: "pipe" });
                      return { passed: true, summary: "silk test + wasm examples passed" };
                    } catch (err) {
                      return { passed: false, summary: String(err) };
                    }
                  }}
                </Task>
              </Sequence>
            </Loop>
          }
          else={
            <Task id="already-in-sync" output={tables.verify}>
              {() => ({ passed: true, summary: `Already synced with ${plan?.pinnedSha}` })}
            </Task>
          }
        />
      </Sequence>
    </Workflow>
  );
});
