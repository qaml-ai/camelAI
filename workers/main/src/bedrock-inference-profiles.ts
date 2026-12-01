/**
 * Bedrock's cross-region inference-profile ids, which bedrock-runtime takes for Claude (Converse,
 * and its Anthropic Messages endpoint): model-routes.ts (the runtime's agents) and
 * bedrock-pi-model.ts (the AI binding) name Claude by them.
 */

/**
 * Bedrock's Converse ids for the bare ids chiridion's resolver names (bedrock-mantle's), where they
 * differ: Haiku 4.5 keeps its dated, versioned id there.
 */
const BEDROCK_CONVERSE_IDS: Record<string, string> = {
  "anthropic.claude-haiku-4-5": "anthropic.claude-haiku-4-5-20251001-v1:0",
};

/**
 * The geographic cross-region inference profiles Bedrock offers for each Claude model chiridion
 * resolves, as the runtime's catalog (Pi 0.87.1) lists them and `aws bedrock
 * list-inference-profiles` showed them on 2026-09-28. APAC has no `apac.` profile for any current
 * Claude (only 3.x and Sonnet 4): Tokyo and Osaka have `jp.`, Sydney and Melbourne `au.`, each for
 * some models. A model or region not listed here takes the `global.` profile, which every
 * commercial region offers for every current Claude. Sonnet 5.5 and Haiku 5.5 take it everywhere:
 * Pi 1.1's catalog (the runtime's since 0.6.0) lists geographic profiles for both, priced 10%
 * over global, but Bedrock refused Sonnet 5.5's `us.`/`eu.` ids on 2026-09-28 (#87), so neither
 * moves to them before Bedrock is checked.
 */
const BEDROCK_GEO_PROFILES: Record<string, ReadonlySet<string>> = {
  "anthropic.claude-opus-5-5": new Set(["us", "eu", "jp", "au"]),
  "anthropic.claude-haiku-4-5-20251001-v1:0": new Set(["us", "eu", "jp", "au"]),
  "anthropic.claude-fable-5-1": new Set(["us"]),
};

function bedrockGeo(region: string): string | undefined {
  if (region.startsWith("us-")) return "us";
  if (region.startsWith("eu-")) return "eu";
  if (region === "ap-northeast-1" || region === "ap-northeast-3") return "jp";
  if (region === "ap-southeast-2" || region === "ap-southeast-4") return "au";
  return undefined;
}

/**
 * bedrock-runtime (Converse on v1, its Anthropic Messages endpoint on v2) takes Claude through a
 * cross-region inference profile: the region's geography (`us.`/`eu.`/`jp.`/`au.`) + the model id
 * where Bedrock has one, `global.` otherwise. Bare ids are refused there ("on-demand throughput
 * isn't supported"). The bedrock-mantle endpoint chiridion's own loop uses takes the bare id, and
 * serves neither Sonnet 5.5, Haiku 5.5 nor Fable 5.1.
 */
export function bedrockInferenceProfileId(modelId: string, region: string): string {
  if (/^(us|eu|apac|jp|au|global)\./.test(modelId)) return modelId;
  const id = BEDROCK_CONVERSE_IDS[modelId] ?? modelId;
  const geo = bedrockGeo(region);
  return geo && BEDROCK_GEO_PROFILES[id]?.has(geo) ? `${geo}.${id}` : `global.${id}`;
}
