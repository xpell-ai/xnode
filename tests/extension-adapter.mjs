import { MemoryEntityProvider } from '../dist/XEntityManager/MemoryEntityProvider.js';

// An independently registered synthetic adapter using the existing in-memory record engine.
export class Scratch extends MemoryEntityProvider {
  _provider = 'ext-scratch';
  _provider_type = 'ext-scratch';
}
export const descriptor = () => ({ _version: 1, _capabilities: ['hash-verification','aggregation',
  'server-side-pagination','exact-count','unique-scalar-indexes','query-operators','runtime-entity-handle'] });
