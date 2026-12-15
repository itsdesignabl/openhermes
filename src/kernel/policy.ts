import type { Policies, PolicyAction, PolicyValue } from "./config.js";

/** true: allow once. "always": allow, and for commands and tools add it to the allowlist. false: decline. */
export type Approval = boolean | "always";

/**
 * `canAlways` is true only when an "always" answer would be remembered, so clients offer it only then.
 * The policy engine decides, because only it knows: a command that names the agent's own settings is
 * asked about every time, and a chained command cannot go on the allowlist.
 */
export type Approver = (action: PolicyAction, detail: string, canAlways: boolean) => Promise<Approval>;

/** What answering "always" allows from now on, in words for the question: "this command" or "this tool". */
export function alwaysWhat(action: string): string {
  return action.startsWith("mcp.") ? "this tool" : "this command";
}

/**
 * Reads a typed answer to a [y/N/a] question. Only "a" or "always" on its own means always, because it
 * changes the allowlist for good: a reply such as "allow" must not do that by accident.
 */
export function readApproval(reply: string, canAlways: boolean): Approval {
  const r = reply.trim().toLowerCase();
  if (canAlways && (r === "a" || r === "always")) return "always";
  return r === "y" || r === "yes";
}

/** A refusal after a yes-word, so "ok, don't" and "y no" are not approvals. */
const CHAT_REFUSAL = /\b(n|no|nope|nah|deny|decline|stop|cancel|don['’]?t|do not|not)\b/;

/** What may follow a yes-word and still approve: "yes please", "ok, go ahead", "y do it!". */
const CHAT_AFFIRMATIVE = /^(?:(?:please|pls|sure|go|go ahead|go for it|do it|run it|proceed|approved?|thanks|thank you)[\s,.!]*)+$/;

/**
 * A chat reply to an approval question. `null` means it was not an answer, so the question stays open.
 * "always" counts only on its own: "always no" is a refusal someone is still typing, not a permanent
 * allow. "allow me a minute" is not a yes; "yes please" is. A yes-word followed by a refusal ("y no",
 * "ok, don't") is a no, the same as a typed answer: the command must not run. A yes-word followed by
 * anything else that is not plainly affirmative ("ok wait", "ok hold on") is not an answer, so the
 * question is asked again rather than the command run.
 */
export function readChatApproval(reply: string, canAlways: boolean): Approval | null {
  const answer = reply.trim().toLowerCase();
  if (canAlways && answer === "always") return "always";
  if (/^(n|no|deny|decline|stop)\b/.test(answer)) return false;
  const yes = /^(y|yes|ok)\b/.exec(answer);
  if (yes) {
    const rest = answer.slice(yes[0].length).replace(/^[\s,.:;!-]+/, "");
    if (CHAT_REFUSAL.test(rest)) return false;
    if (rest === "" || CHAT_AFFIRMATIVE.test(rest)) return true;
    return null;
  }
  if (answer === "allow" || answer === "approve") return true;
  return null;
}

export class PolicyDenied extends Error {
  constructor(action: string, reason: string) {
    super(`Not allowed (${action}): ${reason}`);
    this.name = "PolicyDenied";
  }
}

/** Decides auto / ask / deny for each kind of action, asking the user through the active channel. */
export class PolicyEngine {
  constructor(
    private getPolicies: () => Policies,
    private approver: Approver,
    /** Called when the user answers "always": the action and what to remember for it (a command, or a tool name). */
    private onAlways: (action: PolicyAction, key: string) => void = () => {},
  ) {}

  valueOf(action: PolicyAction): PolicyValue {
    return this.getPolicies().policies[action];
  }

  isAllowlisted(command: string): boolean {
    const cmd = command.trim();
    // Chaining or redirection could smuggle a second command past a prefix match.
    if (/[;&|<>`\n]|\$\(/.test(cmd)) return false;
    return this.getPolicies().command_allowlist.some((entry) => {
      const e = entry.trim();
      return e.length > 0 && (cmd === e || cmd.startsWith(e + " "));
    });
  }

  /**
   * Asks the user even where the policy says "auto". For actions that would normally pass but look
   * like they touch something sensitive. A policy of "deny" still refuses without asking.
   */
  async ask(action: PolicyAction, detail: string): Promise<void> {
    if (this.valueOf(action) === "deny") throw new PolicyDenied(action, "policy is set to deny");
    if (!(await this.approver(action, detail, false))) throw new PolicyDenied(action, "the user declined");
  }

  mcpAllowed(tool: string): boolean {
    return this.getPolicies().mcp_allowlist.includes(tool);
  }

  /** `alwaysKey` is what an "always" answer adds to the allowlist: the command, or the tool name. */
  async check(action: PolicyAction, detail: string, alwaysKey?: string): Promise<void> {
    const value = this.valueOf(action);
    if (value === "auto") return;
    if (value === "deny") throw new PolicyDenied(action, "policy is set to deny");
    // judged on the key as it would be stored, without surrounding whitespace
    const key = alwaysKey?.trim() ?? "";
    const canAlways = key !== "" && (action === "mcp.call" || !/[;&|<>`\n]|\$\(/.test(key));
    const answer = await this.approver(action, detail, canAlways);
    if (!answer) throw new PolicyDenied(action, "the user declined");
    if (answer === "always" && canAlways) this.onAlways(action, key);
  }
}
