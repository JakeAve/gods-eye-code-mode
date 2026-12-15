import { firms } from "./firms.ts";
import type { Source } from "./types.ts";
import { usgs } from "./usgs.ts";

export const sources: Source[] = [usgs, firms];
