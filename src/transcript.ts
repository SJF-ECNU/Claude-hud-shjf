import * as fs from 'fs';
import * as readline from 'readline';
import type { TranscriptData, ToolEntry, AgentEntry, TodoItem, TranscriptLine, ContentBlock } from './types.js';

const DEBUG = process.env.DEBUG?.includes('claude-hud') || process.env.DEBUG === '*';

/** In-memory cache for transcript parsing results */
interface TranscriptCache {
  mtime: number;
  data: TranscriptData;
}

let transcriptCache: TranscriptCache | null = null;

export async function parseTranscript(transcriptPath: string): Promise<TranscriptData> {
  if (!transcriptPath) {
    return createEmptyTranscriptData();
  }

  // Check cache validity using file mtime
  const cachedResult = getFromCache(transcriptPath);
  if (cachedResult) {
    return cachedResult;
  }

  if (!fs.existsSync(transcriptPath)) {
    transcriptCache = null;
    return createEmptyTranscriptData();
  }

  const result = await parseTranscriptFile(transcriptPath);

  // Update cache
  try {
    const stats = fs.statSync(transcriptPath);
    transcriptCache = {
      mtime: stats.mtimeMs,
      data: result,
    };
    if (DEBUG) {
      console.error(`[claude-hud:transcript] Parsed ${transcriptPath}, tokens: ${result.sessionTokens.totalTokens}`);
    }
  } catch {
    // Ignore stat errors, cache is best-effort
  }

  return result;
}

function createEmptyTranscriptData(): TranscriptData {
  return {
    tools: [],
    agents: [],
    todos: [],
    sessionTokens: {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      totalTokens: 0,
    },
  };
}

function getFromCache(transcriptPath: string): TranscriptData | null {
  if (!transcriptCache) {
    return null;
  }

  try {
    const stats = fs.statSync(transcriptPath);
    if (stats.mtimeMs === transcriptCache.mtime) {
      if (DEBUG) {
        console.error(`[claude-hud:transcript] Cache hit for ${transcriptPath}`);
      }
      return transcriptCache.data;
    }
  } catch {
    // File no longer exists or stat failed, invalidate cache
  }

  // Cache miss or file changed
  transcriptCache = null;
  if (DEBUG) {
    console.error(`[claude-hud:transcript] Cache miss for ${transcriptPath}`);
  }
  return null;
}

async function parseTranscriptFile(transcriptPath: string): Promise<TranscriptData> {
  const result = createEmptyTranscriptData();

  const toolMap = new Map<string, ToolEntry>();
  const agentMap = new Map<string, AgentEntry>();
  let latestTodos: TodoItem[] = [];
  const taskIdToIndex = new Map<string, number>();
  let latestSlug: string | undefined;
  let customTitle: string | undefined;

  try {
    const fileStream = fs.createReadStream(transcriptPath);
    const rl = readline.createInterface({
      input: fileStream,
      crlfDelay: Infinity,
    });

    for await (const line of rl) {
      if (!line.trim()) continue;

      try {
        const entry = JSON.parse(line) as TranscriptLine;
        if (entry.type === 'custom-title' && typeof entry.customTitle === 'string') {
          customTitle = entry.customTitle;
        } else if (typeof entry.slug === 'string') {
          latestSlug = entry.slug;
        }
        processEntry(entry, toolMap, agentMap, taskIdToIndex, latestTodos, result);
      } catch {
        // Skip malformed lines
      }
    }
  } catch {
    // Return partial results on error
  }

  result.tools = Array.from(toolMap.values()).slice(-20);
  result.agents = Array.from(agentMap.values()).slice(-10);
  result.todos = latestTodos;
  result.sessionName = customTitle ?? latestSlug;

  // Calculate total tokens
  result.sessionTokens.totalTokens =
    result.sessionTokens.inputTokens +
    result.sessionTokens.outputTokens +
    result.sessionTokens.cacheCreationInputTokens +
    result.sessionTokens.cacheReadInputTokens;

  return result;
}

