/**
 * The spending cap an Agent gets from the program's `usage_limit` setting (`config/settings.ts`: the developer's value,
 * or the user's when editable). Precedence, per field (`maxCostUsd`, `maxTotalTokens`): the Agent's own `sessionBudget`,
 * then the setting, then no cap. SDK-built workers never take it (they share their parent's `sessionBudget`).
 */
import { capSetting } from "../config/settings.ts";
import type { UsageLimitConfig } from "./usage-limit.ts";

/** The cap an Agent uses: its own value, field by field over the setting; undefined when nothing sets one. `withDefaults: false` ignores the setting (SDK-built workers). */
export function mergeCap(
  _name: "sessionBudget",
  own: UsageLimitConfig | undefined,
  withDefaults: boolean
): UsageLimitConfig | undefined {
  const base = withDefaults ? capSetting("usage_limit") : undefined;
  const maxCostUsd = own?.maxCostUsd ?? base?.maxCostUsd;
  const maxTotalTokens = own?.maxTotalTokens ?? base?.maxTotalTokens;
  if (maxCostUsd === undefined && maxTotalTokens === undefined) return undefined;
  return {
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
  };
}
