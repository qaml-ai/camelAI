import { Badge } from "@/components/ui/badge";
import type { CamelCodeAllowanceSnapshot } from "@/lib/camel-code-allowance";
import { CAMEL_CODE_LLM_MODEL } from "@/lib/llm-provider-config";
import type { LlmModel } from "@/types";

export function CamelCodeAllowanceIndicator({
  allowance,
  model,
}: {
  allowance: CamelCodeAllowanceSnapshot | null;
  model: LlmModel;
}) {
  if (
    model !== CAMEL_CODE_LLM_MODEL ||
    !allowance || allowance.limit === null || allowance.remaining === null ||
    allowance.remaining > 5 || allowance.resetsAt <= Date.now()
  ) return null;

  return (
    <Badge variant="outline" className="my-1 text-muted-foreground" role="status">
      {allowance.remaining} of {allowance.limit} left today
    </Badge>
  );
}
