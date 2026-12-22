/**
 * The model-facing `subagents` tool: one flat tool with a `command` field (`spawn | message | steer | close | list`),
 * a thin wrapper over `agent.workers`. Workers launch asynchronously in the background and return immediately.
 */
import { z } from "zod";
import type { Agent } from "./agent.ts";
import { tool } from "../tools/tool.ts";
import { makeSubagentResult } from "../tools/subagent-result.ts";
import { ValidationError, abortErrorFor } from "../types/errors.ts";
import type { ToolDefinition } from "../types/tool.ts";
import type { WorkerLaunch } from "./workers.ts";
import { fillPrompt, type Prompts } from "../prompts/prompts.ts";

const COMMANDS = ["spawn", "message", "steer", "close", "list"] as const;

// Turns a background launch or finished crash-replay into tool output; in: WorkerLaunch + prompts, out: branded result.
function asLaunchResult(launch: WorkerLaunch, prompts: Prompts): ReturnType<typeof makeSubagentResult> {
  const bg = {
    taskId: launch.taskId,
    workerId: launch.id,
    workerName: launch.name,
    status: launch.status,
  } as const;
  if (launch.status === "completed") {
    const text = fillPrompt(prompts.workerReplied, { id: launch.id, text: launch.text });
    return makeSubagentResult(text, launch.metadata ? [launch.metadata] : [], false, bg);
  }
  if (launch.status === "failed") {
    const text = fillPrompt(prompts.workerFailed, { id: launch.id, reason: launch.error ?? launch.text });
    return makeSubagentResult(text, launch.metadata ? [launch.metadata] : [], false, bg);
  }
  return makeSubagentResult(
    `[worker ${launch.id}] started in background (task ${launch.taskId}). Reply to the user now; the result will be delivered when ready, or use command "steer" to redirect it mid-run.`,
    [],
    false,
    bg
  );
}

/** Builds the `subagents` tool for `agent`; its description is the manual with the worker pool and the open-worker limit filled in. */
export function createSubagentsTool(agent: Agent): ToolDefinition {
  const poolNames = Object.keys(agent.dynamicSubagents?.tools ?? {});
  const max = agent.dynamicSubagents?.maxSpawn ?? Infinity;
  return tool({
    name: "subagents",
    description: fillPrompt(agent.prompts.subagentsTool, {
      LIMIT: Number.isFinite(max)
        ? `You can have at most ${max} open workers. Close the ones you are done with.`
        : "There is no limit on open workers. Close the ones you are done with: each one keeps its whole conversation.",
      TOOLS: poolNames.length > 0 ? poolNames.join(", ") : "none (omit tools)",
    }),
    replay: "safe", // the worker registry makes a replayed call exactly-once (call key + `meta.last`)
    input: z.object({
      command: z.enum(COMMANDS),
      id: z.string().optional().describe("The worker's full id (message, steer, close)."),
      name: z.string().optional().describe('Short label for a new worker, e.g. "researcher" (spawn).'),
      role: z.string().optional().describe("Short persona for the worker (spawn)."),
      instructions: z.string().optional().describe("The worker's own system prompt (spawn)."),
      task: z
        .string()
        .optional()
        .describe("The assignment (spawn), next prompt when idle (message), or mid-run redirect (steer)."),
      tools: z
        .array(z.string())
        .optional()
        .describe(`Worker tools to grant, from: ${poolNames.join(", ") || "none"} (spawn).`),
      history: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          "How many of the first finished turns of this conversation to copy into the worker; 0 or omitted = none (spawn)."
        ),
    }),
    execute: async (a, ctx) => {
      if (ctx.signal?.aborted) throw abortErrorFor(ctx.signal, "Subagent call aborted");
      // Do not bind the background task's lifetime to the parent turn's abort signal; `agent.close()` cancels live workers.
      const opts = {
        callId: ctx.toolCallId,
        sessionId: ctx.sessionId,
        wake: true,
        onSubagentEvent: ctx.onSubagentEvent,
      };
      const need = (field: "id" | "name" | "task"): string => {
        const value = a[field];
        if (!value?.trim()) {
          const example =
            a.command === "spawn"
              ? { command: "spawn", name: "researcher", task: "Do the work." }
              : { command: a.command, id: "researcher-1a2b3c4d", task: "Next step." };
          throw new ValidationError(`${a.command} needs "${field}". Example: ${JSON.stringify(example)}`);
        }
        return value;
      };
      try {
        switch (a.command) {
          case "spawn":
            return asLaunchResult(
              await agent.workers.spawn(
                {
                  name: need("name"),
                  role: a.role,
                  instructions: a.instructions,
                  task: need("task"),
                  tools: a.tools,
                  history: a.history,
                },
                opts
              ),
              agent.prompts
            );
          case "message": {
            agent.workers.assertStartedBy(need("id"), ctx.sessionId);
            return asLaunchResult(await agent.workers.message(need("id"), need("task"), opts), agent.prompts);
          }
          case "steer": {
            agent.workers.assertStartedBy(need("id"), ctx.sessionId);
            const steered = agent.workers.steer(need("id"), need("task"));
            return makeSubagentResult(`[worker ${steered.id}] steered mid-run (task ${steered.taskId}).`, [], false, {
              taskId: steered.taskId,
              workerId: steered.id,
              workerName: steered.name,
              status: "steered",
            });
          }
          case "close":
            agent.workers.assertStartedBy(need("id"), ctx.sessionId);
            return `Worker ${agent.workers.close(need("id")).id} closed.`;
          case "list":
            return describeWorkers(agent, ctx.sessionId);
        }
      } catch (err) {
        // A bad request goes back to the model as an error result it can fix. Anything else (budget, configuration) is
        // thrown, and the executor reports it as a tool error with its details.
        if (err instanceof ValidationError) return makeSubagentResult(`Error: ${err.message}`, [], true);
        throw err;
      }
    },
  });
}

// The `list` answer: the calling session's open workers and the conversation turns `history` can copy (the Agent's own conversation only); in: the agent's registry, out: plain text for the model.
function describeWorkers(agent: Agent, sessionId: string | undefined): string {
  const workers = agent.workers.list().filter((w) => agent.workers.startedBy(w.id, sessionId));
  const turns = !sessionId || sessionId === agent.sessionId ? agent.workers.turns() : [];
  const open =
    workers.length === 0
      ? "none"
      : workers
          .map((w) => {
            const state = w.busy ? (w.activeTaskId ? ` [running ${w.activeTaskId}]` : " [busy]") : "";
            return `- ${w.id} (${w.name}${w.role ? `, ${w.role}` : ""}) tools: ${w.tools.join(", ") || "none"}${state}`;
          })
          .join("\n");
  const copyable = turns.length === 0 ? "none yet" : turns.map((t) => `${t.n}. ${t.prompt}`).join("\n");
  return `Open workers:\n${open}\n\nFinished turns of this conversation (history: N copies turns 1 to N):\n${copyable}`;
}
