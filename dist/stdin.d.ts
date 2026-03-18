import type { StdinData, TranscriptData } from './types.js';
export declare function readStdin(): Promise<StdinData | null>;
export declare function getTotalTokens(stdin: StdinData): number;
export declare function getContextPercent(stdin: StdinData): number;
export declare function getBufferedPercent(stdin: StdinData): number;
export declare function getModelName(stdin: StdinData): string;
export declare function isBedrockModelId(modelId?: string): boolean;
export declare function getProviderLabel(stdin: StdinData): string | null;
/**
 * Format token count with K/M suffixes
 */
export declare function formatTokenCount(n: number): string;
/**
 * Get formatted session token breakdown from transcript data
 */
export declare function getSessionTokenBreakdown(transcript: TranscriptData): {
    inputTokens: string;
    outputTokens: string;
    cacheTokens: string;
    totalTokens: string;
};
//# sourceMappingURL=stdin.d.ts.map