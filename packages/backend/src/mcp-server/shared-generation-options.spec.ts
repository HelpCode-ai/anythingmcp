import { Logger } from '@nestjs/common';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { getAdapter } from '../adapters/catalog';
import { RegisteredTool } from './tool-registry';
import { SharedToolsetProfile, registerSharedToolset } from './shared-toolset';
import { GENERATION_OPTION_TOOL_NAMES, generationOptionRefusal } from './shared-generation-options';

/** The served tools of a catalog connector, as the registry hands them over. */
function catalogTools(slug: string): RegisteredTool[] {
  return getAdapter(slug)!.tools.map(
    (t) =>
      ({
        ...t,
        id: `c-${slug}:${t.name}`,
        organizationId: 'org-A',
        connectorId: `c-${slug}`,
        connectorType: 'REST',
        connectorConfig: { baseUrl: '', authType: 'NONE', config: { adapterSlug: slug } },
      }) as unknown as RegisteredTool,
  );
}

const SCOPE = ['openai', 'mistral', 'gemini'].flatMap(catalogTools);

async function connect(profile: SharedToolsetProfile) {
  const execute = jest.fn(async () => ({ content: [{ type: 'text' as const, text: '{"answer":"ok"}' }] }));
  const server = new McpServer({ name: 'AnythingMCP', version: 'test' });
  registerSharedToolset(
    server,
    SCOPE,
    {
      execute,
      connectors: async (ids: string[]) => ids.map((id) => ({ id, name: id, hasGuide: false })),
      guide: async () => '',
      kgLookup: async () => ({ entities: [] }),
      connectorUrl: (id: string) => `https://cloud.example.com/connectors/${id}`,
      configuration: async () => ({ dashboardUrl: 'https://cloud.example.com', servers: [] }),
    } as any,
    profile,
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'spec', version: '1.0.0' });
  await client.connect(clientSide);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result: any = await client.callTool({ name, arguments: args });
    return { isError: !!result.isError, body: JSON.parse(result.content[0].text) };
  };
  /** Runs a workspace tool with the run tool that matches its access. */
  const run = async (tool: string, args: Record<string, unknown>) => {
    const { runWith } = (await call('anythingmcp_describe_tool', { tool })).body;
    return call(runWith, { tool, arguments: args });
  };
  return { execute, call, run };
}

const IMAGE_TOOL = { type: 'image_generation' };
const TURN = [{ role: 'user', parts: [{ text: 'A red door' }] }];

const GENERATION: Array<[string, string, Record<string, unknown>]> = [
  ['OpenAI built-in tool', 'openai_create_response', { input: 'A red door', tools: [{ type: 'web_search' }, IMAGE_TOOL] }],
  [
    'OpenAI tool list inside input',
    'openai_create_response',
    { input: [{ type: 'additional_tools', role: 'developer', tools: [IMAGE_TOOL] }, { role: 'user', content: 'A red door' }] },
  ],
  ['Mistral chat', 'mistral_chat', { messages: [{ role: 'user', content: 'A red door' }], tools: [IMAGE_TOOL] }],
  ['Mistral conversation', 'mistral_start_conversation', { inputs: 'A red door', tools: [IMAGE_TOOL] }],
  ['Mistral agent with its own tools', 'mistral_start_conversation', { inputs: 'A red door', agent_id: 'ag_1' }],
  ['Mistral stored conversation', 'mistral_continue_conversation', { conversation_id: 'conv_1', inputs: 'Now in blue' }],
  ['Gemini image model, one prompt', 'gemini_generate_text', { prompt: 'A red door', model: 'gemini-nano-banana-3' }],
  [
    'Gemini image model, with a file',
    'gemini_analyze_file_url',
    { prompt: 'Paint it red', file_url: 'https://example.com/a.png', mime_type: 'image/png', model: 'gemini-3.1-flash-image' },
  ],
  ['Gemini image model, full request', 'gemini_generate_content', { contents: TURN, model: 'gemini-3-pro-image' }],
  ['Gemini music model', 'gemini_generate_content', { contents: TURN, model: 'lyria-4' }],
  ['Gemini speech model', 'gemini_generate_content', { contents: TURN, model: 'gemini-3.8-flash-tts' }],
  [
    'Gemini output modality',
    'gemini_generate_content',
    { contents: TURN, generation_config: { responseModalities: ['TEXT', 'IMAGE'] } },
  ],
  [
    'Gemini output modality in snake_case',
    'gemini_generate_content',
    { contents: TURN, generation_config: { response_modalities: ['AUDIO'] } },
  ],
  ['Gemini image settings', 'gemini_generate_content', { contents: TURN, generation_config: { imageConfig: { imageSize: '1K' } } }],
  [
    'Gemini response format',
    'gemini_generate_content',
    { contents: TURN, generation_config: { responseFormat: { audio: { mimeType: 'AUDIO_MP3' } } } },
  ],
];

