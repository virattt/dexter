import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { MemoryManager } from '../../memory/index.js';
import { formatToolResult } from '../types.js';

export const MEMORY_SEARCH_DESCRIPTION = `
Semantic search over persistent memory and past conversation transcripts.

## When to Use

- ALWAYS before giving personalized financial advice (buy/sell, sizing, recommendations)
- Before answering questions about prior conversations, decisions, preferences, or facts the user previously shared
- To recall user goals, risk tolerance, trade history, and portfolio rules
- To recall durable memory captured in \`MEMORY.md\` or daily memory logs

## When NOT to Use

- For current market/financial data (use financial tools)
- For reading arbitrary workspace files outside memory (use read_file)
`.trim();

const memorySearchSchema = z.object({
  query: z.string().describe('Natural language query for memory recall.'),
});

export function createMemorySearchTool(getManager: () => Promise<MemoryManager> = () => MemoryManager.get()): DynamicStructuredTool {
  return new DynamicStructuredTool({
    name: 'memory_search',
    description:
      'Search persistent memory (MEMORY.md + daily logs + past conversation transcripts) with hybrid semantic + keyword retrieval.',
    schema: memorySearchSchema,
    func: async (input) => {
      const manager = await getManager();
      if (!manager.isAvailable()) {
        return formatToolResult({
          results: [],
          disabled: true,
          error: manager.getUnavailableReason() ?? 'Memory search unavailable.',
        });
      }

      const results = await manager.search(input.query);
      return formatToolResult({
        results,
      });
    },
  });
}

export const memorySearchTool = createMemorySearchTool();
