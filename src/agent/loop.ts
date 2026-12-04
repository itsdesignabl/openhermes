import { z } from "zod";
import type { Bus } from "../kernel/bus.js";
import type { ChatMessage, Provider, ToolSpec } from "../provider/openai.js";
import { conversationSize, fitConversation, isContextOverflow, toolsWireChars } from "./budget.js";
import { keepEnds } from "../util/text.js";
import type { HookRunner } from "../hooks/runner.js";
import type { Tool, ToolContext } from "../tools/types.js";

export interface TurnOptions {
  sessionId: string;
  system: string;
  history: ChatMessage[];
  userText: string;
  tools: Tool<any>[];
  provider: Provider;
  bus: Bus;
  toolContext: ToolContext;
  maxSteps: number;
  maxToolOutputChars: number;
  signal?: AbortSignal;
  /** Characters available for earlier turns plus this turn. Without it nothing is trimmed. */
  budgetChars?: number;
  /** Called with the size of everything a call sent (instructions, tools, conversation) and the tokens the endpoint counted for it. */
  onMeasured?: (sentChars: number, promptTokens: number) => void;
  hooks?: HookRunner;
  /** Extra fields given to hooks, such as the agent and conversation. */
  hookInfo?: Record<string, unknown>;
}

export interface TurnResult {
  text: string;
  steps: number;
  /** Messages produced this turn (user, assistant, tool), to append to the history. */
  messages: ChatMessage[];
  toolsUsed: string[];
  /** What the turn cost. Token counts are the endpoint's own when it reports them, otherwise an estimate from text length. */
  usage: TurnUsage;
}

export interface TurnUsage {
  modelCalls: number;
  promptTokens: number;
  completionTokens: number;
  estimated: boolean;
  ms: number;
  /** Tool results hidden from the model at some point in the turn because the conversation did not fit. */
  elided: number;
  /** Earlier turns left out at some point in the turn for the same reason. */
  droppedTurns: number;
}

/** Rough token count for endpoints that do not report one: about four characters per token. */
export function estimateTokens(messages: ChatMessage[], specs: ToolSpec[]): number {
  let chars = JSON.stringify(specs).length;
  for (const m of messages) chars += m.content.length + (m.role === "assistant" ? JSON.stringify(m.tool_calls ?? []).length : 0) + 8;
  return Math.ceil(chars / 4);
}

export function toolSpecs(tools: Tool<any>[]): ToolSpec[] {
  return tools.map((t) => {
    if (t.jsonSchema) return { name: t.name, description: t.description, parameters: t.jsonSchema };
    const { $schema, ...parameters } = z.toJSONSchema(t.schema, { io: "input" }) as Record<string, unknown>;
    return { name: t.name, description: t.description, parameters };
  });
}

const STEP_LIMIT_REPLY = "I reached the limit of steps for one turn before finishing; nothing more was run. Ask me to continue.";

/**
 * The history without tool calls that have no result. Conversations saved before the last step
 * stopped storing them can hold such calls, and OpenAI-style endpoints reject every request
 * that carries one. The stored history is left as it is.
 */
export function withoutUnansweredCalls(history: ChatMessage[]): ChatMessage[] {
  let changed = false;
  const out = history.map((m, i) => {
    if (m.role !== "assistant" || !m.tool_calls?.length) return m;
    const answered = new Set<string>();
    for (let j = i + 1; j < history.length; j++) {
      const r = history[j]!;
      if (r.role !== "tool") break;
      answered.add(r.tool_call_id);
    }
    const calls = m.tool_calls.filter((c) => answered.has(c.id));
    if (calls.length === m.tool_calls.length) return m;
    changed = true;
    const { tool_calls, ...rest } = m;
    return calls.length ? { ...rest, tool_calls: calls } : rest;
  });
  return changed ? out : history;
}

