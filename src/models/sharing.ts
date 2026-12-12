import type { Store, Row } from '../storage/database.js';
import { modelCatalog } from './catalog.js';

/** Does a model serve this project? Read from the catalog view, which holds the grants. */
export function modelServes(store: Store, model: Row, project: string): boolean {
  return modelCatalog(store).serves(model, project);
}
