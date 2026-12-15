import { aircraft } from "./aircraft.ts";
import { caltrans } from "./cameras/caltrans.ts";
import { deldot } from "./cameras/deldot.ts";
import { drivebc } from "./cameras/drivebc.ts";
import { tfl } from "./cameras/tfl.ts";
import { wsdot } from "./cameras/wsdot.ts";
import { firms } from "./firms.ts";
import { sentinel2 } from "./sentinel2.ts";
import type { Source } from "./types.ts";
import { usgs } from "./usgs.ts";
import { vessels } from "./vessels.ts";
import { worldview } from "./worldview.ts";

export const sources: Source[] = [
  usgs,
  firms,
  caltrans,
  wsdot,
  drivebc,
  tfl,
  deldot,
  worldview,
  sentinel2,
  vessels,
  aircraft,
];