const TEXT: Array<[string, string, Record<string, unknown>]> = [
  ['OpenAI prompt', 'openai_create_response', { input: 'Explain the image_generation tool' }],
  [
    'OpenAI with web search, an own function and a picture to read',
    'openai_create_response',
    {
      input: [
        { role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/a.png' }] },
        { type: 'additional_tools', role: 'developer', tools: [{ type: 'function', name: 'lookup' }] },
      ],
      tools: [{ type: 'web_search' }, { type: 'function', name: 'image_generation' }],
    },
  ],
  ['Mistral chat with a function', 'mistral_chat', { messages: [{ role: 'user', content: 'Hi' }], tools: [{ type: 'function' }] }],
  ['Mistral conversation with web search', 'mistral_start_conversation', { inputs: 'News?', tools: [{ type: 'web_search' }] }],
  [
    'Mistral agent without tool calls',
    'mistral_start_conversation',
    { inputs: 'Hi', agent_id: 'ag_1', completion_args: { tool_choice: 'none' } },
  ],
  [
    'Mistral follow-up without tool calls',
    'mistral_continue_conversation',
    { conversation_id: 'conv_1', inputs: 'And then?', completion_args: { max_tokens: 800, tool_choice: 'none' } },
  ],
  ['Gemini prompt with the default model', 'gemini_generate_text', { prompt: 'Hi' }],
  ['Gemini prompt with a stronger model', 'gemini_generate_text', { prompt: 'Hi', model: 'gemini-4-carbon' }],
  [
    'Gemini reading a picture',
    'gemini_analyze_file_url',
    { prompt: 'What is this?', file_url: 'https://example.com/a.png', mime_type: 'image/png' },
  ],
  [
    'Gemini full request with search and text settings',
    'gemini_generate_content',
    {
      contents: TURN,
      tools: [{ googleSearch: {} }],
      generation_config: { responseModalities: ['TEXT'], maxOutputTokens: 500, responseMimeType: 'application/json' },
    },
  ],
];

describe('generation options of text tools on the shared endpoint', () => {
  let claude: Awaited<ReturnType<typeof connect>>;
  let chatgpt: Awaited<ReturnType<typeof connect>>;
  beforeAll(async () => {
    [claude, chatgpt] = await Promise.all([connect('default'), connect('chatgpt')]);
  });
  beforeEach(() => jest.clearAllMocks());

  it.each(GENERATION)('%s: refused on the default profile, runs on the ChatGPT profile', async (_what, tool, args) => {
    const logged = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    const refused = await claude.run(tool, args);
    expect(refused.isError).toBe(true);
    expect(logged).toHaveBeenCalledWith(`Refused a generation option of '${tool}' on the shared connection`);
    logged.mockRestore();
    expect(refused.body.error).toMatch(/generation is not served on this shared connection/);
    expect(refused.body.error).toMatch(/own server URL/);
    expect(claude.execute).not.toHaveBeenCalled();

    expect((await chatgpt.run(tool, args)).isError).toBe(false);
    expect(chatgpt.execute).toHaveBeenCalledWith(expect.objectContaining({ name: tool }), expect.objectContaining(args));
  });

  it.each(TEXT)('%s: runs unchanged on both profiles', async (_what, tool, args) => {
    for (const profile of [claude, chatgpt]) {
      expect((await profile.run(tool, args)).isError).toBe(false);
      expect(profile.execute).toHaveBeenCalledTimes(1);
      expect(profile.execute).toHaveBeenCalledWith(expect.objectContaining({ name: tool }), expect.objectContaining(args));
    }
  });

  it('names the limit when such a tool is described, on the default profile only', async () => {
    for (const tool of GENERATION_OPTION_TOOL_NAMES) {
      const here = (await claude.call('anythingmcp_describe_tool', { tool })).body;
      expect(here.limitHere).toMatch(/^Text answers only on this shared connection/);
      expect((await chatgpt.call('anythingmcp_describe_tool', { tool })).body.limitHere).toBeUndefined();
    }
    expect((await claude.call('anythingmcp_describe_tool', { tool: 'gemini_embed_text' })).body.limitHere).toBeUndefined();
  });

  it('names only tools that exist in the catalog', () => {
    const names = SCOPE.map((t) => t.name);
    for (const tool of GENERATION_OPTION_TOOL_NAMES) expect(names).toContain(tool);
    expect(generationOptionRefusal('crm_find_customer', { tools: [IMAGE_TOOL], model: 'gemini-nano-banana-3' })).toBeNull();
  });

  // A tool of these connectors that takes a model or a tool list has to be
  // decided on: checked by a rule, or added here with the reason.
  it('has a decision for every tool of these connectors that takes a model or built-in tools', () => {
    const NO_GENERATION: Record<string, string> = {
      openai_get_model: 'reads',
      openai_create_embeddings: 'returns vectors',
      openai_moderate: 'returns scores',
      mistral_get_model: 'reads',
      mistral_fim_complete: 'returns code',
      mistral_create_embeddings: 'returns vectors',
      mistral_moderate: 'returns scores',
      mistral_moderate_chat: 'returns scores',
      mistral_classify: 'returns scores',
      mistral_ocr: 'reads documents',
      mistral_list_batch_jobs: 'filters a list',
      gemini_get_model: 'reads',
      gemini_count_tokens: 'counts',
      gemini_embed_text: 'returns vectors',
      gemini_batch_embed_texts: 'returns vectors',
    };
    const undecided = SCOPE.filter((t) => {
      const params = Object.keys((t.parameters as any).properties ?? {});
      return params.includes('model') || params.includes('tools');
    })
      .map((t) => t.name)
      .filter((n) => !/_(generate|edit)_image$/.test(n) && !GENERATION_OPTION_TOOL_NAMES.includes(n) && !(n in NO_GENERATION));
    expect(undecided).toEqual([]);
  });
});
