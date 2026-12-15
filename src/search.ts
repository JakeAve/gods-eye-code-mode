import type { Host } from "./bridge.ts";
import type { Source } from "./sources/types.ts";

/** Case-insensitive substring match over source id, op name and descriptions. Empty lists all. */
export function search(
  query: string,
  deps: { sources: Source[]; host: Host },
): {
  source: string;
  op: string;
  signature: string;
  description: string;
  attribution: string;
  configured: boolean;
  /** Only for a source with `contactHost`: whether the contact is set. */
  contact?: boolean;
}[] {
  const q = query.trim().toLowerCase();
  return deps.sources.flatMap((s) =>
    Object.entries(s.ops)
      .filter(([name, op]) =>
        [s.id, name, s.description, op.description].some((t) => t.toLowerCase().includes(q)),
      )
      .map(([name, op]) => ({
        source: s.id,
        op: name,
        signature: op.signature,
        description: op.description,
        attribution: s.attribution,
        configured: deps.host.configured(s),
        ...(s.contactHost ? { contact: deps.host.contact(s) } : {}),
      })),
  );
}
