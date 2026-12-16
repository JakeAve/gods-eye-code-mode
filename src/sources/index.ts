import { adsb } from "./adsb.ts";
import { ais } from "./ais.ts";
import { celestrak } from "./celestrak.ts";
import { eonet } from "./eonet.ts";
import { firms } from "./firms.ts";
import { gdacs } from "./gdacs.ts";
import { news } from "./news.ts";
import { nifc } from "./nifc.ts";
import { nws } from "./nws.ts";
import { openmeteo } from "./openmeteo.ts";
import { photon } from "./photon.ts";
import { aircraft } from "./aircraft.ts";
import { caltrans } from "./cameras/caltrans.ts";
import { deldot } from "./cameras/deldot.ts";
import { drivebc } from "./cameras/drivebc.ts";
import { tfl } from "./cameras/tfl.ts";
import { wsdot } from "./cameras/wsdot.ts";
import { sentinel2 } from "./sentinel2.ts";
import type { Source } from "./types.ts";
import { usgs } from "./usgs.ts";
import { vessels } from "./vessels.ts";
import { worldview } from "./worldview.ts";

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
  caltrans,
  wsdot,
  drivebc,
  tfl,
  deldot,
  worldview,
  sentinel2,
  vessels,
  aircraft,
  celestrak,
];
