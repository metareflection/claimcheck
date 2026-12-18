import Anthropic from '@anthropic-ai/sdk';
import AnthropicVertex from '@anthropic-ai/vertex-sdk';
import { AnthropicBedrock, AnthropicBedrockMantle } from '@anthropic-ai/bedrock-sdk';

let client;
let legacyBedrockClient;
let strictDisallowed = false;
let totalInput = 0;
let totalOutput = 0;
let vertexConfig = null;
let bedrockConfig = null;
let openaiConfig = null;

/**
 * Configure the API client to use Vertex AI.
 * Must be called before any API calls if Vertex is desired.
 * @param {{ projectId: string, region?: string }} config
 */
export function configureVertex(config) {
  vertexConfig = config;
  bedrockConfig = null;
  openaiConfig = null;
  client = null; // reset so next getClient() picks up the new config
}

/**
 * Configure the API client to use AWS Bedrock.
 * Must be called before any API calls if Bedrock is desired.
 * Credentials come from the standard AWS credential chain
 * (env vars, ~/.aws/credentials, SSO, IMDS).
 * @param {{ region?: string }} config
 */
export function configureBedrock(config) {
  bedrockConfig = config ?? {};
  vertexConfig = null;
  openaiConfig = null;
  client = null;
  legacyBedrockClient = null;
}

/**
 * Configure the API client to use the OpenAI Chat Completions API.
 * Reads OPENAI_API_KEY and OPENAI_BASE_URL from env unless provided.
 * @param {{ apiKey?: string, baseURL?: string }} [config]
 */
export function configureOpenAI(config) {
  openaiConfig = {
    apiKey: config?.apiKey ?? process.env.OPENAI_API_KEY,
    baseURL: (config?.baseURL ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/, ''),
  };
  vertexConfig = null;
  bedrockConfig = null;
  client = null;
  legacyBedrockClient = null;
}

// Bedrock serves Claude through two integrations: bedrock-runtime InvokeModel, with
// inference-profile IDs (`us.anthropic.claude-sonnet-5-5`,
// `us.anthropic.claude-haiku-4-5-20251001-v1:0`) or ARNs, and the Messages-API
// ("Mantle") endpoint, with bare `anthropic.`-prefixed IDs. Which models an account
// can reach on each differs, so route by ID shape.
function isLegacyBedrockModel(model) {
  return /^(arn:|[a-z]+\.anthropic\.)/.test(model) || /-v\d+:\d+$/.test(model);
}

function getClient(model) {
  if (bedrockConfig && isLegacyBedrockModel(model)) {
    legacyBedrockClient ??= new AnthropicBedrock({
      awsRegion: bedrockConfig.region ?? 'us-east-1',
    });
    return legacyBedrockClient;
  }
  if (!client) {
    if (vertexConfig) {
      client = new AnthropicVertex({
        projectId: vertexConfig.projectId,
        region: vertexConfig.region ?? 'global',
      });
    } else if (bedrockConfig) {
      client = new AnthropicBedrockMantle({
        awsRegion: bedrockConfig.region ?? 'us-east-1',
      });
    } else {
      client = new Anthropic();
    }
  }
  return client;
}

// Claude 3.x / 4.x accept forced tool_choice with thinking off by default. Newer
// models think by default, and Opus 5.5 / Sonnet 5.5 / Fable 5.1 reject forced
// tool_choice outright, so for those we use `auto` + strict tool use and check
// that the call happened.
function isLegacyGeneration(model) {
  return /claude-3|(opus|sonnet|haiku)-4(-|@|$)/.test(model);
}

// Only Claude 4.6 and earlier accept a non-default temperature.
function supportsTemperature(model) {
  if (/claude-3/.test(model)) return true;
  const m = model.match(/(?:opus|sonnet|haiku)-4(?:-(\d+))?/);
  if (!m) return false;
  const minor = m[1] && m[1].length < 8 ? Number(m[1]) : 0; // 8 digits: a date (4.0)
  return minor <= 6;
}

