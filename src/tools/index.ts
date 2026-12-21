import type { AnyToolDefinition } from "../types.js";
import { studioAnalyze } from "./studio_analyze.js";
import { studioExecute } from "./studio_execute.js";
import { studioExport } from "./studio_export.js";
import { studioInspect } from "./studio_inspect.js";
import { studioMutate } from "./studio_mutate.js";
import { studioSearch } from "./studio_search.js";

/** The six orthogonal `core` tools, in the order a client lists them. */
export function coreTools(): AnyToolDefinition[] {
  return [studioSearch, studioInspect, studioMutate, studioAnalyze, studioExport, studioExecute] as unknown as AnyToolDefinition[];
}

export { studioAnalyze, studioExecute, studioExport, studioInspect, studioMutate, studioSearch };
