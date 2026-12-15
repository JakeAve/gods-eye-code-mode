import { adsb } from "./adsb.ts";
import { ais } from "./ais.ts";
import { eonet } from "./eonet.ts";
import { firms } from "./firms.ts";
import { gdacs } from "./gdacs.ts";
import { news } from "./news.ts";
import { nifc } from "./nifc.ts";
import { nws } from "./nws.ts";
import { openmeteo } from "./openmeteo.ts";
import { photon } from "./photon.ts";
import type { Source } from "./types.ts";
import { usgs } from "./usgs.ts";

export const sources: Source[] = [
  usgs,
  firms,
  photon,
  openmeteo,
  nws,
  nifc,
  gdacs,
  eonet,
  adsb,
  ais,
  news,
];
