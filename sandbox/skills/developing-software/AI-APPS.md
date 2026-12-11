# AI Apps

Read this reference when the app has an agent, a chatbot or assistant, agent tools, a single model call, or image
generation.

## Agents Run on camelRun

Every agent, chatbot, copilot or assistant you build into an app runs on **camelRun**, camelAI's agent runtime,
through the `CAMELRUN` binding that every deployed app receives. camelRun runs the model loop and keeps each
conversation: its history, streaming, tool calls, questions and approvals, and context compaction. The app keeps the
product: its pages, its data, and the tools the agent calls.

Do not build an agent loop yourself: no `env.AI` loops, Cloudflare Agents (`agents`, `@cloudflare/ai-chat`), Vercel
AI SDK, LangChain, or provider SDKs, and no model provider keys in the app. Use `env.AI.run` only for a single model
call that is not a conversation (see Single Model Calls).

## Start From the `ai-chat` Template

When a conversation is the product, create the project with `template: "ai-chat"`. It is a working streaming agent
chat with one example tool. Reshape it; do not rebuild it.

| File | What it holds |
| --- | --- |
| `app/lib/agent.server.ts` | The agent: `AGENT` (instructions, built-ins), the conversation cookie, `ensureAgent`. Edit this first. |
| `app/lib/agent-tools.server.ts` | The app's tools (description, JSON Schema input, `run`) and their MCP endpoint. |
| `app/lib/agent-tool-labels.ts` | What the chat shows while a tool runs ("Looking up the order"). |
| `app/lib/camelrun.server.ts` | `camelRun(env)`: the camelRun client over the binding. |
| `app/lib/chat-api.server.ts` | The chat API behind `app/routes/api.chat.*.ts`: state, send, stream, stop, answer, new conversation. |
| `app/lib/use-agent-chat.ts`, `app/lib/chat-state.ts` | The client hook and its event reducer: messages, streaming text, tool activity, questions, errors. |
| `app/components/chat/agent-chat.tsx` | The chat UI. `CHAT_COPY` holds its words: rewrite them for the product. |
| `app/routes/home.tsx` | The page around the chat: header, name, layout. |

Typical changes: write the agent's instructions for the product, replace the example tool with real ones backed by the
app's data, set the labels, rewrite `CHAT_COPY` (title, suggestions, placeholder), and restyle the page around the chat.
The chat API answers only on a camelAI deploy (it needs `CAMELRUN`), so test the agent on the deployed app.

To add an agent to another kind of app (a `crud` app with a support assistant, say), add `@camelai/run` with
`add_dependency` and follow the same pieces below; the `ai-chat` template is the reference implementation.

## The Client

```ts
import { CamelRun } from "@camelai/run";

export function camelRun(env: Env) {
  return new CamelRun({
    baseUrl: "https://camelrun.internal", // placeholder: the binding reaches camelRun
    apiKey: "camelai-app",                // placeholder: camelAI authenticates the app and holds the real key
    fetch: (input, init) => env.CAMELRUN.fetch(new Request(input, init)),
  });
}
```

This is the official camelRun SDK (`@camelai/run`), so `client.agents.upsert`, `agent.submit`, `agent.run`,
`agent.history`, `agent.eventStream`, `agent.answerInput` and `agent.abort` work as the camelRun docs describe, within
the limits below.

## One Agent per Conversation

```ts
const agent = await camelRun(env).agents.upsert(`support-${ticket.id}`, {
  instructions: "You are Acme's support agent. Look orders up with lookup_order before answering about one.",
  builtins: ["web_search", "web_fetch"],
  mcpServers: [appToolsServer(request)],
  toolIdentity: { subject: user.id, context: { plan: user.plan } },
});
const run = await agent.submit(text, { actor: user.id, idempotencyKey: clientMessageId });
```

- **Key**: one stable key per conversation (per visitor, per signed-in user, per thread, per ticket). The same key
  always reaches the same history; keys are private to this app. Upserting on every request is fine: it is
  idempotent and keeps the configuration current.
- **Visitors**: every camelAI app shares a parent domain with other people's apps, so their pages count as the same
  site as yours. Keep an anonymous visitor's conversation key in a `__Host-` cookie, and refuse chat requests whose
  `Sec-Fetch-Site` is not `same-origin` or whose body is not JSON. The template does both.
- **`actor`**: who sent this message. It reaches tools signed, so they know which user is asking.
- **`toolIdentity`**: who the agent works for (`subject`) and app facts the tools need (`context`). Tools read them
  from the verified identity, never from model-filled arguments. Do not set the reserved context keys `org`,
  `workspace`, `app`, `key`, `billing` or `thread`.
- **Model**: leave `model` out; the workspace's default model is used. Pass a model id only when the user asks for a
  specific model.
- **Spend**: each run stops at its `spendLimitUsd` (default $1, at most $25). Pass a higher limit on `submit` only
  for long tasks.
- **Sending while a reply runs**: `submit` queues the message behind the running reply. The template's composer
  shows Stop instead until the reply ends.

When the org reaches its plan’s limit on concurrent runs, starting a run returns HTTP 429
`app_agent_busy`. Wait the number of seconds in `Retry-After`, then retry with the same `idempotencyKey`.

