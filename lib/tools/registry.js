/**
 * The seven model-facing tools, in one place.
 */

import { buildExecuteTool } from './execute.js';
import { buildBatchTool } from './batch.js';
import { buildIndexTool } from './index-source.js';
import { buildSearchTool } from './search.js';
import { buildResumeTool } from './resume.js';
import { buildStatsTool } from './stats.js';
import { buildPurgeTool } from './purge.js';

/**
 * @param {{ ctx: object, cfg: object, log: object }} deps
 * @returns {object[]} tool definitions in stable order.
 */
export function buildToolDefs(deps) {
  return [
    buildExecuteTool(deps),
    buildBatchTool(deps),
    buildIndexTool(deps),
    buildSearchTool(deps),
    buildResumeTool(deps),
    buildStatsTool(deps),
    buildPurgeTool(deps),
  ];
}