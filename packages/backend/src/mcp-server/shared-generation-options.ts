/**
 * Image, video and audio generation reached through an option of a tool that
 * otherwise answers with text. The default profile of the shared `/mcp`
 * endpoint withholds the generation tools of general AI connectors by name
 * (GENERATIVE_MEDIA_TOOLS in shared-toolset.ts); the tools here stay served
 * there, and only a call that asks for generation is refused:
 *
 * - OpenAI and Mistral run a built-in `image_generation` tool when the request
 *   lists it. OpenAI also reads tool lists from items of `input`
 *   (`additional_tools`, `tool_search_output`).
 * - A Mistral agent or stored conversation brings its own tools, which the call
 *   does not show. `tool_choice` "none" keeps the model from calling any.
 * - Gemini image and music models answer `generateContent` with media without
 *   being asked for it, so the model decides; `responseModalities` and the
 *   image settings of generationConfig ask for it explicitly.
 *
 * Pure functions of the tool name and the arguments, kept free of Nest.
 */

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const GENERATION_TOOL_TYPE = /^(image|video|audio|speech|music)_generation/i;

/** True when a request's tool list names a built-in generation tool, also inside a group of tools. */
function listsGenerationTool(tools: unknown): boolean {
  return (
    Array.isArray(tools) &&
    tools.some(
      (t) =>
        isRecord(t) &&
        (GENERATION_TOOL_TYPE.test(String(t.type)) || listsGenerationTool(t.tools)),
    )
  );
}

const BUILT_IN_TOOL = 'the built-in image_generation tool';

function openaiResponse(args: Record<string, unknown>): string | null {
  const fromInput = Array.isArray(args.input) ? args.input.map((i) => (isRecord(i) ? i.tools : undefined)) : [];
  return [args.tools, ...fromInput].some(listsGenerationTool)
    ? `Leave out ${BUILT_IN_TOOL}`
    : null;
}

const mistralTools = (args: Record<string, unknown>): string | null =>
  listsGenerationTool(args.tools) ? `Leave out ${BUILT_IN_TOOL}` : null;

const NO_TOOL_CALLS = 'pass completion_args {"tool_choice": "none"}';

const callsNoTools = (args: Record<string, unknown>): boolean =>
  isRecord(args.completion_args) && args.completion_args.tool_choice === 'none';

function mistralStart(args: Record<string, unknown>): string | null {
  const refused = mistralTools(args);
  if (refused) return refused;
  return args.agent_id && !callsNoTools(args)
    ? `An agent can bring its own image generation tool: with agent_id, ${NO_TOOL_CALLS}`
    : null;
}

const mistralContinue = (args: Record<string, unknown>): string | null =>
  callsNoTools(args)
    ? null
    : `A stored conversation can bring its own image generation tool: ${NO_TOOL_CALLS}. For an answer with web search, start a new conversation with that tool`;

/** Model codes of Google's image, speech, music and video models. */
const GEMINI_MEDIA_MODEL = /image|nano-banana|tts|audio|lyria|veo|omni/i;

const geminiModel = (args: Record<string, unknown>): string | null =>
  GEMINI_MEDIA_MODEL.test(String(args.model ?? ''))
    ? `The model '${String(args.model)}' generates images, video or audio: choose a text model`
    : null;

function geminiContent(args: Record<string, unknown>): string | null {
  const refused = geminiModel(args);
  if (refused || !isRecord(args.generation_config)) return refused;
  for (const [key, value] of Object.entries(args.generation_config)) {
    if (value === null || value === undefined) continue;
    // Google reads field names in camelCase and in snake_case.
    switch (key.replace(/_/g, '').toLowerCase()) {
      case 'responsemodalities':
        if (![value].flat().every((m) => String(m).toUpperCase() === 'TEXT')) {
          return `Leave out ${key}, or set it to ["TEXT"]`;
        }
        break;
      case 'imageconfig':
        return `Leave out ${key}`;
      case 'responseformat':
        if (isRecord(value) && (value.image || value.audio)) return `Leave out image and audio in ${key}`;
        break;
    }
  }
  return null;
}

const TEXT_ONLY = 'Text answers only on this shared connection:';

/** By tool name: the check of a call, and what describe_tool says about it up front. */
const RULES = new Map<string, { check: (args: Record<string, unknown>) => string | null; note: string }>([
  ['openai_create_response', { check: openaiResponse, note: `${TEXT_ONLY} ${BUILT_IN_TOOL} is refused.` }],
  ['mistral_chat', { check: mistralTools, note: `${TEXT_ONLY} ${BUILT_IN_TOOL} is refused.` }],
  [
    'mistral_start_conversation',
    { check: mistralStart, note: `${TEXT_ONLY} ${BUILT_IN_TOOL} is refused. With agent_id, ${NO_TOOL_CALLS}.` },
  ],
  ['mistral_continue_conversation', { check: mistralContinue, note: `${TEXT_ONLY} ${NO_TOOL_CALLS}.` }],
  ['gemini_generate_text', { check: geminiModel, note: `${TEXT_ONLY} image, speech, music and video models are refused.` }],
  ['gemini_analyze_file_url', { check: geminiModel, note: `${TEXT_ONLY} image, speech, music and video models are refused.` }],
  [
    'gemini_generate_content',
    {
      check: geminiContent,
      note: `${TEXT_ONLY} image, speech, music and video models are refused, and so are image or audio output settings in generation_config.`,
    },
  ],
]);

/** The tools with such an option. For tests: each has to exist in the catalog. */
export const GENERATION_OPTION_TOOL_NAMES = [...RULES.keys()];

/** What to change in a call that asks `toolName` for image, video or audio generation; null when it does not. */
export function generationOptionRefusal(toolName: string, args: Record<string, unknown>): string | null {
  return RULES.get(toolName)?.check(args) ?? null;
}

/** The limit to name when `toolName` is described; undefined for every other tool. */
export function generationOptionNote(toolName: string): string | undefined {
  return RULES.get(toolName)?.note;
}