function processEntry(
  entry: TranscriptLine,
  toolMap: Map<string, ToolEntry>,
  agentMap: Map<string, AgentEntry>,
  taskIdToIndex: Map<string, number>,
  latestTodos: TodoItem[],
  result: TranscriptData
): void {
  const timestamp = entry.timestamp ? new Date(entry.timestamp) : new Date();

  if (!result.sessionStart && entry.timestamp) {
    result.sessionStart = timestamp;
  }

  // Accumulate token usage from assistant messages (includes subagent tokens)
  const usage = entry.message?.usage;
  if (usage) {
    if (typeof usage.input_tokens === 'number') {
      result.sessionTokens.inputTokens += usage.input_tokens;
    }
    if (typeof usage.output_tokens === 'number') {
      result.sessionTokens.outputTokens += usage.output_tokens;
    }
    if (typeof usage.cache_creation_input_tokens === 'number') {
      result.sessionTokens.cacheCreationInputTokens += usage.cache_creation_input_tokens;
    }
    if (typeof usage.cache_read_input_tokens === 'number') {
      result.sessionTokens.cacheReadInputTokens += usage.cache_read_input_tokens;
    }
  }

  const content = entry.message?.content;
  if (!content || !Array.isArray(content)) return;

  for (const block of content) {
    if (block.type === 'tool_use' && block.id && block.name) {
      const toolEntry: ToolEntry = {
        id: block.id,
        name: block.name,
        target: extractTarget(block.name, block.input),
        status: 'running',
        startTime: timestamp,
      };

      if (block.name === 'Task') {
        const input = block.input as Record<string, unknown>;
        const agentEntry: AgentEntry = {
          id: block.id,
          type: (input?.subagent_type as string) ?? 'unknown',
          model: (input?.model as string) ?? undefined,
          description: (input?.description as string) ?? undefined,
          status: 'running',
          startTime: timestamp,
        };
        agentMap.set(block.id, agentEntry);
      } else if (block.name === 'TodoWrite') {
        const input = block.input as { todos?: TodoItem[] };
        if (input?.todos && Array.isArray(input.todos)) {
          latestTodos.length = 0;
          taskIdToIndex.clear();
          latestTodos.push(...input.todos);
        }
      } else if (block.name === 'TaskCreate') {
        const input = block.input as Record<string, unknown>;
        const subject = typeof input?.subject === 'string' ? input.subject : '';
        const description = typeof input?.description === 'string' ? input.description : '';
        const content = subject || description || 'Untitled task';
        const status = normalizeTaskStatus(input?.status) ?? 'pending';
        latestTodos.push({ content, status });

        const rawTaskId = input?.taskId;
        const taskId = typeof rawTaskId === 'string' || typeof rawTaskId === 'number'
          ? String(rawTaskId)
          : block.id;
        if (taskId) {
          taskIdToIndex.set(taskId, latestTodos.length - 1);
        }
      } else if (block.name === 'TaskUpdate') {
        const input = block.input as Record<string, unknown>;
        const index = resolveTaskIndex(input?.taskId, taskIdToIndex, latestTodos);
        if (index !== null) {
          const status = normalizeTaskStatus(input?.status);
          if (status) {
            latestTodos[index].status = status;
          }

          const subject = typeof input?.subject === 'string' ? input.subject : '';
          const description = typeof input?.description === 'string' ? input.description : '';
          const content = subject || description;
          if (content) {
            latestTodos[index].content = content;
          }
        }
      } else {
        toolMap.set(block.id, toolEntry);
      }
    }

    if (block.type === 'tool_result' && block.tool_use_id) {
      const tool = toolMap.get(block.tool_use_id);
      if (tool) {
        tool.status = block.is_error ? 'error' : 'completed';
        tool.endTime = timestamp;
      }

      const agent = agentMap.get(block.tool_use_id);
      if (agent) {
        agent.status = 'completed';
        agent.endTime = timestamp;
      }
    }
  }
}

function extractTarget(toolName: string, input?: Record<string, unknown>): string | undefined {
  if (!input) return undefined;

  switch (toolName) {
    case 'Read':
    case 'Write':
    case 'Edit':
      return (input.file_path as string) ?? (input.path as string);
    case 'Glob':
      return input.pattern as string;
    case 'Grep':
      return input.pattern as string;
    case 'Bash':
      const cmd = input.command as string;
      return cmd?.slice(0, 30) + (cmd?.length > 30 ? '...' : '');
  }
  return undefined;
}

function resolveTaskIndex(
  taskId: unknown,
  taskIdToIndex: Map<string, number>,
  latestTodos: TodoItem[]
): number | null {
  if (typeof taskId === 'string' || typeof taskId === 'number') {
    const key = String(taskId);
    const mapped = taskIdToIndex.get(key);
    if (typeof mapped === 'number') {
      return mapped;
    }

    if (/^\d+$/.test(key)) {
      const numericIndex = Number.parseInt(key, 10) - 1;
      if (numericIndex >= 0 && numericIndex < latestTodos.length) {
        return numericIndex;
      }
    }
  }

  return null;
}

function normalizeTaskStatus(status: unknown): TodoItem['status'] | null {
  if (typeof status !== 'string') return null;

  switch (status) {
    case 'pending':
    case 'not_started':
      return 'pending';
    case 'in_progress':
    case 'running':
      return 'in_progress';
    case 'completed':
    case 'complete':
    case 'done':
      return 'completed';
    default:
      return null;
  }
}
