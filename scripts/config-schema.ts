import { writeFileSync } from "node:fs";
import { z } from "zod";
import { configSchema } from "../src/config.ts";

const out = new URL("../config.schema.json", import.meta.url);
writeFileSync(out, JSON.stringify(z.toJSONSchema(configSchema), null, 2) + "\n");