/** One user turn: call the model, run the tools it asks for, repeat until it answers in text. */
export async function runTurn(o: TurnOptions): Promise<TurnResult> {
  const produced: ChatMessage[] = [{ role: "user", content: o.userText }];
  const specs = toolSpecs(o.tools);
  const byName = new Map(o.tools.map((t) => [t.name, t]));
  const toolsUsed: string[] = [];
  await o.bus.emit("turn.started", { sessionId: o.sessionId, text: o.userText });

  let steps = 0;
  let finalText = "";
  const started = Date.now();
  const usage: TurnUsage = { modelCalls: 0, promptTokens: 0, completionTokens: 0, estimated: false, ms: 0, elided: 0, droppedTurns: 0 };
  let budget = o.budgetChars ?? Infinity;
  const history = withoutUnansweredCalls(o.history);
  for (;;) {
    steps++;
    const lastStep = steps > o.maxSteps;
    const nudge: ChatMessage[] = lastStep
      ? [{ role: "user", content: "You have reached the step limit. Stop using tools and tell me what you did and what remains." }]
      : [];
    const build = () => {
      const fit = fitConversation(history, [...produced, ...nudge], budget);
      usage.elided = Math.max(usage.elided, fit.elided);
      usage.droppedTurns = Math.max(usage.droppedTurns, fit.droppedTurns);
      return [{ role: "system", content: o.system } as ChatMessage, ...fit.messages];
    };
    let messages = build();
    const call = () =>
      o.provider.chat(
        messages,
        lastStep ? [] : specs,
        (text) => void o.bus.emit("assistant.delta", { sessionId: o.sessionId, text }),
        o.signal,
      );
    let result;
    try {
      result = await call();
    } catch (err) {
      if (!isContextOverflow(err)) throw err;
      // The endpoint says it did not fit: our estimate was too generous. Try once more with half the room.
      budget = Math.floor(Math.min(budget, conversationSize(messages.slice(1))) / 2);
      messages = build();
      try {
        result = await call();
      } catch (again) {
        if (!isContextOverflow(again)) throw again;
        throw new Error("This no longer fits in the model's context window, even after leaving out earlier turns and tool results. Start a new conversation, or use a model with a larger window (provider.context_tokens).");
      }
    }
    if (result.usage) o.onMeasured?.(conversationSize(messages) + (lastStep ? 0 : toolsWireChars(specs)), result.usage.promptTokens);
    usage.modelCalls++;
    if (result.usage) {
      usage.promptTokens += result.usage.promptTokens;
      usage.completionTokens += result.usage.completionTokens;
    } else {
      usage.estimated = true;
      usage.promptTokens += estimateTokens(messages, lastStep ? [] : specs);
      usage.completionTokens += Math.ceil((result.content.length + JSON.stringify(result.toolCalls).length) / 4);
    }
    // No tools were offered on the last step, but small models may ask for some anyway. They are not
    // run, so they are not stored either: a call without its result makes OpenAI-style endpoints
    // reject every later request in the conversation.
    const calls = lastStep ? [] : result.toolCalls;
    // A reply of nothing but those calls would leave the user with an empty answer.
    const content = lastStep && result.toolCalls.length && !result.content.trim() ? STEP_LIMIT_REPLY : result.content;
    produced.push({ role: "assistant", content, ...(calls.length ? { tool_calls: calls } : {}) });
    if (content) await o.bus.emit("assistant.message", { sessionId: o.sessionId, text: content });

    if (result.toolCalls.length === 0 || lastStep) {
      finalText = content;
      break;
    }

    for (const call of result.toolCalls) {
      let output: string;
      let ok = true;
      let args: unknown;
      const tool = byName.get(call.name);
      try {
        if (!tool) throw new Error(`Unknown tool '${call.name}'. Available: ${[...byName.keys()].join(", ")}`);
        try {
          args = call.arguments.trim() ? JSON.parse(call.arguments) : {};
        } catch {
          throw new Error("Arguments were not valid JSON.");
        }
        await o.bus.emit("tool.requested", { sessionId: o.sessionId, id: call.id, name: call.name, args });
        let parsed = tool.schema.safeParse(args);
        if (!parsed.success) throw new Error("Invalid arguments: " + z.prettifyError(parsed.error));
        if (o.hooks) {
          const h = await o.hooks.run("tool.before", { ...o.hookInfo, tool: call.name, args: parsed.data });
          if (h.args !== undefined) {
            parsed = tool.schema.safeParse(h.args);
            if (!parsed.success) throw new Error("A hook changed the arguments into something invalid: " + z.prettifyError(parsed.error));
          }
        }
        output = await tool.run(parsed.data, o.toolContext);
        toolsUsed.push(call.name);
        if (o.hooks) {
          const h = await o.hooks.run("tool.after", { ...o.hookInfo, tool: call.name, args: parsed.data, output, ok: true });
          if (typeof h.output === "string") output = h.output;
        }
      } catch (err) {
        ok = false;
        output = `Error: ${(err as Error).message}`;
        if (args === undefined) await o.bus.emit("tool.requested", { sessionId: o.sessionId, id: call.id, name: call.name, args: call.arguments });
      }
      // the start and the end are kept, since the end of a long result usually holds the error or the summary
      output = keepEnds(output, o.maxToolOutputChars);
      produced.push({ role: "tool", tool_call_id: call.id, content: output });
      await o.bus.emit("tool.finished", {
        sessionId: o.sessionId,
        id: call.id,
        name: call.name,
        ok,
        summary: output.split("\n")[0]?.slice(0, 200) ?? "",
      });
    }
  }

  await o.bus.emit("turn.finished", { sessionId: o.sessionId, text: finalText, steps });
  usage.ms = Date.now() - started;
  return { text: finalText, steps, messages: produced, toolsUsed, usage };
}
