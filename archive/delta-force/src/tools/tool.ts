export interface StructuredEvidence {
  source: string;
  fetchedAt: string;
  entity?: string;
  result: unknown;
  confidence: number;
  authority: "live_tool" | "official_tool" | "official_source" | "trusted_web";
}

export interface ToolMetadata {
  cacheHit?: boolean;
  evidence?: StructuredEvidence[];
}

export type ToolResult =
  | { ok: true; content: string; metadata?: ToolMetadata }
  | { ok: false; error: string; metadata?: ToolMetadata };

export interface Tool {
  readonly name: string;
  execute(input: string): Promise<ToolResult>;
}
