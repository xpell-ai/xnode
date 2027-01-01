import type { EntityProvider, EntityProviderConstructionOptions, EntityProviderType, EntityProviderRegistry } from '../dist/index.js';
const legacy: EntityProviderType[] = ['memory','xdb','mongo','sqlite','postgresql'];
declare const r: EntityProviderRegistry;
declare function adapter(opts: EntityProviderConstructionOptions): EntityProvider;
const name: EntityProviderType = 'ext-scratch';
r.registerProvider(name, adapter, {_version:1, _capabilities:['exact-count']});
// @ts-expect-error arbitrary class names are not provider types
const unsupported: EntityProviderType = 'custom';
// @ts-expect-error wrong contract version
r.registerProvider(name, adapter, {_version:2,_capabilities:[]});