## Streaming

`GET /v2/agents/:key/events` with `Accept: text/event-stream` (or `agent.eventStream({ after })`) streams the
conversation's events. Proxy it through an app route (the template's `/api/chat/events` does), never expose camelRun
to the browser. Resume after a disconnect with `Last-Event-ID` or `?after=<seq>`.

| Event | Meaning |
| --- | --- |
| `run_started` | the reply began |
| `text_delta` | more reply text (`data.delta`) |
| `tool_call_start`, `tool_call_end` | a tool started or finished |
| `input_required` | the agent asks a question or needs an approval |
| `run_completed` | the reply is done; `data.text` is authoritative |
| `run_failed`, `run_cancelled` | the reply failed or was stopped |

## App Tools

The agent's tools live in the app, in `app/lib/agent-tools.server.ts`, served at the reserved path
`/__camelai/agent-tools`. camelAI checks that every call comes from this app's own agent (camelRun signs each call)
and gives `run` the verified identity. Private apps receive tool calls too.

```ts
const tools: Record<string, Tool> = defineTools({
  lookup_order: {
    description: "Find one of the signed-in customer's orders by number: status, items, and ship date.",
    inputSchema: {
      type: "object",
      properties: { orderNumber: { type: "string", description: "The order number, like A-1234" } },
      required: ["orderNumber"],
      additionalProperties: false,
    },
    async run(args, { env, identity }) {
      const orderNumber = String(args.orderNumber);
      const order = await findOrder(env, identity.subject, orderNumber); // scoped by identity, not by arguments
      if (!order) throw new Error(`No order ${orderNumber} for this customer.`);
      return order;
    },
  },
});
```

- `args` arrive as untyped JSON: the handler checks `required` and `additionalProperties: false`; check types and
  values yourself.
- `identity` is `{ agent, subject, actor, context, runId, toolCallId, approval, origin }`: the agent's key, its
  `toolIdentity.subject` (its key again when it has none), who sent the message, and your `toolIdentity.context`.
  Authorize from it. `origin` says where the turn came from; it is null in app chats.
- Return JSON the model can read (keep it small). Throw an `Error` whose message tells the model what went wrong;
  it reads it and can recover.
- The model sees tools as `app__<name>`; add each tool's label to `app/lib/agent-tool-labels.ts`.
- To require a person's approval before a tool runs, add `approvalRequired: ["app__issue_refund"]` to the agent. The
  chat shows Approve and Decline. A call a person approved carries `identity.approval` (`{ input, by, at }`; null
  otherwise), so a sensitive tool can refuse to run without it.

Built-ins (`builtins`): `web_search`, `web_fetch`, `files` (the agent's own private files), `codemode` (the model
writes JavaScript that calls its tools: good for many tool calls or data work), `images` (render SVG to PNG),
`human` (the agent may ask the user a question), `tool_search`. Not available to apps yet: `bash`, `browser`,
`delegate`, `workflows`, `skills`, definitions, repos, schedules, files attached to a message, and manual or idle
compaction (camelRun compacts long conversations during replies on its own). Do not build around them.

## Structured Results

For an agent result the app processes, pass `outputSchema` (JSON Schema) to `agent.run(prompt, { outputSchema })`
and read `run.output`. An agent can also work in the background for a page: upsert an agent keyed by the record
(`triage-${ticket.id}`), `submit`, and read the outcome with `agent.getRun(runId)`.

## Costs and Abuse

Agent usage is charged to the workspace's camelAI credits, or to the organization's own provider key when it has one.
With no credits left, `submit` fails with `credits_exhausted`: show the message. A public app lets anyone spend the
workspace's credits: for public agents, add sign-in or a per-visitor limit, and keep `spendLimitUsd` tight.

## Single Model Calls

For one model call that is not a conversation (summarize a document, classify, extract fields, draft a paragraph),
use the virtual `AI` binding. Declare it in `wrangler.jsonc`:

```jsonc
{ "ai": { "binding": "AI" } }
```

```ts
const result = await context.cloudflare.env.AI.run("auto", {
  messages: [
    { role: "system", content: "Summarize the ticket in two sentences." },
    { role: "user", content: ticketText },
  ],
});
```

Model tiers are `cheap`, `fast`, `auto` and `smart`; default to `auto`. Do not set `max_tokens` without a real output
constraint, because reasoning tokens share that budget. When the feature grows into a conversation, tools, or several
steps, move it to a camelRun agent.

## Image Generation

Deployed apps receive the virtual `CAMELAI` service automatically. Do not add a `camelai`, `cam-el-ai`, or
placeholder `services` entry to `wrangler.jsonc`. Use the service instead of calling media providers directly:

```ts
const image = await context.cloudflare.env.CAMELAI.generateImage(
  "Editorial illustration of ...",
);

const transcript = await context.cloudflare.env.CAMELAI.transcribeAudio({
  path: "uploads/interview.ogg",
});
```

On camelAI deploys, virtual bindings are rewritten to workspace-scoped platform services. Never embed provider or
camelRun credentials.
