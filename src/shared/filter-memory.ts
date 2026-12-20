import { bool, bounded, capped, type Infer, obj, opt } from "./validate.ts";

const ids = bounded(1024, capped(128));
const view = obj({ owner: ids, folder: ids, collection: ids, kind: capped(32), favorites: bool, query: capped(8192) });
export type FilterView = Infer<typeof view>;
export const MAX_VIEWS = 32;
export const filterMemory = { views: opt(bounded(MAX_VIEWS, view)), panel: bool };
