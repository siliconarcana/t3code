import { createEnvironmentCatalogAtoms } from "@lathe/client-runtime/state/connections";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const environmentCatalog = createEnvironmentCatalogAtoms(connectionAtomRuntime);