// Strict tool use requires additionalProperties: false on every object.
function strictSchema(schema) {
  if (Array.isArray(schema)) return schema.map(strictSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out = Object.fromEntries(Object.entries(schema).map(([k, v]) => [k, strictSchema(v)]));
  if (out.type === 'object') out.additionalProperties = false;
  return out;
}

// GPT-4 / GPT-3.5 accept temperature: 0; reasoning and GPT-5+ models reject non-default temperature.
function openaiSupportsTemperature(model) {
  return /^gpt-(3\.5|4)/i.test(model);
}

async function callOpenAIWithTool({ model, prompt, tool, system, verbose, maxTokens }, options = {}) {
  const apiKey = openaiConfig.apiKey || process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error('OpenAI backend requires OPENAI_API_KEY env var');
  }

  if (verbose) {
    console.error(`[api/openai] model=${model} tool=${tool.name} prompt_len=${prompt.length}`);
  }

  const supportsTemp = openaiSupportsTemperature(model);
  const maxCompletionTokens = options.maxTokens ?? (supportsTemp ? (maxTokens ?? 4096) : Math.max(maxTokens ?? 4096, 16000));
  const messages = [
    ...(system ? [{ role: 'system', content: system }] : []),
    { role: 'user', content: prompt },
  ];

  const makeTool = (useStrict) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: useStrict ? strictSchema(tool.input_schema) : tool.input_schema,
      ...(useStrict ? { strict: true } : {}),
    },
  });

  const body = {
    model,
    max_completion_tokens: maxCompletionTokens,
    ...(supportsTemp ? { temperature: 0 } : {}),
    tools: [makeTool(!strictDisallowed)],
    tool_choice: { type: 'function', function: { name: tool.name } },
    parallel_tool_calls: false,
    messages,
  };

  async function post(payload) {
    const res = await fetch(`${openaiConfig.baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`OpenAI API error (${res.status}): ${text.slice(0, 500)}`);
    }
    if (!res.ok) {
      const err = new Error(`OpenAI API error (${res.status}): ${data?.error?.message ?? text.slice(0, 500)}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  for (let attempt = 0; ; attempt++) {
    let data;
    for (;;) {
      try {
        data = await post(body);
        break;
      } catch (e) {
        if (e?.status === 400 && body.tools[0].function.strict && /strict|additionalProperties|schema/i.test(e.message)) {
          if (verbose) console.error('[api/openai] strict tool use disallowed; retrying without it');
          strictDisallowed = true;
          body.tools = [makeTool(false)];
          continue;
        }
        if (e?.status === 400 && typeof body.tool_choice === 'object' && /tool_choice/i.test(e.message)) {
          if (verbose) console.error('[api/openai] forced tool_choice disallowed; retrying with auto');
          body.tool_choice = 'auto';
          continue;
        }
        if (e?.status === 400 && 'parallel_tool_calls' in body && /parallel_tool_calls/i.test(e.message)) {
          if (verbose) console.error('[api/openai] parallel_tool_calls disallowed; retrying without it');
          delete body.parallel_tool_calls;
          continue;
        }
        throw e;
      }
    }

    const usage = data.usage ?? {};
    totalInput += usage.prompt_tokens ?? 0;
    totalOutput += usage.completion_tokens ?? 0;

    const choice = data.choices?.[0];
    if (!choice) {
      throw new Error(`OpenAI API returned no choices for model ${model}`);
    }

    if (verbose) {
      console.error(`[api/openai] usage: input=${usage.prompt_tokens ?? 0} output=${usage.completion_tokens ?? 0} finish=${choice.finish_reason}`);
    }

    if (choice.message?.refusal) {
      throw new Error(`Model ${model} refused the request: ${choice.message.refusal}`);
    }

    if (choice.finish_reason === 'length') {
      throw new Error(`Model ${model} reached max_completion_tokens=${body.max_completion_tokens} before completing its response`);
    }

    const matchingCalls = (choice.message?.tool_calls ?? []).filter(tc => tc.function?.name === tool.name);
    if (matchingCalls.length > 1) {
      throw new Error(`Expected a single ${tool.name} tool call, got ${matchingCalls.length}`);
    }
    if (matchingCalls.length === 1) {
      const input = JSON.parse(matchingCalls[0].function.arguments);
      return { type: 'tool_use', name: tool.name, input };
    }

    if (attempt >= 1) {
      throw new Error(`Expected ${tool.name} tool call (finish_reason=${choice.finish_reason}), got no matching tool_call`);
    }
    body.messages = [
      ...body.messages,
      choice.message,
      { role: 'user', content: `Call the ${tool.name} tool now with your answer.` },
    ];
  }
}

/**
 * Call the configured LLM API with a single tool and return its tool_use block.
 * Guarantees structured JSON output matching the tool's input_schema.
 * Options supply user overrides for the per-call defaults.
 */
export async function callWithTool({ model, prompt, tool, toolChoice, system, verbose, maxTokens }, options = {}) {
  if (options.maxTokens != null && (!Number.isSafeInteger(options.maxTokens) || options.maxTokens <= 0)) {
    throw new Error('maxTokens must be a positive integer');
  }
  if (openaiConfig) {
    return callOpenAIWithTool({ model, prompt, tool, system, verbose, maxTokens }, options);
  }
  if (bedrockConfig && model.startsWith('claude-')) model = `anthropic.${model}`;
  const anthropic = getClient(model);

  if (verbose) {
    console.error(`[api] model=${model} tool=${tool.name} prompt_len=${prompt.length}`);
  }

  const legacy = isLegacyGeneration(model);
  const params = {
    model,
    // Allow room for thinking by default, but honor an explicit limit.
    max_tokens: options.maxTokens ?? (legacy ? (maxTokens ?? 4096) : Math.max(maxTokens ?? 4096, 16000)),
    ...(supportsTemperature(model) ? { temperature: 0 } : {}),
    tools: [legacy || strictDisallowed ? tool : { ...tool, input_schema: strictSchema(tool.input_schema), strict: true }],
    tool_choice: legacy ? toolChoice : { type: 'auto' },
    ...(system ? { system } : {}),
    messages: [{ role: 'user', content: prompt }],
  };

  // With tool_choice auto the call isn't guaranteed: nudge once if it's missing.
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await anthropic.messages.create(params);
    } catch (e) {
      // Some org policies (e.g. Vertex's allowedPartnerModelFeatures) disallow strict
      // tool use ("structured_outputs"); drop it for the rest of the run.
      if (e?.status !== 400 || !params.tools[0].strict || !/structured_outputs|strict/i.test(e.message)) throw e;
      if (verbose) console.error('[api] strict tool use disallowed; retrying without it');
      strictDisallowed = true;
      params.tools = [tool];
      response = await anthropic.messages.create(params);
    }

    totalInput += response.usage.input_tokens;
    totalOutput += response.usage.output_tokens;

    if (verbose) {
      console.error(`[api] usage: input=${response.usage.input_tokens} output=${response.usage.output_tokens} stop=${response.stop_reason}`);
    }

    if (response.stop_reason === 'refusal') {
      const d = response.stop_details;
      throw new Error(`Model ${model} refused the request${d?.category ? ` (${d.category})` : ''}${d?.explanation ? `: ${d.explanation}` : ''}`);
    }

    if (response.stop_reason === 'max_tokens') {
      throw new Error(`Model ${model} reached max_tokens=${params.max_tokens} before completing its response`);
    }

    const toolUseBlock = response.content.find(b => b.type === 'tool_use' && b.name === tool.name);
    if (toolUseBlock) return toolUseBlock;

    if (legacy || attempt >= 1 || response.stop_reason !== 'end_turn') {
      throw new Error(`Expected ${tool.name} tool_use response (stop_reason=${response.stop_reason}), got: ${response.content.map(b => b.type).join(', ')}`);
    }
    params.messages = [
      ...params.messages,
      { role: 'assistant', content: response.content },
      { role: 'user', content: `Call the ${tool.name} tool now with your answer.` },
    ];
  }
}

export function getTokenUsage() {
  return { input: totalInput, output: totalOutput };
}

export function resetTokenUsage() {
  totalInput = 0;
  totalOutput = 0;
}
